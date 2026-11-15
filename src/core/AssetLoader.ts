import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";
import { FBXLoader } from "three/examples/jsm/loaders/FBXLoader.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";

/**
 * Where each optional model lives under `public/`, with the candidate files
 * tried in order. Every one of these is allowed to be absent: the game falls
 * back to the procedural placeholder it has always drawn, so a fresh clone
 * with an empty `public/assets` still runs. That is the point of this whole
 * module — you can drop in a candidate model, look at it, and delete it again,
 * without the game ever failing to start.
 */
export const ASSET_PATHS = {
  bike: ["assets/bike.glb"],
  rider: ["assets/rider.glb"],
} as const;

export type AssetKey = keyof typeof ASSET_PATHS;

export interface LoadedAsset {
  scene: THREE.Group;
  animations: THREE.AnimationClip[];
}

export class LoadedAssets {
  constructor(
    private readonly loaded: Map<AssetKey, LoadedAsset>,
    /** Assets that simply weren't there — normal, not an error. */
    readonly absent: AssetKey[],
    /** Assets that were there but failed to load, with why. */
    readonly failed: Map<AssetKey, string>,
  ) {}

  get(key: AssetKey): LoadedAsset | null {
    return this.loaded.get(key) ?? null;
  }

  has(key: AssetKey): boolean {
    return this.loaded.has(key);
  }
}

interface Loaders {
  gltf: GLTFLoader;
  fbx: FBXLoader;
}

function createLoaders(): Loaders {
  const loader = new GLTFLoader();

  // Sketchfab and most other model sites hand out Draco-compressed glTF by
  // default, so a loader without this rejects the majority of real downloads
  // with an unhelpful parse error. The decoder is served from `public/draco/`
  // rather than a CDN, because the design requires that nothing is fetched
  // from the network at runtime.
  const draco = new DRACOLoader();
  draco.setDecoderPath("draco/");
  loader.setDRACOLoader(draco);

  // Meshopt is the other common compression; its decoder is a plain module, so
  // it costs an import and no extra files.
  loader.setMeshoptDecoder(MeshoptDecoder);

  return { gltf: loader, fbx: new FBXLoader() };
}

/**
 * Fetches the file ourselves and hands the bytes to `parseAsync`, rather than
 * using `loader.loadAsync(url)`.
 *
 * The reason is Vite's dev server, and this is measured rather than assumed:
 * `curl` on a missing `public/assets/bike.glb` returns **200 with
 * `content-type: text/html`** — the app's own `index.html` — not a 404. Handed
 * to GLTFLoader that becomes a parse failure somewhere in the middle of the
 * HTML, which reads exactly like a corrupt model.
 *
 * So absence is detected two ways: a real 404 (what a static host will send),
 * and an HTML content-type (what the dev server sends). Both mean "not
 * present", which is a completely different situation from "present but
 * broken" and needs a completely different response from you.
 *
 * Consequence worth knowing: `parseAsync` resolves external references
 * relative to an empty path, so **use `.glb`**, which embeds its buffers and
 * textures. A `.gltf` with sidecar `.bin`/texture files will not resolve.
 */
async function loadOne(
  loaders: Loaders,
  url: string,
  onBytes?: (loaded: number, total: number) => void,
): Promise<{ asset: LoadedAsset | null; absent: boolean; error?: string }> {
  let response: Response;
  try {
    response = await fetch(url);
  } catch (error) {
    return { asset: null, absent: false, error: `network error: ${String(error)}` };
  }

  if (response.status === 404) return { asset: null, absent: true };
  if (!response.ok) {
    return { asset: null, absent: false, error: `HTTP ${response.status}` };
  }

  // The dev-server case described above: HTML where a model was asked for
  // means the file isn't there, whatever the status code claims.
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/html")) {
    return { asset: null, absent: true };
  }

  let buffer: ArrayBuffer;
  try {
    buffer = await readWithProgress(response, onBytes);
  } catch (error) {
    return { asset: null, absent: false, error: `network error: ${String(error)}` };
  }
  try {
    if (url.toLowerCase().endsWith(".fbx")) {
      // FBXLoader is synchronous once it has the bytes. Embedded textures are
      // decoded to blob URLs internally, so a Mixamo "with skin" download is
      // self-contained just like a .glb.
      const group = loaders.fbx.parse(buffer, "");
      return { asset: { scene: group, animations: group.animations }, absent: false };
    }
    const gltf = await loaders.gltf.parseAsync(buffer, "");
    return {
      asset: { scene: gltf.scene, animations: gltf.animations },
      absent: false,
    };
  } catch (error) {
    return { asset: null, absent: false, error: String(error) };
  }
}

