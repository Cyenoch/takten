import { affine3D, hashString, type Affine3D, type Vec3 } from "@takten/math";
import type { ParticleBudget, ParticlePriority } from "../budget";
import { ParticleClock } from "../clock";
import { cloneSourceValue } from "../effect";
import { Samples, type ProgramSource, type SourceRecording } from "./sources";
import { particleSlots as slot, integrate } from "./motion";
import type { ProgramWork } from "./passes";
import { Frame } from "./bind";
import type { Stage } from "./instructions";
import type { CompiledEmitter, CompiledParticleProgram } from "./compile";

import {
  Channels,
  compareEvents,
  firstContact,
  validateRoutes,
  type EventKind,
  type ProgramEvent,
  type ProgramOccurrence,
  type ProgramOverflow,
} from "./events";
import { Emission, HZ } from "./emission";
export interface ProgramPlayOptions {
  readonly onEvent?: (event: ProgramEvent) => void;
  readonly rateScale?: () => number;
  readonly countScale?: number;
  readonly speedScale?: number;
  readonly sizeScale?: number;
  readonly tint?: number;
  /** Absolute scene time in seconds. Omit to start on the next simulation tick. */
  readonly start?: number;
  /** Parent placement at a time in seconds relative to the start of the play. */
  readonly anchorAt?: (seconds: number) => Readonly<Affine3D>;
  readonly events?: (tick: number) => readonly ProgramOccurrence[];
  /** Read inputs at the stage or birth time relative to the start of this play. */
  readonly parametersAt?: Samples["parametersAt"];
  readonly sources?: Readonly<Record<string, ProgramSource>>;
  /** Share only between reconstructions of the same program, copy and cycle. */
  readonly sourceHistory?: SourceRecording;
  readonly seed?: number;
  readonly copy?: number;
  readonly cycle?: number;
}

export interface ProgramView {
  readonly emitter: string;
  readonly priority: ParticlePriority;
  readonly reason: "capacity" | "particles" | "priority" | "instances" | undefined;
  readonly reservedInstances: boolean;
  readonly count: number;
  readonly admitted: number;
  readonly dropped: number;
  /** Logical birth, independent of the current compacted row. */
  birthId(row: number): number;
  value(attribute: string, row: number): number | Vec3;
  worldPosition(row: number): Vec3;
  /** Particle velocity rotated and scaled by its current local anchor, excluding translation. */
  worldVelocity(row: number): Vec3;
  /** Copy one logical birth. Rows move during compaction and can be reused immediately. */
  inspect(id: number):
    | {
        readonly age: number;
        readonly position: Vec3;
        readonly velocity: Vec3;
        readonly attributes: Readonly<Record<string, number | Vec3>>;
      }
    | undefined;
  /** The occurrence that created this particle, when routed or supplied directly. */
  event(row: number): ProgramEvent | undefined;
}

class Emitter implements ProgramView {
  emission: Emission;
  private readonly display = affine3D.identity();
  readonly global: Frame;
  readonly frame: Frame;
  readonly seed: number;
  readonly columns: Float64Array[];
  get emitter() {
    return this.plan.def.id;
  }
  get reservedInstances() {
    return !!this.plan.def.outputs;
  }
  get priority() {
    return this.plan.def.priority ?? "secondary";
  }
  reason: ProgramView["reason"];
  readonly births: number[] = [];
  readonly received: { at: number; event: ProgramEvent }[] = [];
  private readonly origins: (ProgramEvent | undefined)[] = [];
  count = 0;
  // A source callback may cancel the play or clear all controls before this row is published.
  private pendingBirth = false;
  get occupied() {
    return this.count + Number(this.pendingBirth);
  }
  admitted = 0;
  dropped = 0;
  ordinal = 0;
  constructor(
    readonly plan: CompiledEmitter,
    seed: number,
    samples: Samples,
    private readonly play: Play,
  ) {
    this.emission = new Emission(plan.emission, samples, play.options.anchorAt);
    this.global = new Frame(plan.global.layout, samples);
    this.frame = new Frame(plan.layout, samples);
    this.seed = hashString(plan.def.id, seed);
    this.columns = [];
    for (const index of plan.persistent) this.columns[index] = new Float64Array(plan.def.capacity);
  }

