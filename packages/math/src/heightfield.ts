import { transformNormal, transformPoint, type Affine3D, type Vec3 } from "./affine3d";

/** Centered Y-up surface. Samples run along Z first, then X. */
export interface Heightfield3D {
  readonly columns: number;
  readonly rows: number;
  readonly width: number;
  readonly depth: number;
  readonly heights: ArrayLike<number>;
  /** Optional sRGB tints, one 0xRRGGBB value per height sample. */
  readonly colors?: ArrayLike<number>;
}

/** Height on the full-resolution 01–10 triangles in local metres, including the perimeter. */
export function heightfieldAt(field: Heightfield3D, x: number, z: number): number | undefined {
  const { width, depth, columns, rows } = field;
  if (!(Math.abs(x) <= width / 2 && Math.abs(z) <= depth / 2)) return undefined;
  const u = (x / width + 0.5) * columns;
  const v = (z / depth + 0.5) * rows;
  if (Number.isInteger(u) || Number.isInteger(v) || Number.isInteger(u + v))
    return edgeHeight(field, u, v, x * columns, z * rows);
  return sampleHeight(field, u, v);
}

// Snap to the ray's Y only within the uncertainty of its projected coordinates.
function sampleHeight(
  { columns, rows, heights }: Heightfield3D,
  fx: number,
  fz: number,
  level = 0,
  errorU = 0,
  errorV = 0,
) {
  const column = Math.floor(fx);
  const row = Math.floor(fz);
  const u = fx - column;
  const v = fz - row;
  const left = column * (rows + 1);
  const right = Math.min(column + 1, columns) * (rows + 1);
  const front = Math.min(row + 1, rows);
  const h01 = heights[left + front]!;
  const h10 = heights[right + row]!;
  const lower = u + v <= 1;
  const base = lower ? heights[left + row]! : heights[right + front]!;
  // Keep the exact height of a level face even when its diagonal is
  // sampled from the sloping triangle on the other side.
  if (h01 === h10 && (base === h01 || Math.abs(u + v - 1) <= errorU + errorV)) return h01;
  const dx = (lower ? h10 : h01) - base;
  const dz = (lower ? h01 : h10) - base;
  const h = base + dx * (lower ? u : 1 - u) + dz * (lower ? v : 1 - v);
  return Math.abs(h - level) <= Math.abs(dx) * errorU + Math.abs(dz) * errorV ? level : h;
}

// Entry into one local slab. Reversing the direction gives the exit.
function enter(at: number, speed: number, half: number) {
  if (speed > 0) return (-half - at) / speed;
  if (speed < 0) return (half - at) / speed;
  return Math.abs(at) <= half ? -Infinity : Infinity;
}

function gridCoordinate(value: number, limit: number, error: number) {
  if (value <= 0) return 0;
  if (value >= limit) return limit;
  const nearest = Math.round(value);
  return Math.abs(value - nearest) <= error ? nearest : value;
}

// Keep the grid centre separate so a fractional ray origin survives subtraction
// at the crest. A ray travelling along an edge never crosses it.
function edgeTime(origin: number, speed: number, index: number, center: number, spacing: number) {
  return speed === 0 ? Infinity : ((index - center) * spacing - origin) / speed;
}

function firstEdge(origin: number, speed: number, center: number, spacing: number, t: number) {
  if (speed === 0) return -1;
  const at = (origin + speed * t) / spacing + center;
  const index = speed > 0 ? Math.max(0, Math.ceil(at)) : Math.min(2 * center, Math.floor(at));
  // Projecting near can round onto an edge the ray has yet to reach.
  return edgeTime(origin, speed, index, center, spacing) <= t ? index + Math.sign(speed) : index;
}

// Grid coordinates identify the samples. Solve for the fraction along the
// edge directly, since projecting a rounded ray time can change its height.
function edgeHeight(
  { columns, rows, width, depth, heights }: Heightfield3D,
  u: number,
  v: number,
  originU: number,
  originV: number,
  speedU = 0,
  speedV = 0,
) {
  const column = Math.floor(u);
  const row = Math.floor(v);
  const base = column * (rows + 1) + row;
  if (column === u && row === v) return heights[base]!;
  const alongZ = column === u;
  const diagonal = !alongZ && row !== v;
  const start = heights[diagonal ? base + 1 : base]!;
  const end = heights[alongZ ? base + 1 : base + rows + 1]!;
  const rise = end - start;
  const offsetU = originU - (column - columns / 2) * width;
  const offsetV = originV - (row + (diagonal ? 1 : 0) - rows / 2) * depth;
  if (speedU === 0 && speedV === 0)
    return start + (alongZ ? (rise * offsetV) / depth : (rise * offsetU) / width);
  // A ray through the midpoint has equal weights even when projection from
  // an endpoint would round the fraction away from one half.
  const midU = (column + (alongZ ? 0 : 0.5) - columns / 2) * width;
  const midV = (row + (row === v ? 0 : 0.5) - rows / 2) * depth;
  if ((originU - midU) * speedV === (originV - midV) * speedU) return (start + end) / 2;
  const numerator = offsetU * speedV - offsetV * speedU;
  const denominator = alongZ
    ? -depth * speedU
    : diagonal
      ? width * speedV + depth * speedU
      : width * speedV;
  return start + (rise * numerator) / denominator;
}

