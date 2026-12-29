import type { Vec3 } from "@takten/math";

const ROUNDING = 64 * Number.EPSILON;

// The four edges of each face, in cyclic order. Corner bits select right, top and far.
const faces = [
  [0, 2, 6, 4],
  [1, 3, 7, 5],
  [0, 1, 5, 4],
  [2, 3, 7, 6],
  [0, 1, 3, 2],
  [4, 5, 7, 6],
];

/** Range-limited point and spot lights against a finite view frustum. */
export class LightFrustum {
  private readonly corners = Array.from({ length: 8 }, () => ({ x: 0, y: 0, z: 0 }));
  private readonly planes = Array.from({ length: 6 }, () => ({ x: 0, y: 0, z: 0, w: 0 }));
  private ortho = false;
  private x = 0;
  private y = 0;
  private z = 0;
  private dx = 0;
  private dy = 0;
  private dz = 0;
  private radius = 0;
  private sine = 0;
  private cosine = 0;
  private epsilon = 0;

  /** Use the same positive view depth, scales and NDC offsets as LightClusters. */
  begin(
    ortho: boolean,
    near: number,
    far: number,
    scaleX: number,
    scaleY: number,
    offsetX = 0,
    offsetY = 0,
  ) {
    this.ortho = ortho;
    const sx = Math.sign(scaleX);
    const sy = Math.sign(scaleY);
    let left = (-sx - offsetX) / scaleX;
    let right = (sx - offsetX) / scaleX;
    let bottom = (-sy - offsetY) / scaleY;
    let top = (sy - offsetY) / scaleY;
    // Pad each axis independently so that a distant orthographic clip
    // cannot inflate a narrow spot across a side plane.
    if (ortho) {
      left -= Math.abs(left) * ROUNDING;
      right += Math.abs(right) * ROUNDING;
      bottom -= Math.abs(bottom) * ROUNDING;
      top += Math.abs(top) * ROUNDING;
      near -= Math.abs(near) * ROUNDING;
      far += Math.abs(far) * ROUNDING;
    }
    for (let i = 0; i < 8; i++) {
      const c = this.corners[i]!;
      c.z = i & 4 ? far : near;
      const w = ortho ? 1 : c.z;
      c.x = (i & 1 ? right : left) * w;
      c.y = (i & 2 ? top : bottom) * w;
    }
    this.plane(0, 1, 0, ortho ? 0 : -left);
    this.plane(1, -1, 0, ortho ? 0 : right);
    this.plane(2, 0, 1, ortho ? 0 : -bottom);
    this.plane(3, 0, -1, ortho ? 0 : top);
    this.plane(4, 0, 0, 1);
    this.plane(5, 0, 0, -1);
  }

  private plane(index: number, x: number, y: number, z: number) {
    const n = this.planes[index]!;
    const c = this.corners[faces[index]![0]!]!;
    const length = Math.sqrt(x * x + y * y + z * z);
    n.x = x / length;
    n.y = y / length;
    n.z = z / length;
    n.w = n.x * c.x + n.y * c.y + n.z * c.z;
  }

