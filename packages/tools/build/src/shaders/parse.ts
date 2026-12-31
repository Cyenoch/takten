import type { ScalarUniformType, UniformType } from "@takten/render";

import { tokenizeWgsl, type LineComment } from "./lex";
import {
  isReservedUniformIdent,
  ShaderCompileError,
  TYPE_BOOL,
  TYPE_F16,
  TYPE_F32,
  TYPE_I32,
  TYPE_MAT2,
  TYPE_MAT3,
  TYPE_U32,
  TYPE_VEC2_F32,
  TYPE_VEC3_F32,
  TYPE_VEC4_F32,
  TYPE_VOID,
  typeLabel,
  validateShaderName,
  type ConstDecl,
  type ExprNode,
  type FnDecl,
  type FnParam,
  type ShaderType,
  type StmtNode,
  type Token,
  type UniformDecl,
} from "./types";

export class ShaderParser {
  private pos = 0;

  constructor(
    private readonly tokens: readonly Token[],
    private readonly file: string,
  ) {}

  private peek(offset = 0): Token {
    return this.tokens[this.pos + offset] ?? this.tokens[this.tokens.length - 1]!;
  }

  private next(): Token {
    const tok = this.peek();
    if (tok.kind !== "eof") this.pos += 1;
    return tok;
  }

  private fail(tok: Token, reason: string): never {
    throw new ShaderCompileError(this.file, tok.line, reason, tok.column);
  }

  private matchPunct(text: string): boolean {
    const tok = this.peek();
    if (tok.kind === "punct" && tok.text === text) {
      this.pos += 1;
      return true;
    }
    return false;
  }

  private expectPunct(text: string, message?: string): Token {
    const tok = this.peek();
    if (tok.kind === "punct" && tok.text === text) {
      this.pos += 1;
      return tok;
    }
    this.fail(tok, message ?? `expected "${text}", got "${tok.text || "end of file"}"`);
  }

  private expectIdent(message?: string): Token {
    const tok = this.peek();
    if (tok.kind === "ident") {
      this.pos += 1;
      return tok;
    }
    this.fail(tok, message ?? `expected identifier, got "${tok.text || "end of file"}"`);
  }

  parseProgram(): {
    readonly explicitName?: { readonly value: string; readonly line: number };
    readonly uniforms: readonly UniformDecl[];
    readonly consts: readonly ConstDecl[];
    readonly functions: readonly FnDecl[];
  } {
    let explicitName: { readonly value: string; readonly line: number } | undefined;
    const uniforms: UniformDecl[] = [];
    const consts: ConstDecl[] = [];
    const functions: FnDecl[] = [];

    while (this.peek().kind !== "eof") {
      const tok = this.peek();

      // Top-level directive `@name(...)` or `@uniform ...`
      if (tok.kind === "punct" && tok.text === "@") {
        this.next();
        const attr = this.expectIdent("expected attribute name after @");
        if (attr.text === "name") {
          if (this.matchPunct("(")) {
            const nameTok = this.peek();
            if (nameTok.kind !== "string" && nameTok.kind !== "ident") {
              this.fail(nameTok, "expected shader name string or identifier");
            }
            this.next();
            this.expectPunct(")");
            explicitName = {
              value: validateShaderName(nameTok.text, this.file, nameTok.line),
              line: nameTok.line,
            };
          } else {
            const nameTok = this.peek();
            if (nameTok.kind !== "string" && nameTok.kind !== "ident") {
              this.fail(nameTok, "expected shader name after @name");
            }
            this.next();
            explicitName = {
              value: validateShaderName(nameTok.text, this.file, nameTok.line),
              line: nameTok.line,
            };
          }
          this.matchPunct(";");
          continue;
        }
        if (attr.text === "uniform") {
          if (this.peek().kind === "ident" && this.peek().text === "var") this.next();
          uniforms.push(this.parseUniformDecl(true));
          continue;
        }
        this.fail(attr, `unsupported top-level attribute "@${attr.text}" in 2D effect() subset`);
      }

      if (tok.kind === "ident" && (tok.text === "uniform" || tok.text === "var")) {
        if (tok.text === "var") {
          this.next();
          if (!this.matchPunct("<")) {
            this.fail(this.peek(), 'top-level var requires var<uniform> "<name>: <type>;"');
          }
          const addr = this.expectIdent("expected address space");
          if (addr.text !== "uniform") {
            this.fail(addr, `unsupported var<${addr.text}> in 2D effect() subset`);
          }
          this.expectPunct(">");
        } else {
          this.next();
        }
        uniforms.push(this.parseUniformDecl(true));
        continue;
      }

      if (tok.kind === "ident" && tok.text === "const") {
        consts.push(this.parseConstDecl());
        continue;
      }

      if (tok.kind === "ident" && tok.text === "fn") {
        functions.push(this.parseFnDecl());
        continue;
      }

      this.fail(tok, `unexpected top-level token "${tok.text}"`);
    }

    return {
      ...(explicitName !== undefined ? { explicitName } : {}),
      uniforms,
      consts,
      functions,
    };
  }