/** Highest world Y at or below maxY. An optional output receives the upward world face normal. */
export function heightfieldWorldY(
  field: Heightfield3D,
  local: Readonly<Affine3D>,
  x: number,
  z: number,
  maxY = Infinity,
  normal?: Vec3,
): number | undefined {
  if (local.m01 === 0 && local.m21 === 0) {
    const px = local.m00 * x + local.m02 * z + local.m03;
    const pz = local.m20 * x + local.m22 * z + local.m23;
    const h = heightfieldAt(field, px, pz);
    if (h !== undefined) {
      const y = (h - (local.m10 * x + local.m12 * z + local.m13)) / local.m11;
      if (y > maxY) return;
      if (normal) verticalNormal(normal, field, local, px, pz);
      return y;
    }
  }
  const t = trace(
    field,
    local,
    x,
    0,
    z,
    undefined,
    maxY === Infinity ? undefined : (t) => -t <= maxY,
  );
  if (t === undefined || -t > maxY) return;
  const y = 0 - t;
  if (normal)
    verticalNormal(
      normal,
      field,
      local,
      local.m00 * x + local.m01 * y + local.m02 * z + local.m03,
      local.m20 * x + local.m21 * y + local.m22 * z + local.m23,
    );
  return y;
}

type TerrainRay = {
  readonly origin: Readonly<Vec3>;
  readonly direction: Readonly<Vec3>;
  readonly near: number;
  readonly far: number;
};

/**
 * First front-facing contact in [near, far] on the full-resolution triangles.
 * With the inverse world matrix, t stays in world ray units: origin + t * direction.
 * Rejecting t with accept continues the same traversal behind a masked surface.
 * An optional normal output receives the incident world face normal on hit.
 */
export function heightfieldRayDistance(
  field: Heightfield3D,
  local: Readonly<Affine3D>,
  ray: TerrainRay,
  accept?: (t: number) => boolean,
  normal?: Vec3,
): number | undefined {
  if (!(ray.near >= 0 && ray.near <= ray.far && Number.isFinite(ray.far))) return;
  const { x, y, z } = ray.origin;
  const t = trace(field, local, x, y, z, ray, accept, normal);
  if (t !== undefined && normal) transformNormal(normal, local, normal);
  return t;
}

function verticalNormal(
  normal: Vec3,
  field: Heightfield3D,
  local: Readonly<Affine3D>,
  x: number,
  z: number,
) {
  const u = gridCoordinate(
    (x / field.width + 0.5) * field.columns,
    field.columns,
    tolerance * field.columns,
  );
  const v = gridCoordinate(
    (z / field.depth + 0.5) * field.rows,
    field.rows,
    tolerance * field.rows,
  );
  incidentFace(field, u, v, tolerance * (field.rows + field.columns), normal);
  transformNormal(normal, local, normal);
  if (normal.y < 0) {
    normal.x = -normal.x;
    normal.y = -normal.y;
    normal.z = -normal.z;
  }
}

// Triangles sharing a point are coplanar exactly when their slopes match.
// The second query compares all neighbours without changing the incident normal.
function incidentFace(
  { columns, rows, heights, width, depth }: Heightfield3D,
  u: number,
  v: number,
  error: number,
  normal: Vec3,
  query: "incident" | "different-plane" = "incident",
  du = 0,
  dv = 0,
  dy?: number,
  diagonalSide = 0,
  level?: number,
  raySide = 0,
) {
  for (let i = Math.max(0, Math.ceil(u) - 1); i <= u && i < columns; i++) {
    if ((u === i && raySide * du < 0) || (u === i + 1 && raySide * du > 0)) continue;
    for (let j = Math.max(0, Math.ceil(v) - 1); j <= v && j < rows; j++) {
      if ((v === j && raySide * dv < 0) || (v === j + 1 && raySide * dv > 0)) continue;
      const base = i * (rows + 1) + j;
      const h00 = heights[base]!;
      const h01 = heights[base + 1]!;
      const h10 = heights[base + rows + 1]!;
      const h11 = heights[base + rows + 2]!;
      // A horizontal ray outside the cell's height range cannot touch a crest,
      // even when projection roundoff puts it on the extended face plane.
      if (
        level !== undefined &&
        (level > Math.max(h00, h01, h10, h11) || level < Math.min(h00, h01, h10, h11))
      )
        continue;
      const projected = u - i + (v - j) - 1;
      const side = Math.abs(projected) <= error ? diagonalSide : projected;
      const first = side > 0 ? 1 : 0;
      const last = side < 0 ? 0 : 1;
      for (let triangle = first; triangle <= last; triangle++) {
        const nx = triangle === 0 ? h00 - h10 : h01 - h11;
        const nz = triangle === 0 ? h00 - h01 : h10 - h11;
        if (dy !== undefined && !facing(-nx * du, -nz * dv, dy)) continue;
        const x = (nx * columns) / width;
        const z = (nz * rows) / depth;
        if (query === "different-plane") {
          if (x === normal.x && z === normal.z) continue;
        } else {
          normal.x = x;
          normal.y = 1;
          normal.z = z;
        }
        // Both triangles contain 01. Evaluate its dot product in grid units.
        return h01 + nx * (i - columns / 2) + nz * (j + 1 - rows / 2);
      }
    }
  }
  return undefined;
}

function facing(x: number, z: number, dy: number) {
  return x + z - dy > tolerance * (Math.abs(x) + Math.abs(z) + Math.abs(dy));
}

const down = { x: 0, y: -1, z: 0 };
const tolerance = 32 * Number.EPSILON;

// Zero and powers of two contribute no rounding from the multiplication.
const scaleBits = new DataView(new ArrayBuffer(8));
function exactScale(scale: number) {
  scaleBits.setFloat64(0, scale);
  return (scaleBits.getUint32(0) & 0xfffff) === 0 && scaleBits.getUint32(4) === 0;
}

function roundsProduct(a: number, b: number, c: number) {
  return !exactScale(a) || !exactScale(b) || !exactScale(c);
}

function canRoundClip(local: Readonly<Affine3D>, face: Vec3, perimeter: boolean) {
  // Only the perimeter and sheets coupling world Y to local XZ need a
  // projection bound. Consider only the inverse rows used by this plane.
  if (!perimeter && local.m01 === 0 && local.m21 === 0) return false;
  return (
    roundsProduct(local.m10, local.m11, local.m12) ||
    (face.x !== 0 && roundsProduct(local.m00, local.m01, local.m02)) ||
    (face.z !== 0 && roundsProduct(local.m20, local.m21, local.m22))
  );
}

