/** Centered Y-up surface. Samples run along Z first, then X. */
export interface Heightfield3D {
  readonly columns: number;
  readonly rows: number;
  readonly width: number;
  readonly depth: number;
  readonly heights: ArrayLike<number>;
}

/** Subsample the interior, retaining the exact perimeter and the source diagonal. */
export function heightfieldMesh(
  field: Heightfield3D,
  x0 = 0,
  z0 = 0,
  x1 = field.columns,
  z1 = field.rows,
  stride = 1,
) {
  const { columns, rows, width, depth, heights } = field;
  if (
    ![columns, rows, x0, z0, x1, z1, stride].every(Number.isSafeInteger) ||
    x0 < 0 ||
    z0 < 0 ||
    x1 > columns ||
    z1 > rows ||
    x0 >= x1 ||
    z0 >= z1 ||
    stride < 1 ||
    !(width > 0 && depth > 0 && Number.isFinite(width) && Number.isFinite(depth)) ||
    heights.length !== (columns + 1) * (rows + 1)
  )
    throw new RangeError("[math] invalid heightfield dimensions, tile or stride");
  const positions: number[] = [],
    normals: number[] = [],
    indices: number[] = [],
    uv: number[] = [];
  const vertices = new Map<number, number>();
  function sample(x: number, z: number) {
    const i = x * (rows + 1) + z;
    const value = Math.fround(heights[i]!);
    if (!Number.isFinite(value)) throw new RangeError("[math] nonfinite heightfield sample " + i);
    return value;
  }
  function vertex(x: number, z: number) {
    const key = x * (rows + 1) + z;
    const present = vertices.get(key);
    if (present !== undefined) return present;
    const index = vertices.size;
    vertices.set(key, index);
    const px = (x / columns - 0.5) * width,
      pz = (z / rows - 0.5) * depth;
    positions.push(px, sample(x, z), pz);
    uv.push(px, pz);
    const left = Math.max(0, x - 1),
      right = Math.min(columns, x + 1),
      back = Math.max(0, z - 1),
      front = Math.min(rows, z + 1);
    const nx = ((sample(left, z) - sample(right, z)) * columns) / ((right - left) * width);
    const nz = ((sample(x, back) - sample(x, front)) * rows) / ((front - back) * depth);
    const length = Math.sqrt(nx * nx + 1 + nz * nz);
    normals.push(nx / length, 1 / length, nz / length);
    return index;
  }
  // Split each coarse cell into two triangles. If both exposed legs need
  // intermediate samples, fan from the first interior point of one leg.
  function patch(ax: number, az: number, bx: number, cz: number) {
    const a = vertex(ax, az),
      b = vertex(bx, az),
      c = vertex(ax, cz);
    const dx = Math.sign(bx - ax),
      dz = Math.sign(cz - az);
    const splitX = (az === z0 || az === z1) && Math.abs(bx - ax) > 1;
    const splitZ = (ax === x0 || ax === x1) && Math.abs(cz - az) > 1;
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
  // Preserve the original x-major vertex ordering for exact collision exports.
  if (stride === 1) for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) vertex(x, z);
  for (let x = x0; x < x1; x += stride)
    for (let z = z0; z < z1; z += stride) {
      const right = Math.min(x + stride, x1),
        front = Math.min(z + stride, z1);
      patch(x, z, right, front);
      if (stride === 1) indices.push(vertex(x, front), vertex(right, front), vertex(right, z));
      else patch(right, front, x, z);
    }
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    uv: new Float32Array(uv),
    indices,
  };
}
