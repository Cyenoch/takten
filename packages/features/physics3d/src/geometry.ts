import { decodeUtf8, encodeUtf8, xxHash32Words } from "@takten/ecs";

type Shape<F, I> = { readonly name: string } & (
  | ({
      readonly vertices: F;
      /** Owning collision output, excluded from the physical fingerprint. */
      readonly recipe?: string;
    } & ({ readonly kind: "hull" } | { readonly kind: "trimesh"; readonly indices: I }))
  | {
      readonly kind: "heightfield";
      readonly rows: number;
      readonly columns: number;
      readonly width: number;
      readonly depth: number;
      readonly heights: F;
    }
);

export type GeometryInput3D = Shape<
  readonly number[] | Float32Array,
  readonly number[] | Uint32Array
>;
export type GeometryShape3D = Shape<Float32Array, Uint32Array>;
export interface GeometryCatalog3D {
  readonly fingerprint: string;
  readonly shapes: readonly GeometryShape3D[];
}

function invalid(name: string, reason: string): never {
  throw new Error(`[physics3d] geometry "${name}": ${reason}`);
}

function floats(
  name: string,
  field: string,
  input: readonly number[] | Float32Array,
): Float32Array {
  const result = new Float32Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const value = input[i]!;
    if (!Number.isFinite(value) || !Number.isFinite(Math.fround(value))) {
      invalid(name, `${field}[${i}] must be a finite float32`);
    }
    result[i] = value;
  }
  return result;
}

function normal(v: Float32Array, a: number, b: number, c: number) {
  const ux = v[b]! - v[a]!;
  const uy = v[b + 1]! - v[a + 1]!;
  const uz = v[b + 2]! - v[a + 2]!;
  const vx = v[c]! - v[a]!;
  const vy = v[c + 1]! - v[a + 1]!;
  const vz = v[c + 2]! - v[a + 2]!;
  return { x: uy * vz - uz * vy, y: uz * vx - ux * vz, z: ux * vy - uy * vx };
}

// Find a line, then a plane through it, then a point outside the plane.
function hasVolume(v: Float32Array): boolean {
  let b = 3;
  while (b < v.length && v[b] === v[0] && v[b + 1] === v[1] && v[b + 2] === v[2]) b += 3;
  for (let c = b + 3; c < v.length; c += 3) {
    const n = normal(v, 0, b, c);
    if (n.x === 0 && n.y === 0 && n.z === 0) continue;
    for (let d = c + 3; d < v.length; d += 3) {
      const x = n.x * (v[d]! - v[0]!);
      const y = n.y * (v[d + 1]! - v[1]!);
      const z = n.z * (v[d + 2]! - v[2]!);
      if (Math.abs(x + y + z) > 8 * Number.EPSILON * (Math.abs(x) + Math.abs(y) + Math.abs(z)))
        return true;
    }
    return false;
  }
  return false;
}

function span(name: string, field: string, value: number): number {
  if (
    !Number.isFinite(value) ||
    !(Math.fround(value) > 0) ||
    !Number.isFinite(Math.fround(value))
  ) {
    invalid(name, `${field} must be positive and finite in float32`);
  }
  return Math.fround(value);
}

function normalize(shape: GeometryInput3D): GeometryShape3D {
  const { name, kind } = shape;
  if (kind === "heightfield") {
    const { rows, columns } = shape;
    if (!Number.isSafeInteger(rows) || rows < 1 || !Number.isSafeInteger(columns) || columns < 1) {
      invalid(name, "rows and columns must be positive integer cell counts");
    }
    const count = (rows + 1) * (columns + 1);
    const samples = shape.heights;
    if (count !== samples.length)
      invalid(name, `heights needs ${count} samples, got ${samples.length}`);
    const width = span(name, "width", shape.width);
    const depth = span(name, "depth", shape.depth);
    return { name, kind, rows, columns, width, depth, heights: floats(name, "heights", samples) };
  }
  if (kind !== "hull" && kind !== "trimesh") invalid(name, `unknown kind "${kind}"`);
  const vertices = floats(name, "vertices", shape.vertices);
  if (vertices.length % 3 !== 0) invalid(name, "vertices must be XYZ triples");
  if (kind === "hull") {
    if (!hasVolume(vertices)) invalid(name, "hull vertices must enclose a nonzero volume");
    return { name, kind, vertices, ...(shape.recipe && { recipe: shape.recipe }) };
  }
  const source = shape.indices;
  const indices = new Uint32Array(source.length);
  if (!indices.length || indices.length % 3 !== 0)
    invalid(name, "indices must contain complete triangles");
  for (let i = 0; i < indices.length; i++) {
    const index = source[i]!;
    if (!Number.isInteger(index) || index < 0 || index >= vertices.length / 3) {
      invalid(
        name,
        `triangle ${Math.floor(i / 3)} indices[${i}] references invalid vertex ${index}`,
      );
    }
    indices[i] = index;
    if (i % 3 === 2) {
      const n = normal(vertices, 3 * indices[i - 2]!, 3 * indices[i - 1]!, 3 * index);
      if (n.x === 0 && n.y === 0 && n.z === 0)
        invalid(name, `triangle ${Math.floor(i / 3)} has zero area`);
    }
  }
  return { name, kind, vertices, indices, ...(shape.recipe && { recipe: shape.recipe }) };
}

