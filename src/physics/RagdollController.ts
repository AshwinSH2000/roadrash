import * as THREE from "three";
import RAPIER from "@dimforge/rapier3d-compat";
import type { PhysicsWorld } from "./PhysicsWorld";
import { GROUPS_RIDER } from "./CollisionGroups";

/**
 * A simplified jointed ragdoll for knocked-off riders.
 *
 * Eleven bodies: pelvis, torso, head, and an upper and lower segment per limb,
 * joined by ball joints at the neck and spine, limited hinges at the elbows and
 * knees, and at the shoulders and hips a chain of three limited hinges (see
 * `BoneSpec.limits`) so a limb stops at the range a real joint has. Limbs were a single capsule each at first, because
 * every extra joint is another constraint for the solver to fight over and
 * fewer, heavier bodies settle far more reliably — and "settles reliably" is
 * the actual requirement, since the recovery state machine can't advance
 * until the ragdoll stops moving. The hinges are limited so the extra joints
 * cannot fold the wrong way, and `fall-sim` is what proves they still settle.
 *
 * Nothing about the tumble is scripted. The bodies inherit the rider's
 * velocity at the moment of separation plus whatever impulse knocked them
 * off, so a fall at 130 km/h throws them much further than one at 40, which
 * is what the design asks for.
 */

/** Total rider mass in kg, split across the bodies below. */
const RIDER_MASS = 78;

export interface BoneSpec {
  name: string;
  /** Offset from the pelvis, in the rider's local frame, in metres. */
  offset: THREE.Vector3;
  halfHeight: number;
  radius: number;
  mass: number;
  /** Which bone this hangs from, and where the joint sits relative to each. */
  parent?: string;
  anchorOnParent?: THREE.Vector3;
  anchorOnSelf?: THREE.Vector3;
  /**
   * Elbows and knees: a hinge about the rider's X axis rather than a ball
   * joint, limited to this range of angles (radians, right-handed about +X
   * measured from the straight pose), so limbs fold the way limbs do.
   */
  hinge?: { min: number; max: number; /** Angle the joint is eased toward, a little bent like a relaxed limb. */ rest: number };
  /**
   * Muscle tone on a ball joint: how hard it pulls the bone back toward the
   * straight pose, and how much it resists being swung. Without it every
   * joint is a free swivel and the body folds like a sack. Given as a
   * natural frequency (rad/s) and damping ratio, so the torque scales with
   * the bones' own inertia — a stiffness in N·m/rad tuned for a torso blows
   * up a 2 kg forearm. `limit` is the swing, in radians, past which the pull
   * stiffens sharply: a joint's range, so a spine cannot fold double or a
   * neck turn the head backwards.
   */
  tone?: { frequency: number; damping: number; limit: number; /** Smallest tone scale, so the joint never goes fully limp. */ floor?: number };
  /**
   * Shoulders and hips: the range of a real ball joint, as hard stops. Rapier's ball joint has no
   * limits, and a spring cannot hold a limb against the whip of a fall, so the joint is built as three
   * hinges in a row (about X, then Z, then the limb's own length) through two small bodies with no
   * collider, each hinge with its own limits. Swing about the rider's X axis (negative is the limb
   * going forward, positive back) and about Z (`out` positive is away from the body, `in` across it),
   * and the twist about the limb's length, in radians. The tone's frequency and damping tune a motor
   * on each hinge that eases the limb back toward straight.
   */
  limits?: { x: [number, number]; out: number; in: number; twist: number };
  /** +1 for the rider's left side (+X), -1 for the right, which mirrors the outward swing. */
  side?: 1 | -1;
}

/**
 * Muscle tone per joint. Strong in the spine and neck (a body's core holds
 * its shape), moderate at the hips, light at the shoulders where arms are
 * free to fling. `RAGDOLL_TONE.scale` multiplies every joint's stiffness
 * (its square root, in frequency terms) — 0 is the old limp ragdoll.
 */
