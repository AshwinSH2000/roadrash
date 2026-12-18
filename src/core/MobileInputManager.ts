import { DISPLAY, MONO, el } from "../ui/dom";

/**
 * Touch/tilt input for phones: steer by tilting the device, throttle/brake
 * and the action buttons via on-screen circles, pause by tapping
 * the middle of the screen, fullscreen in landscape. Only mounts anything when a touch
 * device is detected, so desktop play (keyboard, via `InputManager`) is
 * untouched.
 *
 * Steering is proportional to tilt angle away from a calibrated zero point,
 * because a fixed "phone flat" reference doesn't survive different grips or
 * laps in the hand. Where the platform allows it (everywhere but iOS, which
 * gates `DeviceOrientationEvent` behind an explicit gesture-triggered grant)
 * tilt starts, and zeroes itself, the moment the controls mount — no tap
 * needed. iOS still needs one tap on the calibrate button to grant that
 * permission; from then on the same button re-zeros on tap.
 */

/** Tilt angle, in degrees from the calibrated zero, that maps to full steering lock. */
const MAX_TILT_DEG = 25;

/** iOS 13+ gates `deviceorientation` behind an explicit, gesture-triggered grant. */
interface DeviceOrientationEventIOS {
  requestPermission?: () => Promise<"granted" | "denied">;
}

export function isTouchDevice(): boolean {
  return "ontouchstart" in window || navigator.maxTouchPoints > 0;
}

function iosPermissionGate(): DeviceOrientationEventIOS["requestPermission"] {
  if (typeof DeviceOrientationEvent === "undefined") return undefined;
  const ctor = DeviceOrientationEvent as unknown as DeviceOrientationEventIOS;
  return typeof ctor.requestPermission === "function" ? ctor.requestPermission : undefined;
}

function fullscreenSupported(): boolean {
  return typeof document.documentElement.requestFullscreen === "function";
}

/**
 * iOS gates `deviceorientation` behind a permission dialog that can only be
 * triggered from a direct user gesture — by the time `MobileInputManager`
 * mounts (during async `Game` bootstrap) that window has already closed, so
 * without this the player only discovers tilt is off once they're mid-race
 * and pause to find the enable button. Call this from the "Start race"
 * click/Enter handler instead, while it's still a genuine gesture: once
 * granted, `MobileInputManager`'s own later request for the same permission
 * resolves immediately with no further prompt, so tilt is live from the
 * green flag. Falls back to the pause-menu button exactly as before if this
 * doesn't fire (e.g. `autostart`), so there's no new failure mode.
 */
export async function requestTiltPermissionFromGesture(): Promise<void> {
  if (!isTouchDevice()) return;
  const requestPermission = iosPermissionGate();
  if (!requestPermission) return;
  try {
    await requestPermission();
  } catch {
    // Ignored — the pause-menu calibrate button still covers this.
  }
}

/** Normalizes gamma/beta to "left/right tilt" regardless of portrait/landscape mount. */
function tiltDegrees(event: DeviceOrientationEvent): number {
  const legacyOrientation = (window as unknown as { orientation?: number }).orientation;
  const angle = screen.orientation?.angle ?? legacyOrientation ?? 0;
  switch (angle) {
    case 90:
      return event.beta ?? 0;
    case -90:
    case 270:
      return -(event.beta ?? 0);
    case 180:
      return -(event.gamma ?? 0);
    default:
      return event.gamma ?? 0;
  }
}

/** The on-screen controls the tutorial can allow, block and point at. */
export type ControlName = "gas" | "brake" | "punch" | "kick" | "nitro" | "camera";

export class MobileInputManager {
  /** Whether this device got a touch UI at all. Desktop keyboard play checks nothing here. */
  readonly active: boolean;

  private steerValue = 0;
  private throttleDown = false;
  private brakeDown = false;
  private tiltZero = 0;
  private awaitingZero = false;
  private tiltGranted = false;
  private calibrateButton: HTMLButtonElement | null = null;
  /** The on-screen controls that must go dead while paused — everything but fullscreen. */
  private lockableControls: HTMLElement[] = [];

