import {
  MAX_SHADER_UNIFORM_VECTORS,
  shaderParamSize,
  shaderUniformVectors,
  uniformSlots,
  type ArrayUniformKind,
  type ScalarUniformType,
  type SurfaceProgram,
  type UniformSlot,
  type UniformType,
  type Uniforms,
} from "@takten/render";
import { ProblemError } from "@takten/tools-host/problemError";

/** Portable WebGL2 minimum `GL_MAX_UNIFORM_BLOCK_SIZE` in bytes (1024 `vec4` slots). */
export const MAX_UNIFORM_BLOCK_SIZE = 16_384;

export { MAX_SHADER_UNIFORM_VECTORS };

export const SHADER_EXTENSION = ".shader.wgsl";
export const SHADER_CACHE_VERSION = "v21";

export const SCALAR_BYTES: Readonly<Record<ScalarUniformType, number>> = {
  float: 4,
  vec2: 8,
  vec3: 12,
  vec4: 16,
};

const SCALAR_STD140_ALIGN: Readonly<Record<ScalarUniformType, number>> = {
  float: 4,
  vec2: 8,
  vec3: 16,
  vec4: 16,
};

export const ARRAY_ELEMENT: Readonly<Record<ArrayUniformKind, ScalarUniformType>> = {
  "float[]": "float",
  "vec2[]": "vec2",
  "vec3[]": "vec3",
  "vec4[]": "vec4",
};

const RESERVED_UNIFORM_NAMES = new Set([
  "uSize",
  "uTime",
  "uParams",
  "uScalarParams",
  "source",
  "map",
  "screenUv",
  "custom",
  "effect",
  "main",
  "uv",
]);

const RESERVED_KEYWORDS = new Set([
  "fn",
  "let",
  "var",
  "const",
  "return",
  "if",
  "else",
  "for",
  "while",
  "break",
  "continue",
  "discard",
  "struct",
  "uniform",
  "precision",
  "highp",
  "mediump",
  "lowp",
  "in",
  "out",
  "inout",
  "void",
  "true",
  "false",
  "enable",
]);

export interface Std140FieldLayout {
  readonly name: string;
  readonly type: ScalarUniformType;
  readonly length: number;
  readonly isArray: boolean;
  readonly byteOffset: number;
  readonly byteSize: number;
  readonly elementStride: number;
}

/** Standalone OpenGL ES 3.00 `std140` uniform block layout (differs from `@takten/render`'s packed `uParams`). */
export interface Std140Layout {
  readonly byteSize: number;
  readonly vec4Count: number;
  readonly fields: readonly Std140FieldLayout[];
}

/** `@takten/render` / `@takten/render-pixi` packed `uParams_N` uniform layout computed via `uniformSlots()`. */
export interface PackedParamLayout {
  readonly floatCount: number;
  readonly byteSize: number;
  readonly vec4Count: number;
  readonly uniformVectors: number;
  readonly slots: readonly UniformSlot[];
}

export interface ShaderBuiltinUsage {
  readonly uTime: boolean;
  readonly uSize: boolean;
  readonly screenUv: boolean;
  readonly map: boolean;
  readonly source: boolean;
  readonly custom: boolean;
}

export interface GeneratedChunk {
  readonly generatedStartLine: number;
  readonly generatedEndLine: number;
  readonly sourceFile: string;
  readonly sourceStartLine: number;
}

export interface MappedShaderLocation {
  readonly file: string;
  readonly line: number;
}

