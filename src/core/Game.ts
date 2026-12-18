import * as THREE from "three";
import GUI from "lil-gui";
import { createSceneSetup, focusSunOn, positionSkyDome } from "../render/SceneSetup";
import { PhysicsWorld } from "../physics/PhysicsWorld";
import type { LoadingScreen } from "../ui/LoadingScreen";
import { SurfaceRegistry } from "../physics/TerrainMaterial";
import { FIXED_DT, FixedStepAccumulator } from "./Clock";
import { InputManager } from "./InputManager";
import { MobileInputManager, isTouchDevice } from "./MobileInputManager";
import { Bike } from "../entities/Bike";
import { PlayerController } from "../entities/PlayerController";
import { BrakeToStopDriver, Racer } from "../entities/Racer";
import { CELEBRATION_SECONDS } from "../entities/RiderModel";
import { RiderStateMachine } from "../entities/RiderStateMachine";
import { setRiderCharacter } from "../entities/RiderCharacter";
import { AttackPhase, CombatSystem, type HitEvent } from "../combat/CombatSystem";
import { RaceFlow, RacePhase, RaceResult } from "./RaceFlow";
import { HUD, MINIMAP_RANGE, type HudStanding, type MinimapData, type MinimapTrackSample } from "../ui/HUD";
import { CountdownOverlay } from "../ui/CountdownOverlay";
import { EndScreen } from "../ui/EndScreen";
import type { StartChoice } from "../ui/StartScreen";
import { QUALITY_PRESETS } from "../settings/GraphicsSettings";
import { GRID_COLUMNS, GRID_ROWS, PLAYER_GRID_SLOT, gridPose } from "../track/StartGrid";
import { attackDuration, ATTACKS, AttackKind } from "../combat/AttackDefinitions";
import { CameraRig, CAMERA_LABELS } from "../camera/CameraRig";
import { EngineAudio } from "../audio/EngineAudio";
import { ROAD_HALF_WIDTH, TrackDefinition } from "../track/TrackDefinition";
import { pickTrack } from "../track/tracks";
import { buildTrack, type BuiltTrack } from "../track/TrackBuilder";
import { buildScenery } from "../track/Scenery";
import { buildHills, groundFillHeight } from "../track/Hills";
import { buildClouds } from "../render/Sky";
import { applySnow, lookFor, NightLighting, Precipitation } from "../render/Environment";
import type { LampRegistry } from "../track/LampRegistry";
import { buildSpectators } from "../track/Roadside";
import { createPostProcessing, type PostProcessing } from "../render/PostProcessing";
import { OpponentAI } from "../ai/OpponentAI";
import {
  CombatBehavior,
  DEFAULT_AI_COMBAT_SETTINGS,
  type AiCombatSettings,
} from "../ai/CombatBehavior";
import {
  AUTOPILOT_PERSONALITY,
  OPPONENT_PERSONALITIES,
  botColorFor,
} from "../ai/RiderPersonality";
import { showFatalError } from "./ErrorOverlay";
import { Telemetry } from "./Telemetry";
import { Nitro } from "../entities/Nitro";
import { DROWN_SECONDS, StuntSystem } from "../entities/StuntSystem";
import { loadAssets, type LoadedAssets } from "./AssetLoader";
import {
  createPlaceholderBikeVisuals,
  makeGltfBikeVisualsFactory,
  DEFAULT_BIKE_FITTING,
  type BikeFitting,
  type BikeVisualsFactory,
} from "../entities/BikeVisuals";
import { LOCAL_FORWARD, LOCAL_RIGHT, WORLD_UP } from "../utils/Directions";
import {
  Tutorial,
  TUTORIAL_CRUISE_SPEED,
  hasSeenTutorial,
  markTutorialSeen,
  type TutorialControl,
} from "./Tutorial";
import type { ControlName } from "./MobileInputManager";
import { TutorialOverlay } from "../ui/TutorialOverlay";
import { BUDDY_SIDE_GAP, BuddyDriver, IdleDriver } from "../ai/BuddyDriver";

/**
 * Six riders on the point-to-point course — the player plus five AI opponents
 * that follow the racing line, brake for corners, move over for each other,
 * and now and then throw a punch at one another. Whether they may also come
 * for the player is an on-screen switch, off by default.
 *
 * The race itself — countdown, racing, the finish or the timeout, and "Race
 * Again" — is `RaceFlow`; this class owns the world it happens in and the
 * screens that show it (`ui/`).
 */

/** How far below the lowest point of the track a rider must fall to count as off the world. */
const VOID_FALL_MARGIN = 30;

/** Seconds after the start before the stuck-rider check arms, so a standing start isn't "stuck". */
const STUCK_GRACE_SECONDS = 3;

/** Seconds between the race ending and the end screen coming up — long enough to see the line crossed. */
const END_SCREEN_DELAY = 1.2;

/**
 * Impulse used by the debug knockdown keys, in newton-seconds.
 *
 * Sized against the torso it is applied to (about 26 kg), not against the
 * whole rider: 250 is a change of roughly 10 m/s at the point of impact,
 * which drags the rest of the body with it through the joints. The first
 * value tried here was 900, which works out to a 35 m/s kick — the rider was
 * fired off like a cannon shell, tumbled 200 m, and the fall told you nothing
 * about how fast the bike had been going. The impulse must stay small enough
 * that the rider's own momentum is what dominates.
 */
const DEBUG_KNOCKDOWN_IMPULSE = 250;
/**
 * Speed the B-key jump knocks the rider off at, in m/s: 245 km/h, the peak
 * speed in the Drag Race telemetry log where X was pressed just before the
 * finish line. The ragdoll inherits the bike's velocity, so speed is what
 * makes that tumble so violent.
 */
/** Duck fully down or up in 1 / DUCK_RATE seconds. */
const DUCK_RATE = 9;
const DEBUG_JUMP_SPEED = 245 / 3.6;
/**
 * Upward launch speed of the J-key jump, in m/s. Read off a telemetry log
 * where a bike was thrown into the air by a collision: it rose from 1.4 m to
 * 9.7 m and stayed up for 2.7 s, which is a 13 m/s launch under gravity.
 */
const BIKE_JUMP_SPEED = 13;

/** Everything built before the constructor runs, so the loading bar can advance between stages. */
interface PrebuiltWorld {
  track: TrackDefinition;
  surfaces: SurfaceRegistry;
  builtTrack: BuiltTrack;
  lamps: LampRegistry;
  postProcessing: PostProcessing | null;
  precipitation: Precipitation | null;
}

/** The tutorial starts the player this far past the start line, clear of the parked grid. */
const TUTORIAL_START_OFFSET = 45;
/** How far behind the player a tutorial rider appears, before closing in alongside. */
const BUDDY_START_BEHIND = 14;
/** Seconds stuck while trying to move, in the tutorial, before the player is put back on the road. */
const TUTORIAL_STALL_SECONDS = 2;
/** Throttle gain for the tutorial's steady cruise, per m/s of speed short of the cruise speed. */
const CRUISE_GAIN = 0.4;

/** Keys behind each tutorial control; the steering keys are always live during the tutorial. */
const TUTORIAL_KEYS: Record<TutorialControl, string[]> = {
  gas: ["KeyW", "ArrowUp"],
  brake: ["KeyS", "ArrowDown"],
  punch: ["KeyP"],
  kick: ["KeyK"],
  nitro: ["KeyN"],
  drift: ["ShiftLeft", "ShiftRight"],
  camera: ["KeyC"],
};
const STEER_KEYS_LEFT = ["KeyA", "ArrowLeft"];
const STEER_KEYS_RIGHT = ["KeyD", "ArrowRight"];

/** Metres from the start line over which the player cannot be attacked. */
const PLAYER_SAFE_DISTANCE = 200;

export class Game {
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly sunLight: THREE.DirectionalLight;
  private readonly skyDome: THREE.Mesh;
  private readonly physics: PhysicsWorld;
  /** Phase 9: bloom + SSAO, "high" preset only. Null means render straight to the canvas. */
  private readonly postProcessing: PostProcessing | null;

  private readonly surfaces: SurfaceRegistry;
  private readonly track: TrackDefinition;
  private readonly builtTrack: BuiltTrack;

  private readonly input: InputManager;
  private readonly mobileInput: MobileInputManager;
  private readonly racers: Racer[] = [];
  private readonly player: Racer;
  /** Chassis collider handle -> rider, for resolving finish-line overlaps. */
  private readonly racerByCollider = new Map<number, Racer>();

  private readonly combat: CombatSystem;
  /**
   * Who the bots may hit. Shared by reference with every bot's
   * `CombatBehavior`, so flipping the on-screen switch takes effect on the
   * next decision without anything being rebuilt. `?botsAttack=1` on the URL
   * starts with it on, for testing.
   */
  private readonly aiCombatSettings: AiCombatSettings = { ...DEFAULT_AI_COMBAT_SETTINGS };
  private readonly playerController: PlayerController;
  private readonly playerAutopilot: OpponentAI;
  private autopilotEngaged = false;

  private readonly cameraRig: CameraRig;
  private readonly engineAudio = new EngineAudio();

  private readonly accumulator = new FixedStepAccumulator();
  private readonly flow = new RaceFlow();
  private readonly hud: HUD;
  private readonly countdown = new CountdownOverlay();
  private readonly endScreen: EndScreen;
  /** Counts down from `END_SCREEN_DELAY` once the race ends; the screen shows at zero. */
  private endScreenTimer = -1;
  /** Seconds into the winner's celebration, or -1; the end screen waits for it to finish. */
  private celebrationTime = -1;
  private readonly pauseOverlay: HTMLDivElement;