  private punchJustPressed = false;
  private kickJustPressed = false;
  private nitroJustPressed = false;

  /** Every on-screen control by name, for the tutorial to dim and point at. */
  private readonly controlByName = new Map<ControlName, HTMLElement>();
  /** While the tutorial runs, the only controls that respond; null means all of them do. */
  private allowedControls: Set<ControlName> | null = null;
  /** Re-reads the fingers on gas and brake, after the allowed set changed under a held finger. */
  private refreshPedals: () => void = () => {};
  private focusArrow: HTMLElement | null = null;
  private focusAnimations: Animation[] = [];

  private onBackgroundTap: (() => void) | null = null;
  private onCameraTap: (() => void) | null = null;
  private onTouchCancel: ((note: string) => void) | null = null;
  private paused = false;

  constructor() {
    this.active = isTouchDevice();
    if (this.active) this.mount();
  }

  /** -1 (left) .. 1 (right). Zero until tilt is granted/calibrated. */
  get steer(): number {
    return this.steerValue;
  }

  /** -1 (braking) .. 1 (throttle), combined the same way keyboard input is. */
  get throttle(): number {
    return (this.throttleDown ? 1 : 0) - (this.brakeDown ? 1 : 0);
  }

  wasPunchPressed(): boolean {
    return this.punchJustPressed;
  }

  wasKickPressed(): boolean {
    return this.kickJustPressed;
  }

  wasNitroPressed(): boolean {
    return this.nitroJustPressed;
  }

  /** Whether tilt steering is switched on (on iOS that waits for a tap). */
  get tiltReady(): boolean {
    return this.tiltGranted;
  }

  /** Switches tilt on, or re-zeros it. On iOS this must be called straight from a tap. */
  requestTilt(): void {
    void this.onCalibrateTap();
  }

  private isAllowed(name: ControlName): boolean {
    return !this.allowedControls || this.allowedControls.has(name);
  }

  /**
   * Tutorial mode: only the listed controls respond, the rest are dimmed and ignore touches
   * (a held finger on a blocked gas or brake stops counting at once). `highlight` gets a pulsing
   * ring and an arrow. `null` for `allowed` puts everything back to normal.
   */
  setTutorialFocus(allowed: ControlName[] | null, highlight: ControlName | null): void {
    this.allowedControls = allowed ? new Set(allowed) : null;
    this.focusArrow?.remove();
    this.focusArrow = null;
    for (const animation of this.focusAnimations) animation.cancel();
    this.focusAnimations = [];
    for (const [name, control] of this.controlByName) {
      const blocked = !this.isAllowed(name);
      control.style.opacity = blocked ? "0.28" : name === "camera" ? "0.7" : "";
      control.style.zIndex = "";
    }
    this.refreshPedals();
    const target = highlight ? this.controlByName.get(highlight) : null;
    if (!highlight || !target) return;
    target.style.zIndex = "3";
    this.focusAnimations.push(
      target.animate(
        [{ boxShadow: "0 0 0 0 rgba(255,210,31,0.95)" }, { boxShadow: "0 0 0 18px rgba(255,210,31,0)" }],
        { duration: 900, iterations: Infinity },
      ),
    );
    // Gas has the nitro button right above it, so its arrow comes in from the side.
    const sideways = highlight === "gas";
    const arrow = el(
      "div",
      [
        "position:absolute",
        "width:40px",
        "height:40px",
        "pointer-events:none",
        sideways ? "right:100%;margin-right:10px;top:calc(50% - 20px)" : "left:calc(50% - 20px);bottom:100%;margin-bottom:10px",
      ].join(";"),
    );
    arrow.innerHTML =
      `<svg width="40" height="40" viewBox="0 0 36 40" style="${sideways ? "transform:rotate(-90deg)" : ""}">` +
      '<path d="M18 37 L3 19 H12 V3 H24 V19 H33 Z" fill="#ffd21f" stroke="#000" stroke-width="2" stroke-linejoin="round"/></svg>';
    target.appendChild(arrow);
    this.focusArrow = arrow;
    this.focusAnimations.push(
      arrow.animate(
        [
          { transform: "translate(0,0)" },
          { transform: sideways ? "translate(9px,0)" : "translate(0,9px)" },
          { transform: "translate(0,0)" },
        ],
        { duration: 700, iterations: Infinity, easing: "ease-in-out" },
      ),
    );
  }