  reset() {
    this.ordinal = this.count = this.dropped = this.admitted = 0;
    this.pendingBirth = false;
    this.reason = undefined;
    this.global.values.fill(0);
    this.emission = new Emission(
      this.plan.emission,
      this.frame.samples,
      this.play.options.anchorAt,
    );
    this.received.length = this.births.length = 0;
    this.origins.length = 0;
  }

  event(row: number) {
    return this.origins[row];
  }

  birthId(row: number) {
    return this.value("id", row) as number;
  }

  value(name: string, row: number) {
    const attribute = this.plan.layout.slots.get(name);
    if (!attribute || !Number.isInteger(row) || row < 0 || row >= this.count)
      throw new Error(this.plan.path + ": missing " + name + " at row " + row);
    const i = attribute.index;
    const values = this.frame.values;
    const x = this.columns[i]?.[row] ?? values[i]!;
    if (attribute.width === 1) {
      if (this.plan.def.outputs) {
        const { tint, sizeScale } = this.play.options;
        if (name === "color" && tint !== undefined) return tint;
        if (name === "size" && sizeScale !== undefined) return x * sizeScale;
      }
      return x;
    }
    const point = {
      x,
      y: this.columns[i + 1]?.[row] ?? values[i + 1]!,
      z: this.columns[i + 2]?.[row] ?? values[i + 2]!,
    };
    if (
      this.plan.def.outputs &&
      attribute.unit === "m" &&
      attribute.space === "local" &&
      name !== "position"
    )
      affine3D.transformPoint(point, this.display, point);
    return point;
  }
  release(budget: ParticleBudget, count = this.occupied) {
    budget.release(count);
    if (this.reservedInstances) budget.releaseSpatial(count);
  }

  placeLocal() {
    if (this.plan.def.space === "local") this.emission.place(this.display, this.play.displayAnchor);
  }

  worldPosition(row: number) {
    const point = this.value("position", row) as Vec3;
    return this.plan.def.space === "local"
      ? affine3D.transformPoint(point, this.display, point)
      : point;
  }
  worldVelocity(row: number) {
    const velocity = this.value("velocity", row) as Vec3;
    if (this.plan.def.space === "local")
      affine3D.transformPoint(velocity, { ...this.display, m03: 0, m13: 0, m23: 0 }, velocity);
    return velocity;
  }
  inspect(id: number) {
    const row = this.columns[slot.id]!.subarray(0, this.count).indexOf(id);
    if (row < 0) return undefined;
    const attributes: Record<string, number | Vec3> = Object.create(null);
    for (const [name, { index }] of this.plan.layout.slots) {
      if (index >= this.plan.customOffset && index < this.plan.eventOffset)
        attributes[name] = this.value(name, row);
    }
    return {
      age: this.columns[slot.age]![row]!,
      position: this.worldPosition(row),
      velocity: this.worldVelocity(row),
      attributes,
    };
  }
  private load(row: number) {
    for (const i of this.plan.persistent) this.frame.values[i] = this.columns[i]![row]!;
  }

  private save(row: number) {
    for (const i of this.plan.persistent) this.columns[i]![row] = this.frame.values[i]!;
  }

