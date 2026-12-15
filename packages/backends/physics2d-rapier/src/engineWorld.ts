import type { Rapier, Raw } from "./rapier";

/**
 * Decide about the pairs of which one collider asks for it, by the handles of the colliders. They run in the middle of a
 * step: nothing of Rapier can be used in them.
 */
export interface PairFilters {
  /** `SOLID`, or null: they pass through each other. */
  contacts(a: number, b: number): number | null;
  sensors(a: number, b: number): boolean;
}

export const SOLID = 1;
/** `this` in the filters, which need none. */
const FILTER_OWNER = {};

/** The sets and pipelines of one simulated world. */
export class EngineWorld {
  readonly parameters;
  readonly islands;
  readonly broadPhase;
  readonly narrowPhase;
  readonly bodies;
  readonly colliders;
  readonly softBodies;
  readonly joints;
  readonly multibodies;
  // Caches only. They are never taken over to a restored world, because they know the handles of the old one.
  readonly ccd;
  readonly pipeline;

  private constructor(
    private readonly rapier: Rapier,
    from?: Raw<"RawDeserializedWorld">,
  ) {
    const { raw } = rapier;
    this.parameters = from?.takeIntegrationParameters() ?? new raw.RawIntegrationParameters();
    this.islands = from?.takeIslandManager() ?? new raw.RawIslandManager();
    this.broadPhase = from?.takeBroadPhase() ?? new raw.RawBroadPhase();
    this.narrowPhase = from?.takeNarrowPhase() ?? new raw.RawNarrowPhase();
    this.bodies = from?.takeBodies() ?? new raw.RawRigidBodySet();
    this.colliders = from?.takeColliders() ?? new raw.RawColliderSet();
    this.softBodies = from?.takeSoftBodies() ?? new raw.RawSoftBodySet();
    this.joints = from?.takeImpulseJoints() ?? new raw.RawImpulseJointSet();
    this.multibodies = from?.takeMultibodyJoints() ?? new raw.RawMultibodyJointSet();
    this.ccd = new raw.RawCCDSolver();
    this.pipeline = new raw.RawPhysicsPipeline();
  }

  static empty(rapier: Rapier): EngineWorld {
    return new EngineWorld(rapier);
  }

  static restore(rapier: Rapier, bytes: Uint8Array): EngineWorld {
    const serializer = new rapier.raw.RawSerializationPipeline();
    const from = serializer.deserializeAll(bytes);
    serializer.free();
    if (!from)
      throw new Error(
        "[physics2d-rapier] the state of physics comes from another version of Rapier",
      );
    from.takeGravity()?.free();
    const world = new EngineWorld(rapier, from);
    // Rapier's own `World` forgets this, which leaks 1.7 KB per restore (dimforge/rapier#990).
    from.free();
    return world;
  }

  free(): void {
    this.parameters.free();
    this.islands.free();
    this.broadPhase.free();
    this.narrowPhase.free();
    this.bodies.free();
    this.colliders.free();
    this.softBodies.free();
    this.joints.free();
    this.multibodies.free();
    this.ccd.free();
    this.pipeline.free();
  }

  /** Whether a step ended with an error. Rapier then keeps hold of what it was given, and none of it can be used or freed. */
  isStuck = false;

  step(
    gravityX: number,
    gravityY: number,
    events: Raw<"RawEventQueue">,
    { contacts, sensors }: PairFilters,
  ): void {
    const gravity = new this.rapier.raw.RawVector(gravityX, gravityY);
    this.isStuck = true;
    this.pipeline.stepWithEvents(
      gravity,
      this.parameters,
      this.islands,
      this.broadPhase,
      this.narrowPhase,
      this.bodies,
      this.colliders,
      this.softBodies,
      this.joints,
      this.multibodies,
      this.ccd,
      events,
      FILTER_OWNER,
      contacts,
      sensors,
    );
    this.isStuck = false;
    gravity.free();
  }

  /** The bytes are only there during the call of `take`. */
  save(take: (bytes: Uint8Array) => void): void {
    this.serialize(this, take);
  }

  /** Only the joints, in a world without anything else. */
  saveJoints(take: (bytes: Uint8Array) => void): void {
    const empty = EngineWorld.empty(this.rapier);
    try {
      this.serialize(empty, take);
    } finally {
      empty.free();
    }
  }

  private serialize(world: EngineWorld, take: (bytes: Uint8Array) => void): void {
    const { raw } = this.rapier;
    const serializer = new raw.RawSerializationPipeline();
    const gravity = raw.RawVector.zero();
    try {
      this.rapier.receive(
        () =>
          void serializer.serializeAll(
            gravity,
            world.parameters,
            world.islands,
            world.broadPhase,
            world.narrowPhase,
            world.bodies,
            world.colliders,
            world.softBodies,
            this.joints,
            world.multibodies,
          ),
        take,
      );
    } finally {
      gravity.free();
      serializer.free();
    }
  }
}