function roundoff(a: number, b: number, c: number, translation: number, span = 0) {
  return tolerance * (Math.abs(a) + Math.abs(b) + Math.abs(c) + Math.abs(translation) + span);
}

// Cancel only roundoff from the dot product. A small axis-aligned component
// can still cross a face and must keep its full precision.
function direction(a: number, b: number, c: number) {
  const value = a + b + c;
  return Math.abs(value) < roundoff(a, b, c, 0) ? 0 : value;
}

// A vertical query walks the whole line from above and accepts either side.
function trace(
  field: Heightfield3D,
  local: Readonly<Affine3D>,
  x: number,
  y: number,
  z: number,
  ray?: TerrainRay,
  accept?: (t: number) => boolean,
  normal?: Vec3,
) {
  const px = local.m00 * x + local.m01 * y + local.m02 * z + local.m03;
  const py = local.m10 * x + local.m11 * y + local.m12 * z + local.m13;
  const pz = local.m20 * x + local.m21 * y + local.m22 * z + local.m23;
  const d = ray?.direction ?? down;
  const dx = direction(local.m00 * d.x, local.m01 * d.y, local.m02 * d.z);
  const dy = direction(local.m10 * d.x, local.m11 * d.y, local.m12 * d.z);
  const dz = direction(local.m20 * d.x, local.m21 * d.y, local.m22 * d.z);
  if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) return;
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) return;
  if (ray && dx === 0 && dz === 0 && dy >= 0) return;
  const { columns, rows, width, depth } = field;
  // Roundoff in the inverse matrix can otherwise drop a single-point contact.
  const errorX = roundoff(local.m00 * x, local.m01 * y, local.m02 * z, local.m03, width);
  const errorZ = roundoff(local.m20 * x, local.m21 * y, local.m22 * z, local.m23, depth);
  const errorY = roundoff(local.m10 * x, local.m11 * y, local.m12 * z, local.m13);
  const exactX =
    dx === 0 && local.m01 === 0 && local.m02 === 0 && local.m03 === 0 && exactScale(local.m00);
  const exactZ =
    dz === 0 && local.m20 === 0 && local.m21 === 0 && local.m23 === 0 && exactScale(local.m22);
  const halfX = exactX ? width / 2 : width / 2 + errorX;
  const halfZ = exactZ ? depth / 2 : depth / 2 + errorZ;
  const near = ray?.near ?? -Infinity;
  const far = ray?.far ?? Infinity;
  if (!ray && dx === 0 && dz === 0) {
    if (Math.abs(px) > halfX || Math.abs(pz) > halfZ) return;
    const h = heightfieldAt(
      field,
      Math.max(-width / 2, Math.min(width / 2, px)),
      Math.max(-depth / 2, Math.min(depth / 2, pz)),
    );
    return h === undefined ? undefined : (h - py) / dy;
  }

  let t = Math.max(near, enter(px, dx, halfX), enter(pz, dz, halfZ));
  const end = Math.min(far, -enter(px, -dx, halfX), -enter(pz, -dz, halfZ));
  if (t > end || !Number.isFinite(t) || !Number.isFinite(end)) return;

  // Every triangle edge is an integer crossing of grid X, Z or X + Z.
  // Recompute from the integer index to avoid drift at seams.
  const originU = px * columns;
  const originV = pz * rows;
  const speedU = dx * columns;
  const speedV = dz * rows;
  const u = originU / width;
  const v = originV / depth;
  const centerU = columns / 2;
  const centerV = rows / 2;
  const centerD = centerU + centerV;
  const du = speedU / width;
  const dv = speedV / depth;
  // Clear both grid denominators before subtracting. Dividing X and Z first
  // can put the same rectangular crest on opposite sides of a clip endpoint.
  const spacing = width * depth;
  let diagonalOrigin = originU * depth + originV * width;
  let diagonalSpeed = speedU * depth + speedV * width;
  if (dy === 0) {
    // For a level ray the diagonal itself can be the only point of contact.
    // Combine the two grid rows before projecting so translations cancel
    // independently of the ray's origin.
    const scaleX = columns * depth;
    const scaleZ = rows * width;
    const nx = scaleX * local.m00 + scaleZ * local.m20;
    const ny = scaleX * local.m01 + scaleZ * local.m21;
    const nz = scaleX * local.m02 + scaleZ * local.m22;
    const offset = scaleX * local.m03 + scaleZ * local.m23;
    diagonalOrigin = nx * x + ny * y + nz * z + offset;
    diagonalSpeed = nx * d.x + ny * d.y + nz * d.z;
  }
  if (!Number.isFinite(diagonalSpeed)) return;
  const errorU = (errorX * columns) / width;
  const errorV = (errorZ * rows) / depth;
  let i = firstEdge(originU, speedU, centerU, width, t);
  let j = firstEdge(originV, speedV, centerV, depth, t);
  let k = firstEdge(diagonalOrigin, diagonalSpeed, centerD, spacing, t);
  let before = 0;
  let previous = t;
  let face = normal;
  for (;;) {
    const fx = gridCoordinate(u + du * t + centerU, columns, errorU);
    const fz = gridCoordinate(v + dv * t + centerV, rows, errorV);
    const level = py + dy * t;
    const height = sampleHeight(field, fx, fz, level, errorU, errorV);
    let gap = level - height;
    // Entry through the padded perimeter precedes the actual edge. Only a
    // clipped near point can itself be a contact on the first iteration.
    if (Math.abs(gap) <= errorY + tolerance * Math.abs(dy * t)) gap = 0;
    const touching = gap === 0 && (t === near || t > previous);
    const crossing = (before > 0 && gap < 0) || (!ray && before < 0 && gap > 0);
    if (!ray && touching) {
      if (!accept || accept(t)) return t;
    } else if (touching || crossing) {
      // Edges bracket a single triangle. Pick it in the interior for a crossing,
      // then intersect the original ray so clipping cannot change its distance.
      const middle = previous + (t - previous) / 2;
      const hx = touching ? fx : gridCoordinate(u + du * middle + centerU, columns, errorU);
      const hz = touching ? fz : gridCoordinate(v + dv * middle + centerV, rows, errorV);
      face ??= { x: 0, y: 1, z: 0 };
      // Projected coordinates can round onto a crest just after it was clipped.
      const diagonalTime = touching
        ? edgeTime(diagonalOrigin, diagonalSpeed, Math.round(fx + fz), centerD, spacing)
        : Infinity;
      let edge = diagonalTime;
      if (touching && Number.isInteger(fx) && dx !== 0)
        edge = edgeTime(originU, speedU, fx, centerU, width);
      else if (touching && Number.isInteger(fz) && dz !== 0)
        edge = edgeTime(originV, speedV, fz, centerV, depth);
      // A horizontal ray above the edge can only hit a rising outgoing face.
      // Below it, the incoming face owns the contact.
      let edgeGap: number | undefined;
      if (
        dy === 0 &&
        touching &&
        edge !== Infinity &&
        Math.abs((originU + speedU * edge) / width + centerU - fx) <= errorU &&
        Math.abs((originV + speedV * edge) / depth + centerV - fz) <= errorV
      ) {
        if (Number.isInteger(fx) || Number.isInteger(fz)) {
          edgeGap = py - edgeHeight(field, fx, fz, originU, originV, speedU, speedV);
        } else {
          // Keep the world point scaled by the denominator of the crossing
          // time. Dividing first can move a grazing ray to the wrong face.
          const distance = (Math.round(fx + fz) - centerD) * spacing - diagonalOrigin;
          const wx = x * diagonalSpeed + d.x * distance;
          const wy = y * diagonalSpeed + d.y * distance;
          const wz = z * diagonalSpeed + d.z * distance;
          const projected = local.m00 * wx + local.m01 * wy + local.m02 * wz;
          const column = Math.floor(fx);
          const row = Math.floor(fz);
          const base = column * (rows + 1) + row;
          const start = field.heights[base + 1]!;
          const finish = field.heights[base + rows + 1]!;
          const rise = finish - start;
          const offset = local.m03 * columns - (column - centerU) * width;
          const change =
            projected === 0
              ? (rise * offset) / width
              : (rise * (projected * columns + offset * diagonalSpeed)) / (width * diagonalSpeed);
          // Check the midpoint without scaling the translation. Both the ray
          // and its crossing time must agree to preserve adjacent clip limits.
          const toMidU = (column + 0.5 - centerU) * width - originU;
          const toMidV = (row + 0.5 - centerV) * depth - originV;
          const midpoint =
            toMidU * speedV === toMidV * speedU &&
            toMidU === speedU * edge &&
            toMidV === speedV * edge;
          edgeGap = py - (midpoint ? (start + finish) / 2 : start + change);
        }
      }
      const raySide = Math.sign(edgeGap ?? 0);
      const side = diagonalTime === Infinity ? 0 : (raySide || t - diagonalTime) * diagonalSpeed;
      const plane = incidentFace(
        field,
        hx,
        hz,
        errorU + errorV,
        face,
        "incident",
        du,
        dv,
        touching ? dy : undefined,
        side,
        dy === 0 ? py : undefined,
        raySide,
      );
      if (plane !== undefined) {
        // Compose the plane before evaluating the ray, so a shear can cancel
        // the slope exactly. Keep the coefficients unnormalized until after the hit.
        const nx = local.m00 * face.x + local.m10 + local.m20 * face.z;
        const ny = local.m01 * face.x + local.m11 + local.m21 * face.z;
        const nz = local.m02 * face.x + local.m12 + local.m22 * face.z;
        const offset = local.m03 * face.x + local.m13 + local.m23 * face.z;
        const speed = nx * d.x + ny * d.y + nz * d.z;
        // Use the same dot-product order as a planar support, including level rays.
        const numerator = plane - (nx * x + ny * y + nz * z + offset);
        // A fixed projection onto a vertex already has the exact plane height.
        const vertex = dx === 0 && dz === 0 && Number.isInteger(fx) && Number.isInteger(fz);
        let hit = vertex ? (field.heights[fx * (rows + 1) + fz]! - py) / dy : numerator / speed;
        // A finite edge or a change of slope fixes the contact in local space.
        // Internal seams on a single plane retain the board's dot-product order.
        const rimX = fx === 0 || fx === columns;
        const rimZ = fz === 0 || fz === rows;
        const edgeOffset =
          edgeGap !== undefined &&
          ((rimX && dx !== 0) ||
            (rimZ && dz !== 0) ||
            incidentFace(field, fx, fz, errorU + errorV, face, "different-plane") !== undefined)
            ? edgeGap / speed
            : undefined;
        if (edgeOffset !== undefined) hit = edge - edgeOffset;
        let contact: number | undefined;
        if (hit === t || (touching && t === 0 && heightfieldAt(field, px, pz) === py)) contact = t;
        else if (hit > previous && hit < t) contact = hit;
        else if (
          touching &&
          Math.abs((hit - t) * du) <= errorU &&
          Math.abs((hit - t) * dv) <= errorV
        ) {
          // Only a projected plane hit can round onto a clip endpoint.
          const clipped = hit < near || hit > far;
          if (
            clipped &&
            edgeOffset === undefined &&
            (t === near || t === far) &&
            canRoundClip(local, face, rimX || rimZ)
          ) {
            contact = t;
          } else if (edge === t) {
            // A crest may only touch the ray at the edge. Test the authored
            // point before accepting the rounded edge time in place of the plane.
            const h =
              dy === 0 ? undefined : edgeHeight(field, fx, fz, originU, originV, speedU, speedV);
            if (h !== undefined && (h - py) / dy === t) contact = t;
            else if (!clipped && hit > t) contact = hit;
          }
        }
        if (contact !== undefined) {
          if (!accept || accept(contact)) return contact;
          // A rejected contact on the outgoing face can lie just past this edge.
          // Resume there so the interval endpoint cannot report it a second time.
          t = Math.max(t, contact);
        } else if (touching) {
          // A grazing ray can be close in Y well before it reaches the plane.
          gap = (t - hit) * speed;
        }
      }
    }
    before = gap;
    if (t >= end) return;
    previous = t;
    const edgeX = i >= 0 && i <= columns ? edgeTime(originU, speedU, i, centerU, width) : Infinity;
    const edgeZ = j >= 0 && j <= rows ? edgeTime(originV, speedV, j, centerV, depth) : Infinity;
    const edgeD =
      k >= 0 && k <= columns + rows
        ? edgeTime(diagonalOrigin, diagonalSpeed, k, centerD, spacing)
        : Infinity;
    // Preserve small world heights on almost upright sheets.
    const next = Math.min(end, edgeX, edgeZ, edgeD, t < 0 ? 0 : Infinity);
    if (next === edgeX) i += Math.sign(speedU);
    if (next === edgeZ) j += Math.sign(speedV);
    if (next === edgeD) k += Math.sign(diagonalSpeed);
    t = Math.max(t, next);
  }
}