  private publish(kind: EventKind, at: number, normal?: Vec3) {
    if (!this.play.attached) return;
    const { def } = this.plan;
    const channel = def.publish?.[kind];
    const notify = this.play.options.onEvent;
    if ((!channel && !notify) || !this.play.scene.running) return;
    const v = this.frame.values;
    const position = { x: v[slot.position]!, y: v[slot.position + 1]!, z: v[slot.position + 2]! };
    const velocity = { x: v[slot.velocity]!, y: v[slot.velocity + 1]!, z: v[slot.velocity + 2]! };
    if (def.space === "local") {
      const world = this.emission.world;
      affine3D.transformPoint(position, world, position);
      const basis = { ...world, m03: 0, m13: 0, m23: 0 };
      affine3D.transformPoint(velocity, basis, velocity);
      if (normal) normal = affine3D.transformPoint({ ...normal }, basis, normal);
    }
    const event: ProgramEvent = {
      emitter: def.id,
      producer: this.play.id,
      particle: v[slot.id]!,
      at: at + this.play.start / HZ,
      ordinal: kind === "birth" ? 0 : kind === "contact" ? 1 : 2,
      kind,
      position,
      velocity,
      normal,
    };
    if (channel)
      this.play.scene.channels.publish(
        channel,
        this.play.plan.channels[channel]!,
        cloneSourceValue(event),
      );
    if (notify) this.play.scene.notify(this.play, event);
  }
  private collide(from: Vec3, start: number, dt: number) {
    const { plan, frame } = this;
    const v = frame.values;
    const p = slot.position,
      s = slot.velocity;
    const to = { x: v[p]!, y: v[p + 1]!, z: v[p + 2]! };
    const collision = plan.def.collision!;
    let fraction: number, normal: Readonly<Vec3>;
    const plane =
      "plane" in collision
        ? collision.plane
        : frame.samples.revisions.get(collision.source) === "plane:alternative"
          ? collision.alternative
          : undefined;
    if (plane) {
      normal = plane.normal;
      const distance = (point: Vec3) =>
        point.x * normal.x + point.y * normal.y + point.z * normal.z - plane.offset;
      const before = distance(from),
        after = distance(to);
      if (before < -1e-8 || after > 0 || before <= after) return;
      fraction = Math.max(0, before / (before - after));
    } else if ("source" in collision) {
      this.play.queries++;
      const hit = firstContact(frame.samples.get(plan.contacts!)(from, to, collision), plan.path);
      if (!hit) return;
      fraction = hit.fraction;
      normal = hit.normal;
      // Full programs may request a single event for the whole particle lifetime.
      if (collision.radius === undefined) v[plan.contacted] = 1;
    } else return;
    v[p] = from.x + (to.x - from.x) * fraction;
    v[p + 1] = from.y + (to.y - from.y) * fraction;
    v[p + 2] = from.z + (to.z - from.z) * fraction;
    this.publish("contact", start + dt * fraction, normal);
    const dot = normal.x * v[s]! + normal.y * v[s + 1]! + normal.z * v[s + 2]!;
    const tangent = 1 - (collision.friction ?? 0);
    const response = (tangent + collision.bounce) * Math.min(0, dot);
    v[s] = v[s]! * tangent - response * normal.x;
    v[s + 1] = v[s + 1]! * tangent - response * normal.y;
    v[s + 2] = v[s + 2]! * tangent - response * normal.z;
    for (let i = 0; i < 3; i++) v[p + i]! += v[s + i]! * dt * (1 - fraction);
  }
  private advance(row: number, time: number, elapsed: number) {
    const { frame } = this;
    const v = frame.values;
    const seed = this.seed ^ v[slot.id]!;
    const dt = Math.min(elapsed, v[slot.lifetime]! - v[slot.age]!);
    if (dt > 0) {
      const from =
        this.plan.def.collision && !v[this.plan.contacted]
          ? { x: v[slot.position]!, y: v[slot.position + 1]!, z: v[slot.position + 2]! }
          : undefined;
      v[slot.age]! += dt;
      frame.run(this.plan.update, time, dt, seed);
      if (!this.plan.integrations) integrate(v, dt);
      if (from) this.collide(from, time - elapsed, dt);
    }
    for (let i = slot.position; i <= slot.spin; i++)
      if (!Number.isFinite(v[i])) throw new Error(this.plan.path + ": non-finite motion");
    if (v[slot.age]! + 1e-12 >= v[slot.lifetime]!) {
      this.publish("death", time - elapsed + dt);
      return false;
    }

    this.save(row);
    return true;
  }