const SPINE_TONE = { frequency: 13, damping: 0.6, limit: 0.5 };
const NECK_TONE = { frequency: 14, damping: 0.7, limit: 0.6 };
const SHOULDER_TONE = { frequency: 9, damping: 0.7, limit: 1.8, floor: 0.12 };
const HIP_TONE = { frequency: 11, damping: 0.75, limit: 1.1, floor: 0.15 };
/** Hip: the leg swings forward a long way, back a little, out some, and barely across; little twist. */
const HIP_LIMITS = { x: [-1.6, 0.45] as [number, number], out: 0.75, in: 0.3, twist: 0.45 };
/** Shoulder: the arm goes overhead forward, less far back, out wide, and little across the chest. */
const SHOULDER_LIMITS = { x: [-2.6, 1.0] as [number, number], out: 2.4, in: 0.6, twist: 0.9 };
/** Elbows and knees: a spring and damper on the joint's motor, so it resists folding rather than flopping. */
const HINGE_FREQUENCY = 9;
const HINGE_DAMPING = 0.8;
const HINGE_FLOOR = 0.2;
/** The two small bodies a shoulder or hip passes through: mass in kg and radius in metres. */
const GIMBAL_MASS = 0.5;
const GIMBAL_RADIUS = 0.1;

export const RAGDOLL_TONE = { scale: 1 };
/** Seconds the tone holds at full strength after the fall begins, then the seconds it takes to let go. */
const TONE_HOLD = 1.2;
const TONE_RELAX = 1.5;

/** Knees fold the shin backward and elbows the forearm forward; neither bends the other way. */
const KNEE_LIMITS = { min: 0, max: 2.4, rest: 0.25 };
const ELBOW_LIMITS = { min: -2.4, max: 0, rest: -0.25 };

export const BONES: readonly BoneSpec[] = [
  { name: "pelvis", offset: new THREE.Vector3(0, 0, 0), halfHeight: 0.1, radius: 0.15, mass: RIDER_MASS * 0.2 },
  {
    name: "torso",
    offset: new THREE.Vector3(0, 0.38, 0),
    halfHeight: 0.16,
    radius: 0.16,
    mass: RIDER_MASS * 0.33,
    parent: "pelvis",
    anchorOnParent: new THREE.Vector3(0, 0.14, 0),
    anchorOnSelf: new THREE.Vector3(0, -0.22, 0),
    tone: SPINE_TONE,
  },
  {
    name: "head",
    offset: new THREE.Vector3(0, 0.72, 0),
    halfHeight: 0.06,
    radius: 0.12,
    mass: RIDER_MASS * 0.08,
    parent: "torso",
    anchorOnParent: new THREE.Vector3(0, 0.2, 0),
    anchorOnSelf: new THREE.Vector3(0, -0.14, 0),
    tone: NECK_TONE,
  },
  {
    name: "upperArmLeft",
    offset: new THREE.Vector3(0.29, 0.5, 0),
    halfHeight: 0.09,
    radius: 0.07,
    mass: RIDER_MASS * 0.03,
    parent: "torso",
    anchorOnParent: new THREE.Vector3(0.17, 0.14, 0),
    anchorOnSelf: new THREE.Vector3(0, 0.16, 0),
    tone: SHOULDER_TONE,
    limits: SHOULDER_LIMITS,
    side: 1,
  },
  {
    name: "foreArmLeft",
    offset: new THREE.Vector3(0.29, 0.2, 0),
    halfHeight: 0.08,
    radius: 0.065,
    mass: RIDER_MASS * 0.02,
    parent: "upperArmLeft",
    anchorOnParent: new THREE.Vector3(0, -0.16, 0),
    anchorOnSelf: new THREE.Vector3(0, 0.145, 0),
    hinge: ELBOW_LIMITS,
  },
  {
    name: "upperArmRight",
    offset: new THREE.Vector3(-0.29, 0.5, 0),
    halfHeight: 0.09,
    radius: 0.07,
    mass: RIDER_MASS * 0.03,
    parent: "torso",
    anchorOnParent: new THREE.Vector3(-0.17, 0.14, 0),
    anchorOnSelf: new THREE.Vector3(0, 0.16, 0),
    tone: SHOULDER_TONE,
    limits: SHOULDER_LIMITS,
    side: -1,
  },
  {
    name: "foreArmRight",
    offset: new THREE.Vector3(-0.29, 0.2, 0),
    halfHeight: 0.08,
    radius: 0.065,
    mass: RIDER_MASS * 0.02,
    parent: "upperArmRight",
    anchorOnParent: new THREE.Vector3(0, -0.16, 0),
    anchorOnSelf: new THREE.Vector3(0, 0.145, 0),
    hinge: ELBOW_LIMITS,
  },
  {
    name: "upperLegLeft",
    offset: new THREE.Vector3(0.13, -0.3, 0),
    halfHeight: 0.12,
    radius: 0.09,
    mass: RIDER_MASS * 0.095,
    parent: "pelvis",
    anchorOnParent: new THREE.Vector3(0.11, -0.12, 0),
    anchorOnSelf: new THREE.Vector3(0, 0.21, 0),
    tone: HIP_TONE,
    limits: HIP_LIMITS,
    side: 1,
  },
  {
    name: "lowerLegLeft",
    offset: new THREE.Vector3(0.13, -0.7, 0),
    halfHeight: 0.12,
    radius: 0.075,
    mass: RIDER_MASS * 0.05,
    parent: "upperLegLeft",
    anchorOnParent: new THREE.Vector3(0, -0.21, 0),
    anchorOnSelf: new THREE.Vector3(0, 0.195, 0),
    hinge: KNEE_LIMITS,
  },
  {
    name: "upperLegRight",
    offset: new THREE.Vector3(-0.13, -0.3, 0),
    halfHeight: 0.12,
    radius: 0.09,
    mass: RIDER_MASS * 0.095,
    parent: "pelvis",
    anchorOnParent: new THREE.Vector3(-0.11, -0.12, 0),
    anchorOnSelf: new THREE.Vector3(0, 0.21, 0),
    tone: HIP_TONE,
    limits: HIP_LIMITS,
    side: -1,
  },
  {
    name: "lowerLegRight",
    offset: new THREE.Vector3(-0.13, -0.7, 0),
    halfHeight: 0.12,
    radius: 0.075,
    mass: RIDER_MASS * 0.05,
    parent: "upperLegRight",
    anchorOnParent: new THREE.Vector3(0, -0.21, 0),
    anchorOnSelf: new THREE.Vector3(0, 0.195, 0),
    hinge: KNEE_LIMITS,
  },
];

