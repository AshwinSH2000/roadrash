import * as THREE from "three";
import { preloadRider } from "../core/AssetLoader";
import { setRiderCharacter } from "../entities/RiderCharacter";
import { createDisplayRider } from "../entities/RiderModel";
import { RIDER_COLORS } from "../ai/RiderPersonality";
import { DISPLAY, MONO, el } from "./dom";

/**
 * The jersey picker on the start screen: the six riders stand in a row, the chosen one in the middle
 * at full size and the rest to either side, smaller and a little see-through. Arrows (or a click on a
 * neighbour, or the arrow keys) bring another into the middle. The riders are the game's own skinned
 * figure, drawn by a small renderer of its own that lives only while the picker is on screen.
 */

export interface RiderPicker {
  element: HTMLElement;
  /** Index into `RIDER_COLORS`. */
  readonly index: number;
  /** Starts loading the model; harmless to call twice. Call it as soon as the start screen opens. */
  prepare(): void;
  /** Starts drawing (builds the riders the first time). Call when the picker becomes visible. */
  show(): void;
  /** Stops drawing, keeping what is built. */
  hide(): void;
  /** Frees the renderer and the riders. */
  dispose(): void;
  /** Moves the selection by `step` places (wraps). */
  move(step: number): void;
}

/** Placement by distance from the middle: x (m), scale, opacity. Beyond two places a rider is hidden. */
const SLOTS: readonly { x: number; scale: number; opacity: number }[] = [
  { x: 0, scale: 1, opacity: 1 },
  { x: 1.3, scale: 0.78, opacity: 0.72 },
  { x: 2.2, scale: 0.6, opacity: 0.4 },
];

interface Entry {
  group: THREE.Group;
  materials: THREE.Material[];
  /** Eased values, moved toward the target for the rider's current place each frame. */
  x: number;
  scale: number;
  opacity: number;
  /** Which end (-1 left, +1 right) a rider waits at, or leaves toward, while out of view. */
  side: number;
}

