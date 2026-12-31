import { ParticleClock } from "@takten/particles";
import type {
  ParticleComputeBackend,
  ParticleInspection,
  ParticleSchedule,
  ParticlePriority,
  ResidentParticles,
} from "@takten/particles";
import { showsLayer, type View3D } from "@takten/render";
import type { Camera, Scene } from "three";
import { StorageBufferAttribute, type WebGPURenderer } from "three/webgpu";
import { createBillboards, orderCapacity, cameraBytes, drawArguments } from "./draw";
import { ParticleBuffers, ParticleKernels } from "./kernels";
import type { ComputeFluidField } from "../fields/compute";
import { computeLayerIssue, lowerParticles, type ComputePlan } from "@takten/particles/compute";

type Budget = Parameters<ParticleComputeBackend["create"]>[2];
const maxReplayTick = 36000;
const rowBytes = 32;
const stepBytes = 32;
const counterBytes = 4;

function reservation(plans: ComputePlan[], limits: Readonly<Record<string, number>>) {
  let bytes = 0,
    work = 0;
  for (const { def, config, output } of plans) {
    // Two row buffers for stable compaction, and a double buffer per event route.
    bytes += def.capacity * rowBytes * 2 + stepBytes + config.byteLength + counterBytes;
    for (const name of Object.values(def.publish ?? {}))
      bytes += 2 * rowBytes * Math.min(limits[name]!, def.capacity);
    if (output) bytes += orderCapacity(def.capacity) * 16 + cameraBytes + drawArguments.length * 4;
    work += def.capacity;
  }
  return { bytes, work };
}
interface Channel {
  readonly limit: number;
  readonly buffer: GPUBuffer;
  readonly next: GPUBuffer;
  count: number;
}

function isTracerField(
  field: NonNullable<ComputePlan["field"]>,
): field is Pick<ComputeFluidField, "device" | "tick" | "trace"> {
  return "trace" in field && typeof field.trace === "function";
}

function createEmitter(
  kernels: ParticleKernels,
  plan: ComputePlan,
  channels: Map<string, Channel>,
) {
  const { device } = kernels;
  const { def, output, field } = plan;
  if (field && !isTracerField(field)) throw new Error(def.id + ": expected a WebGPU tracer field");
  const buffers = new ParticleBuffers(kernels);
  try {
    const attribute = new StorageBufferAttribute(def.capacity * 2, 4);
    const rows = buffers.attribute(attribute);
    const billboard = output ? createBillboards(buffers, attribute, rows, output) : undefined;
    const scratch = buffers.buffer("compaction", rows.size);
    const step = buffers.buffer("tick", stepBytes, GPUBufferUsage.UNIFORM);
    const config = buffers.buffer("motion", plan.config.byteLength, GPUBufferUsage.UNIFORM);
    const occupancy = buffers.buffer("live count", counterBytes);
    const input = channels.get(def.listen?.[0] ?? "");
    const death = channels.get(def.publish?.death ?? "");
    const birth = channels.get(def.publish?.birth ?? "");
    device.queue.writeBuffer(config, 0, plan.config);
    const advance = kernels.bind(kernels.advance, { 0: rows, 1: step, 2: config });
    const compact = kernels.bind(kernels.compact, { 0: rows, 1: step, 4: scratch, 5: occupancy });
    const spawn = kernels.bind(kernels.spawn, {
      0: rows,
      1: step,
      2: config,
      3: input?.buffer ?? scratch,
      5: occupancy,
    });
    const expires = new Map<number, number>();
    const state = {
      live: 0,
      retired: 0,
      ordinal: 0,
      births: 0,
      received: 0,
      first: 0,
      overflow: 0,
      admitted: 0,
      drawn: false,
    };
    const initial = { ...state };

    function publish(
      encoder: GPUCommandEncoder,
      channel: Channel | undefined,
      start: number,
      requests: number,
    ) {
      if (!channel) return;
      channel.count = Math.min(requests, channel.limit);
      state.overflow += requests - channel.count;
      if (channel.count)
        encoder.copyBufferToBuffer(
          rows,
          start * rowBytes,
          channel.next,
          0,
          channel.count * rowBytes,
        );
    }
    return {
      plan,
      rows,
      occupancy,
      billboard,
      state,
      buffers,
      reset() {
        expires.clear();
        Object.assign(state, initial);
        device.queue.writeBuffer(occupancy, 0, new Uint32Array(1));
      },
      prepare(tick: number, budget?: Budget) {
        state.births = 0;
        state.received = 0;
        state.retired = expires.get(tick) ?? 0;
        expires.delete(tick);
        state.live -= state.retired;
        state.drawn = false;
        budget?.release(state.retired);
      },
      admit(tick: number, admission: Budget | number) {
        const direct = plan.bursts.get(tick) ?? 0;
        const requested = direct + (input?.count ?? 0);
        state.first = state.ordinal;
        state.ordinal += requested;
        state.births =
          typeof admission === "number"
            ? admission
            : admission.reserve(
                def.priority ?? "secondary",
                Math.min(def.capacity - state.live, requested),
              );
        state.received = Math.min(input?.count ?? 0, state.births);
        state.admitted += state.births;
        if (state.births) expires.set(tick + plan.lifetime, state.births);
      },
      submit(encoder: GPUCommandEncoder, tick: number, publishing: boolean) {
        const { live, retired, births, first, received } = state;
        const count = live + retired;
        if (count || births)
          device.queue.writeBuffer(
            step,
            0,
            new Uint32Array([
              count,
              tick,
              births,
              first,
              retired,
              received,
              plan.lifetime,
              plan.seed,
            ]),
          );
        if (count) {
          if (field) field.trace(encoder, rows, count);
          else {
            const pass = encoder.beginComputePass();
            advance(pass, Math.ceil(count / 256));
            pass.end();
          }
        }
        // Fixed-lifetime cohorts are ordered by birth. The dying prefix is
        // already in event order, including its final integrated positions.
        if (publishing) publish(encoder, death, 0, retired);
        if (retired) {
          const pass = encoder.beginComputePass();
          compact(pass, 1);
          pass.end();
          if (live) encoder.copyBufferToBuffer(scratch, 0, rows, 0, live * rowBytes);
        }
        if (births) {
          const pass = encoder.beginComputePass();
          spawn(pass, Math.ceil(births / 256));
          pass.end();
        }
        if (publishing) publish(encoder, birth, live, births);
        state.live += births;
      },
      dispose() {
        billboard?.dispose();
        buffers.dispose();
      },
    };
  } catch (error) {
    buffers.dispose();
    throw error;
  }
}