/**
 * Speeds below which the ragdoll counts as still, in m/s and rad/s.
 *
 * The angular threshold is deliberately loose. These are small bodies — an
 * arm is 7 cm across — so a few rad/s of residual spin is a couple of
 * centimetres of surface movement, invisible on screen but easily enough to
 * fail a strict test forever and leave the rider lying in the road.
 */
const SETTLE_LINEAR = 0.5;
const SETTLE_ANGULAR = 2.5;
/** How long it must stay still before the rider is allowed to get up, in seconds. */
const SETTLE_HOLD = 0.45;
/**
 * A ragdoll is force-settled after this long regardless. Without it a body
 * wedged against terrain and jittering below the velocity thresholds could
 * strand a rider for the rest of the race.
 */
const SETTLE_TIMEOUT = 6;

/** Supplies what each ragdoll body looks like; the default is a plain capsule. */
export interface RagdollVisuals {
  create(spec: BoneSpec): THREE.Object3D;
  dispose(): void;
}

interface Bone {
  spec: BoneSpec;
  body: RAPIER.RigidBody;
  mesh: THREE.Object3D;
  /** Body transform at the last two ticks, interpolated at render time like the bike's. */
  prevPos: THREE.Vector3;
  currPos: THREE.Vector3;
  prevQuat: THREE.Quaternion;
  currQuat: THREE.Quaternion;
}

export class RagdollController {
  private bones: Bone[] = [];
  private joints: RAPIER.ImpulseJoint[] = [];
  /** The small bodies inside shoulders and hips; no collider, so nothing else sees them. */
  private gimbalBodies: RAPIER.RigidBody[] = [];
  /** Every hinge with a motor (elbows, knees, and the three in each shoulder and hip), tuned by `tuneMotors`. */
  private motors: Array<{ joint: RAPIER.RevoluteImpulseJoint; rest: number; frequency: number; damping: number; floor: number }> = [];
  private readonly group = new THREE.Group();

  private stillFor = 0;
  private aliveFor = 0;

  private readonly tmpVec = new THREE.Vector3();
  private readonly renderedPose = new Map<string, { position: THREE.Vector3; quaternion: THREE.Quaternion }>();
  private readonly tmpParent = new THREE.Quaternion();
  private readonly tmpChild = new THREE.Quaternion();
  private readonly tmpRel = new THREE.Quaternion();
  private readonly tmpErr = new THREE.Vector3();
  private readonly tmpRelVel = new THREE.Vector3();
  private readonly tmpTorque = new THREE.Vector3();