const amplitudes = new WeakMap<Heightfield3D, number>();

// A tilted sheet can move a high sample into the rectangle from outside its
// projection at Y=0. Bound that displacement once per immutable revision.
function heightExtent(field: Heightfield3D, pose: Readonly<Affine3D>) {
  let amplitude = amplitudes.get(field);
  if (amplitude === undefined) {
    amplitude = 0;
    for (let i = 0; i < field.heights.length; i++)
      amplitude = Math.max(amplitude, Math.abs(field.heights[i]!));
    amplitudes.set(field, amplitude);
  }
  return (
    (Math.abs(pose.m10) * field.width + Math.abs(pose.m12) * field.depth) / 2 +
    Math.abs(pose.m11) * amplitude
  );
}

/** Maximum world Y under a closed axis-aligned base centred on (x, z), in metres. */
export function heightfieldPeak(
  {
    field,
    pose,
    local,
  }: {
    field: Heightfield3D;
    pose: Readonly<Affine3D>;
    local: Readonly<Affine3D>;
  },
  x: number,
  z: number,
  width: number,
  depth: number,
  include?: (x: number, z: number) => boolean,
): number | undefined {
  const { columns, rows, heights } = field;
  const halfX = width / 2;
  const halfZ = depth / 2;
  const halfY = local.m01 || local.m21 ? heightExtent(field, pose) : 0;
  let top = -Infinity;
  // Extrema occur at a base corner or on a clipped mesh edge.
  for (const cx of [x - halfX, x + halfX]) {
    for (const cz of [z - halfZ, z + halfZ]) {
      if (!include || include(cx, cz))
        top = Math.max(top, heightfieldWorldY(field, local, cx, cz) ?? -Infinity);
    }
  }

  function edge(a: Vec3, b: Vec3) {
    if (a.y <= top && b.y <= top) return;
    const from = a.y >= b.y ? a : b;
    const to = from === a ? b : a;
    const dx = to.x - from.x;
    const dz = to.z - from.z;
    const px = from.x - x;
    const pz = from.z - z;
    const start = Math.max(0, enter(px, dx, halfX), enter(pz, dz, halfZ));
    const end = Math.min(1, -enter(px, -dx, halfX), -enter(pz, -dz, halfZ));
    if (start > end) return;
    const dy = to.y - from.y;
    const high = from.y + dy * start;
    if (high <= top) return;
    if (!include || include(from.x + dx * start, from.z + dz * start)) {
      top = high;
    } else if (start < end) {
      const low = from.y + dy * end;
      if (low > top && include(from.x + dx * end, from.z + dz * end)) top = low;
    }
  }

  function vertex(i: number, j: number) {
    const at = {
      x: (i / columns - 0.5) * field.width,
      y: heights[i * (rows + 1) + j]!,
      z: (j / rows - 0.5) * field.depth,
    };
    return transformPoint(at, pose, at);
  }

  function range(a: number, b: number, c: number, offset: number, size: number, count: number) {
    const centre = a * x + b * pose.m13 + c * z + offset;
    const span = Math.abs(a) * halfX + Math.abs(c) * halfZ + Math.abs(b) * halfY;
    return [
      Math.max(0, Math.ceil(((centre - span) / size + 0.5) * count) - 1),
      Math.min(count, Math.floor(((centre + span) / size + 0.5) * count) + 1),
    ] as const;
  }

  const [i0, i1] = range(local.m00, local.m01, local.m02, local.m03, field.width, columns);
  const [j0, j1] = range(local.m20, local.m21, local.m22, local.m23, field.depth, rows);
  // Adjacent cells share edges. Each 01–10 diagonal is unique to its cell.
  for (let i = i0; i < i1 && j0 < j1; i++) {
    let left = vertex(i, j0);
    let right = vertex(i + 1, j0);
    edge(left, right);
    for (let j = j0; j < j1; j++) {
      const next = vertex(i, j + 1);
      const far = vertex(i + 1, j + 1);
      if (i === i0) edge(left, next);
      edge(right, next);
      edge(right, far);
      edge(next, far);
      left = next;
      right = far;
    }
  }
  return top === -Infinity ? undefined : top;
}

