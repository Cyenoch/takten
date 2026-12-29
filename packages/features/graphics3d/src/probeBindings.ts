import {
  LightProbeView3D,
  lightProbeLimits,
  type LightProbeData3D,
  type LightProbePlacement3D,
} from "./probes";
import { probeDepthMax, probeFaceTolerance, probePlaneStart, probeRows } from "./probesData";

/** One count row, then inverse basis, normal basis, size/intensity and grid/offset. */
export const volumeRows = 8;
export const probeViewRows = 1 + volumeRows * lightProbeLimits.high;
// The largest page (8 × 4096 probes) fits in a single 2048² WebGL2 texture.
export const probeWidth = 2048;

// Pick the same four-metre cell as the float32 model translation on the GPU.
// A cell-centred offset retains sub-micrometre precision at ordinary scene scales.
function probeCell(value: number) {
  return Math.floor(Math.fround(value) * 0.25);
}

export function probeResidual(value: number) {
  return Math.fround(value - probeCell(value) * 4 - 2);
}

interface Page<T> {
  readonly offsets: Map<LightProbeData3D, number>;
  readonly resource: T;
  used: boolean;
}

function placement(out: Float32Array, at: number, volume: LightProbePlacement3D, offset: number) {
  const { data, intensity, inverse, matrix } = volume;
  // Keep both parts of the world origin in the basis rows. Subtracting two
  // independently rounded view positions can flip a thin wall at normal zoom.
  out[at] = inverse.m00;
  out[at + 1] = inverse.m01;
  out[at + 2] = inverse.m02;
  out[at + 3] = probeCell(matrix.m03);
  out[at + 4] = inverse.m10;
  out[at + 5] = inverse.m11;
  out[at + 6] = inverse.m12;
  out[at + 7] = probeCell(matrix.m13);
  out[at + 8] = inverse.m20;
  out[at + 9] = inverse.m21;
  out[at + 10] = inverse.m22;
  out[at + 11] = probeCell(matrix.m23);
  // Pull the shading normal back by Mᵀ, including reflections, nonuniform scale and shear.
  out[at + 12] = matrix.m00;
  out[at + 13] = matrix.m10;
  out[at + 14] = matrix.m20;
  out[at + 15] = probeResidual(matrix.m03);
  out[at + 16] = matrix.m01;
  out[at + 17] = matrix.m11;
  out[at + 18] = matrix.m21;
  out[at + 19] = probeResidual(matrix.m13);
  out[at + 20] = matrix.m02;
  out[at + 21] = matrix.m12;
  out[at + 22] = matrix.m22;
  out[at + 23] = probeResidual(matrix.m23);
  out[at + 24] = data.size.x;
  out[at + 25] = data.size.y;
  out[at + 26] = data.size.z;
  out[at + 27] = intensity;
  out[at + 28] = data.resolution.x;
  out[at + 29] = data.resolution.y;
  out[at + 30] = data.resolution.z;
  out[at + 31] = offset;
}

/** Immutable pages are shared across cameras. Only their small placement tables change per view. */
export class ProbeBindings<T> {
  readonly selection = new LightProbeView3D();
  readonly table = new Float32Array(probeViewRows * 4);
  private readonly pages = new Set<Page<T>>();
  private readonly sources: LightProbeData3D[] = [];

  constructor(
    private readonly upload: (data: Float32Array) => T,
    private readonly release: (page: T) => void,
  ) {}

  beginFrame() {
    this.sources.length = 0;
    for (const page of this.pages) {
      if (!page.used) {
        this.release(page.resource);
        this.pages.delete(page);
      } else page.used = false;
    }
    // With no refreshed camera, collect() never replaces the last view's source references.
    if (!this.pages.size) this.selection.clear();
  }

  *resources() {
    for (const page of this.pages) yield page.resource;
  }