  private paused = false;
  /** The first-run tutorial while it is on, otherwise null. See `Tutorial`. */
  private tutorial: Tutorial | null = null;
  private readonly tutorialOverlay = new TutorialOverlay(() => this.tutorial?.skip(), isTouchDevice());
  /** The rider the tutorial has pulled alongside the player, and how many it has used so far. */
  private buddy: Racer | null = null;
  private buddyCount = 0;
  private tutorialFrozen = false;
  /** Seconds the player has been going nowhere while the tutorial wants them moving. */
  private tutorialStall = 0;
  /** Hides the pause screen's controls list again, so it opens closed each pause. */
  private hideControlsList: () => void = () => {};
  /** Previous frame's spacebar state, for edge detection — see `step`. */
  private pauseKeyWasDown = false;

  private readonly tmpKnock = new THREE.Vector3();
  private readonly tmpMinimapForward = new THREE.Vector3();
  private wrongWayActive = false;
  private readonly stunts: StuntSystem;
  /** Seconds each racer's wheels have been in the river, for putting them back on the road. */
  private readonly waterSeconds = new Map<Racer, number>();
  private animationClock = 0;
  /** Cars, trucks and motorbikes on the drag strip; null on every other course. */
  private lastStartLight = "off";
  /** Whether each rider's strike was in its active phase last frame, to sound the swing once. */
  private readonly wasSwinging = new Map<Racer, boolean>();
  private readonly duckAmount = new Map<Racer, number>();
  private readonly overDuckAmount = new Map<Racer, number>();

  private finishedCount = 0;
  /**
   * Seconds since the lights went out — unlike `RaceFlow.raceElapsed`, this
   * keeps running after the player finishes or times out. `RaceFlow` freezes
   * its clock the instant the race is decided (correct for the player's own
   * displayed time and the HUD), but bots crossing the line afterward still
   * need their *own* finish time. Without this, every bot that finished
   * after the player was stamped with the player's own frozen time — a
   * DNF'd or third-place player made it look like the whole field crossed
   * the line in the same instant they did.
   */
  private raceClock = 0;
  private readonly voidFallY: number;

  private readonly assets: LoadedAssets;
  /** Dev-only 10 Hz log of the player's bike; see `Telemetry`. */
  private readonly telemetry: Telemetry | null;
  /** Player-only for now; bots get theirs with the AI combat/balance work. */
  private readonly nitro = new Nitro();
  /** One per bot, kept so a restart can clear their chases and cooldowns. */
  private readonly combatBehaviors: CombatBehavior[] = [];
  /** Live fitting numbers for the bike model; edited in the debug GUI, re-applied via `refitBikeModel`. */
  private precipitation: Precipitation | null = null;
  private night: NightLighting | null = null;
  private readonly bikeFitting: BikeFitting = { ...DEFAULT_BIKE_FITTING };
  private bikeVisuals: BikeVisualsFactory = createPlaceholderBikeVisuals;
  /** From the start screen: the name shown on the position board and end screen, and the jersey colour. */
  private readonly playerName: string;
  private readonly playerColor: number;

  private constructor(
    setup: ReturnType<typeof createSceneSetup>,
    physics: PhysicsWorld,
    assets: LoadedAssets,
    choice: StartChoice,
    pre: PrebuiltWorld,
  ) {
    this.playerName = choice.playerName;
    this.playerColor = choice.playerColor;
    this.scene = setup.scene;
    this.camera = setup.camera;
    this.renderer = setup.renderer;
    this.sunLight = setup.sunLight;
    this.skyDome = setup.skyDome;
    this.physics = physics;

    // The course from the start screen, or a random one; `?track=Name` on
    // the URL preselects it there.
    const query = new URLSearchParams(window.location.search);
    // Nobody attacks the player for the first stretch after the start line; after it, bots may attack them at any time.
    this.aiCombatSettings.playerSafeUntil = pre.track.startDistance + PLAYER_SAFE_DISTANCE;
    // `?autopilot=1` starts with the bike driving itself — dev only, for
    // watching a whole race (and its end screen) without a hand on the keys.
    const startOnAutopilot = import.meta.env.DEV && query.get("autopilot") === "1";
    this.track = pre.track;
    this.surfaces = pre.surfaces;
    this.builtTrack = pre.builtTrack;
    this.postProcessing = pre.postProcessing;
    this.precipitation = pre.precipitation;
    const lamps = pre.lamps;
    this.stunts = new StuntSystem(this.track);
    window.addEventListener("resize", () => {
      this.postProcessing?.resize(window.innerWidth, window.innerHeight);
    });

    let lowest = Infinity;
    for (const p of this.track.samplePoints) lowest = Math.min(lowest, p.y);
    this.voidFallY = lowest - VOID_FALL_MARGIN;

    this.assets = assets;
    this.buildBikeVisualsFactory();

    this.input = new InputManager();
    this.mobileInput = new MobileInputManager();
    this.player = this.createField();
    this.player.bike.controller.setTransmissionMode(choice.transmission);
    if (choice.dayMode === "night") this.night = new NightLighting(this.scene, lamps, this.racers);

    // Drivers are assigned only once every racer exists, because the AI needs
    // to see the whole field in order to avoid it, and combat needs it to find
    // targets.
    this.combat = new CombatSystem(this.racers, (hit) => this.onHit(hit));
    this.playerController = new PlayerController(
      this.input,
      this.player.bike,
      this.combat,
      this.player,
      this.nitro,
      this.mobileInput,
    );
    this.playerAutopilot = new OpponentAI(
      this.player,
      this.track,
      this.racers,
      AUTOPILOT_PERSONALITY,
    );
    this.player.baseDriver = this.playerController;
    this.player.driver = this.playerController;
    if (startOnAutopilot) this.setAutopilot(true);

    let personalityIndex = 0;
    for (const racer of this.racers) {
      if (racer.isPlayer) continue;
      const personality = OPPONENT_PERSONALITIES[personalityIndex++];
      const behavior = new CombatBehavior(racer, this.racers, this.combat, personality, this.aiCombatSettings);
      this.combatBehaviors.push(behavior);
      racer.baseDriver = new OpponentAI(racer, this.track, this.racers, personality, behavior);
      racer.driver = racer.baseDriver;
    }

    this.cameraRig = new CameraRig(this.camera, this.physics, this.track);
    this.telemetry = import.meta.env.DEV ? new Telemetry(this.player, this.track, this.nitro) : null;
    if (this.telemetry) {
      console.info(`[telemetry] logging the player's bike at 10 Hz to logs/telemetry-${this.telemetry.session}.csv — press M to mark a moment`);
      window.addEventListener("beforeunload", () => void this.telemetry?.flush());
    }
    // The dev readout starts hidden even in dev — H brings it up. It sits
    // where the running order does, and the order is the thing to watch.
    this.hud = new HUD(false, this.mobileInput.active);
    this.mobileInput.setOnCameraTap(() => this.cycleCamera());
    this.mobileInput.setOnTouchCancel((note) => this.telemetry?.mark(note));
    this.endScreen = new EndScreen(
      () => this.restartRace(),
      // The renderer is built from the quality preset and never reconfigured
      // live, so "main menu" is a fresh page with the start screen.
      () => window.location.reload(),
      this.mobileInput.active,
    );
    this.pauseOverlay = this.createPauseOverlay();
    // No keyboard on a phone to hit space with — a tap anywhere that isn't
    // one of the touch controls pauses instead. One-directional on purpose:
    // resuming is only ever through the explicit "resume" button, so a
    // stray tap on the dimmed screen while paused can't accidentally
    // un-pause the race.
    this.mobileInput.setOnBackgroundTap(() => {
      if (!this.paused) this.setPaused(true);
    });

    if (import.meta.env.DEV) {
      this.setupDebugGui();
    }

    console.log(
      `[Phase 4] ${this.racers.length} riders on a ${this.track.raceLength.toFixed(0)}m race ` +
        `(${this.track.totalLength.toFixed(0)}m spline). Player starts P${PLAYER_GRID_SLOT + 1}. ` +
        `Space = pause, O = autopilot, T = manual/automatic (Q/E to shift in manual)` +
        `${import.meta.env.DEV ? ", H = dev readout" : ""}.`,
    );

  }

  /** Starts the frame loop; called once the loading screen has reached 100%. */
  begin(): void {
    // A first visit on a phone opens with the tutorial; `?tutorial=1` forces it for testing.
    const forced = new URLSearchParams(window.location.search).get("tutorial") === "1";
    if (forced || !hasSeenTutorial()) this.startTutorial(false);
    window.requestAnimationFrame(this.tick);
  }