  /** Parses `<name>: <type>` with unified type parsing (used by both top-level decls and `// @uniform` comments). */
  parseUniformDecl(requireSemicolon: boolean): UniformDecl {
    const nameTok = this.expectIdent("expected uniform identifier");
    if (isReservedUniformIdent(nameTok.text)) {
      this.fail(nameTok, `uniform "${nameTok.text}" uses a reserved identifier`);
    }
    this.expectPunct(":");
    if (this.peek().kind === "eof") {
      this.fail(this.peek(), `uniform "${nameTok.text}" is missing a type`);
    }
    const type = this.parseUniformTypeNode(nameTok.text);
    if (requireSemicolon) {
      this.expectPunct(";");
    } else {
      this.matchPunct(";");
    }
    return { name: nameTok.text, type, line: nameTok.line, column: nameTok.column };
  }

  parseSingleCommentUniform(): UniformDecl {
    const decl = this.parseUniformDecl(false);
    if (this.peek().kind !== "eof") {
      this.fail(this.peek(), `unexpected trailing token "${this.peek().text}" in @uniform`);
    }
    return decl;
  }

  parseCommentUniformList(): readonly UniformDecl[] {
    const decls: UniformDecl[] = [];
    while (this.peek().kind !== "eof") {
      decls.push(this.parseUniformDecl(false));
      if (!this.matchPunct(",")) {
        if (this.peek().kind !== "eof") {
          this.fail(this.peek(), `expected "," or end of @uniforms, got "${this.peek().text}"`);
        }
        break;
      }
    }
    return decls;
  }

  private parseUniformTypeNode(name: string): UniformType {
    const startTok = this.peek();
    let t: ShaderType;
    try {
      t = this.parseType();
    } catch (err) {
      if (err instanceof ShaderCompileError && !err.reason.includes(`uniform "${name}"`)) {
        throw new ShaderCompileError(
          err.file,
          err.line,
          `uniform "${name}": ${err.reason}`,
          err.column,
        );
      }
      throw err;
    }

    const parseArrayLen = (): number => {
      if (this.peek().kind === "punct" && this.peek().text === "]") {
        this.fail(this.peek(), `uniform "${name}" array requires a positive fixed length`);
      }
      const lenExpr = this.parseExpr();
      this.expectPunct("]");
      if (lenExpr.kind !== "number" || lenExpr.numKind === "float") {
        this.fail(startTok, `uniform "${name}" array length must be a positive integer literal`);
      }
      const n = Number(lenExpr.text.replace(/[ui]$/, ""));
      if (!Number.isInteger(n) || n < 1) {
        this.fail(startTok, `uniform "${name}" array length must be a positive integer (got ${n})`);
      }
      return n;
    };

    const toScalar = (st: ShaderType): ScalarUniformType => {
      if (st.kind === "scalar" && (st.scalar === "f32" || st.scalar === "f16")) {
        return "float";
      }
      if (st.kind === "vec" && (st.scalar === "f32" || st.scalar === "f16")) {
        return `vec${st.size}`;
      }
      this.fail(
        startTok,
        `uniform "${name}" has unsupported type "${typeLabel(st)}"; expected float/f32, vec2, vec3, vec4, or fixed-length array`,
      );
    };

    if (t.kind === "array") {
      return { type: `${toScalar(t.element)}[]`, length: t.length };
    }
    if (this.matchPunct("[")) {
      return { type: `${toScalar(t)}[]`, length: parseArrayLen() };
    }
    return toScalar(t);
  }

