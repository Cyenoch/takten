import type * as Raw from "@dimforge/rapier3d-deterministic/rapier_wasm3d";
import type { EntityId, World } from "@takten/ecs";
import type { Pose3D, Vec3 } from "@takten/math";

export type Bindings = typeof Raw;
export const zero = { x: 0, y: 0, z: 0 };
const noHook = () => undefined;

// wasm-bindgen keeps one exports table for all Worlds in this module generation.
let trap: Error | undefined;
const worlds = new Set<World>();

export function attachWorld(world: World) {
  assertBinding();
  worlds.add(world);
  return () => worlds.delete(world);
}

export function assertBinding() {
  if (trap) throw new Error("[physics3d] Rapier trapped. Reload the game module", { cause: trap });
}

export function recordTrap(error: unknown) {
  if (
    typeof WebAssembly !== "undefined" &&
    typeof WebAssembly.RuntimeError === "function" &&
    error instanceof WebAssembly.RuntimeError
  ) {
    trap ??= error;
    for (const world of worlds) world.faultStep();
  }
}

export function withBinding<T>(read: () => T): T {
  assertBinding();
  try {
    return read();
  } catch (error) {
    recordTrap(error);
    throw error;
  }
}

/** One owner per World, including while a checkpoint is being prepared. */
export class Native {
  /** Persistent Rapier allocations across live Worlds and prepared checkpoints. */
  static liveResources = 0;
  readonly bodyHandles = new Map<EntityId, number>();
  readonly bodyIds = new Map<number, EntityId>();
  readonly colliderHandles = new Map<EntityId, number>();
  readonly colliderIds = new Map<number, EntityId>();
  readonly owners = new Map<EntityId, EntityId>();
  readonly jointHandles = new Map<EntityId, number>();
  readonly gravity;
  readonly parameters;
  readonly islands;
  readonly broadPhase;
  readonly narrowPhase;
  readonly bodies;
  readonly colliders;
  readonly softBodies;
  readonly joints;
  readonly articulations;
  readonly ccd;
  readonly events;
  readonly pipeline;
  readonly serializer;
  readonly vecScratch;
  readonly characterController;
  readonly characterCollision;
  readonly scratch = new Float32Array(4);
  private readonly owned: { free(): void }[] = [];
  private readonly disposers: (() => void)[] = [];

  constructor(
    readonly raw: Bindings,
    bytes?: Uint8Array,
  ) {
    assertBinding();
    let saved: Raw.RawDeserializedWorld | undefined;
    try {
      this.serializer = this.own(new raw.RawSerializationPipeline());
      if (bytes) {
        saved = this.serializer.deserializeAll(bytes);
        if (!saved) throw new Error("[physics3d] Rapier rejected the solver image");
      }
      this.gravity = this.own(saved ? saved.takeGravity() : new raw.RawVector(0, 0, 0));
      this.parameters = this.own(
        saved ? saved.takeIntegrationParameters() : new raw.RawIntegrationParameters(),
      );
      this.islands = this.own(saved ? saved.takeIslandManager() : new raw.RawIslandManager());
      this.broadPhase = this.own(saved ? saved.takeBroadPhase() : new raw.RawBroadPhase());
      this.narrowPhase = this.own(saved ? saved.takeNarrowPhase() : new raw.RawNarrowPhase());
      this.bodies = this.own(saved ? saved.takeBodies() : new raw.RawRigidBodySet());
      this.colliders = this.own(saved ? saved.takeColliders() : new raw.RawColliderSet());
      this.softBodies = this.own(saved ? saved.takeSoftBodies() : new raw.RawSoftBodySet());
      this.joints = this.own(saved ? saved.takeImpulseJoints() : new raw.RawImpulseJointSet());
      this.articulations = this.own(
        saved ? saved.takeMultibodyJoints() : new raw.RawMultibodyJointSet(),
      );
      this.ccd = this.own(new raw.RawCCDSolver());
      this.events = this.own(new raw.RawEventQueue(true));
      this.pipeline = this.own(new raw.RawPhysicsPipeline());
      this.vecScratch = this.own(new raw.RawVector(0, 0, 0));
      this.characterController = this.own(new raw.RawKinematicCharacterController(0));
      this.characterCollision = this.own(new raw.RawCharacterCollision());
    } catch (error) {
      recordTrap(error);
      this.free();
      throw error;
    } finally {
      if (!trap) saved?.free();
    }
  }
  own<T extends { free(): void }>(item: T | undefined): T {
    if (!item) throw new Error("[physics3d] incomplete Rapier image");
    this.owned.push(item);
    Native.liveResources++;
    return item;
  }
  onFree(fn: () => void) {
    this.disposers.push(fn);
  }
  releaseResource(resource: { free(): void }) {
    Native.liveResources--;
    if (!trap) resource.free();
  }
  free() {
    while (this.disposers.length) {
      this.disposers.pop()!();
    }
    while (this.owned.length) {
      const resource = this.owned.pop()!;
      Native.liveResources--;
      if (!trap) resource.free();
    }
  }
  vector(v: Vec3) {
    return new this.raw.RawVector(v.x, v.y, v.z);
  }
  pose(handle: number, v: Float32Array = this.scratch): Pose3D {
    this.bodies.rbTranslation(handle, v);
    const x = v[0]!,
      y = v[1]!,
      z = v[2]!;
    this.bodies.rbRotation(handle, v);
    return { x, y, z, qx: v[0]!, qy: v[1]!, qz: v[2]!, qw: v[3]!, scaleX: 1, scaleY: 1, scaleZ: 1 };
  }
  /** Step isolated query data without delivering contacts to the App. */
  indexFixed(broadPhase = this.broadPhase, narrowPhase = this.narrowPhase) {
    this.pipeline.step(
      this.gravity,
      this.parameters,
      this.islands,
      broadPhase,
      narrowPhase,
      this.bodies,
      this.colliders,
      this.softBodies,
      this.joints,
      this.articulations,
      this.ccd,
    );
  }
  solve() {
    this.pipeline.stepWithEvents(
      this.gravity,
      this.parameters,
      this.islands,
      this.broadPhase,
      this.narrowPhase,
      this.bodies,
      this.colliders,
      this.softBodies,
      this.joints,
      this.articulations,
      this.ccd,
      this.events,
      {},
      noHook,
      noHook,
    );
  }
  serialize() {
    const bytes = this.serializer.serializeAll(
      this.gravity,
      this.parameters,
      this.islands,
      this.broadPhase,
      this.narrowPhase,
      this.bodies,
      this.colliders,
      this.softBodies,
      this.joints,
      this.articulations,
    );
    if (!bytes) throw new Error("[physics3d] solver serialization failed");
    return bytes;
  }
}