  /** Supply the emitter and, for a spot, its unit direction and half-angle in radians. */
  intersects(
    x: number,
    y: number,
    depth: number,
    range: number,
    dirX = 0,
    dirY = 0,
    dirDepth = 0,
    angle?: number,
  ): boolean {
    if (!range || this.inside(x, y, depth, 0)) return true;
    const broadRadius = range * (1 + ROUNDING);
    // Broad phase against the range sphere. The exact test only visits
    // faces separating the emitter from the view.
    let outside = 0;
    for (let i = 0; i < 6; i++) {
      const n = this.planes[i]!;
      const nx = n.x * x,
        ny = n.y * y,
        nz = n.z * depth;
      const gap = n.w - (nx + ny + nz);
      const error = this.ortho ? 0 : (Math.abs(nx) + Math.abs(ny) + Math.abs(nz)) * ROUNDING;
      if (gap > broadRadius + error) return false;
      if (gap > error) outside |= 1 << i;
    }
    if (!outside) return true;
    // Perspective edges couple XY to Z.
    const originError = this.ortho ? 0 : (Math.abs(x) + Math.abs(y) + Math.abs(depth)) * ROUNDING;
    const epsilon = originError + range * ROUNDING;
    this.x = x;
    this.y = y;
    this.z = depth;
    this.dx = dirX;
    this.dy = dirY;
    this.dz = dirDepth;
    this.epsilon = originError;
    this.radius = range + epsilon;
    this.cosine = angle === undefined ? -1 : Math.cos(angle);
    this.sine = angle === undefined ? 0 : Math.sin(angle);
    // A ray reaching the view from outside enters through a face facing the emitter.
    for (let i = 0; i < 6; i++) {
      if (!(outside & (1 << i))) continue;
      const n = this.planes[i]!;
      const gap = n.w - (n.x * x + n.y * y + n.z * depth);
      let ax = n.x,
        ay = n.y,
        az = n.z;
      let reach = 1;
      if (angle !== undefined) {
        // Project the normal onto the cone. Cross products keep the radial
        // component accurate when a nearly hemispherical spot faces away.
        const dot = ax * dirX + ay * dirY + az * dirDepth;
        const px = ay * dirDepth - az * dirY;
        const py = az * dirX - ax * dirDepth;
        const pz = ax * dirY - ay * dirX;
        const length = Math.sqrt(px * px + py * py + pz * pz);
        if (length * this.cosine > dot * this.sine) {
          reach = dot * this.cosine + length * this.sine;
          if (reach <= 0) return false;
          const factor = this.sine / length;
          ax = this.cosine * dirX + factor * (dirY * pz - dirDepth * py);
          ay = this.cosine * dirY + factor * (dirDepth * px - dirX * pz);
          az = this.cosine * dirDepth + factor * (dirX * py - dirY * px);
        }
      }
      if (range * reach + epsilon < gap) return false;
      const t = gap / reach;
      if (this.inside(x + ax * t, y + ay * t, depth + az * t, originError + t * ROUNDING))
        return true;
      // The planar section is convex. If its closest point misses the face, any
      // overlap must cross the face boundary, including a tangent edge or vertex.
      const face = faces[i]!;
      for (let j = 0; j < 4; j++) {
        const a = face[j]!,
          b = face[(j + 1) % 4]!;
        // Anchor longitudinal edges at the near plane even for very distant far clips.
        if (this.edge(this.corners[Math.min(a, b)]!, this.corners[Math.max(a, b)]!)) return true;
      }
    }
    return false;
  }

  private inside(x: number, y: number, z: number, padding: number) {
    const low = this.corners[0]!;
    if (z < low.z - padding || z > this.corners[4]!.z + padding) return false;
    const high = this.corners[3]!;
    const scale = this.ortho ? 1 : z / low.z;
    // An error in depth also moves each side of a perspective view.
    const error = this.ortho ? 0 : padding / low.z;
    return (
      x >= low.x * scale - padding - Math.abs(low.x) * error &&
      x <= high.x * scale + padding + Math.abs(high.x) * error &&
      y >= low.y * scale - padding - Math.abs(low.y) * error &&
      y <= high.y * scale + padding + Math.abs(high.y) * error
    );
  }

  private edge(a: Vec3, b: Vec3) {
    const x = a.x - this.x,
      y = a.y - this.y,
      z = a.z - this.z;
    const vx = b.x - a.x,
      vy = b.y - a.y,
      vz = b.z - a.z;
    const length = Math.sqrt(vx * vx + vy * vy + vz * vz);
    const ux = vx / length,
      uy = vy / length,
      uz = vz / length;
    // Express the line as p + t*u, with p perpendicular to its unit direction u.
    const start = x * ux + y * uy + z * uz;
    const px = x - start * ux,
      py = y - start * uy,
      pz = z - start * uz;
    const distance2 = px * px + py * py + pz * pz;
    const span2 = this.radius * this.radius - distance2;
    if (span2 < 0) return false;
    const span = Math.sqrt(span2);
    // Project both endpoints directly. Adding the edge length to a large
    // negative start can lose a short interval at the far endpoint.
    const end = (b.x - this.x) * ux + (b.y - this.y) * uy + (b.z - this.z) * uz;
    const low = Math.max(start, -span),
      high = Math.min(end, span);
    if (low > high) return false;
    if (this.cosine < 0) return true;
    // Maximize (d.p + t*d.u) / sqrt(p.p + t*t) on the range-clipped segment.
    const along = this.dx * ux + this.dy * uy + this.dz * uz;
    const across = this.dx * px + this.dy * py + this.dz * pz;
    const t =
      across > 0
        ? Math.max(low, Math.min(high, (along * distance2) / across))
        : along > 0
          ? high
          : low;
    // Resolve small angles even when cos(angle) rounds to 1.
    const axial = across + t * along;
    const rx = px + t * ux - axial * this.dx;
    const ry = py + t * uy - axial * this.dy;
    const rz = pz + t * uz - axial * this.dz;
    const radial = Math.sqrt(rx * rx + ry * ry + rz * rz);
    const epsilon = this.epsilon + (radial + Math.abs(axial)) * ROUNDING;
    return radial * this.cosine <= axial * this.sine + epsilon;
  }
}