  private parseType(): ShaderType {
    const tok = this.expectIdent("expected type name");
    const checkPositiveLen = (exprTok: Token, val: number): number => {
      if (!Number.isInteger(val) || val < 1) {
        this.fail(exprTok, `array length must be a positive integer (got ${val})`);
      }
      return val;
    };

    if (tok.text === "array") {
      this.expectPunct("<");
      const elem = this.parseType();
      if (!this.matchPunct(",")) {
        this.fail(this.peek(), "array<T, N> requires a fixed positive integer length");
      }
      const neg = this.matchPunct("-");
      const lenTok = this.peek();
      if (lenTok.kind !== "number" || lenTok.numKind === "float") {
        this.fail(lenTok, "array length must be a positive integer literal");
      }
      this.next();
      const rawNum = Number(lenTok.text.replace(/[ui]$/, ""));
      const len = checkPositiveLen(lenTok, neg ? -rawNum : rawNum);
      this.expectPunct(">");
      return { kind: "array", element: elem, length: len };
    }

    switch (tok.text) {
      case "f32":
      case "float":
        return TYPE_F32;
      case "f16":
      case "half":
        return TYPE_F16;
      case "i32":
      case "int":
        return TYPE_I32;
      case "u32":
      case "uint":
        return TYPE_U32;
      case "bool":
        return TYPE_BOOL;
      case "DepthInput":
        return { kind: "depthInput" };
      case "vec2f":
        return TYPE_VEC2_F32;
      case "vec3f":
        return TYPE_VEC3_F32;
      case "vec4f":
        return TYPE_VEC4_F32;
      case "vec2h":
      case "half2":
        return { kind: "vec", size: 2, scalar: "f16" };
      case "vec3h":
      case "half3":
        return { kind: "vec", size: 3, scalar: "f16" };
      case "vec4h":
      case "half4":
        return { kind: "vec", size: 4, scalar: "f16" };
      case "ivec2":
        return { kind: "vec", size: 2, scalar: "i32" };
      case "ivec3":
        return { kind: "vec", size: 3, scalar: "i32" };
      case "ivec4":
        return { kind: "vec", size: 4, scalar: "i32" };
      case "uvec2":
        return { kind: "vec", size: 2, scalar: "u32" };
      case "uvec3":
        return { kind: "vec", size: 3, scalar: "u32" };
      case "uvec4":
        return { kind: "vec", size: 4, scalar: "u32" };
      case "bvec2":
        return { kind: "vec", size: 2, scalar: "bool" };
      case "bvec3":
        return { kind: "vec", size: 3, scalar: "bool" };
      case "bvec4":
        return { kind: "vec", size: 4, scalar: "bool" };
      case "mat2":
      case "mat2x2f":
        return TYPE_MAT2;
      case "mat3":
      case "mat3x3f":
        return TYPE_MAT3;
      case "vec2":
      case "vec3":
      case "vec4": {
        const size = Number(tok.text[3]) as 2 | 3 | 4;
        if (this.matchPunct("<")) {
          const inner = this.parseType();
          this.expectPunct(">");
          if (
            inner.kind !== "scalar" ||
            (inner.scalar !== "f32" &&
              inner.scalar !== "f16" &&
              inner.scalar !== "i32" &&
              inner.scalar !== "u32" &&
              inner.scalar !== "bool")
          ) {
            this.fail(tok, `invalid vector element type "${typeLabel(inner)}"`);
          }
          return { kind: "vec", size, scalar: inner.scalar };
        }
        return { kind: "vec", size, scalar: "f32" };
      }
      case "mat2x2":
      case "mat3x3": {
        const size = tok.text === "mat2x2" ? 2 : 3;
        if (this.matchPunct("<")) {
          const inner = this.parseType();
          this.expectPunct(">");
          if (inner.kind === "scalar" && inner.scalar === "f16") {
            this.fail(tok, `matrices cannot use f16/half precision (must remain highp f32)`);
          }
          if (inner.kind !== "scalar" || inner.scalar !== "f32") {
            this.fail(tok, `matrix element type must be f32, got ${typeLabel(inner)}`);
          }
        }
        return size === 2 ? TYPE_MAT2 : TYPE_MAT3;
      }
      default:
        this.fail(tok, `unknown type "${tok.text}"`);
    }
  }

