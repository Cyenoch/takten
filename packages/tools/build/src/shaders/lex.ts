import { ShaderCompileError, type Token } from "./types";

const isIdentStart = (ch: string): boolean =>
  (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_";

const isIdentPart = (ch: string): boolean => isIdentStart(ch) || (ch >= "0" && ch <= "9");

const isDigit = (ch: string): boolean => ch >= "0" && ch <= "9";

const MULTI_CHAR_PUNCTS = [
  "->",
  "==",
  "!=",
  "<=",
  ">=",
  "&&",
  "||",
  "<<",
  ">>",
  "+=",
  "-=",
  "*=",
  "/=",
  "++",
  "--",
] as const;

export interface LineComment {
  readonly text: string;
  readonly line: number;
  readonly colOffset: number;
}

export function tokenizeWgsl(
  source: string,
  file: string,
  startLine = 1,
  initialColOffset = 0,
): {
  readonly tokens: readonly Token[];
  readonly lineComments: readonly LineComment[];
} {
  const tokens: Token[] = [];
  const lineComments: LineComment[] = [];
  const len = source.length;
  let i = 0;
  let line = startLine;
  let lineStart = 0;

  const col = () => i - lineStart + 1 + (line === startLine ? initialColOffset : 0);

  while (i < len) {
    const ch = source[i]!;
    if (ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === "\n") {
      line += 1;
      i += 1;
      lineStart = i;
      continue;
    }
    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }

    // Line comment
    if (ch === "/" && source[i + 1] === "/") {
      const commentLine = line;
      i += 2;
      const commentColOffset = col() - 1;
      const start = i;
      while (i < len && source[i] !== "\n") i += 1;
      lineComments.push({
        text: source.slice(start, i),
        line: commentLine,
        colOffset: commentColOffset,
      });
      continue;
    }

    // Block comment (WGSL allows nested block comments)
    if (ch === "/" && source[i + 1] === "*") {
      const startLineAt = line;
      const startCol = col();
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (source[i] === "/" && source[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (source[i] === "*" && source[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          if (source[i] === "\n") {
            line += 1;
            i += 1;
            lineStart = i;
          } else {
            i += 1;
          }
        }
      }
      if (depth > 0) {
        throw new ShaderCompileError(
          file,
          startLineAt,
          "unclosed block comment /* ... */",
          startCol,
        );
      }
      continue;
    }

    // String literal (for @name("..."))
    if (ch === '"') {
      const startCol = col();
      const startLineAt = line;
      i += 1;
      let text = "";
      let closed = false;
      while (i < len) {
        const cur = source[i]!;
        if (cur === "\\") {
          const next = source[i + 1];
          if (next === undefined || next === "\n") {
            throw new ShaderCompileError(file, startLineAt, "unclosed string literal", startCol);
          }
          text += next;
          i += 2;
          continue;
        }
        if (cur === '"') {
          i += 1;
          closed = true;
          break;
        }
        if (cur === "\n") {
          throw new ShaderCompileError(file, startLineAt, "unclosed string literal", startCol);
        }
        text += cur;
        i += 1;
      }
      if (!closed) {
        throw new ShaderCompileError(file, startLineAt, "unclosed string literal", startCol);
      }
      tokens.push({ kind: "string", text, line: startLineAt, column: startCol });
      continue;
    }

    // Number literal (hex, float, int)
    if (isDigit(ch) || (ch === "." && isDigit(source[i + 1] ?? ""))) {
      const start = i;
      const startCol = col();
      if (ch === "0" && (source[i + 1] === "x" || source[i + 1] === "X")) {
        i += 2;
        const hexStart = i;
        while (i < len && /[0-9a-fA-F]/.test(source[i]!)) i += 1;
        if (i === hexStart) {
          throw new ShaderCompileError(
            file,
            line,
            "invalid hexadecimal literal: expected hex digits after 0x",
            startCol,
          );
        }
        let numKind: "int" | "uint" = "int";
        if (source[i] === "u") {
          numKind = "uint";
          i += 1;
        } else if (source[i] === "i") {
          i += 1;
        }
        tokens.push({
          kind: "number",
          text: source.slice(start, i),
          line,
          column: startCol,
          numKind,
        });
        continue;
      }

      let isFloat = false;
      if (ch === ".") {
        isFloat = true;
        i += 1;
        while (i < len && isDigit(source[i]!)) i += 1;
      } else {
        while (i < len && isDigit(source[i]!)) i += 1;
        if (source[i] === "." && source[i + 1] !== ".") {
          isFloat = true;
          i += 1;
          while (i < len && isDigit(source[i]!)) i += 1;
        }
      }
      if (source[i] === "e" || source[i] === "E") {
        isFloat = true;
        i += 1;
        if (source[i] === "+" || source[i] === "-") i += 1;
        if (!isDigit(source[i] ?? "")) {
          throw new ShaderCompileError(file, line, "invalid exponent in numeric literal", startCol);
        }
        while (i < len && isDigit(source[i]!)) i += 1;
      }

      let numKind: "float" | "int" | "uint" = isFloat ? "float" : "int";
      const suffix = source[i];
      if (suffix === "f" || suffix === "h") {
        numKind = "float";
        i += 1;
      } else if (suffix === "u" && !isFloat) {
        numKind = "uint";
        i += 1;
      } else if (suffix === "i" && !isFloat) {
        numKind = "int";
        i += 1;
      }
      tokens.push({
        kind: "number",
        text: source.slice(start, i),
        line,
        column: startCol,
        numKind,
      });
      continue;
    }

    // Identifier
    if (isIdentStart(ch)) {
      const start = i;
      const startCol = col();
      i += 1;
      while (i < len && isIdentPart(source[i]!)) i += 1;
      tokens.push({ kind: "ident", text: source.slice(start, i), line, column: startCol });
      continue;
    }

    // Multi-char punctuators
    const multi = MULTI_CHAR_PUNCTS.find((p) => source.startsWith(p, i));
    if (multi) {
      tokens.push({ kind: "punct", text: multi, line, column: col() });
      i += multi.length;
      continue;
    }

    // Single-char punctuators
    if ("(){}[];:,+-*/%<>=!&|^~.@".includes(ch)) {
      tokens.push({ kind: "punct", text: ch, line, column: col() });
      i += 1;
      continue;
    }

    throw new ShaderCompileError(file, line, `unexpected character ${JSON.stringify(ch)}`, col());
  }

  tokens.push({ kind: "eof", text: "", line, column: col() });
  return { tokens, lineComments };
}