type PackedIndices = Uint16Array | Uint32Array;
type Indices = number[] | PackedIndices;
type Bounds = Readonly<{ x0: number; z0: number; x1: number; z1: number }>;

// Bounds apply only to this exact pair of revisions. Holding a preview must not pin its history.
const changes = new WeakMap<Heightfield3D, WeakMap<Heightfield3D, Bounds>>();

/** Affected triangle bounds in sample coordinates, or all for an unrelated sheet. */
export function heightfieldChangeBounds(
  previous: Heightfield3D,
  next: Heightfield3D,
): Bounds | "all" | undefined {
  if (previous === next) return;
  if (
    previous.columns !== next.columns ||
    previous.rows !== next.rows ||
    previous.width !== next.width ||
    previous.depth !== next.depth
  )
    return "all";
  if (previous.heights === next.heights) return;
  return changes.get(next)?.get(previous) ?? changes.get(previous)?.get(next) ?? "all";
}

/** Write sample indices synchronously, preserving the source and tracking the affected tiles. */
export function editHeightfield(
  field: Heightfield3D,
  channel: "heights" | "colors",
  edit: (set: (key: number, value: number) => void) => void,
): Heightfield3D {
  const source = field[channel];
  let values: number[] | "closed" | undefined;
  let x0 = field.columns,
    z0 = field.rows,
    x1 = 0,
    z1 = 0;
  edit((key, value) => {
    if (values === "closed") throw new Error("[math] heightfield edit is closed");
    if (!Number.isInteger(key) || key < 0 || key >= field.heights.length)
      throw new RangeError("[math] invalid heightfield sample index " + key);
    if (value === (values?.[key] ?? source?.[key] ?? 0xffffff)) return;
    if (!values) {
      if (!source) values = Array<number>(field.heights.length).fill(0xffffff);
      else values = Array.isArray(source) ? [...source] : Array.from(source);
    }
    values[key] = value;
    const x = Math.floor(key / (field.rows + 1));
    const z = key % (field.rows + 1);
    x0 = Math.min(x0, x);
    z0 = Math.min(z0, z);
    x1 = Math.max(x1, x);
    z1 = Math.max(z1, z);
  });
  const samples = values;
  values = "closed";
  if (!samples) return field;
  const next = { ...field, [channel]: samples };
  const margin = channel === "heights" ? 1 : 0;
  const bounds = { x0: x0 - margin, z0: z0 - margin, x1: x1 + margin, z1: z1 + margin };
  changes.set(next, new WeakMap([[field, bounds]]));
  return next;
}

