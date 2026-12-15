export type State = "PASS" | "FAIL" | "INFO" | "SKIP";

export interface Result {
  readonly state: State;
  readonly name: string;
  readonly text: string;
}

export type Check = readonly [name: string, run: () => Promise<Result | Result[]>];

/** The value below which the part `q` of all lies. */
export function quantile(values: readonly number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? Number.NaN;
}

/** Milliseconds: the middle, what one in twenty exceeds, and the longest. */
export const spread = (values: readonly number[]): string =>
  [0.5, 0.95, 1].map((q) => quantile(values, q).toFixed(2)).join(" / ");

export const formatResults = (head: readonly string[], results: readonly Result[]): string =>
  [...head, ...results.map(({ state, name, text }) => `${state} ${name}: ${text}`)].join("\n");

const STACK_LINES = 4;

/** Safari and iPhones leave the message out of the stack. */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const { message, stack = "" } = error;
  const lines = stack.split("\n").slice(0, STACK_LINES).join("\n");
  return stack.includes(message) ? lines : `${error.name}: ${message}\n${lines}`;
}
