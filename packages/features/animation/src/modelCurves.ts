import { affine3D, type Affine3D, type Pose3D, type Quaternion } from "@takten/math";
import type { ModelChannelData, ModelNodeData, ModelSceneData, ModelTransform } from "./modelData";

export const identityPose = (): Pose3D => ({
  x: 0,
  y: 0,
  z: 0,
  qx: 0,
  qy: 0,
  qz: 0,
  qw: 1,
  scaleX: 1,
  scaleY: 1,
  scaleZ: 1,
});

export function localPose({ translation, rotation, scale }: ModelTransform): Pose3D {
  return affine3D.normalizeRotation({
    x: translation[0]!,
    y: translation[1]!,
    z: translation[2]!,
    qx: rotation[0]!,
    qy: rotation[1]!,
    qz: rotation[2]!,
    qw: rotation[3]!,
    scaleX: scale[0]!,
    scaleY: scale[1]!,
    scaleZ: scale[2]!,
  });
}

export function product(out: Quaternion, a: Quaternion, b: Quaternion): void {
  const { qx: x, qy: y, qz: z, qw: w } = a;
  const { qx: i, qy: j, qz: k, qw: r } = b;
  out.qx = w * i + x * r + y * k - z * j;
  out.qy = w * j + y * r + z * i - x * k;
  out.qz = w * k + z * r + x * j - y * i;
  out.qw = w * r - x * i - y * j - z * k;
  affine3D.normalizeRotation(out);
}

export function inverse(out: Quaternion, q: Quaternion): void {
  out.qx = -q.qx;
  out.qy = -q.qy;
  out.qz = -q.qz;
  out.qw = q.qw;
}

export class PoseNode {
  readonly id: string;
  readonly index: number;
  readonly rest: Pose3D;
  readonly local: Pose3D;
  readonly global: Affine3D = affine3D.identity();
  readonly weights: number[];
  readonly restWeights: readonly number[];
  weight = 0;
  constructor(
    node: ModelNodeData,
    readonly parent: PoseNode | undefined,
  ) {
    this.id = node.id;
    this.index = node.index;
    this.rest = localPose(node);
    this.local = { ...this.rest };
    this.restWeights = node.weights ?? [];
    this.weights = [...this.restWeights];
  }
  reset(): void {
    Object.assign(this.local, this.rest);
    for (let i = 0; i < this.weights.length; i++) this.weights[i] = this.restWeights[i]!;
    this.weight = 0;
  }
  compose(): void {
    affine3D.fromTRS(this.global, this.local);
    if (this.parent) affine3D.multiply(this.global, this.parent.global, this.global);
  }
}

export class PoseHierarchy {
  readonly nodes: PoseNode[] = [];
  readonly byIndex = new Map<number, PoseNode>();
  readonly byId = new Map<string, PoseNode>();
  constructor(readonly sceneData: ModelSceneData) {
    for (const node of sceneData.nodes) {
      const entry = new PoseNode(node, this.byIndex.get(node.parent));
      this.nodes.push(entry);
      this.byIndex.set(node.index, entry);
      this.byId.set(node.id, entry);
    }
  }
  reset(): void {
    for (const node of this.nodes) node.reset();
  }
  compose(): void {
    for (const node of this.nodes) node.compose();
  }
}

function readRotation(out: Pose3D, values: ModelChannelData["values"], offset: number) {
  out.qx = values[offset]!;
  out.qy = values[offset + 1]!;
  out.qz = values[offset + 2]!;
  out.qw = values[offset + 3]!;
  affine3D.normalizeRotation(out);
}

/** Sample glTF keys directly in seconds. Tangents are derivatives per second. */
export class ChannelSampler {
  private readonly a = identityPose();
  private readonly b = identityPose();
  private readonly result: number[] = [];
  sample(node: PoseNode, channel: ModelChannelData, seconds: number): void {
    const { times, values, path, interpolation } = channel;
    let low = 0;
    let high = times.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (times[mid]! <= seconds) low = mid + 1;
      else high = mid;
    }
    const start = Math.max(0, low - 1);
    const end = interpolation === "STEP" || low === times.length ? start : low;
    const duration = times[end]! - times[start]!;
    const t = duration === 0 ? 0 : (seconds - times[start]!) / duration;
    const width = path === "weights" ? node.weights.length : path === "rotation" ? 4 : 3;
    const cubic = interpolation === "CUBICSPLINE";
    const left = (cubic ? 3 * start + 1 : start) * width;
    const right = (cubic ? 3 * end + 1 : end) * width;
    const { local } = node;
    if (path === "rotation" && !cubic) {
      readRotation(this.a, values, left);
      readRotation(this.b, values, right);
      affine3D.interpolate(this.a, this.a, this.b, t);
      local.qx = this.a.qx;
      local.qy = this.a.qy;
      local.qz = this.a.qz;
      local.qw = this.a.qw;
      return;
    }
    const result = path === "weights" ? node.weights : this.result;
    for (let i = 0; i < width; i++) {
      const a = values[left + i]!;
      const b = values[right + i]!;
      if (!cubic) result[i] = a + (b - a) * t;
      else {
        const m0 = values[left + width + i]! * duration;
        const m1 = values[right - width + i]! * duration;
        result[i] = a + t * (m0 + t * (3 * (b - a) - 2 * m0 - m1 + t * (2 * (a - b) + m0 + m1)));
      }
    }
    if (path === "translation") {
      local.x = result[0]!;
      local.y = result[1]!;
      local.z = result[2]!;
    } else if (path === "scale") {
      local.scaleX = result[0]!;
      local.scaleY = result[1]!;
      local.scaleZ = result[2]!;
    } else if (path === "rotation") readRotation(local, result, 0);
  }
}
