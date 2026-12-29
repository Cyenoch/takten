import { EcsError, MAX_CAPACITY, NULL_ENTITY, type EntityId } from "./types";
import { utf8ByteLength } from "./utf8";
import type { World } from "./world";

export type ScalarFieldKind =
  "f32" | "f64" | "i32" | "u32" | "i16" | "u16" | "i8" | "u8" | "bool" | "eid";

export interface FieldTypedArrayMap {
  readonly f32: Float32Array;
  readonly f64: Float64Array;
  readonly i32: Int32Array;
  readonly u32: Uint32Array;
  readonly i16: Int16Array;
  readonly u16: Uint16Array;
  readonly i8: Int8Array;
  readonly u8: Uint8Array;
  readonly bool: Uint8Array;
  readonly eid: Uint32Array;
}

export type TypedArrayInstance = FieldTypedArrayMap[ScalarFieldKind];
export type ScalarLogicalValue = number | boolean | string;

export interface ComponentAuthoringMetadata {
  readonly label?: string;
  readonly description?: string;
  readonly group?: string;
  readonly color?: string;
  readonly icon?: string;
  readonly hidden?: boolean;
}

export type FieldRole = "authored" | "state" | "derived";

export interface FieldAuthoringMetadata {
  readonly role?: FieldRole;
  /** Allow a step override of system state during debugging. */
  readonly debug?: boolean;
  /** Systems take ownership of this authored value after initialization. */
  readonly initialOnly?: boolean;
  readonly label?: string;
  readonly description?: string;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly unit?: string;
  readonly color?: boolean;
  readonly hidden?: boolean;
  readonly group?: string;
}

export interface FieldOptions {
  readonly authoring?: FieldAuthoringMetadata;
}

export interface ScalarFieldDef<
  TKind extends ScalarFieldKind = ScalarFieldKind,
  TValue extends ScalarLogicalValue = ScalarLogicalValue,
> {
  readonly kind: TKind;
  readonly defaultValue: TValue;
  readonly byteSize: 1 | 2 | 4 | 8;
  readonly align: 1 | 2 | 4 | 8;
  readonly isFixedArray: false;
  /** Closed symbolic values mapped deterministically to integer indices (`enumField`). */
  readonly symbols?: readonly string[];
  /** Fixed UTF-8 byte capacity for inline snapshot-safe short strings (`shortString`). */
  readonly stringBytes?: number;
  /** Optional editor/tooling authoring metadata (never stored in the Arena). */
  readonly authoring?: FieldAuthoringMetadata;
}

export type AnyScalarFieldDef = ScalarFieldDef<ScalarFieldKind, ScalarLogicalValue>;

export interface FixedArrayFieldDef<TElem extends AnyScalarFieldDef = AnyScalarFieldDef> {
  readonly kind: "fixedArray";
  readonly element: TElem;
  readonly length: number;
  readonly byteSize: 1 | 2 | 4 | 8;
  readonly align: 1 | 2 | 4 | 8;
  readonly isFixedArray: true;
  /** Optional editor/tooling authoring metadata (never stored in the Arena). */
  readonly authoring?: FieldAuthoringMetadata;
}

export type FieldDef = AnyScalarFieldDef | FixedArrayFieldDef<AnyScalarFieldDef>;
export type ComponentSchema = Readonly<Record<string, FieldDef>>;

export interface FixedArrayView<T extends ScalarLogicalValue> {
  readonly length: number;
  get(index: number): T;
  set(index: number, value: T): void;
  fill(value: T): void;
  indexOf(value: T): number;
}

export interface ReadonlyFixedArrayView<T extends ScalarLogicalValue> {
  readonly length: number;
  get(index: number): T;
  indexOf(value: T): number;
}

export type ScalarFieldValue<F extends AnyScalarFieldDef> =
  F extends ScalarFieldDef<ScalarFieldKind, infer V> ? V : never;

export type FieldValue<F extends FieldDef> =
  F extends FixedArrayFieldDef<infer E>
    ? FixedArrayView<ScalarFieldValue<E>>
    : F extends AnyScalarFieldDef
      ? ScalarFieldValue<F>
      : never;