interface Layout<I extends Indices> {
  readonly bounds: Bounds;
  /** Field sample at the finest level, parent vertex at each coarser level. */
  readonly sources: Uint32Array;
  readonly uv: Float32Array;
  readonly indices: I;
  morph?: {
    /** Triples of vertex and the two endpoints of its target edge. */
    readonly midpoints: Uint32Array;
    readonly next: Layout<I>;
  };
}

interface Surface {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly tangents: Float32Array;
  readonly colors?: Uint32Array;
}

interface HeightfieldMesh<I extends Indices> extends Layout<I>, Surface {
  /** Relative targets keep untouched vertices bit-identical at every weight. */
  morph?: {
    readonly midpoints: Uint32Array;
    readonly positionDeltas: Float32Array;
    readonly normalDeltas: Float32Array;
    readonly deviation: number;
    readonly next: HeightfieldMesh<I>;
  };
}

/** A heightfield mesh with indices ready for a graphics buffer. */
export type HeightfieldBuffers = HeightfieldMesh<PackedIndices>;

function tangent(normals: Float32Array, tangents: Float32Array, i: number) {
  // UV increases along +X and +Z. In a Y-up frame N × T points toward -Z.
  const x = normals[3 * i + 1]!;
  const y = -normals[3 * i]!;
  const length = Math.sqrt(x * x + y * y);
  tangents[4 * i] = x / length;
  tangents[4 * i + 1] = y / length;
  tangents[4 * i + 3] = -1;
}

function sample(heights: ArrayLike<number>, key: number) {
  const value = Math.fround(heights[key]!);
  if (!Number.isFinite(value)) throw new RangeError("[math] nonfinite heightfield sample " + key);
  return value;
}

function checkSamples({ columns, rows, heights, colors }: Heightfield3D) {
  if (heights.length !== (columns + 1) * (rows + 1))
    throw new RangeError("[math] invalid heightfield dimensions");
  if (colors && colors.length !== heights.length)
    throw new RangeError("[math] expected one heightfield color per sample");
}

function tints(sources: Uint32Array, colors: ArrayLike<number>, prior?: Surface) {
  // White is the implicit tint. A first stroke elsewhere need not add a vertex attribute here.
  let result = prior ? prior.colors : new Uint32Array(sources.length);
  for (let i = 0; i < sources.length; i++) {
    const key = sources[i]!;
    const color = colors[key]!;
    if (prior && color === (prior.colors?.[i] ?? 0xffffff)) continue;
    if (!Number.isInteger(color) || color < 0 || color > 0xffffff)
      throw new RangeError("[math] invalid heightfield color " + key);
    if (prior && result === prior.colors)
      result = prior.colors?.slice() ?? new Uint32Array(sources.length).fill(0xffffff);
    result![i] = color;
  }
  return result;
}

