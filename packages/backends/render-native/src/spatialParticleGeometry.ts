import type { ParticleBinding3D, ParticleRows3D, RibbonPoint3D } from "@takten/graphics3d";
import type { Affine3D, Vec3 } from "@takten/math";
import type { View3D } from "@takten/render";

import { linearColorChannels3D as colorChannel } from "@takten/graphics3d";
import type { NativeSpatialGpu } from "./spatialGpu";
import type { Visibility } from "./spatialVisibility";

export function scalar(rows: ParticleRows3D, row: number, key: number | string) {
  const value = typeof key === "number" ? key : rows.value(key, row);
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Error(`[render-native] Expected finite scalar ${key} at particle row ${row}`);
  return value;
}

export function vector(rows: ParticleRows3D, row: number, key: string) {
  const value = rows.value(key, row);
  if (typeof value === "number")
    throw new Error(`[render-native] Expected vector ${key} at particle row ${row}`);
  return value;
}

type Ribbon = Extract<ParticleBinding3D, { kind: "strip" | "ribbon" }>;

function section(binding: Ribbon, row: number): RibbonPoint3D {
  if (binding.kind === "strip") return binding.points[row]!;
  const { particles, edge, segment, color, opacity } = binding;
  const from = particles.worldPosition(row);
  return {
    from,
    to: edge === undefined ? from : vector(particles, row, edge),
    segment: scalar(particles, row, segment ?? 0),
    color: scalar(particles, row, color ?? 0xffffff),
    opacity: scalar(particles, row, opacity ?? 1),
  };
}

function distance(a: Readonly<Vec3>, b: Readonly<Vec3>) {
  return Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2);
}

/** Find the transverse unit vector for a beam or a camera-facing trail. */
export function across(
  view: View3D,
  start: Readonly<Vec3>,
  end: Readonly<Vec3>,
  point?: Readonly<Vec3>,
) {
  const cam = view.pose;
  const perspective = point && view.projection.kind === "perspective";
  const dx = end.x - start.x,
    dy = end.y - start.y,
    dz = end.z - start.z;
  const x = perspective ? cam.m03 - point.x : cam.m02;
  const y = perspective ? cam.m13 - point.y : cam.m12;
  const z = perspective ? cam.m23 - point.z : cam.m22;
  let ax = y * dz - z * dy,
    ay = z * dx - x * dz,
    az = x * dy - y * dx;
  let length = Math.sqrt(ax * ax + ay * ay + az * az);
  if (length < 1e-6) {
    ax = cam.m11 * dz - cam.m21 * dy;
    ay = cam.m21 * dx - cam.m01 * dz;
    az = cam.m01 * dy - cam.m11 * dx;
    length = Math.sqrt(ax * ax + ay * ay + az * az);
  }
  if (!length) return { x: cam.m00, y: cam.m10, z: cam.m20 };
  return { x: ax / length, y: ay / length, z: az / length };
}

/** One scratch buffer per renderer. dynamic() copies just the used ranges into this view. */
export class ParticleGeometry {
  private vertices = new Uint8Array(0);
  private data = new Float32Array(0);
  private indices = new Uint32Array(0);
  private written = 0;
  private elements = 0;

  begin(capacity: number) {
    if (capacity * 36 > this.vertices.length) {
      const size = Math.max(capacity, this.vertices.length / 18);
      this.vertices = new Uint8Array(size * 36);
      this.data = new Float32Array(this.vertices.buffer);
      this.indices = new Uint32Array(size * 3);
    }
    this.written = this.elements = 0;
  }

  private vertex(
    x: number,
    y: number,
    z: number,
    u: number,
    v: number,
    rgb: number,
    opacity: number,
    nx: number,
    ny: number,
    nz: number,
  ) {
    const at = this.written++ * 9;
    const { data, vertices } = this;
    data[at] = x;
    data[at + 1] = y;
    data[at + 2] = z;
    data[at + 3] = nx;
    data[at + 4] = ny;
    data[at + 5] = nz;
    data[at + 6] = u;
    data[at + 7] = v;
    const color = (at + 8) * 4;
    vertices[color] = Math.round(colorChannel[(rgb >>> 16) & 255]! * 255);
    vertices[color + 1] = Math.round(colorChannel[(rgb >>> 8) & 255]! * 255);
    vertices[color + 2] = Math.round(colorChannel[rgb & 255]! * 255);
    vertices[color + 3] = Math.round(Math.min(1, Math.max(0, opacity)) * 255);
  }