export function createRiderPicker(initialIndex: number, onChange: (index: number) => void): RiderPicker {
  let index = initialIndex;
  const compact = window.innerHeight < 560;
  const height = compact ? 200 : 300;

  const root = el("div", "display:flex;flex-direction:column;align-items:center;gap:10px");
  const stage = el("div", `position:relative;width:min(680px,94vw);height:${height}px`);
  const canvas = el("canvas", "position:absolute;inset:0;width:100%;height:100%;display:block;cursor:pointer");
  stage.appendChild(canvas);
  stage.className = "rr-stage";

  const arrowCss = [
    "position:absolute", "top:50%", "transform:translateY(-50%)", "z-index:2", "width:44px", "height:44px", "border-radius:50%",
    "border:2px solid rgba(255,255,255,0.6)", "background:rgba(0,0,0,0.45)", "color:#fff", `font:700 22px/1 ${DISPLAY}`,
    "cursor:pointer", "display:flex", "align-items:center", "justify-content:center", "user-select:none", "padding:0",
  ].join(";");
  const left = el("button", `${arrowCss};left:0`, "◀");
  const right = el("button", `${arrowCss};right:0`, "▶");
  left.setAttribute("aria-label", "Previous colour");
  right.setAttribute("aria-label", "Next colour");
  const nameLabel = el("div", `font:900 22px/1 ${DISPLAY};letter-spacing:0.2em;text-transform:uppercase;min-height:22px`);
  const dots = el("div", "display:flex;gap:8px");
  const dotEls = RIDER_COLORS.map((c) => {
    const dot = el("div", `width:10px;height:10px;border-radius:50%;background:${cssColor(c.color)};border:2px solid transparent;transition:border-color 0.2s`);
    dots.appendChild(dot);
    return dot;
  });

  // The loader covers the stage until the riders are standing.
  const loader = el(
    "div",
    "position:absolute;inset:0;z-index:3;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px",
  );
  const spinnerStyle = el("style", "");
  spinnerStyle.textContent = "@keyframes rr-spin{to{transform:rotate(360deg)}}";
  const spinner = el("div", "width:30px;height:30px;border-radius:50%;border:4px solid rgba(255,255,255,0.2);border-top-color:#ff9f1c;animation:rr-spin 0.8s linear infinite");
  const bar = el("div", "width:min(300px,70vw);height:10px;border-radius:5px;background:rgba(255,255,255,0.15);overflow:hidden");
  const barFill = el("div", "height:100%;width:0%;background:#ff9f1c;border-radius:5px;transition:width 0.15s ease");
  bar.appendChild(barFill);
  const loaderText = el("div", `font:400 13px/1 ${MONO};letter-spacing:0.15em;opacity:0.85`, "Loading riders…");
  loader.append(spinnerStyle, spinner, bar, loaderText);
  stage.append(canvas, left, right, loader);
  root.append(stage, nameLabel, dots);

  const setLoader = (fraction: number, text: string): void => {
    barFill.style.width = `${Math.round(fraction * 100)}%`;
    loaderText.textContent = text;
  };

  // --- three.js, built on first show -----------------------------------
  let renderer: THREE.WebGLRenderer | null = null;
  let scene: THREE.Scene | null = null;
  let camera: THREE.PerspectiveCamera | null = null;
  let entries: Entry[] = [];
  let raf = 0;
  let building: Promise<void> | null = null;
  let visible = false;
  let disposed = false;
  let last = 0;

  const place = (position: number): number => {
    // Distance and side of entry `position` from the selected one, wrapped to -2..+3.
    const count = RIDER_COLORS.length;
    let d = (((position - index) % count) + count) % count;
    if (d > count / 2) d -= count;
    return d;
  };

  const updateLabels = (): void => {
    const c = RIDER_COLORS[index];
    nameLabel.textContent = c.name;
    nameLabel.style.color = cssColor(c.color);
    dotEls.forEach((dot, i) => (dot.style.borderColor = i === index ? "#fff" : "transparent"));
  };

  const prepare = (): void => {
    void preloadRider((f) => {
      if (!entries.length) setLoader(f * 0.8, "Loading riders…");
    });
  };

  const build = async (): Promise<void> => {
    const asset = await preloadRider((f) => setLoader(f * 0.8, "Loading riders…"));
    if (disposed) return;
    setLoader(0.8, "Dressing riders…");
    // Let the bar paint before the synchronous work of cutting the clothes.
    await new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    if (disposed) return;

    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    scene = new THREE.Scene();
    camera = new THREE.PerspectiveCamera(28, 2, 0.1, 50);
    camera.position.set(0, 1.0, 5.0);
    camera.lookAt(0, 0.9, 0);
    scene.add(new THREE.HemisphereLight(0xffffff, 0x555566, 1.6));
    const key = new THREE.DirectionalLight(0xffffff, 2.2);
    key.position.set(2, 4, 5);
    scene.add(key);
    const rim = new THREE.DirectionalLight(0xaaccff, 1.1);
    rim.position.set(-3, 2, -4);
    scene.add(rim);

    if (asset) {
      try {
        setRiderCharacter(asset.scene);
      } catch (error) {
        console.error(`[start] rider model could not be used for the preview.\n${String(error)}`);
      }
    }
    for (let i = 0; i < RIDER_COLORS.length; i++) {
      const colour = RIDER_COLORS[i].color;
      const group = new THREE.Group();
      const figure = asset ? createDisplayRider(colour) : null;
      if (figure) group.add(figure.holder);
      else group.add(placeholder(colour));
      scene.add(group);
      const materials: THREE.Material[] = [];
      group.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) if (!materials.includes(m)) materials.push(m);
      });
      const s = SLOTS[Math.min(Math.abs(place(i)), SLOTS.length - 1)];
      entries.push({ group, materials, x: place(i) * s.x, scale: s.scale, opacity: s.opacity, side: 1 });
      setLoader(0.8 + 0.2 * ((i + 1) / RIDER_COLORS.length), "Dressing riders…");
      if (i % 2 === 1) await new Promise<void>((r) => setTimeout(r, 0));
      if (disposed) return;
    }
    loader.style.display = "none";
    resize();
    frame(performance.now());
  };

  const resize = (): void => {
    if (!renderer || !camera) return;
    const w = stage.clientWidth || 640;
    const h = stage.clientHeight || height;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  window.addEventListener("resize", resize);

  const frame = (now: number): void => {
    raf = 0;
    if (!visible || !renderer || !scene || !camera || disposed) return;
    const dt = Math.min((now - last) / 1000 || 0.016, 0.05);
    last = now;
    const ease = 1 - Math.exp(-dt * 9);
    entries.forEach((e, i) => {
      const d = place(i);
      const shown = Math.abs(d) < SLOTS.length;
      const s = SLOTS[Math.min(Math.abs(d), SLOTS.length - 1)];
      const targetX = shown ? Math.sign(d) * s.x : e.side * (SLOTS[SLOTS.length - 1].x + 1.0);
      const targetOpacity = shown ? s.opacity : 0;
      e.x += (targetX - e.x) * ease;
      e.scale += (s.scale - e.scale) * ease;
      e.opacity += (targetOpacity - e.opacity) * ease;
      e.group.position.set(e.x, 0, -Math.abs(e.x) * 0.15);
      e.group.scale.setScalar(e.scale);
      // The middle rider turns gently; the others face front.
      e.group.rotation.y = d === 0 ? Math.sin(now / 900) * 0.35 : 0;
      e.group.visible = e.opacity > 0.02;
      for (const m of e.materials) {
        m.transparent = e.opacity < 0.999;
        m.opacity = e.opacity;
      }
    });
    renderer.render(scene, camera);
    raf = requestAnimationFrame(frame);
  };

  const move = (step: number): void => {
    const count = RIDER_COLORS.length;
    const before = entries.map((_, i) => place(i));
    index = (((index + step) % count) + count) % count;
    // The list is endless, but nobody should slide across the stage: a rider leaving view carries on out
    // the end it was leaving by, and one coming into view is set down, unseen, at the end it enters from.
    entries.forEach((e, i) => {
      const was = before[i];
      const now = place(i);
      const wasShown = Math.abs(was) < SLOTS.length;
      const nowShown = Math.abs(now) < SLOTS.length;
      if (wasShown && !nowShown) e.side = Math.sign(was) || 1;
      else if (!wasShown && nowShown) {
        e.side = Math.sign(now) || 1;
        e.x = e.side * (SLOTS[SLOTS.length - 1].x + 1.0);
        e.opacity = 0;
        e.scale = SLOTS[SLOTS.length - 1].scale;
      }
    });
    updateLabels();
    onChange(index);
  };
  left.addEventListener("click", () => move(-1));
  right.addEventListener("click", () => move(1));
  // A click on a neighbour brings it to the middle: the nearest rider to the click, by screen position.
  canvas.addEventListener("click", (event) => {
    if (!camera || !entries.length) return;
    const rect = canvas.getBoundingClientRect();
    const v = new THREE.Vector3();
    let best = -1;
    let bestDistance = Infinity;
    entries.forEach((e, i) => {
      if (!e.group.visible || e.opacity < 0.1) return;
      v.set(e.x, 0.9 * e.scale, 0).project(camera!);
      const px = rect.left + ((v.x + 1) / 2) * rect.width;
      const distance = Math.abs(px - event.clientX);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = i;
      }
    });
    if (best >= 0 && best !== index) move(place(best));
  });

  updateLabels();

  return {
    element: root,
    get index() {
      return index;
    },
    prepare,
    show() {
      visible = true;
      building ??= build();
      if (entries.length && !raf) raf = requestAnimationFrame(frame);
    },
    hide() {
      visible = false;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    },
    dispose() {
      disposed = true;
      visible = false;
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener("resize", resize);
      for (const e of entries) for (const m of e.materials) m.dispose();
      entries = [];
      renderer?.dispose();
      renderer?.forceContextLoss();
      renderer = null;
    },
    move,
  };
}

/** A capsule in the jersey colour, for when the rider model is not there. */
function placeholder(color: number): THREE.Object3D {
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.28, 1.0, 6, 14), new THREE.MeshStandardMaterial({ color, roughness: 0.6 }));
  body.position.y = 0.8;
  return body;
}

function cssColor(color: number): string {
  return `#${color.toString(16).padStart(6, "0")}`;
}