function surface(
  { sources, uv }: Layout<Indices>,
  field: Heightfield3D,
  prior?: Surface,
  previous?: Heightfield3D,
): Surface {
  const { columns, rows, width, depth, heights } = field;
  const colors =
    field.colors === previous?.colors
      ? prior?.colors
      : field.colors && tints(sources, field.colors, prior);
  const before = previous?.heights;
  if (prior && before === heights) return colors === prior.colors ? prior : { ...prior, colors };
  let positions = prior?.positions ?? new Float32Array(sources.length * 3);
  let normals = prior?.normals ?? new Float32Array(sources.length * 3);
  let tangents = prior?.tangents ?? new Float32Array(sources.length * 4);
  for (let i = 0; i < sources.length; i++) {
    const key = sources[i]!;
    if (!prior) {
      positions[3 * i] = uv[2 * i]!;
      positions[3 * i + 2] = uv[2 * i + 1]!;
    }
    if (!before || before[key] !== heights[key]) {
      if (positions === prior?.positions) positions = positions.slice();
      positions[3 * i + 1] = sample(heights, key);
    }
    // Normals span the source field, including the samples just outside this tile.
    const x = Math.floor(key / (rows + 1));
    const z = key % (rows + 1);
    const left = x === 0 ? key : key - (rows + 1);
    const right = x === columns ? key : key + rows + 1;
    const back = z === 0 ? key : key - 1;
    const front = z === rows ? key : key + 1;
    if (
      before &&
      before[left] === heights[left] &&
      before[right] === heights[right] &&
      before[back] === heights[back] &&
      before[front] === heights[front]
    )
      continue;
    if (normals === prior?.normals) {
      normals = normals.slice();
      tangents = tangents.slice();
    }
    const dx = x === 0 || x === columns ? 1 : 2;
    const nx = ((sample(heights, left) - sample(heights, right)) * columns) / (dx * width);
    const nz = ((sample(heights, back) - sample(heights, front)) * rows) / ((front - back) * depth);
    const length = Math.sqrt(nx * nx + 1 + nz * nz);
    normals[3 * i] = nx / length;
    normals[3 * i + 1] = 1 / length;
    normals[3 * i + 2] = nz / length;
    tangent(normals, tangents, i);
  }
  if (
    prior &&
    positions === prior.positions &&
    normals === prior.normals &&
    colors === prior.colors
  )
    return prior;
  return { positions, normals, tangents, colors };
}

function triangulate(
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  stride: number,
  edge: number,
  vertex: (x: number, z: number) => number,
  indices: number[],
) {
  // Split each coarse cell into two triangles. If both exposed legs need
  // intermediate samples, fan from the first interior point of one leg.
  function patch(ax: number, az: number, bx: number, cz: number) {
    const a = vertex(ax, az),
      b = vertex(bx, az),
      c = vertex(ax, cz);
    const dx = Math.sign(bx - ax) * edge,
      dz = Math.sign(cz - az) * edge;
    const splitX = (az === z0 || az === z1) && Math.abs(bx - ax) > edge;
    const splitZ = (ax === x0 || ax === x1) && Math.abs(cz - az) > edge;
    const pivot = splitX ? vertex(ax + dx, az) : b;
    let previous = a;
    if (splitZ)
      for (let z = az + dz; z !== cz; z += dz) {
        const next = vertex(ax, z);
        indices.push(previous, next, pivot);
        previous = next;
      }
    indices.push(previous, c, pivot);
    if (splitX) {
      previous = pivot;
      for (let x = ax + dx; x !== bx; x += dx) {
        const next = vertex(x + dx, az);
        indices.push(previous, c, next);
        previous = next;
      }
    }
  }
  for (let x = x0; x < x1; x += stride)
    for (let z = z0; z < z1; z += stride) {
      const right = Math.min(x + stride, x1),
        front = Math.min(z + stride, z1);
      patch(x, z, right, front);
      if (stride === 1) indices.push(vertex(x, front), vertex(right, front), vertex(right, z));
      else patch(right, front, x, z);
    }
}

/** Project the level onto its target triangles before retaining the coarser vertices. */
function reduceSurface(
  { positions, normals }: Surface,
  midpoints: Uint32Array,
  parents: Uint32Array,
) {
  const positionDeltas = new Float32Array(positions.length);
  const normalDeltas = new Float32Array(normals.length);
  let deviation = 0;
  for (let j = 0; j < midpoints.length; j += 3) {
    const i = 3 * midpoints[j]!;
    const a = 3 * midpoints[j + 1]!;
    const b = 3 * midpoints[j + 2]!;
    const height = (positions[a + 1]! + positions[b + 1]!) / 2;
    positionDeltas[i + 1] = height - positions[i + 1]!;
    deviation = Math.max(deviation, Math.abs(positionDeltas[i + 1]!));
    for (let k = 0; k < 3; k++) {
      const n = (normals[a + k]! + normals[b + k]!) / 2;
      normalDeltas[i + k] = n - normals[i + k]!;
    }
  }
  const count = parents.length;
  const nextPositions = new Float32Array(count * 3);
  const nextNormals = new Float32Array(count * 3);
  const tangents = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    const parent = 3 * parents[i]!;
    for (let k = 0; k < 3; k++) {
      nextPositions[3 * i + k] = positions[parent + k]! + positionDeltas[parent + k]!;
      nextNormals[3 * i + k] = normals[parent + k]! + normalDeltas[parent + k]!;
    }
    tangent(nextNormals, tangents, i);
  }
  return {
    positionDeltas,
    normalDeltas,
    deviation,
    next: { positions: nextPositions, normals: nextNormals, tangents },
  };
}

function levels<I extends Indices>(
  { bounds, sources, uv, indices, morph }: Layout<I>,
  attributes: Surface,
  prior?: HeightfieldMesh<I>,
): HeightfieldMesh<I> {
  const { positions, normals, tangents, colors } = attributes;
  const mesh = { positions, normals, tangents, colors, bounds, sources, uv, indices };
  if (!morph) return mesh;
  const { midpoints, next } = morph;
  const reduced =
    prior?.morph && positions === prior.positions && normals === prior.normals
      ? prior.morph
      : reduceSurface(attributes, midpoints, next.sources);
  const nextColors =
    colors === prior?.colors
      ? prior?.morph?.next.colors
      : colors && next.sources.map((parent) => colors[parent]!);
  const coarse = levels(next, { ...reduced.next, colors: nextColors }, prior?.morph?.next);
  return { ...mesh, morph: { ...reduced, midpoints, next: coarse } };
}

