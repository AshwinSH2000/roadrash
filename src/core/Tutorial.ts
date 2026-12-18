import type { ControlName } from "./MobileInputManager";
import type { TutorialCard } from "../ui/TutorialOverlay";

/**
 * The first-run tutorial for the touch controls, as a state machine that knows nothing about
 * bikes or the DOM: `Game` hands it a `TutorialHost` and calls `update` once per frame.
 *
 *   GAS   hold gas to get moving          (game held until the first press)
 *   BRAKE press brake to slow down        (held until the first press)
 *   STEER tilt the phone both ways        (world runs; waits for a tilt each way)
 *   KICK  a rider pulls alongside, kick   (held until the first press)
 *   PUNCH a second rider, punch           (held until the first press)
 *   NITRO press nitro
 *
 * "Held" means the world is frozen with the target control lit and every other control dead.
 * Between presses the world runs, and the controls stay limited to the one being taught.
 */

const STORAGE_KEY = "roadrash.tutorialSeen";

export function hasSeenTutorial(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function markTutorialSeen(): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, "1");
  } catch {
    // Private mode or storage off: the tutorial just shows again next time.
  }
}

/** Speed the gas step waits for, and the one the brake step slows down to, in m/s. */
const GAS_TARGET_SPEED = 15;
const BRAKE_TARGET_SPEED = 8;
/** Speed the player's bike is held at between steps, so a rider can pull alongside. */
export const TUTORIAL_CRUISE_SPEED = 15;
/** Seconds between the kick landing and the next rider being sent in; they take about 2 s to arrive. */
const NEXT_RIDER_DELAY = 1;
/** Seconds to show "nice one" for after a hit. */
const PRAISE_SECONDS = 1.2;
/** A rider that has not pulled alongside after this long is put back behind the player and sent again. */
const ARRIVAL_TIMEOUT = 7;
/** Seconds of boost to watch before the tutorial ends, and how long the closing card shows. */
const NITRO_WATCH_SECONDS = 2.5;
const FINISH_SECONDS = 2.2;

/** Steering value (-1..1) that counts as a tilt to that side: about 11 degrees from straight ahead. */
const TILT_THRESHOLD = 0.45;
/** The steer step moves on after this long even if tilt never registers, e.g. a device with no sensor. */
const STEER_TIMEOUT = 25;
const STEER_PRAISE_SECONDS = 1;

const TOTAL_STEPS = 6;

export interface TutorialHost {
  /** Player's forward speed, m/s. */
  playerSpeed(): number;
  gasHeld(): boolean;
  brakeHeld(): boolean;
  /** Tilt steering, -1 (left) .. 1 (right). */
  steer(): number;
  tiltReady(): boolean;
  /** Switches tilt on; called straight from a tap on the card's button. */
  enableTilt(): void;
  /** Takes the way the phone is held now as straight ahead. */
  recenterTilt(): void;
  /** A tap of this control is waiting to be used. Does not consume it. */
  wasPressed(control: "kick" | "punch" | "nitro"): boolean;
  nitroActive(): boolean;
  /** Puts the next opponent behind the player, matching speed and closing in. `again` re-sends the same one. */
  spawnBuddy(again: boolean): void;
  /** Whether that opponent is level with the player, in reach of a strike. */
  buddyBeside(): boolean;
  /** The opponent is done with: stop chasing. */
  releaseBuddy(): void;
  setFocus(allowed: ControlName[] | null, highlight: ControlName | null): void;
  show(card: TutorialCard | null): void;
  /** The tutorial is over, finished or skipped. */
  finish(): void;
}

type Stage =
  | "gas-wait"
  | "gas-run"
  | "brake-wait"
  | "brake-run"
  | "steer-run"
  | "steer-done"
  | "kick-arrive"
  | "kick-wait"
  | "kick-run"
  | "kick-done"
  | "punch-arrive"
  | "punch-wait"
  | "punch-run"
  | "punch-done"
  | "nitro-wait"
  | "nitro-run"
  | "finish";