  bind() {
    const {
      sources,
      table,
      selection: { volumes },
    } = this;
    sources.length = 0;
    for (const volume of volumes) if (!sources.includes(volume.data)) sources.push(volume.data);
    const page = this.resident() ?? this.create();
    page.used = true;
    table[0] = volumes.length;
    for (let i = 0; i < volumes.length; i++) {
      const volume = volumes[i]!;
      placement(table, 4 + i * volumeRows * 4, volume, page.offsets.get(volume.data)!);
    }
    sources.length = 0;
    return page.resource;
  }

  private resident() {
    for (const page of this.pages) {
      if (page.offsets.size !== this.sources.length) continue;
      let match = true;
      for (const source of this.sources) {
        if (!page.offsets.has(source)) {
          match = false;
          break;
        }
      }
      if (match) return page;
    }
    return undefined;
  }

  private create() {
    const offsets = new Map<LightProbeData3D, number>();
    let length = 0;
    for (const source of this.sources) {
      offsets.set(source, length / 4);
      length += source.data.length;
    }
    let data: Float32Array;
    if (offsets.size === 1) data = this.selection.volumes[0]!.data.data;
    else {
      data = new Float32Array(length);
      for (const [source, offset] of offsets) data.set(source.data, offset * 4);
    }
    const page = { offsets, resource: this.upload(data), used: true };
    this.pages.add(page);
    return page;
  }

  dispose() {
    for (const page of this.pages) this.release(page.resource);
    this.pages.clear();
    this.selection.clear();
    this.sources.length = 0;
  }
}

// Budget eight float32 roundings for the instance transform, interpolation
// and subtraction. The error scales with the interpolated offset, not view depth.
export const probeOffsetError = 8 * 2 ** -24;