export interface CompiledShader {
  readonly post?: import("@takten/render").PostSource;
  readonly bindings?: import("@takten/animation/vfx").VfxShader["bindings"];
  readonly surface?: CompiledShader;
  readonly lighting?: SurfaceProgram["lighting"];
  readonly reads?: SurfaceProgram["reads"];
  readonly channels?: SurfaceProgram["channels"];
  readonly spatial?: SurfaceProgram["spatial"];
  readonly name: string;
  readonly exportName: string;
  readonly sourceFile: string;
  readonly sourceHash: string;
  readonly uniforms: Uniforms;
  readonly uniformLines: Readonly<Record<string, number>>;
  readonly std140: Std140Layout;
  readonly uParams: PackedParamLayout;
  readonly builtins: ShaderBuiltinUsage;
  readonly fragment: string;
  readonly wgsl: string;
  readonly fragmentChunks: readonly GeneratedChunk[];
  readonly wgslChunks: readonly GeneratedChunk[];
}

export interface CompiledProjectShaders {
  readonly shaders: readonly CompiledShader[];
  readonly code: string;
  readonly chunks: readonly GeneratedChunk[];
  readonly cacheHits: number;
  readonly compiledCount: number;
}

export interface CompileProjectShadersOptions {
  readonly cache?: boolean;
}

export class ShaderDiscoveryError extends ProblemError {
  constructor(
    readonly file: string,
    readonly reason: string,
  ) {
    super(`[shaders] ${file}: ${reason}`, [
      {
        severity: "error",
        code: "shaders",
        file,
        message: reason,
      },
    ]);
    this.name = "ShaderDiscoveryError";
  }
}

export class ShaderCompileError extends ProblemError {
  constructor(
    readonly file: string,
    readonly line: number,
    readonly reason: string,
    readonly column?: number,
  ) {
    const loc = column !== undefined ? `${file}:${line}:${column}` : `${file}:${line}`;
    super(`[shaders] ${loc}: ${reason}`, [
      {
        severity: "error",
        code: "shaders",
        file,
        line,
        ...(column !== undefined ? { column } : {}),
        message: reason,
      },
    ]);
    this.name = "ShaderCompileError";
  }
}

export const compareKeys = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const alignUp = (value: number, align: number): number => Math.ceil(value / align) * align;

/** Maps a 1-based generated line back to its original `.shader.wgsl` source file and line. */
export function mapGeneratedShaderLine(
  chunks: readonly GeneratedChunk[],
  line: number,
): MappedShaderLocation | undefined {
  if (!Number.isInteger(line) || line < 1) return undefined;
  let lo = 0;
  let hi = chunks.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const chunk = chunks[mid]!;
    if (line < chunk.generatedStartLine) {
      hi = mid - 1;
    } else if (line > chunk.generatedEndLine) {
      lo = mid + 1;
    } else {
      return {
        file: chunk.sourceFile,
        line: chunk.sourceStartLine + (line - chunk.generatedStartLine),
      };
    }
  }
  return undefined;
}

export function isReservedUniformIdent(name: string): boolean {
  return (
    RESERVED_UNIFORM_NAMES.has(name) ||
    RESERVED_KEYWORDS.has(name) ||
    name.startsWith("gl_") ||
    name.startsWith("uParams_") ||
    name.startsWith("uScalarParams_")
  );
}

