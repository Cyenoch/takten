import { xxHash32Words, type Vec3 } from "@takten/math";

/** Seven rows of irradiance and validity, six 4 × 4 visibility faces, then shared corner planes. */
export const probePlaneStart = 7 + 6 * 4 * 4;
export const probeRows = probePlaneStart + 8;
/** Six-bit codes reserve one value for clear space and one per shared plane. */
export const probeDepthMax = 62 - (probeRows - probePlaneStart);
export const probeFaceTolerance = 2 ** -20;
export const maxLightProbes = 4096;
/** Version of both the packed data and the optical capture contract. */
export const lightProbeVersion = 6;

export interface LightProbeData3D {
  readonly version: typeof lightProbeVersion;
  /** Volume-local box size in metres, centered at the origin. */
  readonly size: Readonly<Vec3>;
  /** Probe counts along each local axis, X varying fastest. */
  readonly resolution: Readonly<Vec3>;
  readonly validCount: number;
  /** Immutable after publication. Each probe occupies probeRows consecutive RGBA texels. */
  readonly data: Float32Array;
}

type Grid = Pick<LightProbeData3D, "size" | "resolution">;

// TKPV, version, XYZ counts and XYZ spans. The final word checks the header and payload.
const magic = 0x56504b54;
const header = 8;
const stride = probeRows * 4;
const directions = probeRows - 7;
const record = 28 + directions / 4;
const maxWords = header + maxLightProbes * (record + 4 * directions) + 1;

export function lightProbeCount({ size, resolution }: Grid, name: string): number {
  for (const axis of ["x", "y", "z"] as const) {
    const span = Math.fround(size[axis]);
    if (!Number.isFinite(span) || span <= 0)
      throw new Error(name + ": size." + axis + " must be a positive finite float");
    const count = resolution[axis];
    if (!Number.isInteger(count) || count <= 0)
      throw new Error(name + ": resolution." + axis + " must be a positive integer");
  }
  const count = resolution.x * resolution.y * resolution.z;
  if (count > maxLightProbes)
    throw new Error(name + ": resolution exceeds " + maxLightProbes + " probes");
  return count;
}

function planeRow(data: Float32Array, base: number, row: number) {
  return (
    Number.isInteger(row) &&
    row >= probePlaneStart &&
    row < probeRows &&
    data[base + row * 4 + 3]! >= 0 &&
    data[base + row * 4 + 3]! < 2
  );
}

function depthPlane(code: number) {
  return probePlaneStart + code - probeDepthMax - 1;
}

function depthWord(data: Float32Array, base: number, value: number) {
  if (!Number.isInteger(value) || value >= 0 || value < -0x1000000) return false;
  let word = -value - 1;
  for (let i = 0; i < 4; i++, word >>= 6) {
    const code = word & 63;
    if (code > probeDepthMax && code !== 63 && !planeRow(data, base, depthPlane(code)))
      return false;
  }
  return true;
}

function validateProbe(data: Float32Array, base: number, name: string): number {
  for (let i = 0; i < 27; i++) {
    if (!Number.isFinite(data[base + i]))
      throw new Error(name + ": probe " + base / stride + " non-finite coefficient " + i);
  }
  const valid = data[base + 27]!;
  if (valid !== 0 && valid !== 1)
    throw new Error(name + ": probe " + base / stride + " invalid validity flag");
  for (let i = base + 28; i < base + stride; i += 4) {
    const x = data[i]!,
      y = data[i + 1]!,
      z = data[i + 2]!,
      distance = data[i + 3]!;
    if (distance === 2 && x === 0 && y === 0 && z === 0) continue;
    if (distance < 0 && i < base + probePlaneStart * 4) {
      if (
        depthWord(data, base, x) &&
        depthWord(data, base, y) &&
        depthWord(data, base, z) &&
        depthWord(data, base, distance)
      )
        continue;
      if (
        Number.isInteger(distance) &&
        distance >= -65536 &&
        planeRow(data, base, x) &&
        planeRow(data, base, y) &&
        ((z <= 0 && z >= -1) || planeRow(data, base, z))
      )
        continue;
    }
    const length2 = x * x + y * y + z * z;
    if (!(distance >= 0 && distance <= 2 && Math.abs(length2 - 1) < 1e-5))
      throw new Error(
        name + ": probe " + base / stride + " invalid visibility plane " + (i - base - 28) / 4,
      );
  }
  return valid;
}

