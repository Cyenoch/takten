import { Effect, Schema, SchemaGetter, SchemaIssue } from "effect";

import { parseListCell, serializeListCell } from "./csv";

export type MessageParamKind = "number" | "date" | "select" | "text";
export type MessageParamSpec = Readonly<Record<string, MessageParamKind>>;

export interface ColumnOnlyForRule {
  readonly column: string;
  readonly values: readonly (string | number | boolean)[];
  /**
   * When `true`, this column becomes required whenever `row[column]` is in `values`
   * (and must still be empty when `row[column]` is not in `values`).
   */
  readonly required?: boolean;
}

export interface ColumnAnnotations {
  readonly title?: string;
  readonly description?: string;
  readonly onlyFor?: ColumnOnlyForRule;
}

export interface AnyTableDefRef {
  readonly name: string;
}

type AnySyncSchema = Schema.Codec<any, any, never, never>;

interface ColumnBase<Kind extends string, Value, Opt extends boolean> {
  readonly kind: Kind;
  readonly optional: Opt;
  readonly title?: string;
  readonly description?: string;
  readonly onlyFor?: ColumnOnlyForRule;
  readonly valueSchema: Schema.Codec<Value, Value, never, never>;
  readonly csvSchema: Schema.Codec<Value, string, never, never>;
  annotate(annotations: ColumnAnnotations): this;
}

export interface IdColumnDef extends ColumnBase<"id", string, false> {
  readonly pattern: RegExp;
}

export interface StringColumnDef<Opt extends boolean = boolean> extends ColumnBase<
  "string",
  string,
  Opt
> {
  readonly minLength: number;
  readonly maxLength?: number;
  readonly pattern?: RegExp;
}

export interface IntColumnDef<Opt extends boolean = boolean> extends ColumnBase<
  "int",
  number,
  Opt
> {
  readonly min?: number;
  readonly max?: number;
  readonly unit?: string;
  readonly step?: number;
}

export interface NumColumnDef<Opt extends boolean = boolean> extends ColumnBase<
  "num",
  number,
  Opt
> {
  readonly min?: number;
  readonly exclusiveMin?: number;
  readonly max?: number;
  readonly exclusiveMax?: number;
  readonly unit?: string;
  readonly step?: number;
}

export interface RatioColumnDef<Opt extends boolean = boolean> extends ColumnBase<
  "ratio",
  number,
  Opt
> {
  readonly min: 0;
  readonly max: 1;
  readonly unit: string;
  readonly step: number;
}

export interface BoolColumnDef<Opt extends boolean = boolean> extends ColumnBase<
  "bool",
  boolean,
  Opt
> {}

export interface EnumColumnDef<
  Values extends readonly [string, ...string[]] = readonly [string, ...string[]],
  Opt extends boolean = boolean,
> extends ColumnBase<"enum", Values[number], Opt> {
  readonly values: Values;
}

export interface RefColumnDef<
  Target extends AnyTableDefRef = AnyTableDefRef,
  Opt extends boolean = boolean,
> extends ColumnBase<"ref", string | number, Opt> {
  readonly target: () => Target;
}

export interface AssetColumnDef<
  Kind extends string = string,
  Opt extends boolean = boolean,
> extends ColumnBase<"asset", string, Opt> {
  readonly assetKind: Kind;
}

export interface MessageColumnDef<
  Params extends MessageParamSpec | undefined = MessageParamSpec | undefined,
  Opt extends boolean = boolean,
> extends ColumnBase<"message", string, Opt> {
  readonly messageParams: Params;
}

export interface DevNoteColumnDef extends ColumnBase<"devNote", string, true> {}

export type ConstantValueColumnDef =
  | StringColumnDef<false>
  | IntColumnDef<false>
  | NumColumnDef<false>
  | RatioColumnDef<false>
  | BoolColumnDef<false>
  | EnumColumnDef<readonly [string, ...string[]], false>;

export type ListItemColumnDef =
  | StringColumnDef<false>
  | IntColumnDef<false>
  | NumColumnDef<false>
  | RatioColumnDef<false>
  | BoolColumnDef<false>
  | EnumColumnDef<readonly [string, ...string[]], false>
  | RefColumnDef<AnyTableDefRef, false>
  | AssetColumnDef<string, false>
  | MessageColumnDef<MessageParamSpec | undefined, false>;

export interface ListColumnDef<
  Item extends ListItemColumnDef = ListItemColumnDef,