export type ReadonlyFieldValue<F extends FieldDef> =
  F extends FixedArrayFieldDef<infer E>
    ? ReadonlyFixedArrayView<ScalarFieldValue<E>>
    : F extends AnyScalarFieldDef
      ? ScalarFieldValue<F>
      : never;

export type FieldInitValue<F extends FieldDef> =
  F extends FixedArrayFieldDef<infer E>
    ? readonly ScalarFieldValue<E>[]
    : F extends AnyScalarFieldDef
      ? ScalarFieldValue<F>
      : never;

export type FieldSnapshotValue<F extends FieldDef> =
  F extends FixedArrayFieldDef<infer E>
    ? ScalarFieldValue<E>[]
    : F extends AnyScalarFieldDef
      ? ScalarFieldValue<F>
      : never;

export type FieldTypedArray<F extends FieldDef> =
  F extends FixedArrayFieldDef<infer E>
    ? FieldTypedArrayMap[E["kind"]]
    : F extends AnyScalarFieldDef
      ? FieldTypedArrayMap[F["kind"]]
      : never;

export type Cursor<TSchema extends ComponentSchema> = {
  -readonly [K in keyof TSchema as TSchema[K] extends AnyScalarFieldDef ? K : never]: FieldValue<
    TSchema[K]
  >;
} & {
  readonly [
    K in keyof TSchema as TSchema[K] extends FixedArrayFieldDef<AnyScalarFieldDef> ? K : never
  ]: FieldValue<TSchema[K]>;
};

export type ReadonlyCursor<TSchema extends ComponentSchema> = {
  readonly [K in keyof TSchema]: ReadonlyFieldValue<TSchema[K]>;
};

export type ComponentInit<TSchema extends ComponentSchema> = {
  readonly [K in keyof TSchema]?: FieldInitValue<TSchema[K]>;
};

export type ComponentSnapshot<TSchema extends ComponentSchema> = {
  -readonly [K in keyof TSchema]: FieldSnapshotValue<TSchema[K]>;
};

export type ColumnMap<TSchema extends ComponentSchema> = {
  readonly [K in keyof TSchema]: FieldTypedArray<TSchema[K]>;
};

export type ScalarKeys<TSchema extends ComponentSchema> = {
  [K in keyof TSchema & string]: TSchema[K] extends AnyScalarFieldDef ? K : never;
}[keyof TSchema & string];

// ---- Field constructors ----

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkOptionalString(
  value: unknown,
  where: string,
  key: string,
  nonEmpty = false,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new EcsError("INVALID_CONFIG", `${where}: authoring.${key} must be a string`);
  }
  if (nonEmpty && value.trim().length === 0) {
    throw new EcsError("INVALID_CONFIG", `${where}: authoring.${key} must be a non-empty string`);
  }
  return value;
}

function checkOptionalBoolean(value: unknown, where: string, key: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new EcsError("INVALID_CONFIG", `${where}: authoring.${key} must be a boolean`);
  }
  return value;
}

function checkFiniteNumber(value: unknown, where: string, key: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new EcsError("INVALID_CONFIG", `${where}: authoring.${key} must be a finite number`);
  }
  return value;
}

