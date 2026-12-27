import { rayCapsuleDistance3D, type Vec3 } from "@takten/math";
import type { GeometryShape3D } from "@takten/physics3d";
import { zero } from "./native";

type Field = Extract<GeometryShape3D, { kind: "heightfield" }>;

/** First contact of a translating sphere with the two finite triangles in each crossed cell. */
export class HeightfieldSphere {
  readonly point = { x: 0, y: 0, z: 0 };
  readonly normal = { x: 0, y: 0, z: 0 };
  private readonly edgeOrigin = { x: 0, y: 0, z: 0 };
  private readonly edgeDirection = { x: 0, y: 0, z: 0 };
  private radius = 0;
  private limit = 0;
  private distance = -1;
  private separation = 0;
  private stopAtPenetration = true;

  constructor(
    private readonly field: Field,
    private readonly heights: Float32Array,
    private readonly origin: Vec3,
    private readonly direction: Vec3,
  ) {}

  cast(radius: number, metres: number, stopAtPenetration: boolean) {
    const { origin: p, direction: v, heights } = this;
    const { columns, rows, width, depth } = this.field;
    this.radius = radius;
    this.stopAtPenetration = stopAtPenetration;
    this.distance = -1;
    this.separation = Infinity;
    const limit = Math.fround(metres);
    this.limit = limit + limit * 2 ** -23;

    // Clip the swept disk to each row before finding the covered columns.
    // A diagonal cast across the map visits a strip, not its whole bounding box.
    // Normalize before scaling so both rims map exactly to 0 and the cell
    // count, including when the cell length has no exact reciprocal.
    const endZ = p.z + v.z * this.limit;
    const first = Math.max(0, Math.ceil(((Math.min(p.z, endZ) - radius) / depth + 0.5) * rows) - 1);
    const last = Math.min(
      rows - 1,
      Math.floor(((Math.max(p.z, endZ) + radius) / depth + 0.5) * rows),
    );
    const stride = rows + 1;
    for (let j = first; j <= last; j++) {
      const z0 = ((j - rows / 2) * depth) / rows;
      const z1 = ((j + 1 - rows / 2) * depth) / rows;
      let from = 0;
      let to = this.limit;
      if (v.z) {
        const a = (z0 - radius - p.z) / v.z;
        const b = (z1 + radius - p.z) / v.z;
        from = Math.max(0, Math.min(a, b));
        to = Math.min(to, Math.max(a, b));
        if (from > to) continue;
      }
      const startX = p.x + v.x * from;
      const endX = p.x + v.x * to;
      const left = Math.max(
        0,
        Math.ceil(((Math.min(startX, endX) - radius) / width + 0.5) * columns) - 1,
      );
      const right = Math.min(
        columns - 1,
        Math.floor(((Math.max(startX, endX) + radius) / width + 0.5) * columns),
      );
      const y0 = p.y + v.y * from;
      const y1 = p.y + v.y * to;
      for (let i = left; i <= right; i++) {
        const base = i * stride + j;
        const h00 = heights[base]!;
        const h01 = heights[base + 1]!;
        const h10 = heights[base + stride]!;
        const h11 = heights[base + stride + 1]!;
        if (
          Math.min(y0, y1) - radius > Math.max(h00, h01, h10, h11) ||
          Math.max(y0, y1) + radius < Math.min(h00, h01, h10, h11)
        )
          continue;
        const x0 = ((i - columns / 2) * width) / columns;
        const x1 = ((i + 1 - columns / 2) * width) / columns;
        this.triangle(x0, h00, z0, x1, h10, z1, h01);
        this.triangle(x1, h11, z1, x0, h01, z0, h10);
        if (stopAtPenetration && this.distance === 0) return 0;
      }
    }
    const travel = Math.fround(this.distance);
    return travel > limit ? -1 : travel;
  }