  private parseConstDecl(): ConstDecl {
    this.expectIdent(); // "const"
    const nameTok = this.expectIdent("expected const identifier");
    let declaredType: ShaderType | undefined;
    if (this.matchPunct(":")) {
      declaredType = this.parseType();
    }
    this.expectPunct("=");
    const init = this.parseExpr();
    this.expectPunct(";");
    return {
      name: nameTok.text,
      ...(declaredType !== undefined ? { declaredType } : {}),
      init,
      line: nameTok.line,
      column: nameTok.column,
    };
  }

  private parseFnDecl(): FnDecl {
    this.expectIdent(); // "fn"
    const nameTok = this.expectIdent("expected function name");
    this.expectPunct("(");
    const params: FnParam[] = [];
    if (!(this.peek().kind === "punct" && this.peek().text === ")")) {
      for (;;) {
        const pTok = this.expectIdent("expected parameter name");
        this.expectPunct(":");
        const pType = this.parseType();
        params.push({ name: pTok.text, type: pType, line: pTok.line, column: pTok.column });
        if (!this.matchPunct(",")) break;
        if (this.peek().kind === "punct" && this.peek().text === ")") break;
      }
    }
    this.expectPunct(")");
    let returnType: ShaderType = TYPE_VOID;
    if (this.matchPunct("->")) {
      returnType = this.parseType();
    }
    const body = this.parseBlock();
    return {
      name: nameTok.text,
      params,
      returnType,
      body,
      line: nameTok.line,
      column: nameTok.column,
    };
  }

  private parseBlock(): readonly StmtNode[] {
    this.expectPunct("{");
    const stmts: StmtNode[] = [];
    while (!(this.peek().kind === "punct" && this.peek().text === "}")) {
      if (this.peek().kind === "eof") {
        this.fail(this.peek(), 'unclosed block "{"');
      }
      stmts.push(this.parseStmt());
    }
    this.expectPunct("}");
    return stmts;
  }