/** Computes standalone `std140` byte offsets and verifies the 16384-byte `MAX_UNIFORM_BLOCK_SIZE` cap. */
export function computeStd140Layout(
  uniforms: Uniforms,
  file = "<shader>",
  uniformLines: Readonly<Record<string, number>> = {},
): Std140Layout {
  const fields: Std140FieldLayout[] = [];
  let offset = 0;

  for (const [name, spec] of Object.entries(uniforms)) {
    const line = uniformLines[name] ?? 1;
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name) || isReservedUniformIdent(name)) {
      throw new ShaderCompileError(
        file,
        line,
        `uniform "${name}" uses an invalid or reserved name`,
      );
    }

    const isArray = typeof spec === "object" && spec !== null;
    if (isArray) {
      const elementType = ARRAY_ELEMENT[spec.type];
      if (!elementType) {
        throw new ShaderCompileError(
          file,
          line,
          `uniform "${name}" has unknown array type "${String(spec.type)}"`,
        );
      }
      if (!Number.isInteger(spec.length) || spec.length < 1) {
        throw new ShaderCompileError(
          file,
          line,
          `uniform "${name}" array length must be a positive integer (got ${String(spec.length)})`,
        );
      }
      const byteOffset = alignUp(offset, 16);
      const elementStride = 16;
      const byteSize = spec.length * elementStride;
      offset = byteOffset + byteSize;
      fields.push({
        name,
        type: elementType,
        length: spec.length,
        isArray: true,
        byteOffset,
        byteSize,
        elementStride,
      });
    } else {
      const scalarType = spec as ScalarUniformType;
      const byteSize = SCALAR_BYTES[scalarType];
      const align = SCALAR_STD140_ALIGN[scalarType];
      if (byteSize === undefined || align === undefined) {
        throw new ShaderCompileError(
          file,
          line,
          `uniform "${name}" has unknown type "${String(spec)}"`,
        );
      }
      const byteOffset = alignUp(offset, align);
      offset = byteOffset + byteSize;
      fields.push({
        name,
        type: scalarType,
        length: 1,
        isArray: false,
        byteOffset,
        byteSize,
        elementStride: align,
      });
    }

    const blockBytes = alignUp(offset, 16);
    if (blockBytes > MAX_UNIFORM_BLOCK_SIZE) {
      throw new ShaderCompileError(
        file,
        line,
        `uniform "${name}" pushes std140 block to ${blockBytes} bytes, exceeding MAX_UNIFORM_BLOCK_SIZE (${MAX_UNIFORM_BLOCK_SIZE} bytes)`,
      );
    }
  }

  const byteSize = offset === 0 ? 0 : alignUp(offset, 16);
  return {
    byteSize,
    vec4Count: byteSize / 16,
    fields,
  };
}

/**
 * Computes `@takten/render`'s packed `uParams_N` slot layout via `uniformSlots()`
 * and enforces the portable `MAX_SHADER_UNIFORM_VECTORS` (192) budget at compile time.
 */
export function computePackedParamLayout(
  uniforms: Uniforms,
  file = "<shader>",
  uniformLines: Readonly<Record<string, number>> = {},
  shaderName = "<shader>",
): PackedParamLayout {
  let scalarFloats = 0;
  let arrayVectors = 0;
  for (const [name, spec] of Object.entries(uniforms)) {
    const line = uniformLines[name] ?? 1;
    if (typeof spec === "object" && spec !== null) {
      arrayVectors += spec.length;
    } else {
      scalarFloats += SCALAR_BYTES[spec] / 4;
    }
    const vectors = Math.ceil(scalarFloats / 4) + arrayVectors;
    if (vectors > MAX_SHADER_UNIFORM_VECTORS) {
      throw new ShaderCompileError(
        file,
        line,
        `uniform "${name}" exceeds MAX_SHADER_UNIFORM_VECTORS (${MAX_SHADER_UNIFORM_VECTORS} vec4 slots, needs ${vectors})`,
      );
    }
  }

  const slots = uniformSlots(uniforms, shaderName);
  const floatCount = shaderParamSize({ uniforms });
  const uniformVectors = shaderUniformVectors({ uniforms });
  return {
    floatCount,
    byteSize: floatCount * 4,
    vec4Count: Math.ceil(floatCount / 4),
    uniformVectors,
    slots,
  };
}

export function deriveShaderNameFromFile(file: string): string {
  const base = file.slice(file.lastIndexOf("/") + 1);
  const stem = base.endsWith(SHADER_EXTENSION) ? base.slice(0, -SHADER_EXTENSION.length) : base;
  return stem.replace(/[^A-Za-z0-9_-]+/g, "_");
}

export function validateShaderName(name: string, file: string, line: number): string {
  if (!/^[A-Za-z][A-Za-z0-9_-]*(?:\/[A-Za-z0-9_-]+)*$/.test(name)) {
    throw new ShaderCompileError(
      file,
      line,
      `invalid @name "${name}"; use letters, digits, _, - (and optional / segments)`,
    );
  }
  return name;
}

