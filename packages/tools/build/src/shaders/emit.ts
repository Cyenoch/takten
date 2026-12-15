import type { UniformType } from "@takten/render";

import {
  emitContextOfType,
  glslTypeConstructor,
  glslTypeDecl,
  glslVarDecl,
  isFloatLikeScalar,
  isHalfType,
  toHighpType,
  TYPE_F32,
  TYPE_I32,
  wgslTypeDecl,
  type CompiledShader,
  type EmitNumberContext,
  type ExprNode,
  type FnDecl,
  type ConstDecl,
  type GeneratedChunk,
  type ShaderType,
  type StmtNode,
} from "./types";

class LineBuilder {
  private readonly lines: string[] = [];
  private readonly lineSourceNumbers: number[] = [];

  push(text: string, sourceLine: number): void {
    this.lines.push(text);
    this.lineSourceNumbers.push(sourceLine);
  }

  finish(sourceFile: string): {
    readonly code: string;
    readonly chunks: readonly GeneratedChunk[];
  } {
    const chunks: GeneratedChunk[] = [];
    for (let i = 0; i < this.lineSourceNumbers.length; i += 1) {
      const genLine = i + 1;
      const srcLine = this.lineSourceNumbers[i]!;
      const last = chunks[chunks.length - 1];
      if (
        last &&
        last.sourceFile === sourceFile &&
        last.generatedEndLine === genLine - 1 &&
        srcLine === last.sourceStartLine + (genLine - last.generatedStartLine)
      ) {
        chunks[chunks.length - 1] = {
          generatedStartLine: last.generatedStartLine,
          generatedEndLine: genLine,
          sourceFile,
          sourceStartLine: last.sourceStartLine,
        };
      } else {
        chunks.push({
          generatedStartLine: genLine,
          generatedEndLine: genLine,
          sourceFile,
          sourceStartLine: srcLine,
        });
      }
    }
    return { code: this.lines.join("\n"), chunks };
  }
}

function formatFloatLiteral(text: string): string {
  const clean = text.replace(/[fh]$/, "");
  if (clean.includes(".") || clean.includes("e") || clean.includes("E")) {
    if (clean.startsWith(".")) return `0${clean}`;
    if (clean.endsWith(".")) return `${clean}0`;
    return clean;
  }
  return `${clean}.0`;
}

function isConcreteType(t: ShaderType | undefined): boolean {
  return t !== undefined && !(t.kind === "scalar" && t.scalar === "abstract-int");
}

function isComparisonOrLogicalOp(op: string): boolean {
  return (
    op === "==" ||
    op === "!=" ||
    op === "<" ||
    op === "<=" ||
    op === ">" ||
    op === ">=" ||
    op === "&&" ||
    op === "||"
  );
}

function isAbstractOrFloatLike(t: ShaderType | undefined): boolean {
  if (!t) return true;
  if (t.kind === "scalar") return t.scalar === "abstract-int" || isFloatLikeScalar(t.scalar);
  if (t.kind === "vec") return t.scalar === "f32" || t.scalar === "f16";
  if (t.kind === "mat") return true;
  if (t.kind === "array") return isAbstractOrFloatLike(t.element);
  return false;
}

function ctorArgContext(
  defaultCtx: EmitNumberContext,
  argType: ShaderType | undefined,
): EmitNumberContext {
  if (!isConcreteType(argType)) return defaultCtx;
  if (defaultCtx === "float" && isAbstractOrFloatLike(argType)) return "float";
  return emitContextOfType(argType);
}

function mergeEmitContext(a: EmitNumberContext, b: EmitNumberContext): EmitNumberContext {
  if (a === "float" || b === "float") return "float";
  if (a === "uint" || b === "uint") return "uint";
  return "none";
}

