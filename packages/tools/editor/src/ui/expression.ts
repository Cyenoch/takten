const NUMBER_TOKEN = /^(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?$/i;
const TOKEN_PATTERN = /\d*\.?\d+(?:e[+-]?\d+)?|\S/gi;
const MAX_DEPTH = 64;

type RelativeOp = "+=" | "-=" | "*=" | "*" | "/=" | "/";

const RELATIVE_PREFIX = /^(\+=|-=|\*=|\/=|\*|\/)(.*)$/s;

function evaluateStandalone(text: string): number | null {
  const tokens = text.match(TOKEN_PATTERN);
  if (!tokens || tokens.length === 0) return null;

  let at = 0;
  const take = (...wanted: string[]) =>
    wanted.includes(tokens[at] ?? "") ? tokens[at++] : undefined;

  const atom = (depth: number): number => {
    if (depth > MAX_DEPTH) return Number.NaN;
    if (take("-")) {
      const inner = atom(depth + 1);
      return Number.isFinite(inner) ? -inner : Number.NaN;
    }
    if (take("+")) {
      const inner = atom(depth + 1);
      return Number.isFinite(inner) ? inner : Number.NaN;
    }
    if (take("(")) {
      const inner = sum(depth + 1);
      if (!take(")") || !Number.isFinite(inner)) return Number.NaN;
      return inner;
    }
    const token = tokens[at++];
    if (token === undefined || !NUMBER_TOKEN.test(token)) return Number.NaN;
    const literal = Number(token);
    return Number.isFinite(literal) ? literal : Number.NaN;
  };

  const product = (depth: number): number => {
    let value = atom(depth);
    if (!Number.isFinite(value)) return Number.NaN;
    for (let sign = take("*", "/"); sign; sign = take("*", "/")) {
      const next = atom(depth);
      if (!Number.isFinite(next)) return Number.NaN;
      if (sign === "/") {
        if (next === 0) return Number.NaN;
        value /= next;
      } else {
        value *= next;
      }
      if (!Number.isFinite(value)) return Number.NaN;
    }
    return value;
  };

  const sum = (depth: number): number => {
    let value = product(depth);
    if (!Number.isFinite(value)) return Number.NaN;
    for (let sign = take("+", "-"); sign; sign = take("+", "-")) {
      const next = product(depth);
      if (!Number.isFinite(next)) return Number.NaN;
      value = sign === "+" ? value + next : value - next;
      if (!Number.isFinite(value)) return Number.NaN;
    }
    return value;
  };

  const value = sum(0);
  if (at !== tokens.length || !Number.isFinite(value)) return null;
  return Object.is(value, -0) ? 0 : value;
}

function applyRelative(op: RelativeOp, current: number, rhs: number): number | null {
  let result: number;
  switch (op) {
    case "+=":
      result = current + rhs;
      break;
    case "-=":
      result = current - rhs;
      break;
    case "*=":
    case "*":
      result = current * rhs;
      break;
    case "/=":
    case "/":
      if (rhs === 0) return null;
      result = current / rhs;
      break;
  }
  if (!Number.isFinite(result)) return null;
  return Object.is(result, -0) ? 0 : result;
}

/**
 * Evaluates a pure arithmetic expression using recursive descent (no `eval` or `Function`).
 *
 * Signed literals and unary expressions (`-8`, `+8`, `-10+2`, `-(4+2)`) always evaluate as
 * absolute values regardless of `current`. Explicit relative prefixes (`+=`, `-=`, `*=`, `*`,
 * `/=`, `/`) apply `current <op> rhs` when `current` is finite, and return `null` when
 * `current` is absent or non-finite.
 *
 * Rejects malformed syntax, division by zero, non-finite literals/intermediates, and excessive
 * nesting depth cleanly by returning `null`.
 */
export function evaluateExpression(text: string, current?: number): number | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;

  const rel = RELATIVE_PREFIX.exec(trimmed);
  if (rel) {
    if (current === undefined || !Number.isFinite(current)) return null;
    const op = rel[1] as RelativeOp;
    const rhs = evaluateStandalone(rel[2] ?? "");
    if (rhs === null) return null;
    return applyRelative(op, current, rhs);
  }

  return evaluateStandalone(trimmed);
}

/** Evaluates `text` (optionally relative to `current`), returning `NaN` when invalid. */
export function evaluate(text: string, current?: number): number {
  return evaluateExpression(text, current) ?? Number.NaN;
}