  runPass(stage: Stage) {
    if (!stage.length) return;
    for (let row = 0; row < this.count; row++) {
      this.load(row);
      this.frame.run(
        stage,
        this.play.tick / HZ,
        this.play.tick ? 1 / HZ : 0,
        this.seed ^ this.frame.values[slot.id]!,
      );
      this.save(row);
    }
  }
  prepare(system: Frame, tick: number, budget: ParticleBudget) {
    const { plan, global } = this;
    const time = tick / HZ,
      dt = tick === 0 ? 0 : 1 / HZ;
    global.values.set(system.registers, plan.global.parentOffset);
    if (!tick) global.run(plan.global.init, time, dt, this.seed);
    global.run(plan.global.update, time, dt, this.seed ^ tick);
    this.frame.values.set(global.registers, plan.emitterOffset);
    this.births.length = 0;
    if (this.play.scene.running) {
      this.emission.schedule(
        tick,
        this.births,
        this.play.options.rateScale?.() ?? this.play.options.countScale,
      );
      this.placeLocal();
    }
    let kept = 0;
    for (let row = 0; row < this.count; row++) {
      this.load(row);
      const alive = this.advance(kept, time, dt);
      if (!this.play.attached) return;
      if (alive) {
        if (this.origins.length) this.origins[kept] = this.origins[row];
        kept++;
      }
    }
    this.release(budget, this.count - kept);
    this.count = kept;
    if (this.origins.length > kept) this.origins.length = kept;
    if (!this.play.scene.running) return;
    for (const burst of plan.def.bursts ?? []) {
      if (Math.ceil(burst.at * HZ - 1e-9) === tick) {
        const count = Math.round(burst.count * (this.play.options.countScale ?? 1));
        if (count > 65536) throw new RangeError(plan.path + ": scaled burst exceeds 65536");
        for (let i = 0; i < count; i++) this.births.push(burst.at);
      }
    }
    this.births.sort((a, b) => a - b);
    this.received.sort((a, b) => a.at - b.at || compareEvents(a.event, b.event));
  }

  admit(tick: number, budget: ParticleBudget) {
    const { frame, plan } = this;
    let nextEvent = 0;
    let nextBirth = 0;
    while (nextBirth < this.births.length || nextEvent < this.received.length) {
      const pending = this.received[nextEvent];
      const occurrence =
        pending && pending.at <= (this.births[nextBirth] ?? Infinity) ? pending.event : undefined;
      const at = occurrence ? pending!.at : this.births[nextBirth++]!;
      if (occurrence) nextEvent++;
      const id = this.ordinal++;
      const launch = occurrence
        ? { position: { ...occurrence.position }, velocity: { x: 0, y: 0, z: 0 } }
        : this.emission.launch(this.seed ^ id, at, tick, plan.def.space === "local");
      if (occurrence && launch && plan.def.space === "local")
        affine3D.transformPoint(
          launch.position,
          affine3D.invert(affine3D.identity(), this.emission.world),
          launch.position,
        );
      if (!this.play.attached) return;
      if (!launch) continue;
      if (
        this.count === plan.def.capacity ||
        !(this.reservedInstances ? budget.takeSpatial(this.priority) : budget.take(this.priority))
      ) {
        this.reason =
          this.count === plan.def.capacity
            ? "capacity"
            : this.reservedInstances && !budget.spatialRemaining
              ? "instances"
              : budget.remaining("impact")
                ? "priority"
                : "particles";
        this.dropped++;
        continue;
      }
      this.pendingBirth = true;
      try {
        const v = frame.values;
        for (const index of plan.persistent) v[index] = 0;
        v[slot.id] = id;
        const { position, velocity } = launch;
        v.set(
          [position.x, position.y, position.z, velocity.x, velocity.y, velocity.z],
          slot.position,
        );
        v[slot.lifetime] = plan.def.lifetime;
        frame.run(plan.spawn, at, 0, this.seed ^ id);
        if (occurrence) {
          const { position: p, velocity: s, normal: n } = occurrence;
          if (plan.def.listen?.length || plan.event.length)
            v.set(
              [
                p.x,
                p.y,
                p.z,
                s?.x ?? 0,
                s?.y ?? 0,
                s?.z ?? 0,
                n?.x ?? 0,
                n?.y ?? 0,
                n?.z ?? 0,
                occurrence.at,
              ],
              plan.eventOffset,
            );
          frame.run(plan.event, at, 0, this.seed ^ id);
        }
        if (this.play.options.speedScale !== undefined)
          for (let axis = 0; axis < 3; axis++)
            v[slot.velocity + axis]! *= this.play.options.speedScale;
        if (!this.play.attached) return;
        this.publish("birth", at);
        const alive = this.advance(this.count, tick / HZ, tick / HZ - at);
        if (!this.play.attached) return;
        this.admitted++;
        if (alive) {
          if (occurrence) this.origins[this.count] = occurrence;
          this.count++;
          this.pendingBirth = false;
        }
      } finally {
        if (this.pendingBirth) {
          this.pendingBirth = false;
          this.release(budget, 1);
        }
      }
    }
  }
}