  constructor(
    private readonly physics: PhysicsWorld,
    private readonly scene: THREE.Scene,
    private readonly color: number,
    private readonly visuals: RagdollVisuals | null = null,
  ) {
    this.scene.add(this.group);
  }

  get isActive(): boolean {
    return this.bones.length > 0;
  }

  /** World position of the pelvis — what the camera follows during a fall. */
  get pelvisPosition(): THREE.Vector3 {
    const pelvis = this.bones[0];
    if (!pelvis) return this.tmpVec.set(0, 0, 0);
    const t = pelvis.body.translation();
    return this.tmpVec.set(t.x, t.y, t.z);
  }

  /**
   * Builds the ragdoll at `origin`, facing `orientation`, already moving at
   * `velocity` with `impulse` applied to the torso.
   *
   * The inherited velocity is the whole point: the fall's distance and
   * direction emerge from the momentum the rider actually had, rather than
   * from a canned animation.
   */
  spawn(
    origin: THREE.Vector3,
    orientation: THREE.Quaternion,
    velocity: THREE.Vector3,
    impulse: THREE.Vector3,
  ): void {
    if (this.isActive) this.despawn();
    this.stillFor = 0;
    this.aliveFor = 0;

    const byName = new Map<string, Bone>();
    const worldOffset = new THREE.Vector3();

    for (const spec of BONES) {
      worldOffset.copy(spec.offset).applyQuaternion(orientation);
      const position = worldOffset.add(origin);

      const body = this.physics.world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(position.x, position.y, position.z)
          .setRotation({ x: orientation.x, y: orientation.y, z: orientation.z, w: orientation.w })
          .setLinvel(velocity.x, velocity.y, velocity.z)
          .setLinearDamping(0.45)
          // Generous angular damping: a tumbling ragdoll that keeps spinning
          // never satisfies the settle test, and a rider who never gets up is
          // worse than one who tumbles slightly less dramatically.
          .setAngularDamping(1.6)
          .setCcdEnabled(true),
      );

      this.physics.world.createCollider(
        RAPIER.ColliderDesc.capsule(spec.halfHeight, spec.radius)
          .setMass(spec.mass)
          .setFriction(1.2)
          .setRestitution(0.02)
          .setCollisionGroups(GROUPS_RIDER),
        body,
      );

      const mesh = this.visuals ? this.visuals.create(spec) : this.capsuleVisual(spec);
      this.group.add(mesh);

      const bone: Bone = {
        spec,
        body,
        mesh,
        prevPos: position.clone(),
        currPos: position.clone(),
        prevQuat: orientation.clone(),
        currQuat: orientation.clone(),
      };
      this.bones.push(bone);
      byName.set(spec.name, bone);
    }

    for (const bone of this.bones) {
      const { spec } = bone;
      if (!spec.parent || !spec.anchorOnParent || !spec.anchorOnSelf) continue;
      const parent = byName.get(spec.parent);
      if (!parent) continue;
      if (spec.limits) {
        this.joinThroughGimbal(parent, bone, spec.limits, spec.side ?? 1, spec.tone, orientation);
        continue;
      }
      const hinge = spec.hinge;
      const data = hinge
        ? RAPIER.JointData.revolute(spec.anchorOnParent, spec.anchorOnSelf, { x: 1, y: 0, z: 0 })
        : RAPIER.JointData.spherical(spec.anchorOnParent, spec.anchorOnSelf);
      const joint = this.physics.world.createImpulseJoint(data, parent.body, bone.body, true);
      if (hinge) {
        const revolute = joint as RAPIER.RevoluteImpulseJoint;
        revolute.setLimits(hinge.min, hinge.max);
        this.addMotor(revolute, hinge.rest, HINGE_FREQUENCY, HINGE_DAMPING, HINGE_FLOOR);
      }
      this.joints.push(joint);
    }