function emitExpr(
  expr: ExprNode,
  target: "glsl" | "wgsl",
  fns: ReadonlyMap<string, FnDecl>,
  expectContext: EmitNumberContext = "none",
): string {
  switch (expr.kind) {
    case "number": {
      const isAbstractInt = expr.numKind === "int" && !expr.text.endsWith("i");
      if (expr.numKind === "float" || (expectContext === "float" && isAbstractInt)) {
        return formatFloatLiteral(expr.text);
      }
      if (target === "glsl") {
        if (expectContext === "uint" && isAbstractInt) {
          return `${expr.text}u`;
        }
        return expr.text.replace(/i$/, "");
      }
      return expr.text;
    }
    case "bool":
      return expr.value ? "true" : "false";
    case "ident":
      return expr.name;
    case "unary": {
      const ctx =
        expr.op === "!"
          ? "none"
          : isConcreteType(expr.inferredType)
            ? emitContextOfType(expr.inferredType)
            : expectContext;
      const inner = emitExpr(expr.arg, target, fns, ctx);
      return `${expr.op}${wrapIfNeeded(expr.arg, inner)}`;
    }
    case "binary": {
      const selfCtx = emitContextOfType(expr.inferredType);
      const combined = isComparisonOrLogicalOp(expr.op)
        ? "none"
        : isConcreteType(expr.inferredType)
          ? selfCtx
          : expectContext;
      const lCtx = mergeEmitContext(combined, emitContextOfType(expr.right.inferredType));
      const rCtx = mergeEmitContext(combined, emitContextOfType(expr.left.inferredType));
      const l = emitExpr(expr.left, target, fns, lCtx);
      const r = emitExpr(expr.right, target, fns, rCtx);
      if (expr.op === "%" && target === "glsl" && combined === "float") {
        return `mod(${l}, ${r})`;
      }
      return `${formatBinaryOperand(expr.left, l, expr.op, false)} ${expr.op} ${formatBinaryOperand(expr.right, r, expr.op, true)}`;
    }
    case "member": {
      const obj = emitExpr(expr.target, target, fns, "none");
      const wrapped =
        expr.target.kind === "binary" || expr.target.kind === "unary" ? `(${obj})` : obj;
      return `${wrapped}.${expr.prop}`;
    }
    case "index": {
      const obj = emitExpr(expr.target, target, fns, "none");
      const wrapped =
        expr.target.kind === "binary" || expr.target.kind === "unary" ? `(${obj})` : obj;
      const idx = emitExpr(expr.index, target, fns, "none");
      return `${wrapped}[${idx}]`;
    }
    case "call":
      return emitCall(expr, target, fns, expectContext);
  }
}

function wrapIfNeeded(node: ExprNode, code: string): string {
  return node.kind === "binary" ? `(${code})` : code;
}