  /** True while a phone is held upright, behind the "rotate" animation. The race waits for this to clear. */
  get needsRotate(): boolean {
    return this.active && window.innerHeight > window.innerWidth;
  }

  /** Takes the way the phone is held on the next reading as "straight ahead". */
  recenter(): void {
    this.awaitingZero = true;
  }

  /** Fires once, the first time this session's background tap lands — e.g. wired to toggle pause. */
  setOnBackgroundTap(callback: () => void): void {
    this.onBackgroundTap = callback;
  }

  /** Fires when a touch is cancelled rather than lifted, with what was held at the time. */
  setOnTouchCancel(callback: (note: string) => void): void {
    this.onTouchCancel = callback;
  }

  /** Fires on each tap of the camera button. */
  setOnCameraTap(callback: () => void): void {
    this.onCameraTap = callback;
  }

  /** The tilt enable/recenter button, for `Game` to place inside its own pause overlay. */
  getCalibrateButton(): HTMLButtonElement | null {
    return this.calibrateButton;
  }

  /** Call once per fixed physics step, mirroring `InputManager.endStep`. */
  endStep(): void {
    this.punchJustPressed = false;
    this.kickJustPressed = false;
    this.nitroJustPressed = false;
  }

  private mount(): void {
    this.mountUiScale();
    this.mountBackgroundTapCatcher();

    const root = el(
      "div",
      "position:fixed;inset:0;z-index:15;pointer-events:none;font-family:" + DISPLAY,
    );

    // Built here, outside `root`, but `Game.createPauseOverlay` reparents it
    // into the pause overlay's own flow (between the resume and quit
    // buttons) the first time that overlay is built.
    this.calibrateButton = this.buildCalibrateButton();
    document.body.appendChild(this.calibrateButton);

    const gas = this.buildPedal(
      "width:92px;height:92px;bottom:22px;right:22px;background:rgba(58,201,90,0.28);border-color:#3ac95a",
      "GAS",
    );
    const brake = this.buildPedal(
      "width:92px;height:92px;bottom:22px;left:22px;background:rgba(230,70,70,0.28);border-color:#e64646",
      "BRAKE",
    );
    this.trackHeldPedals(gas, brake);
    this.controlByName.set("gas", gas);
    this.controlByName.set("brake", brake);

    // Punch and kick hug the brake, mirrored about its upper-right diagonal with the same 14 px gap
    // as between nitro and gas; nitro sits above the gas: a rider mostly
    // holds the gas down, so the left thumb is the one free to fight. There is
    // no block button on a phone, since hits come too fast to react to.
    const punch = this.buildPedal(
      `width:66px;height:66px;bottom:123px;left:66px;background:rgba(230,70,70,0.28);border-color:#e64646;font-size:12px`,
      "PUNCH",
      () => (this.punchJustPressed = true),
      undefined,
      "punch",
    );
    const kick = this.buildPedal(
      `width:66px;height:66px;bottom:66px;left:123px;background:rgba(74,144,226,0.28);border-color:#4a90e2;font-size:12px`,
      "KICK",
      () => (this.kickJustPressed = true),
      undefined,
      "kick",
    );
    const nitro = this.buildPedal(
      `width:66px;height:66px;bottom:128px;right:35px;background:rgba(61,220,132,0.28);border-color:#3ddc84;font-size:12px`,
      "NITRO",
      () => (this.nitroJustPressed = true),
      undefined,
      "nitro",
    );

    const fullscreenButton = this.buildFullscreenButton();
    const cameraButton = this.buildCameraButton();
    this.controlByName.set("punch", punch);
    this.controlByName.set("kick", kick);
    this.controlByName.set("nitro", nitro);
    this.controlByName.set("camera", cameraButton);

    // Fullscreen is deliberately left out — it stays usable while paused.
    this.lockableControls = [gas, brake, punch, kick, nitro, cameraButton];

    root.append(gas, brake, punch, kick, nitro, fullscreenButton, cameraButton);
    root.style.setProperty("zoom", "var(--ui-scale, 1)");
    document.body.appendChild(root);

    this.mountFullscreen();
    this.mountOrientationLock();
    this.tryAutoEnableTilt();
  }