type Emitter = ReturnType<typeof createEmitter>;

class ComputePlay implements ResidentParticles, ParticleSchedule {
  readonly execution = "compute";
  visible = true;
  readonly emitters: Emitter[] = [];
  private readonly channels = new Map<string, Channel>();
  private buffers: ParticleBuffers;
  private tick = -1;
  private readonly clock = new ParticleClock();
  private generation = 0;
  private state: "running" | "draining" | "cancelled" = "running";
  private stoppedAt = Infinity;
  private readonly admissions = new Map<number, number>();
  private connected = true;
  private reading = false;

  constructor(
    private owner: ParticleCompute,
    private readonly plans: ComputePlan[],
    private readonly limits: Readonly<Record<string, number>>,
    private readonly start: number,
    private readonly budget: Budget,
    private readonly remove: (play: ComputePlay) => void,
  ) {
    this.buffers = new ParticleBuffers(owner.kernels);
    this.allocate();
  }

  private allocate() {
    const { plans, limits } = this;
    const { kernels } = this.owner;
    try {
      for (const { def } of plans) {
        for (const name of Object.values(def.publish ?? {})) {
          const limit = Math.min(limits[name]!, def.capacity);
          this.channels.set(name, {
            limit,
            count: 0,
            buffer: this.buffers.buffer("events", rowBytes * limit),
            next: this.buffers.buffer("next events", rowBytes * limit),
          });
        }
      }
      for (const plan of plans) {
        const emitter = createEmitter(kernels, plan, this.channels);
        if (emitter.billboard) emitter.billboard.mesh.userData.particles = this;
        this.emitters.push(emitter);
      }
    } catch (error) {
      this.cancel();
      throw error;
    }
  }