> extends ColumnBase<"list", readonly Item["valueSchema"]["Type"][], false> {
  readonly item: Item;
  readonly unique: boolean;
}

export type AnyColumnDef =
  | IdColumnDef
  | StringColumnDef
  | IntColumnDef
  | NumColumnDef
  | RatioColumnDef
  | BoolColumnDef
  | EnumColumnDef
  | ListColumnDef
  | RefColumnDef
  | AssetColumnDef
  | MessageColumnDef
  | DevNoteColumnDef;

export const DEFAULT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

const STRICT_INT_RE = /^-?(?:0|[1-9]\d*)$/;
const STRICT_NUM_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

function freezeOnlyFor(rule: ColumnOnlyForRule, optional: boolean): ColumnOnlyForRule {
  if (!optional) {
    throw new Error(
      `[tables] onlyFor on column requires { optional: true } so non-matching rows can leave the cell empty`,
    );
  }
  if (rule.column === "") {
    throw new Error("[tables] onlyFor.column cannot be empty");
  }
  if (rule.values.length === 0) {
    throw new Error("[tables] onlyFor.values must contain at least one value");
  }
  return Object.freeze({
    column: rule.column,
    values: Object.freeze([...rule.values]),
    ...(rule.required !== undefined && { required: rule.required }),
  });
}

function makeColumn<T extends AnyColumnDef>(fields: Omit<T, "annotate">): T {
  const normalizedOnlyFor =
    fields.onlyFor !== undefined ? freezeOnlyFor(fields.onlyFor, fields.optional) : undefined;
  const baseFields = {
    ...fields,
    ...(normalizedOnlyFor !== undefined && { onlyFor: normalizedOnlyFor }),
  };
  const column = {
    ...baseFields,
    annotate(annotations: ColumnAnnotations): T {
      const schemaMeta = {
        ...(annotations.title !== undefined && { title: annotations.title }),
        ...(annotations.description !== undefined && { description: annotations.description }),
      };
      return makeColumn({
        ...baseFields,
        ...(annotations.title !== undefined && { title: annotations.title }),
        ...(annotations.description !== undefined && { description: annotations.description }),
        ...(annotations.onlyFor !== undefined && { onlyFor: annotations.onlyFor }),
        valueSchema: (baseFields.valueSchema as AnySyncSchema).annotate(schemaMeta),
        csvSchema: (baseFields.csvSchema as AnySyncSchema).annotate(schemaMeta),
      } as Omit<T, "annotate">);
    },
  };
  return Object.freeze(column) as unknown as T;
}

function makeNonEmptyStringSchema(opts?: {
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: RegExp;
}): Schema.Codec<string, string, never, never> {
  const minLength = opts?.minLength ?? 1;
  if (!Number.isInteger(minLength) || minLength < 1) {
    throw new Error(`[tables] minLength must be an integer >= 1, got ${minLength}`);
  }
  let schema: AnySyncSchema = Schema.String.check(Schema.isMinLength(minLength));
  if (opts?.maxLength !== undefined) {
    if (!Number.isInteger(opts.maxLength) || opts.maxLength < minLength) {
      throw new Error(`[tables] maxLength must be an integer >= ${minLength}`);
    }
    schema = schema.check(Schema.isMaxLength(opts.maxLength));
  }
  if (opts?.pattern !== undefined) {
    schema = schema.check(Schema.isPattern(opts.pattern));
  }
  return schema as Schema.Codec<string, string, never, never>;
}

function makeNumberFromCsv(
  target: Schema.Codec<number, number, never, never>,
  re: RegExp,
  expectedLabel: string,
): Schema.Codec<number, string, never, never> {
  return Schema.String.pipe(
    Schema.decodeTo(target, {
      decode: SchemaGetter.transformEffect((text) => {
        if (!re.test(text)) {
          return Effect.fail(new SchemaIssue.InvalidValue({ message: expectedLabel }, text));
        }
        const parsed = Number(text);
        if (!Number.isFinite(parsed)) {
          return Effect.fail(new SchemaIssue.InvalidValue({ message: expectedLabel }, text));
        }
        return Effect.succeed(Object.is(parsed, -0) ? 0 : parsed);
      }),
      encode: SchemaGetter.transform((num) => String(Object.is(num, -0) ? 0 : num)),
    }),
  ) as Schema.Codec<number, string, never, never>;
}

