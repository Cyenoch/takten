import type { App } from "@takten/core";
import { NULL_ENTITY, type EntityId, type ResizableRawResourceDef } from "@takten/ecs";
import { affine3D, type Vec3 } from "@takten/math";
import {
  CharacterMotor3D,
  CharacterController3D,
  Physics3DValidationError,
  staticMotorDependency3D,
  Collider3D,
  Physics3DChanges,
  Physics3DSettings,
  RigidBody3D,
  Velocity3D,
  validateCollider3D,
  validatePhysics3DSettings,
  type Physics3DDevice,
  type PhysicsQueries3D,
  type PhysicsDebug3D,
  type PhysicsWork3D,
  type CharacterMotion3D,
  type CharacterMotors3D,
  type MotorIntent3D,
  type MotorState3D,
  type StaticMotor3D,
  type GeometryCatalog3D,
  type HitBuffer3D,
  type OverlapBuffer3D,
  type QueryFilter3D,
  type QueryPose3D,
  type QueryShape3D,
} from "@takten/physics3d";
import { Assembly, colliderOwner } from "./assembly";
import { createCollider } from "./create";
import { colliderFrame, Definitions } from "./definitions";
import { finishCharacter } from "./character";
import { Contacts } from "./contacts";
import { capture, prepare, type CommittedProfile } from "./image";
import {
  Native,
  type Bindings,
  zero,
  assertBinding,
  attachWorld,
  recordTrap,
  withBinding,
} from "./native";
import {
  Queries,
  matrix,
  createQueryWorkCounters,
  DEFAULT_QUERY_SCRATCH_CAPACITY,
  MAX_QUERY_SCRATCH_CAPACITY,
} from "./queries";
import {
  requests,
  inputs,
  hasDisplacement,
  submit,
  Action,
  validateDirectMove,
  validateRequests,
} from "./requests";
import { applyInputs, targets, clearLoads, stage, publish, motion, solveSubdivision } from "./step";
import { capsuleFor, checkpoint, StaticScene } from "./staticMotor";

export class Device implements Physics3DDevice {
  private native: Native;
  private queries: Queries;
  private readonly assembly: Assembly;
  private readonly contacts = new Contacts();
  private characters = new Map<EntityId, CharacterMotion3D>();
  private profiles = new Map<EntityId, CommittedProfile>();
  private readonly predictions = new Map<EntityId, { api: StaticMotor3D; scene: StaticScene }>();
  private boundary: number | undefined;
  private readonly detach;
  private status: "ready" | "stepping" | "faulted" | "disposed" = "ready";
  private readonly app: App;
  private readonly world;
  private readonly motorsEnabled;
  private readonly queryWork = createQueryWorkCounters();
  private readonly scratchCapacity: number;
  private syncMs = 0;
  private motorMs = 0;
  private solveMs = 0;
  private captureMs = 0;
  readonly preview: PhysicsQueries3D | undefined;
  private previewScene?: { native: Native; queries: Queries };

