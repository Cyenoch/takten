import type {
  AnyScalarFieldDef,
  ComponentSchema,
  ComponentSnapshot,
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
  const fields = Object.entries(schema).map(([field, def]) => {
    const element: AnyScalarFieldDef = def.isFixedArray ? def.element : def;
    if (element.kind === "eid") {
      throw new Error(
        `[net] "${name}.${field}" is an entity, which has another id on each machine; send Networked.id instead`,
      );
    }
    const count = def.isFixedArray ? def.length : 1;
    const scalar = SCALARS[element.kind];
    return {
      field,
      isArray: def.isFixedArray,
      count,
      scalar,
      kind: element.kind,
      size: element.byteSize,
    };
  });
  const byteLength = fields.reduce((sum, f) => sum + f.count * f.size, 0);
  return {
    byteLength,
    signature: `${name}(${fields.map((f) => `${f.field}:${f.kind}${f.isArray ? f.count : ""}`).join()})`,
    encode(values, of) {
      const out = new Uint8Array(byteLength);
      const view = new DataView(out.buffer);
      let at = 0;
      for (const { field, isArray, scalar, size, kind } of fields) {
        const value = values[field];
        const list = isArray ? (value as (number | boolean)[]) : [value as number | boolean];
        for (const item of list) {
          if (!Number.isFinite(rounded(kind, Number(item)))) {
            throw new Error(`[net] ${of}: ${name}.${field} is ${item}, which cannot be sent`);
          }
          scalar.write(view, at, Number(item));
          at += size;
        }
      }
      return out;
    },
    decode(bytes) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, byteLength);
      const out: Record<string, unknown> = {};
      let at = 0;
      for (const { field, isArray, count, scalar, size } of fields) {
        const list = Array.from({ length: count }, (_, i) => scalar.read(view, at + i * size));
        at += count * size;
        out[field] = isArray ? list : list[0];
      }
      return out as Values;
    },
  };
}
