import {
  compareKeys,
  normalizeField,
  own,
  type ComponentRegistry,
  type ComponentType,
  type JsonValue,
} from "@takten/scene";

/** What a query looks at: an entity of a document, or a live one with its values in document form. */
export interface QuerySubject {
  readonly id: string;
  /** Fields that are not listed have the component's default. */
  readonly components: Readonly<Record<string, Readonly<Record<string, JsonValue>>>>;
}

export type EntityQuery = (subject: QuerySubject) => boolean;

/** `at` and `end` are offsets into the query text, for underlining the problem. */
export class QueryError extends Error {
  constructor(
    readonly code: "syntax" | "unknown-component" | "unknown-field" | "bad-value",
    readonly at: number,
    readonly end: number,
    message: string,
  ) {
    super(message);
    this.name = "QueryError";
  }
}

const OPERATORS = ["==", "!=", ">=", "<=", ">", "<", "="] as const;
type Operator = (typeof OPERATORS)[number];

interface Token {
  readonly kind: "word" | "text" | "operator" | "symbol" | "end";
  readonly value: string;
  readonly at: number;
  readonly end: number;
}

const TOKEN =
  /\s*(?:"([^"]*)"|(==|!=|>=|<=|>|<|=)|([&|!().])|(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?(?![\w-]))|([\p{L}\p{N}_][\p{L}\p{N}_/-]*))/uy;

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  const end = text.trimEnd().length;
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < end) {
    const from = TOKEN.lastIndex;
    const match = TOKEN.exec(text);
    if (!match) {
      const at = from + (text.slice(from).length - text.slice(from).trimStart().length);
      throw new QueryError("syntax", at, at + 1, `unexpected "${text[at] ?? ""}"`);
    }
    const [all, quoted, operator, symbol, number, word] = match;
    const at = from + (all.length - all.trimStart().length);
    const [kind, value]: [Token["kind"], string] =
      quoted !== undefined
        ? ["text", quoted]
        : operator !== undefined
          ? ["operator", operator]
          : symbol !== undefined
            ? ["symbol", symbol]
            : ["word", (number ?? word) as string];
    tokens.push({ kind, value, at, end: TOKEN.lastIndex });
  }
  tokens.push({ kind: "end", value: "", at: text.length, end: text.length });
  return tokens;
}

function compare(operator: Operator, a: JsonValue, b: JsonValue): boolean {
  if (operator === "=" || operator === "==") return a === b;
  if (operator === "!=") return a !== b;
  if (typeof a !== "number" || typeof b !== "number") return false;
  if (operator === ">") return a > b;
  if (operator === "<") return a < b;
  return operator === ">=" ? a >= b : a <= b;
}

class Parser {
  private index = 0;

  constructor(
    private readonly tokens: readonly Token[],
    private readonly registry: ComponentRegistry,
  ) {}

  parse(): EntityQuery {
    const query = this.any();
    const rest = this.peek();
    if (rest.kind !== "end") throw this.unexpected(rest);
    return query;
  }

  private peek(): Token {
    return this.tokens[this.index] as Token;
  }

  private take(): Token {
    const token = this.peek();
    if (token.kind !== "end") this.index++;
    return token;
  }

  private takeSymbol(value: string): boolean {
    const token = this.peek();
    if (token.kind !== "symbol" || token.value !== value) return false;
    this.index++;
    return true;
  }

  private unexpected(token: Token): QueryError {
    const message =
      token.kind === "end" ? "the query is incomplete" : `unexpected "${token.value}"`;
    return new QueryError("syntax", token.at, token.end, message);
  }

  private any(): EntityQuery {
    const options = [this.all()];
    while (this.takeSymbol("|")) options.push(this.all());
    return options.length === 1
      ? (options[0] as EntityQuery)
      : (subject) => options.some((matches) => matches(subject));
  }

  private all(): EntityQuery {
    const terms = [this.term()];
    while (this.takeSymbol("&")) terms.push(this.term());
    return terms.length === 1
      ? (terms[0] as EntityQuery)
      : (subject) => terms.every((matches) => matches(subject));
  }