  constructor(
    app: App,
    raw: Bindings,
    private readonly memory: WebAssembly.Memory,
    private readonly catalog: GeometryCatalog3D,
    private readonly image: ResizableRawResourceDef,
    scratchCapacity = DEFAULT_QUERY_SCRATCH_CAPACITY,
  ) {
    if (
      !Number.isSafeInteger(scratchCapacity) ||
      scratchCapacity < 1 ||
      scratchCapacity > MAX_QUERY_SCRATCH_CAPACITY
    ) {
      throw new Error(
        `[physics3d] queryScratchCapacity must be an integer from 1 to ${MAX_QUERY_SCRATCH_CAPACITY}`,
      );
    }
    this.app = app;
    const world = (this.world = app.world);
    const max = world.maxEntities;
    this.scratchCapacity = Math.min(scratchCapacity, Math.max(max, 1));
    this.motorsEnabled = app.components.has(CharacterMotor3D.name);
    this.assembly = new Assembly(world, catalog, this.scratchCapacity, this.predictions);
    const tables = this.assembly.tables;
    assertBinding();
    const detachRequests = world.prepareRawRestore(requests, (bytes) =>
      validateRequests(bytes, max),
    );
    let detachImage: (() => void) | undefined;
    const detachWorld = attachWorld(world);
    this.detach = () => {
      detachWorld();
      detachImage?.();
      detachRequests();
    };
    let native: Native | undefined;
    try {
      detachImage = world.prepareRawRestore(image, (bytes, tick) => {
        const saved = withBinding(() => prepare(raw, tables, bytes, tick, max));
        let queries: Queries;
        try {
          queries = new Queries(
            saved.native,
            tables.colliders,
            catalog,
            tables.heightfields,
            "committed",
            this.queryWork,
            this.scratchCapacity,
          );
        } catch (error) {
          saved.native.free();
          throw error;
        }
        return {
          discard: () => saved.native.free(),
          publish: () => {
            const old = this.native;
            this.native = saved.native;
            this.queries = queries;
            tables.bodies.rows = saved.bodies;
            tables.colliders.rows = saved.colliders;
            tables.joints.rows = saved.joints;
            this.characters = saved.characters;
            this.profiles = saved.profiles;
            this.clearPredictions();
            this.contacts.active = saved.pairs;
            this.contacts.transitions.length = 0;
            this.boundary = saved.step;
            this.status = "ready";
            old.free();
          },
        };
      });
      if (app.isEditorPreview) {
        const colliders = new Definitions(world, Collider3D);
        this.preview = {
          ray: (origin, direction, distance, filter) => {
            try {
              return this.authoredQueries(colliders).ray(origin, direction, distance, filter);
            } catch (error) {
              recordTrap(error);
              throw error;
            }
          },
          sweep: (shape, pose, direction, distance, filter) => {
            try {
              return this.authoredQueries(colliders).sweep(
                shape,
                pose,
                direction,
                distance,
                filter,
              );
            } catch (error) {
              recordTrap(error);
              throw error;
            }
          },
          overlap: (shape, pose, filter) => {
            try {
              return this.authoredQueries(colliders).overlap(shape, pose, filter);
            } catch (error) {
              recordTrap(error);
              throw error;
            }
          },
          rayFirst: (origin, direction, distance, out, filter) => {
            try {
              return this.authoredQueries(colliders).rayFirst(
                origin,
                direction,
                distance,
                out,
                filter,
              );
            } catch (error) {
              recordTrap(error);
              throw error;
            }
          },
          sweepFirst: (shape, pose, direction, distance, out, filter) => {
            try {
              return this.authoredQueries(colliders).sweepFirst(
                shape,
                pose,
                direction,
                distance,
                out,
                filter,
              );
            } catch (error) {
              recordTrap(error);
              throw error;
            }
          },
          occluded: (origin, direction, distance, filter) => {
            try {
              return this.authoredQueries(colliders).occluded(origin, direction, distance, filter);
            } catch (error) {
              recordTrap(error);
              throw error;
            }
          },
          overlapInto: (shape, pose, out, filter) => {
            try {
              return this.authoredQueries(colliders).overlapInto(shape, pose, out, filter);
            } catch (error) {
              recordTrap(error);
              throw error;
            }
          },
        };
      }
      native = new Native(raw);
      this.queries = new Queries(
        native,
        tables.colliders,
        catalog,
        tables.heightfields,
        "committed",
        this.queryWork,
        this.scratchCapacity,
      );
      this.native = native;
    } catch (error) {
      native?.free();
      this.detach();
      throw error;
    }
  }
  dispose() {
    this.status = "disposed";
    this.detach();
    this.previewScene?.native.free();
    this.assembly.tables.heightfields.clear();
    this.clearPredictions();
    this.native.free();
  }
  private clearPredictions() {
    this.assembly.staticControllers.clear();
    for (const { scene } of this.predictions.values()) scene.dispose();
    this.predictions.clear();
  }
  private invalidate(id: EntityId) {
    this.predictions.get(id)?.scene.dispose();
    this.predictions.delete(id);
  }
  private authoredQueries(colliders: Definitions<typeof Collider3D.schema>) {
    this.ready();
    const { world, catalog } = this;
    for (const id of colliders.collect()) {
      const body = colliderOwner(world, id);
      const pose = colliderFrame(world, id, NULL_ENTITY, world.get(id, Collider3D));
      const row = colliders.resolve(id, body, NULL_ENTITY, pose);
      validateCollider3D(row.data, world.getField(body, RigidBody3D, "type"), catalog, id);
    }
    const rows = colliders.next();
    if (this.previewScene && rows === colliders.rows) return this.previewScene.queries;
    const native = new Native(this.native.raw);
    let queries: Queries;
    try {
      withBinding(() => {
        for (const row of rows.values()) createCollider(native, row, catalog, "world");
      });
      queries = new Queries(
        native,
        colliders,
        catalog,
        this.assembly.tables.heightfields,
        "preview",
        this.queryWork,
        this.scratchCapacity,
      );
    } catch (error) {
      native.free();
      throw error;
    }
    this.previewScene?.native.free();
    colliders.rows = rows;
    this.previewScene = { native, queries };
    return queries;
  }
  private ready() {
    assertBinding();
    const status = this.world.restoreStatus;
    if (this.status !== "ready" || status === "faulted" || status === "terminated")
      throw new Error(`[physics3d] session ${this.status === "ready" ? status : this.status}`);
  }
  private committed() {
    this.ready();
    if (this.boundary === undefined)
      throw new Error("[physics3d] uninitialized before first commit");
    return this.queries;
  }
  get stepIndex() {
    this.ready();
    return this.boundary;
  }
  force(id: EntityId, value: Vec3) {
    this.ready();
    submit(this.world, id, Action.Force, value);
  }
  torque(id: EntityId, value: Vec3) {
    this.ready();
    submit(this.world, id, Action.Torque, value);
  }
  wake(id: EntityId) {
    this.ready();
    submit(this.world, id, Action.Wake);
  }
  impulse(id: EntityId, value: Vec3, point?: Vec3) {
    this.ready();
    submit(this.world, id, point ? Action.PointImpulse : Action.Impulse, value, point);
  }
  teleport(id: EntityId, pose: QueryPose3D, velocity: "keep" | "clear") {
    this.ready();
    submit(this.world, id, velocity === "keep" ? Action.Keep : Action.Clear, pose);
    this.invalidate(id);
    if (this.motorsEnabled && this.world.has(id, CharacterMotor3D)) {
      this.world.set(id, CharacterMotor3D, {
        teleport: velocity,
        jumpHeld: false,
        source: "motor",
        grace: 0,
        buffered: 0,
        cut: false,
        intentStep: 0,
        rootStep: 0,
        ...(velocity === "clear" ? { vx: 0, vy: 0, vz: 0 } : {}),
      });
    }
  }
  target(id: EntityId, pose: QueryPose3D) {
    this.ready();
    submit(this.world, id, Action.Target, pose);
  }
  move(id: EntityId, value: Vec3, jump = false) {
    this.ready();
    if (this.motorsEnabled) validateDirectMove(this.world, id);
    submit(this.world, id, jump ? Action.Jump : Action.Move, value);
  }
  displace(id: EntityId, value: Vec3) {
    this.ready();
    submit(this.world, id, Action.Displace, value);
    this.invalidate(id);
  }
  character(id: EntityId) {
    this.ready();
    return this.characters.get(id);
  }
  staticMotor(id: EntityId): StaticMotor3D {
    this.ready();
    const { world, boundary } = this;
    const profile = this.profiles.get(id);
    if (
      boundary === undefined ||
      !this.motorsEnabled ||
      !world.has(id, CharacterMotor3D) ||
      !world.has(id, CharacterController3D) ||
      !world.has(id, RigidBody3D) ||
      world.getField(id, CharacterMotor3D, "step") !== boundary
    )
      throw new Physics3DValidationError(
        "CharacterMotor3D",
        "step",
        "requires motors and first commit of placement",
        id,
      );
    const m = world.get(id, CharacterMotor3D);
    const dependency = staticMotorDependency3D(m, boundary);
    if (dependency)
      throw new Physics3DValidationError(
        "CharacterMotor3D",
        dependency,
        "unsupported static motion dependency",
        id,
      );
    if (!profile || m.teleport !== "none" || m.generation !== profile.generation)
      throw new Physics3DValidationError(
        "CharacterMotor3D",
        "generation",
        "awaiting a new commit",
        id,
      );
    const pending = this.characters.get(id)!.pending;
    if (pending.x || pending.y || pending.z || hasDisplacement(world, id))
      throw new Physics3DValidationError(
        "CharacterMotor3D",
        "displacement",
        "pending displacement",
        id,
      );
    const prior = this.predictions.get(id);
    const capsule = prior?.scene.capsule ?? capsuleFor(this.assembly.tables, id);
    if (!world.has(capsule.id, Collider3D))
      throw new Physics3DValidationError(
        "Collider3D",
        "shape",
        "stale capsule placement",
        capsule.id,
      );
    if (prior) return prior.api;
    const scene = withBinding(
      () =>
        new StaticScene(
          this.native,
          this.assembly.tables,
          this.catalog,
          capsule,
          profile,
          this.scratchCapacity,
          this.predictions.values(),
        ),
    );
    const current = () => {
      this.ready();
      const binding = this.predictions.get(id);
      if (
        !binding ||
        binding.api !== api ||
        !world.has(id, CharacterMotor3D) ||
        !world.has(id, CharacterController3D) ||
        !world.has(id, RigidBody3D) ||
        !world.has(binding.scene.capsule.id, Collider3D) ||
        world.getField(id, CharacterMotor3D, "generation") !== profile.generation
      )
        throw new Physics3DValidationError("StaticMotor3D", "binding", "stale prediction", id);
      return binding.scene;
    };
    const api: StaticMotor3D = Object.freeze<StaticMotor3D>({
      geometryRevision: scene.geometryRevision,
      acceleration: profile.acceleration,
      checkpoint: () => {
        try {
          const live = current();
          const motor = world.get(id, CharacterMotor3D);
          this.native.bodies.rbTranslation(this.native.bodyHandles.get(id)!, live.native.scratch);
          return checkpoint(
            live.geometryRevision,
            live.native.scratch,
            motor,
            this.characters.get(id)!,
            this.profiles.get(id)!,
            profile.dt,
          );
        } catch (error) {
          recordTrap(error);
          throw error;
        }
      },
      advance: (
        state: MotorState3D,
        x: number | MotorIntent3D,
        z: number,
        acceleration?: number,
        dt?: number,
      ) => {
        try {
          return current().advance(state, x, z, acceleration, dt);
        } catch (error) {
          recordTrap(error);
          throw error;
        }
      },
    });
    this.predictions.set(id, { scene, api });
    return api;
  }
  ray(origin: Vec3, direction: Vec3, distance: number, filter?: QueryFilter3D) {
    try {
      return this.committed().ray(origin, direction, distance, filter);
    } catch (error) {
      recordTrap(error);
      throw error;
    }
  }
  sweep(
    shape: QueryShape3D,
    pose: QueryPose3D,
    direction: Vec3,
    distance: number,
    filter?: QueryFilter3D,
    skin?: number,
  ) {
    try {
      return this.committed().sweep(shape, pose, direction, distance, filter, skin);
    } catch (error) {
      recordTrap(error);
      throw error;
    }
  }
  overlap(shape: QueryShape3D, pose: QueryPose3D, filter?: QueryFilter3D) {
    try {
      return this.committed().overlap(shape, pose, filter);
    } catch (error) {
      recordTrap(error);
      throw error;
    }
  }
  rayFirst(
    origin: Vec3,
    direction: Vec3,
    distance: number,
    out: HitBuffer3D,
    filter?: QueryFilter3D,
  ) {
    try {
      return this.committed().rayFirst(origin, direction, distance, out, filter);
    } catch (error) {
      recordTrap(error);
      throw error;
    }
  }
  sweepFirst(
    shape: QueryShape3D,
    pose: QueryPose3D,
    direction: Vec3,
    distance: number,
    out: HitBuffer3D,
    filter?: QueryFilter3D,
  ) {
    try {
      return this.committed().sweepFirst(shape, pose, direction, distance, out, filter);
    } catch (error) {
      recordTrap(error);
      throw error;
    }
  }
  occluded(origin: Vec3, direction: Vec3, distance: number, filter?: QueryFilter3D) {
    try {
      return this.committed().occluded(origin, direction, distance, filter);
    } catch (error) {
      recordTrap(error);
      throw error;
    }
  }
  overlapInto(
    shape: QueryShape3D,
    pose: QueryPose3D,
    out: OverlapBuffer3D,
    filter?: QueryFilter3D,
  ) {
    try {
      return this.committed().overlapInto(shape, pose, out, filter);
    } catch (error) {
      recordTrap(error);
      throw error;
    }
  }
  pairs() {
    this.committed();
    return this.contacts.active.slice();
  }
  queryStats(): Readonly<PhysicsWork3D> {
    this.ready();
    return {
      candidates: this.queryWork.candidates,
      narrowTests: this.queryWork.narrowTests,
      earlyExits: this.queryWork.earlyExits,
      resultWrappers: this.queryWork.resultWrappers,
      jsAllocs: this.queryWork.jsAllocs,
      wasmAllocs: this.queryWork.wasmAllocs,
      wasmBytes: this.memory.buffer.byteLength,
      imageBytes: this.world.readRawResource(this.image).length,
      syncMs: this.syncMs,
      motorMs: this.motorMs,
      solveMs: this.solveMs,
      captureMs: this.captureMs,
    };
  }
  /** Internal diagnostic accessor for candidate-scratch fallback verification. */
  get scratchFallbacks() {
    return this.queryWork.scratchFallbacks;
  }
  stats() {
    this.ready();
    return withBinding(() => {
      const n = this.native;
      let awake = 0;
      for (const handle of n.bodyHandles.values())
        if (n.bodies.rbIsDynamic(handle) && !n.bodies.rbIsSleeping(handle)) awake++;
      return {
        stepIndex: this.boundary,
        bodies: n.bodyHandles.size,
        colliders: n.colliderHandles.size,
        joints: n.jointHandles.size,
        awake,
        imageBytes: this.world.readRawResource(this.image).length,
        capacity: this.image.maxByteLength,
        wasmBytes: this.memory.buffer.byteLength,
      };
    });
  }
  debug(): PhysicsDebug3D {
    const queries = this.committed();
    return withBinding(() => {
      const {
        native: n,
        assembly: { tables },
      } = this;
      const anchor = (id: EntityId, p: Vec3) =>
        affine3D.transformPoint({ ...zero }, matrix(n.pose(n.bodyHandles.get(id)!)), p);
      return {
        stepIndex: this.boundary!,
        colliders: Array.from(tables.colliders.rows.values(), ({ id, a, data }) => {
          const pose = queries.colliderPose(n.colliderHandles.get(id)!);
          const geometry = this.catalog.shapes[data.geometry];
          return {
            entity: id,
            body: a,
            pose: { ...pose, scaleX: 1, scaleY: 1, scaleZ: 1 },
            sleeping: n.bodies.rbIsSleeping(n.bodyHandles.get(a)!),
            collider:
              data.shape === "capsule"
                ? { ...data, halfHeight: n.colliders.coHalfHeight(n.colliderHandles.get(id)!)! }
                : { ...data },
            ...(geometry ? { geometry } : {}),
          };
        }),
        joints: Array.from(tables.joints.rows.values(), ({ id, a, b, data: j }) => ({
          entity: id,
          bodyA: a,
          bodyB: b,
          joint: { ...j },
          anchorA: anchor(a, { x: j.ax, y: j.ay, z: j.az }),
          anchorB: anchor(b, { x: j.bx, y: j.by, z: j.bz }),
        })),
        pairs: this.pairs(),
      };
    });
  }