  /** Shows or hides the riding controls, so they are off the end screen. Fullscreen stays. */
  setControlsVisible(visible: boolean): void {
    for (const control of this.lockableControls) control.style.visibility = visible ? "" : "hidden";
    if (!visible) {
      this.throttleDown = false;
      this.brakeDown = false;
    }
  }

  /**
   * Shows the tilt calibrate/enable button only while paused — kept off the
   * playing screen. Also locks gas/brake/punch/kick/nitro so a tap that
   * lands on one of them behind the pause overlay doesn't do anything;
   * fullscreen is left working. Pausing also drops any control that was
   * mid-press, so a held throttle doesn't silently resume on unpause.
   */
  setPaused(paused: boolean): void {
    this.paused = paused;
    if (this.calibrateButton) this.calibrateButton.style.display = paused ? "block" : "none";
    for (const control of this.lockableControls) {
      control.style.pointerEvents = paused ? "none" : "auto";
      control.style.filter = "";
    }
    if (paused) {
      this.throttleDown = false;
      this.brakeDown = false;
    }
  }

  /**
   * A tap target over the middle half of the screen, the full height of it,
   * that pauses the race. The outer quarters are left dead so a thumb that
   * narrowly misses a button mid-race doesn't pause. A single fire per tap, forwarded
   * to whatever `Game` wires up via `setOnBackgroundTap`.
   */
  private mountBackgroundTapCatcher(): void {
    const catcher = el(
      "div",
      "position:fixed;top:0;bottom:0;left:25%;width:50%;z-index:5;pointer-events:auto;touch-action:none",
    );
    // No pausing during the tutorial: it has its own pacing, and its own skip button.
    catcher.addEventListener("pointerdown", () => {
      if (!this.allowedControls) this.onBackgroundTap?.();
    });
    // The pause screen is up before the finger lifts, so the click the browser makes on release
    // would land on whichever pause button is under it, or near it. Cancel that click.
    catcher.addEventListener("touchend", (event) => event.preventDefault(), { passive: false });
    document.body.appendChild(catcher);
  }

  private buildCalibrateButton(): HTMLButtonElement {
    const btn = el(
      "button",
      [
        // `Game.createPauseOverlay` places this inline, grouped with the
        // restart/quit buttons below the big "resume" one — no fixed
        // positioning of its own, and the same outline look as those two
        // (2px bigger than it used to be) so the only button that stands
        // out as the primary action is resume.
        "pointer-events:auto",
        "appearance:none",
        "cursor:pointer",
        `font:600 16px/1 ${MONO}`,
        "letter-spacing:0.1em",
        "text-transform:uppercase",
        "padding:10px 22px",
        "border-radius:6px",
        "background:transparent",
        "color:#fff",
        "border:2px solid rgba(255,255,255,0.7)",
        "-webkit-touch-callout:none",
        "-webkit-user-select:none",
        "-webkit-tap-highlight-color:transparent",
        // Only shown while paused (see `setPaused`) — kept off the playing screen.
        "display:none",
      ].join(";"),
      "Enable tilt steering",
    );
    btn.addEventListener("click", () => void this.onCalibrateTap());
    return btn;
  }

  /** Starts (or, once granted, re-zeros) tilt. Safe to call with no pending permission gate. */
  private async onCalibrateTap(): Promise<void> {
    if (this.tiltGranted) {
      // Re-zero on next reading, so "straight ahead" tracks however the
      // player is holding the phone right now.
      this.awaitingZero = true;
      return;
    }
    const requestPermission = iosPermissionGate();
    if (requestPermission) {
      try {
        const result = await requestPermission();
        if (result !== "granted") return;
      } catch {
        return;
      }
    }
    this.enableTilt();
  }