    const torso = byName.get("torso");
    torso?.body.applyImpulse({ x: impulse.x, y: impulse.y, z: impulse.z }, true);
  }

  /**
   * A shoulder or hip: parent, hinge about X, small body, hinge about Z, small body, hinge about the
   * limb's length, limb. The joint sits where the limb's anchor is on the parent; at the start all the
   * bodies share one orientation, so every hinge reads zero and the limits are measured from straight.
   */
  private joinThroughGimbal(
    parent: Bone,
    limb: Bone,
    limits: NonNullable<BoneSpec["limits"]>,
    side: 1 | -1,
    tone: BoneSpec["tone"],
    orientation: THREE.Quaternion,
  ): void {
    const spec = limb.spec;
    const anchor = spec.anchorOnParent!;
    // World position of the joint, from the parent's own spawn pose.
    const pt = parent.body.translation();
    const at = this.tmpVec.copy(anchor).applyQuaternion(orientation);
    const gimbal = (): RAPIER.RigidBody => {
      const body = this.physics.world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(pt.x + at.x, pt.y + at.y, pt.z + at.z)
          .setRotation({ x: orientation.x, y: orientation.y, z: orientation.z, w: orientation.w })
          .setLinvel(parent.body.linvel().x, parent.body.linvel().y, parent.body.linvel().z)
          .setLinearDamping(0.45)
          .setAngularDamping(1.6),
      );
      // A collider only for its mass and inertia; it belongs to no group, so nothing touches it.
      this.physics.world.createCollider(RAPIER.ColliderDesc.ball(GIMBAL_RADIUS).setMass(GIMBAL_MASS).setCollisionGroups(0), body);
      this.gimbalBodies.push(body);
      return body;
    };
    const first = gimbal();
    const second = gimbal();
    const zero = { x: 0, y: 0, z: 0 };
    const frequency = tone?.frequency ?? 9;
    const damping = tone?.damping ?? 0.7;
    const floor = tone?.floor ?? 0;
    const link = (
      a: RAPIER.RigidBody,
      anchorA: THREE.Vector3 | typeof zero,
      b: RAPIER.RigidBody,
      anchorB: THREE.Vector3 | typeof zero,
      axis: { x: number; y: number; z: number },
      min: number,
      max: number,
    ): void => {
      const joint = this.physics.world.createImpulseJoint(RAPIER.JointData.revolute(anchorA, anchorB, axis), a, b, true) as RAPIER.RevoluteImpulseJoint;
      joint.setLimits(min, max);
      this.addMotor(joint, 0, frequency, damping, floor);
      this.joints.push(joint);
    };
    // Outward is positive about Z on the left (+X) and negative on the right.
    const zMin = side === 1 ? -limits.in : -limits.out;
    const zMax = side === 1 ? limits.out : limits.in;
    link(parent.body, anchor, first, zero, { x: 1, y: 0, z: 0 }, limits.x[0], limits.x[1]);
    link(first, zero, second, zero, { x: 0, y: 0, z: 1 }, zMin, zMax);
    link(second, zero, limb.body, spec.anchorOnSelf!, { x: 0, y: 1, z: 0 }, -limits.twist, limits.twist);
  }

  private addMotor(joint: RAPIER.RevoluteImpulseJoint, rest: number, frequency: number, damping: number, floor: number): void {
    // Acceleration-based: the same numbers suit a light forearm and a heavier shin.
    joint.configureMotorModel(RAPIER.MotorModel.AccelerationBased);
    this.motors.push({ joint, rest, frequency, damping, floor });
  }

  private capsuleVisual(spec: BoneSpec): THREE.Object3D {
    const mesh = new THREE.Mesh(
      new THREE.CapsuleGeometry(spec.radius, spec.halfHeight * 2, 4, 10),
      new THREE.MeshStandardMaterial({
        color: spec.name === "head" ? 0xe0c8a0 : this.color,
        roughness: 0.8,
      }),
    );
    mesh.castShadow = true;
    return mesh;
  }

  /** Advances the settle test. Returns true once the rider may start getting up. */
  tick(dtSeconds: number): boolean {
    if (!this.isActive) return false;
    this.aliveFor += dtSeconds;
    this.captureBones();
    this.applyTone(dtSeconds);
    this.tuneMotors();

    let moving = false;
    for (const bone of this.bones) {
      const v = bone.body.linvel();
      const w = bone.body.angvel();
      if (Math.hypot(v.x, v.y, v.z) > SETTLE_LINEAR || Math.hypot(w.x, w.y, w.z) > SETTLE_ANGULAR) {
        moving = true;
        break;
      }
    }

    this.stillFor = moving ? 0 : this.stillFor + dtSeconds;
    return this.stillFor >= SETTLE_HOLD || this.aliveFor >= SETTLE_TIMEOUT;
  }

  /** Tone strength now: full while the fall is on, easing off once the body is down. */
  private toneScale(): number {
    const relax = THREE.MathUtils.clamp((this.aliveFor - TONE_HOLD) / TONE_RELAX, 0, 1);
    return RAGDOLL_TONE.scale * (1 - relax * relax * (3 - 2 * relax));
  }

  /**
   * Every limb hinge resists folding: a spring toward its rest angle and a damper, easing with the
   * tone down to the joint's floor so it never goes fully limp. Without this a hinge is a free door
   * that swings to its stop on every jolt.
   */
  private tuneMotors(): void {
    const scale = this.toneScale();
    for (const { joint, rest, frequency, damping, floor } of this.motors) {
      const s = Math.max(scale, RAGDOLL_TONE.scale > 0 ? floor : 0);
      const w0 = frequency * Math.sqrt(s);
      joint.configureMotorPosition(rest, w0 * w0, 2 * damping * w0);
    }
  }

  private meanInertia(body: RAPIER.RigidBody): number {
    const i = body.principalInertia();
    return (i.x + i.y + i.z) / 3;
  }

  /**
   * Muscle tone: a spring-damper torque on each ball joint, equal and
   * opposite on the two bones, pulling the child back toward the straight
   * pose. The pull is a plain spring up to the joint's `limit` and several
   * times stiffer beyond it, which is what stops a fold going all the way
   * through. Applied as an impulse each step, so it needs no clearing.
   */
  private applyTone(dt: number): void {
    // The muscles hold the body's shape through the tumble and let go once
    // it is down, so it lies the way a body lies rather than staying braced —
    // and the settle test is not fighting a tone that never lets go.
    const scale = this.toneScale();
    if (scale <= 0.001) return;
    const byName = new Map(this.bones.map((b) => [b.spec.name, b]));
    for (const bone of this.bones) {
      const tone = bone.spec.tone;
      const parent = bone.spec.parent ? byName.get(bone.spec.parent) : undefined;
      // Limb joints are hinges with their own motors; this is for the spherical ones.
      if (!tone || !parent || bone.spec.limits) continue;

      const pr = parent.body.rotation();
      const cr = bone.body.rotation();
      this.tmpParent.set(pr.x, pr.y, pr.z, pr.w);
      this.tmpChild.set(cr.x, cr.y, cr.z, cr.w);
      // Child's rotation relative to the parent, as a rotation vector: the
      // spawn pose is the straight pose, so zero rotation is "straight".
      this.tmpRel.copy(this.tmpParent).invert().multiply(this.tmpChild);
      // sin(angle) times the axis, i.e. 2 w (x, y, z): the same as the angle
      // for small swings, but continuous across a half turn. The plain
      // rotation vector flips direction there, and a spring that flips at
      // 180 degrees pushes a spinning bone round for ever.
      const angle = 2 * Math.acos(Math.min(1, Math.abs(this.tmpRel.w)));
      const error = this.tmpErr.set(this.tmpRel.x, this.tmpRel.y, this.tmpRel.z).multiplyScalar(2 * this.tmpRel.w);
      const over = Math.max(0, angle - tone.limit);
      const w0 = tone.frequency * Math.sqrt(scale);
      const gain = w0 * w0 * (1 + 6 * (over / Math.max(tone.limit, 0.1)) + 0.5 * angle * angle);
      const damp = 2 * tone.damping * w0;

      const va = parent.body.angvel();
      const vb = bone.body.angvel();
      // Relative angular velocity, in the parent's frame.
      this.tmpRelVel.set(vb.x - va.x, vb.y - va.y, vb.z - va.z).applyQuaternion(this.tmpParent.clone().invert());

      // Acceleration the joint asks for, in the parent's frame.
      this.tmpTorque.copy(error).multiplyScalar(-gain).addScaledVector(this.tmpRelVel, -damp);
      // Turned into a torque axis by axis in the child's own frame, each with
      // that axis's inertia: a capsule spins about its length far more easily
      // than it tumbles end over end, and one inertia for all three made the
      // twist about the length ring forever.
      this.tmpTorque.applyQuaternion(this.tmpParent).applyQuaternion(this.tmpChild.clone().invert());
      const ic = bone.body.principalInertia();
      const ip = this.meanInertia(parent.body);
      this.tmpTorque.set(
        this.tmpTorque.x * ((ic.x * ip) / Math.max(ic.x + ip, 1e-6)),
        this.tmpTorque.y * ((ic.y * ip) / Math.max(ic.y + ip, 1e-6)),
        this.tmpTorque.z * ((ic.z * ip) / Math.max(ic.z + ip, 1e-6)),
      );
      this.tmpTorque.applyQuaternion(this.tmpChild);
      const t = this.tmpTorque.multiplyScalar(dt);
      bone.body.applyTorqueImpulse({ x: t.x, y: t.y, z: t.z }, true);
      parent.body.applyTorqueImpulse({ x: -t.x, y: -t.y, z: -t.z }, true);
    }
  }

  /**
   * Shifts each body's current transform into "previous" and reads the new
   * one. Called once per physics step, before it, so the bodies are as the
   * last step left them.
   */
  private captureBones(): void {
    for (const bone of this.bones) {
      bone.prevPos.copy(bone.currPos);
      bone.prevQuat.copy(bone.currQuat);
      const t = bone.body.translation();
      const r = bone.body.rotation();
      bone.currPos.set(t.x, t.y, t.z);
      bone.currQuat.set(r.x, r.y, r.z, r.w);
    }
  }

  /**
   * Draws the bodies between their last two physics states. Without this a
   * fast tumble is drawn straight off the 60 Hz physics, which judders on any
   * display that isn't locked to that rate.
   */
  syncRender(alpha: number): void {
    for (const bone of this.bones) {
      bone.mesh.position.lerpVectors(bone.prevPos, bone.currPos, alpha);
      bone.mesh.quaternion.slerpQuaternions(bone.prevQuat, bone.currQuat, alpha);
      let entry = this.renderedPose.get(bone.spec.name);
      if (!entry) this.renderedPose.set(bone.spec.name, (entry = { position: new THREE.Vector3(), quaternion: new THREE.Quaternion() }));
      entry.position.copy(bone.mesh.position);
      entry.quaternion.copy(bone.mesh.quaternion);
    }
  }

  /** Where a body is drawn this frame (after `syncRender`), for a skinned figure to follow. */
  bodyPose(name: string): { position: THREE.Vector3; quaternion: THREE.Quaternion } | undefined {
    return this.isActive ? this.renderedPose.get(name) : undefined;
  }

  despawn(): void {
    for (const joint of this.joints) this.physics.world.removeImpulseJoint(joint, true);
    this.joints = [];
    this.motors = [];
    for (const body of this.gimbalBodies) this.physics.world.removeRigidBody(body);
    this.gimbalBodies = [];
    for (const bone of this.bones) {
      // Removing the body removes its colliders with it.
      this.physics.world.removeRigidBody(bone.body);
      this.group.remove(bone.mesh);
      // Only the plain-capsule fallback owns its geometry and material; custom visuals share theirs.
      if (!this.visuals) {
        const mesh = bone.mesh as THREE.Mesh;
        mesh.geometry.dispose();
        (mesh.material as THREE.Material).dispose();
      }
    }
    this.bones = [];
  }

  /** Despawns and releases everything the controller owns. */
  dispose(): void {
    this.despawn();
    this.visuals?.dispose();
    this.scene.remove(this.group);
  }

  /** Fastest-moving body right now, for diagnosing why a ragdoll won't settle. */
  get peakSpeeds(): { linear: number; angular: number } {
    let linear = 0;
    let angular = 0;
    for (const bone of this.bones) {
      const v = bone.body.linvel();
      const w = bone.body.angvel();
      linear = Math.max(linear, Math.hypot(v.x, v.y, v.z));
      angular = Math.max(angular, Math.hypot(w.x, w.y, w.z));
    }
    return { linear, angular };
  }

  /** Elbow and knee angles right now (radians about the hinge axis), for checking the limits hold. */
  get hingeAngles(): Array<{ name: string; angle: number }> {
    const byName = new Map(this.bones.map((b) => [b.spec.name, b]));
    const out: Array<{ name: string; angle: number }> = [];
    for (const bone of this.bones) {
      if (!bone.spec.hinge || !bone.spec.parent) continue;
      const parent = byName.get(bone.spec.parent);
      if (!parent) continue;
      const pr = parent.body.rotation();
      const cr = bone.body.rotation();
      const relative = new THREE.Quaternion(pr.x, pr.y, pr.z, pr.w).invert().multiply(new THREE.Quaternion(cr.x, cr.y, cr.z, cr.w));
      // A hinge about X leaves only the x and w components.
      out.push({ name: bone.spec.name, angle: 2 * Math.atan2(relative.x, relative.w) });
    }
    return out;
  }

  /** Number of live bodies — asserted to return to zero after teardown. */
  get bodyCount(): number {
    return this.bones.length;
  }
}