export function toShaderExportName(name: string): string {
  const upper = name
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
  const base = /^[A-Z]/.test(upper) ? upper : `SHADER_${upper}`;
  return base.endsWith("_SHADER") ? base : `${base}_SHADER`;
}

// ============================================================================
// Internal AST & Shader Type System
// ============================================================================

export type TokenKind = "ident" | "number" | "punct" | "string" | "eof";

export interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  readonly line: number;
  readonly column: number;
  readonly numKind?: "float" | "int" | "uint";
}

export interface UniformDecl {
  readonly name: string;
  readonly type: UniformType;
  readonly line: number;
  readonly column: number;
}

export type Precision = "highp" | "mediump";

export type ScalarKind = "f32" | "f16" | "i32" | "u32" | "bool" | "abstract-int" | "abstract-float";

export type ShaderType =
  | { readonly kind: "depthInput" }
  | { readonly kind: "void" }
  | { readonly kind: "scalar"; readonly scalar: ScalarKind }
  | {
      readonly kind: "vec";
      readonly size: 2 | 3 | 4;
      readonly scalar: "f32" | "f16" | "i32" | "u32" | "bool";
    }
  | { readonly kind: "mat"; readonly size: 2 | 3 }
  | { readonly kind: "array"; readonly element: ShaderType; readonly length: number };

export type EmitNumberContext = "none" | "float" | "uint";

export const TYPE_VOID: ShaderType = { kind: "void" };
export const TYPE_F32: ShaderType = { kind: "scalar", scalar: "f32" };
export const TYPE_F16: ShaderType = { kind: "scalar", scalar: "f16" };
export const TYPE_I32: ShaderType = { kind: "scalar", scalar: "i32" };
export const TYPE_U32: ShaderType = { kind: "scalar", scalar: "u32" };
export const TYPE_BOOL: ShaderType = { kind: "scalar", scalar: "bool" };
export const TYPE_ABS_INT: ShaderType = { kind: "scalar", scalar: "abstract-int" };
export const TYPE_ABS_FLOAT: ShaderType = { kind: "scalar", scalar: "abstract-float" };
export const TYPE_VEC2_F32: ShaderType = { kind: "vec", size: 2, scalar: "f32" };
export const TYPE_VEC3_F32: ShaderType = { kind: "vec", size: 3, scalar: "f32" };
export const TYPE_VEC4_F32: ShaderType = { kind: "vec", size: 4, scalar: "f32" };
export const TYPE_MAT2: ShaderType = { kind: "mat", size: 2 };
export const TYPE_MAT3: ShaderType = { kind: "mat", size: 3 };

export function isFloatLikeScalar(s: ScalarKind): boolean {
  return s === "f32" || s === "f16" || s === "abstract-float";
}

/** Materialize inferred literals without changing an explicitly chosen precision. */
export function materializeType(type: ShaderType): ShaderType {
  if (type.kind === "scalar" && type.scalar === "abstract-int") return TYPE_I32;
  if (type.kind === "scalar" && type.scalar === "abstract-float") return TYPE_F32;
  return type;
}

export function isHalfType(t: ShaderType): boolean {
  if (t.kind === "scalar") return t.scalar === "f16";
  if (t.kind === "vec") return t.scalar === "f16";
  if (t.kind === "array") return isHalfType(t.element);
  return false;
}

export function toHighpType(t: ShaderType): ShaderType {
  if (t.kind === "scalar") {
    if (t.scalar === "f16" || t.scalar === "abstract-float" || t.scalar === "abstract-int") {
      return TYPE_F32;
    }
    return t;
  }
  if (t.kind === "vec" && t.scalar === "f16") {
    return { kind: "vec", size: t.size, scalar: "f32" };
  }
  if (t.kind === "array") {
    return { kind: "array", element: toHighpType(t.element), length: t.length };
  }
  return t;
}

