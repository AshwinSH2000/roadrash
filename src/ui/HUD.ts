import { NitroState } from "../entities/Nitro";
import { AttackPhase } from "../combat/CombatSystem";
import type { AttackKind } from "../combat/AttackDefinitions";
import { DISPLAY, MONO, PANEL_BG, el, formatRaceTime } from "./dom";

/**
 * The in-race HUD: position and race clock top-left with the running order
 * under them, the course and a progress bar top-centre, speed and gear
 * bottom-centre, the nitro bar bottom-left. Everything a rider needs at a
 * glance and nothing that needs reading.
 *
 * The old debug readout survives as a dev-only panel (`setDebugText`),
 * hidden until H is pressed, because the tuning work still leans on it.
 */

export interface HudStanding {
  name: string;
  isPlayer: boolean;
  hasFinished: boolean;
  raceTime: number;
  /** Metres ahead (+) or behind (−) the player. */
  gap: number;
}

/** One rider's world position for the minimap — everything it needs to place a dot, nothing else. */
export interface MinimapRider {
  x: number;
  z: number;
  /** 0xRRGGBB — the same colour as the rider's bike and jacket, so the map and the world agree. */
  color: number;
  isPlayer: boolean;
}

/**
 * The road's left/right edges at one point along the centreline, in world
 * space, already offset by the road's half-width — `Game.ts` builds these
 * from `TrackDefinition.sampleRights` so the minimap itself never needs to
 * know how wide the road is or which way is "right". Ordered along the
 * track, so consecutive samples are the ribbon's actual next segment.
 */
export interface MinimapTrackSample {
  leftX: number;
  leftZ: number;
  rightX: number;
  rightZ: number;
}

export interface MinimapData {
  /** The local window of road centred on the player — see `MINIMAP_RANGE`. */
  trackSamples: readonly MinimapTrackSample[];
  /** Every racer, the player included. */
  riders: readonly MinimapRider[];
  /** The player's own world position — everything above is drawn relative to this. */
  playerX: number;
  playerZ: number;
  /** The player's current forward direction in the world (X/Z, need not be unit length) — this is what points straight up on the map, so the map rotates as the player turns rather than the player's dot. */
  playerForwardX: number;
  playerForwardZ: number;
}

/** Metres ahead/behind the player the minimap's window covers — a fixed local slice, not the whole course. */
export const MINIMAP_RANGE = 200;

export interface HudData {
  trackName: string;
  speedKph: number;
  gear: number;
  /** True only in manual transmission — gates the rpm readout below; automatic's HUD is unchanged (gear only). */
  manualTransmission: boolean;
  /** 0..1 between idle and redline — only read/shown when `manualTransmission` is true. */
  rpmNormalized: number;
  position: number;
  fieldSize: number;
  raceTime: number;
  /** 0..1 along the race distance. */
  progress: number;
  standings: readonly HudStanding[];
  nitro: { charge: number; state: NitroState };
  combat: { kind: AttackKind | null; phase: AttackPhase; cooldown: number; blocking: boolean } | null;
  /** True while the player is off the bike, so the HUD can say so. */
  recovering: boolean;
  /** Seconds left before a DNF, or null while nobody has finished. */
  secondsToDnf: number | null;
  minimap: MinimapData;
  /** True while the player is riding against the direction of the road. */
  wrongWay: boolean;
  /** The rider's felt g-force while on a loop, null otherwise. */
  gForce: number | null;
}

/** A square panel — `±MINIMAP_RANGE` metres of forward/back range sets the scale for both axes, so a curve draws at its true proportions rather than being stretched to fit a non-square shape. */
const MINIMAP_SIZE = 180;
const MINIMAP_DOT_RADIUS = 4;
const MINIMAP_PLAYER_DOT_RADIUS = 6;

export class HUD {
  private readonly nodes: HTMLElement[] = [];