export class Tutorial {
  private stage: Stage = "gas-wait";
  private timer = 0;
  private running = false;
  private hit = false;
  private tiltedLeft = false;
  private tiltedRight = false;
  private tiltWasReady = false;

  constructor(private readonly host: TutorialHost) {}

  /** True from `start` until the tutorial ends. */
  get active(): boolean {
    return this.running;
  }

  /** The world is held still, waiting for the player to press what is lit. */
  get frozen(): boolean {
    return this.running && this.stage.endsWith("-wait");
  }

  /** The player's bike is held at a steady speed for them, because gas is not part of this step. */
  get cruise(): boolean {
    if (!this.running) return false;
    return !(this.stage.startsWith("gas") || this.stage.startsWith("brake"));
  }

  start(): void {
    this.running = true;
    this.enter("gas-wait");
  }

  skip(): void {
    this.end();
  }

  /** The player's strike landed on the rider sent in for it. */
  onHit(kind: "kick" | "punch", blocked: boolean): void {
    if (!this.running || blocked) return;
    if ((this.stage === "kick-run" && kind === "kick") || (this.stage === "punch-run" && kind === "punch")) {
      this.hit = true;
    }
  }

  update(dt: number): void {
    if (!this.running) return;
    const host = this.host;
    switch (this.stage) {
      case "gas-wait":
        if (host.gasHeld()) this.enter("gas-run");
        break;
      case "gas-run":
        if (host.playerSpeed() >= GAS_TARGET_SPEED) this.enter("brake-wait");
        break;
      case "brake-wait":
        if (host.brakeHeld()) this.enter("brake-run");
        break;
      case "brake-run":
        if (host.playerSpeed() <= BRAKE_TARGET_SPEED) this.enter("steer-run");
        break;
      case "steer-run":
        this.updateSteer(dt);
        break;
      case "steer-done":
        this.timer += dt;
        if (this.timer >= STEER_PRAISE_SECONDS) this.enter("kick-arrive");
        break;
      case "kick-arrive":
        if (this.arrived(dt)) this.enter("kick-wait");
        break;
      case "kick-wait":
        if (host.wasPressed("kick")) this.enter("kick-run");
        break;
      case "kick-run":
        if (this.hit) this.enter("kick-done");
        break;
      case "kick-done":
        this.timer += dt;
        if (this.timer >= NEXT_RIDER_DELAY) this.enter("punch-arrive");
        break;
      case "punch-arrive":
        if (this.arrived(dt)) this.enter("punch-wait");
        break;
      case "punch-wait":
        if (host.wasPressed("punch")) this.enter("punch-run");
        break;
      case "punch-run":
        if (this.hit) this.enter("punch-done");
        break;
      case "punch-done":
        this.timer += dt;
        if (this.timer >= PRAISE_SECONDS) this.enter("nitro-wait");
        break;
      case "nitro-wait":
        if (host.wasPressed("nitro")) this.enter("nitro-run");
        break;
      case "nitro-run":
        if (host.nitroActive()) this.timer += dt;
        if (this.timer >= NITRO_WATCH_SECONDS) this.enter("finish");
        break;
      case "finish":
        this.timer += dt;
        if (this.timer >= FINISH_SECONDS) this.end();
        break;
    }
  }

  /** Watches for a tilt each way, and for tilt being switched on, redrawing the card when either changes. */
  private updateSteer(dt: number): void {
    this.timer += dt;
    const steer = this.host.steer();
    const ready = this.host.tiltReady();
    const leftBefore = this.tiltedLeft;
    const rightBefore = this.tiltedRight;
    if (ready && steer <= -TILT_THRESHOLD) this.tiltedLeft = true;
    if (ready && steer >= TILT_THRESHOLD) this.tiltedRight = true;
    if (ready !== this.tiltWasReady || leftBefore !== this.tiltedLeft || rightBefore !== this.tiltedRight) {
      this.tiltWasReady = ready;
      if (ready && !this.tiltedLeft && !this.tiltedRight) this.host.recenterTilt();
      this.showSteerCard();
    }
    if ((this.tiltedLeft && this.tiltedRight) || this.timer >= STEER_TIMEOUT) this.enter("steer-done");
  }

