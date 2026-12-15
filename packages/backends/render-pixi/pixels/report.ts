export interface Check {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export const results: Check[] = [];
/** PNG data URLs by name, written next to the report. */
export const shots: Record<string, string> = {};
export const check = (name: string, ok: boolean, detail: unknown) =>
  results.push({ name, ok, detail: JSON.stringify(detail) });

/** Same colours within 2 of 255 per channel. */
export const close = (a: readonly number[][], b: readonly number[][]) =>
  a.length === b.length &&
  a.every((c, i) => c.every((v, k) => Math.abs(v - ((b[i] as number[])[k] as number)) <= 2));

export const median = (values: number[]) =>
  values.toSorted((a, b) => a - b)[values.length >> 1] as number;
