/** One entry of a rule's pattern: which values fit. */
export interface RuleEntry {
  /** Undefined for any value. */
  readonly values: readonly number[] | "any" | undefined;
  readonly not: boolean;
}

export function parseRuleEntry(text: string): RuleEntry {
  if (text === ".") return { values: undefined, not: false };
  const not = text.startsWith("!");
  const rest = not ? text.slice(1) : text;
  if (rest === "*") return { values: "any", not };
  const values = rest.split("|").map(Number);
  if (!/^-?\d+(\|-?\d+)*$/.test(rest) || !values.every(Number.isSafeInteger)) {
    throw new Error(
      `expected ".", "*", a value like "3" or "3|4", or "!" before one, got "${text}"`,
    );
  }
  return { values, not };
}

export const fitsEntry = ({ values, not }: RuleEntry, value: number): boolean =>
  values === undefined || (values === "any" ? value !== 0 : values.includes(value)) !== not;