/** The browser fetches exact texels. Native wgpu addresses an immutable storage buffer. */
export function probeSamplingWGSL(source: "texture" | "storage") {
  const input = source === "texture" ? "field: texture_2d<f32>, " : "";
  const load = source === "texture" ? "tkProbeRead(field, " : "tkProbeRead(";
  const read =
    source === "texture"
      ? `textureLoad(field, vec2u(i % ${probeWidth}u, i / ${probeWidth}u), 0)`
      : "tkProbeData[i]";
  return /* wgsl */ `
fn tkProbeSample(${input}point: vec3f, n: vec3f, geometric: vec3f, error: vec3f, box: vec4f, grid: vec4f) -> vec3f {
  let g = (point / box.xyz + 0.5) * grid.xyz - 0.5;
  let p = clamp(g, vec3f(0), grid.xyz - 1.0);
  let start = vec3u(p);
  let cells = vec3u(grid.xyz);
  let contact = geometric * grid.xyz / box.xyz;
  let margin = error * grid.xyz / box.xyz;
  var total = 0.0;
  var s0 = vec4f(0);
  var s1 = vec4f(0);
  var s2 = vec4f(0);
  var s3 = vec4f(0);
  var s4 = vec4f(0);
  var s5 = vec4f(0);
  var s6 = vec3f(0);
  for (var i = 0u; i < 8u; i++) {
    let cell = start + vec3u(i & 1u, (i >> 1u) & 1u, i >> 2u);
    let weights = 1.0 - abs(vec3f(cell) - p);
    let w = weights.x * weights.y * weights.z;
    if (w <= 0.0) { continue; }
    let address = cell.x + cells.x * (cell.y + cells.y * cell.z);
    let base = u32(grid.w) + address * ${probeRows}u;
    let last = ${load}base + 6u);
    if (last.w == 0.0) { continue; }
    // The true displacement checks separation even beyond the outer probe centres.
    let d = g - vec3f(cell);
    let bin = tkProbeBin(d);
    let plane = ${load}base + 7u + bin.x);
    if (plane.w >= 0.0) {
      if (!tkProbeSide(plane, d, contact, margin)) { continue; }
    } else if (plane.x < 0.0) {
      // Each subcell stores a depth, a shared plane index, or clear space.
      let word = u32(-plane[bin.y >> 2u] - 1.0);
      let depth = (word >> (6u * (bin.y & 3u))) & 63u;
      if (depth <= ${probeDepthMax}u) {
        let major = max(abs(d.x), max(abs(d.y), abs(d.z)));
        if (major > f32(depth) / ${probeDepthMax}.0) { continue; }
      } else if (depth != 63u) {
        let row = base + ${probePlaneStart - probeDepthMax - 1}u + depth;
        if (!tkProbeSide(${load}row), d, contact, margin)) { continue; }
      }
    } else {
      let holes = u32(-plane.w - 1.0);
      var covered = (holes & (1u << bin.y)) == 0u;
      if (plane.z < 0.0) {
        // The finite edge belongs to X. A distinct Y still occludes behind it.
        let a = abs(d);
        let side = max(select(a.x, a.y, bin.x < 32u), select(a.y, a.z, bin.x < 64u));
        covered = covered && side >= -plane.z * max(a.x, max(a.y, a.z));
      }
      if (covered && !tkProbeSide(${load}base + u32(plane.x)), d, contact, margin)) { continue; }
      if ((covered || plane.z < 0.0) && plane.y != plane.x &&
          !tkProbeSide(${load}base + u32(plane.y)), d, contact, margin)) { continue; }
      if (covered && plane.z > 0.0 &&
          !tkProbeSide(${load}base + u32(plane.z)), d, contact, margin)) { continue; }
    }
    total += w;
    s0 += ${load}base) * w;
    s1 += ${load}base + 1u) * w;
    s2 += ${load}base + 2u) * w;
    s3 += ${load}base + 3u) * w;
    s4 += ${load}base + 4u) * w;
    s5 += ${load}base + 5u) * w;
    s6 += last.xyz * w;
  }
  if (total <= 0.0) { return vec3f(0); }
  let linear = s0.xyz + vec3f(s0.w, s1.xy) * n.y + vec3f(s1.zw, s2.x) * n.z + s2.yzw * n.x;
  let quadratic = s3.xyz * (n.x * n.y) + vec3f(s3.w, s4.xy) * (n.y * n.z)
    + vec3f(s4.zw, s5.x) * (3.0 * n.z * n.z - 1.0) + s5.yzw * (n.x * n.z)
    + s6 * (n.x * n.x - n.y * n.y);
  return max((linear + quadratic) / total, vec3f(0)) * box.w;
}

fn tkProbeRead(${input}i: u32) -> vec4f {
  return ${read};
}

fn tkProbeSide(plane: vec4f, d: vec3f, contact: vec3f, margin: vec3f) -> bool {
  let distanceToPlane = dot(plane.xyz, d) - plane.w;
  let epsilon = max(1e-5, dot(abs(plane.xyz), margin));
  return distanceToPlane < -epsilon || (distanceToPlane <= epsilon && dot(plane.xyz, contact) < 0.0);
}

fn tkProbeBin(d: vec3f) -> vec2u {
  let a = abs(d);
  let largest = max(a.x, max(a.y, a.z));
  let boundary = largest * ${1 - probeFaceTolerance};
  var axis = a.z;
  var face = select(4u, 5u, d.z < 0.0);
  var uv = d.xy;
  if (a.x >= boundary) {
    axis = a.x;
    face = select(0u, 1u, d.x < 0.0);
    uv = d.yz;
  } else if (a.y >= boundary) {
    axis = a.y;
    face = select(2u, 3u, d.y < 0.0);
    uv = d.xz;
  }
  let bin = vec2u(clamp(uv * (8.0 / max(axis, 1e-8)) + 8.0, vec2f(0), vec2f(15)));
  let row = face * 16u + (bin.y >> 2u) * 4u + (bin.x >> 2u);
  return vec2u(row, (bin.x & 3u) + 4u * (bin.y & 3u));
}`;
}