function validateAndFreezeFieldAuthoring(
  raw: FieldAuthoringMetadata | undefined,
  field: FieldDef,
  where: string,
): FieldAuthoringMetadata | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    throw new EcsError("INVALID_CONFIG", `${where}: authoring metadata must be an object`);
  }
  const label = checkOptionalString(raw.label, where, "label", true);
  const description = checkOptionalString(raw.description, where, "description");
  const unit = checkOptionalString(raw.unit, where, "unit");
  const group = checkOptionalString(raw.group, where, "group", true);
  const color = checkOptionalBoolean(raw.color, where, "color");
  const hidden = checkOptionalBoolean(raw.hidden, where, "hidden");
  const debug = checkOptionalBoolean(raw.debug, where, "debug");
  const initialOnly = checkOptionalBoolean(raw.initialOnly, where, "initialOnly");
  const role = raw.role;
  if (role !== undefined && role !== "authored" && role !== "state" && role !== "derived") {
    throw new EcsError("INVALID_CONFIG", `${where}: invalid authoring.role "${role}"`);
  }

  const min = checkFiniteNumber(raw.min, where, "min");
  const max = checkFiniteNumber(raw.max, where, "max");
  const step = checkFiniteNumber(raw.step, where, "step");
  if (min !== undefined && max !== undefined && min > max) {
    throw new EcsError(
      "INVALID_CONFIG",
      `${where}: authoring.min (${min}) must be <= authoring.max (${max})`,
    );
  }
  if (step !== undefined && step <= 0) {
    throw new EcsError("INVALID_CONFIG", `${where}: authoring.step must be > 0, got ${step}`);
  }

  const scalar = field.isFixedArray ? field.element : field;
  const isNumeric =
    scalar.kind !== "bool" &&
    scalar.kind !== "eid" &&
    scalar.symbols === undefined &&
    scalar.stringBytes === undefined;
  if ((min !== undefined || max !== undefined || step !== undefined) && !isNumeric) {
    throw new EcsError(
      "INVALID_CONFIG",
      `${where}: authoring min/max/step are only valid on numeric fields`,
    );
  }
  if (
    color === true &&
    (scalar.kind !== "u32" || scalar.symbols !== undefined || scalar.stringBytes !== undefined)
  ) {
    throw new EcsError("INVALID_CONFIG", `${where}: authoring.color requires a u32 field`);
  }

  const clean: {
    role?: FieldRole;
    debug?: boolean;
    initialOnly?: boolean;
    label?: string;
    description?: string;
    min?: number;
    max?: number;
    step?: number;
    unit?: string;
    color?: boolean;
    hidden?: boolean;
    group?: string;
  } = {};
  if (role !== undefined) clean.role = role;
  if (debug !== undefined) clean.debug = debug;
  if (initialOnly !== undefined) clean.initialOnly = initialOnly;
  if (label !== undefined) clean.label = label;
  if (description !== undefined) clean.description = description;
  if (min !== undefined) clean.min = min;
  if (max !== undefined) clean.max = max;
  if (step !== undefined) clean.step = step;
  if (unit !== undefined) clean.unit = unit;
  if (color !== undefined) clean.color = color;
  if (hidden !== undefined) clean.hidden = hidden;
  if (group !== undefined) clean.group = group;
  return Object.freeze(clean);
}

function validateAndFreezeComponentAuthoring(
  componentName: string,
  raw: ComponentAuthoringMetadata | undefined,
): ComponentAuthoringMetadata | undefined {
  if (raw === undefined) return undefined;
  const where = `Component "${componentName}"`;
  if (!isPlainRecord(raw)) {
    throw new EcsError("INVALID_CONFIG", `${where}: authoring metadata must be an object`);
  }
  const label = checkOptionalString(raw.label, where, "label", true);
  const description = checkOptionalString(raw.description, where, "description");
  const group = checkOptionalString(raw.group, where, "group", true);
  const color = checkOptionalString(raw.color, where, "color", true);
  const icon = checkOptionalString(raw.icon, where, "icon", true);
  const hidden = checkOptionalBoolean(raw.hidden, where, "hidden");

  const clean: {
    label?: string;
    description?: string;
    group?: string;
    color?: string;
    icon?: string;
    hidden?: boolean;
  } = {};
  if (label !== undefined) clean.label = label;
  if (description !== undefined) clean.description = description;
  if (group !== undefined) clean.group = group;
  if (color !== undefined) clean.color = color;
  if (icon !== undefined) clean.icon = icon;
  if (hidden !== undefined) clean.hidden = hidden;
  return Object.freeze(clean);
}

function withFieldAuthoring<T extends FieldDef>(def: T, options?: FieldOptions): T {
  if (options === undefined) return def;
  if (!isPlainRecord(options)) {
    throw new EcsError("INVALID_CONFIG", `Field "${def.kind}": options must be an object`);
  }
  const authoring = validateAndFreezeFieldAuthoring(
    options.authoring as FieldAuthoringMetadata | undefined,
    def,
    `Field "${def.kind}"`,
  );
  if (authoring === undefined) return def;
  return { ...def, authoring };
}

export function f32<T extends number = number>(
  defaultValue: NoInfer<T> = 0 as T,
  options?: FieldOptions,
): ScalarFieldDef<"f32", T> {
  return withFieldAuthoring(
    { kind: "f32", defaultValue, byteSize: 4, align: 4, isFixedArray: false },
    options,
  );
}

