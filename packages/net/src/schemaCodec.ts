import type {
  ComponentSchema,
  ComponentSnapshot,
  FieldDef,
  FieldSnapshotValue,
  ScalarFieldKind,
} from "@takten/ecs";

import { MalformedMessage } from "./bytes";

/** Field values as `world.get` returns them and `world.set` takes them. */
export type Values = ComponentSnapshot<ComponentSchema>;

interface Scalar {
  read(view: DataView, at: number): number | boolean;
  write(view: DataView, at: number, value: number): void;
}

const float = (value: number) => {
  if (!Number.isFinite(value)) throw new MalformedMessage("a number is not finite");
  return value;
};

/** What would arrive in a field of this kind. */
const rounded = (kind: ScalarFieldKind, value: number) =>
  kind === "f32" ? Math.fround(value) : value;

const SCALARS: Readonly<Record<Exclude<ScalarFieldKind, "eid">, Scalar>> = {
  f32: {
    read: (v, at) => float(v.getFloat32(at, true)),
    write: (v, at, x) => v.setFloat32(at, x, true),
  },
  f64: {
    read: (v, at) => float(v.getFloat64(at, true)),
    write: (v, at, x) => v.setFloat64(at, x, true),
  },
  i32: { read: (v, at) => v.getInt32(at, true), write: (v, at, x) => v.setInt32(at, x, true) },
  u32: { read: (v, at) => v.getUint32(at, true), write: (v, at, x) => v.setUint32(at, x, true) },
  i16: { read: (v, at) => v.getInt16(at, true), write: (v, at, x) => v.setInt16(at, x, true) },
  u16: { read: (v, at) => v.getUint16(at, true), write: (v, at, x) => v.setUint16(at, x, true) },
  i8: { read: (v, at) => v.getInt8(at), write: (v, at, x) => v.setInt8(at, x) },
  u8: { read: (v, at) => v.getUint8(at), write: (v, at, x) => v.setUint8(at, x) },
  bool: { read: (v, at) => v.getUint8(at) !== 0, write: (v, at, x) => v.setUint8(at, x) },
};

/** Fixed-size bytes for the fields of one ECS schema. */
export interface SchemaCodec {
  readonly byteLength: number;
  /** Equal on two machines when they agree on the bytes. */
  readonly signature: string;
  /** Throws for a number that is not finite. `of` says whose values these are. */
  encode(values: Values, of: string): Uint8Array;
  decode(bytes: Uint8Array): Values;
}

export function schemaCodec(name: string, schema: ComponentSchema): SchemaCodec {
  const fields = Object.entries(schema);
  for (const [field, def] of fields) {
    const scalar = def.isFixedArray ? def.element : def;
    if (scalar.kind === "eid")
      throw new Error(
        "[net] " +
          name +
          "." +
          field +
          " is an entity, which has another id on each machine; send Networked.id instead",
      );
  }
  const layout = fixedLayout(fields);
  return {
    byteLength: layout.byteLength,
    signature: JSON.stringify([name, layout.signature]),
    encode(values, of) {
      try {
        return encodeFixed(layout, values);
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        throw new RangeError("[net] " + of + ": " + name + "." + error.message.slice(6), {
          cause: error,
        });
      }
    },
    decode: (bytes) => decodeFixed(layout, bytes),
  };
}

export interface FieldRules {
  /** Wire integer = round((value - origin) * scale). Bounds are in wire units. */
  readonly scale?: number;
  readonly origin?: number;
  readonly min?: number;
  readonly max?: number;
  /** Bit names in ascending order. Unnamed high bits are reserved. */
  readonly flags?: readonly string[];
  /** Labeled numeric codes, starting at min (default zero). */
  readonly codes?: readonly string[];
  /** Reuse the previous value for up to two missing commands. */
  readonly hold?: "movement" | "facing";
}
export type LayoutField<K extends string = string> = readonly [K, FieldDef, FieldRules?];
export type LayoutValue<F extends readonly LayoutField[]> = {
  [D in F[number] as D[0]]: FieldSnapshotValue<D[1]>;
};
export type DecodeResult<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "malformed"; readonly field: string; readonly offset: number };

export interface FixedLayout<T> {
  readonly signature: string;
  readonly byteLength: number;
  readonly fields: readonly LayoutColumn[];
  readonly encode: (value: T, target: Uint8Array) => void;
  readonly decode: (source: Uint8Array) => DecodeResult<T>;
  readonly substitute: (previous?: T) => T;
}