  private parseStmt(requireSemicolon = true): StmtNode {
    const tok = this.peek();

    if (tok.kind === "punct" && tok.text === "{") {
      return { kind: "block", stmts: this.parseBlock(), line: tok.line };
    }

    if (tok.kind === "ident" && (tok.text === "let" || tok.text === "var")) {
      const mutable = tok.text === "var";
      this.next();
      const nameTok = this.expectIdent("expected variable name");
      let declaredType: ShaderType | undefined;
      if (this.matchPunct(":")) {
        declaredType = this.parseType();
        if (this.matchPunct("[")) {
          if (this.peek().kind !== "number" || this.peek().numKind === "float") {
            this.fail(this.peek(), "array length must be a positive integer");
          }
          const len = Number(this.next().text.replace(/[ui]$/, ""));
          if (!Number.isInteger(len) || len < 1) {
            this.fail(nameTok, `array length must be a positive integer (got ${len})`);
          }
          this.expectPunct("]");
          declaredType = { kind: "array", element: declaredType, length: len };
        }
      }
      let init: ExprNode | undefined;
      if (this.matchPunct("=")) {
        init = this.parseExpr();
      } else if (!mutable) {
        this.fail(nameTok, `"let ${nameTok.text}" must have an initializer`);
      } else if (declaredType === undefined) {
        this.fail(nameTok, `"var ${nameTok.text}" without initializer requires a type annotation`);
      }
      if (requireSemicolon) this.expectPunct(";");
      return {
        kind: "var",
        mutable,
        name: nameTok.text,
        ...(declaredType !== undefined ? { declaredType } : {}),
        ...(init !== undefined ? { init } : {}),
        line: nameTok.line,
        column: nameTok.column,
      };
    }

    if (tok.kind === "ident" && tok.text === "if") {
      return this.parseIfStmt();
    }

    if (tok.kind === "ident" && tok.text === "for") {
      return this.parseForStmt();
    }

    if (tok.kind === "ident" && tok.text === "while") {
      this.next();
      const cond = this.parseExpr();
      const body = this.parseBlock();
      return { kind: "while", cond, body, line: tok.line };
    }

    if (tok.kind === "ident" && tok.text === "return") {
      this.next();
      let value: ExprNode | undefined;
      if (!(this.peek().kind === "punct" && this.peek().text === ";")) {
        value = this.parseExpr();
      }
      if (requireSemicolon) this.expectPunct(";");
      return { kind: "return", ...(value !== undefined ? { value } : {}), line: tok.line };
    }

    if (tok.kind === "ident" && tok.text === "break") {
      this.next();
      if (requireSemicolon) this.expectPunct(";");
      return { kind: "break", line: tok.line };
    }

    if (tok.kind === "ident" && tok.text === "continue") {
      this.next();
      if (requireSemicolon) this.expectPunct(";");
      return { kind: "continue", line: tok.line };
    }

    if (tok.kind === "ident" && tok.text === "discard") {
      this.next();
      if (requireSemicolon) this.expectPunct(";");
      return { kind: "discard", line: tok.line };
    }

    const lhs = this.parseExpr();
    const opTok = this.peek();
    if (
      opTok.kind === "punct" &&
      (opTok.text === "=" ||
        opTok.text === "+=" ||
        opTok.text === "-=" ||
        opTok.text === "*=" ||
        opTok.text === "/=")
    ) {
      this.next();
      const value = this.parseExpr();
      if (requireSemicolon) this.expectPunct(";");
      return { kind: "assign", target: lhs, op: opTok.text, value, line: lhs.line };
    }
    if (opTok.kind === "punct" && (opTok.text === "++" || opTok.text === "--")) {
      this.next();
      if (requireSemicolon) this.expectPunct(";");
      return { kind: "inc", target: lhs, op: opTok.text, line: lhs.line };
    }
    if (requireSemicolon) this.expectPunct(";");
    return { kind: "expr", expr: lhs, line: lhs.line };
  }

  private parseIfStmt(): StmtNode {
    const tok = this.next(); // "if"
    const cond = this.parseExpr();
    const thenBlock = this.parseBlock();
    let elseBranch: readonly StmtNode[] | StmtNode | undefined;
    if (this.peek().kind === "ident" && this.peek().text === "else") {
      this.next();
      if (this.peek().kind === "ident" && this.peek().text === "if") {
        elseBranch = this.parseIfStmt();
      } else {
        elseBranch = this.parseBlock();
      }
    }
    return {
      kind: "if",
      cond,
      thenBlock,
      ...(elseBranch !== undefined ? { elseBranch } : {}),
      line: tok.line,
    };
  }

  private parseForStmt(): StmtNode {
    const tok = this.next(); // "for"
    const hasParen = this.matchPunct("(");
    let init: StmtNode | undefined;
    if (!(this.peek().kind === "punct" && this.peek().text === ";")) {
      init = this.parseStmt(false);
    }
    this.expectPunct(";");
    let cond: ExprNode | undefined;
    if (!(this.peek().kind === "punct" && this.peek().text === ";")) {
      cond = this.parseExpr();
    }
    this.expectPunct(";");
    let update: StmtNode | undefined;
    if (!(this.peek().kind === "punct" && (this.peek().text === ")" || this.peek().text === "{"))) {
      update = this.parseStmt(false);
    }
    if (hasParen) this.expectPunct(")");
    const body = this.parseBlock();
    return {
      kind: "for",
      ...(init !== undefined ? { init } : {}),
      ...(cond !== undefined ? { cond } : {}),
      ...(update !== undefined ? { update } : {}),
      body,
      line: tok.line,
    };
  }