const BOOL_CSV_SCHEMA = Schema.String.pipe(
  Schema.decodeTo(Schema.Boolean, {
    decode: SchemaGetter.transformEffect((text) => {
      if (text === "true") return Effect.succeed(true);
      if (text === "false") return Effect.succeed(false);
      return Effect.fail(
        new SchemaIssue.InvalidValue({ message: 'expected "true" or "false"' }, text),
      );
    }),
    encode: SchemaGetter.transform((value) => (value ? "true" : "false")),
  }),
) as Schema.Codec<boolean, string, never, never>;

export const col = {
  id(opts?: { readonly pattern?: RegExp }): IdColumnDef {
    const pattern = opts?.pattern ?? DEFAULT_ID_PATTERN;
    const schema = makeNonEmptyStringSchema({ minLength: 1, pattern });
    return makeColumn<IdColumnDef>({
      kind: "id",
      optional: false,
      pattern,
      valueSchema: schema,
      csvSchema: schema,
    });
  },

  string<const Opt extends boolean = false>(opts?: {
    readonly optional?: Opt;
    readonly minLength?: number;
    readonly maxLength?: number;
    readonly pattern?: RegExp;
    readonly onlyFor?: ColumnOnlyForRule;
  }): StringColumnDef<Opt> {
    const minLength = opts?.minLength ?? 1;
    const schema = makeNonEmptyStringSchema({
      minLength,
      ...(opts?.maxLength !== undefined && { maxLength: opts.maxLength }),
      ...(opts?.pattern !== undefined && { pattern: opts.pattern }),
    });
    return makeColumn<StringColumnDef<Opt>>({
      kind: "string",
      optional: (opts?.optional ?? false) as Opt,
      minLength,
      ...(opts?.maxLength !== undefined && { maxLength: opts.maxLength }),
      ...(opts?.pattern !== undefined && { pattern: opts.pattern }),
      ...(opts?.onlyFor !== undefined && { onlyFor: opts.onlyFor }),
      valueSchema: schema,
      csvSchema: schema,
    });
  },

  int<const Opt extends boolean = false>(opts?: {
    readonly min?: number;
    readonly max?: number;
    readonly unit?: string;
    readonly step?: number;
    readonly optional?: Opt;
    readonly onlyFor?: ColumnOnlyForRule;
  }): IntColumnDef<Opt> {
    let valueSchema: AnySyncSchema = Schema.Int;
    if (opts?.min !== undefined) {
      valueSchema = valueSchema.check(Schema.isGreaterThanOrEqualTo(opts.min));
    }
    if (opts?.max !== undefined) {
      valueSchema = valueSchema.check(Schema.isLessThanOrEqualTo(opts.max));
    }
    const typedValue = valueSchema as Schema.Codec<number, number, never, never>;
    return makeColumn<IntColumnDef<Opt>>({
      kind: "int",
      optional: (opts?.optional ?? false) as Opt,
      ...(opts?.min !== undefined && { min: opts.min }),
      ...(opts?.max !== undefined && { max: opts.max }),
      ...(opts?.unit !== undefined && { unit: opts.unit }),
      ...(opts?.step !== undefined && { step: opts.step }),
      ...(opts?.onlyFor !== undefined && { onlyFor: opts.onlyFor }),
      valueSchema: typedValue,
      csvSchema: makeNumberFromCsv(typedValue, STRICT_INT_RE, "expected an integer"),
    });
  },

  num<const Opt extends boolean = false>(opts?: {
    readonly min?: number;
    readonly exclusiveMin?: number;
    readonly max?: number;
    readonly exclusiveMax?: number;
    readonly unit?: string;
    readonly step?: number;
    readonly optional?: Opt;
    readonly onlyFor?: ColumnOnlyForRule;
  }): NumColumnDef<Opt> {
    let valueSchema: AnySyncSchema = Schema.Finite;
    if (opts?.min !== undefined) {
      valueSchema = valueSchema.check(Schema.isGreaterThanOrEqualTo(opts.min));
    }
    if (opts?.exclusiveMin !== undefined) {
      valueSchema = valueSchema.check(Schema.isGreaterThan(opts.exclusiveMin));
    }
    if (opts?.max !== undefined) {
      valueSchema = valueSchema.check(Schema.isLessThanOrEqualTo(opts.max));
    }
    if (opts?.exclusiveMax !== undefined) {
      valueSchema = valueSchema.check(Schema.isLessThan(opts.exclusiveMax));
    }
    const typedValue = valueSchema as Schema.Codec<number, number, never, never>;
    return makeColumn<NumColumnDef<Opt>>({
      kind: "num",
      optional: (opts?.optional ?? false) as Opt,
      ...(opts?.min !== undefined && { min: opts.min }),
      ...(opts?.exclusiveMin !== undefined && { exclusiveMin: opts.exclusiveMin }),
      ...(opts?.max !== undefined && { max: opts.max }),
      ...(opts?.exclusiveMax !== undefined && { exclusiveMax: opts.exclusiveMax }),
      ...(opts?.unit !== undefined && { unit: opts.unit }),
      ...(opts?.step !== undefined && { step: opts.step }),
      ...(opts?.onlyFor !== undefined && { onlyFor: opts.onlyFor }),
      valueSchema: typedValue,
      csvSchema: makeNumberFromCsv(typedValue, STRICT_NUM_RE, "expected a finite number"),
    });
  },

  ratio<const Opt extends boolean = false>(opts?: {
    readonly optional?: Opt;
    readonly step?: number;
    readonly unit?: string;
    readonly onlyFor?: ColumnOnlyForRule;
  }): RatioColumnDef<Opt> {
    const valueSchema = Schema.Finite.check(
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(1),
    ) as unknown as Schema.Codec<number, number, never, never>;
    return makeColumn<RatioColumnDef<Opt>>({
      kind: "ratio",
      optional: (opts?.optional ?? false) as Opt,
      min: 0,
      max: 1,
      step: opts?.step ?? 0.01,
      unit: opts?.unit ?? "ratio",
      ...(opts?.onlyFor !== undefined && { onlyFor: opts.onlyFor }),
      valueSchema,
      csvSchema: makeNumberFromCsv(valueSchema, STRICT_NUM_RE, "expected a ratio between 0 and 1"),
    });
  },

  bool<const Opt extends boolean = false>(opts?: {
    readonly optional?: Opt;
    readonly onlyFor?: ColumnOnlyForRule;
  }): BoolColumnDef<Opt> {
    return makeColumn<BoolColumnDef<Opt>>({
      kind: "bool",
      optional: (opts?.optional ?? false) as Opt,
      ...(opts?.onlyFor !== undefined && { onlyFor: opts.onlyFor }),
      valueSchema: Schema.Boolean,
      csvSchema: BOOL_CSV_SCHEMA,
    });
  },

  enum<const Values extends readonly [string, ...string[]], const Opt extends boolean = false>(
    values: Values,
    opts?: { readonly optional?: Opt; readonly onlyFor?: ColumnOnlyForRule },
  ): EnumColumnDef<Values, Opt> {
    if (values.length === 0) {
      throw new Error("[tables] col.enum requires at least one value");
    }
    const seen = new Set<string>();
    for (const v of values) {
      if (v === "") {
        throw new Error("[tables] col.enum values cannot contain an empty string");
      }
      if (seen.has(v)) {
        throw new Error(`[tables] col.enum contains duplicate value "${v}"`);
      }
      seen.add(v);
    }
    const frozenValues = Object.freeze([...values]) as unknown as Values;
    const schema = Schema.Literals(frozenValues) as unknown as Schema.Codec<
      Values[number],
      Values[number],
      never,
      never
    >;
    return makeColumn<EnumColumnDef<Values, Opt>>({
      kind: "enum",
      optional: (opts?.optional ?? false) as Opt,
      values: frozenValues,
      ...(opts?.onlyFor !== undefined && { onlyFor: opts.onlyFor }),
      valueSchema: schema,
      csvSchema: schema as unknown as Schema.Codec<Values[number], string, never, never>,
    });
  },

  list<Item extends ListItemColumnDef>(
    item: Item,
    opts?: { readonly unique?: boolean },
  ): ListColumnDef<Item> {
    if ((item as AnyColumnDef).optional) {
      throw new Error("[tables] col.list item column cannot be optional");
    }
    const unique = opts?.unique ?? false;
    let valueArr: AnySyncSchema = Schema.Array(item.valueSchema as AnySyncSchema);
    let csvArr: AnySyncSchema = Schema.Array(item.csvSchema as AnySyncSchema);
    if (unique) {
      valueArr = valueArr.check(Schema.isUnique());
      csvArr = csvArr.check(Schema.isUnique());
    }

    const csvSchema = Schema.String.pipe(
      Schema.decodeTo(csvArr, {
        decode: SchemaGetter.transformEffect((text) => {
          try {
            return Effect.succeed(parseListCell(text));
          } catch (cause) {
            const message = cause instanceof Error ? cause.message : String(cause);
            return Effect.fail(new SchemaIssue.InvalidValue({ message }, text));
          }
        }),
        encode: SchemaGetter.transformEffect((encodedItems: readonly string[]) => {
          try {
            return Effect.succeed(serializeListCell(encodedItems));
          } catch (cause) {
            const message = cause instanceof Error ? cause.message : String(cause);
            return Effect.fail(new SchemaIssue.InvalidValue({ message }, encodedItems));
          }
        }),
      }),
    ) as unknown as Schema.Codec<readonly Item["valueSchema"]["Type"][], string, never, never>;

    return makeColumn<ListColumnDef<Item>>({
      kind: "list",
      optional: false,
      item,
      unique,
      valueSchema: valueArr as unknown as Schema.Codec<
        readonly Item["valueSchema"]["Type"][],
        readonly Item["valueSchema"]["Type"][],
        never,
        never
      >,
      csvSchema,
    });
  },

  ref<Target extends AnyTableDefRef, const Opt extends boolean = false>(
    target: () => Target,
    opts?: { readonly optional?: Opt; readonly onlyFor?: ColumnOnlyForRule },
  ): RefColumnDef<Target, Opt> {
    const strSchema = makeNonEmptyStringSchema({ minLength: 1 }) as unknown as Schema.Codec<
      string | number,
      string,
      never,
      never
    >;
    const valSchema = Schema.Union([
      makeNonEmptyStringSchema({ minLength: 1 }),
      Schema.Int,
    ]) as unknown as Schema.Codec<string | number, string | number, never, never>;
    return makeColumn<RefColumnDef<Target, Opt>>({
      kind: "ref",
      optional: (opts?.optional ?? false) as Opt,
      target,
      ...(opts?.onlyFor !== undefined && { onlyFor: opts.onlyFor }),
      valueSchema: valSchema,
      csvSchema: strSchema,
    });
  },

  asset<const Kind extends string, const Opt extends boolean = false>(
    kind: Kind,
    opts?: { readonly optional?: Opt; readonly onlyFor?: ColumnOnlyForRule },
  ): AssetColumnDef<Kind, Opt> {
    if (kind === "") {
      throw new Error("[tables] col.asset kind cannot be empty");
    }
    const schema = makeNonEmptyStringSchema({ minLength: 1 });
    return makeColumn<AssetColumnDef<Kind, Opt>>({
      kind: "asset",
      optional: (opts?.optional ?? false) as Opt,
      assetKind: kind,
      ...(opts?.onlyFor !== undefined && { onlyFor: opts.onlyFor }),
      valueSchema: schema,
      csvSchema: schema,
    });
  },

  message<
    const Params extends MessageParamSpec | undefined = undefined,
    const Opt extends boolean = false,
  >(opts?: {
    readonly params?: Params;
    readonly optional?: Opt;
    readonly onlyFor?: ColumnOnlyForRule;
  }): MessageColumnDef<Params, Opt> {
    const schema = makeNonEmptyStringSchema({ minLength: 1 });
    const messageParams = (
      opts?.params !== undefined ? Object.freeze({ ...opts.params }) : undefined
    ) as Params;
    return makeColumn<MessageColumnDef<Params, Opt>>({
      kind: "message",
      optional: (opts?.optional ?? false) as Opt,
      messageParams,
      ...(opts?.onlyFor !== undefined && { onlyFor: opts.onlyFor }),
      valueSchema: schema,
      csvSchema: schema,
    });
  },

  devNote(): DevNoteColumnDef {
    const schema = Schema.String as unknown as Schema.Codec<string, string, never, never>;
    return makeColumn<DevNoteColumnDef>({
      kind: "devNote",
      optional: true,
      valueSchema: schema,
      csvSchema: schema,
    });
  },
} as const;

export const BUILTIN_CONSTANT_TYPES = Object.freeze({
  int: col.int(),
  float: col.num(),
  num: col.num(),
  ratio: col.ratio(),
  bool: col.bool(),
  string: col.string(),
} as const satisfies Record<string, ConstantValueColumnDef>);