export interface LayoutColumn {
  readonly name: string;
  readonly offset: number;
  readonly def: FieldDef;
  readonly rules: FieldRules;
}
const bounds = {
  i8: [-128, 127],
  u8: [0, 255],
  i16: [-32768, 32767],
  u16: [0, 65535],
  i32: [-2147483648, 2147483647],
  u32: [0, 4294967295],
  bool: [0, 1],
  f32: [-3.4028234663852886e38, 3.4028234663852886e38],
  f64: [-Number.MAX_VALUE, Number.MAX_VALUE],
} as const;

function compileColumn([name, def, options = {}]: LayoutField, offset: number) {
  const field = def.isFixedArray ? def.element : def;
  const { kind, byteSize: size, symbols, defaultValue } = field;
  const fail = (detail: string): never => {
    throw new RangeError("[net] " + name + " at byte " + offset + ": " + detail);
  };
  if (kind === "eid" || field.stringBytes !== undefined)
    throw new Error(
      "[net] " + name + " requires a portable scalar, use Networked.id for an entity",
    );
  const { scale, origin = 0, flags, codes } = options;
  const integer = kind !== "f32" && kind !== "f64";
  const [low, high] = bounds[kind];
  const min = options.min ?? (codes ? 0 : low);
  const max =
    options.max ?? (codes ? min + codes.length - 1 : flags ? 2 ** flags.length - 1 : high);
  if (
    !Number.isFinite(min) ||
    !Number.isFinite(max) ||
    min < low ||
    max > high ||
    min > max ||
    (integer && (!Number.isInteger(min) || !Number.isInteger(max)))
  )
    fail("range " + min + ".." + max + " outside " + low + ".." + high);
  if (
    !Number.isFinite(origin) ||
    (scale === undefined
      ? origin !== 0
      : !integer ||
        !Number.isFinite(scale) ||
        scale <= 0 ||
        !Number.isFinite(low / scale + origin) ||
        !Number.isFinite(high / scale + origin))
  )
    fail("invalid quantization");
  const labels = flags ?? codes;
  if (
    labels &&
    (!labels.length ||
      new Set(labels).size !== labels.length ||
      labels.some((x) => !x) ||
      !integer ||
      scale !== undefined ||
      (flags && (codes || low !== 0 || flags.length > size * 8 || max !== 2 ** flags.length - 1)) ||
      (codes && max - min + 1 !== codes.length))
  )
    fail("invalid flags or codes");
  if (
    (symbols || kind === "bool") &&
    (scale !== undefined || labels || min !== low || max !== high)
  )
    fail("incompatible scalar rules");
  if (options.hold && (kind === "bool" || flags || codes || symbols))
    fail("only movement and facing scalars may be held");
  const rules = Object.freeze({
    ...options,
    ...(flags && { flags: Object.freeze([...flags]) }),
    ...(codes && { codes: Object.freeze([...codes]) }),
  });
  const count = def.isFixedArray ? def.length : 1;
  const scalar = SCALARS[kind];
  const valid = (n: number) =>
    n >= min && n <= max && (!integer || Number.isInteger(n)) && (!symbols || n < symbols.length);
  const wire = (value: unknown) => {
    let n = symbols
      ? symbols.indexOf(value as string)
      : kind === "bool"
        ? typeof value === "boolean"
          ? Number(value)
          : NaN
        : typeof value === "number"
          ? value
          : NaN;
    if (scale !== undefined) {
      n = (n - origin) * scale;
      n = Math.sign(n) * Math.round(Math.abs(n));
    }
    n = rounded(kind, n);
    if (!valid(n))
      throw new RangeError(
        "[net] " +
          name +
          " is " +
          String(value) +
          " at byte " +
          offset +
          ", expected " +
          min +
          ".." +
          max,
      );
    return n;
  };
  const read = (view: DataView, at: number) => {
    const n = kind === "bool" ? view.getUint8(at) : Number(scalar.read(view, at));
    if (!valid(n)) return undefined;
    if (symbols) return symbols[n];
    if (kind === "bool") return n === 1;
    return scale === undefined ? n : n / scale + origin;
  };
  const descriptor = def.isFixedArray
    ? Object.freeze({ ...def, element: Object.freeze({ ...def.element }) })
    : Object.freeze({ ...def });
  return {
    name,
    def: descriptor,
    rules,
    offset,
    size,
    count,
    scalar,
    wire,
    read,
    defaultValue,
    signature: [
      name,
      kind,
      def.isFixedArray ? count : null,
      defaultValue,
      symbols,
      min,
      max,
      scale,
      origin,
      flags,
      codes,
      rules.hold,
    ],
  };
}