export function f64<T extends number = number>(
  defaultValue: NoInfer<T> = 0 as T,
  options?: FieldOptions,
): ScalarFieldDef<"f64", T> {
  return withFieldAuthoring(
    { kind: "f64", defaultValue, byteSize: 8, align: 8, isFixedArray: false },
    options,
  );
}

export function i32<T extends number = number>(
  defaultValue: NoInfer<T> = 0 as T,
  options?: FieldOptions,
): ScalarFieldDef<"i32", T> {
  return withFieldAuthoring(
    { kind: "i32", defaultValue, byteSize: 4, align: 4, isFixedArray: false },
    options,
  );
}

export function u32<T extends number = number>(
  defaultValue: NoInfer<T> = 0 as T,
  options?: FieldOptions,
): ScalarFieldDef<"u32", T> {
  return withFieldAuthoring(
    { kind: "u32", defaultValue, byteSize: 4, align: 4, isFixedArray: false },
    options,
  );
}

export function i16<T extends number = number>(
  defaultValue: NoInfer<T> = 0 as T,
  options?: FieldOptions,
): ScalarFieldDef<"i16", T> {
  return withFieldAuthoring(
    { kind: "i16", defaultValue, byteSize: 2, align: 2, isFixedArray: false },
    options,
  );
}

export function u16<T extends number = number>(
  defaultValue: NoInfer<T> = 0 as T,
  options?: FieldOptions,
): ScalarFieldDef<"u16", T> {
  return withFieldAuthoring(
    { kind: "u16", defaultValue, byteSize: 2, align: 2, isFixedArray: false },
    options,
  );
}

export function i8<T extends number = number>(
  defaultValue: NoInfer<T> = 0 as T,
  options?: FieldOptions,
): ScalarFieldDef<"i8", T> {
  return withFieldAuthoring(
    { kind: "i8", defaultValue, byteSize: 1, align: 1, isFixedArray: false },
    options,
  );
}

export function u8<T extends number = number>(
  defaultValue: NoInfer<T> = 0 as T,
  options?: FieldOptions,
): ScalarFieldDef<"u8", T> {
  return withFieldAuthoring(
    { kind: "u8", defaultValue, byteSize: 1, align: 1, isFixedArray: false },
    options,
  );
}

export function bool(
  defaultValue = false,
  options?: FieldOptions,
): ScalarFieldDef<"bool", boolean> {
  return withFieldAuthoring(
    { kind: "bool", defaultValue, byteSize: 1, align: 1, isFixedArray: false },
    options,
  );
}

export function eid(
  defaultValue: EntityId = NULL_ENTITY,
  options?: FieldOptions,
): ScalarFieldDef<"eid", EntityId> {
  return withFieldAuthoring(
    { kind: "eid", defaultValue, byteSize: 4, align: 4, isFixedArray: false },
    options,
  );
}

export { utf8ByteLength } from "./utf8";

/**
 * Closed set of string symbols stored as a compact integer index (`u8` or `u16`) inside the Arena.
 * Preserves bitwise determinism, snapshot/restore safety, and automatic scene authoring support.
 */
export function enumField<const TValues extends readonly [string, ...string[]]>(
  values: TValues,
  defaultValue: NoInfer<TValues[number]> = values[0],
  options?: FieldOptions,
): ScalarFieldDef<"u8" | "u16", TValues[number]> {
  if (!Array.isArray(values) || values.length === 0 || values.length > 65536) {
    throw new EcsError(
      "INVALID_CONFIG",
      `enumField requires 1 to 65536 values, got ${Array.isArray(values) ? values.length : 0}`,
    );
  }
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string" || value.length === 0) {
      throw new EcsError("INVALID_CONFIG", "enumField values must be non-empty strings");
    }
    if (seen.has(value)) {
      throw new EcsError("INVALID_CONFIG", `enumField contains duplicate value "${value}"`);
    }
    seen.add(value);
  }
  if (!seen.has(defaultValue)) {
    throw new EcsError(
      "INVALID_CONFIG",
      `enumField default "${String(defaultValue)}" is not one of [${values.join(", ")}]`,
    );
  }
  const frozen = Object.freeze([...values]);
  if (values.length <= 256) {
    return withFieldAuthoring(
      {
        kind: "u8",
        defaultValue,
        byteSize: 1,
        align: 1,
        isFixedArray: false,
        symbols: frozen,
      },
      options,
    );
  }
  return withFieldAuthoring(
    {
      kind: "u16",
      defaultValue,
      byteSize: 2,
      align: 2,
      isFixedArray: false,
      symbols: frozen,
    },
    options,
  );
}