  private readonly position: HTMLDivElement;
  private readonly clock: HTMLDivElement;
  private readonly deadline: HTMLDivElement;
  private readonly standings: HTMLDivElement;
  private readonly course: HTMLDivElement;
  private readonly progressFill: HTMLDivElement;
  private readonly progressMarker: HTMLDivElement;
  private readonly speed: HTMLDivElement;
  private readonly gear: HTMLDivElement;
  /** Only shown in manual mode — see `HudData.manualTransmission`. */
  private readonly rpm: HTMLDivElement;
  private readonly status: HTMLDivElement;
  private readonly wrongWay: HTMLDivElement;
  private readonly cameraLabel: HTMLDivElement;
  private cameraLabelTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly gForce: HTMLDivElement;
  private readonly gForceValue: HTMLDivElement;
  private readonly gForceBar: HTMLDivElement;
  private readonly gVignette: HTMLDivElement;
  /** Course name with the progress bar, and the nitro bar: both hidden during the tutorial. */
  private readonly courseBox: HTMLDivElement;
  private readonly nitroBar: HTMLDivElement;
  /** Speed, gear and status block; raised in the tutorial to sit where it does with the nitro bar under it. */
  private readonly bottomBox: HTMLDivElement;
  private readonly nitroFill: HTMLDivElement;
  private readonly nitroLabel: HTMLDivElement;
  private readonly debug: HTMLPreElement;
  private readonly minimapCanvas: HTMLCanvasElement;
  private readonly minimapCtx: CanvasRenderingContext2D | null;

  private lastStandingsKey = "";
  /** The keyboard hint is left off on a phone, which has a button instead. */
  private readonly nitroName: string;
  private readonly mobile: boolean;