  // The two legs run along the local X and Z axes, reversing for the upper triangle.
  private triangle(
    x: number,
    y: number,
    z: number,
    endX: number,
    heightX: number,
    endZ: number,
    heightZ: number,
  ) {
    const { origin: p, direction: v, radius } = this;
    const dx = (heightX - y) / (endX - x);
    const dz = (heightZ - y) / (endZ - z);
    const normSq = 1 + dx * dx + dz * dz;
    const extent = radius * Math.sqrt(normSq);
    const gap = p.y - y - dx * (p.x - x) - dz * (p.z - z);
    const speed = v.y - dx * v.x - dz * v.z;
    const offset = Math.max(-extent, Math.min(extent, gap));
    let time = 0;
    if (offset !== gap) {
      if (gap * speed >= 0) return;
      time = (offset - gap) / speed;
      if (time > this.limit) return;
    }
    // The first crossing of the plane slab is also the earliest possible
    // contact with the triangle. Only a projection outside needs edge tests.
    const scale = offset / normSq;
    const px = p.x + v.x * time + dx * scale;
    const pz = p.z + v.z * time + dz * scale;
    const u = (px - x) / (endX - x);
    const w = (pz - z) / (endZ - z);
    if (u >= 0 && w >= 0 && u + w <= 1) {
      this.contact(time, px, p.y + v.y * time - scale, pz);
      return;
    }
    this.edge(x, y, z, endX, heightX, z);
    this.edge(x, y, z, x, heightZ, endZ);
    this.edge(endX, heightX, z, x, heightZ, endZ);
  }

  private edge(x: number, y: number, z: number, endX: number, endY: number, endZ: number) {
    const { origin: p, direction: v, edgeOrigin, edgeDirection, radius } = this;
    const dx = endX - x;
    const dy = endY - y;
    const dz = endZ - z;
    const lengthSq = dx * dx + dy * dy + dz * dz;
    const ox = p.x - x;
    const oy = p.y - y;
    const oz = p.z - z;
    const along = ox * dx + oy * dy + oz * dz;
    const speed = v.x * dx + v.y * dy + v.z * dz;
    // Express the ray in an orthonormal frame with Y along the finite
    // edge. Every heightfield edge has a nonzero horizontal projection.
    const length = Math.sqrt(lengthSq);
    const horizontal = Math.sqrt(dx * dx + dz * dz);
    edgeOrigin.x = (ox * dz - oz * dx) / horizontal;
    edgeOrigin.y = along / length - length / 2;
    edgeOrigin.z = (((ox * dx + oz * dz) * dy) / horizontal - oy * horizontal) / length;
    edgeDirection.x = (v.x * dz - v.z * dx) / horizontal;
    edgeDirection.y = speed / length;
    edgeDirection.z = (((v.x * dx + v.z * dz) * dy) / horizontal - v.y * horizontal) / length;
    const time = rayCapsuleDistance3D(
      edgeOrigin,
      edgeDirection,
      this.limit,
      zero,
      radius,
      length / 2,
    );
    if (time === undefined) return;
    const fraction = Math.max(0, Math.min(1, (along + time * speed) / lengthSq));
    this.contact(time, x + fraction * dx, y + fraction * dy, z + fraction * dz);
  }

  private contact(time: number, x: number, y: number, z: number) {
    const { origin: p, direction: v, normal, point } = this;
    const nx = p.x + time * v.x - x;
    const ny = p.y + time * v.y - y;
    const nz = p.z + time * v.z - z;
    const separation = nx * nx + ny * ny + nz * nz;
    if (time === 0) {
      // The plane or edge test already established contact in local coordinates.
      // Rechecking the rounded witness loses exact tangents far from the origin.
      if (separation >= this.separation) return;
      if (!this.stopAtPenetration && nx * v.x + ny * v.y + nz * v.z >= 0) return;
      this.separation = separation;
    }
    this.limit = this.distance = time;
    point.x = x;
    point.y = y;
    point.z = z;
    const length = Math.sqrt(separation) || 1;
    normal.x = nx / length;
    normal.y = ny / length;
    normal.z = nz / length;
  }
}
