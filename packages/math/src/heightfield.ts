/** Centered Y-up surface. Samples run along Z first, then X. */
export interface Heightfield3D {
  readonly columns: number;
  readonly rows: number;
  readonly width: number;
  readonly depth: number;
  readonly heights: ArrayLike<number>;
}

interface HeightfieldMesh {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly tangents: Float32Array;
  readonly uv: Float32Array;
  readonly indices: number[];
  /** Relative targets keep untouched vertices bit-identical at every weight. */
  morph?: {
    positionDeltas: Float32Array;
    normalDeltas: Float32Array;
    deviation: number;
    next: HeightfieldMesh;
  };
}

function tangentFrame(normals: Float32Array) {
  // UV increases along +X and +Z. In a Y-up frame N × T points toward -Z.
  const tangents = new Float32Array((normals.length / 3) * 4);
  for (let i = 0, t = 0; i < normals.length; i += 3, t += 4) {
    const x = normals[i + 1]!,
      y = -normals[i]!;
    const length = Math.sqrt(x * x + y * y);
    tangents[t] = x / length;
    tangents[t + 1] = y / length;
    tangents[t + 3] = -1;
  }
  return tangents;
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

/** Subsample the interior, retaining the exact perimeter and the source diagonal. */
export function heightfieldMesh(
  field: Heightfield3D,
  x0 = 0,
  z0 = 0,
  x1 = field.columns,
  z1 = field.rows,
  stride = 1,
  morph = false,
): HeightfieldMesh {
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
  let vertices = new Map<number, number>();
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
  // Preserve the original x-major vertex ordering for exact collision exports.
  if (stride === 1) for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) vertex(x, z);
  triangulate(x0, z0, x1, z1, stride, 1, vertex, indices);
  const normalBuffer = new Float32Array(normals);
  const mesh: HeightfieldMesh = {
    positions: new Float32Array(positions),
    normals: normalBuffer,
    tangents: tangentFrame(normalBuffer),
    uv: new Float32Array(uv),
    indices,
  };

  let level = mesh;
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
    const positionDeltas = new Float32Array(level.positions.length);
    const normalDeltas = new Float32Array(level.normals.length);
    let deviation = 0;
    for (let x = x0; x <= x1; x += stride) {
      for (let z = z0; z <= z1; z += stride) {
        const i = at(x, z);
        interior[i] = 1;
        const dx = (x - x0) % step,
          dz = (z - z0) % step;
        if (!dx && !dz) continue;
        // An odd/odd point lies on 01 -> 10, never on a bilinear patch.
        const a = 3 * at(x - dx, z + dz),
          b = 3 * at(x + dx, z - dz);
        const height = (level.positions[a + 1]! + level.positions[b + 1]!) / 2;
        positionDeltas[3 * i + 1] = height - level.positions[3 * i + 1]!;
        deviation = Math.max(deviation, Math.abs(positionDeltas[3 * i + 1]!));
        for (let k = 0; k < 3; k++) {
          const n = (level.normals[a + k]! + level.normals[b + k]!) / 2;
          normalDeltas[3 * i + k] = n - level.normals[3 * i + k]!;
        }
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
    const nextPositions = new Float32Array(count * 3);
    const nextNormals = new Float32Array(count * 3);
    const nextUV = new Float32Array(count * 2);
    const retained = new Map<number, number>();
    for (const [key, old] of vertices) {
      const i = remap[old]!;
      if (i === -1) continue;
      retained.set(key, i);
      for (let k = 0; k < 3; k++) {
        nextPositions[3 * i + k] = level.positions[3 * old + k]! + positionDeltas[3 * old + k]!;
        nextNormals[3 * i + k] = level.normals[3 * old + k]! + normalDeltas[3 * old + k]!;
      }
      nextUV[2 * i] = level.positions[3 * old]!;
      nextUV[2 * i + 1] = level.positions[3 * old + 2]!;
    }
    const next: HeightfieldMesh = {
      positions: nextPositions,
      normals: nextNormals,
      tangents: tangentFrame(nextNormals),
      uv: nextUV,
      indices: reduced,
    };
    level.morph = { positionDeltas, normalDeltas, deviation, next };
    vertices = retained;
    level = next;
    stride = step;
  }
  return mesh;
}
