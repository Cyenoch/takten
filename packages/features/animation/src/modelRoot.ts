import { defineComponent, f64 } from "@takten/ecs";
import { affine3D, angleDelta, detAtan2, detCos, detSin, v2, type Affine3D } from "@takten/math";
import { ChannelSampler, PoseHierarchy, type PoseNode } from "./modelCurves";
import type {
  ModelBindingData,
  ModelChannelData,
  ModelYawData,
  ModelSceneData,
  ModelTakeData,
} from "./modelData";
import type { LoopMode } from "./time";

/** Requested rigid displacement in the actor's local frame for this fixed step. */
export const RootMotion3D = defineComponent(
  "RootMotion3D",
  {
    x: f64(0),
    y: f64(0),
    z: f64(0),
    yaw: f64(0),
  },
  { storage: "sparse", capacity: 256 },
);

export interface ModelDisplacement {
  x: number;
  y: number;
  z: number;
  yaw: number;
}

function heading(m: Affine3D, location: string): number {
  if (m.m02 * m.m02 + m.m22 * m.m22 < 1e-14)
    throw new Error(`[animation] ${location}: undefined yaw for a vertical root`);
  return detAtan2(m.m02, m.m22);
}

// Bound allocation and chain evaluation together, even for interleaved keys.
export const MAX_YAW_WORK = 131072;
const yawTables = new WeakMap<ModelSceneData, WeakMap<ModelTakeData, Map<string, ModelYawData>>>();