  /**
   * Platforms with no permission gate (i.e. not iOS) get tilt immediately.
   * On iOS this also tries — silently, no dialog — relying on
   * `requestTiltPermissionFromGesture` having already been granted from the
   * start screen's click; if that didn't happen, this resolves "denied" with
   * no prompt (a repeat call outside a gesture can't show one) and the
   * pause-menu calibrate button is the fallback.
   */
  private tryAutoEnableTilt(): void {
    const requestPermission = iosPermissionGate();
    if (!requestPermission) {
      this.enableTilt();
      return;
    }
    requestPermission()
      .then((result) => {
        if (result === "granted") this.enableTilt();
      })
      .catch(() => {});
  }

  private enableTilt(): void {
    if (this.tiltGranted) return;
    this.tiltGranted = true;
    this.awaitingZero = true;
    window.addEventListener("deviceorientation", this.onOrientation);
    if (this.calibrateButton) this.calibrateButton.textContent = "Tap to recenter";
  }

  private readonly onOrientation = (event: DeviceOrientationEvent): void => {
    const raw = tiltDegrees(event);
    if (this.awaitingZero) {
      this.tiltZero = raw;
      this.awaitingZero = false;
    }
    const relative = raw - this.tiltZero;
    this.steerValue = Math.max(-1, Math.min(1, relative / MAX_TILT_DEG));
  };

  private buildPedal(
    css: string,
    label: string,
    onDown?: () => void,
    onUp?: () => void,
    name?: ControlName,
  ): HTMLDivElement {
    const pedal = el(
      "div",
      [
        "position:fixed",
        css,
        "border-radius:50%",
        "border:3px solid",
        "display:flex",
        "align-items:center",
        "justify-content:center",
        `font:800 15px/1 ${DISPLAY}`,
        "letter-spacing:0.08em",
        "color:#fff",
        "user-select:none",
        // A long press on plain text is iOS Safari's cue for the
        // copy/lookup/select-all callout — these two suppress it and the
        // grey tap-flash, on iOS and Android respectively.
        "-webkit-touch-callout:none",
        "-webkit-user-select:none",
        "-webkit-tap-highlight-color:transparent",
        "touch-action:none",
        "pointer-events:auto",
      ].join(";"),
      label,
    );
    // Gas and brake have no callbacks here, `trackHeldPedals` drives them.
    if (!onDown) return pedal;
    const setDown = (down: boolean): void => {
      if (down) onDown();
      else onUp?.();
      pedal.style.filter = down ? "brightness(1.6)" : "";
    };
    pedal.addEventListener("pointerdown", (event) => {
      // A control the tutorial has not unlocked yet: the touch does nothing.
      if (name && !this.isAllowed(name)) return;
      pedal.setPointerCapture(event.pointerId);
      setDown(true);
    });
    pedal.addEventListener("pointerup", () => {
      if (pedal.style.filter) setDown(false);
    });
    pedal.addEventListener("pointercancel", () => {
      if (pedal.style.filter) setDown(false);
    });
    return pedal;
  }