  private join(start: number) {
    const { indices } = this;
    indices[this.elements++] = start;
    indices[this.elements++] = start + 1;
    indices[this.elements++] = start + 2;
    indices[this.elements++] = start + 2;
    indices[this.elements++] = start + 1;
    indices[this.elements++] = start + 3;
  }

  quad(m: Readonly<Affine3D>, rgb: number, opacity: number, frame?: number) {
    this.join(this.written);
    for (let i = 0; i < 4; i++) {
      const u = i & 1,
        v = i >>> 1;
      const x = u - 0.5,
        y = v - 0.5;
      this.vertex(
        m.m03 + m.m00 * x + m.m01 * y,
        m.m13 + m.m10 * x + m.m11 * y,
        m.m23 + m.m20 * x + m.m21 * y,
        // Sheet quads supply a fractional frame and a corner in the two UV words.
        frame ?? u,
        frame === undefined ? v : i,
        rgb,
        opacity,
        m.m02,
        m.m12,
        m.m22,
      );
    }
  }

  ribbon(binding: Ribbon, view: View3D, start: number, end: number) {
    this.begin(2 * (end - start));
    // Fit U to the distance along each continuous run. A segment change never bridges trails.
    const points: RibbonPoint3D[] = [];
    const widths: number[] = [];
    const offsets: number[] = [];
    let total = 0;
    const finish = () => {
      if (total > 0) {
        for (let i = 0; i < points.length; i++) {
          const { from, to, color, opacity } = points[i]!;
          const u = offsets[i]! / total;
          if (i) this.join(this.written - 2);
          let a = from,
            b = to;
          if (binding.width !== undefined) {
            const prev = points[Math.max(0, i - 1)]!.from;
            const next = points[Math.min(i + 1, points.length - 1)]!.from;
            const axis = across(view, distance(prev, next) ? prev : from, next, from);
            const w = widths[i]! * 0.5;
            a = { x: from.x + axis.x * w, y: from.y + axis.y * w, z: from.z + axis.z * w };
            b = { x: from.x - axis.x * w, y: from.y - axis.y * w, z: from.z - axis.z * w };
          }
          this.vertex(
            a.x,
            a.y,
            a.z,
            u,
            0,
            color,
            opacity,
            view.pose.m02,
            view.pose.m12,
            view.pose.m22,
          );
          this.vertex(
            b.x,
            b.y,
            b.z,
            u,
            1,
            color,
            opacity,
            view.pose.m02,
            view.pose.m12,
            view.pose.m22,
          );
        }
      }
      points.length = widths.length = offsets.length = total = 0;
    };
    for (let row = start; row < end; row++) {
      const point = section(binding, row);
      const previous = points.at(-1);
      if (previous) {
        const a = distance(point.from, previous.from);
        const b = distance(point.to, previous.to);
        if (
          point.segment !== previous.segment ||
          Math.max(a, b) > (binding.breakDistance ?? Infinity)
        )
          finish();
        else if (!a && !b) continue;
        else total += (a + b) * 0.5;
      }
      if (binding.width !== undefined) {
        const width =
          binding.kind === "strip" ? binding.width : scalar(binding.particles, row, binding.width);
        if (width < 0) throw new RangeError(`[render-native] Negative ribbon width at row ${row}`);
        widths.push(width);
      }
      points.push(point);
      offsets.push(total);
    }
    finish();
  }

  upload(gpu: NativeSpatialGpu, projection: Visibility) {
    if (!this.elements) return;
    let minX = Infinity,
      minY = Infinity,
      minZ = Infinity;
    let maxX = -Infinity,
      maxY = -Infinity,
      maxZ = -Infinity;
    const { data } = this;
    for (let i = 0; i < this.written * 9; i += 9) {
      minX = Math.min(minX, data[i]!);
      maxX = Math.max(maxX, data[i]!);
      minY = Math.min(minY, data[i + 1]!);
      maxY = Math.max(maxY, data[i + 1]!);
      minZ = Math.min(minZ, data[i + 2]!);
      maxZ = Math.max(maxZ, data[i + 2]!);
    }
    if (
      !projection.visible({
        x: (minX + maxX) / 2,
        y: (minY + maxY) / 2,
        z: (minZ + maxZ) / 2,
        dx: (maxX - minX) / 2,
        dy: (maxY - minY) / 2,
        dz: (maxZ - minZ) / 2,
      })
    )
      return;
    return gpu.dynamic(
      this.vertices.subarray(0, this.written * 36),
      this.indices.subarray(0, this.elements),
    );
  }
}