  constructor(showDebug: boolean, mobile = false) {
    this.mobile = mobile;
    this.nitroName = mobile ? "NITRO" : "NITRO [N]";
    // --- top-left: position, clock, order --------------------------------
    const left = this.add(
      el("div", `position:fixed;left:16px;top:16px;display:flex;flex-direction:column;gap:8px;pointer-events:none;z-index:10;color:#fff`),
    );
    const posRow = el("div", "display:flex;align-items:baseline;gap:6px;text-shadow:0 2px 10px rgba(0,0,0,0.8)");
    // Smaller on a phone screen — this block otherwise eats a chunk of a
    // display that's already tight against the touch controls.
    this.position = el("div", `font:900 ${mobile ? 32 : 56}px/1 ${DISPLAY};letter-spacing:0.02em`);
    const of = el("div", `font:600 ${mobile ? 12 : 18}px/1 ${DISPLAY};opacity:0.7`);
    posRow.append(this.position, of);
    this.clock = el("div", `font:600 22px/1 ${MONO};text-shadow:0 2px 10px rgba(0,0,0,0.8)`);
    this.deadline = el("div", `font:500 12px/1 ${MONO};color:#ff9f1c;opacity:0.9;display:none`);
    this.standings = el(
      "div",
      `display:grid;grid-template-columns:repeat(${mobile ? 4 : 3},auto);gap:2px 10px;font:400 ${mobile ? 10 : 13}px/1.3 ${MONO};padding:${mobile ? "5px 7px" : "8px 10px"};background:${PANEL_BG};border-radius:6px;margin-top:4px`,
    );
    left.append(posRow, this.clock, this.deadline, this.standings);
    // `of` is updated alongside position; keep a handle via closure.
    this.updateOf = (n) => (of.textContent = `/ ${n}`);

    // --- top-centre: course + progress -----------------------------------
    const top = this.add(
      el("div", "position:fixed;left:50%;top:16px;transform:translateX(-50%);width:min(44vw,520px);pointer-events:none;z-index:10;color:#fff;text-align:center"),
    );
    this.course = el("div", `font:500 12px/1 ${MONO};letter-spacing:0.25em;opacity:0.8;margin-bottom:6px;text-shadow:0 2px 8px rgba(0,0,0,0.8)`);
    const bar = el("div", `position:relative;height:8px;background:${PANEL_BG};border-radius:4px;border:1px solid rgba(255,255,255,0.35)`);
    this.progressFill = el("div", "height:100%;width:0%;background:rgba(255,255,255,0.55);border-radius:4px");
    this.progressMarker = el(
      "div",
      "position:absolute;top:-5px;left:0;width:0;height:0;border-left:7px solid transparent;border-right:7px solid transparent;border-top:10px solid #ffd27a;transform:translateX(-50%)",
    );
    const flag = el("div", "position:absolute;right:-2px;top:-9px;width:4px;height:16px;background:#fff");
    bar.append(this.progressFill, this.progressMarker, flag);
    top.append(this.course, bar);
    this.courseBox = top;

    // --- upper-centre: wrong-way warning ----------------------------------
    this.wrongWay = this.add(
      el(
        "div",
        `position:fixed;left:50%;top:26%;transform:translate(-50%,-50%);display:none;flex-direction:column;align-items:center;gap:6px;pointer-events:none;z-index:11;color:#ff2d2d;text-shadow:0 3px 14px rgba(0,0,0,0.85)`,
      ),
    );
    const cross = el("div", `font:900 ${mobile ? 64 : 96}px/1 ${DISPLAY}`, "\u2716");
    const wrongText = el("div", `font:900 ${mobile ? 24 : 40}px/1 ${DISPLAY};letter-spacing:0.12em`, "WRONG DIRECTION");
    this.wrongWay.append(cross, wrongText);

    // --- camera name, briefly, when C changes the view -------------------
    this.cameraLabel = this.add(
      el(
        "div",
        `position:fixed;left:50%;top:${mobile ? 90 : 120}px;transform:translateX(-50%);padding:6px 14px;border-radius:6px;background:${PANEL_BG};pointer-events:none;z-index:11;color:#fff;font:600 14px/1 ${MONO};letter-spacing:0.2em;opacity:0;transition:opacity 0.3s`,
      ),
    );

    // --- g-force, only on a loop ----------------------------------------------
    this.gVignette = this.add(
      el("div", "position:fixed;inset:0;pointer-events:none;z-index:9;opacity:0;background:radial-gradient(ellipse at center, rgba(0,0,0,0) 35%, rgba(0,0,0,0.92) 100%)"),
    );
    this.gForce = this.add(
      el(
        "div",
        `position:fixed;left:50%;top:${mobile ? 54 : 74}px;transform:translateX(-50%);display:none;flex-direction:column;align-items:center;gap:4px;pointer-events:none;z-index:11;color:#fff;text-shadow:0 3px 14px rgba(0,0,0,0.85)`,
      ),
    );
    this.gForceValue = el("div", `font:900 ${mobile ? 30 : 44}px/1 ${DISPLAY};letter-spacing:0.04em`);
    const gTrack = el("div", `width:${mobile ? 120 : 180}px;height:8px;background:${PANEL_BG};border:1px solid rgba(255,255,255,0.5);border-radius:4px;overflow:hidden`);
    this.gForceBar = el("div", "height:100%;width:0%;background:#3ddc84");
    gTrack.appendChild(this.gForceBar);
    this.gForce.append(el("div", `font:600 11px/1 ${MONO};letter-spacing:0.25em;opacity:0.8`, "G-FORCE"), this.gForceValue, gTrack);

    // --- bottom-centre: speed, gear, status ------------------------------
    const bottom = this.add(
      el("div", "position:fixed;left:50%;bottom:22px;transform:translateX(-50%);display:flex;flex-direction:column;align-items:center;pointer-events:none;z-index:10;color:#fff;text-shadow:0 3px 14px rgba(0,0,0,0.85)"),
    );
    this.bottomBox = bottom;
    this.status = el("div", `font:600 14px/1 ${MONO};letter-spacing:0.15em;min-height:14px;margin-bottom:6px;color:#ffd27a`);
    const speedRow = el("div", "display:flex;align-items:baseline;gap:8px");
    this.speed = el("div", `font:italic 900 64px/1 ${DISPLAY};letter-spacing:-0.02em;min-width:2.2em;text-align:right`);
    const unit = el("div", `font:600 16px/1 ${DISPLAY};opacity:0.7`, "km/h");
    this.gear = el("div", `font:600 16px/1 ${MONO};opacity:0.7;margin-left:14px`);
    // Manual only — a redline cue the player actually needs to see to know
    // when to shift; automatic never shows it (the box handles it invisibly).
    this.rpm = el("div", `font:600 16px/1 ${MONO};opacity:0.7;margin-left:8px;display:none`);
    speedRow.append(this.speed, unit, this.gear, this.rpm);
    bottom.append(this.status, speedRow);

    // --- nitro: bottom-left on desktop, under the speed readout on mobile
    // (bottom-left is where the touch pedals live, see MobileInputManager) --
    const nitroWidth = mobile ? 180 : 220;
    const nitro = el(
      "div",
      mobile
        ? `position:relative;margin-top:14px;width:${nitroWidth}px;height:14px;border:2px solid rgba(255,255,255,0.8);border-radius:4px;background:${PANEL_BG};pointer-events:none;box-sizing:border-box`
        : `position:fixed;left:16px;bottom:24px;width:${nitroWidth}px;height:14px;border:2px solid rgba(255,255,255,0.8);border-radius:4px;background:${PANEL_BG};pointer-events:none;z-index:10;box-sizing:border-box`,
    );
    this.nitroFill = el("div", "height:100%;width:100%;background:#3ddc84;transition:width 80ms linear");
    this.nitroLabel = el("div", `position:absolute;left:0;top:-18px;font:12px/1 ${MONO};color:#fff;letter-spacing:0.08em`, this.nitroName);
    nitro.append(this.nitroFill, this.nitroLabel);
    this.nitroBar = nitro;
    if (mobile) bottom.appendChild(nitro);
    else this.add(nitro);

    // --- top-right: minimap ------------------------------------------------
    const mapPanel = this.add(
      el(
        "div",
        `position:fixed;right:16px;top:16px;padding:6px;background:${PANEL_BG};border-radius:6px;pointer-events:none;z-index:10`,
      ),
    );
    this.minimapCanvas = el("canvas", "display:block;border-radius:3px");
    const minimapSize = mobile ? Math.round(MINIMAP_SIZE * (2 / 3)) : MINIMAP_SIZE;
    this.minimapCanvas.width = minimapSize;
    this.minimapCanvas.height = minimapSize;
    this.minimapCtx = this.minimapCanvas.getContext("2d");
    mapPanel.appendChild(this.minimapCanvas);

    // --- dev readout -----------------------------------------------------
    this.debug = el(
      "pre",
      `position:fixed;left:16px;bottom:72px;margin:0;padding:10px 14px;font:12px/1.45 ${MONO};color:#fff;background:${PANEL_BG};border-radius:6px;pointer-events:none;z-index:10;display:${showDebug ? "block" : "none"}`,
    );
    this.add(this.debug);
  }

