import type { App } from "@takten/core";
import type { EntityId, ResizableRawResourceDef } from "@takten/ecs";
import { affine3D, type Vec3 } from "@takten/math";
import {
  Physics3DSettings,
  Velocity3D,
  validatePhysics3DSettings,
  type Physics3DDevice,
  type PhysicsDebug3D,
  type CharacterMotion3D,
  type GeometryCatalog3D,
  type QueryPose3D,
} from "@takten/physics3d";
import { Assembly } from "./assembly";
import { finishCharacter } from "./character";
import { Contacts } from "./contacts";
import { capture, prepare } from "./image";
import { Native, type Bindings, zero, assertBinding, attachWorld, withBinding } from "./native";
import { Queries, matrix } from "./queries";
import { requests, inputs, submit, Action, validateRequests } from "./requests";
import { applyInputs, targets, clearLoads, stage, publish, motion, solveSubdivision } from "./step";

export class Device implements Physics3DDevice {
  private native: Native;
  private queries: Queries;
  private readonly assembly: Assembly;
  private readonly contacts = new Contacts();
  private characters = new Map<EntityId, CharacterMotion3D>();
  private boundary: number | undefined;
  private readonly detach;
  private status: "ready" | "stepping" | "faulted" | "disposed" = "ready";
  private readonly world;

  constructor(
    app: App,
    raw: Bindings,
    private readonly memory: WebAssembly.Memory,
    private readonly catalog: GeometryCatalog3D,
    private readonly image: ResizableRawResourceDef,
  ) {
    const world = (this.world = app.world);
    this.assembly = new Assembly(world, catalog);
    const tables = this.assembly.tables;
    const max = world.maxEntities;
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
    try {
      detachImage = world.prepareRawRestore(image, (bytes, tick) => {
        const saved = withBinding(() => prepare(raw, tables, bytes, tick, max));
        const queries = new Queries(saved.native);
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
            this.contacts.active = saved.pairs;
            this.contacts.transitions.length = 0;
            this.boundary = saved.step;
            this.status = "ready";
            old.free();
          },
        };
      });
      this.native = new Native(raw);
      this.queries = new Queries(this.native);
    } catch (error) {
      this.detach();
      throw error;
    }
  }
  dispose() {
    this.status = "disposed";
    this.detach();
    this.native.free();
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
  }
  target(id: EntityId, pose: QueryPose3D) {
    this.ready();
    submit(this.world, id, Action.Target, pose);
  }
  move(id: EntityId, value: Vec3, jump = false) {
    this.ready();
    submit(this.world, id, jump ? Action.Jump : Action.Move, value);
  }
  displace(id: EntityId, value: Vec3) {
    this.ready();
    submit(this.world, id, Action.Displace, value);
  }
  character(id: EntityId) {
    this.ready();
    return this.characters.get(id);
  }
  ray(...args: Parameters<Physics3DDevice["ray"]>) {
    return withBinding(() => this.committed().ray(...args));
  }
  sweep(...args: Parameters<Physics3DDevice["sweep"]>) {
    return withBinding(() => this.committed().sweep(...args));
  }
  overlap(...args: Parameters<Physics3DDevice["overlap"]>) {
    return withBinding(() => this.committed().overlap(...args));
  }
  pairs() {
    this.committed();
    return this.contacts.active.slice();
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
        imageBytes: this.world.rawResource(this.image).length,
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
            collider: { ...data },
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

  step(dt: number) {
    this.ready();
    this.status = "stepping";
    const { world, native: n, contacts } = this;
    const step = world.tick + 1;
    try {
      const { staged, commit, characters } = withBinding(() => this.solve(dt, step));
      // Run structural observers before exposing solver output.
      for (const { id } of staged.results)
        if (!world.has(id, Velocity3D)) world.add(id, Velocity3D);
      commit();
      publish(world, staged);
      world.resizeRawResource(requests, 0);
      this.characters = characters;
      this.boundary = step;
      contacts.emit(world);
      this.status = "ready";
    } catch (error) {
      this.status = "faulted";
      world.faultStep();
      n.free();
      throw error;
    }
  }

  private solve(dt: number, step: number) {
    const { world, native: n, assembly, contacts } = this;
    const settings = world.resource(Physics3DSettings);
    validatePhysics3DSettings(settings);
    const commands = inputs(world);
    assembly.reconcile(n, this.queries, commands, this.characters, dt);
    applyInputs(n, assembly, commands);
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
    for (const { input, plan } of assembly.controllers)
      characters.set(input.entity, motion(finishCharacter(n, this.queries, input, plan)));
    const staged = stage(world, n, assembly, commands);
    const commit = capture(
      world,
      this.image,
      step,
      n,
      assembly.tables,
      contacts.active,
      characters,
    );
    return { staged, commit, characters };
  }
}