/**
 * Lossless storage for signed irradiance. Within a probe, flat walls and open space
 * usually cover many bins. Index each distinct plane once, reserving zero for sky.
 */
export function encodeLightProbeData({
  size,
  resolution,
  data,
}: Grid & { readonly data: Float32Array }): Uint8Array {
  const count = lightProbeCount({ size, resolution }, "light probe bake");
  if (data.length !== count * stride)
    throw new Error("light probe bake: data length does not match resolution");
  const words = new Uint32Array(header + count * (record + 4 * directions) + 1);
  const bytes = new Uint8Array(words.buffer);
  const floats = new Float32Array(words.buffer);
  words.set([magic, lightProbeVersion, resolution.x, resolution.y, resolution.z]);
  floats.set([size.x, size.y, size.z], 5);
  const palette = new Map<string, number>();
  let cursor = header;
  for (let base = 0; base < data.length; base += stride) {
    validateProbe(data, base, "light probe bake");
    floats.set(data.subarray(base, base + 28), cursor);
    const indices = (cursor + 28) * 4;
    cursor += record;
    palette.clear();
    for (let direction = 0; direction < directions; direction++) {
      const plane = base + 28 + direction * 4;
      if (data[plane + 3] === 2 && !data[plane] && !data[plane + 1] && !data[plane + 2]) continue;
      const value = data.subarray(plane, plane + 4);
      const key = value.join(",");
      let index = palette.get(key);
      if (index === undefined) {
        index = palette.size + 1;
        palette.set(key, index);
        floats.set(value, cursor);
        cursor += 4;
      }
      bytes[indices + direction] = index;
    }
  }
  words[cursor] = xxHash32Words(words.subarray(0, cursor));
  return bytes.slice(0, (cursor + 1) * 4);
}

/** Validate a portable bake before publishing it to any renderer. */
export function readLightProbeData(bytes: Uint8Array, name: string): LightProbeData3D {
  const label = "[graphics3D] " + name;
  if (
    bytes.byteLength < (header + 1) * 4 ||
    bytes.byteLength > maxWords * 4 ||
    bytes.byteLength % 4
  )
    throw new Error(label + ": invalid probe file length");
  if (bytes.byteOffset % 4) bytes = Uint8Array.from(bytes);
  const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  const floats = new Float32Array(bytes.buffer, bytes.byteOffset, words.length);
  if (words[0] !== magic) throw new Error(label + ": expected a TKPV light probe volume");
  if (words[1] !== lightProbeVersion)
    throw new Error(
      label +
        ": incompatible light probe version " +
        words[1] +
        ", rebake for version " +
        lightProbeVersion,
    );
  const size = { x: floats[5]!, y: floats[6]!, z: floats[7]! };
  const resolution = { x: words[2]!, y: words[3]!, z: words[4]! };
  const count = lightProbeCount({ size, resolution }, label);
  const end = words.length - 1;
  if (header + count * record > end) throw new Error(label + ": truncated probe table");
  if (words[end] !== xxHash32Words(words.subarray(0, end)))
    throw new Error(label + ": probe checksum mismatch");

  const data = new Float32Array(count * stride);
  let cursor = header;
  let validCount = 0;
  for (let base = 0; base < data.length; base += stride) {
    if (cursor + record > end) throw new Error(label + ": incomplete probe " + base / stride);
    data.set(floats.subarray(cursor, cursor + 28), base);
    const indices = (cursor + 28) * 4;
    cursor += record;
    let planes = 0;
    for (let direction = 0; direction < directions; direction++) {
      const index = bytes[indices + direction]!;
      const target = base + 28 + direction * 4;
      if (index === 0) {
        data[target + 3] = 2;
        continue;
      }
      if (index > planes + 1 || cursor + 4 * index > end)
        throw new Error(label + ": corrupt visibility index for probe " + base / stride);
      planes = Math.max(planes, index);
      const from = cursor + 4 * (index - 1);
      for (let channel = 0; channel < 4; channel++)
        data[target + channel] = floats[from + channel]!;
    }
    cursor += planes * 4;
    validCount += validateProbe(data, base, label);
  }
  if (cursor !== end) throw new Error(label + ": unexpected data after probe table");
  return { version: lightProbeVersion, size, resolution, validCount, data };
}