/** Reads a response body, reporting bytes as they arrive. Falls back to a plain read without a stream. */
async function readWithProgress(
  response: Response,
  onBytes?: (loaded: number, total: number) => void,
): Promise<ArrayBuffer> {
  const total = Number(response.headers.get("content-length")) || 0;
  if (!onBytes || !response.body) {
    const buffer = await response.arrayBuffer();
    onBytes?.(buffer.byteLength, buffer.byteLength);
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    onBytes(loaded, total);
  }
  const out = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  onBytes(loaded, loaded);
  return out.buffer;
}

/** Tries each candidate path in turn; the first that exists wins, present-but-broken stops the search. */
async function loadFirst(
  loaders: Loaders,
  urls: readonly string[],
  onBytes?: (loaded: number, total: number) => void,
): Promise<{ asset: LoadedAsset | null; absent: boolean; error?: string; url?: string }> {
  for (const url of urls) {
    const result = await loadOne(loaders, url, onBytes);
    if (!result.absent) return { ...result, url };
  }
  return { asset: null, absent: true };
}

/**
 * Loads every optional asset, in parallel, tolerating absence.
 *
 * Never rejects. A model that is missing or broken degrades that one thing to
 * its placeholder and leaves the rest of the game alone, because the
 * alternative — a failed asset taking down the whole race — would make trying
 * out a candidate model far more expensive than looking at it is worth.
 */
type LoadResult = Awaited<ReturnType<typeof loadFirst>>;
let riderLoad: Promise<LoadResult> | null = null;
let riderFraction = 0;
const riderListeners = new Set<(fraction: number) => void>();

/**
 * Starts (or joins) the download of the rider model, so the start screen can show riders in their
 * colours while the player is still choosing. `loadAssets` reuses the same download, so the model is
 * fetched and parsed once. Never rejects: a missing or broken model resolves with `null`.
 */
export async function preloadRider(onProgress?: (fraction: number) => void): Promise<LoadedAsset | null> {
  if (onProgress) {
    riderListeners.add(onProgress);
    onProgress(riderFraction);
  }
  riderLoad ??= loadFirst(createLoaders(), ASSET_PATHS.rider, (loaded, total) => {
    riderFraction = total > 0 ? Math.min(0.99, loaded / total) : 0;
    riderListeners.forEach((listener) => listener(riderFraction));
  }).then((result) => {
    riderFraction = 1;
    riderListeners.forEach((listener) => listener(1));
    return result;
  });
  const result = await riderLoad;
  if (onProgress) riderListeners.delete(onProgress);
  return result.asset;
}

export async function loadAssets(onProgress?: (fraction: number) => void): Promise<LoadedAssets> {
  const loaders = createLoaders();
  const keys = Object.keys(ASSET_PATHS) as AssetKey[];

  // Progress is the mean of each file's own fraction; a file with unknown size counts as done when it finishes.
  const fractions = new Map<AssetKey, number>(keys.map((k) => [k, 0]));
  const report = (): void => {
    let sum = 0;
    for (const f of fractions.values()) sum += f;
    onProgress?.(sum / keys.length);
  };

  const results = await Promise.all(
    keys.map(async (key) => {
      // The rider model may already be on its way (or here) from the start screen.
      const result = await (key === "rider" && riderLoad
        ? riderLoad
        : loadFirst(loaders, ASSET_PATHS[key], (loaded, total) => {
            fractions.set(key, total > 0 ? Math.min(0.99, loaded / total) : 0);
            report();
          }));
      fractions.set(key, 1);
      report();
      return { key, ...result };
    }),
  );

  const loaded = new Map<AssetKey, LoadedAsset>();
  const absent: AssetKey[] = [];
  const failed = new Map<AssetKey, string>();

  for (const result of results) {
    if (result.asset) loaded.set(result.key, result.asset);
    else if (result.absent) absent.push(result.key);
    else failed.set(result.key, result.error ?? "unknown error");
  }

  if (absent.length > 0) {
    console.info(
      `[assets] using placeholders for: ${absent.join(", ")} ` +
        `(see public/assets/README.md for where each file goes)`,
    );
  }
  for (const [key, error] of failed) {
    console.error(`[assets] ${ASSET_PATHS[key][0]} is present but failed to load — ${error}`);
  }

  return new LoadedAssets(loaded, absent, failed);
}