  /**
   * Gas and brake count whenever a finger is on them, however it got there: landing on the button,
   * or sliding in from NITRO or from just outside. So this follows every finger on the screen by
   * position, not by which element it first touched. A finger that lands on gas or brake stays latched
   * to it until lifted, so a thumb that drifts off the edge keeps the pedal held. NITRO is untouched:
   * it only fires on a fresh touch that starts on it, never from a latched finger sliding over.
   */
  private trackHeldPedals(gas: HTMLElement, brake: HTMLElement): void {
    const fingers = new Map<number, { x: number; y: number; latch: HTMLElement | null }>();
    const inside = (pedal: HTMLElement, f: { x: number; y: number }): boolean => {
      const box = pedal.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      return Math.hypot(f.x - x, f.y - y) <= box.width / 2;
    };
    const isOn = (pedal: HTMLElement, name: ControlName): boolean => {
      if (this.paused || pedal.style.visibility === "hidden" || !this.isAllowed(name)) return false;
      return [...fingers.values()].some((f) => f.latch === pedal || inside(pedal, f));
    };
    const apply = (): void => {
      this.throttleDown = isOn(gas, "gas");
      this.brakeDown = isOn(brake, "brake");
      gas.style.filter = this.throttleDown ? "brightness(1.6)" : "";
      brake.style.filter = this.brakeDown ? "brightness(1.6)" : "";
    };
    this.refreshPedals = apply;
    const move = (event: PointerEvent): void => {
      const prev = fingers.get(event.pointerId);
      fingers.set(event.pointerId, { x: event.clientX, y: event.clientY, latch: prev?.latch ?? null });
      apply();
    };
    const down = (event: PointerEvent): void => {
      const f = { x: event.clientX, y: event.clientY, latch: null as HTMLElement | null };
      if (!this.paused) {
        if (gas.style.visibility !== "hidden" && inside(gas, f)) f.latch = gas;
        else if (brake.style.visibility !== "hidden" && inside(brake, f)) f.latch = brake;
      }
      fingers.set(event.pointerId, f);
      apply();
    };
    const lift = (event: PointerEvent): void => {
      fingers.delete(event.pointerId);
      apply();
    };
    window.addEventListener("pointerdown", down);
    window.addEventListener("pointermove", (event) => {
      if (fingers.has(event.pointerId)) move(event);
    });
    window.addEventListener("pointerup", lift);
    window.addEventListener("pointercancel", (event) => {
      // The browser or the phone took the touch away mid-press. Noted in the telemetry log.
      this.onTouchCancel?.(`TOUCH_CANCEL gas=${this.throttleDown} brake=${this.brakeDown}`);
      lift(event);
    });
    // A finger lifted while the page was in the background never reports it.
    window.addEventListener("blur", () => {
      fingers.clear();
      apply();
    });
    // Without this a finger sliding over an empty part of the screen is taken as a scroll and cancelled.
    document.body.style.touchAction = "none";
  }

  /**
   * A persistent enter/exit toggle, not just an "exit" button — the Android
   * back button (and iOS's own gesture) drops fullscreen without going
   * through our exit button, and a button that only ever shows "exit" would
   * then vanish with no way back in. Always visible; its icon just tracks
   * current state.
   */
  private buildFullscreenButton(): HTMLButtonElement {
    const btn = el(
      "button",
      [
        "position:fixed",
        "top:14px",
        "right:14px",
        "pointer-events:auto",
        "appearance:none",
        "cursor:pointer",
        `font:700 16px/1 ${MONO}`,
        "padding:8px 10px",
        "border-radius:8px",
        "background:rgba(0,0,0,0.5)",
        "color:#fff",
        "border:2px solid rgba(255,255,255,0.6)",
        "-webkit-touch-callout:none",
        "-webkit-user-select:none",
        "-webkit-tap-highlight-color:transparent",
      ].join(";"),
      "⛶",
    );
    // iPhone Safari (and every other iOS browser — Apple requires them all
    // to run on WebKit) has no Fullscreen API at all: requestFullscreen is
    // undefined, so the usual toggle would silently do nothing. The only
    // real "fullscreen" on iOS is launching from a home-screen icon, so
    // that's what the button explains there instead of pretending to work.
    if (!fullscreenSupported()) {
      btn.addEventListener("click", () => this.showToast("On iPhone: Share ↗ → Add to Home Screen for fullscreen"));
      return btn;
    }
    const sync = (): void => {
      btn.textContent = document.fullscreenElement ? "⤡" : "⛶";
    };
    btn.addEventListener("click", () => {
      if (document.fullscreenElement) void document.exitFullscreen?.();
      else document.documentElement.requestFullscreen?.().catch(() => {});
    });
    document.addEventListener("fullscreenchange", sync);
    return btn;
  }

