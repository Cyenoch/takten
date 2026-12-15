/** Default values of the parameters; they also fix each parameter's type. */
export type ParameterDocs = Readonly<Record<string, number | boolean | "trigger">>;

type NamesOf<P, TValue> = { [K in keyof P & string]: P[K] extends TValue ? K : never }[keyof P &
  string];

export type NumberParameter<P> = NamesOf<P, number>;
export type SwitchParameter<P> = NamesOf<P, boolean | "trigger">;

const OPERATORS = [">", ">=", "<", "<=", "==", "!="] as const;
type Operator = (typeof OPERATORS)[number];

type Term<P> =
  SwitchParameter<P> | `!${SwitchParameter<P>}` | `${NumberParameter<P>} ${Operator} ${number}`;

/** Shown by the compiler: the part of a condition that is not `switch`, `!switch` or `number > 1` (any comparison). */
interface InvalidTerm<S> {
  readonly invalidTerm: S;
}

/** `S` if it is a valid condition over the parameters `P`. */
export type Condition<S, P> = S extends `${infer A} || ${infer B}`
  ? Both<Condition<A, P>, A, Condition<B, P>, B, S>
  : S extends `${infer A} && ${infer B}`
    ? Both<Condition<A, P>, A, Condition<B, P>, B, S>
    : S extends Term<P>
      ? S
      : InvalidTerm<S>;

type Both<TA, A, TB, B, S> = [TA] extends [A] ? ([TB] extends [B] ? S : TB) : TA;

/** Parameter values by index; switches are 0 and 1. */
export interface ParameterValues {
  get(index: number): number;
}

export type Test = (values: ParameterValues) => boolean;

function parseTerm(term: string, names: readonly string[], parameters: ParameterDocs): Test {
  const indexOf = (name: string) => {
    const index = names.indexOf(name);
    if (index < 0) throw new Error(`unknown parameter "${name}"`);
    return index;
  };
  const comparison = /^(\S+) (>|>=|<|<=|==|!=) (\S+)$/.exec(term);
  if (comparison) {
    const [, name = "", operator, text = ""] = comparison;
    const index = indexOf(name);
    const limit = Number(text);
    if (!Number.isFinite(limit)) throw new Error(`"${text}" is not a number`);
    if (typeof parameters[name] !== "number")
      throw new Error(`"${name}" is not a number parameter`);
    switch (operator as Operator) {
      case ">":
        return (v) => v.get(index) > limit;
      case ">=":
        return (v) => v.get(index) >= limit;
      case "<":
        return (v) => v.get(index) < limit;
      case "<=":
        return (v) => v.get(index) <= limit;
      case "==":
        return (v) => v.get(index) === limit;
      case "!=":
        return (v) => v.get(index) !== limit;
    }
  }
  const negated = term.startsWith("!");
  const name = negated ? term.slice(1) : term;
  const index = indexOf(name);
  if (typeof parameters[name] === "number")
    throw new Error(`compare "${name}", e.g. "${name} > 0"`);
  return (v) => (v.get(index) === 0) === negated;
}

/**
 * Terms joined by `&&` and `||` (`&&` binds tighter): `grounded`, `!attack`, `speed > 0.1`.
 * `names` gives the index of each parameter.
 */
export function parseCondition(
  text: string,
  names: readonly string[],
  parameters: ParameterDocs,
): Test {
  const any = text
    .split("||")
    .map((all) => all.split("&&").map((term) => parseTerm(term.trim(), names, parameters)));
  return (values) => any.some((all) => all.every((test) => test(values)));
}