  private readonly updateOf: (fieldSize: number) => void;

  private add<T extends HTMLElement>(node: T): T {
    // Set only on a phone (see `MobileInputManager.mountUiScale`); 1 elsewhere.
    node.style.setProperty("zoom", "var(--ui-scale, 1)");
    document.body.appendChild(node);
    this.nodes.push(node);
    return node;
  }

  /** Shows or hides everything the HUD draws. Uses `visibility`, leaving each part's own `display` alone. */
  setVisible(visible: boolean): void {
    for (const node of this.nodes) node.style.visibility = visible ? "" : "hidden";
  }

  /**
   * The tutorial has its own card at the top: hide the course name and progress bar that sit under it.
   * On a phone its skip button is at the bottom too, so the nitro bar goes as well and the speed block
   * is raised to where it was with the bar under it.
   */
  setTutorialMode(on: boolean): void {
    this.courseBox.style.display = on ? "none" : "";
    if (!this.mobile) return;
    this.nitroBar.style.display = on ? "none" : "";
    // The nitro bar and its gap are 32 px: with it gone the speed block would drop onto the skip button.
    this.bottomBox.style.bottom = on ? "54px" : "22px";
  }

  /** Names the camera view on screen for a moment. */
  showCameraMode(label: string): void {
    this.cameraLabel.textContent = label;
    this.cameraLabel.style.opacity = "1";
    if (this.cameraLabelTimer !== null) clearTimeout(this.cameraLabelTimer);
    this.cameraLabelTimer = setTimeout(() => {
      this.cameraLabel.style.opacity = "0";
    }, 1600);
  }