  step(dt: number, motors?: CharacterMotors3D) {
    this.ready();
    const clock = this.app.profilerClock;
    if (motors?.prepare) {
      const tMotor = clock?.();
      motors.prepare(dt);
      if (tMotor !== undefined) this.motorMs += clock!() - tMotor;
    }
    this.status = "stepping";
    const { world, native: n, contacts } = this;
    const step = world.tick + 1;
    try {
      const { staged, commit, characters, profiles } = withBinding(() =>
        this.solve(dt, step, motors, clock),
      );
      const tPub = clock?.();
      // Run structural observers before exposing solver output.
      for (const { id } of staged.results)
        if (!world.has(id, Velocity3D)) world.add(id, Velocity3D);
      const tCommit = clock?.();
      if (tPub !== undefined && tCommit !== undefined) this.syncMs += tCommit - tPub;
      commit();
      const tAfterCommit = clock?.();
      if (tCommit !== undefined && tAfterCommit !== undefined)
        this.captureMs += tAfterCommit - tCommit;
      publish(world, staged);
      for (const [entity, { groundSurface }] of characters)
        world.setField(entity, CharacterController3D, "groundSurface", groundSurface);
      const changes = world.resource(Physics3DChanges).lastUnstable;
      for (let bit = 0; bit < 16; bit++) {
        if (this.assembly.unstableLayers & (1 << bit)) changes.set(bit, step);
      }
      world.resizeRawResource(requests, 0);
      this.characters = characters;
      this.profiles = profiles;
      this.boundary = step;
      const tAfterPublish = clock?.();
      if (tAfterCommit !== undefined && tAfterPublish !== undefined)
        this.syncMs += tAfterPublish - tAfterCommit;
      if (motors) {
        const tMotorCommit = clock?.();
        for (const { input, plan } of this.assembly.controllers)
          motors.commit(input.entity, characters.get(input.entity)!, plan.target === undefined, dt);
        if (tMotorCommit !== undefined) this.motorMs += clock!() - tMotorCommit;
      }
      const tEmit = clock?.();
      contacts.emit(world);
      for (const [id, { scene }] of this.predictions) {
        if (!scene.matches(n, this.assembly, profiles.get(id))) this.invalidate(id);
      }
      if (tEmit !== undefined) this.syncMs += clock!() - tEmit;
      this.status = "ready";
    } catch (error) {
      this.status = "faulted";
      world.faultStep();
      this.clearPredictions();
      n.free();
      throw error;
    }
  }