  static async bootstrap(container: HTMLElement, choice: StartChoice, loading?: LoadingScreen): Promise<Game> {
    const report = (f: number, label: string): void => loading?.set(f, label);
    // Yield so the browser paints the bar between the (synchronous) build stages.
    const frame = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    report(0.02, "Starting engine…");
    await frame();
    const setup = createSceneSetup(container, QUALITY_PRESETS[choice.quality], { season: choice.season, dayMode: choice.dayMode });
    // Physics and assets are independent, so they load concurrently; assets
    // never reject, so this can't be the thing that stops the game starting.
    // Downloads are ~0..45% of the bar.
    let assetFraction = 0;
    const [physics, assets] = await Promise.all([
      PhysicsWorld.create().then((w) => {
        report(0.05, "Physics ready…");
        return w;
      }),
      loadAssets((f) => {
        assetFraction = f;
        report(0.05 + 0.4 * assetFraction, "Loading models…");
      }),
    ]);
    report(0.45, "Building track…");
    await frame();

    const { scene } = setup;
    const quality = QUALITY_PRESETS[choice.quality];
    const layout = pickTrack(choice.track);
    const track = new TrackDefinition(layout);
    console.info(
      `[track] "${layout.name}" — ${layout.description} (quality: ${choice.quality}, transmission: ${choice.transmission})`,
    );
    const lamps: LampRegistry = { lit: choice.dayMode === "night", positions: [] };
    const surfaces = new SurfaceRegistry();
    const builtTrack = buildTrack(physics, scene, track, surfaces, lamps);
    report(0.6, "Raising hills…");
    await frame();
    const hills = buildHills(track, quality, groundFillHeight(track));
    scene.add(hills.group);
    report(0.7, "Planting scenery…");
    await frame();
    scene.add(buildScenery(track, quality, hills.heightAt, lamps).group);
    scene.add(buildClouds(track, quality, lookFor(choice).cloudTint).group);
    report(0.78, "Filling the grandstands…");
    await frame();
    // The skinned rider, when rider.glb is present; every rider made after this wears it.
    const riderAsset = assets.get("rider");
    try {
      setRiderCharacter(riderAsset ? riderAsset.scene : null);
    } catch (error) {
      console.error(`[assets] rider model could not be used, keeping the procedural rider.\n${String(error)}`);
      setRiderCharacter(null);
    }
    // Fans at the start and finish lines wear the rider model, so they come after it is registered.
    scene.add(buildSpectators(track, []));
    // Season. Winter whitens everything built so far (not the bikes, made next) and snows;
    // rain only falls. Both streak past a box that follows the camera.
    if (choice.season === "winter") applySnow(scene);
    let precipitation: Precipitation | null = null;
    if (choice.season !== "summer") {
      precipitation = new Precipitation(choice.season === "winter" ? "snow" : "rain", quality, choice.dayMode === "night");
      scene.add(precipitation.object);
    }
    const postProcessing = quality.postProcessing
      ? createPostProcessing(setup.renderer, scene, setup.camera)
      : null;
    report(0.86, "Gridding up the riders…");
    await frame();

    const game = new Game(setup, physics, assets, choice, { track, surfaces, builtTrack, lamps, postProcessing, precipitation });
    report(0.94, "Compiling shaders…");
    await frame();
    try {
      await setup.renderer.compileAsync(scene, setup.camera);
    } catch {
      // Not fatal: shaders then compile on the first frame, as before.
    }
    await loading?.finish();
    game.begin();
    return game;
  }

  /**
   * Points `bikeVisuals` at the loaded model if there is one and it fits, and
   * at the placeholder otherwise.
   *
   * A model that fails to fit is reported and then ignored. That is deliberate:
   * the whole reason for loading assets separately from the game starting is so
   * that trying a candidate model costs nothing when it turns out to be
   * unsuitable — the race still runs, on boxes, with an explanation in the
   * console of exactly which node it couldn't find.
   */
  private buildBikeVisualsFactory(): void {
    const asset = this.assets.get("bike");
    if (!asset) {
      this.bikeVisuals = createPlaceholderBikeVisuals;
      return;
    }
    try {
      const { factory, report } = makeGltfBikeVisualsFactory(asset.scene, this.bikeFitting);
      this.bikeVisuals = factory;
      console.info(
        `[assets] bike model fitted via ${report.strategy}: ` +
          `wheelbase ${report.measuredWheelBase.toFixed(3)} model units -> scale x${report.autoScale.toFixed(4)}; ` +
          `heading ${report.headingDeg.toFixed(1)} deg corrected to +Z; ` +
          `wheel radius ${report.fittedWheelRadius.toFixed(3)}m vs ${report.expectedWheelRadius.toFixed(3)}m expected ` +
          `(a large gap here means the model's proportions differ from the physics bike).`,
      );
      if (report.strategy === "auto-split") {
        console.info(
          `[assets] the model had no per-wheel nodes, so ${report.splitTriangles} triangles were ` +
            `separated out of ${report.splitMeshes?.join(", ")} to make the wheels turn. ` +
            `Run \`npm run check:bike\` for the full fit report.`,
        );
        if (report.steering) {
          console.info(
            `[assets] steering assembly recovered: ${report.steering.parts} parts turn with the bars ` +
              `about a fork axis raked ${report.steering.rakeDeg.toFixed(1)} deg.`,
          );
        }
        if ((report.frontPoseDeg ?? 0) >= 0.5 || (report.rearPoseDeg ?? 0) >= 0.5) {
          console.info(
            `[assets] wheels were modelled off-axis (front ${report.frontPoseDeg?.toFixed(1)} deg, ` +
              `rear ${report.rearPoseDeg?.toFixed(1)} deg) and have been straightened.`,
          );
        }
      }
    } catch (error) {
      console.error(`[assets] bike model could not be fitted, using placeholder.\n${String(error)}`);
      this.bikeVisuals = createPlaceholderBikeVisuals;
    }
  }

  /** Re-fits the model and swaps every bike over to it, without touching the physics. */
  private refitBikeModel(): void {
    this.buildBikeVisualsFactory();
    for (const racer of this.racers) {
      racer.bike.setVisuals(this.bikeVisuals(racer.color));
    }
  }

  /** Builds the six-rider field on the starting grid (`StartGrid`), racers in slot order. */
  private createField(): Racer {
    let player: Racer | null = null;
    let personalityIndex = 0;

    for (let slot = 0; slot < GRID_COLUMNS * GRID_ROWS; slot++) {
      const pose = gridPose(this.track, slot);

      const isPlayer = slot === PLAYER_GRID_SLOT;
      const personality = isPlayer ? null : OPPONENT_PERSONALITIES[personalityIndex++];
      const playerColor = this.playerColor;
      const color = personality ? botColorFor(personality.color, playerColor) : playerColor;
      const name = personality?.name ?? this.playerName;

      const bike = new Bike(
        this.physics,
        this.surfaces,
        this.scene,
        pose.position,
        pose.rotation,
        color,
        this.bikeVisuals,
      );
      const rider = new RiderStateMachine(this.physics, this.scene, bike, color);
      const racer = new Racer(bike, name, isPlayer, color, rider);
      racer.updateTrackPosition(this.track);

      this.racers.push(racer);
      this.racerByCollider.set(bike.controller.chassisCollider.handle, racer);
      if (isPlayer) player = racer;
    }

    if (!player) throw new Error(`PLAYER_GRID_SLOT ${PLAYER_GRID_SLOT} is outside the grid`);
    return player;
  }