  update(d: HudData): void {
    this.position.textContent = `P${d.position}`;
    this.updateOf(d.fieldSize);
    this.clock.textContent = formatRaceTime(d.raceTime);

    if (d.secondsToDnf !== null && d.secondsToDnf < 60) {
      this.deadline.style.display = "block";
      this.deadline.textContent = `DNF in ${Math.max(0, d.secondsToDnf).toFixed(0)} s`;
    } else {
      this.deadline.style.display = "none";
    }

    this.course.textContent = d.trackName.toUpperCase();
    const pct = Math.max(0, Math.min(1, d.progress)) * 100;
    this.progressFill.style.width = `${pct.toFixed(1)}%`;
    this.progressMarker.style.left = `${pct.toFixed(1)}%`;

    this.wrongWay.style.display = d.wrongWay ? "flex" : "none";

    if (d.gForce === null) {
      this.gForce.style.display = "none";
      this.gVignette.style.opacity = "0";
    } else {
      this.gForce.style.display = "flex";
      this.gForceValue.textContent = `${d.gForce.toFixed(1)} g`;
      const level = Math.max(0, Math.min(1, (d.gForce - 1) / 11));
      this.gForceBar.style.width = `${(level * 100).toFixed(0)}%`;
      this.gForceBar.style.background = d.gForce >= 8 ? "#ff3b30" : d.gForce >= 5 ? "#ff9f1c" : "#3ddc84";
      // The world closes in under load: nothing at 3 g, nearly tunnel vision by 10.
      this.gVignette.style.opacity = Math.max(0, Math.min(1, (d.gForce - 3) / 7)).toFixed(2);
    }

    this.speed.textContent = d.speedKph.toFixed(0);
    this.gear.textContent = `G${d.gear}`;

    if (d.manualTransmission) {
      this.rpm.style.display = "inline";
      const pct = Math.round(d.rpmNormalized * 100);
      this.rpm.textContent = `${pct}%`;
      // A shift cue, not a warning light: amber approaching redline, red
      // right at it — the same two-stage falloff `Transmission.manualDrive`
      // itself uses, so the colour changes exactly when the engine stops
      // pulling as hard.
      this.rpm.style.color = d.rpmNormalized >= 0.95 ? "#ff5a4d" : d.rpmNormalized >= 0.82 ? "#ffd27a" : "";
    } else {
      this.rpm.style.display = "none";
    }

    if (d.recovering) {
      this.status.textContent = "GET BACK ON THE BIKE";
    } else if (d.combat?.blocking) {
      this.status.textContent = "BLOCK";
    } else {
      this.status.textContent = "";
    }

    this.nitroFill.style.width = `${(d.nitro.charge * 100).toFixed(1)}%`;
    switch (d.nitro.state) {
      case NitroState.READY:
        this.nitroFill.style.background = "#3ddc84";
        this.nitroLabel.textContent = `${this.nitroName}  ready`;
        break;
      case NitroState.ACTIVE:
        this.nitroFill.style.background = "#ff9f1c";
        this.nitroLabel.textContent = "NITRO  boosting";
        break;
      case NitroState.RECHARGING:
        this.nitroFill.style.background = "#6b7280";
        this.nitroLabel.textContent = "NITRO  recharging";
        break;
    }

    // A phone has room only for the player and the riders either side: two rows if first or last.
    const me = d.standings.findIndex((s) => s.isPlayer);
    const shown = d.standings
      .map((s, i) => ({ s, place: i + 1 }))
      .filter((_, i) => !this.mobile || Math.abs(i - me) <= 1);

    // The order list is rebuilt only when something in it changes; the gaps
    // are rounded to the metre so that's a few times a second, not 60.
    const key = shown
      .map(({ s, place }) => `${place}|${s.name}|${s.hasFinished ? s.raceTime.toFixed(1) : Math.round(s.gap)}`)
      .join(";");
    if (key !== this.lastStandingsKey) {
      this.lastStandingsKey = key;
      this.standings.replaceChildren();
      for (const { s, place } of shown) {
        const style = s.isPlayer ? "color:#ffd27a;font-weight:700" : "";
        // Green up for the rider in front, red down for the one behind, a yellow dot for the player.
        if (this.mobile) {
          const ahead = place - 1 < me;
          this.standings.appendChild(el("div", `color:${s.isPlayer ? "#ffd27a" : ahead ? "#3ddc84" : "#ff4d4d"}`, s.isPlayer ? "\u25CF" : ahead ? "\u25B2" : "\u25BC"));
        }
        this.standings.appendChild(el("div", `text-align:right;${style}`, `${place}`));
        this.standings.appendChild(el("div", style, s.name));
        const detail = s.hasFinished
          ? formatRaceTime(s.raceTime)
          : s.isPlayer
            ? ""
            : `${s.gap >= 0 ? "+" : ""}${s.gap.toFixed(0)} m`;
        this.standings.appendChild(el("div", `text-align:right;opacity:0.8;${style}`, detail));
      }
    }

    this.drawMinimap(d.minimap);
  }