/**
 * Bounded UTF-8 string stored inline as `(1 + maxBytes)` zero-padded bytes inside the Arena.
 * Zero external tables: round-trips identically through snapshots, restores, and state hashes.
 */
export function shortString(
  maxBytes = 32,
  defaultValue = "",
  options?: FieldOptions,
): ScalarFieldDef<"u8", string> {
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > 255) {
    throw new EcsError(
      "INVALID_CONFIG",
      `shortString maxBytes must be an integer in [1, 255], got ${maxBytes}`,
    );
  }
  if (typeof defaultValue !== "string") {
    throw new EcsError("INVALID_CONFIG", "shortString defaultValue must be a string");
  }
  const len = utf8ByteLength(defaultValue);
  if (len > maxBytes) {
    throw new EcsError(
      "INVALID_CONFIG",
      `shortString default "${defaultValue}" is ${len} UTF-8 bytes, exceeding maxBytes (${maxBytes})`,
    );
  }
  return withFieldAuthoring(
    {
      kind: "u8",
      defaultValue,
      byteSize: 1,
      align: 1,
      isFixedArray: false,
      stringBytes: maxBytes,
    },
    options,
  );
}

export function fixedArray<TElem extends AnyScalarFieldDef>(
  element: TElem,
  length: number,
  options?: FieldOptions,
): FixedArrayFieldDef<TElem> {
  if (!Number.isInteger(length) || length <= 0) {
    throw new EcsError(
      "INVALID_CONFIG",
      `fixedArray length must be a positive integer, got ${length}`,
    );
  }
  return withFieldAuthoring(
    {
      kind: "fixedArray",
      element,
      length,
      byteSize: element.byteSize,
      align: element.align,
      isFixedArray: true,
    },
    options,
  );
}

// ---- Component, Tag, and Resource definitions ----

declare const COMPONENT_DEF_BRAND: unique symbol;
declare const RESOURCE_DEF_BRAND: unique symbol;

let nextDefId = 1;

export function allocDefId(): number {
  return nextDefId++;
}

export interface DenseComponentDef<
  TName extends string = string,
  TSchema extends ComponentSchema = ComponentSchema,
> {
  readonly [COMPONENT_DEF_BRAND]: "dense";
  readonly id: number;
  readonly name: TName;
  readonly storage: "dense";
  readonly schema: TSchema;
  readonly authoring?: ComponentAuthoringMetadata;
}

export interface SparseComponentDef<
  TName extends string = string,
  TSchema extends ComponentSchema = ComponentSchema,
> {
  readonly [COMPONENT_DEF_BRAND]: "sparse";
  readonly id: number;
  readonly name: TName;
  readonly storage: "sparse";
  /** Keep this component out of packed query driving when migrating from dense storage. */
  readonly slotOrder?: true;
  /** Stable meaning of numeric keys stored by this schema, when supplied by a catalog. */
  readonly compatibility?: string;
  readonly capacity: number;
  readonly schema: TSchema;
  readonly authoring?: ComponentAuthoringMetadata;
}

export interface TagDef<TName extends string = string> {
  readonly [COMPONENT_DEF_BRAND]: "tag";
  readonly id: number;
  readonly name: TName;
  readonly storage: "tag";
  readonly authoring?: ComponentAuthoringMetadata;
}

export type AnyDataComponentDef<TSchema extends ComponentSchema = ComponentSchema> =
  DenseComponentDef<string, TSchema> | SparseComponentDef<string, TSchema>;

export type AnyComponentDef = AnyDataComponentDef<ComponentSchema> | TagDef<string>;