  /** A pause-screen button: a circle holding a line icon, with its label underneath. */
  private setIconLabel(button: HTMLButtonElement, icon: "play" | "gear" | "restart" | "quit" | "help", label: string, colour = "#fff", filled = false): void {
    const paths: Record<typeof icon, string> = {
      play: '<polygon points="7 4 20 12 7 20" fill="currentColor"/>',
      gear:
        '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
      restart: '<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>',
      help: '<circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
      quit: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
    };
    button.style.cssText = [
      "pointer-events:auto",
      "appearance:none",
      "cursor:pointer",
      "display:flex",
      "flex-direction:column",
      "align-items:center",
      "gap:8px",
      "width:96px",
      "padding:0",
      "background:none",
      "border:none",
      `color:${colour}`,
      "font:600 12px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace",
      "letter-spacing:0.08em",
      "text-transform:uppercase",
      "-webkit-tap-highlight-color:transparent",
    ].join(";");
    const circle = document.createElement("span");
    circle.style.cssText = `display:flex;align-items:center;justify-content:center;width:64px;height:64px;box-sizing:border-box;border-radius:50%;border:2px solid ${colour};background:${filled ? colour : "transparent"};color:${filled ? "#111" : colour}`;
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "26");
    svg.setAttribute("height", "26");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    svg.innerHTML = paths[icon];
    const text = document.createElement("span");
    text.textContent = label;
    circle.append(svg);
    button.replaceChildren(circle, text);
  }

  /**
   * Full-screen dim with a message, shown while paused. Sits above the HUD
   * but below lil-gui's own layer, so the tuning panel stays usable while the
   * world is frozen.
   */
  private createPauseOverlay(): HTMLDivElement {
    const mobile = this.mobileInput.active;
    const overlay = document.createElement("div");
    overlay.style.cssText = [
      "position:fixed",
      "inset:0",
      "display:none",
      "align-items:center",
      "justify-content:center",
      "flex-direction:column",
      "gap:10px",
      "background:rgba(0,0,0,0.8)",
      "color:#fff",
      "font:600 44px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace",
      "letter-spacing:0.18em",
      "text-shadow:0 2px 12px rgba(0,0,0,0.6)",
      "pointer-events:none",
      "z-index:20",
    ].join(";");

    overlay.style.setProperty("zoom", "var(--ui-scale, 1)");

    const title = document.createElement("div");
    title.textContent = "PAUSED";

    const quit = document.createElement("button");
    this.setIconLabel(quit, "quit", "Quit Race", "#ff4d4d");
    quit.addEventListener("click", () => window.location.reload());

    const resume = document.createElement("button");
    this.setIconLabel(resume, "play", "Resume", "#ffd21f", true);
    resume.addEventListener("click", () => this.setPaused(false));

    const restart = document.createElement("button");
    this.setIconLabel(restart, "restart", "Restart");
    restart.addEventListener("click", () => this.restartRace());

    const [controls, list] = this.createControlsList(mobile);

    const row = document.createElement("div");
    row.style.cssText = "display:flex;align-items:flex-start;justify-content:center;gap:12px;margin:8px 0";
    row.append(resume, controls, restart);
    const tutorial = document.createElement("button");
    this.setIconLabel(tutorial, "help", "Tutorial");
    // The replay on a keyboard also covers drift and the camera.
    tutorial.addEventListener("click", () => this.startTutorial(!mobile));
    row.append(tutorial, quit);

    overlay.append(title, row);
    const recenter = this.mobileInput.getCalibrateButton();
    if (recenter) overlay.append(recenter);
    if (!mobile) {
      // Desktop also has a keyboard shortcut.
      const hint = document.createElement("div");
      hint.textContent = "or press spacebar";
      hint.style.cssText =
        "font:400 15px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:0.08em;opacity:0.85";
      overlay.append(hint);
    }
    overlay.append(list);
    document.body.appendChild(overlay);
    return overlay;
  }

  /** A "Controls" button and the list it opens, for the pause screen: keys on desktop, touch controls on a phone. */
  private createControlsList(mobile: boolean): [HTMLButtonElement, HTMLDivElement] {
    const rows: Array<[string, string]> = mobile
      ? [
          ["Tilt", "Steer"],
          ["GAS", "Throttle"],
          ["BRAKE", "Brake / reverse"],
          ["NITRO", "Boost"],
          ["PUNCH", "Punch"],
          ["KICK", "Kick"],
          ["Camera icon", "Change view"],
          ["Middle tap", "Pause"],
        ]
      : [
          ["W / \u2191", "Throttle"],
          ["S / \u2193", "Brake / reverse"],
          ["A / \u2190", "Steer left"],
          ["D / \u2192", "Steer right"],
          ["P", "Punch"],
          ["K", "Kick"],
          ["L", "Block / duck"],
          ["N", "Nitro"],
          ["Shift + A / D", "Drift"],
          ["T", "Switch automatic / manual gearbox"],
          ["Q / E", "Shift down / up (manual gearbox)"],
          ["C", "Change camera"],
          ["O", "Autopilot on / off"],
          ["Space", "Pause / resume"],
        ];
    const list = document.createElement("div");
    list.style.cssText = [
      "display:none",
      // Two pairs a row on a phone, which is short of height in landscape.
      mobile ? "grid-template-columns:repeat(2,max-content max-content)" : "grid-template-columns:max-content 1fr",
      mobile ? "gap:4px 16px" : "gap:6px 22px",
      "padding:14px 22px",
      // Solid, so the race behind doesn't show through the text; the rest of the screen stays see-through.
      "background:#1b1d22",
      "border:1px solid rgba(255,255,255,0.25)",
      "border-radius:8px",
      `font:400 ${mobile ? 12 : 15}px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace`,
      "letter-spacing:0.04em",
      "text-shadow:none",
    ].join(";");
    for (const [keys, action] of rows) {
      const key = document.createElement("span");
      key.textContent = keys;
      key.style.cssText = "font-weight:700;color:#ff9f1c;text-align:right";
      const text = document.createElement("span");
      text.textContent = action;
      list.append(key, text);
    }
    const toggle = document.createElement("button");
    const setOpen = (open: boolean): void => {
      list.style.display = open ? "grid" : "none";
      this.setIconLabel(toggle, "gear", open ? "Hide" : "Controls");
    };
    setOpen(false);
    toggle.addEventListener("click", () => setOpen(list.style.display === "none"));
    this.hideControlsList = () => setOpen(false);
    return [toggle, list];
  }

  private cycleCamera(): void {
    this.hud.showCameraMode(CAMERA_LABELS[this.cameraRig.cycle()]);
  }

  private setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (paused) this.hideControlsList();
    this.pauseOverlay.style.display = paused ? "flex" : "none";
    this.engineAudio.setPaused(paused);
    this.mobileInput.setPaused(paused);
  }

  /**
   * Riders ordered by race position: those who have finished, in the order
   * they finished, then everyone still running, by distance covered.
   */
  private standings(): Racer[] {
    return [...this.racers].sort((a, b) => {
      if (a.hasFinished && b.hasFinished) return a.finishPosition - b.finishPosition;
      if (a.hasFinished) return -1;
      if (b.hasFinished) return 1;
      return b.distanceAlong - a.distanceAlong;
    });
  }

  /**
   * True while the player is riding against the road. Hysteresis: it turns on
   * once the nose points clearly backwards along the road and off as soon as
   * the bike has come round past sideways, so it doesn't flicker mid-turn.
   */
  private updateWrongWay(player: Racer): boolean {
    if (!this.flow.isRacing || !player.rider.isRiding || player.hasFinished || player.loopFeature) {
      this.wrongWayActive = false;
      return false;
    }
    this.tmpMinimapForward.copy(LOCAL_FORWARD).applyQuaternion(player.bike.worldQuaternion);
    const flat = Math.hypot(this.tmpMinimapForward.x, this.tmpMinimapForward.z);
    if (flat < 1e-6) return this.wrongWayActive;
    const alignment =
      (this.tmpMinimapForward.x * player.trackTangentX + this.tmpMinimapForward.z * player.trackTangentZ) / flat;
    this.wrongWayActive = alignment < (this.wrongWayActive ? -0.1 : -0.35);
    return this.wrongWayActive;
  }

  private updateHud(): void {
    const player = this.player;
    const controller = player.bike.controller;
    const speedKph = Math.abs(player.bike.forwardSpeed) * 3.6;
    const raced = player.distanceAlong - this.track.startDistance;

    const order = this.standings();
    const playerPosition = order.indexOf(player) + 1;
    const standings: HudStanding[] = order.map((racer) => ({
      name: racer.name,
      isPlayer: racer === player,
      hasFinished: racer.hasFinished,
      raceTime: racer.raceTime,
      gap: racer.distanceAlong - player.distanceAlong,
    }));

    const firstFinish = this.firstFinishTime();
    const combat = this.combat.snapshot(player);
    this.hud.update({
      trackName: this.track.name,
      speedKph,
      gear: controller.gear,
      manualTransmission: controller.transmissionMode === "manual",
      rpmNormalized: controller.rpmNormalized,
      position: playerPosition,
      fieldSize: this.racers.length,
      raceTime: this.flow.raceElapsed,
      progress: raced / this.track.raceLength,
      standings,
      nitro: { charge: this.nitro.charge, state: this.nitro.current },
      combat:
        combat.kind === null && !combat.blocking
          ? null
          : { kind: combat.kind, phase: combat.phase, cooldown: combat.cooldown, blocking: combat.blocking },
      recovering: !player.rider.isRiding,
      secondsToDnf:
        this.flow.isRacing && firstFinish !== null
          ? this.flow.deadline(firstFinish) - this.flow.raceElapsed
          : null,
      minimap: this.buildMinimapData(player),
      wrongWay: this.updateWrongWay(player),
      gForce: player.bike.controller.currentLoopRide ? player.bike.controller.currentLoopRide.gForce : null,
    });

    if (this.hud.debugVisible) {
      this.hud.setDebugText(
        [
          `surface   ${controller.surfaceName}`,
          `off-centre${player.lateralOffset >= 0 ? " +" : " "}${player.lateralOffset.toFixed(1)}m`,
          `rpm       ${controller.rpm.toFixed(0).padStart(5)}${this.engineAudio.isRunning ? "" : "   (audio: press a key)"}`,
          `rider     ${player.rider.current}`,
          `race      ${this.flow.current}`,
          this.autopilotEngaged ? "O         AUTOPILOT — press O to take back over" : "O         autopilot",
          `T         transmission: ${controller.transmissionMode}${controller.transmissionMode === "manual" ? " (Q/E to shift)" : ""}`,
          "X/Z       knock off self / nearest rival",
          `bots      attack you after ${PLAYER_SAFE_DISTANCE} m: ${this.aiCombatSettings.botsAttackPlayer ? "ON" : "off"}`,
          ...(this.telemetry
            ? [
                `telemetry ${this.telemetry.lastError ? "ERROR " + this.telemetry.lastError : `${this.telemetry.rowsWritten} rows`}` +
                  `  M = mark`,
              ]
            : []),
          "H         hide this readout",
        ].join("\n"),
      );
    }
  }

  /**
   * The minimap's local window: the road's actual left/right edges for
   * `±MINIMAP_RANGE` metres of the player's `distanceAlong` (built from
   * `TrackDefinition.sampleRights`, exactly like `TrackBuilder` builds the
   * real road/off-road bands, just without a collider), the player's world
   * position and current forward direction (what the map's rotation is
   * built from — see `HUD.drawMinimap`), and every racer's world position.
   */
  private buildMinimapData(player: Racer): MinimapData {
    const track = this.track;
    const centreIndex = track.sampleIndexAt(player.distanceAlong);
    const windowSamples = Math.ceil(MINIMAP_RANGE / track.sampleSpacing);
    const startIndex = Math.max(0, centreIndex - windowSamples);
    const endIndex = Math.min(track.samplePoints.length - 1, centreIndex + windowSamples);

    const trackSamples: MinimapTrackSample[] = [];
    for (let i = startIndex; i <= endIndex; i++) {
      const p = track.samplePoints[i];
      const r = track.sampleRights[i];
      trackSamples.push({
        leftX: p.x - r.x * ROAD_HALF_WIDTH,
        leftZ: p.z - r.z * ROAD_HALF_WIDTH,
        rightX: p.x + r.x * ROAD_HALF_WIDTH,
        rightZ: p.z + r.z * ROAD_HALF_WIDTH,
      });
    }

    if (player.loopFeature?.loop) {
      // Upside down the bike's own heading means nothing on a map; the loop runs straight along the road.
      this.tmpMinimapForward.copy(player.loopFeature.loop.heading);
    } else {
      this.tmpMinimapForward.copy(LOCAL_FORWARD).applyQuaternion(player.bike.worldQuaternion);
    }

    return {
      trackSamples,
      riders: this.racers.map((racer) => ({
        x: racer.bike.worldPosition.x,
        z: racer.bike.worldPosition.z,
        color: racer.color,
        isPlayer: racer.isPlayer,
      })),
      playerX: player.bike.worldPosition.x,
      playerZ: player.bike.worldPosition.z,
      playerForwardX: this.tmpMinimapForward.x,
      playerForwardZ: this.tmpMinimapForward.z,
    };
  }

  /** Race time of the first rider across the line, or null while nobody has finished. */
  private firstFinishTime(): number | null {
    let first: number | null = null;
    for (const racer of this.racers) {
      if (racer.hasFinished && (first === null || racer.raceTime < first)) first = racer.raceTime;
    }
    return first;
  }

  private setupDebugGui(): void {
    const gui = new GUI({ title: "Vehicle Tuning (dev only)" });
    const cfg = this.player.bike.controller.tuning;
    const applyWheelTuning = (): void => this.player.bike.controller.applyWheelTuning();

    const raceProxy = { autopilot: false };
    const race = gui.addFolder("Race");
    race
      .add(raceProxy, "autopilot")
      .name("player on autopilot (O)")
      .onChange((v: boolean) => this.setAutopilot(v))
      .listen();

    const drivetrain = gui.addFolder("Drivetrain");
    drivetrain.add(cfg, "maxEngineForce", 500, 8000, 50);
    drivetrain.add(cfg, "brakeForce", 2, 60, 1);
    drivetrain.add(cfg, "engineBrakeForce", 0, 20, 0.5).name("engine braking (lift-off)");
    drivetrain.add(cfg, "topSpeedEstimate", 10, 80, 1);
    drivetrain.add(cfg, "reverseTolerance", 0, 3, 0.1);
    drivetrain.close();

    const steerProxy = {
      maxSteerAngleDeg: THREE.MathUtils.radToDeg(cfg.maxSteerAngle),
      steerSpeedDeg: THREE.MathUtils.radToDeg(cfg.steerSpeed),
      steerSpeedAtTopSpeedDeg: THREE.MathUtils.radToDeg(cfg.steerSpeedAtTopSpeed),
    };
    const steering = gui.addFolder("Steering");
    steering
      .add(steerProxy, "maxSteerAngleDeg", 5, 60, 1)
      .name("lock at standstill")
      .onChange((v: number) => (cfg.maxSteerAngle = THREE.MathUtils.degToRad(v)));
    // The main knob for high-speed feel: lower = wider, calmer corners.
    steering.add(cfg, "maxLateralAccel", 4, 30, 0.5).name("cornering g-limit");
    steering.add(cfg, "maxYawRate", 0.3, 3, 0.05).name("max turn rate (rad/s)");
    steering
      .add(steerProxy, "steerSpeedDeg", 30, 720, 5)
      .name("bar rate (slow)")
      .onChange((v: number) => (cfg.steerSpeed = THREE.MathUtils.degToRad(v)));
    steering
      .add(steerProxy, "steerSpeedAtTopSpeedDeg", 10, 400, 5)
      .name("bar rate (fast)")
      .onChange((v: number) => (cfg.steerSpeedAtTopSpeed = THREE.MathUtils.degToRad(v)));

    const suspension = gui.addFolder("Suspension & Grip");
    suspension.add(cfg, "suspensionStiffness", 5, 100, 1).onChange(applyWheelTuning);
    suspension.add(cfg, "suspensionDamping", 0.1, 10, 0.1).onChange(applyWheelTuning);
    suspension.add(cfg, "sideFrictionStiffness", 0.1, 3, 0.05).onChange(applyWheelTuning);
    // Grip itself comes from whichever surface each wheel is on; this scales
    // both surfaces together so tuning it doesn't erase the road/off-road gap.
    suspension.add(cfg, "gripMultiplier", 0.2, 2.5, 0.05);
    suspension.add(cfg, "loadCompensationMax", 1, 5, 0.1).name("grip vs wheel load (1=off)");
    suspension.add(cfg, "slipRecoveryTorque", 0, 12000, 100).name("slide recovery");
    suspension.add(cfg, "slipRecoveryMaxTorque", 0, 8000, 100).name("slide recovery cap");
    suspension.add(cfg, "gradeFollowing", 0, 1, 0.05).name("follow grade (0=off)");
    suspension.close();

    const cam = this.cameraRig.chase.tuning;
    const camera = gui.addFolder("Chase Camera");
    camera.add(cam, "followDistance", 2, 14, 0.1).name("distance");
    camera.add(cam, "extraDistanceAtSpeed", 0, 8, 0.1).name("+ distance at speed");
    camera.add(cam, "followHeight", 0.5, 8, 0.1).name("height");
    camera.add(cam, "lookAheadAtSpeed", 0, 20, 0.5).name("look ahead at speed");
    camera.add(cam, "positionSmoothTime", 0.02, 0.8, 0.01).name("follow lag (s)");
    camera.add(cam, "fovAtSpeed", 60, 110, 1).name("FOV at speed");
    camera.add(cam, "rollFraction", 0, 1, 0.05).name("roll with lean");
    camera.close();

    // Only worth showing when there is a model to fit; with the placeholder
    // these numbers have nothing to act on.
    if (this.assets.has("bike")) {
      const fit = this.bikeFitting;
      const refit = (): void => this.refitBikeModel();
      const model = gui.addFolder("Bike Model Fitting");
      model.add(fit, "scaleAdjust", 0.2, 3, 0.01).name("scale x").onChange(refit);
      model.add(fit, "yawOffsetDeg", -180, 180, 15).name("yaw offset").onChange(refit);
      model.add(fit, "offsetX", -1, 1, 0.01).name("shift right/left").onChange(refit);
      model.add(fit, "offsetY", -1, 1, 0.01).name("shift up/down").onChange(refit);
      model.add(fit, "offsetZ", -1, 1, 0.01).name("shift fore/aft").onChange(refit);
      model.close();
    }

    const audioProxy = { volume: 0.2, muted: false };
    const audio = gui.addFolder("Audio");
    audio.add(audioProxy, "volume", 0, 1, 0.01).onChange((v: number) => this.engineAudio.setVolume(v));
    audio.add(audioProxy, "muted").onChange((v: boolean) => this.engineAudio.setMuted(v));
    audio.close();
  }

  /**
   * J: launches the bike (and rider) into the air, keeping its forward
   * speed — the big jump a log caught the bike making off a collision.
   * Only from the ground, so it can't be chained into flight, and not on the
   * grid before the start.
   */
  private bikeJump(racer: Racer): void {
    if (!racer.rider.isRiding || this.flow.current === RacePhase.COUNTDOWN) return;
    const controller = racer.bike.controller;
    if (!controller.wheelIsGrounded(0) && !controller.wheelIsGrounded(1)) return;
    const v = controller.chassisBody.linvel();
    controller.chassisBody.setLinvel({ x: v.x, y: BIKE_JUMP_SPEED, z: v.z }, true);
  }

  /**
   * B: the full-speed knockdown from the Drag Race log, from any point in a
   * race. Snaps the bike to `DEBUG_JUMP_SPEED` along its heading, then
   * applies the same sideways-and-up knock as X, so the tumble is the one a
   * 245 km/h knockdown produces whatever speed the bike was really doing.
   */
  private debugBigJump(racer: Racer | null): void {
    if (!racer || !racer.rider.isRiding) return;
    const body = racer.bike.controller.chassisBody;
    const heading = this.tmpKnock.copy(LOCAL_FORWARD).applyQuaternion(racer.bike.worldQuaternion);
    heading.y = 0;
    heading.normalize().multiplyScalar(DEBUG_JUMP_SPEED);
    body.setLinvel({ x: heading.x, y: body.linvel().y, z: heading.z }, true);
    this.debugKnockDown(racer);
  }

  /**
   * Debug-only knockdown, so the fall/recovery cycle can be exercised before
   * combat exists to trigger it. Sideways-and-up, which is what a punch from
   * an adjacent rider will produce in the next phase.
   */
  private debugKnockDown(racer: Racer | null): void {
    if (!racer || !racer.rider.isRiding) return;
    this.tmpKnock
      .copy(LOCAL_RIGHT)
      .applyQuaternion(racer.bike.worldQuaternion)
      .multiplyScalar(DEBUG_KNOCKDOWN_IMPULSE)
      .addScaledVector(WORLD_UP, DEBUG_KNOCKDOWN_IMPULSE * 0.35);
    racer.rider.knockOff(this.tmpKnock);
    console.log(
      `[Phase 5] ${racer.name} knocked off at ` +
        `${(Math.abs(racer.bike.forwardSpeed) * 3.6).toFixed(0)} km/h.`,
    );
  }

  /** Closest still-racing opponent to the player, for the debug knockdown key. */
  private nearestOpponent(): Racer | null {
    let best: Racer | null = null;
    let bestDistance = Infinity;
    for (const racer of this.racers) {
      if (racer.isPlayer || racer.hasFinished) continue;
      const distance = racer.bike.worldPosition.distanceTo(this.player.bike.worldPosition);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = racer;
      }
    }
    return best;
  }

  /** Reports a landed hit — a sound, and a line in the console for tuning. */
  private onHit(hit: HitEvent): void {
    if (this.tutorial && hit.attacker === this.player && hit.victim === this.buddy) {
      this.tutorial.onHit(hit.kind === AttackKind.KICK ? "kick" : "punch", hit.blocked);
    }
    if (hit.blocked) {
      const blockGain = Math.max(0, 1 - hit.victim.bike.worldPosition.distanceTo(this.player.bike.worldPosition) / 60);
      this.engineAudio.playPunch(blockGain * 0.6);
      return;
    }
    this.engineAudio.playImpact(hit.impulse / ATTACKS[hit.kind].knockback);
    // Quieter the further the fight is from the player's bike.
    const gain = Math.max(0, 1 - hit.victim.bike.worldPosition.distanceTo(this.player.bike.worldPosition) / 60);
    if (hit.kind === AttackKind.KICK) this.engineAudio.playKick(gain);
    else this.engineAudio.playPunch(gain);
    this.engineAudio.playFall(gain);
    console.log(
      `[${hit.attacker.isPlayer ? "Phase 6" : "Phase 7"}] ${hit.attacker.name} ${hit.kind}ed ${hit.victim.name} off ` +
        `(impulse ${hit.impulse.toFixed(0)}, closing ${hit.closingSpeed.toFixed(1)} m/s).`,
    );
  }

  /** Drives each rider's baton swing / standing kick from their combat state. */
  private syncStrikeVisuals(frameDelta: number): void {
    for (const racer of this.racers) {
      const snapshot = this.combat.snapshot(racer);
      const swinging = snapshot.phase === AttackPhase.ACTIVE && snapshot.kind !== null;
      if (swinging && !this.wasSwinging.get(racer) && snapshot.kind !== null) {
        const gain = Math.max(0, 1 - racer.bike.worldPosition.distanceTo(this.player.bike.worldPosition) / 60);
        this.engineAudio.playWhoosh(snapshot.kind === AttackKind.KICK, gain);
      }
      this.wasSwinging.set(racer, swinging);
      // Eased so the duck reads as a movement rather than a snap.
      const duck = this.duckAmount.get(racer) ?? 0;
      const nextDuck = snapshot.guarding
        ? Math.min(1, duck + DUCK_RATE * frameDelta)
        : Math.max(0, duck - DUCK_RATE * frameDelta);
      this.duckAmount.set(racer, nextDuck);
      racer.rider.setDuck(nextDuck);
      const over = this.overDuckAmount.get(racer) ?? 0;
      const nextOver = snapshot.overDuck
        ? Math.min(1, over + DUCK_RATE * frameDelta)
        : Math.max(0, over - DUCK_RATE * frameDelta);
      this.overDuckAmount.set(racer, nextOver);
      if (snapshot.phase === AttackPhase.IDLE || snapshot.kind === null) {
        racer.rider.setAttack(null, 0, 0, ATTACKS[AttackKind.PUNCH]);
        continue;
      }
      const definition = ATTACKS[snapshot.kind];
      const elapsed = attackDuration(definition) - snapshot.cooldown;
      // With no target in reach `side` is 0; throw on the side the rider is
      // leaning toward so the swing still reads as intent.
      const side = snapshot.side !== 0 ? snapshot.side : racer.bike.leanAngle >= 0 ? 1 : -1;
      racer.rider.setAttack(snapshot.kind, side, elapsed, definition, nextOver);
    }
  }

  private setAutopilot(engaged: boolean): void {
    this.autopilotEngaged = engaged;
    this.player.baseDriver = engaged ? this.playerAutopilot : this.playerController;
    // A finished rider's bike is braking to a stop; leave that driver alone.
    if (!this.player.hasFinished) this.player.driver = this.player.baseDriver;
  }

  /**
   * T: manual/automatic, mid-race — the player only; bots never leave
   * automatic. No re-sync needed on the way into manual: automatic keeps the
   * gear matched to road speed at every step, so whatever gear is current
   * when the key is pressed is already the right one to inherit.
   */
  private toggleTransmissionMode(): void {
    const controller = this.player.bike.controller;
    const next = controller.transmissionMode === "manual" ? "automatic" : "manual";
    controller.setTransmissionMode(next);
    console.info(`[transmission] ${next}`);
  }

  /**
   * "Race Again": everyone back on the grid, on their bikes, with nothing
   * remembered — attacks in progress, chases, cooldowns, the nitro bar, the
   * finishing order — and the countdown started. No bodies are created or
   * destroyed here (a ragdoll mid-fall is despawned by the remount), which
   * is what `npm run sim:flow` checks.
   */
  private restartRace(): void {
    for (let slot = 0; slot < this.racers.length; slot++) {
      const racer = this.racers[slot];
      const pose = gridPose(this.track, slot);
      racer.restart(pose.position, pose.rotation, this.track);
    }
    this.combat.resetAll();
    for (const behavior of this.combatBehaviors) behavior.reset();
    this.nitro.reset();
    this.player.bike.controller.setBoost(false);
    this.cameraRig.setReversed(false);
    this.finishedCount = 0;
    this.raceClock = 0;
    this.endScreenTimer = -1;
    this.celebrationTime = -1;
    this.player.rider.setCelebration(null);
    this.endScreen.hide();
    this.setRaceUiVisible(true);
    this.flow.restart();
    this.setPaused(false);
    console.log("[Phase 8] race restarted — everyone back on the grid.");
  }

  /**
   * Puts everyone back on the grid, then starts the player on the road 45 m past the line for the
   * tutorial. The other riders are held on the grid until it is over; the one the tutorial needs
   * is moved in beside the player when its step comes.
   */
  private startTutorial(advanced: boolean): void {
    this.restartRace();
    this.buddy = null;
    this.buddyCount = 0;
    this.tutorialStall = 0;
    const distance = this.track.startDistance + TUTORIAL_START_OFFSET;
    this.player.bike.teleport(this.track.spawnPoint(distance, 0, 1.0), this.track.spawnRotation(distance));
    this.player.resetProjection();
    this.player.updateTrackPosition(this.track);
    this.countdown.hide();
    const touch = this.mobileInput.active;
    this.tutorial = new Tutorial({
      touch,
      playerSpeed: () => this.player.bike.forwardSpeed,
      gasHeld: () => this.mobileInput.throttle > 0 || this.input.isAnyDown(TUTORIAL_KEYS.gas),
      brakeHeld: () => this.mobileInput.throttle < 0 || this.input.isAnyDown(TUTORIAL_KEYS.brake),
      driftHeld: () => this.input.isAnyDown(TUTORIAL_KEYS.drift),
      steer: () => this.steerInput(),
      tiltReady: () => !touch || this.mobileInput.tiltReady,
      enableTilt: () => this.mobileInput.requestTilt(),
      recenterTilt: () => this.mobileInput.recenter(),
      wasPressed: (control) =>
        control === "kick"
          ? this.mobileInput.wasKickPressed() || this.input.wasJustPressed("KeyK")
          : control === "punch"
            ? this.mobileInput.wasPunchPressed() || this.input.wasJustPressed("KeyP")
            : control === "nitro"
              ? this.mobileInput.wasNitroPressed() || this.input.wasJustPressed("KeyN")
              : this.input.wasJustPressed("KeyC"),
      nitroActive: () => this.nitro.isActive,
      spawnBuddy: (again) => this.spawnTutorialBuddy(again),
      buddyBeside: () => this.buddyIsBeside(),
      releaseBuddy: () => {
        if (this.buddy) this.buddy.driver = new IdleDriver(this.buddy);
      },
      setFocus: (allowed, highlight) => this.setTutorialFocus(allowed, highlight),
      show: (card) => (card ? this.tutorialOverlay.show(card) : this.tutorialOverlay.hide()),
      finish: () => this.endTutorial(),
    }, advanced);
    this.hud.setTutorialMode(true);
    this.tutorial.start();
  }

  /** Back to a normal race, with the countdown, after the tutorial is finished or skipped. */
  private endTutorial(): void {
    markTutorialSeen();
    this.tutorial = null;
    this.buddy = null;
    this.tutorialFrozen = false;
    this.setTutorialFocus(null, null);
    this.tutorialOverlay.hide();
    this.hud.setTutorialMode(false);
    this.engineAudio.setPaused(false);
    this.restartRace();
  }

  /**
   * Most keys and buttons are locked during the tutorial, reverse included, and the race clock that
   * drives the normal stuck rescue is stopped. So a player who has run into a fence while the tutorial
   * is pushing them forward would be stuck for good: put them back on the road instead.
   */
  private checkTutorialStall(): void {
    const player = this.player;
    const tryingToMove =
      (this.tutorial?.cruise ?? false) ||
      this.mobileInput.throttle > 0 ||
      this.input.isAnyDown(TUTORIAL_KEYS.gas);
    if (!player.rider.isRiding || !tryingToMove || Math.abs(player.bike.forwardSpeed) > 1) {
      this.tutorialStall = 0;
      return;
    }
    this.tutorialStall += FIXED_DT;
    if (this.tutorialStall >= TUTORIAL_STALL_SECONDS) {
      this.tutorialStall = 0;
      this.rescue(player, "was stuck in the tutorial");
    }
  }

  /** Tilt plus the steering keys, summed and clamped the way `PlayerController` does. */
  private steerInput(): number {
    const keys =
      (this.input.isAnyDown(STEER_KEYS_RIGHT) ? 1 : 0) - (this.input.isAnyDown(STEER_KEYS_LEFT) ? 1 : 0);
    return THREE.MathUtils.clamp(keys + this.mobileInput.steer, -1, 1);
  }

  /**
   * Limits the touch controls and the keyboard to what the current step teaches. Steering stays
   * live on a keyboard throughout, as tilt does on a phone. `null` puts everything back.
   */
  private setTutorialFocus(allowed: TutorialControl[] | null, highlight: TutorialControl | null): void {
    const touchControl = (c: TutorialControl | null): c is ControlName => c !== null && c !== "drift";
    this.mobileInput.setTutorialFocus(
      allowed ? allowed.filter(touchControl) : null,
      touchControl(highlight) ? highlight : null,
    );
    this.input.setAllowedKeys(
      allowed ? [...STEER_KEYS_LEFT, ...STEER_KEYS_RIGHT, ...allowed.flatMap((c) => TUTORIAL_KEYS[c])] : null,
    );
  }

  /** Steady throttle toward the cruise speed, with the player's own steering still applied. */
  private cruisePlayer(): void {
    const bike = this.player.bike;
    const throttle = this.nitro.isActive
      ? 1
      : THREE.MathUtils.clamp((TUTORIAL_CRUISE_SPEED - bike.forwardSpeed) * CRUISE_GAIN, 0, 1);
    bike.setInput(throttle, this.steerInput());
  }

  /** Moves the next opponent to just behind the player, up to speed, to close in alongside. */
  private spawnTutorialBuddy(again: boolean): void {
    if (!again || !this.buddy) {
      const bots = this.racers.filter((racer) => !racer.isPlayer);
      this.buddy = bots[this.buddyCount++ % bots.length];
    }
    const buddy = this.buddy;
    const player = this.player;
    // The side of the player with more road.
    const side = player.lateralOffset > 0 ? -1 : 1;
    const limit = ROAD_HALF_WIDTH - 1.5;
    const distance = Math.max(this.track.startDistance, player.distanceAlong - BUDDY_START_BEHIND);
    const lateral = THREE.MathUtils.clamp(player.lateralOffset + side * BUDDY_SIDE_GAP, -limit, limit);
    if (!buddy.rider.isRiding) buddy.rider.forceRemount();
    buddy.bike.teleport(this.track.spawnPoint(distance, lateral, 1.0), this.track.spawnRotation(distance));
    buddy.resetProjection();
    buddy.updateTrackPosition(this.track);
    // Teleporting leaves the bike at rest; give it the player's speed along its own heading.
    const heading = this.tmpKnock.copy(LOCAL_FORWARD).applyQuaternion(buddy.bike.worldQuaternion).setY(0).normalize();
    const speed = Math.max(0, player.bike.forwardSpeed);
    const body = buddy.bike.controller.chassisBody;
    body.setLinvel({ x: heading.x * speed, y: 0, z: heading.z * speed }, true);
    buddy.bike.controller.setHandbrake(false);
    buddy.driver = new BuddyDriver(buddy, player, side);
  }

  /** The tutorial's rider is level with the player, close enough that a strike reaches, and at a matching speed. */
  private buddyIsBeside(): boolean {
    const buddy = this.buddy;
    if (!buddy || !buddy.rider.isRiding) return false;
    const player = this.player;
    const forward = this.tmpKnock.copy(LOCAL_FORWARD).applyQuaternion(player.bike.worldQuaternion).setY(0).normalize();
    const right = this.tmpMinimapForward.copy(LOCAL_RIGHT).applyQuaternion(player.bike.worldQuaternion).setY(0).normalize();
    const dx = buddy.bike.worldPosition.x - player.bike.worldPosition.x;
    const dz = buddy.bike.worldPosition.z - player.bike.worldPosition.z;
    const along = dx * forward.x + dz * forward.z;
    const across = Math.abs(dx * right.x + dz * right.z);
    const speedGap = Math.abs(buddy.bike.forwardSpeed - player.bike.forwardSpeed);
    return Math.abs(along) < 1.2 && across > 1.0 && across < 1.9 && speedGap < 2.5;
  }

  /** The race just ended for the player: log it, and queue the end screen. */
  private onRaceEnd(): void {
    const result = this.flow.outcome;
    // On a timeout the player is still riding; take the bike off them the
    // same way the finish line does, so the world winds down behind the
    // screen instead of carrying on with a ghost at the controls.
    if (result === RaceResult.DNF) this.player.driver = new BrakeToStopDriver(this.player.bike);
    if (result === RaceResult.WIN && this.player.rider.isRiding) {
      // The winner celebrates first; the dim overlay and the standings come once it is done.
      this.celebrationTime = 0;
    } else {
      this.endScreenTimer = END_SCREEN_DELAY;
    }
    if (result === RaceResult.WIN) this.engineAudio.playVictory();
    console.log(
      `[Phase 8] race over: ${result} — P${this.flow.position} of ${this.racers.length} ` +
        `at ${this.flow.raceElapsed.toFixed(2)}s.`,
    );
  }

  private setRaceUiVisible(visible: boolean): void {
    this.hud.setVisible(visible);
    this.mobileInput.setControlsVisible(visible);
  }

  private showEndScreen(): void {
    const result = this.flow.outcome;
    if (result === null) return;
    // A phone screen is too small for the race display behind the results.
    if (this.mobileInput.active) this.setRaceUiVisible(false);
    this.endScreen.show({
      result,
      position: this.flow.position,
      fieldSize: this.racers.length,
      raceTime: result === RaceResult.DNF ? this.flow.raceElapsed : this.player.raceTime,
      standings: this.endScreenStandings(),
    });
  }

  private endScreenStandings(): { name: string; isPlayer: boolean; hasFinished: boolean; raceTime: number }[] {
    return this.standings().map((racer) => ({
      name: racer.name,
      isPlayer: racer === this.player,
      hasFinished: racer.hasFinished,
      raceTime: racer.raceTime,
    }));
  }

  /**
   * Puts a rider back on the road. Used both for falling off the world and
   * for sitting motionless — the phase's verification requires that no bot
   * ends up permanently stuck, and with no combat yet there is nothing else
   * that could free one.
   */
  private rescue(racer: Racer, reason: string): void {
    // Never rescue to before the start line — there's road there, but a rider
    // put too far back would have wheels hanging off the end of the ribbon.
    const rescueDistance = THREE.MathUtils.clamp(
      this.track.safeRescueDistance(racer.distanceAlong - 5),
      this.track.startDistance,
      this.track.finishDistance,
    );
    racer.bike.teleport(
      this.track.spawnPoint(rescueDistance, 0, 1.5),
      this.track.spawnRotation(rescueDistance),
    );
    // A rider mid-fall would otherwise be left standing in a field while
    // their bike teleports away from them.
    if (!racer.rider.isRiding) racer.rider.forceRemount();
    racer.resetProjection();
    console.warn(
      `[Phase 4] ${racer.name} ${reason}; recovered to ${rescueDistance.toFixed(0)}m along the track.`,
    );
  }

  /** True once a racer's wheels have sat in the river long enough to be put back on the road. */
  private drowned(racer: Racer): boolean {
    if (!StuntSystem.inWater(racer)) {
      this.waterSeconds.delete(racer);
      return false;
    }
    const seconds = (this.waterSeconds.get(racer) ?? 0) + FIXED_DT;
    this.waterSeconds.set(racer, seconds);
    return seconds >= DROWN_SECONDS;
  }

  /**
   * Polls the finish sensor for every rider at once. The per-rider
   * `hasFinished` guard is what makes this fire exactly once each — a sensor
   * reports an overlap on every step a body is inside it, not just the step
   * it entered.
   */
  private checkFinish(): void {
    if (this.finishedCount >= this.racers.length) return;
    this.physics.world.intersectionPairsWith(this.builtTrack.finishSensor, (other) => {
      const racer = this.racerByCollider.get(other.handle);
      if (!racer || racer.hasFinished) return;
      racer.finishRace(this.raceClock, ++this.finishedCount);
      console.log(
        `[Phase 4] P${racer.finishPosition}  ${racer.name}  ${racer.raceTime.toFixed(2)}s`,
      );
      // Requested directly: once the player crosses the line, watch who
      // finishes next instead of staring at the empty road ahead.
      if (racer.isPlayer) this.cameraRig.setReversed(true);
    });
  }

  private readonly tick = (now: number): void => {
    // An exception here would otherwise stop the loop being rescheduled and
    // leave a frozen, rendered frame on screen with no visible error — which
    // reads as "the controls stopped working" rather than as a crash.
    try {
      this.step(now);
    } catch (error) {
      showFatalError("Crashed during the game loop", error);
      return;
    }
    window.requestAnimationFrame(this.tick);
  };

  private step(now: number): void {
    // Edge-detected here rather than through `InputManager.wasJustPressed`,
    // because that flag is cleared by `endStep()` inside the fixed-step loop —
    // which doesn't run while paused (so the key would never clear and the
    // game would immediately unpause), and doesn't run at all on a frame with
    // zero physics steps (so one press could toggle twice).
    const pauseKeyDown = this.input.isDown("Space");
    if (pauseKeyDown && !this.pauseKeyWasDown) this.setPaused(!this.paused);
    this.pauseKeyWasDown = pauseKeyDown;

    // A phone held upright is looking at the "rotate" animation: the countdown doesn't start until
    // it is turned, and turning it upright mid-race pauses.
    const upright = this.mobileInput.needsRotate;
    if (upright && this.flow.isRacing) this.setPaused(true);

    if (this.paused || upright) {
      // Still drain the accumulator, so the time spent paused isn't banked up
      // and replayed as a burst of physics steps the moment we resume.
      this.accumulator.beginFrame(now);
      this.render();
      return;
    }

    let steps = this.accumulator.beginFrame(now);
    // The tutorial holds the world still, but the frame still draws (the camera settles) and the clock drains.
    const tutorial = this.tutorial;
    if (tutorial?.active) {
      tutorial.update(this.accumulator.frameDelta);
      if (tutorial.active && tutorial.frozen) steps = 0;
    }
    const practice = this.tutorial?.active ?? false;
    const frozen = practice && steps === 0 && (this.tutorial?.frozen ?? false);
    if (frozen !== this.tutorialFrozen) {
      this.tutorialFrozen = frozen;
      this.engineAudio.setPaused(frozen);
    }

    for (let i = 0; i < steps; i++) {
      if (this.input.wasJustPressed("KeyO")) this.setAutopilot(!this.autopilotEngaged);
      if (this.input.wasJustPressed("KeyT")) this.toggleTransmissionMode();
      if (this.input.wasJustPressed("KeyC")) this.cycleCamera();
      if (this.input.wasJustPressed("KeyX")) this.debugKnockDown(this.player);
      if (this.input.wasJustPressed("KeyJ")) this.bikeJump(this.player);
      if (this.input.wasJustPressed("KeyB")) this.debugBigJump(this.player);
      if (this.input.wasJustPressed("KeyZ")) this.debugKnockDown(this.nearestOpponent());
      if (this.input.wasJustPressed("KeyM")) this.telemetry?.mark();
      if (import.meta.env.DEV && this.input.wasJustPressed("KeyH")) this.hud.toggleDebug();

      const phase = this.flow.current;
      if (practice) {
        // Practice: the player and the tutorial's rider are loose; everyone else waits on the grid.
        const live = (racer: Racer): boolean => racer === this.player || racer === this.buddy;
        for (const racer of this.racers) {
          racer.bike.controller.setHandbrake(!live(racer));
          if (!live(racer)) {
            racer.rider.tick(FIXED_DT);
            racer.bike.setInput(0, 0);
          }
        }
        this.nitro.tick(FIXED_DT);
        for (const racer of this.racers) if (live(racer)) racer.tickDriver(FIXED_DT);
        if (this.tutorial?.cruise && this.player.rider.isRiding) this.cruisePlayer();
        this.checkTutorialStall();
        this.player.bike.controller.setBoost(this.nitro.isActive, this.nitro.isTurbo, this.nitro.isHyper);
      } else if (phase === RacePhase.COUNTDOWN) {
        // Bikes sit on the grid with the engines idling and the brakes on:
        // physics runs so the suspension settles, but nobody — player or
        // bot — gets the controls, and nobody rolls if the grid is on a grade.
        for (const racer of this.racers) {
          racer.rider.tick(FIXED_DT);
          racer.bike.setInput(0, 0);
          racer.bike.controller.setHandbrake(true);
        }
      } else {
        for (const racer of this.racers) racer.bike.controller.setHandbrake(false);
        // The bar drains and refills on its own clock, whatever the rider is
        // doing — braking, or even lying in the grass. Only the *effect* is
        // gated on riding, via the controller ignoring boost without throttle.
        this.nitro.tick(FIXED_DT);
        for (const racer of this.racers) racer.tickDriver(FIXED_DT);
        this.player.bike.controller.setBoost(this.nitro.isActive, this.nitro.isTurbo, this.nitro.isHyper);
      }
      this.combat.tick(FIXED_DT);
      for (const racer of this.racers) racer.bike.prePhysicsStep(FIXED_DT);
      this.physics.step();
      for (const racer of this.racers) racer.bike.postPhysicsStep();
      this.stunts.update(this.racers);
      this.input.endStep();
      this.mobileInput.endStep();

      for (const racer of this.racers) racer.updateTrackPosition(this.track);
      if (phase !== RacePhase.COUNTDOWN || practice) {
        this.raceClock += FIXED_DT;
        const graceElapsed = this.flow.raceElapsed > STUCK_GRACE_SECONDS;
        // Track positions are current for this step; sampling before the
        // update would be one step stale, which at 10 Hz is invisible.
        this.telemetry?.tick(FIXED_DT);
        for (const racer of this.racers) {
          if (racer.hasFinished) continue;
          if (racer.bike.worldPosition.y <= this.voidFallY) {
            this.rescue(racer, "fell off the world");
          } else if (this.drowned(racer)) {
            this.rescue(racer, "fell in the river");
          } else if (racer.updateStuck(FIXED_DT, graceElapsed)) {
            this.rescue(racer, "was stuck");
          }
        }
        this.checkFinish();
      }

      const order = this.standings();
      // The countdown and the race clock wait until the tutorial is over.
      const ended = practice ? false : this.flow.tick(FIXED_DT, {
        playerFinished: this.player.hasFinished,
        playerPosition: order.indexOf(this.player) + 1,
        firstFinishTime: this.firstFinishTime(),
        fieldSize: this.racers.length,
      });
      // At the green light, take the way the phone is held now as straight ahead. The first reading
      // may have been taken while it was still upright.
      if (phase === RacePhase.COUNTDOWN && this.flow.isRacing) this.mobileInput.recenter();
      if (ended) this.onRaceEnd();
      if (this.endScreenTimer > 0) {
        this.endScreenTimer -= FIXED_DT;
        if (this.endScreenTimer <= 0) this.showEndScreen();
      }
      if (this.celebrationTime >= 0) {
        this.celebrationTime += FIXED_DT;
        this.player.rider.setCelebration(this.celebrationTime);
        if (this.celebrationTime >= CELEBRATION_SECONDS + 0.2) {
          this.celebrationTime = -1;
          this.showEndScreen();
        }
      }
    }

    const frameDelta = this.accumulator.frameDelta;
    // Held by the tutorial: no physics step ran, so the leftover fraction of a step changes every frame and
    // blending the last two states by it would shake every rider. Draw the latest state, still.
    const drawAlpha = frozen ? 1 : this.accumulator.alpha;
    const drawDelta = frozen ? 0 : frameDelta;
    for (const racer of this.racers) {
      racer.bike.syncRender(drawAlpha, drawDelta);
      racer.rider.syncRender(drawAlpha);
    }
    // The camera watches the rider, not the bike, once they've been thrown off.
    for (const racer of this.racers) racer.rider.setDetailDistance(this.camera.position.distanceTo(racer.bike.worldPosition));
    this.cameraRig.update(this.player.bike, this.player.rider.cameraPosition, frameDelta, {
      riding: this.player.rider.isRiding,
      distanceAlong: this.player.distanceAlong,
    });
    this.animationClock += frameDelta;
    this.builtTrack.animate(this.animationClock);
    this.precipitation?.update(this.animationClock, this.camera.position);
    this.night?.update(this.player, this.camera, this.cameraRig.mode === "trackside");
    // The traffic light by the start line: red, then amber for the last two seconds, then green.
    const phaseNow = this.flow.current;
    const light =
      practice ? "off" : phaseNow === RacePhase.COUNTDOWN ? (this.flow.countdown > 2 ? "red" : "yellow") : phaseNow === RacePhase.RACING ? "green" : "off";
    this.builtTrack.setStartLight(light);
    if (light !== this.lastStartLight) {
      if (light === "yellow") this.engineAudio.playBlip();
      else if (light === "green" && this.lastStartLight === "yellow") this.engineAudio.playGoBeep();
      this.lastStartLight = light;
    }
    focusSunOn(this.sunLight, this.player.rider.cameraPosition);
    positionSkyDome(this.skyDome, this.camera.position);
    this.syncStrikeVisuals(frameDelta);
    this.updateAudio();
    this.updateHud();
    if (this.flow.current === RacePhase.FINISHED) {
      this.countdown.hide();
      this.endScreen.updateStandings(this.endScreenStandings());
    } else if (practice) {
      this.countdown.hide();
    } else {
      this.countdown.update(this.flow.countdown, this.flow.raceElapsed);
    }

    this.render();
  }

  /** Routes through the Phase 9 post-processing chain when it's built, straight to the canvas otherwise. */
  private render(): void {
    if (this.postProcessing) this.postProcessing.render();
    else this.renderer.render(this.scene, this.camera);
  }

  private updateAudio(): void {
    const controller = this.player.bike.controller;
    if (!this.player.rider.isRiding) {
      this.engineAudio.update(0, 0, 0);
      this.engineAudio.setSkid(0);
      return;
    }
    const speedRatio = Math.abs(this.player.bike.forwardSpeed) / controller.tuning.topSpeedEstimate;
    this.engineAudio.update(
      controller.rpmNormalized,
      Math.max(0, controller.debugInputs.throttle),
      speedRatio,
      controller.gear,
    );

    // Screech on a hard stop (brake held while still moving fast) or a slide.
    const braking = Math.max(0, -controller.debugInputs.throttle);
    const speed = Math.abs(this.player.bike.forwardSpeed);
    const hardStop = braking > 0.6 && controller.forwardSpeed > 8 ? braking * clamp01Audio((speed - 8) / 20) : 0;
    const slide = controller.isDrifting || Math.abs(controller.slipAngle) > 0.25 ? clamp01Audio(speed / 15) : 0;
    this.engineAudio.setSkid(Math.max(hardStop, slide));
  }
}

function clamp01Audio(value: number): number {
  return Math.max(0, Math.min(1, value));
}
