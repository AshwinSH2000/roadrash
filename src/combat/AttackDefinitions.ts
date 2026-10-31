import * as THREE from "three";

/**
 * The two attacks, defined as data.
 *
 * Everything that distinguishes a punch from a kick lives here — reach,
 * width, timing, force — so the combat code itself has no idea which is
 * which. That matters because the AI will be choosing between them next
 * phase, and it should be choosing on numbers rather than on a branch.
 *
 * The trade is the classic one and it needs to be legible while riding: the
 * punch is quick, short and light; the kick is slow, long and heavy. A kick
 * that misses leaves you flailing for more than half a second, which is the
 * cost that makes throwing one a decision.
 */

export enum AttackKind {
  PUNCH = "punch",
  KICK = "kick",
}

export interface AttackDefinition {
  kind: AttackKind;
  /** Seconds of wind-up before the strike can connect. */
  windup: number;
  /** Seconds the strike is live and can connect. */
  active: number;
  /** Seconds afterwards during which no new attack may start. */
  recovery: number;
  /** How far the strike reaches, in metres, measured between chassis centres. */
  range: number;
  /**
   * Half-angle of the strike's cone, in radians, measured from the attacker's
   * sideways axis. A rider must be beside you, not in front or behind.
   */
  arc: number;
  /** Base knockback impulse, in newton-seconds. */
  knockback: number;
  /**
   * How much the closing speed between the two riders adds to the knockback,
   * as a multiplier per m/s. Small on purpose — the victim's ragdoll already
   * inherits their own velocity, so a hit at speed throws them a long way
   * without any help here. This is the extra bite of being caught while
   * closing, not the main effect.
   */
  closingSpeedBonus: number;
  /** Extra seconds the attacker is stuck recovering when this strike is blocked. */
  blockedStagger: number;
  /** Seconds the blocker's guard stays down after absorbing this strike. */
  guardCooldown: number;
}

export const PUNCH: AttackDefinition = {
  kind: AttackKind.PUNCH,
  // The wind-up is the visible draw-and-swing of the baton, which has to be
  // long enough to read; the hit lands at its end.
  windup: 0.32,
  active: 0.12,
  recovery: 0.36,
  // Tightened from 2.3 m (requested directly: riders were landing hits from
  // too far apart) — see CombatBehavior's STRIKE_LATERAL, which positions a
  // hunting bot within this reach with margin to spare.
  range: 1.6,
  arc: THREE.MathUtils.degToRad(58),
  knockback: 240,
  closingSpeedBonus: 0.02,
  blockedStagger: 0.5,
  guardCooldown: 0.4,
};

export const KICK: AttackDefinition = {
  kind: AttackKind.KICK,
  // Long enough to stand on the pegs, chamber the leg and throw it.
  windup: 0.45,
  active: 0.15,
  recovery: 0.6,
  // Tightened from 3.0 m — see PUNCH's range comment.
  range: 2.1,
  arc: THREE.MathUtils.degToRad(44),
  knockback: 420,
  closingSpeedBonus: 0.03,
  blockedStagger: 0.8,
  guardCooldown: 1.0,
};

export const ATTACKS: Record<AttackKind, AttackDefinition> = {
  [AttackKind.PUNCH]: PUNCH,
  [AttackKind.KICK]: KICK,
};

/** Total time an attack occupies, from input to being able to act again. */
export function attackDuration(definition: AttackDefinition): number {
  return definition.windup + definition.active + definition.recovery;
}

/**
 * The guard. Raising it takes a beat, so it has to be read in advance — a
 * strike already landing finds it still coming up. It can't be held forever
 * and it drops for a while after soaking a hit, so it answers a corner you
 * can't steer out of, not a fight you can sit in.
 */
export const GUARD = {
  /** Seconds from pressing block to the guard being able to stop a strike. */
  raise: 0.08,
  /** Longest the guard can be held before it drops on its own. */
  maxHold: 1.0,
  /** Seconds before it can be raised again after being lowered by choice or timeout. */
  cooldown: 0.35,
};