export function emitContextOfType(t: ShaderType | undefined): EmitNumberContext {
  if (!t) return "none";
  switch (t.kind) {
    case "depthInput":
    case "void":
      return "none";
    case "scalar":
      if (isFloatLikeScalar(t.scalar)) return "float";
      if (t.scalar === "u32") return "uint";
      return "none";
    case "vec":
      if (t.scalar === "f32" || t.scalar === "f16") return "float";
      if (t.scalar === "u32") return "uint";
      return "none";
    case "mat":
      return "float";
    case "array":
      return emitContextOfType(t.element);
  }
}

export function typeLabel(t: ShaderType): string {
  switch (t.kind) {
    case "depthInput":
      return "DepthInput";
    case "void":
      return "void";
    case "scalar":
      return t.scalar;
    case "vec":
      return `vec${t.size}<${t.scalar}>`;
    case "mat":
      return `mat${t.size}x${t.size}<f32>`;
    case "array":
      return `array<${typeLabel(t.element)}, ${t.length}>`;
  }
}

/** Precision-free GLSL ES 3.00 constructor name (never emits `mediump`, includes `[N]` for arrays). */
export function glslTypeConstructor(t: ShaderType): string {
  switch (t.kind) {
    case "depthInput":
      return "DepthInput";
    case "void":
      return "void";
    case "scalar":
      switch (t.scalar) {
        case "f32":
        case "f16":
        case "abstract-float":
          return "float";
        case "i32":
        case "abstract-int":
          return "int";
        case "u32":
          return "uint";
        case "bool":
          return "bool";
      }
    case "vec":
      switch (t.scalar) {
        case "f32":
        case "f16":
          return `vec${t.size}`;
        case "i32":
          return `ivec${t.size}`;
        case "u32":
          return `uvec${t.size}`;
        case "bool":
          return `bvec${t.size}`;
      }
    case "mat":
      return `mat${t.size}`;
    case "array":
      return `${glslTypeConstructor(t.element)}[${t.length}]`;
  }
}

export function glslTypeDecl(t: ShaderType, precision?: Precision): string {
  const prec = precision === "mediump" || isHalfType(t) ? "mediump " : "";
  if (t.kind === "array") return glslTypeDecl(t.element, precision);
  if (t.kind === "void" || t.kind === "mat" || t.kind === "depthInput")
    return glslTypeConstructor(t);
  if (t.kind === "scalar") {
    return isFloatLikeScalar(t.scalar) ? `${prec}float` : glslTypeConstructor(t);
  }
  return t.scalar === "f32" || t.scalar === "f16" ? `${prec}vec${t.size}` : glslTypeConstructor(t);
}

export function glslVarDecl(t: ShaderType, name: string): string {
  return t.kind === "array"
    ? `${glslTypeDecl(t)} ${name}[${t.length}]`
    : `${glslTypeDecl(t)} ${name}`;
}

export function wgslTypeDecl(t: ShaderType): string {
  switch (t.kind) {
    case "depthInput":
      return "DepthInput";
    case "void":
      return "void";
    case "scalar":
      switch (t.scalar) {
        case "f32":
        case "f16":
        case "abstract-float":
          return "f32";
        case "i32":
        case "abstract-int":
          return "i32";
        case "u32":
          return "u32";
        case "bool":
          return "bool";
      }
    case "vec":
      return `vec${t.size}<${t.scalar === "f16" ? "f32" : t.scalar}>`;
    case "mat":
      return `mat${t.size}x${t.size}<f32>`;
    case "array":
      return `array<${wgslTypeDecl(t.element)}, ${t.length}>`;
  }
}

