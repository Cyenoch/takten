import { ColorUtils } from "@gltf-transform/core";
import { affine3D } from "@takten/math";
import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  Matrix3,
  Vector3,
  type Ray,
  type Intersection,
  type Triangle,
} from "three";
import { MeshBVH } from "three-mesh-bvh";
import type { LightProbeSurface3D, LightProbeTexture3D, ProbeColor } from "./probeSurfaces";

type RGB = readonly [number, number, number];

export function linearColor(value: ProbeColor, where: string): RGB {
  if (typeof value !== "number") {
    if (value.length === 3 && value.every((v) => v >= 0 && v <= 1)) return value;
  } else if (Number.isInteger(value) && value >= 0 && value <= 0xffffff) {
    return ColorUtils.hexToFactor(value, [0, 0, 0]);
  }
  throw new Error(where + ": expected a 24-bit sRGB color or three linear color factors");
}

function checkAttribute(values: Float32Array | undefined, count: number, where: string) {
  if (values && (values.length !== count || !values.every(Number.isFinite)))
    throw new Error(where + ": expected " + count + " finite values");
}

function checkMap(map: LightProbeTexture3D | undefined, vertices: number, where: string) {
  if (!map) return;
  if (!(
    Number.isInteger(map.width) &&
    map.width > 0 &&
    Number.isInteger(map.height) &&
    map.height > 0 &&
    map.pixels.length === 4 * map.width * map.height
  ))
    throw new Error(where + ": expected a rectangular RGBA8 image");
  checkAttribute(map.uv, vertices * 2, where + ".uv");
}

// Match the vertex stage before interpolation. A model can share its source
// attributes across instances with different nonuniform and reflected bases.
function directions(values: Float32Array, stride: number, matrix: Matrix3) {
  const result = new Float32Array(values.length);
  const direction = new Vector3();
  for (let i = 0; i < values.length; i += stride) {
    direction.fromArray(values, i).applyMatrix3(matrix).normalize().toArray(result, i);
    if (stride === 4) result[i + 3] = values[i + 3]!;
  }
  return result;
}

function prepare(surface: LightProbeSurface3D, index: number, first: number) {
  const where = "light probe surfaces[" + index + "]";
  const {
    world: m,
    positions,
    indices,
    colors,
    normals,
    tangents,
    opacity = 1,
    alphaCutoff = 0.5,
    metalness = 0,
    emissiveIntensity = 1,
  } = surface;
  if (positions.length % 3 || indices.length % 3)
    throw new Error(where + ": expected XYZ triangle geometry");
  const vertices = positions.length / 3;
  if (colors && (colors.length !== vertices * 4 || !colors.every((v) => v >= 0 && v <= 1)))
    throw new Error(where + ".colors: expected linear RGBA fractions per vertex");
  checkAttribute(normals, vertices * 3, where + ".normals");
  checkAttribute(tangents, vertices * 4, where + ".tangents");
  for (const field of ["texture", "metalnessMap", "emissiveMap", "normalMap"] as const)
    checkMap(surface[field], vertices, where + "." + field);
  for (const [key, value] of Object.entries({ opacity, metalness })) {
    if (!(value >= 0 && value <= 1)) throw new Error(where + "." + key + ": expected a fraction");
  }
  if (!(Number.isFinite(alphaCutoff) && alphaCutoff >= 0))
    throw new Error(where + ".alphaCutoff: expected a finite nonnegative threshold");
  if (!(Number.isFinite(emissiveIntensity) && emissiveIntensity >= 0))
    throw new Error(where + ".emissiveIntensity: expected a finite nonnegative intensity");
  if (!Number.isFinite(surface.normalScale ?? 1))
    throw new Error(where + ".normalScale: expected a finite scalar");
  const matrix = new Matrix3().set(m.m00, m.m01, m.m02, m.m10, m.m11, m.m12, m.m20, m.m21, m.m22);
  let determinant;
  try {
    determinant = affine3D.determinant(m);
  } catch (cause) {
    throw new Error(where + ".world: singular transform", { cause });
  }
  return {
    surface,
    first,
    matrix,
    mirrored: determinant < 0,
    castShadow: surface.castShadow ?? surface.alphaMode !== "blend",
    normals: normals && directions(normals, 3, matrix.clone().invert().transpose()),
    tangents: tangents && surface.normalMap && directions(tangents, 4, matrix),
    color: linearColor(surface.color ?? 0xffffff, where + ".color"),
    emissive: linearColor(surface.emissive ?? 0, where + ".emissive"),
  };
}

type Prepared = ReturnType<typeof prepare>;
type Wrap = LightProbeTexture3D["wrapU"];