  private showSteerCard(): void {
    const ready = this.host.tiltReady();
    this.host.show({
      step: 3,
      total: TOTAL_STEPS,
      title: "STEER",
      body: ready ? "Tilt your phone left and right" : "Tilt steering is off. Switch it on, then tilt your phone",
      dim: false,
      tilt: { left: this.tiltedLeft, right: this.tiltedRight },
      action: ready ? undefined : { label: "Enable tilt", onTap: () => this.host.enableTilt() },
    });
  }

  /** Counts the wait for a rider to pull alongside; true once they have. Re-sends a rider that never gets there. */
  private arrived(dt: number): boolean {
    this.timer += dt;
    if (this.host.buddyBeside()) return true;
    if (this.timer >= ARRIVAL_TIMEOUT) {
      this.timer = 0;
      this.host.spawnBuddy(true);
    }
    return false;
  }

  private end(): void {
    if (!this.running) return;
    this.running = false;
    markTutorialSeen();
    this.host.setFocus(null, null);
    this.host.show(null);
    this.host.finish();
  }

  private enter(stage: Stage): void {
    this.stage = stage;
    this.timer = 0;
    this.hit = false;
    this.tiltedLeft = false;
    this.tiltedRight = false;
    const host = this.host;
    const card = (step: number, title: string, body: string, dim: boolean): void =>
      host.show({ step, total: TOTAL_STEPS, title, body, dim });
    switch (stage) {
      case "gas-wait":
        host.setFocus(["gas"], "gas");
        card(1, "GAS", "Press and hold the GAS button to speed up", true);
        break;
      case "gas-run":
        host.setFocus(["gas"], null);
        card(1, "GAS", "Keep holding GAS", false);
        break;
      case "brake-wait":
        host.setFocus(["brake"], "brake");
        card(2, "BRAKE", "Press the BRAKE button to slow down", true);
        break;
      case "brake-run":
        host.setFocus(["brake"], null);
        card(2, "BRAKE", "Keep holding BRAKE", false);
        break;
      case "steer-run":
        host.setFocus([], null);
        this.tiltWasReady = host.tiltReady();
        if (this.tiltWasReady) host.recenterTilt();
        this.showSteerCard();
        break;
      case "steer-done":
        host.setFocus([], null);
        card(3, "NICE!", "You are steering", false);
        break;
      case "kick-arrive":
        host.setFocus([], null);
        host.spawnBuddy(false);
        card(4, "KICK", "A rider is coming up beside you…", false);
        break;
      case "kick-wait":
        host.setFocus(["kick"], "kick");
        card(4, "KICK", "Tap KICK to knock the rider off", true);
        break;
      case "kick-run":
        host.setFocus(["kick"], "kick");
        card(4, "KICK", "Tap KICK to knock the rider off", false);
        break;
      case "kick-done":
        host.setFocus([], null);
        host.releaseBuddy();
        card(4, "NICE KICK!", "Down he goes", false);
        break;
      case "punch-arrive":
        host.setFocus([], null);
        host.spawnBuddy(false);
        card(5, "PUNCH", "Another rider is on the way…", false);
        break;
      case "punch-wait":
        host.setFocus(["punch"], "punch");
        card(5, "PUNCH", "Tap PUNCH to hit this one", true);
        break;
      case "punch-run":
        host.setFocus(["punch"], "punch");
        card(5, "PUNCH", "Tap PUNCH to hit this one", false);
        break;
      case "punch-done":
        host.setFocus([], null);
        host.releaseBuddy();
        card(5, "NICE PUNCH!", "Another one off the bike", false);
        break;
      case "nitro-wait":
        host.setFocus(["nitro"], "nitro");
        card(6, "NITRO", "Tap NITRO for a burst of speed", true);
        break;
      case "nitro-run":
        host.setFocus(["nitro"], null);
        card(6, "NITRO", "Hold on!", false);
        break;
      case "finish":
        host.setFocus([], null);
        card(6, "YOU'RE READY", "Get set for the race", false);
        break;
    }
  }
}