/** Quarter turns per key interval. A normalized cubic can turn between equal endpoint values. */
function quarterTurns(channel: ModelChannelData, index: number) {
  const { values, interpolation } = channel;
  const cubic = interpolation === "CUBICSPLINE";
  const right = cubic ? index * 12 + 4 : index * 4;
  const left = right - (cubic ? 12 : 4);
  let dot = 0,
    normA = 0,
    normB = 0;
  for (let i = 0; i < 4; i++) {
    const a = values[left + i]!;
    const b = values[right + i]!;
    if (cubic && (a !== b || values[left + 4 + i] !== 0 || values[right - 4 + i] !== 0)) return 4;
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  const cosine = Math.min(1, Math.abs(dot) / Math.sqrt(normA * normB));
  return (4 * detAtan2(Math.sqrt(1 - cosine * cosine), cosine)) / Math.PI;
}

/** The extractor samples only the chain up to the nominated node, including ordinary transform parents. */
export class ModelRoot {
  private readonly chain: PoseNode[] = [];
  private readonly channels;
  private readonly sampler = new ChannelSampler();
  private readonly root: PoseNode;
  private readonly initial: Affine3D;
  private readonly initialYaw: number;
  private readonly location: string;
  readonly yaw: ModelYawData;
  private readonly policy;
  private readonly scratch = affine3D.identity();
  private readonly start = affine3D.identity();
  readonly delta: ModelDisplacement = { x: 0, y: 0, z: 0, yaw: 0 };

  constructor(private readonly binding: ModelBindingData) {
    const { source, scene, take } = binding;
    this.policy = binding.rootMotion!;
    this.location = `${source} ${take.name} rootMotion.${this.policy.node}`;
    const pose = new PoseHierarchy(scene);
    this.root = pose.byId.get(this.policy.node)!;
    for (let node: PoseNode | undefined = this.root; node; node = node.parent)
      this.chain.push(node);
    this.chain.reverse();
    const chain = new Set(this.chain);
    this.channels = take.channels.flatMap((channel) => {
      const node = pose.byIndex.get(channel.node)!;
      return chain.has(node) && channel.path !== "weights" ? [{ node, channel }] : [];
    });
    this.initial = { ...this.at(0) };
    this.initialYaw = this.policy.yaw ? heading(this.initial, this.location) : 0;
    this.yaw = binding.yaw ?? (this.policy.yaw ? this.yawTable() : { times: [0], turns: [0] });
  }

  private yawTable(): ModelYawData {
    const { scene, take } = this.binding;
    let takes = yawTables.get(scene);
    if (!takes) yawTables.set(scene, (takes = new WeakMap()));
    let tables = takes.get(take);
    if (!tables) takes.set(take, (tables = new Map()));
    const cached = tables.get(this.policy.node);
    if (cached) return cached;
    const table = this.computeYaw();
    tables.set(this.policy.node, table);
    return table;
  }

  private computeYaw(): ModelYawData {
    const checkWork = (samples: number) => {
      if (!(samples * this.chain.length <= MAX_YAW_WORK))
        throw new Error(
          `[animation] ${this.location}: yaw sampling exceeds ${MAX_YAW_WORK} node evaluations`,
        );
    };
    // Sweep the union of moving intervals. Each channel contributes its angular
    // speed only for its own span, regardless of how many other keys fall inside it.
    const changes = new Map<number, number>([[0, 0]]);
    const change = (time: number, rate: number) => {
      if (!changes.has(time)) checkWork(changes.size + 1);
      changes.set(time, (changes.get(time) ?? 0) + rate);
    };
    const rotating = this.channels.filter(({ channel }) => {
      if (channel.path !== "rotation") return false;
      const { times } = channel;
      let moving = false;
      for (let i = 1; i < times.length; i++) {
        const turns = quarterTurns(channel, i);
        if (!turns) continue;
        const start = times[i - 1]!,
          end = times[i]!;
        const rate = channel.interpolation === "STEP" ? 0 : turns / (end - start);
        change(start, rate);
        change(end, -rate);
        moving = true;
      }
      return moving;
    });
    const keys = [...changes.keys()].sort((a, b) => a - b);
    let samples = 1;
    let rate = 0;
    for (let i = 1; i < keys.length; i++) {
      const start = keys[i - 1]!;
      rate += changes.get(start)!;
      const divisions = Math.max(1, Math.ceil(rate * (keys[i]! - start)));
      samples += divisions;
      checkWork(samples);
      changes.set(start, divisions);
    }
    const times = [0],
      turns = [0];
    let previous = this.initialYaw;
    let turn = 0;
    for (let i = 1; i < keys.length; i++) {
      const start = keys[i - 1]!;
      const end = keys[i]!;
      const divisions = changes.get(start)!;
      for (let k = 1; k <= divisions; k++) {
        const time = k === divisions ? end : start + ((end - start) * k) / divisions;
        const next = heading(this.at(time, rotating), this.location);
        turn += angleDelta(previous, next);
        previous = next;
        times.push(time);
        turns.push(turn);
      }
    }
    return { times, turns };
  }

  private at(seconds: number, channels = this.channels): Affine3D {
    for (const { node, channel } of channels) this.sampler.sample(node, channel, seconds);
    for (const node of this.chain) node.compose();
    return this.root.global;
  }

  private turn(seconds: number, m: Affine3D): number {
    if (!this.policy.yaw) return 0;
    let lo = 0;
    let hi = this.yaw.times.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.yaw.times[mid]! <= seconds) lo = mid;
      else hi = mid;
    }
    const turn = this.yaw.turns[lo]!;
    return turn + angleDelta(this.initialYaw + turn, heading(m, this.location));
  }

  strip(pose: PoseHierarchy): void {
    const node = pose.byIndex.get(this.root.index)!;
    for (const at of this.chain) pose.byIndex.get(at.index)!.compose();
    const matrix = node.global;
    stripRoot(matrix, this.initial, this.policy, this.location, this.initialYaw);
    if (node.parent)
      affine3D.multiply(matrix, affine3D.invert(this.scratch, node.parent.global), matrix);
    Object.assign(node.local, affine3D.decompose(matrix));
  }

  measure(length: number, loop: LoopMode, from: number, delta: number): ModelDisplacement {
    const out = this.delta;
    out.x = out.y = out.z = out.yaw = 0;
    const { x, y, z } = this.policy;
    const forward = delta > 0;
    const to = loop === "none" ? v2.clamp(from + delta, 0, length) : from + delta;
    let time = from;
    while (time !== to) {
      const pass = forward ? Math.floor(time / length) : Math.ceil(time / length) - 1;
      const edge = (forward ? pass + 1 : pass) * length;
      const next = forward ? Math.min(edge, to) : Math.max(edge, to);
      const mirrored = loop === "pingPong" && (pass & 1) !== 0;
      const a = time - pass * length;
      const b = next - pass * length;
      const t0 = ((mirrored ? length - a : a) / length) * this.binding.take.duration;
      const t1 = ((mirrored ? length - b : b) / length) * this.binding.take.duration;
      const start = Object.assign(this.start, this.at(t0));
      const end = this.at(t1);
      const startTurn = this.turn(t0, start);
      const angle = out.yaw - startTurn;
      const c = detCos(angle);
      const s = detSin(angle);
      const dx = x ? end.m03 - start.m03 : 0;
      const dz = z ? end.m23 - start.m23 : 0;
      out.x += c * dx + s * dz;
      if (y) out.y += end.m13 - start.m13;
      out.z += c * dz - s * dx;
      out.yaw += this.turn(t1, end) - startTurn;
      time = next;
    }
    return out;
  }
}

/** Apply the playback extraction convention to an evaluated model-space transform. */
export function stripRoot(
  matrix: Affine3D,
  initial: Affine3D,
  { x, y, z, yaw }: NonNullable<ModelBindingData["rootMotion"]>,
  location: string,
  initialYaw = yaw ? heading(initial, location) : 0,
) {
  if (yaw) {
    const angle = initialYaw - heading(matrix, location);
    const c = detCos(angle);
    const s = detSin(angle);
    const { m00, m01, m02, m20, m21, m22 } = matrix;
    matrix.m00 = c * m00 + s * m20;
    matrix.m01 = c * m01 + s * m21;
    matrix.m02 = c * m02 + s * m22;
    matrix.m20 = c * m20 - s * m00;
    matrix.m21 = c * m21 - s * m01;
    matrix.m22 = c * m22 - s * m02;
  }
  if (x) matrix.m03 = initial.m03;
  if (y) matrix.m13 = initial.m13;
  if (z) matrix.m23 = initial.m23;
}