  private solve(dt: number, step: number, motors?: CharacterMotors3D, clock?: () => number) {
    const { world, native: n, assembly, contacts } = this;
    const tSyncStart = clock?.();
    const settings = world.resource(Physics3DSettings);
    validatePhysics3DSettings(settings);
    const commands = inputs(world, this.motorsEnabled);
    let resolveMs = 0;
    const activeMotors: CharacterMotors3D | undefined =
      motors && clock
        ? {
            resolve(entity, supported, stepDt) {
              const t = clock();
              const result = motors.resolve(entity, supported, stepDt);
              resolveMs += clock() - t;
              return result;
            },
            commit: motors.commit,
          }
        : motors;
    assembly.reconcile(n, this.queries, commands, this.characters, dt, activeMotors);
    applyInputs(n, assembly, commands);
    const tAfterSync = clock?.();
    if (tSyncStart !== undefined && tAfterSync !== undefined) {
      this.motorMs += resolveMs;
      this.syncMs += Math.max(0, tAfterSync - tSyncStart - resolveMs);
    }

    const { gravityX, gravityY, gravityZ } = settings;
    if (n.gravity.x !== gravityX || n.gravity.y !== gravityY || n.gravity.z !== gravityZ) {
      n.gravity.x = gravityX;
      n.gravity.y = gravityY;
      n.gravity.z = gravityZ;
      for (const { id, data } of assembly.tables.bodies.rows.values()) {
        if (data.type === "dynamic" && data.gravityScale !== 0)
          n.bodies.rbWakeUp(n.bodyHandles.get(id)!);
      }
    }
    n.parameters.dt = dt / settings.substeps;
    for (let i = 0; i < settings.substeps; i++) {
      targets(n, assembly, (i + 1) / settings.substeps);
      solveSubdivision(n, assembly.rotationLocks);
      contacts.drain(n, i, assembly.retired);
    }
    clearLoads(n, commands);
    contacts.measure(n);
    const characters = new Map<EntityId, CharacterMotion3D>();
    const profiles = new Map<EntityId, CommittedProfile>();
    for (const { input, plan } of assembly.controllers) {
      characters.set(input.entity, motion(finishCharacter(n, this.queries, input, plan)));
      if (motors && world.has(input.entity, CharacterMotor3D)) {
        const m = world.get(input.entity, CharacterMotor3D);
        if (staticMotorDependency3D(m, step)) continue;
        profiles.set(input.entity, {
          settings: input.settings,
          dt,
          acceleration: m.acceleration,
          braking: m.braking,
          gravity: gravityY * m.gravityScale,
          generation: m.generation,
          jumpSpeed: m.jumpSpeed,
          releaseSpeed: m.releaseSpeed,
          bufferSteps: m.bufferSteps,
          graceSteps: m.graceSteps,
          verticalLaunch: m.verticalLaunch,
          jumpHeld: m.jumpHeld,
          buffered: m.buffered,
          cut: m.cut,
        });
      }
    }
    const tAfterSolve = clock?.();
    if (tAfterSync !== undefined && tAfterSolve !== undefined) {
      this.solveMs += tAfterSolve - tAfterSync;
    }

    const staged = stage(world, n, assembly, commands);
    const tAfterStage = clock?.();
    if (tAfterSolve !== undefined && tAfterStage !== undefined) {
      this.syncMs += tAfterStage - tAfterSolve;
    }

    const commit = capture(
      world,
      this.image,
      step,
      n,
      assembly.tables,
      contacts.active,
      characters,
      profiles,
    );
    if (tAfterStage !== undefined) {
      this.captureMs += clock!() - tAfterStage;
    }
    return { staged, commit, characters, profiles };
  }
}