export interface ParticleProgramPlay {
  /** Allocated grid buffers, frames and persistent attribute columns. */
  readonly allocatedBytes: number;
  readonly queries: number;
  readonly revisionBytes: number;
  readonly passes: readonly ProgramWork[];
  readonly revisions: ReadonlyMap<string, string>;
  view(emitter: string): ProgramView;
  readonly complete: boolean;
  /** Release the emitter at its natural end, preserving events already sent to the scene. */
  retire(): void;
  /** Release the emitter and withdraw its pending deliveries. */
  cancel(): void;
}

class Play implements ParticleProgramPlay {
  get attached() {
    return this.scene.owns(this);
  }
  queries = 0;
  displayAnchor: Readonly<Affine3D> | undefined;
  simulation: ReturnType<CompiledParticleProgram["preparePasses"]>;
  get allocatedBytes() {
    return this.plan.allocatedBytes;
  }
  get passes() {
    return this.simulation.report;
  }
  reset() {
    this.tick = -1;
    this.queries = 0;
    this.system.values.fill(0);
    this.simulation = this.plan.preparePasses();
    this.samples.revisions.clear();
    for (const emitter of this.emitters) emitter.reset();
  }
  readonly samples: Samples;
  get revisionBytes() {
    return this.samples.revisionBytes;
  }
  get revisions() {
    return this.samples.revisions;
  }
  readonly system: Frame;
  readonly emitters: Emitter[];
  readonly seed: number;
  constructor(
    readonly id: string,
    readonly plan: CompiledParticleProgram,
    readonly options: ProgramPlayOptions,
    readonly scene: ProgramScene,
    readonly start: number,
    private readonly detach: (reason: "retire" | "cancel") => void,
  ) {
    this.seed = hashString([options.copy ?? 0, options.cycle ?? 0].join("/"), options.seed);
    this.samples = new Samples(plan.bindings, options.sources, options.sourceHistory);
    if (options.parametersAt) this.samples.parametersAt = options.parametersAt;
    this.simulation = plan.preparePasses();
    this.system = new Frame(plan.system.layout, this.samples);
    this.emitters = plan.emitters.map(
      (emitter) => new Emitter(emitter, this.seed, this.samples, this),
    );
  }
  retire() {
    this.detach("retire");
  }
  readonly cancel = () => this.detach("cancel");
  tick = -1;
  get complete() {
    if (!this.attached) return true;
    if (!this.scene.running) return this.emitters.every((e) => e.count === 0);
    return (
      this.tick >= 0 &&
      this.emitters.every(
        (e) =>
          e.count === 0 &&
          !this.scene.channels.has(e.plan.def.listen) &&
          !e.plan.emission.rate &&
          !e.plan.emission.distance &&
          !e.plan.def.bursts?.some((b) => b.at * HZ > this.tick + 1e-9),
      )
    );
  }
  view(id: string): ProgramView {
    const emitter = this.emitters.find((e) => e.plan.def.id === id);
    if (!emitter) throw new Error(this.id + ": missing emitter " + id);
    return emitter;
  }
  prepare(
    tick: number,
    budget: ParticleBudget,
    incoming: ReadonlyMap<string, readonly ProgramEvent[]>,
  ) {
    this.tick = tick - this.start;
    for (const emitter of this.emitters) {
      emitter.received.length = 0;
      for (const channel of emitter.plan.def.listen ?? []) {
        const batch = incoming.get(channel);
        if (batch) for (const event of batch) emitter.received.push({ at: this.tick / HZ, event });
      }
    }
    const external = this.scene.running ? (this.options.events?.(this.tick) ?? []) : [];
    if (external.length > 65536) throw new Error(this.id + ": external event limit exceeded");
    const seen = external.length > 1 ? new Set<string>() : undefined;
    for (const item of external) {
      const emitter = this.emitters.find((e) => e.plan.def.id === item.emitter);
      if (
        !emitter ||
        !Number.isSafeInteger(item.ordinal) ||
        item.ordinal < 0 ||
        item.at < 0 ||
        Math.ceil(item.at * HZ - 1e-9) !== this.tick
      )
        throw new Error(this.id + ": invalid event " + item.emitter + " at " + item.at);
      if (seen) {
        const key = JSON.stringify([item.emitter, item.ordinal, item.at]);
        if (seen.has(key)) continue;
        seen.add(key);
      }
      const event = cloneSourceValue({
        ...item,
        at: item.at + this.start / HZ,
        producer: this.id,
        kind: "external",
        particle: -1,
      } as const);
      const channel = emitter.plan.def.publish?.external;
      if (channel) this.scene.channels.publish(channel, this.plan.channels[channel]!, event);
      else emitter.received.push({ at: item.at, event });
    }
    const time = this.tick / HZ,
      dt = this.tick === 0 ? 0 : 1 / HZ;
    if (!this.tick) this.system.run(this.plan.system.init, time, dt, this.seed);
    this.system.run(this.plan.system.update, time, dt, this.seed ^ this.tick);
    for (const emitter of this.emitters) emitter.prepare(this.system, this.tick, budget);
  }
}