const OP_PREC: Readonly<Record<string, number>> = {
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

function formatBinaryOperand(
  operand: ExprNode,
  code: string,
  parentOp: string,
  isRight: boolean,
): string {
  if (operand.kind !== "binary") return code;
  const p = OP_PREC[parentOp] ?? 0;
  const c = OP_PREC[operand.op] ?? 0;
  if (c < p || (isRight && c === p && (parentOp === "-" || parentOp === "/" || parentOp === "%"))) {
    return `(${code})`;
  }
  return code;
}

const GLSL_RENAMES: Readonly<Record<string, string>> = {
  atan2: "atan",
  inverseSqrt: "inversesqrt",
  dpdx: "dFdx",
  dpdy: "dFdy",
  vec2f: "vec2",
  vec3f: "vec3",
  vec4f: "vec4",
  vec2h: "vec2",
  vec3h: "vec3",
  vec4h: "vec4",
  half2: "vec2",
  half3: "vec3",
  half4: "vec4",
  mat2x2: "mat2",
  mat2x2f: "mat2",
  mat3x3: "mat3",
  mat3x3f: "mat3",
  i32: "int",
  u32: "uint",
};

const WGSL_RENAMES: Readonly<Record<string, string>> = {
  inversesqrt: "inverseSqrt",
  dFdx: "dpdx",
  dFdy: "dpdy",
  vec2: "vec2<f32>",
  vec3: "vec3<f32>",
  vec4: "vec4<f32>",
  vec2f: "vec2<f32>",
  vec3f: "vec3<f32>",
  vec4f: "vec4<f32>",
  vec2h: "vec2<f32>",
  vec3h: "vec3<f32>",
  vec4h: "vec4<f32>",
  half2: "vec2<f32>",
  half3: "vec3<f32>",
  half4: "vec4<f32>",
  ivec2: "vec2<i32>",
  ivec3: "vec3<i32>",
  ivec4: "vec4<i32>",
  uvec2: "vec2<u32>",
  uvec3: "vec3<u32>",
  uvec4: "vec4<u32>",
  bvec2: "vec2<bool>",
  bvec3: "vec3<bool>",
  bvec4: "vec4<bool>",
  mat2: "mat2x2<f32>",
  mat2x2: "mat2x2<f32>",
  mat2x2f: "mat2x2<f32>",
  mat3: "mat3x3<f32>",
  mat3x3: "mat3x3<f32>",
  mat3x3f: "mat3x3<f32>",
  int: "i32",
  uint: "u32",
};

const INT_CONSTRUCTORS = new Set([
  "i32",
  "int",
  "u32",
  "uint",
  "ivec2",
  "ivec3",
  "ivec4",
  "uvec2",
  "uvec3",
  "uvec4",
  "bool",
  "bvec2",
  "bvec3",
  "bvec4",
]);

function polymorphicContext(
  expr: Extract<ExprNode, { readonly kind: "call" }>,
  parentContext: EmitNumberContext,
): EmitNumberContext {
  return isConcreteType(expr.inferredType) ? emitContextOfType(expr.inferredType) : parentContext;
}

function emitCall(
  expr: Extract<ExprNode, { readonly kind: "call" }>,
  target: "glsl" | "wgsl",
  fns: ReadonlyMap<string, FnDecl>,
  parentContext: EmitNumberContext,
): string {
  const args = expr.args;

  // Type constructors with explicit `<T>` (e.g., vec4<f16>(...), array<f32, 3>(...))
  if (expr.typeArg !== undefined) {
    const t = expr.typeArg;
    const argCtx = emitContextOfType(t);
    const singleArg = args.length === 1 ? args[0] : undefined;
    const argType = singleArg?.inferredType;
    if (singleArg !== undefined && argType !== undefined) {
      if (
        (t.kind === "scalar" &&
          t.scalar === "f16" &&
          argType.kind === "scalar" &&
          isFloatLikeScalar(argType.scalar)) ||
        (t.kind === "vec" &&
          t.scalar === "f16" &&
          argType.kind === "vec" &&
          argType.size === t.size &&
          (argType.scalar === "f32" || argType.scalar === "f16"))
      ) {
        return emitExpr(singleArg, target, fns, "float");
      }
      if (
        target === "wgsl" &&
        t.kind === "vec" &&
        argType.kind === "vec" &&
        argType.size === t.size &&
        (t.scalar === "f32" || t.scalar === "f16") &&
        (argType.scalar === "f32" || argType.scalar === "f16")
      ) {
        return emitExpr(singleArg, target, fns, "float");
      }
    }
    const renderedArgs = args
      .map((a) => emitExpr(a, target, fns, ctorArgContext(argCtx, a.inferredType)))
      .join(", ");
    const ctor = target === "glsl" ? glslTypeConstructor(t) : wgslTypeDecl(t);
    return `${ctor}(${renderedArgs})`;
  }

  if (expr.callee === "f16" || expr.callee === "half") {
    const arg = args[0]!;
    if (arg.inferredType?.kind === "scalar" && isFloatLikeScalar(arg.inferredType.scalar)) {
      return emitExpr(arg, target, fns, "float");
    }
    const inner = emitExpr(arg, target, fns, ctorArgContext("float", arg.inferredType));
    return target === "glsl" ? `float(${inner})` : `f32(${inner})`;
  }

  if (expr.callee === "f32" || expr.callee === "float") {
    const arg = args[0]!;
    const inner = emitExpr(arg, target, fns, ctorArgContext("float", arg.inferredType));
    return target === "glsl" ? `float(${inner})` : `f32(${inner})`;
  }

  if (expr.callee === "source" || expr.callee === "map") {
    return `${expr.callee}(${emitExpr(args[0]!, target, fns, "float")})`;
  }

  if (expr.callee === "textureSample") {
    const tex = args[0]!;
    const samp = args[1]!;
    const uv = emitExpr(args[2]!, target, fns, "float");
    if (tex.kind === "ident" && tex.name === "uTexture") return `source(${uv})`;
    if (tex.kind === "ident" && tex.name === "uMap") return `map(${uv})`;
    if (target === "wgsl") {
      return `textureSampleLevel(${emitExpr(tex, "wgsl", fns)}, ${emitExpr(samp, "wgsl", fns)}, ${uv}, 0.0)`;
    }
    return `texture(${emitExpr(tex, "glsl", fns)}, ${uv})`;
  }

  if (expr.callee === "textureSampleLevel") {
    const tex = args[0]!;
    const samp = args[1]!;
    const uv = emitExpr(args[2]!, target, fns, "float");
    const lod = emitExpr(args[3]!, target, fns, "float");
    if (tex.kind === "ident" && tex.name === "uTexture") return `source(${uv})`;
    if (tex.kind === "ident" && tex.name === "uMap") return `map(${uv})`;
    if (target === "wgsl") {
      return `textureSampleLevel(${emitExpr(tex, "wgsl", fns)}, ${emitExpr(samp, "wgsl", fns)}, ${uv}, ${lod})`;
    }
    return `textureLod(${emitExpr(tex, "glsl", fns)}, ${uv}, ${lod})`;
  }

  if (expr.callee === "select") {
    const branchCtx = polymorphicContext(expr, parentContext);
    const fVal = emitExpr(args[0]!, target, fns, branchCtx);
    const tVal = emitExpr(args[1]!, target, fns, branchCtx);
    const cond = emitExpr(args[2]!, target, fns, "none");
    if (target === "wgsl") {
      return `select(${fVal}, ${tVal}, ${cond})`;
    }
    if (args[2]!.inferredType?.kind === "vec") {
      return `mix(${fVal}, ${tVal}, ${cond})`;
    }
    return `(${cond} ? ${tVal} : ${fVal})`;
  }

  if (expr.callee === "saturate") {
    const val = emitExpr(args[0]!, target, fns, "float");
    if (target === "wgsl") return `saturate(${val})`;
    const t = args[0]!.inferredType;
    const zero = t?.kind === "vec" ? `vec${t.size}(0.0)` : "0.0";
    const one = t?.kind === "vec" ? `vec${t.size}(1.0)` : "1.0";
    return `clamp(${val}, ${zero}, ${one})`;
  }

  if (expr.callee === "mod" && target === "wgsl") {
    const x = emitExpr(args[0]!, "wgsl", fns, "float");
    const y = emitExpr(args[1]!, "wgsl", fns, "float");
    return `(${x} - ${y} * floor(${x} / ${y}))`;
  }

  const mappedName =
    target === "glsl"
      ? (GLSL_RENAMES[expr.callee] ?? expr.callee)
      : (WGSL_RENAMES[expr.callee] ?? expr.callee);

  const userFn = fns.get(expr.callee);
  const isIntCtor = INT_CONSTRUCTORS.has(expr.callee);
  const isPolymorphicBuiltin =
    expr.callee === "min" || expr.callee === "max" || expr.callee === "clamp";
  const polyCtx = isPolymorphicBuiltin ? polymorphicContext(expr, parentContext) : undefined;

  const renderedArgs = args
    .map((a, idx) => {
      let argCtx: EmitNumberContext;
      if (userFn !== undefined) {
        argCtx = emitContextOfType(userFn.params[idx]?.type);
      } else if (polyCtx !== undefined) {
        argCtx = polyCtx;
      } else if (isIntCtor) {
        argCtx = "none";
      } else if (expr.callee === "abs" || expr.callee === "sign") {
        const at = a.inferredType;
        argCtx = isConcreteType(at) ? emitContextOfType(at) : parentContext;
      } else {
        argCtx = ctorArgContext("float", a.inferredType);
      }
      return emitExpr(a, target, fns, argCtx);
    })
    .join(", ");

  return `${mappedName}(${renderedArgs})`;
}

function emitStmtList(
  stmts: readonly StmtNode[],
  target: "glsl" | "wgsl",
  out: LineBuilder,
  indent: string,
  fns: ReadonlyMap<string, FnDecl>,
  expectedReturn?: ShaderType,
): void {
  for (const stmt of stmts) {
    emitStmt(stmt, target, out, indent, fns, expectedReturn);
  }
}

function emitInlineInitOrUpdate(
  stmt: StmtNode,
  target: "glsl" | "wgsl",
  fns: ReadonlyMap<string, FnDecl>,
): string {
  if (stmt.kind === "var") {
    const effectiveType = stmt.declaredType ?? stmt.init?.inferredType ?? TYPE_I32;
    const ctx = emitContextOfType(effectiveType);
    const val = stmt.init ? ` = ${emitExpr(stmt.init, target, fns, ctx)}` : "";
    if (target === "glsl") {
      return `${glslVarDecl(effectiveType, stmt.name)}${val}`;
    }
    const typeAnn = stmt.declaredType ? `: ${wgslTypeDecl(stmt.declaredType)}` : "";
    return `${stmt.mutable ? "var" : "let"} ${stmt.name}${typeAnn}${val}`;
  }
  if (stmt.kind === "assign") {
    const ctx = emitContextOfType(stmt.target.inferredType);
    return `${emitExpr(stmt.target, target, fns, "none")} ${stmt.op} ${emitExpr(stmt.value, target, fns, ctx)}`;
  }
  if (stmt.kind === "inc") {
    return `${emitExpr(stmt.target, target, fns, "none")}${stmt.op}`;
  }
  if (stmt.kind === "expr") {
    return emitExpr(stmt.expr, target, fns, "none");
  }
  return "";
}

function emitStmt(
  stmt: StmtNode,
  target: "glsl" | "wgsl",
  out: LineBuilder,
  indent: string,
  fns: ReadonlyMap<string, FnDecl>,
  expectedReturn?: ShaderType,
): void {
  switch (stmt.kind) {
    case "block":
      out.push(`${indent}{`, stmt.line);
      emitStmtList(stmt.stmts, target, out, `${indent}  `, fns, expectedReturn);
      out.push(`${indent}}`, stmt.line);
      break;
    case "var": {
      const effectiveType = stmt.declaredType ?? stmt.init?.inferredType ?? TYPE_F32;
      const resolvedType =
        effectiveType.kind === "scalar" && effectiveType.scalar === "abstract-int"
          ? TYPE_I32
          : effectiveType.kind === "scalar" && effectiveType.scalar === "abstract-float"
            ? TYPE_F32
            : effectiveType;
      const ctx = emitContextOfType(resolvedType);
      const initCode = stmt.init ? ` = ${emitExpr(stmt.init, target, fns, ctx)}` : "";
      if (target === "glsl") {
        out.push(`${indent}${glslVarDecl(resolvedType, stmt.name)}${initCode};`, stmt.line);
      } else {
        const typeAnn =
          stmt.declaredType !== undefined
            ? `: ${wgslTypeDecl(stmt.declaredType)}`
            : stmt.init?.inferredType !== undefined && isHalfType(stmt.init.inferredType)
              ? `: ${wgslTypeDecl(resolvedType)}`
              : "";
        out.push(
          `${indent}${stmt.mutable ? "var" : "let"} ${stmt.name}${typeAnn}${initCode};`,
          stmt.line,
        );
      }
      break;
    }
    case "assign": {
      const ctx = emitContextOfType(stmt.target.inferredType);
      out.push(
        `${indent}${emitExpr(stmt.target, target, fns, "none")} ${stmt.op} ${emitExpr(stmt.value, target, fns, ctx)};`,
        stmt.line,
      );
      break;
    }
    case "inc":
      out.push(`${indent}${emitExpr(stmt.target, target, fns, "none")}${stmt.op};`, stmt.line);
      break;
    case "if": {
      out.push(`${indent}if (${emitExpr(stmt.cond, target, fns, "none")}) {`, stmt.line);
      emitStmtList(stmt.thenBlock, target, out, `${indent}  `, fns, expectedReturn);
      if (stmt.elseBranch === undefined) {
        out.push(`${indent}}`, stmt.line);
      } else if (Array.isArray(stmt.elseBranch)) {
        out.push(`${indent}} else {`, stmt.line);
        emitStmtList(stmt.elseBranch, target, out, `${indent}  `, fns, expectedReturn);
        out.push(`${indent}}`, stmt.line);
      } else {
        const elseIf = stmt.elseBranch as Extract<StmtNode, { readonly kind: "if" }>;
        emitElseIf(elseIf, target, out, indent, fns, expectedReturn);
      }
      break;
    }
    case "for": {
      const initStr = stmt.init ? emitInlineInitOrUpdate(stmt.init, target, fns) : "";
      const condStr = stmt.cond ? emitExpr(stmt.cond, target, fns, "none") : "";
      const updStr = stmt.update ? emitInlineInitOrUpdate(stmt.update, target, fns) : "";
      out.push(`${indent}for (${initStr}; ${condStr}; ${updStr}) {`, stmt.line);
      emitStmtList(stmt.body, target, out, `${indent}  `, fns, expectedReturn);
      out.push(`${indent}}`, stmt.line);
      break;
    }
    case "while":
      out.push(`${indent}while (${emitExpr(stmt.cond, target, fns, "none")}) {`, stmt.line);
      emitStmtList(stmt.body, target, out, `${indent}  `, fns, expectedReturn);
      out.push(`${indent}}`, stmt.line);
      break;
    case "return": {
      if (!stmt.value) {
        out.push(`${indent}return;`, stmt.line);
      } else {
        const ctx = expectedReturn ? emitContextOfType(expectedReturn) : "float";
        out.push(`${indent}return ${emitExpr(stmt.value, target, fns, ctx)};`, stmt.line);
      }
      break;
    }
    case "break":
      out.push(`${indent}break;`, stmt.line);
      break;
    case "continue":
      out.push(`${indent}continue;`, stmt.line);
      break;
    case "discard":
      out.push(`${indent}discard;`, stmt.line);
      break;
    case "expr":
      out.push(`${indent}${emitExpr(stmt.expr, target, fns, "none")};`, stmt.line);
      break;
  }
}

function emitElseIf(
  stmt: Extract<StmtNode, { readonly kind: "if" }>,
  target: "glsl" | "wgsl",
  out: LineBuilder,
  indent: string,
  fns: ReadonlyMap<string, FnDecl>,
  expectedReturn?: ShaderType,
): void {
  out.push(`${indent}} else if (${emitExpr(stmt.cond, target, fns, "none")}) {`, stmt.line);
  emitStmtList(stmt.thenBlock, target, out, `${indent}  `, fns, expectedReturn);
  if (stmt.elseBranch === undefined) {
    out.push(`${indent}}`, stmt.line);
  } else if (Array.isArray(stmt.elseBranch)) {
    out.push(`${indent}} else {`, stmt.line);
    emitStmtList(stmt.elseBranch, target, out, `${indent}  `, fns, expectedReturn);
    out.push(`${indent}}`, stmt.line);
  } else {
    emitElseIf(
      stmt.elseBranch as Extract<StmtNode, { readonly kind: "if" }>,
      target,
      out,
      indent,
      fns,
      expectedReturn,
    );
  }
}

function glslReturnType(t: ShaderType): string {
  return t.kind === "array" ? `${glslTypeDecl(t.element)}[${t.length}]` : glslTypeDecl(t);
}

export function emitTargetCode(
  target: "glsl" | "wgsl",
  sourceFile: string,
  consts: readonly ConstDecl[],
  functions: readonly FnDecl[],
  fns: ReadonlyMap<string, FnDecl>,
  reachableFns: ReadonlySet<string>,
): { readonly code: string; readonly chunks: readonly GeneratedChunk[] } {
  const out = new LineBuilder();

  for (const c of consts) {
    const resolvedType =
      c.declaredType ??
      (c.init.inferredType?.kind === "scalar" && c.init.inferredType.scalar === "abstract-int"
        ? TYPE_I32
        : toHighpType(c.init.inferredType ?? TYPE_F32));
    const ctx = emitContextOfType(resolvedType);
    const val = emitExpr(c.init, target, fns, ctx);
    if (target === "glsl") {
      out.push(`const ${glslVarDecl(resolvedType, c.name)} = ${val};`, c.line);
    } else {
      out.push(`const ${c.name}: ${wgslTypeDecl(resolvedType)} = ${val};`, c.line);
    }
  }

  const helpers = functions.filter((fn) => fn.name !== "effect" && reachableFns.has(fn.name));
  const entryFn = functions.find((fn) => fn.name === "effect");
  const ordered = entryFn ? [...helpers, entryFn] : helpers;

  if (target === "glsl" && helpers.length > 1) {
    for (const fn of helpers) {
      const params = fn.params.map((p) => glslVarDecl(p.type, p.name)).join(", ");
      out.push(`${glslReturnType(fn.returnType)} ${fn.name}(${params});`, fn.line);
    }
  }

  for (const fn of ordered) {
    const params = fn.params
      .map((p) =>
        target === "glsl" ? glslVarDecl(p.type, p.name) : `${p.name}: ${wgslTypeDecl(p.type)}`,
      )
      .join(", ");
    if (target === "glsl") {
      out.push(`${glslReturnType(fn.returnType)} ${fn.name}(${params}) {`, fn.line);
    } else {
      const ret = fn.returnType.kind === "void" ? "" : ` -> ${wgslTypeDecl(fn.returnType)}`;
      out.push(`fn ${fn.name}(${params})${ret} {`, fn.line);
    }
    emitStmtList(fn.body, target, out, "  ", fns, fn.returnType);
    const closeLine = fn.body.at(-1)?.line ?? fn.line;
    out.push("}", closeLine);
  }

  return out.finish(sourceFile);
}

const templateText = (text: string): string => text.replace(/[`\\]|\$\{/g, "\\$&");

function uniformTypeToTs(type: UniformType): string {
  if (typeof type === "string") return JSON.stringify(type);
  return `{ readonly type: ${JSON.stringify(type.type)}; readonly length: ${type.length} }`;
}

export function renderShadersModule(shaders: readonly CompiledShader[]): {
  readonly code: string;
  readonly chunks: readonly GeneratedChunk[];
} {
  const lines: string[] = [];
  const chunks: GeneratedChunk[] = [];

  lines.push(
    "// Generated from *.shader.wgsl; do not edit.",
    'import type { ShaderDef, UniformSlot } from "@takten/render";',
    "",
    "declare const ENGINE_WEBGPU: boolean | undefined;",
    "",
    "/** Standalone GLSL ES 3.00 std140 uniform block field layout (differs from `@takten/render` packed `uParams`). */",
    "export interface ShaderStd140Field {",
    "  readonly name: string;",
    '  readonly type: "float" | "vec2" | "vec3" | "vec4";',
    "  readonly length: number;",
    "  readonly isArray: boolean;",
    "  readonly byteOffset: number;",
    "  readonly byteSize: number;",
    "  readonly elementStride: number;",
    "}",
    "",
    "/** Standalone GLSL ES 3.00 std140 uniform block layout (see `SHADER_PARAM_LAYOUTS` for `@takten/render` `uParams` packing). */",
    "export interface ShaderStd140Layout {",
    "  readonly byteSize: number;",
    "  readonly vec4Count: number;",
    "  readonly fields: readonly ShaderStd140Field[];",
    "}",
    "",
    "/** `@takten/render` / `@takten/render-pixi` packed `uParams_N` uniform slot layout from `uniformSlots()`. */",
    "export interface ShaderParamLayout {",
    "  readonly floatCount: number;",
    "  readonly byteSize: number;",
    "  readonly vec4Count: number;",
    "  readonly uniformVectors: number;",
    "  readonly slots: readonly UniformSlot[];",
    "}",
    "",
    "export interface ShaderBuiltinFlags {",
    "  readonly uTime: boolean;",
    "  readonly uSize: boolean;",
    "  readonly screenUv: boolean;",
    "  readonly map: boolean;",
    "  readonly source: boolean;",
    "  readonly custom: boolean;",
    "}",
    "",
    "export interface ShaderLineChunk {",
    "  readonly generatedStartLine: number;",
    "  readonly generatedEndLine: number;",
    "  readonly sourceFile: string;",
    "  readonly sourceStartLine: number;",
    "}",
    "",
  );

  for (const shader of shaders) {
    const uniformEntries = Object.entries(shader.uniforms);
    if (uniformEntries.length === 0) {
      lines.push(`export const ${shader.exportName}: ShaderDef<{}> = {`);
    } else {
      lines.push(`export const ${shader.exportName}: ShaderDef<{`);
      for (const [k, v] of uniformEntries) {
        lines.push(`  readonly ${k}: ${uniformTypeToTs(v)};`);
      }
      lines.push("}> = {");
    }
    lines.push(`  name: ${JSON.stringify(shader.name)},`);
    if (uniformEntries.length === 0) {
      lines.push("  uniforms: {},");
    } else {
      lines.push("  uniforms: {");
      for (const [k, v] of uniformEntries) {
        const uLine = shader.uniformLines[k];
        if (uLine !== undefined) {
          const genLine = lines.length + 1;
          chunks.push({
            generatedStartLine: genLine,
            generatedEndLine: genLine,
            sourceFile: shader.sourceFile,
            sourceStartLine: uLine,
          });
        }
        lines.push(`    ${k}: ${JSON.stringify(v)},`);
      }
      lines.push("  },");
    }

    const fragmentPrefix = "  fragment: `";
    const fragLines = templateText(shader.fragment).split("\n");
    const fragBaseLine = lines.length;
    for (let i = 0; i < fragLines.length; i += 1) {
      const prefix = i === 0 ? fragmentPrefix : "";
      const suffix = i === fragLines.length - 1 ? "`," : "";
      lines.push(`${prefix}${fragLines[i]}${suffix}`);
    }
    for (const chunk of shader.fragmentChunks) {
      chunks.push({
        generatedStartLine: fragBaseLine + chunk.generatedStartLine,
        generatedEndLine: fragBaseLine + chunk.generatedEndLine,
        sourceFile: chunk.sourceFile,
        sourceStartLine: chunk.sourceStartLine,
      });
    }

    const wgslPrefix = '  wgsl: (typeof ENGINE_WEBGPU === "undefined" || ENGINE_WEBGPU) ? `';
    const wgslLines = templateText(shader.wgsl).split("\n");
    const wgslBaseLine = lines.length;
    for (let i = 0; i < wgslLines.length; i += 1) {
      const prefix = i === 0 ? wgslPrefix : "";
      const suffix = i === wgslLines.length - 1 ? "` : undefined," : "";
      lines.push(`${prefix}${wgslLines[i]}${suffix}`);
    }
    for (const chunk of shader.wgslChunks) {
      chunks.push({
        generatedStartLine: wgslBaseLine + chunk.generatedStartLine,
        generatedEndLine: wgslBaseLine + chunk.generatedEndLine,
        sourceFile: chunk.sourceFile,
        sourceStartLine: chunk.sourceStartLine,
      });
    }
    lines.push("};", "");
  }

  lines.push("export const SHADERS = {");
  for (const shader of shaders) {
    lines.push(`  ${JSON.stringify(shader.name)}: ${shader.exportName},`);
  }
  lines.push("} as const;", "");
  lines.push("export type ProjectShaderName = keyof typeof SHADERS;", "");

  lines.push(
    "/** `@takten/render` packed `uParams_N` slot layouts matching `uniformSlots()` and `@takten/render-pixi`. */",
    "export const SHADER_PARAM_LAYOUTS: Readonly<Record<ProjectShaderName, ShaderParamLayout>> = {",
  );
  for (const shader of shaders) {
    lines.push(`  ${JSON.stringify(shader.name)}: ${JSON.stringify(shader.uParams)},`);
  }
  lines.push("};", "");

  lines.push(
    "/** Standalone GLSL ES 3.00 std140 struct layouts (for custom UBOs; not `@takten/render` packed `uParams`). */",
    "export const SHADER_STD140_LAYOUTS: Readonly<Record<ProjectShaderName, ShaderStd140Layout>> = {",
  );
  for (const shader of shaders) {
    lines.push(`  ${JSON.stringify(shader.name)}: ${JSON.stringify(shader.std140)},`);
  }
  lines.push("};", "");

  lines.push(
    "export const SHADER_BUILTINS: Readonly<Record<ProjectShaderName, ShaderBuiltinFlags>> = {",
  );
  for (const shader of shaders) {
    lines.push(`  ${JSON.stringify(shader.name)}: ${JSON.stringify(shader.builtins)},`);
  }
  lines.push("};", "");

  lines.push(
    "export const SHADER_LINE_MAPS: Readonly<Record<ProjectShaderName, { readonly fragment: readonly ShaderLineChunk[]; readonly wgsl: readonly ShaderLineChunk[] }>> = {",
  );
  for (const shader of shaders) {
    lines.push(
      `  ${JSON.stringify(shader.name)}: ${JSON.stringify({
        fragment: shader.fragmentChunks,
        wgsl: shader.wgslChunks,
      })},`,
    );
  }
  lines.push("};", "");

  lines.push(
    `export const SHADER_GENERATED_CHUNKS: readonly ShaderLineChunk[] = ${JSON.stringify(chunks)};`,
    "",
    "export function mapGeneratedShaderLine(line: number): { readonly file: string; readonly line: number } | undefined {",
    "  if (!Number.isInteger(line) || line < 1) return undefined;",
    "  let lo = 0;",
    "  let hi = SHADER_GENERATED_CHUNKS.length - 1;",
    "  while (lo <= hi) {",
    "    const mid = (lo + hi) >> 1;",
    "    const chunk = SHADER_GENERATED_CHUNKS[mid]!;",
    "    if (line < chunk.generatedStartLine) {",
    "      hi = mid - 1;",
    "    } else if (line > chunk.generatedEndLine) {",
    "      lo = mid + 1;",
    "    } else {",
    "      return { file: chunk.sourceFile, line: chunk.sourceStartLine + (line - chunk.generatedStartLine) };",
    "    }",
    "  }",
    "  return undefined;",
    "}",
    "",
  );

  return { code: lines.join("\n"), chunks };
}
