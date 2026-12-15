import { Result, Schema as EffectSchema, type SchemaAST, type SchemaIssue } from "effect";

export type Schema = EffectSchema.Decoder<unknown>;
export type Input<S extends Schema> = S["Encoded"];
export type Output<S extends Schema> = S["Type"];

export type DeepMutable<T> = 0 extends 1 & T
  ? T
  : T extends readonly (infer U)[]
    ? number extends T["length"]
      ? DeepMutable<U>[]
      : { -readonly [K in keyof T]: DeepMutable<T[K]> }
    : T extends object
      ? { -readonly [K in keyof T]: DeepMutable<T[K]> }
      : T;

type IsPlainObject<T> = 0 extends 1 & T
  ? false
  : [T] extends [object]
    ? [T] extends [readonly unknown[]]
      ? false
      : [T] extends [(...args: never[]) => unknown]
        ? false
        : true
    : false;

type IsUnion<T, U = T> = T extends unknown ? ([U] extends [T] ? false : true) : never;

type IsRecord<T extends object> = string extends keyof T ? true : false;

type OptionalKeys<T extends object> = {
  [K in keyof T]-?: Record<never, never> extends Pick<T, K> ? K : never;
}[keyof T];

type RequiredKeys<T extends object> = Exclude<keyof T, OptionalKeys<T>>;

/** Recursively makes plain objects and records partial; arrays, tuples, primitives and multi-member unions stay whole. */
export type SparsePartial<T> = 0 extends 1 & T
  ? T
  : T extends null | undefined
    ? T
    : IsUnion<NonNullable<T>> extends true
      ? T
      : IsPlainObject<NonNullable<T>> extends true
        ? | { readonly [K in keyof NonNullable<T>]?: SparsePartial<NonNullable<T>[K]> }
          | Extract<T, null | undefined>
        : T;

type CanOmitStruct<T> =
  IsPlainObject<NonNullable<T>> extends true
    ? IsRecord<NonNullable<T>> extends true
      ? false
      : Record<never, never> extends SparseInput<T>
        ? true
        : false
    : false;

/**
 * Sparse stored shape matching `fill()` and `editSparse()`:
 * - Optional/defaulted plain objects & records may omit any subset of nested object/record fields;
 * - Un-defaulted plain structs whose own fields are all optional may themselves be omitted;
 * - Required scalars, arrays, tuples, records and unions stay required.
 */
export type SparseInput<T> = 0 extends 1 & T
  ? T
  : T extends null | undefined
    ? T
    : IsUnion<NonNullable<T>> extends true
      ? T
      : IsPlainObject<NonNullable<T>> extends true
        ? | (IsRecord<NonNullable<T>> extends true
              ? { readonly [K in keyof NonNullable<T>]?: SparsePartial<NonNullable<T>[K]> }
              : {
                  readonly [
                    K in RequiredKeys<NonNullable<T>> as CanOmitStruct<
                      NonNullable<T>[K]
                    > extends true
                      ? never
                      : K
                  ]: SparseInput<NonNullable<T>[K]>;
                } & {
                  readonly [
                    K in RequiredKeys<NonNullable<T>> as CanOmitStruct<
                      NonNullable<T>[K]
                    > extends true
                      ? K
                      : never
                  ]?: SparseInput<NonNullable<T>[K]>;
                } & {
                  readonly [K in OptionalKeys<NonNullable<T>>]?: SparsePartial<NonNullable<T>[K]>;
                })
          | Extract<T, null | undefined>
        : T;

const PARSE_OPTIONS: SchemaAST.ParseOptions = {
  errors: "all",
  onExcessProperty: "error",
};

export type ParseResult<T> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly issue: SchemaIssue.Issue };

export function parse<S extends Schema>(schema: S, value: unknown): ParseResult<Output<S>> {
  const result = EffectSchema.decodeUnknownResult(schema)(value, PARSE_OPTIONS);
  if (Result.isSuccess(result)) {
    return { success: true, data: result.success as Output<S> };
  }
  return { success: false, issue: result.failure.issue };
}

export function parseAst(ast: SchemaAST.AST, value: unknown): ParseResult<unknown> {
  return parse(EffectSchema.make<Schema>(ast), value);
}