function texel(i: number, size: number, mode: Wrap) {
  if (mode === "repeat") return i - size * Math.floor(i / size);
  if (mode === "mirror") {
    const j = i - 2 * size * Math.floor(i / (2 * size));
    return j < size ? j : 2 * size - 1 - j;
  }
  return Math.max(0, Math.min(size - 1, i));
}

const srgb = Float32Array.from({ length: 256 }, (_, i) => ColorUtils.hexToFactor(i, [0, 0, 0])[2]!);

function channel(map: LightProbeTexture3D, x: number, y: number, channel: number, color: boolean) {
  const offset = texel(x, map.width, map.wrapU) + map.width * texel(y, map.height, map.wrapV);
  const byte = map.pixels[4 * offset + channel]!;
  return color ? srgb[byte]! : byte / 255;
}

function bilinear(map: LightProbeTexture3D, u: number, v: number, k: number, color: boolean) {
  const x = u * map.width - 0.5,
    y = v * map.height - 0.5;
  if (map.nearest) return channel(map, Math.floor(x + 0.5), Math.floor(y + 0.5), k, color);
  const left = Math.floor(x),
    top = Math.floor(y);
  const s = x - left,
    t = y - top;
  const upper =
    channel(map, left, top, k, color) * (1 - s) + channel(map, left + 1, top, k, color) * s;
  const lower =
    channel(map, left, top + 1, k, color) * (1 - s) + channel(map, left + 1, top + 1, k, color) * s;
  return upper * (1 - t) + lower * t;
}

// Bound the number of visits by a single texture period, even for repeated UVs.
function texelSpan(lo: number, hi: number, size: number, mode: Wrap) {
  if (!mode || mode === "clamp")
    return { start: Math.max(0, Math.min(1, lo)) * size, end: Math.max(0, Math.min(1, hi)) * size };
  const period = mode === "repeat" ? 1 : 2;
  if (hi - lo >= period) return { start: 0, end: size };
  const base = period * Math.floor(lo / period);
  return { start: (lo - base) * size, end: (hi - base) * size };
}

/** Match float32 texture × vertex, then material opacity. Equality covers the fragment. */
export function maskPasses(surface: LightProbeSurface3D, vertex: number, texture = 1) {
  const sampled = Math.fround(Math.fround(texture) * Math.fround(vertex));
  const alpha = Math.fround(sampled * Math.fround(surface.opacity ?? 1));
  return alpha >= Math.fround(surface.alphaCutoff ?? 0.5);
}

// Over a rectangular footprint a bilinear maximum occurs at a boundary or a texel
// centre. A nearest sample changes only at an integer pixel boundary.
export function coveredTexels(
  surface: LightProbeSurface3D,
  left: number,
  top: number,
  right: number,
  bottom: number,
  vertex: number,
) {
  if (!maskPasses(surface, vertex)) return false;
  const map = surface.texture;
  if (!map) return true;
  const u = texelSpan(left, right, map.width, map.wrapU);
  const v = texelSpan(top, bottom, map.height, map.wrapV);
  const pad = map.nearest ? 0 : 0.5;
  const x0 = Math.floor(u.start - pad),
    y0 = Math.floor(v.start - pad);
  const x1 = Math.max(x0, Math.ceil(u.end + pad) - 1);
  const y1 = Math.max(y0, Math.ceil(v.end + pad) - 1);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      if (map.nearest || (x > x0 && x < x1 && y > y0 && y < y1)) {
        if (maskPasses(surface, vertex, channel(map, x, y, 3, false))) return true;
        continue;
      }
      const s = Math.max(u.start, Math.min(u.end, x + 0.5)) / map.width;
      const t = Math.max(v.start, Math.min(v.end, y + 0.5)) / map.height;
      if (maskPasses(surface, vertex, bilinear(map, s, t, 3, false))) return true;
    }
  }
  return false;
}

/** One ray's current intersection. A subsequent trace overwrites this scratch record. */
class ProbeHit {
  material!: Prepared;
  intersection!: Intersection;
  private a = 0;
  private b = 0;
  private c = 0;
  opacity = 1;
  blocks = false;
  back = false;
  readonly normal = new Vector3();
  private readonly tangent = new Vector3();
  private readonly bitangent = new Vector3();
  private readonly firstEdge = new Vector3();
  private readonly secondEdge = new Vector3();

  set(material: Prepared, hit: Intersection, ray: Ray) {
    this.material = material;
    this.intersection = hit;
    const face = hit.face!;
    this.a = face.a - material.first;
    this.b = face.b - material.first;
    this.c = face.c - material.first;
    this.back = face.normal.dot(ray.direction) > 0;
    const { surface } = material;
    let coverage = 1;
    if (surface.alphaMode === "mask" || surface.alphaMode === "blend") {
      const vertex = this.vertexColor(3);
      const texture = this.sample(surface.texture, 3, false);
      coverage =
        surface.alphaMode === "mask"
          ? Number(maskPasses(surface, vertex, texture))
          : (surface.opacity ?? 1) * vertex * texture;
    }
    this.opacity = !this.back || surface.doubleSided ? coverage : 0;
    // The depth pass clips masks only. An explicitly shadow-casting blended sheet
    // blocks the entire face even when its visible color has zero alpha.
    this.blocks = material.castShadow && (surface.alphaMode !== "mask" || coverage > 0);
  }