  /**
   * A real local map, not a schematic: the actual road curve, within
   * `±MINIMAP_RANGE` metres of the player along the track, redrawn every
   * frame rotated so the player's current heading always points straight up
   * — a standard "heading-up" nav map. The player's dot never moves (always
   * the exact centre); when the road bends, the ribbon and everyone on it
   * swing around that fixed point instead.
   *
   * The rotation itself is two dot products, not trig: `Game.ts` hands over
   * the player's forward vector (X/Z, not necessarily unit length) rather
   * than a heading angle, and projecting a world-space offset onto that
   * vector gives the "forward" screen axis directly; projecting onto its
   * perpendicular (`-forwardZ, forwardX` — this project's own right-hand
   * convention, see `utils/Directions.rightOf`) gives "right". No
   * trigonometric functions, no wraparound to worry about.
   */
  private drawMinimap(m: MinimapData): void {
    const ctx = this.minimapCtx;
    if (!ctx) return;
    const w = this.minimapCanvas.width;
    const h = this.minimapCanvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "rgba(20,20,24,0.55)";
    ctx.fillRect(0, 0, w, h);

    const flen = Math.hypot(m.playerForwardX, m.playerForwardZ);
    if (flen < 1e-6) return;
    const fx = m.playerForwardX / flen;
    const fz = m.playerForwardZ / flen;
    // Perpendicular to (fx, fz) — this project's `right = forward × up` convention, flattened to the XZ plane.
    const rx = -fz;
    const rz = fx;

    const scale = w / (MINIMAP_RANGE * 2);
    const cx = w / 2;
    const cy = h / 2;
    // World offset from the player -> screen point, heading-up.
    const project = (x: number, z: number): { x: number; y: number } => {
      const dx = x - m.playerX;
      const dz = z - m.playerZ;
      return {
        x: cx + (dx * rx + dz * rz) * scale,
        y: cy - (dx * fx + dz * fz) * scale,
      };
    };

    // The road ribbon: left edge out, right edge back, one closed path — a
    // filled strip that actually follows the curve, not a straight band.
    if (m.trackSamples.length >= 2) {
      ctx.fillStyle = "rgba(160,160,168,0.7)";
      ctx.beginPath();
      const first = project(m.trackSamples[0].leftX, m.trackSamples[0].leftZ);
      ctx.moveTo(first.x, first.y);
      for (let i = 1; i < m.trackSamples.length; i++) {
        const p = project(m.trackSamples[i].leftX, m.trackSamples[i].leftZ);
        ctx.lineTo(p.x, p.y);
      }
      for (let i = m.trackSamples.length - 1; i >= 0; i--) {
        const p = project(m.trackSamples[i].rightX, m.trackSamples[i].rightZ);
        ctx.lineTo(p.x, p.y);
      }
      ctx.closePath();
      ctx.fill();

      // A dashed centreline, from the midpoint of each edge pair — a style
      // cue, not new data.
      ctx.strokeStyle = "rgba(255,255,255,0.3)";
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 5]);
      ctx.beginPath();
      for (let i = 0; i < m.trackSamples.length; i++) {
        const s = m.trackSamples[i];
        const p = project((s.leftX + s.rightX) / 2, (s.leftZ + s.rightZ) / 2);
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Everyone else first, the player last, so the player's dot is never
    // hidden under someone overlapping it.
    for (const r of m.riders) {
      if (r.isPlayer) continue;
      const p = project(r.x, r.z);
      if (p.x < -MINIMAP_DOT_RADIUS || p.x > w + MINIMAP_DOT_RADIUS || p.y < -MINIMAP_DOT_RADIUS || p.y > h + MINIMAP_DOT_RADIUS) continue;
      ctx.beginPath();
      ctx.arc(p.x, p.y, MINIMAP_DOT_RADIUS, 0, Math.PI * 2);
      ctx.fillStyle = cssColor(r.color);
      ctx.fill();
    }

    const player = m.riders.find((r) => r.isPlayer);
    if (!player) return;
    ctx.beginPath();
    ctx.arc(cx, cy, MINIMAP_PLAYER_DOT_RADIUS, 0, Math.PI * 2);
    ctx.fillStyle = cssColor(player.color);
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = "rgba(255,255,255,0.9)";
    ctx.stroke();
  }

  /** Dev-only readout — a block of preformatted lines. */
  setDebugText(text: string): void {
    if (this.debug.style.display !== "none") this.debug.textContent = text;
  }

  toggleDebug(): void {
    this.debug.style.display = this.debug.style.display === "none" ? "block" : "none";
  }

  get debugVisible(): boolean {
    return this.debug.style.display !== "none";
  }

  dispose(): void {
    for (const node of this.nodes) node.remove();
    this.nodes.length = 0;
  }
}

/** 0xRRGGBB, the same numeric colour every rider's bike paint already uses, as a canvas fill style. */
function cssColor(color: number): string {
  return `#${color.toString(16).padStart(6, "0")}`;
}