  /** Small and faint, tucked under the minimap: used rarely, so it stays out of the way. */
  private buildCameraButton(): HTMLButtonElement {
    const btn = el(
      "button",
      [
        "position:fixed",
        // Just below the minimap panel (16 px margin + 132 px tall).
        "top:156px",
        "right:16px",
        "width:44px",
        "height:36px",
        "display:flex",
        "align-items:center",
        "justify-content:center",
        "pointer-events:auto",
        "appearance:none",
        "padding:0",
        "border-radius:8px",
        "background:rgba(0,0,0,0.3)",
        "color:#fff",
        "border:1px solid rgba(255,255,255,0.35)",
        "opacity:0.7",
        "touch-action:none",
        "-webkit-touch-callout:none",
        "-webkit-user-select:none",
        "-webkit-tap-highlight-color:transparent",
      ].join(";"),
    );
    btn.setAttribute("aria-label", "Change camera");
    btn.innerHTML =
      '<svg width="22" height="18" viewBox="0 0 22 18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round">' +
      '<path d="M2 5h4l2-3h6l2 3h4v11H2z"/><circle cx="11" cy="10" r="3.5"/></svg>';
    btn.addEventListener("pointerdown", () => {
      if (this.isAllowed("camera")) this.onCameraTap?.();
    });
    return btn;
  }

  /** A brief, self-dismissing message — used for the one-off iOS fullscreen explanation. */
  private showToast(message: string): void {
    const toast = el(
      "div",
      [
        "position:fixed",
        "top:60px",
        "left:50%",
        "transform:translateX(-50%)",
        "z-index:60",
        "max-width:80vw",
        "text-align:center",
        `font:600 13px/1.4 ${DISPLAY}`,
        "padding:10px 16px",
        "border-radius:10px",
        "background:rgba(0,0,0,0.85)",
        "color:#fff",
      ].join(";"),
      message,
    );
    document.body.appendChild(toast);
    window.setTimeout(() => toast.remove(), 4000);
  }

  /**
   * The phone layout is drawn for a screen 411 CSS px on its short side (a Pixel 6a in fullscreen).
   * A larger "display size" setting, or a smaller phone, gives fewer px, so everything that takes
   * `--ui-scale` (these controls, the HUD, the pause screen) is shrunk to keep the same arrangement.
   */
  private mountUiScale(): void {
    const fit = (): void => {
      const scale = Math.max(0.6, Math.min(1, Math.min(window.innerWidth, window.innerHeight) / 411));
      document.documentElement.style.setProperty("--ui-scale", scale.toFixed(3));
    };
    fit();
    window.addEventListener("resize", fit);
    // Stops the browser enlarging text inside boxes whose size is fixed.
    document.documentElement.style.setProperty("-webkit-text-size-adjust", "none");
    document.documentElement.style.setProperty("text-size-adjust", "none");
  }