// Typed array elements cannot be frozen. Give a solver its own buffer when it creates a shape.
function freezeShape(shape: GeometryShape3D): GeometryShape3D {
  if (shape.kind === "heightfield") {
    const { heights, ...grid } = shape;
    return Object.freeze({
      ...grid,
      get heights() {
        return heights.slice();
      },
    });
  }
  const { name, kind, vertices, recipe } = shape;
  if (kind === "hull")
    return Object.freeze({
      name,
      kind,
      ...(recipe && { recipe }),
      get vertices() {
        return vertices.slice();
      },
    });
  const { indices } = shape;
  return Object.freeze({
    name,
    kind,
    ...(recipe && { recipe }),
    get vertices() {
      return vertices.slice();
    },
    get indices() {
      return indices.slice();
    },
  });
}

// xxHash32Words consumes logical little-endian words. A same-host bit cast retains float32 bits.
function signature(shape: GeometryShape3D, name: Uint8Array) {
  const data = shape.kind === "heightfield" ? shape.heights : shape.vertices;
  const indices = shape.kind === "trimesh" ? shape.indices : undefined;
  const header =
    shape.kind === "heightfield"
      ? [
          shape.rows,
          shape.columns,
          ...new Uint32Array(new Float32Array([shape.width, shape.depth]).buffer),
        ]
      : [];
  const kind = { hull: 1, trimesh: 2, heightfield: 3 }[shape.kind];
  const words = new Uint32Array(4 + header.length + Math.ceil(name.length / 4));
  words.set([kind, data.length, indices?.length ?? 0, name.length, ...header]);
  const start = 4 + header.length;
  for (let i = 0; i < name.length; i++) {
    const word = start + (i >>> 2);
    words[word] = words[word]! | (name[i]! << (8 * (i % 4)));
  }
  const digest = (seed: number) => {
    const hash = xxHash32Words(new Uint32Array(data.buffer), xxHash32Words(words, seed));
    return indices ? xxHash32Words(indices, hash) : hash;
  };
  return digest(0).toString(16).padStart(8, "0") + digest(1).toString(16).padStart(8, "0");
}

/** Stable zero-based indices in unsigned UTF-8 order. Each shape retains its input vertex and sample order. */
export function geometryCatalog3D(input: readonly GeometryInput3D[] = []): GeometryCatalog3D {
  const entries = input.map((shape) => {
    const { name } = shape;
    if (typeof name !== "string" || !name.trim()) invalid(name, "expected a nonempty name");
    const bytes = encodeUtf8(name);
    if (decodeUtf8(bytes) !== name) invalid(name, "invalid Unicode name");
    return { shape, bytes };
  });
  entries.sort(({ bytes: a }, { bytes: b }) => {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      if (a[i] !== b[i]) return a[i]! - b[i]!;
    }
    return a.length - b.length;
  });
  const fingerprints: string[] = [];
  const shapes = Object.freeze(
    entries.map(({ shape, bytes }, i) => {
      if (entries[i - 1]?.shape.name === shape.name) invalid(shape.name, "duplicate name");
      const normalized = normalize(shape);
      fingerprints.push(signature(normalized, bytes));
      return freezeShape(normalized);
    }),
  );
  return Object.freeze({ shapes, fingerprint: fingerprints.join(".") });
}

/** The first differing zero-based index, or -1 for equal ordered catalogs. */
export function geometryDifference3D(
  authored: { readonly fingerprint: string; readonly names: readonly string[] },
  configured: { readonly fingerprint: string; readonly names: readonly string[] },
): number {
  const left = authored.fingerprint.split(".");
  const right = configured.fingerprint.split(".");
  const length = Math.max(
    authored.names.length,
    configured.names.length,
    left.length,
    right.length,
  );
  for (let i = 0; i < length; i++) {
    if (left[i] !== right[i] || authored.names[i] !== configured.names[i]) return i;
  }
  return -1;
}