export function defineComponent<const TName extends string, const TSchema extends ComponentSchema>(
  name: TName,
  schema: TSchema,
  options?: { readonly storage?: "dense"; readonly authoring?: ComponentAuthoringMetadata },
): DenseComponentDef<TName, TSchema>;
export function defineComponent<const TName extends string, const TSchema extends ComponentSchema>(
  name: TName,
  schema: TSchema,
  options: {
    readonly storage: "sparse";
    readonly slotOrder?: true;
    readonly compatibility?: string;
    readonly capacity: number;
    readonly authoring?: ComponentAuthoringMetadata;
  },
): SparseComponentDef<TName, TSchema>;
export function defineComponent<const TName extends string, const TSchema extends ComponentSchema>(
  name: TName,
  schema: TSchema,
  options?: {
    readonly storage?: "dense" | "sparse";
    readonly capacity?: number;
    readonly slotOrder?: true;
    readonly compatibility?: string;
    readonly authoring?: ComponentAuthoringMetadata;
  },
): DenseComponentDef<TName, TSchema> | SparseComponentDef<TName, TSchema> {
  if (!name) {
    throw new EcsError("INVALID_CONFIG", "Component name must be a non-empty string");
  }
  const authoring = validateAndFreezeComponentAuthoring(name, options?.authoring);
  let normalizedSchema: Record<string, FieldDef> | undefined;
  const schemaKeys = Object.keys(schema);
  for (let i = 0; i < schemaKeys.length; i++) {
    const fieldName = schemaKeys[i]!;
    const fieldDef = schema[fieldName]!;
    if (fieldDef.authoring === undefined) continue;
    const frozenFieldAuthoring = validateAndFreezeFieldAuthoring(
      fieldDef.authoring,
      fieldDef,
      `${name}.${fieldName}`,
    );
    if (frozenFieldAuthoring !== fieldDef.authoring) {
      normalizedSchema ??= { ...schema };
      normalizedSchema[fieldName] = { ...fieldDef, authoring: frozenFieldAuthoring };
    }
  }
  const finalSchema = (normalizedSchema ?? schema) as TSchema;
  const storage = options?.storage ?? "dense";
  if (storage === "sparse") {
    const capacity = options?.capacity ?? 0;
    if (!Number.isInteger(capacity) || capacity <= 0 || capacity > MAX_CAPACITY) {
      throw new EcsError(
        "INVALID_CONFIG",
        `Sparse component "${name}" requires an integer capacity in [1, ${MAX_CAPACITY}], got ${capacity}`,
      );
    }
    return {
      id: allocDefId(),
      name,
      storage: "sparse",
      ...(options?.slotOrder && { slotOrder: true }),
      ...(options?.compatibility !== undefined && { compatibility: options.compatibility }),
      capacity,
      schema: finalSchema,
      ...(authoring !== undefined && { authoring }),
    } as SparseComponentDef<TName, TSchema>;
  }
  return {
    id: allocDefId(),
    name,
    storage: "dense",
    schema: finalSchema,
    ...(authoring !== undefined && { authoring }),
  } as DenseComponentDef<TName, TSchema>;
}

export function defineTag<const TName extends string>(
  name: TName,
  options?: { readonly authoring?: ComponentAuthoringMetadata },
): TagDef<TName> {
  if (!name) {
    throw new EcsError("INVALID_CONFIG", "Tag name must be a non-empty string");
  }
  const authoring = validateAndFreezeComponentAuthoring(name, options?.authoring);
  return {
    id: allocDefId(),
    name,
    storage: "tag",
    ...(authoring !== undefined && { authoring }),
  } as TagDef<TName>;
}

export interface BinaryResourceDef<
  TName extends string = string,
  TSchema extends ComponentSchema = ComponentSchema,
> {
  readonly [RESOURCE_DEF_BRAND]: "binary";
  readonly id: number;
  readonly name: TName;
  readonly kind: "binary";
  readonly schema: TSchema;
}

export interface RawResourceDef<TName extends string = string> {
  readonly [RESOURCE_DEF_BRAND]: "raw";
  readonly id: number;
  readonly name: TName;
  readonly kind: "raw";
  readonly byteLength: number;
  readonly align: 4 | 8;
  readonly init?: (view: Uint8Array) => void;
  /** Checks external bytes before importing this resource. */
  readonly isValid?: (bytes: Uint8Array) => boolean;
}