export function uniformTypeToShaderType(u: UniformType): ShaderType {
  if (typeof u === "string") {
    switch (u) {
      case "float":
        return TYPE_F32;
      case "vec2":
        return TYPE_VEC2_F32;
      case "vec3":
        return TYPE_VEC3_F32;
      case "vec4":
        return TYPE_VEC4_F32;
    }
  }
  const elem = uniformTypeToShaderType(ARRAY_ELEMENT[u.type]);
  return { kind: "array", element: elem, length: u.length };
}

export type ExprNode =
  | {
      readonly kind: "number";
      readonly text: string;
      readonly numKind: "float" | "int" | "uint";
      readonly line: number;
      readonly column: number;
      inferredType?: ShaderType;
    }
  | {
      readonly kind: "bool";
      readonly value: boolean;
      readonly line: number;
      readonly column: number;
      inferredType?: ShaderType;
    }
  | {
      readonly kind: "ident";
      readonly name: string;
      readonly line: number;
      readonly column: number;
      inferredType?: ShaderType;
    }
  | {
      readonly kind: "unary";
      readonly op: string;
      readonly arg: ExprNode;
      readonly line: number;
      readonly column: number;
      inferredType?: ShaderType;
    }
  | {
      readonly kind: "binary";
      readonly op: string;
      readonly left: ExprNode;
      readonly right: ExprNode;
      readonly line: number;
      readonly column: number;
      inferredType?: ShaderType;
    }
  | {
      readonly kind: "member";
      readonly target: ExprNode;
      readonly prop: string;
      readonly line: number;
      readonly column: number;
      inferredType?: ShaderType;
    }
  | {
      readonly kind: "index";
      readonly target: ExprNode;
      readonly index: ExprNode;
      readonly line: number;
      readonly column: number;
      inferredType?: ShaderType;
    }
  | {
      readonly kind: "call";
      readonly callee: string;
      readonly typeArg?: ShaderType;
      readonly args: readonly ExprNode[];
      readonly line: number;
      readonly column: number;
      inferredType?: ShaderType;
    };

export type StmtNode =
  | { readonly kind: "block"; readonly stmts: readonly StmtNode[]; readonly line: number }
  | {
      readonly kind: "var";
      readonly mutable: boolean;
      readonly name: string;
      readonly declaredType?: ShaderType;
      readonly init?: ExprNode;
      readonly line: number;
      readonly column: number;
    }
  | {
      readonly kind: "assign";
      readonly target: ExprNode;
      readonly op: string;
      readonly value: ExprNode;
      readonly line: number;
    }
  | {
      readonly kind: "inc";
      readonly target: ExprNode;
      readonly op: "++" | "--";
      readonly line: number;
    }
  | {
      readonly kind: "if";
      readonly cond: ExprNode;
      readonly thenBlock: readonly StmtNode[];
      readonly elseBranch?: readonly StmtNode[] | StmtNode;
      readonly line: number;
    }
  | {
      readonly kind: "for";
      readonly init?: StmtNode;
      readonly cond?: ExprNode;
      readonly update?: StmtNode;
      readonly body: readonly StmtNode[];
      readonly line: number;
    }
  | {
      readonly kind: "while";
      readonly cond: ExprNode;
      readonly body: readonly StmtNode[];
      readonly line: number;
    }
  | { readonly kind: "return"; readonly value?: ExprNode; readonly line: number }
  | { readonly kind: "break"; readonly line: number }
  | { readonly kind: "continue"; readonly line: number }
  | { readonly kind: "discard"; readonly line: number }
  | { readonly kind: "expr"; readonly expr: ExprNode; readonly line: number };

export interface FnParam {
  readonly name: string;
  readonly type: ShaderType;
  readonly line: number;
  readonly column: number;
}

export interface FnDecl {
  readonly name: string;
  readonly params: readonly FnParam[];
  readonly returnType: ShaderType;
  readonly body: readonly StmtNode[];
  readonly line: number;
  readonly column: number;
}

export interface ConstDecl {
  readonly name: string;
  readonly declaredType?: ShaderType;
  readonly init: ExprNode;
  readonly line: number;
  readonly column: number;
}