  /** A phone outline that turns from upright to sideways, over and over. */
  private buildRotateAnimation(): SVGSVGElement {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 120 120");
    svg.setAttribute("width", "180");
    svg.setAttribute("height", "180");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "4");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    // The phone, and an arrow round its top right showing which way to turn it.
    svg.innerHTML =
      '<g><rect x="40" y="24" width="40" height="72" rx="7"/><line x1="54" y1="87" x2="66" y2="87"/></g>' +
      '<path d="M82 14a48 48 0 0 1 26 30" stroke="#ffd21f"/><path d="M99 39l10 7 6-11" stroke="#ffd21f"/>';
    const phone = svg.querySelector("g")!;
    phone.style.transformOrigin = "60px 60px";
    phone.animate(
      [
        { transform: "rotate(0deg)", offset: 0 },
        { transform: "rotate(0deg)", offset: 0.2 },
        { transform: "rotate(90deg)", offset: 0.6 },
        { transform: "rotate(90deg)", offset: 1 },
      ],
      { duration: 2200, iterations: Infinity, easing: "ease-in-out" },
    );
    return svg;
  }

  /**
   * Best-effort hard lock to landscape (Android Chrome, once fullscreen —
   * most browsers refuse `lock` outside fullscreen). The generic "landscape"
   * type, not "landscape-primary", is what allows the OS to still flip
   * between the two landscape orientations freely while refusing portrait
   * outright.
   *
   * No browser lets a page force orientation from script outside fullscreen
   * (notably iOS Safari never allows it at all), so as a fallback this also
   * blocks play behind a "rotate your phone" overlay whenever the physical
   * orientation is portrait — the layout itself is never asked to reflow
   * into a portrait shape.
   */
  private mountOrientationLock(): void {
    const tryLock = (): void => {
      const orientation = screen.orientation as unknown as { lock?: (type: string) => Promise<void> };
      orientation?.lock?.("landscape")?.catch(() => {});
    };
    document.addEventListener("fullscreenchange", tryLock);
    tryLock();

    const overlay = el(
      "div",
      [
        "position:fixed",
        "inset:0",
        "z-index:50",
        "display:none",
        "align-items:center",
        "justify-content:center",
        "background:#000",
        "color:#fff",
      ].join(";"),
    );
    overlay.setAttribute("aria-label", "Rotate your phone to landscape to play");
    overlay.append(this.buildRotateAnimation());
    document.body.appendChild(overlay);
    // Decided from the window's own shape, and looked at again shortly after a rotation and twice a
    // second: iPhone Safari can report the new size a moment after the rotation event, and a media
    // query that was read too early stays wrong until the next resize.
    const syncOverlay = (): void => {
      overlay.style.display = this.needsRotate ? "flex" : "none";
    };
    syncOverlay();
    window.addEventListener("resize", syncOverlay);
    window.addEventListener("orientationchange", () => {
      syncOverlay();
      window.setTimeout(syncOverlay, 150);
      window.setTimeout(syncOverlay, 500);
    });
    window.setInterval(syncOverlay, 500);

    // `?debug=1`: a line at the top of the screen with what the browser reports, to see why the
    // overlay does or doesn't show on a given phone.
    if (new URLSearchParams(window.location.search).get("debug") === "1") {
      const line = el(
        "div",
        "position:fixed;bottom:0;left:0;right:0;z-index:2000000;pointer-events:none;padding:2px 6px;background:rgba(0,0,0,0.7);color:#7CFC00;font:11px/1.3 ui-monospace,Menlo,monospace;white-space:pre-wrap",
      );
      document.body.appendChild(line);
      const refresh = (): void => {
        const legacy = (window as unknown as { orientation?: number }).orientation;
        line.textContent = [
          `window ${window.innerWidth}x${window.innerHeight}`,
          `media ${window.matchMedia("(orientation: portrait)").matches ? "portrait" : "landscape"}`,
          `screen.orientation ${screen.orientation ? `${screen.orientation.type} ${screen.orientation.angle}` : "n/a"}`,
          `window.orientation ${legacy ?? "n/a"}`,
          `screen ${screen.width}x${screen.height}`,
          `fullscreen ${document.fullscreenElement ? "yes" : "no"}`,
          `overlay ${overlay.style.display}`,
        ].join("\n");
      };
      refresh();
      window.addEventListener("resize", refresh);
      window.addEventListener("orientationchange", refresh);
      window.setInterval(refresh, 500);
    }
  }

  /**
   * Landscape play should fill the screen, browser chrome and all — the
   * Fullscreen API is the only way a page can ask for that. It requires a
   * user gesture, so this listens for the player's very first tap (whatever
   * it lands on) rather than firing on load, and again on every rotation
   * into landscape in case the player started portrait. A rotation isn't
   * always accepted as a gesture by every browser; failures are silent and
   * the game is fully playable windowed regardless.
   */
  private mountFullscreen(): void {
    if (!fullscreenSupported()) return;
    const tryEnter = (): void => {
      if (document.fullscreenElement) return;
      if (!window.matchMedia("(orientation: landscape)").matches) return;
      document.documentElement.requestFullscreen?.().catch(() => {});
    };
    document.addEventListener("pointerdown", tryEnter, { once: true });
    window.addEventListener("orientationchange", () => window.setTimeout(tryEnter, 300));
  }
}