/** Ordered scalar and fixed-array layout. Defaults supply neutral command values. */
export function fixedLayout<const F extends readonly LayoutField[]>(
  descriptors: F,
  invariant?: {
    readonly version: string;
    readonly invalidField: (value: LayoutValue<F>) => keyof LayoutValue<F> | undefined;
  },
): FixedLayout<LayoutValue<F>> {
  type T = LayoutValue<F>;
  let byteLength = 0;
  const names = new Set<string>();
  const fields = descriptors.map((descriptor) => {
    const column = compileColumn(descriptor, byteLength);
    if (!column.name || names.has(column.name))
      throw new Error("[net] empty or duplicate field " + column.name);
    names.add(column.name);
    byteLength += column.size * column.count;
    return Object.freeze(column);
  });
  const invalidField = invariant?.invalidField;
  const signature = JSON.stringify([fields.map((f) => f.signature), invariant?.version]);
  const malformed = (field: string, offset: number) => ({
    kind: "malformed" as const,
    field,
    offset,
  });
  const check = (value: T) => {
    const name = invalidField?.(value);
    return name === undefined
      ? undefined
      : malformed(String(name), fields.find((f) => f.name === name)?.offset ?? 0);
  };
  const layout: FixedLayout<T> = {
    fields: Object.freeze(
      fields.map(({ name, offset, def, rules }) => Object.freeze({ name, offset, def, rules })),
    ),
    signature,
    byteLength,
    encode(value, target) {
      if (target.length !== byteLength)
        throw new RangeError(
          "[net] layout requires " + byteLength + " bytes, got " + target.length,
        );
      const view = new DataView(new ArrayBuffer(byteLength));
      for (const f of fields) {
        const item = value[f.name as keyof T];
        if (f.def.isFixedArray) {
          if (!Array.isArray(item) || item.length !== f.count)
            throw new RangeError("[net] " + f.name + " requires " + f.count + " items");
          for (let i = 0; i < f.count; i++)
            f.scalar.write(view, f.offset + i * f.size, f.wire(item[i]));
        } else f.scalar.write(view, f.offset, f.wire(item));
      }
      const bad = check(value);
      if (bad) throw new RangeError("[net] invalid " + bad.field + " at byte " + bad.offset);
      target.set(new Uint8Array(view.buffer));
    },
    decode(source) {
      const view = new DataView(source.buffer, source.byteOffset, source.length);
      const value: Record<string, unknown> = Object.create(null);
      for (const f of fields) {
        const array = f.def.isFixedArray ? ([] as unknown[]) : undefined;
        for (let i = 0; i < f.count; i++) {
          const at = f.offset + i * f.size;
          if (at + f.size > source.length) return malformed(f.name, at);
          try {
            const item = f.read(view, at);
            if (item === undefined) return malformed(f.name, at);
            if (array) array.push(item);
            else value[f.name] = item;
          } catch (error) {
            if (!(error instanceof MalformedMessage)) throw error;
            return malformed(f.name, at);
          }
        }
        if (array) value[f.name] = array;
      }
      if (source.length !== byteLength) return malformed("$end", byteLength);
      return check(value as T) ?? { kind: "ok", value: value as T };
    },
    substitute(previous) {
      const out: Record<string, unknown> = Object.create(null);
      for (const f of fields) {
        const held = previous && f.rules.hold ? previous[f.name as keyof T] : undefined;
        out[f.name] = f.def.isFixedArray
          ? Array.isArray(held)
            ? held.slice()
            : Array(f.count).fill(f.defaultValue)
          : (held ?? f.defaultValue);
      }
      return out as T;
    },
  };
  return Object.freeze(layout);
}

export function encodeFixed<T>(layout: FixedLayout<T>, value: T): Uint8Array {
  const bytes = new Uint8Array(layout.byteLength);
  layout.encode(value, bytes);
  return bytes;
}
export function decodeFixed<T>(layout: FixedLayout<T>, source: Uint8Array): T {
  const decoded = layout.decode(source);
  if (decoded.kind === "malformed")
    throw new MalformedMessage("invalid " + decoded.field + " at byte " + decoded.offset);
  return decoded.value;
}