export interface ParticleProgramScene {
  readonly overflow: readonly ProgramOverflow[];
  play(
    id: string,
    program: CompiledParticleProgram,
    options?: ProgramPlayOptions,
  ): ParticleProgramPlay;
  sample(seconds: number, boundary?: "inclusive" | "exclusive", clockRate?: number): void;
  /** Stop emission and continue sampling the surviving particles forward. */
  stop(): void;
  cancel(): void;
}

export class ProgramScene implements ParticleProgramScene {
  readonly channels = new Channels();
  get overflow() {
    return this.channels.overflow;
  }
  private readonly plays = new Map<string, Play>();
  owns(play: Play) {
    return this.plays.get(play.id) === play;
  }
  private readonly events: { play: Play; event: ProgramEvent }[] = [];
  notify(play: Play, event: ProgramEvent) {
    this.events.push({ play, event });
  }
  private tick = -1;
  private readonly clock = new ParticleClock();
  private state: "running" | "draining" | "cancelled" = "running";
  get running() {
    return this.state === "running";
  }
  constructor(
    private readonly budget: ParticleBudget,
    private readonly remove: () => void,
  ) {}
  play(id: string, program: CompiledParticleProgram, options: ProgramPlayOptions = {}) {
    if (!this.running || !id || this.plays.has(id))
      throw new Error("Cannot attach particle play " + id);
    validateRoutes([...Array.from(this.plays.values(), (play) => play.plan), program]);
    const start =
      options.start === undefined ? this.tick + 1 : Math.ceil(options.start * HZ - 1e-9);
    if (!Number.isSafeInteger(start) || start <= this.tick)
      throw new RangeError(id + ": expected a future program start");
    const release = this.budget.reserveProgram(id, program.allocatedBytes, program.maxWork);
    try {
      const play = new Play(id, program, options, this, start, (reason) => {
        if (this.plays.get(id) !== play) return;
        this.plays.delete(id);
        release();
        if (reason === "cancel") this.channels.remove(id);
        for (const emitter of play.emitters) {
          emitter.release(this.budget);
          emitter.reset();
        }
      });
      this.plays.set(id, play);
      return play;
    } catch (error) {
      release();
      throw error;
    }
  }
  sample(seconds: number, boundary: "inclusive" | "exclusive" = "inclusive", clockRate = 1) {
    this.clock.sample(
      seconds,
      boundary,
      clockRate,
      this.tick + 36001,
      this.running ? undefined : this.tick,
    );
    if (!this.running) return;
    // A local emitter follows its parent between fixed ticks and freezes at stop.
    for (const play of this.plays.values()) {
      if (!play.options.anchorAt || this.clock.target < play.start) continue;
      play.displayAnchor = play.options.anchorAt(seconds - (play.options.start ?? play.start / HZ));
      for (const emitter of play.emitters) emitter.placeLocal();
    }
  }
  get particles() {
    let total = 0;
    for (const play of this.plays.values())
      for (const emitter of play.emitters) total += emitter.occupied;
    return total;
  }
  rewind() {
    if (this.clock.target >= this.tick) return;
    this.channels.clear();
    for (const play of this.plays.values()) {
      for (const emitter of play.emitters) emitter.release(this.budget);
      play.reset();
    }
    this.tick = -1;
  }
  get pending() {
    return this.clock.pending(this.tick);
  }
  prepare() {
    // A stopped attachment can disappear. Drain against the final captured source values.
    if (this.running)
      for (const play of this.plays.values())
        if (this.tick + 1 >= play.start) play.samples.read(this.tick + 1 - play.start);
    this.tick++;
    const batch = this.channels.take();
    for (const play of this.plays.values())
      if (this.tick >= play.start && (this.running || !play.complete))
        play.prepare(this.tick, this.budget, batch);
  }
  admit(priority: ParticlePriority) {
    if (!this.running) return;
    for (const play of this.plays.values()) {
      if (this.tick < play.start) continue;
      try {
        for (const emitter of play.emitters) {
          if (!play.attached) break;
          if (emitter.priority === priority) emitter.admit(play.tick, this.budget);
        }
      } catch (error) {
        // Discard deliveries from the incomplete tick alongside the failed play.
        play.cancel();
        throw error;
      }
    }
  }
  finish() {
    for (const play of this.plays.values()) {
      if (this.tick < play.start || (!this.running && play.complete)) continue;
      play.simulation.run(play.emitters);
      for (const emitter of play.emitters) emitter.runPass(emitter.plan.render);
    }
    // A listener can cancel the play. Deliver only after live rows and reservations agree.
    if (this.events.length) {
      const pending = this.events.splice(0);
      for (const { play, event } of pending) if (play.attached) play.options.onEvent!(event);
    }
  }
  stop() {
    if (!this.running) return;
    this.state = "draining";
    this.channels.clear();
    this.clock.target = this.tick;
  }
  cancel() {
    if (this.state === "cancelled") return;
    for (const play of this.plays.values()) play.cancel();
    this.channels.clear();
    this.events.length = 0;
    this.state = "cancelled";
    this.remove();
  }
}