type Contact = Readonly<Vec3> & { readonly error?: Readonly<Vec3> };

function onProbeSide(
  data: Float32Array,
  offset: number,
  x: number,
  y: number,
  z: number,
  normal: Contact,
) {
  const nx = data[offset]!,
    ny = data[offset + 1]!,
    nz = data[offset + 2]!;
  const distance = x * nx + y * ny + z * nz - data[offset + 3]!;
  // Only the component of the depth interval across this plane can change its side.
  const { error } = normal;
  const contact = 1e-5 + (error ? Math.abs(error.x * nx + error.y * ny + error.z * nz) : 0);
  // At contact use the barrier's own orientation. Tangential displacement and
  // perturbations of the shading normal must not switch sides of a thin wall.
  return (
    distance < -contact ||
    (distance <= contact && nx * normal.x + ny * normal.y + nz * normal.z < 0)
  );
}

function visible(
  data: Float32Array,
  base: number,
  x: number,
  y: number,
  z: number,
  normal: Contact,
) {
  if (!data[base + 27]) return false;
  const ax = Math.abs(x),
    ay = Math.abs(y),
    az = Math.abs(z);
  const major = Math.max(ax, ay, az);
  // Ties prefer X, then Y. The two other axes retain their order on both faces.
  const boundary = Math.fround(major * (1 - probeFaceTolerance));
  const face =
    ax >= boundary ? Number(x < 0) : ay >= boundary ? 2 + Number(y < 0) : 4 + Number(z < 0);
  const scale = 8 / Math.max(face < 2 ? ax : face < 4 ? ay : az, 1e-8);
  const u = Math.min(15, Math.max(0, Math.floor((face < 2 ? y : x) * scale + 8)));
  const v = Math.min(15, Math.max(0, Math.floor((face < 4 ? z : y) * scale + 8)));
  const offset = base + 28 + (face * 16 + (v >> 2) * 4 + (u >> 2)) * 4;
  if (data[offset + 3]! >= 0) return onProbeSide(data, offset, x, y, z, normal);
  if (data[offset]! < 0) {
    // Four six-bit codes per exact 24-bit word. Higher codes retain precise
    // contact with a shared front plane even in a complex direction bin.
    const word = -data[offset + (v & 3)]! - 1;
    const depth = (word >> ((u & 3) * 6)) & 63;
    if (depth === 63) return true;
    if (depth > probeDepthMax)
      return onProbeSide(data, base + depthPlane(depth) * 4, x, y, z, normal);
    return major <= depth / probeDepthMax;
  }
  const mask = -data[offset + 3]! - 1;
  const hole = mask & (1 << ((u & 3) + 4 * (v & 3)));
  const first = data[offset]!,
    second = data[offset + 1]!,
    third = data[offset + 2]!;
  // A negative third component stores the inner clear radius of the first
  // plane. A distinct backing wall still blocks rays through this opening.
  if (third < 0) {
    const transverse = Math.max(face < 2 ? ay : ax, face < 4 ? az : ay);
    if (hole || transverse < Math.fround(-third * major))
      return first === second || onProbeSide(data, base + second * 4, x, y, z, normal);
  } else if (hole) return true;
  return (
    onProbeSide(data, base + first * 4, x, y, z, normal) &&
    (first === second || onProbeSide(data, base + second * 4, x, y, z, normal)) &&
    (third <= 0 || onProbeSide(data, base + third * 4, x, y, z, normal))
  );
}