  get particles() {
    return this.emitters.reduce((sum, e) => sum + e.state.live, 0);
  }
  get costs() {
    let admitted = 0,
      dropped = 0,
      bytes = this.buffers.bytes;
    for (const { state, buffers } of this.emitters) {
      admitted += state.admitted;
      dropped += state.ordinal - state.admitted;
      bytes += buffers.bytes;
    }
    return { reserved: this.particles, admitted, dropped, bytes };
  }
  get pending() {
    return this.connected ? this.clock.pending(this.tick) : 0;
  }
  get cancelled() {
    return this.state === "cancelled";
  }
  setVisible(visible: boolean) {
    this.visible = visible;
    if (!visible) for (const emitter of this.emitters) emitter.state.drawn = false;
  }
  sample(seconds: number, boundary: "exclusive" | "inclusive" = "inclusive", clockRate = 1) {
    if (this.cancelled) return;
    this.clock.sample(
      seconds,
      boundary,
      clockRate,
      Math.min(0x7fffffff, this.tick + maxReplayTick + 1),
      this.state === "draining" ? this.tick : undefined,
    );
  }
  stop() {
    if (this.state !== "running") return;
    this.state = "draining";
    this.stoppedAt = this.tick - this.start;
    this.clock.target = this.tick;
    for (const channel of this.channels.values()) channel.count = 0;
  }
  rewind() {
    if (!this.connected || this.clock.target >= this.tick) return;
    this.generation++;
    this.admissions.clear();
    this.budget.release(this.particles);
    for (const emitter of this.emitters) emitter.reset();
    for (const channel of this.channels.values()) channel.count = 0;
    this.tick = -1;
  }
  prepare() {
    const tick = this.tick + 1 - this.start;
    for (const { plan, state } of this.emitters) {
      if (plan.field && state.live && plan.field.tick !== tick)
        throw new Error(plan.def.id + ": expected field tick " + tick + ", got " + plan.field.tick);
    }
    this.tick++;
    if (tick < 0) return;
    for (const emitter of this.emitters) emitter.prepare(tick, this.budget);
  }
  admit(priority: ParticlePriority) {
    const tick = this.tick - this.start;
    if (this.state !== "running" || tick < 0) return;
    for (const [index, emitter] of this.emitters.entries()) {
      if ((emitter.plan.def.priority ?? "secondary") !== priority) continue;
      emitter.admit(tick, this.budget);
      if (emitter.state.births && tick <= maxReplayTick)
        this.admissions.set(tick * this.emitters.length + index, emitter.state.births);
    }
  }
  finish() {
    const tick = this.tick - this.start;
    if (tick >= 0) this.submit(tick);
  }
  private submit(tick: number) {
    if (!this.emitters.some(({ state }) => state.live || state.births || state.retired)) {
      for (const channel of this.channels.values()) channel.count = 0;
      return;
    }
    const { device } = this.owner.kernels;
    const encoder = device.createCommandEncoder({ label: "particle tick" });
    for (const emitter of this.emitters) emitter.submit(encoder, tick, tick <= this.stoppedAt);
    for (const { count, buffer, next } of this.channels.values())
      if (count) encoder.copyBufferToBuffer(next, 0, buffer, 0, count * rowBytes);
    device.queue.submit([encoder.finish()]);
  }
  async inspect(id: string, start = 0, count = 16): Promise<ParticleInspection> {
    const emitter = this.emitters.find((e) => e.plan.def.id === id);
    if (this.state === "cancelled" || !this.connected || !emitter || this.reading)
      throw new Error(id + ": particle inspection unavailable");
    const { rows, state, billboard, occupancy } = emitter;
    if (
      !Number.isInteger(start) ||
      start < 0 ||
      start > state.live ||
      !Number.isInteger(count) ||
      count < 0 ||
      count > 256
    )
      throw new RangeError(id + ": expected a live range up to 256 particles");
    const length = Math.min(state.live - start, count);
    const generation = this.generation;
    const { device } = this.owner.kernels;
    const visible = state.drawn && billboard;
    const result = {
      tick: this.tick,
      reserved: state.live,
      admitted: state.admitted,
      dropped: state.ordinal - state.admitted,
      overflow: state.overflow,
      bytes: this.costs.bytes,
    };
    const read = device.createBuffer({
      label: "particle inspection",
      size: 8 + length * 48,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    this.reading = true;
    try {
      const encoder = device.createCommandEncoder();
      encoder.copyBufferToBuffer(occupancy, 0, read, 0, 4);
      if (length) encoder.copyBufferToBuffer(rows, start * rowBytes, read, 8, length * rowBytes);
      if (visible) {
        encoder.copyBufferToBuffer(visible.draw, 4, read, 4, 4);
        if (length)
          encoder.copyBufferToBuffer(
            visible.order,
            start * 16,
            read,
            8 + length * rowBytes,
            length * 16,
          );
      }
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      if (generation !== this.generation) throw new Error(id + ": stale particle inspection");
      const data = read.getMappedRange();
      const floats = new Float32Array(data);
      const words = new Uint32Array(data);
      if (words[0] !== result.reserved || words[1]! > result.reserved)
        throw new Error(id + ": invalid GPU occupancy");
      function vector(i: number) {
        const v = { x: floats[i]!, y: floats[i + 1]!, z: floats[i + 2]! };
        if (!Object.values(v).every(Number.isFinite))
          throw new Error(id + ": non-finite GPU motion");
        return v;
      }
      const particles = Array.from({ length }, (_, i) => ({
        id: words[i * 8 + 5]!,
        position: vector(i * 8 + 2),
        velocity: vector(i * 8 + 6),
      }));
      const order = Array.from(
        { length: Math.min(length, Math.max(0, words[1]! - start)) },
        (_, i) => words[3 + length * 8 + i * 4]!,
      );
      return {
        ...result,
        live: words[0]!,
        rows: particles,
        ...(visible && { visible: words[1], order }),
      };
    } finally {
      this.reading = false;
      read.destroy();
    }
  }
  disconnect() {
    if (!this.connected) return;
    this.connected = false;
    this.generation++;
    for (const emitter of this.emitters) emitter.dispose();
    this.buffers.dispose();
  }
  restore(owner: ParticleCompute) {
    if (this.state === "cancelled") return;
    const last = this.tick - this.start;
    if (last > maxReplayTick) throw new Error("particle recovery exceeds 36,001 retained ticks");
    const field = this.plans.find((plan) => plan.field);
    if (field)
      throw new Error(field.def.id + ": particle recovery needs field history on the new device");
    this.owner = owner;
    this.emitters.length = 0;
    this.channels.clear();
    this.buffers = new ParticleBuffers(owner.kernels);
    this.connected = true;
    this.allocate();
    // Replay the accepted cohorts. Charging today's budget again would change
    // identities and routed events when a competing play has since ended.
    for (let tick = 0; tick <= last; tick++) {
      for (const [index, emitter] of this.emitters.entries()) {
        emitter.prepare(tick);
        if (tick <= this.stoppedAt)
          emitter.admit(tick, this.admissions.get(tick * this.emitters.length + index) ?? 0);
      }
      this.submit(tick);
      if (tick === this.stoppedAt) for (const channel of this.channels.values()) channel.count = 0;
    }
    owner.plays.add(this);
  }
  cancel() {
    if (this.state === "cancelled") return;
    this.state = "cancelled";
    this.owner.plays.delete(this);
    this.remove(this);
    this.admissions.clear();
    this.disconnect();
    this.emitters.length = 0;
    this.channels.clear();
  }
}

export class ParticleCompute implements ParticleComputeBackend {
  readonly computeLayerIssue = computeLayerIssue;
  readonly plays = new Set<ComputePlay>();
  readonly kernels: ParticleKernels;
  constructor(device: GPUDevice, renderer: WebGPURenderer) {
    this.kernels = new ParticleKernels(device, renderer);
  }
  create(...[program, options, budget, remove]: Parameters<ParticleComputeBackend["create"]>) {
    const plans = lowerParticles(program, options);
    if (typeof plans === "string") return plans;
    for (const plan of plans)
      if (plan.field && plan.field.device !== this.kernels.device)
        return plan.def.id + ": field must share the renderer device";
    const start = Math.ceil((options.start ?? 0) * 60 - 1e-9);
    if (!Number.isSafeInteger(start) || start < 0 || start > 0x7fffffff)
      throw new RangeError("expected a future program start");
    const { bytes, work } = reservation(plans, program.channels);
    const release = budget.reserveProgram(plans.map((plan) => plan.def.id).join(", "), bytes, work);
    const play = new ComputePlay(this, plans, program.channels, start, budget, (owner) => {
      release();
      remove(owner);
    });
    this.plays.add(play);
    return play;
  }
  draw(
    scene: Scene,
    camera: Camera,
    view?: View3D,
    diagnostic?: import("../diagnostics").DiagnosticSession,
  ) {
    for (const play of this.plays) {
      if (!play.visible) continue;
      for (const { state, billboard } of play.emitters) {
        if (!state.live || !billboard || (view && !showsLayer(view, billboard.layer))) continue;
        billboard.prepare(scene, camera, state.live, diagnostic?.computeDescriptor());
        state.drawn = true;
      }
    }
  }
  detach() {
    for (const play of this.plays)
      for (const { billboard } of play.emitters) billboard?.mesh.removeFromParent();
  }
  suspend() {
    const pending = Array.from(this.plays);
    this.plays.clear();
    for (const play of pending) play.disconnect();
    return (next?: ParticleCompute) => {
      for (const play of pending) {
        if (!next) {
          play.cancel();
          continue;
        }
        try {
          play.restore(next);
        } catch (error) {
          play.cancel();
          reportError(error);
        }
      }
    };
  }
  dispose() {
    for (const play of this.plays) play.cancel();
    this.kernels.parameters.destroy();
  }
}