  private interpolate(values: Float32Array, stride: number, channel: number) {
    const w = this.intersection.barycoord!;
    // The difference form preserves constant attributes exactly at the mask threshold.
    const a = values[this.a * stride + channel]!;
    return (
      a +
      w.y * (values[this.b * stride + channel]! - a) +
      w.z * (values[this.c * stride + channel]! - a)
    );
  }

  private vertexColor(k: number) {
    const { colors } = this.material.surface;
    return colors ? this.interpolate(colors, 4, k) : 1;
  }

  private sample(map: LightProbeTexture3D | undefined, k: number, color: boolean) {
    if (!map) return 1;
    const u = this.interpolate(map.uv, 2, 0),
      v = this.interpolate(map.uv, 2, 1);
    return bilinear(map, u, v, k, color);
  }

  private normalAtHit() {
    const { surface, normals, tangents, matrix } = this.material;
    const { normalMap, normalScale = 1 } = surface;
    const n = this.normal;
    if (normals)
      n.set(
        this.interpolate(normals, 3, 0),
        this.interpolate(normals, 3, 1),
        this.interpolate(normals, 3, 2),
      ).normalize();
    if (!normals || !n.lengthSq()) n.copy(this.intersection.face!.normal);
    if (!normalMap) {
      if (this.back) n.negate();
      return;
    }
    const t = this.tangent,
      b = this.bitangent;
    if (tangents) {
      t.set(
        this.interpolate(tangents, 4, 0),
        this.interpolate(tangents, 4, 1),
        this.interpolate(tangents, 4, 2),
      ).normalize();
      b.crossVectors(n, t)
        .normalize()
        .multiplyScalar(Math.sign(this.interpolate(tangents, 4, 3)));
    } else {
      // The same cotangent frame as the fragment shaders, using triangle derivatives.
      // Both axes use one scale. GLTFLoader flips map Y when generating the frame.
      const { uv } = normalMap;
      const du1 = uv[2 * this.b]! - uv[2 * this.a]!,
        dv1 = uv[2 * this.b + 1]! - uv[2 * this.a + 1]!;
      const du2 = uv[2 * this.c]! - uv[2 * this.a]!,
        dv2 = uv[2 * this.c + 1]! - uv[2 * this.a + 1]!;
      const p = surface.positions;
      const a = t.fromArray(p, this.a * 3);
      const first = this.firstEdge
        .fromArray(p, this.c * 3)
        .sub(a)
        .applyMatrix3(matrix)
        .cross(n);
      const second = this.secondEdge
        .fromArray(p, this.b * 3)
        .sub(a)
        .applyMatrix3(matrix)
        .cross(n)
        .negate();
      t.copy(first).multiplyScalar(du1).addScaledVector(second, du2);
      b.copy(first).multiplyScalar(dv1).addScaledVector(second, dv2);
      const scale = Math.max(t.length(), b.length());
      if (scale) {
        t.divideScalar(scale);
        b.divideScalar(-scale);
      }
    }
    const x = this.sample(normalMap, 0, false) * 2 - 1;
    const y = this.sample(normalMap, 1, false) * 2 - 1;
    const z = this.sample(normalMap, 2, false) * 2 - 1;
    n.multiplyScalar(z)
      .addScaledVector(t, x * normalScale)
      .addScaledVector(b, y * normalScale)
      .normalize();
    if (this.back) n.negate();
  }

  /** Store reflected fraction and radiance separately so a relight needs no new primary rays. */
  capture(target: Float32Array, offset: number, throughput: number) {
    this.normalAtHit();
    const { surface, color, emissive } = this.material;
    const metalness = (surface.metalness ?? 0) * this.sample(surface.metalnessMap, 2, false);
    const diffuse = surface.unlit ? 0 : (throughput * (1 - metalness)) / Math.PI;
    const emission = throughput * (surface.emissiveIntensity ?? 1);
    const geometric = this.intersection.face!.normal;
    this.normal.toArray(target, offset);
    geometric.toArray(target, offset + 3);
    if (this.back) for (let i = 3; i < 6; i++) target[offset + i]! *= -1;
    for (let i = 0; i < 3; i++) {
      target[offset + 6 + i] =
        diffuse * color[i]! * this.vertexColor(i) * this.sample(surface.texture, i, true);
      target[offset + 9 + i] = emission * emissive[i]! * this.sample(surface.emissiveMap, i, true);
    }
  }
}