/** A raw resource of which the first bytes are in use, as many as `world.resizeRawResource` last said. */
export interface ResizableRawResourceDef<TName extends string = string> {
  readonly [RESOURCE_DEF_BRAND]: "resizableRaw";
  readonly id: number;
  readonly name: TName;
  readonly kind: "resizableRaw";
  readonly maxByteLength: number;
}

export interface RuntimeResourceDef<TName extends string = string, TValue = unknown> {
  readonly [RESOURCE_DEF_BRAND]: "runtime";
  readonly id: number;
  readonly name: TName;
  readonly kind: "runtime";
  readonly create?: () => TValue;
  onRestore?(value: TValue, world: World): void;
  /** Rebuild from other runtime resources after all onRestore callbacks succeed. */
  afterRestore?(value: TValue, world: World): void;
  dispose?(value: TValue): void;
}

export type AnyResourceDef =
  | BinaryResourceDef<string, ComponentSchema>
  | RawResourceDef<string>
  | ResizableRawResourceDef<string>
  | RuntimeResourceDef<string, unknown>;

export function defineBinaryResource<
  const TName extends string,
  const TSchema extends ComponentSchema,
>(name: TName, schema: TSchema): BinaryResourceDef<TName, TSchema> {
  if (!name) {
    throw new EcsError("INVALID_CONFIG", "BinaryResource name must be a non-empty string");
  }
  return {
    id: allocDefId(),
    name,
    kind: "binary",
    schema,
  } as BinaryResourceDef<TName, TSchema>;
}

export function defineRawResource<const TName extends string>(
  name: TName,
  byteLength: number,
  options?: {
    readonly align?: 4 | 8;
    readonly init?: (view: Uint8Array) => void;
    /** Checks external bytes before importing this resource. */
    readonly isValid?: (bytes: Uint8Array) => boolean;
    readonly resizable?: false;
  },
): RawResourceDef<TName>;
/**
 * `byteLength` is then the most it can have. It starts with 0 bytes and `world.resizeRawResource` changes that. Snapshots
 * and hashes contain the bytes in use and how many there are.
 */
export function defineRawResource<const TName extends string>(
  name: TName,
  byteLength: number,
  options: { readonly resizable: true },
): ResizableRawResourceDef<TName>;
export function defineRawResource<const TName extends string>(
  name: TName,
  byteLength: number,
  options?: {
    readonly align?: 4 | 8;
    readonly init?: (view: Uint8Array) => void;
    /** Checks external bytes before importing this resource. */
    readonly isValid?: (bytes: Uint8Array) => boolean;
    readonly resizable?: boolean;
  },
): RawResourceDef<TName> | ResizableRawResourceDef<TName> {
  if (!name) {
    throw new EcsError("INVALID_CONFIG", "RawResource name must be a non-empty string");
  }
  if (!Number.isInteger(byteLength) || byteLength <= 0) {
    throw new EcsError(
      "INVALID_CONFIG",
      `RawResource "${name}" byteLength must be a positive integer, got ${byteLength}`,
    );
  }
  if (options?.resizable === true) {
    return {
      id: allocDefId(),
      name,
      kind: "resizableRaw",
      maxByteLength: byteLength,
    } as ResizableRawResourceDef<TName>;
  }
  return {
    id: allocDefId(),
    name,
    kind: "raw",
    byteLength,
    align: options?.align ?? 8,
    init: options?.init,
    isValid: options?.isValid,
  } as RawResourceDef<TName>;
}

export function defineRuntimeResource<const TName extends string, TValue>(
  name: TName,
  options?: {
    readonly create?: () => TValue;
    readonly onRestore?: (value: TValue, world: World) => void;
    /** Rebuild from other runtime resources after all onRestore callbacks succeed. */
    readonly afterRestore?: (value: TValue, world: World) => void;
    readonly dispose?: (value: TValue) => void;
  },
): RuntimeResourceDef<TName, TValue> {
  if (!name) {
    throw new EcsError("INVALID_CONFIG", "RuntimeResource name must be a non-empty string");
  }
  return {
    id: allocDefId(),
    name,
    kind: "runtime",
    create: options?.create,
    onRestore: options?.onRestore,
    afterRestore: options?.afterRestore,
    dispose: options?.dispose,
  } as RuntimeResourceDef<TName, TValue>;
}