/** Volume-local reference. The shading normal evaluates irradiance. The oriented
 * geometric normal disambiguates which side of a coincident sheet is visible.
 * depthError is the half interval along a reconstructed ray in local metres. */
export function sampleLightProbe3D(
  { size, resolution, data }: LightProbeData3D,
  point: Readonly<Vec3>,
  normal: Readonly<Vec3>,
  geometricNormal: Readonly<Vec3> = normal,
  depthError?: Readonly<Vec3>,
) {
  const irradiance = { x: 0, y: 0, z: 0 };
  const weights = [0, 0, 0, 0, 0, 0, 0, 0];
  if (
    Math.abs(point.x) > size.x / 2 ||
    Math.abs(point.y) > size.y / 2 ||
    Math.abs(point.z) > size.z / 2
  )
    return { irradiance, weights };
  const length = Math.sqrt(normal.x ** 2 + normal.y ** 2 + normal.z ** 2);
  if (!(length > 0 && Number.isFinite(length)))
    throw new Error("[graphics3D] expected a finite nonzero probe normal");
  const x = normal.x / length,
    y = normal.y / length,
    z = normal.z / length;
  const basis = [1, y, z, x, x * y, y * z, 3 * z * z - 1, x * z, x * x - y * y];
  // Plane coefficients use cell units. Convert the dot product to local metres.
  const contact = {
    x: (geometricNormal.x * resolution.x) / size.x,
    y: (geometricNormal.y * resolution.y) / size.y,
    z: (geometricNormal.z * resolution.z) / size.z,
    error: depthError && {
      x: (depthError.x * resolution.x) / size.x,
      y: (depthError.y * resolution.y) / size.y,
      z: (depthError.z * resolution.z) / size.z,
    },
  };
  const gx = (point.x / size.x + 0.5) * resolution.x - 0.5;
  const gy = (point.y / size.y + 0.5) * resolution.y - 0.5;
  const gz = (point.z / size.z + 0.5) * resolution.z - 0.5;
  const sx = Math.max(0, Math.min(resolution.x - 1, gx));
  const sy = Math.max(0, Math.min(resolution.y - 1, gy));
  const sz = Math.max(0, Math.min(resolution.z - 1, gz));
  let total = 0;
  for (let corner = 0; corner < 8; corner++) {
    const cx = Math.floor(sx) + (corner & 1);
    const cy = Math.floor(sy) + ((corner >> 1) & 1);
    const cz = Math.floor(sz) + (corner >> 2);
    const w = (1 - Math.abs(cx - sx)) * (1 - Math.abs(cy - sy)) * (1 - Math.abs(cz - sz));
    if (!w) continue;
    const base = (cx + resolution.x * (cy + resolution.y * cz)) * stride;
    const dx = gx - cx,
      dy = gy - cy,
      dz = gz - cz;
    if (!visible(data, base, dx, dy, dz, contact)) continue;
    total += w;
    weights[corner] = w;
    for (let band = 0; band < 9; band++) {
      const k = base + band * 3;
      const factor = w * basis[band]!;
      irradiance.x += data[k]! * factor;
      irradiance.y += data[k + 1]! * factor;
      irradiance.z += data[k + 2]! * factor;
    }
  }
  if (total > 0) {
    for (let i = 0; i < 8; i++) weights[i]! /= total;
    irradiance.x = Math.max(0, irradiance.x / total);
    irradiance.y = Math.max(0, irradiance.y / total);
    irradiance.z = Math.max(0, irradiance.z / total);
  }
  return { irradiance, weights };
}