  private term(): EntityQuery {
    if (this.takeSymbol("!")) {
      const inner = this.term();
      return (subject) => !inner(subject);
    }
    if (this.takeSymbol("(")) {
      const inner = this.any();
      if (!this.takeSymbol(")")) throw this.unexpected(this.peek());
      return inner;
    }
    const token = this.take();
    if (token.kind === "text") return idContains(token.value);
    if (token.kind !== "word") throw this.unexpected(token);
    const type = this.registry.get(token.value);
    if (this.takeSymbol(".")) {
      if (type) return this.field(type);
      const message = `there is no component "${token.value}"`;
      throw new QueryError("unknown-component", token.at, token.end, message);
    }
    if (!type) return idContains(token.value);
    return ({ components }) => Object.hasOwn(components, type.name);
  }

  private field(type: ComponentType): EntityQuery {
    const name = this.take();
    if (name.kind !== "word") throw this.unexpected(name);
    const field = type.fields.get(name.value);
    if (!field) {
      const message = `${type.name} has no field "${name.value}"`;
      throw new QueryError("unknown-field", name.at, name.end, message);
    }
    const operator = this.take();
    if (operator.kind !== "operator") throw this.unexpected(operator);
    const value = this.take();
    if (value.kind !== "word" && value.kind !== "text") throw this.unexpected(value);

    const bad = (expected: string) =>
      new QueryError(
        "bad-value",
        value.at,
        value.end,
        `${type.name}.${name.value}: expected ${expected}, got "${value.value}"`,
      );
    let wanted: JsonValue;
    if (field.kind === "number" || field.kind === "integer") {
      wanted = value.kind === "word" ? Number(value.value) : Number.NaN;
      if (Number.isNaN(wanted)) throw bad("a number");
    } else if (field.kind === "boolean") {
      if (value.value !== "true" && value.value !== "false") throw bad("true or false");
      wanted = value.value === "true";
    } else if (field.kind === "enum") {
      if (!Object.hasOwn(field.values, value.value)) {
        throw bad(Object.keys(field.values).join(", "));
      }
      wanted = value.value;
    } else if (field.kind === "entity") {
      wanted = value.kind === "word" && value.value === "null" ? null : value.value;
    } else if (field.kind === "asset") {
      wanted = value.value;
    } else if (field.kind === "color") {
      const color = normalizeField(field, value.value, "full", () => {});
      if (color === undefined) throw bad('a color like "#ff8800"');
      wanted = color;
    } else if (field.kind === "flags") {
      wanted = value.value.split(" ").filter(Boolean).sort(compareKeys).join(" ");
    } else {
      const message = `${type.name}.${name.value} is a list and cannot be compared`;
      throw new QueryError("bad-value", name.at, name.end, message);
    }
    const ordered = !["=", "==", "!="].includes(operator.value);
    if (ordered && typeof wanted !== "number") {
      const message = `"${operator.value}" only compares numbers`;
      throw new QueryError("bad-value", operator.at, operator.end, message);
    }
    return ({ components }) => {
      const fields = own(components, type.name);
      if (!fields) return false;
      return compare(operator.value as Operator, own(fields, name.value) ?? field.default, wanted);
    };
  }
}

function idContains(text: string): EntityQuery {
  const wanted = text.toLowerCase();
  return ({ id }) => id.toLowerCase().includes(wanted);
}

/**
 * `Collider2D & !Sprite`, `Health.max > 40 | (Enemy & Sprite.layer = 2)`. A word that is not a component, and
 * anything in quotes, matches part of the entity's id. An entity without the component never matches a
 * comparison of one of its fields. An empty query matches everything. Throws `QueryError`.
 */
export function parseQuery(text: string, registry: ComponentRegistry): EntityQuery {
  if (text.trim() === "") return () => true;
  return new Parser(tokenize(text), registry).parse();
}