/** Reuse a tile's topology across immutable revisions with the same dimensions. */
export function updateHeightfieldMesh<I extends Indices>(
  mesh: HeightfieldMesh<I>,
  previous: Heightfield3D,
  next: Heightfield3D,
): HeightfieldMesh<I> {
  if (previous === next) return mesh;
  if (
    previous.columns !== next.columns ||
    previous.rows !== next.rows ||
    previous.width !== next.width ||
    previous.depth !== next.depth
  )
    throw new RangeError("[math] heightfield dimensions changed");
  checkSamples(next);
  const region = changes.get(next)?.get(previous);
  const tile = mesh.bounds;
  if (
    region &&
    (region.x1 < tile.x0 || region.z1 < tile.z0 || region.x0 > tile.x1 || region.z0 > tile.z1)
  )
    return mesh;
  const attributes = surface(mesh, next, mesh, previous);
  return attributes === mesh ? mesh : levels(mesh, attributes, mesh);
}

/** Subsample the interior, retaining the exact perimeter and the source diagonal. */
export function heightfieldMesh(
  field: Heightfield3D,
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  stride: number,
  morph: boolean,
  typedIndices: true,
): HeightfieldBuffers;
export function heightfieldMesh(
  field: Heightfield3D,
  x0?: number,
  z0?: number,
  x1?: number,
  z1?: number,
  stride?: number,
  morph?: boolean,
  typedIndices?: false,
): HeightfieldMesh<number[]>;
export function heightfieldMesh(
  field: Heightfield3D,
  x0 = 0,
  z0 = 0,
  x1 = field.columns,
  z1 = field.rows,
  stride = 1,
  morph = false,
  typedIndices = false,
): HeightfieldMesh<Indices> {
  const { columns, rows, width, depth } = field;
  if (
    ![columns, rows, x0, z0, x1, z1, stride].every(Number.isSafeInteger) ||
    x0 < 0 ||
    z0 < 0 ||
    x1 > columns ||
    z1 > rows ||
    x0 >= x1 ||
    z0 >= z1 ||
    stride < 1 ||
    !(width > 0 && depth > 0 && Number.isFinite(width) && Number.isFinite(depth))
  )
    throw new RangeError("[math] invalid heightfield dimensions, tile or stride");
  checkSamples(field);
  function encode(indices: number[], count: number) {
    if (!typedIndices) return indices;
    // Reserve 0xffff for primitive restart.
    return count <= 0xffff ? new Uint16Array(indices) : new Uint32Array(indices);
  }
  const indices: number[] = [];
  let vertices = new Map<number, number>();
  function vertex(x: number, z: number) {
    const key = x * (rows + 1) + z;
    const present = vertices.get(key);
    if (present !== undefined) return present;
    const index = vertices.size;
    vertices.set(key, index);
    return index;
  }
  // Preserve the original x-major vertex ordering for exact collision exports.
  if (stride === 1) for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) vertex(x, z);
  triangulate(x0, z0, x1, z1, stride, 1, vertex, indices);
  const sources = new Uint32Array(vertices.size);
  const uv = new Float32Array(vertices.size * 2);
  for (const [key, index] of vertices) {
    sources[index] = key;
    uv[index * 2] = (Math.floor(key / (rows + 1)) / columns - 0.5) * width;
    uv[index * 2 + 1] = ((key % (rows + 1)) / rows - 0.5) * depth;
  }
  const bounds = { x0, z0, x1, z1 };
  const layout: Layout<Indices> = { bounds, sources, uv, indices: encode(indices, vertices.size) };
  let level = layout;
  while (morph) {
    // Retain a strip around the next regular grid. Its outer fans and
    // partial cells stay intact while its inner edge follows the morph.
    const step = 2 * stride;
    x0 += stride;
    z0 += stride;
    x1 = x0 + Math.floor((x1 - stride - x0) / step) * step;
    z1 = z0 + Math.floor((z1 - stride - z0) / step) * step;
    if (x1 <= x0 || z1 <= z0) break;
    const at = (x: number, z: number) => vertices.get(x * (rows + 1) + z)!;
    const interior = new Uint8Array(vertices.size);
    const nx = (x1 - x0) / step,
      nz = (z1 - z0) / step;
    // All but the (nx + 1) * (nz + 1) coarse grid points move to an edge midpoint.
    const midpoints = new Uint32Array(3 * (3 * nx * nz + nx + nz));
    let target = 0;
    for (let x = x0; x <= x1; x += stride) {
      for (let z = z0; z <= z1; z += stride) {
        const i = at(x, z);
        interior[i] = 1;
        const dx = (x - x0) % step,
          dz = (z - z0) % step;
        if (!dx && !dz) continue;
        // An odd/odd point lies on 01 -> 10, never on a bilinear patch.
        midpoints[target++] = i;
        midpoints[target++] = at(x - dx, z + dz);
        midpoints[target++] = at(x + dx, z - dz);
      }
    }
    const reduced: number[] = [];
    const original = level.indices;
    for (let i = 0; i < original.length; i += 3) {
      const a = original[i]!,
        b = original[i + 1]!,
        c = original[i + 2]!;
      if (!interior[a] || !interior[b] || !interior[c]) reduced.push(a, b, c);
    }
    triangulate(x0, z0, x1, z1, step, stride, at, reduced);
    const remap = new Int32Array(vertices.size).fill(-1);
    let count = 0;
    for (let i = 0; i < reduced.length; i++) {
      const old = reduced[i]!;
      if (remap[old] === -1) remap[old] = count++;
      reduced[i] = remap[old]!;
    }
    const parents = new Uint32Array(count);
    const nextUV = new Float32Array(count * 2);
    const retained = new Map<number, number>();
    for (const [key, old] of vertices) {
      const i = remap[old]!;
      if (i === -1) continue;
      retained.set(key, i);
      parents[i] = old;
      nextUV[2 * i] = level.uv[2 * old]!;
      nextUV[2 * i + 1] = level.uv[2 * old + 1]!;
    }
    const next: Layout<Indices> = {
      bounds,
      sources: parents,
      uv: nextUV,
      indices: encode(reduced, count),
    };
    level.morph = { midpoints, next };
    vertices = retained;
    level = next;
    stride = step;
  }
  return levels(layout, surface(layout, field));
}
