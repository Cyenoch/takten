/** What a message parameter may be at most; `MessageParamsMap` narrows it per parameter. */
export type ParamValue = string | number | Date;

export type MessageParamsRecord = Readonly<Record<string, ParamValue>>;

/** Untyped fallback map when no generated `MessageParamsMap` is supplied. */
export type AnyMessageParamsMap = Readonly<Record<string, MessageParamsRecord>>;

/** What one message can show in one language, for tools such as font subsetting. */
export interface MessageText {
  readonly locale: string;
  /** The source or translation file, when known. */
  readonly file?: string;
  /** Undefined for what `number()` and `date()` can write, with or without a message. */
  readonly key?: string;
  /** The text of every branch, without parameters but with what the formats write for them. */
  readonly text: string;
}

/** Distributed union of keys across every branch of `T`. */
export type KeysOfUnion<T> = T extends unknown ? keyof T : never;

/**
 * Selects keys from `Map` whose parameter contract matches `Params` exactly:
 * - `Params = never` selects only zero-parameter keys.
 * - For union `Params`, distributes `KeysOfUnion<Params>` to reject excess keys on any branch,
 *   requires every branch to be assignable to `Map[K]`, and requires every key of `Map[K]` to be
 *   present on every branch (`keyof Params`), blocking cross-branch key assembly.
 */
export type MessageKeyFor<Map, Params = never> = {
  [K in keyof Map & string]: [Params] extends [never]
    ? [Map[K]] extends [never]
      ? K
      : never
    : [Map[K]] extends [never]
      ? never
      : [Params] extends [Map[K]]
        ? [KeysOfUnion<Params>] extends [keyof Map[K]]
          ? [keyof Map[K]] extends [keyof Params]
            ? K
            : never
          : never
        : never;
}[keyof Map & string];

/** Converts a union of parameter object types into their intersection. */
export type UnionToIntersection<U> = (U extends unknown ? (k: U) => void : never) extends (
  k: infer I,
) => void
  ? I
  : never;

type HasNoParam<P, K extends keyof P> = K extends unknown
  ? [P[K]] extends [never]
    ? true
    : false
  : never;

type IsWideParams<P, K extends keyof P> = K extends unknown
  ? [P[K]] extends [never]
    ? false
    : string extends keyof P[K]
      ? true
      : false
  : never;

/**
 * Arguments accepted by `i18n.t(key, ...args)`:
 * - All keys in `K` have no params → `[]`
 * - All keys in `K` have params → `[params: UnionToIntersection<P[K]>]`
 * - Mixed 0-param and parameterized keys in union `K` → `[params: never]` (compile error on every call,
 *   while preserving `Parameters<typeof t>[0]` as the key union instead of collapsing the tuple to `never`).
 */
export type ParamsTuple<P, K extends keyof P> = [IsWideParams<P, K>] extends [true]
  ? [params?: Readonly<Record<string, ParamValue>>]
  : [HasNoParam<P, K>] extends [true]
    ? []
    : [HasNoParam<P, K>] extends [false]
      ? [params: UnionToIntersection<P[K]>]
      : [params: never];
