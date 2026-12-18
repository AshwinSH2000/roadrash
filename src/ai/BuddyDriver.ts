import * as THREE from "three";
import type { Driver, Racer } from "../entities/Racer";
import { LOCAL_FORWARD, LOCAL_RIGHT } from "../utils/Directions";

/** How far to the player's side the buddy rides, in metres between bike centres. Inside both strike ranges. */
export const BUDDY_SIDE_GAP = 1.5;

/** Seconds of travel the aim point sits ahead of the player, plus a floor in metres. */
const LOOKAHEAD_BASE = 7;
const LOOKAHEAD_SECONDS = 0.4;
/** Converts a gap along the road (m) into extra speed (m/s), and the most it may add or take away. */
const CATCH_UP_GAIN = 0.9;
const MAX_CATCH_UP = 12;
const MAX_FALL_BACK = 6;
/** Converts a speed error (m/s) into throttle, as the bots do. */
const THROTTLE_GAIN = 0.5;

/**
 * A rider for the tutorial: rides level with the player, on the given side, matching the player's speed,
 * so a punch or a kick has someone to land on. Steers by the same pure-pursuit arc the opponent AI uses.
 */
export class BuddyDriver implements Driver {
  private readonly tmpForward = new THREE.Vector3();
  private readonly tmpRight = new THREE.Vector3();
  private readonly tmpPlayerForward = new THREE.Vector3();
  private readonly tmpPlayerRight = new THREE.Vector3();
  private readonly tmpAim = new THREE.Vector3();

  constructor(
    private readonly self: Racer,
    private readonly player: Racer,
    /** +1 to ride on the player's right, -1 on their left. */
    private readonly side: number,
  ) {}

  tick(): void {
    const bike = this.self.bike;
    const lead = this.player.bike;
    const cfg = bike.controller.tuning;

    this.tmpPlayerForward.copy(LOCAL_FORWARD).applyQuaternion(lead.worldQuaternion).setY(0).normalize();
    this.tmpPlayerRight.copy(LOCAL_RIGHT).applyQuaternion(lead.worldQuaternion).setY(0).normalize();
    this.tmpForward.copy(LOCAL_FORWARD).applyQuaternion(bike.worldQuaternion).setY(0).normalize();
    this.tmpRight.copy(LOCAL_RIGHT).applyQuaternion(bike.worldQuaternion).setY(0).normalize();

    // Where the buddy should be now, and a point further up the road to steer at.
    const lookahead = LOOKAHEAD_BASE + LOOKAHEAD_SECONDS * Math.abs(bike.forwardSpeed);
    this.tmpAim
      .copy(lead.worldPosition)
      .addScaledVector(this.tmpPlayerRight, this.side * BUDDY_SIDE_GAP)
      .addScaledVector(this.tmpPlayerForward, lookahead);
    const toAim = this.tmpAim.sub(bike.worldPosition).setY(0);
    const distance = toAim.length();
    let steer = 0;
    if (distance > 1e-3) {
      const alpha = Math.atan2(toAim.dot(this.tmpRight), toAim.dot(this.tmpForward));
      const requiredAngle = Math.atan(cfg.wheelBase * ((2 * Math.sin(alpha)) / distance));
      const available = bike.controller.steerLimit || cfg.maxSteerAngle;
      steer = THREE.MathUtils.clamp(requiredAngle / available, -1, 1);
    }

    // Positive when the buddy is behind the player along the player's heading.
    const behind =
      this.tmpAim.copy(lead.worldPosition).sub(bike.worldPosition).setY(0).dot(this.tmpPlayerForward);
    const target =
      lead.forwardSpeed + THREE.MathUtils.clamp(CATCH_UP_GAIN * behind, -MAX_FALL_BACK, MAX_CATCH_UP);
    const throttle = THREE.MathUtils.clamp((target - bike.forwardSpeed) * THROTTLE_GAIN, -1, 1);
    bike.setInput(throttle, steer);
  }
}

/** Driver for a rider the tutorial has finished with: no input at all. */
export class IdleDriver implements Driver {
  constructor(private readonly self: Racer) {}

  tick(): void {
    this.self.bike.setInput(0, 0);
  }
}