  private parseExpr(): ExprNode {
    return this.parseBinary(0);
  }

  private parseBinary(minPrec: number): ExprNode {
    let left = this.parseUnary();
    for (;;) {
      const opTok = this.peek();
      const prec = opTok.kind === "punct" ? BINARY_PRECEDENCE[opTok.text] : undefined;
      if (prec === undefined || prec < minPrec) break;
      this.next();
      const right = this.parseBinary(prec + 1);
      left = {
        kind: "binary",
        op: opTok.text,
        left,
        right,
        line: opTok.line,
        column: opTok.column,
      };
    }
    return left;
  }

  private parseUnary(): ExprNode {
    const tok = this.peek();
    if (tok.kind === "punct" && (tok.text === "-" || tok.text === "!" || tok.text === "~")) {
      this.next();
      return {
        kind: "unary",
        op: tok.text,
        arg: this.parseUnary(),
        line: tok.line,
        column: tok.column,
      };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): ExprNode {
    let expr = this.parsePrimary();
    for (;;) {
      if (this.matchPunct(".")) {
        const prop = this.expectIdent("expected member or swizzle name");
        expr = {
          kind: "member",
          target: expr,
          prop: prop.text,
          line: prop.line,
          column: prop.column,
        };
        continue;
      }
      if (this.matchPunct("[")) {
        const idx = this.parseExpr();
        this.expectPunct("]");
        expr = { kind: "index", target: expr, index: idx, line: idx.line, column: idx.column };
        continue;
      }
      break;
    }
    return expr;
  }

  private parsePrimary(): ExprNode {
    const tok = this.peek();
    if (tok.kind === "number") {
      this.next();
      return {
        kind: "number",
        text: tok.text,
        numKind: tok.numKind!,
        line: tok.line,
        column: tok.column,
      };
    }
    if (tok.kind === "ident" && (tok.text === "true" || tok.text === "false")) {
      this.next();
      return { kind: "bool", value: tok.text === "true", line: tok.line, column: tok.column };
    }
    if (this.matchPunct("(")) {
      const inner = this.parseExpr();
      this.expectPunct(")");
      return inner;
    }
    if (tok.kind === "ident") {
      this.next();
      // Generic constructor `vec2<f32>(...)` / `mat2x2<f32>(...)` / `array<f32, 3>(...)`
      if (
        (tok.text === "vec2" ||
          tok.text === "vec3" ||
          tok.text === "vec4" ||
          tok.text === "mat2x2" ||
          tok.text === "mat3x3" ||
          tok.text === "array") &&
        this.peek().kind === "punct" &&
        this.peek().text === "<"
      ) {
        this.pos -= 1;
        const typeArg = this.parseType();
        this.expectPunct("(");
        const args = this.parseArgList();
        return {
          kind: "call",
          callee: tok.text,
          typeArg,
          args,
          line: tok.line,
          column: tok.column,
        };
      }
      if (this.matchPunct("(")) {
        const args = this.parseArgList();
        return { kind: "call", callee: tok.text, args, line: tok.line, column: tok.column };
      }
      return { kind: "ident", name: tok.text, line: tok.line, column: tok.column };
    }
    this.fail(tok, `unexpected token "${tok.text || "end of file"}" in expression`);
  }

  private parseArgList(): readonly ExprNode[] {
    const args: ExprNode[] = [];
    if (!(this.peek().kind === "punct" && this.peek().text === ")")) {
      for (;;) {
        args.push(this.parseExpr());
        if (!this.matchPunct(",")) break;
        if (this.peek().kind === "punct" && this.peek().text === ")") break;
      }
    }
    this.expectPunct(")");
    return args;
  }
}

const BINARY_PRECEDENCE: Readonly<Record<string, number>> = {
  "||": 1,
  "&&": 2,
  "|": 3,
  "^": 4,
  "&": 5,
  "==": 6,
  "!=": 6,
  "<": 7,
  "<=": 7,
  ">": 7,
  ">=": 7,
  "<<": 8,
  ">>": 8,
  "+": 9,
  "-": 9,
  "*": 10,
  "/": 10,
  "%": 10,
};

/** Parses `// @name ...`, `// @uniform ...`, and `// @uniforms { ... }` via the unified WGSL tokenizer & parser. */
export function parseCommentDirectives(
  lineComments: readonly LineComment[],
  file: string,
): {
  readonly explicitName?: { readonly value: string; readonly line: number };
  readonly uniforms: readonly UniformDecl[];
  readonly target: "planar" | "spatial" | "shared" | "pbr";
  readonly post?: "scene" | "display";
  readonly library?: { readonly name: "terrain" | "shore"; readonly line: number };
} {
  let target: "planar" | "spatial" | "shared" | "pbr" = "planar";
  let post: "scene" | "display" | undefined;
  let library: { name: "terrain" | "shore"; line: number } | undefined;
  let explicitName: { readonly value: string; readonly line: number } | undefined;
  const uniforms: UniformDecl[] = [];

  for (const comment of lineComments) {
    const trimmed = comment.text.trim();
    if (trimmed.startsWith("@post")) {
      if (post || target !== "planar" || (trimmed !== "@post scene" && trimmed !== "@post display"))
        throw new ShaderCompileError(
          file,
          comment.line,
          "use // @post scene or // @post display exactly once",
          comment.colOffset,
        );
      post = trimmed === "@post scene" ? "scene" : "display";
      continue;
    }
    if (trimmed.startsWith("@material") || trimmed.startsWith("@spatial")) {
      if (
        post ||
        target !== "planar" ||
        ![
          "@spatial pbr",
          "@spatial terrain",
          "@spatial shore",
          "@spatial opaque",
          "@material",
        ].includes(trimmed)
      ) {
        throw new ShaderCompileError(
          file,
          comment.line,
          `invalid material directive "${trimmed}": use // @material, // @spatial opaque, // @spatial pbr, // @spatial shore or // @spatial terrain exactly once`,
        );
      }
      if (trimmed === "@spatial terrain") library = { name: "terrain", line: comment.line };
      if (trimmed === "@spatial shore") library = { name: "shore", line: comment.line };
      target =
        trimmed === "@material"
          ? "shared"
          : trimmed === "@spatial opaque" || library?.name === "shore"
            ? "spatial"
            : "pbr";
      continue;
    }
    const nameMatch = /^@name(?:\s*:|\s+|\(\s*)["']?([^"')\s]+)["']?\)?$/.exec(trimmed);
    if (nameMatch) {
      explicitName = {
        value: validateShaderName(nameMatch[1]!, file, comment.line),
        line: comment.line,
      };
      continue;
    }

    const uniformMatch = /^@uniform\s+(.+)$/.exec(trimmed);
    if (uniformMatch) {
      const body = uniformMatch[1]!;
      const bodyOffset = comment.colOffset + comment.text.indexOf(body);
      const { tokens } = tokenizeWgsl(body, file, comment.line, bodyOffset);
      uniforms.push(new ShaderParser(tokens, file).parseSingleCommentUniform());
      continue;
    }

    const uniformsBlockMatch = /^@uniforms\s*\{([\s\S]*)\}$/.exec(trimmed);
    if (uniformsBlockMatch) {
      const body = uniformsBlockMatch[1]!;
      const bodyOffset = comment.colOffset + comment.text.indexOf(body);
      const { tokens } = tokenizeWgsl(body, file, comment.line, bodyOffset);
      uniforms.push(...new ShaderParser(tokens, file).parseCommentUniformList());
      continue;
    }

    if (
      trimmed.startsWith("@uniforms") ||
      trimmed.startsWith("@uniform") ||
      trimmed.startsWith("@name")
    ) {
      throw new ShaderCompileError(file, comment.line, `malformed shader directive "${trimmed}"`);
    }
  }

  return {
    ...(explicitName !== undefined ? { explicitName } : {}),
    target,
    post,
    library,
    uniforms,
  };
}
