import type { PluralCategory } from "./formats";

const PLURAL_CATEGORIES: readonly PluralCategory[] = ["zero", "one", "two", "few", "many", "other"];
export type { PluralCategory };

const STYLES = {
  number: ["", "integer", "percent"],
  date: ["", "short", "medium", "long"],
  time: ["", "short", "medium"],
} as const;

export type Branches = ReadonlyMap<string, Message>;

export type Part =
  | string
  | { readonly kind: "text"; readonly name: string }
  | { readonly kind: "number" | "date" | "time"; readonly name: string; readonly style: string }
  | { readonly kind: "plural" | "select"; readonly name: string; readonly branches: Branches }
  /** `#`: the number of the innermost plural. */
  | { readonly kind: "count"; readonly name: string };

export type Message = readonly Part[];

/**
 * Parses the supported part of ICU MessageFormat:
 * `{name}`, `{n, number}`, `{n, number, percent}`, `{d, date, long}`, `{d, time}`,
 * `{n, plural, =0 {none} one {# egg} other {# eggs}}`, `{who, select, she {her} other {their}}`.
 * `'{'`, `'}'` and `'#'` are the characters themselves; every other apostrophe is an apostrophe.
 */
export function parseMessage(text: string): Message {
  let at = 0;

  const fail = (message: string): never => {
    throw new Error(`${message} at character ${at + 1} of "${text}"`);
  };
  const skipSpace = () => {
    while (/\s/.test(text.charAt(at))) at++;
  };
  const word = (what: string): string => {
    skipSpace();
    const found = /^[\w.=-]+/.exec(text.slice(at))?.[0] ?? fail(`expected ${what}`);
    at += found.length;
    skipSpace();
    return found;
  };
  const expect = (char: string) => {
    if (text.charAt(at) !== char) fail(`expected "${char}"`);
    at++;
  };

  /** Reads up to the end, or to the `}` that closes the branch. `count` is the parameter `#` stands for. */
  const body = (nested: boolean, count: string | undefined): Message => {
    const parts: Part[] = [];
    let plain = "";
    const flush = () => {
      if (plain !== "") parts.push(plain);
      plain = "";
    };
    while (at < text.length) {
      const char = text.charAt(at);
      const quoted = /^'([{}#])'/.exec(text.slice(at, at + 3))?.[1];
      if (quoted !== undefined) {
        plain += quoted;
        at += 3;
      } else if (char === "{") {
        flush();
        at++;
        parts.push(argument(count));
      } else if (char === "}") {
        if (!nested) fail(`"}" without "{"; write '}' for the character`);
        break;
      } else if (char === "#" && count !== undefined) {
        flush();
        at++;
        parts.push({ kind: "count", name: count });
      } else {
        plain += char;
        at++;
      }
    }
    flush();
    return parts;
  };

  const argument = (count: string | undefined): Part => {
    const name = word("a parameter name");
    if (text.charAt(at) === "}") {
      at++;
      return { kind: "text", name };
    }
    expect(",");
    const kind = word("a kind");
    if (kind === "number" || kind === "date" || kind === "time") {
      let style = "";
      if (text.charAt(at) === ",") {
        at++;
        style = word("a style");
        const styles: readonly string[] = STYLES[kind];
        if (!styles.includes(style)) {
          fail(`unknown ${kind} style "${style}"; known: ${styles.slice(1).join(", ")}`);
        }
      }
      expect("}");
      return { kind, name, style };
    }
    if (kind !== "plural" && kind !== "select") {
      return fail(`unknown kind "${kind}"; known: number, date, time, plural, select`);
    }
    expect(",");
    const branches = new Map<string, Message>();
    skipSpace();
    while (text.charAt(at) !== "}") {
      const selector = word("a branch name");
      const known: readonly string[] = PLURAL_CATEGORIES;
      if (kind === "plural" && !known.includes(selector) && !/^=\d+$/.test(selector)) {
        fail(`"${selector}" is not a plural branch; known: =<number>, ${known.join(", ")}`);
      }
      if (branches.has(selector)) fail(`second branch "${selector}"`);
      expect("{");
      branches.set(selector, body(true, kind === "plural" ? name : count));
      expect("}");
      skipSpace();
    }
    at++;
    if (!branches.has("other")) fail(`{${name}, ${kind}} needs a branch "other"`);
    return { kind, name, branches };
  };

  const ast = body(false, undefined);
  // Reject conflicting intra-message parameter reuse right at parse time.
  extractParamContract(ast);
  return ast;
}

/** Strict parameter contract kind derived from the single `parseMessage` AST. */
export type ParamKind = "number" | "date" | "select" | "text";

/** Parameter contract of a single message, sorted by parameter name. */
export type MessageParamContract = Readonly<Record<string, ParamKind>>;

const compareKeys = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function mergeParamKind(a: ParamKind, b: ParamKind): ParamKind | undefined {
  if (a === b) return a;
  if (a === "text" && (b === "number" || b === "select")) return b;
  if (b === "text" && (a === "number" || a === "select")) return a;
  return undefined;
}

/**
 * Whether a caller supplying `provided` satisfies a message/slot expecting `expected`.
 * Matches TS assignability: `number` and `string` fit `string | number` (`"text"`), while `"date"` only fits `"date"`.
 */
export function isParamKindAssignable(provided: ParamKind, expected: ParamKind): boolean {
  if (provided === expected) return true;
  return expected === "text" && (provided === "number" || provided === "select");
}

/**
 * Extracts the exact parameter contract of a parsed message.
 * Narrowing rules within one message: `"text"` + `"number"` → `"number"`, `"text"` + `"select"` → `"select"`.
 * Incompatible combinations (e.g. `"number"` + `"date"`, `"number"` + `"select"`, `"text"` + `"date"`) throw.
 */
export function extractParamContract(message: Message): MessageParamContract {
  const found = new Map<string, ParamKind>();
  const visit = (parts: Message): void => {
    for (const part of parts) {
      if (typeof part === "string") continue;
      let kind: ParamKind = "text";
      if (part.kind === "number" || part.kind === "plural" || part.kind === "count") {
        kind = "number";
      } else if (part.kind === "date" || part.kind === "time") {
        kind = "date";
      } else if (part.kind === "select") {
        kind = "select";
      }
      const prev = found.get(part.name);
      if (prev === undefined) {
        found.set(part.name, kind);
      } else {
        const merged = mergeParamKind(prev, kind);
        if (merged === undefined) {
          throw new Error(`parameter "${part.name}" cannot be used as both ${prev} and ${kind}`);
        }
        found.set(part.name, merged);
      }
      if (part.kind === "plural" || part.kind === "select") {
        part.branches.forEach(visit);
      }
    }
  };
  visit(message);
  const sorted = Object.create(null) as Record<string, ParamKind>;
  for (const name of [...found.keys()].sort(compareKeys)) {
    sorted[name] = found.get(name)!;
  }
  return sorted;
}

/** Replaces the plain text of a message, also inside branches. */
export function mapText(message: Message, change: (text: string) => string): Message {
  return message.map((part) => {
    if (typeof part === "string") return change(part);
    if (part.kind !== "plural" && part.kind !== "select") return part;
    const branches = new Map<string, Message>();
    part.branches.forEach((branch, name) => branches.set(name, mapText(branch, change)));
    return { ...part, branches };
  });
}