/** A single, non-mutating tree in volume space. Indirect indexing preserves original material ownership. */
export class ProbeScene {
  private readonly tree: MeshBVH | undefined;
  private readonly materials: Prepared[] = [];
  private readonly owners: Uint32Array;
  private readonly hit = new ProbeHit();

  constructor(surfaces: readonly LightProbeSurface3D[]) {
    let vertices = 0,
      elements = 0;
    for (const [i, surface] of surfaces.entries()) {
      this.materials.push(prepare(surface, i, vertices));
      vertices += surface.positions.length / 3;
      elements += surface.indices.length;
    }
    this.owners = new Uint32Array(elements / 3);
    if (!elements) return;
    const positions = new Float64Array(vertices * 3);
    const indices = new Uint32Array(elements);
    const point = { x: 0, y: 0, z: 0 };
    let cursor = 0;
    for (const [id, { surface, first, mirrored }] of this.materials.entries()) {
      const p = surface.positions;
      for (let j = 0; j < p.length; j += 3) {
        point.x = p[j]!;
        point.y = p[j + 1]!;
        point.z = p[j + 2]!;
        affine3D.transformPoint(point, surface.world, point);
        if (!Number.isFinite(point.x + point.y + point.z))
          throw new Error("light probe surfaces[" + id + "]: non-finite vertex " + j / 3);
        positions[first * 3 + j] = point.x;
        positions[first * 3 + j + 1] = point.y;
        positions[first * 3 + j + 2] = point.z;
      }
      for (let j = 0; j < surface.indices.length; j += 3) {
        const a = surface.indices[j]!,
          b = surface.indices[j + 1]!,
          c = surface.indices[j + 2]!;
        if (Math.max(a, b, c) >= p.length / 3)
          throw new Error("light probe surfaces[" + id + "]: invalid triangle " + j / 3);
        this.owners[cursor / 3] = id;
        indices[cursor++] = first + a;
        indices[cursor++] = first + (mirrored ? c : b);
        indices[cursor++] = first + (mirrored ? b : c);
      }
    }
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new BufferAttribute(positions, 3));
    geometry.setIndex(new BufferAttribute(indices, 1));
    this.tree = new MeshBVH(geometry, { indirect: true });
  }

  /** A trilinear corner can only influence receivers within one cell in each direction. */
  blockers(
    origin: Vector3,
    cell: Vector3,
    visit: (
      triangle: Triangle,
      mask: LightProbeSurface3D | undefined,
      a: number,
      b: number,
      c: number,
    ) => void,
  ) {
    if (!this.tree) return;
    const bounds = new Box3(origin.clone().sub(cell), origin.clone().add(cell));
    const indices = this.tree.geometry.getIndex()!;
    this.tree.shapecast({
      intersectsBounds: (box) => bounds.intersectsBox(box),
      intersectsTriangle: (triangle, index) => {
        const { castShadow, surface, first } = this.materials[this.owners[index]!]!;
        if (!castShadow || !bounds.intersectsTriangle(triangle)) return;
        const offset = index * 3;
        visit(
          triangle,
          surface.alphaMode === "mask" ? surface : undefined,
          indices.getX(offset) - first,
          indices.getX(offset + 1) - first,
          indices.getX(offset + 2) - first,
        );
      },
    });
  }

  private at(ray: Ray, hit: Intersection) {
    this.hit.set(this.materials[this.owners[hit.faceIndex!]!]!, hit, ray);
    return this.hit;
  }

  trace(
    ray: Ray,
    near = 0,
    far = Infinity,
    mode: "shadow" | "surface" = "shadow",
  ): ProbeHit | undefined {
    if (!this.tree || near > far) return;
    const first = this.tree.raycastFirst(ray, DoubleSide, near, far);
    if (!first) return;
    const sample = this.at(ray, first);
    if (sample.blocks || (mode === "surface" && sample.opacity === 1)) return sample;

    // A cutout can coincide exactly with a backing wall. Look at all candidates
    // only on transparent paths so advancing past a decal cannot skip its wall.
    let best: Intersection | undefined;
    for (const candidate of this.tree.raycast(ray, DoubleSide, near, far)) {
      if (best && candidate.distance > best.distance) continue;
      const hit = this.at(ray, candidate);
      if (
        hit.blocks ||
        (mode === "surface" && hit.opacity > 0 && (!best || candidate.distance < best.distance))
      )
        best = candidate;
    }
    return best && this.at(ray, best);
  }

  transmission(ray: Ray, far: number) {
    return this.trace(ray, 1e-6, far) ? 0 : 1;
  }
}

// Step just beyond a transparent intersection, including a shared triangle edge.
export function beyond(distance: number) {
  return distance + 1e-9 * Math.max(1, distance);
}
