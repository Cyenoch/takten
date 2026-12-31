import {
  isFloatLikeScalar,
  isHalfType,
  materializeType,
  ShaderCompileError,
  toHighpType,
  TYPE_ABS_FLOAT,
  TYPE_ABS_INT,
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
  uniformTypeToShaderType,
  type ConstDecl,
  type ExprNode,
  type FnDecl,
  type ShaderBuiltinUsage,
  type ShaderType,
  type StmtNode,
} from "./types";
import type { UniformType } from "@takten/render";

const BUILTIN_VAR_TYPES: Readonly<Record<string, ShaderType>> = {
  uTime: TYPE_F32,
  uSize: TYPE_VEC2_F32,
  screenUv: TYPE_VEC2_F32,
  custom: TYPE_VEC4_F32,
};

export const SURFACE_INPUTS: Readonly<Record<string, ShaderType>> = {
  localPosition: TYPE_VEC3_F32,
  normalMatrix: TYPE_MAT3,
  viewNormal: TYPE_VEC3_F32,
  viewDirection: TYPE_VEC3_F32,
  horizonVisibility: TYPE_F32,
  depthGap: TYPE_F32,
  surfaceTint: TYPE_VEC3_F32,
};

const BUILTIN_TEXTURE_SAMPLERS = new Set(["uTexture", "uTextureSampler", "uMap", "uMapSampler"]);

export const SPATIAL_BUILTINS = new Set([
  "mapGrad",
  "detailGrad",
  "layerGrad",
  "mapSize",
  "uvFootprint",
  "sourceGap",
  "sceneColorLod",
  "textureSample",
  "textureSampleLevel",
  "textureSampleGrad",
]);

const DERIVATIVE_BUILTINS = new Set(["dpdx", "dpdy", "dFdx", "dFdy", "fwidth"]);

const SAME_TYPE_MATH_BUILTINS = new Set([
  "abs",
  "acos",
  "asin",
  "atan",
  "ceil",
  "cos",
  "exp",
  "exp2",
  "floor",
  "fract",
  "fwidth",
  "inversesqrt",
  "inverseSqrt",
  "log",
  "log2",
  "normalize",
  "radians",
  "degrees",
  "round",
  "sign",
  "sin",
  "sqrt",
  "tan",
  "trunc",
  "saturate",
  "dpdx",
  "dpdy",
  "dFdx",
  "dFdy",
]);

const HIGHP_DISTANCE_BUILTINS = new Set(["length", "distance", "dot"]);

interface BindingInfo {
  readonly surfaceUv?: boolean;
  readonly type: ShaderType;
  readonly mutable: boolean;
  readonly kind: "const" | "let" | "var" | "param";
}

export class ShaderChecker {
  private readonly scopes: Map<string, BindingInfo>[] = [];
  private readonly consts = new Map<string, ShaderType>();
  readonly fns = new Map<string, FnDecl>();
  private readonly reachableFns = new Set<string>();
  private readonly checkingFns = new Set<string>();
  private readonly checkedFns = new Map<string, { usesDerivative: boolean; discards: boolean }>();
  private readonly builtins: Record<keyof ShaderBuiltinUsage, boolean> = {
    uTime: false,
    uSize: false,
    screenUv: false,
    map: false,
    source: false,
    custom: false,
  };
  private usesDepth = false;
  private reconstruct = false;
  private readsTint = false;
  private samplesDepth = false;
  private samplesColorLod = false;
  private usesHorizon = false;
  private usesDetail = false;
  private usesLayers = false;
  private usesUv = false;
  private usesNormal = false;
  private usesView = false;
  private currentReturnType: ShaderType = TYPE_VOID;
  private loopDepth = 0;
  private nonUniformDepth = 0;
  private partialExit: "return" | "discard" | undefined;
  private currentFnUsesDerivative = false;

  constructor(
    private readonly file: string,
    private readonly uniforms: Readonly<Record<string, UniformType>>,
    consts: readonly ConstDecl[],
    functions: readonly FnDecl[],
    private readonly spatial = false,
    private readonly channels: readonly string[] = [],
    private readonly post?: "scene" | "display",
  ) {
    this.pushScope();
    for (const c of consts) {
      this.checkSpatialName(c.name, c.line, c.column);
      if (this.consts.has(c.name) || Object.hasOwn(this.uniforms, c.name)) {
        throw new ShaderCompileError(
          this.file,
          c.line,
          `duplicate declaration "${c.name}"`,
          c.column,
        );
      }
      const initType = this.checkExpr(c.init);
      const finalType = c.declaredType ?? materializeType(initType);
      this.assertAssignable(finalType, initType, c.line, c.column, c.name);
      this.consts.set(c.name, finalType);
      this.scopes[0]!.set(c.name, { type: finalType, mutable: false, kind: "const" });
    }

    for (const fn of functions) {
      this.checkSpatialName(fn.name, fn.line, fn.column);
      if (
        fn.name === "main" ||
        fn.name === "source" ||
        fn.name === "map" ||
        (this.spatial && fn.name === "detail")
      ) {
        throw new ShaderCompileError(
          this.file,
          fn.line,
          `function "${fn.name}" collides with Takten built-in`,
          fn.column,
        );
      }
      if (this.fns.has(fn.name)) {
        throw new ShaderCompileError(
          this.file,
          fn.line,
          `duplicate function "${fn.name}"`,
          fn.column,
        );
      }
      this.fns.set(fn.name, fn);
    }

    const effectFn = this.fns.get("effect");
    if (!effectFn) {
      throw new ShaderCompileError(
        this.file,
        1,
        'missing required entry function "fn effect(uv: vec2<f32>) -> vec4<f32>"',
      );
    }
    if (effectFn.params.length !== 1) {
      throw new ShaderCompileError(
        this.file,
        effectFn.line,
        `effect() must take exactly 1 vec2<f32> parameter (got ${effectFn.params.length})`,
        effectFn.column,
      );
    }
    const param = effectFn.params[0]!;
    if (param.type.kind !== "vec" || param.type.size !== 2 || param.type.scalar !== "f32") {
      throw new ShaderCompileError(
        this.file,
        param.line,
        `effect() parameter "${param.name}" must be highp vec2<f32> (got ${typeLabel(param.type)})`,
        param.column,
      );
    }
    if (
      effectFn.returnType.kind !== "vec" ||
      effectFn.returnType.size !== 4 ||
      effectFn.returnType.scalar !== "f32"
    ) {
      throw new ShaderCompileError(
        this.file,
        effectFn.line,
        `effect() must return vec4<f32> (got ${typeLabel(effectFn.returnType)})`,
        effectFn.column,
      );
    }

    this.checkFunction(effectFn, true);
    for (const name of channels) {
      const fn = this.fns.get(name)!;
      const uv = fn.params[0]?.type;
      const result = fn.returnType;
      const size = name === "materialFactors" ? 2 : 3;
      if (
        fn.params.length !== 1 ||
        uv?.kind !== "vec" ||
        uv.size !== 2 ||
        uv.scalar !== "f32" ||
        result.kind !== "vec" ||
        result.size !== size ||
        result.scalar !== "f32"
      )
        throw new ShaderCompileError(
          file,
          fn.line,
          name + " requires vec2<f32> UV and vec" + size + "<f32> result",
        );
      if (!this.checkedFns.has(name)) this.checkFunction(fn, true);
    }
    for (const fn of functions) {
      if (fn.name !== "effect" && !this.checkedFns.has(fn.name)) {
        this.checkFunction(fn, false);
      }
    }
  }

  get postInputs() {
    if (!this.post) return;
    const reads: ("color" | "depth" | "inverseViewProjection")[] = [];
    if (this.builtins.source) reads.push("color");
    if (this.samplesDepth) reads.push("depth");
    if (this.reconstruct) reads.push("inverseViewProjection");
    return { stage: this.post, reads };
  }

  get spatialInputs() {
    if (!this.spatial) return undefined;
    return {
      stage: "opaque" as const,
      discards:
        this.checkedFns.get("effect")!.discards ||
        this.channels.some((name) => this.checkedFns.get(name)!.discards),
      viewDependent:
        this.usesView || this.builtins.screenUv || this.builtins.uSize || this.builtins.source,
      color: this.builtins.source,
      ...(this.samplesColorLod && { colorLod: true }),
      depth: this.usesDepth || this.samplesDepth,
      ...(this.readsTint && { tint: true }),
      ...(this.samplesDepth && { depthSamples: true }),
      ...(this.usesHorizon && { horizon: true }),
      map: this.builtins.map,
      ...(this.usesDetail && { detail: true }),
      ...(this.usesLayers && { layers: true }),
      uv: this.usesUv,
      normal: this.usesNormal,
    };
  }

  get usedBuiltins(): ShaderBuiltinUsage {
    return { ...this.builtins };
  }

  get reachableFunctions(): ReadonlySet<string> {
    return this.reachableFns;
  }

  private checkSpatialName(name: string, line: number, column: number) {
    if (
      (this.spatial || this.post === "scene") &&
      (name.startsWith("tk") ||
        name === "sceneDepth" ||
        name === "worldPosition" ||
        name === "DepthInput" ||
        name === "taktenSurface" ||
        SPATIAL_BUILTINS.has(name) ||
        Object.hasOwn(SURFACE_INPUTS, name) ||
        Object.hasOwn(BUILTIN_VAR_TYPES, name) ||
        Object.hasOwn(this.uniforms, name))
    ) {
      throw new ShaderCompileError(
        this.file,
        line,
        `"${name}" conflicts with a spatial material input`,
        column,
      );
    }
  }

  private pushScope(): void {
    this.scopes.push(new Map());
  }

  private popScope(): void {
    this.scopes.pop();
  }

  private lookupLocalBinding(name: string): BindingInfo | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i -= 1) {
      const found = this.scopes[i]!.get(name);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  private assertMutableTarget(target: ExprNode, line: number): void {
    let root: ExprNode = target;
    while (root.kind === "member" || root.kind === "index") {
      root = root.target;
    }
    if (root.kind !== "ident") {
      throw new ShaderCompileError(
        this.file,
        line,
        "cannot mutate non-variable expression",
        root.column,
      );
    }
    const local = this.lookupLocalBinding(root.name);
    if (local !== undefined) {
      if (!local.mutable) {
        throw new ShaderCompileError(
          this.file,
          line,
          `cannot mutate immutable ${local.kind} "${root.name}"`,
          root.column,
        );
      }
      return;
    }
    if (Object.hasOwn(this.uniforms, root.name)) {
      throw new ShaderCompileError(
        this.file,
        line,
        `cannot mutate immutable uniform "${root.name}"`,
        root.column,
      );
    }
    if (
      (this.spatial && Object.hasOwn(SURFACE_INPUTS, root.name)) ||
      Object.hasOwn(BUILTIN_VAR_TYPES, root.name) ||
      BUILTIN_TEXTURE_SAMPLERS.has(root.name)
    ) {
      throw new ShaderCompileError(
        this.file,
        line,
        `cannot mutate immutable builtin "${root.name}"`,
        root.column,
      );
    }
  }

  private checkFunction(fn: FnDecl, trackBuiltins: boolean): void {
    if (trackBuiltins) this.reachableFns.add(fn.name);
    if (this.checkingFns.has(fn.name)) {
      throw new ShaderCompileError(
        this.file,
        fn.line,
        `recursive shader dependency: ${[...this.checkingFns, fn.name].join(" -> ")}`,
        fn.column,
      );
    }
    this.checkingFns.add(fn.name);
    this.pushScope();
    const prevReturn = this.currentReturnType;
    const prevLoopDepth = this.loopDepth;
    const prevNonUniformDepth = this.nonUniformDepth;
    const prevExit = this.partialExit;
    const prevFnDerivative = this.currentFnUsesDerivative;

    this.currentReturnType = fn.returnType;
    this.loopDepth = 0;
    this.nonUniformDepth = 0;
    this.partialExit = undefined;
    this.currentFnUsesDerivative = false;

    for (const p of fn.params) {
      this.checkSpatialName(p.name, p.line, p.column);
      this.scopes[this.scopes.length - 1]!.set(p.name, {
        type: p.type,
        mutable: false,
        kind: "param",
        surfaceUv: fn.name === "effect" || this.channels.includes(fn.name),
      });
    }
    this.checkStmts(fn.body, trackBuiltins);

    this.checkedFns.set(fn.name, {
      usesDerivative: this.currentFnUsesDerivative,
      discards: this.partialExit === "discard",
    });

    this.currentReturnType = prevReturn;
    this.loopDepth = prevLoopDepth;
    this.nonUniformDepth = prevNonUniformDepth;
    this.partialExit = prevExit;
    this.currentFnUsesDerivative = prevFnDerivative;
    this.popScope();
    this.checkingFns.delete(fn.name);
  }

  private checkStmts(stmts: readonly StmtNode[], trackBuiltins: boolean): void {
    for (const stmt of stmts) {
      this.checkStmt(stmt, trackBuiltins);
    }
  }

  private checkStmt(stmt: StmtNode, trackBuiltins: boolean): void {
    switch (stmt.kind) {
      case "block":
        this.pushScope();
        this.checkStmts(stmt.stmts, trackBuiltins);
        this.popScope();
        break;
      case "var": {
        this.checkSpatialName(stmt.name, stmt.line, stmt.column);
        const scope = this.scopes[this.scopes.length - 1]!;
        if (scope.has(stmt.name)) {
          throw new ShaderCompileError(
            this.file,
            stmt.line,
            `variable "${stmt.name}" is already declared in this scope`,
            stmt.column,
          );
        }
        const initType = stmt.init ? this.checkExpr(stmt.init, trackBuiltins) : undefined;
        let finalType: ShaderType;
        if (stmt.declaredType !== undefined) {
          finalType = stmt.declaredType;
          if (initType !== undefined) {
            this.assertAssignable(finalType, initType, stmt.line, stmt.column, stmt.name);
          }
        } else {
          finalType = materializeType(initType!);
        }
        scope.set(stmt.name, {
          type: finalType,
          mutable: stmt.mutable,
          kind: stmt.mutable ? "var" : "let",
        });
        break;
      }
      case "assign": {
        const targetType = this.checkExpr(stmt.target, trackBuiltins);
        this.assertMutableTarget(stmt.target, stmt.line);
        const valType = this.checkExpr(stmt.value, trackBuiltins);
        const assignedType =
          stmt.op === "="
            ? valType
            : this.resolveArithmeticType(stmt.op.slice(0, 1), targetType, valType, stmt.line, 1);
        this.assertAssignable(targetType, assignedType, stmt.line, 1, "assignment");
        break;
      }
      case "inc": {
        const targetType = this.checkExpr(stmt.target, trackBuiltins);
        this.assertMutableTarget(stmt.target, stmt.line);
        if (
          targetType.kind !== "scalar" ||
          (targetType.scalar !== "i32" && targetType.scalar !== "u32")
        ) {
          throw new ShaderCompileError(
            this.file,
            stmt.line,
            `increment/decrement requires integer variable (got ${typeLabel(targetType)})`,
          );
        }
        break;
      }
      case "if": {
        const condType = this.checkExpr(stmt.cond, trackBuiltins);
        if (condType.kind !== "scalar" || condType.scalar !== "bool") {
          throw new ShaderCompileError(
            this.file,
            stmt.cond.line,
            `if condition must be bool (got ${typeLabel(condType)})`,
            stmt.cond.column,
          );
        }
        this.nonUniformDepth += 1;
        this.pushScope();
        this.checkStmts(stmt.thenBlock, trackBuiltins);
        this.popScope();
        if (stmt.elseBranch !== undefined) {
          if (Array.isArray(stmt.elseBranch)) {
            this.pushScope();
            this.checkStmts(stmt.elseBranch, trackBuiltins);
            this.popScope();
          } else {
            this.checkStmt(stmt.elseBranch as StmtNode, trackBuiltins);
          }
        }
        this.nonUniformDepth -= 1;
        break;
      }
      case "for": {
        this.pushScope();
        if (stmt.init) this.checkStmt(stmt.init, trackBuiltins);
        this.nonUniformDepth += 1;
        if (stmt.cond) {
          const condType = this.checkExpr(stmt.cond, trackBuiltins);
          if (condType.kind !== "scalar" || condType.scalar !== "bool") {
            throw new ShaderCompileError(
              this.file,
              stmt.cond.line,
              `for condition must be bool (got ${typeLabel(condType)})`,
              stmt.cond.column,
            );
          }
        }
        if (stmt.update) this.checkStmt(stmt.update, trackBuiltins);
        this.loopDepth += 1;
        this.checkStmts(stmt.body, trackBuiltins);
        this.loopDepth -= 1;
        this.nonUniformDepth -= 1;
        this.popScope();
        break;
      }
      case "while": {
        this.nonUniformDepth += 1;
        const condType = this.checkExpr(stmt.cond, trackBuiltins);
        if (condType.kind !== "scalar" || condType.scalar !== "bool") {
          throw new ShaderCompileError(
            this.file,
            stmt.cond.line,
            `while condition must be bool (got ${typeLabel(condType)})`,
            stmt.cond.column,
          );
        }
        this.loopDepth += 1;
        this.pushScope();
        this.checkStmts(stmt.body, trackBuiltins);
        this.popScope();
        this.loopDepth -= 1;
        this.nonUniformDepth -= 1;
        break;
      }
      case "break":
      case "continue":
        if (this.loopDepth === 0) {
          throw new ShaderCompileError(
            this.file,
            stmt.line,
            `"${stmt.kind}" is only valid inside a loop`,
          );
        }
        break;
      case "discard":
        this.partialExit = "discard";
        break;
      case "return":
        if (this.currentReturnType.kind === "void") {
          if (stmt.value !== undefined) {
            throw new ShaderCompileError(
              this.file,
              stmt.line,
              "void function cannot return a value",
            );
          }
        } else {
          if (stmt.value === undefined) {
            throw new ShaderCompileError(
              this.file,
              stmt.line,
              `function must return ${typeLabel(this.currentReturnType)}`,
            );
          }
          const valType = this.checkExpr(stmt.value, trackBuiltins);
          this.assertAssignable(this.currentReturnType, valType, stmt.line, 1, "return");
        }
        // An early return leaves the rest of this function running on a subset of fragments.
        if (this.spatial && this.nonUniformDepth) this.partialExit ??= "return";
        break;
      case "expr":
        this.checkExpr(stmt.expr, trackBuiltins);
        break;
    }
  }

  private assertAssignable(
    target: ShaderType,
    value: ShaderType,
    line: number,
    column: number,
    context: string,
  ): void {
    if (this.typesCompatible(target, value)) return;
    throw new ShaderCompileError(
      this.file,
      line,
      `${context}: cannot assign ${typeLabel(value)} to ${typeLabel(target)}`,
      column,
    );
  }

  private typesCompatible(target: ShaderType, value: ShaderType): boolean {
    if (target.kind === "depthInput") return value.kind === "depthInput";
    if (target.kind === "scalar" && value.kind === "scalar") {
      if (target.scalar === value.scalar) return true;
      if (value.scalar === "abstract-int") {
        return (
          target.scalar === "i32" ||
          target.scalar === "u32" ||
          target.scalar === "f32" ||
          target.scalar === "f16"
        );
      }
      if (value.scalar === "abstract-float") {
        return target.scalar === "f32" || target.scalar === "f16";
      }
      if (target.scalar === "f16" && value.scalar === "f32") return true;
      return false;
    }
    if (target.kind === "vec" && value.kind === "vec" && target.size === value.size) {
      if (target.scalar === value.scalar) return true;
      if (target.scalar === "f16" && value.scalar === "f32") return true;
      return false;
    }
    if (target.kind === "mat" && value.kind === "mat" && target.size === value.size) {
      return true;
    }
    if (
      target.kind === "array" &&
      value.kind === "array" &&
      target.length === value.length &&
      this.typesCompatible(target.element, value.element)
    ) {
      return true;
    }
    return false;
  }

  private checkExpr(expr: ExprNode, trackBuiltins = false): ShaderType {
    const type = this.inferExpr(expr, trackBuiltins);
    expr.inferredType = type;
    return type;
  }

  private inferExpr(expr: ExprNode, trackBuiltins: boolean): ShaderType {
    switch (expr.kind) {
      case "number":
        return expr.numKind === "float"
          ? TYPE_ABS_FLOAT
          : expr.numKind === "uint"
            ? TYPE_U32
            : expr.text.endsWith("i")
              ? TYPE_I32
              : TYPE_ABS_INT;
      case "bool":
        return TYPE_BOOL;
      case "ident": {
        const local = this.lookupLocalBinding(expr.name);
        if (trackBuiltins && local?.surfaceUv) this.usesUv = true;
        if (local !== undefined) return local.type;

        if (Object.hasOwn(this.uniforms, expr.name)) {
          return uniformTypeToShaderType(this.uniforms[expr.name]!);
        }

        if (this.spatial && Object.hasOwn(SURFACE_INPUTS, expr.name)) {
          if (trackBuiltins && expr.name === "surfaceTint") this.readsTint = true;
          if (trackBuiltins && expr.name !== "localPosition" && expr.name !== "surfaceTint")
            this.usesView = true;
          if (trackBuiltins && expr.name === "depthGap") this.usesDepth = true;
          if (trackBuiltins && expr.name === "horizonVisibility") this.usesHorizon = true;
          if (trackBuiltins && expr.name === "viewNormal") this.usesNormal = true;
          return SURFACE_INPUTS[expr.name]!;
        }
        if ((this.spatial || this.post) && expr.name === "custom") {
          throw new ShaderCompileError(
            this.file,
            expr.line,
            "custom is a planar input, declare a spatial uniform",
            expr.column,
          );
        }
        if (Object.hasOwn(BUILTIN_VAR_TYPES, expr.name)) {
          if (trackBuiltins) {
            if (expr.name === "uTime") this.builtins.uTime = true;
            else if (expr.name === "uSize") this.builtins.uSize = true;
            else if (expr.name === "screenUv") this.builtins.screenUv = true;
            else if (expr.name === "custom") this.builtins.custom = true;
          }
          return BUILTIN_VAR_TYPES[expr.name]!;
        }

        if (BUILTIN_TEXTURE_SAMPLERS.has(expr.name)) {
          return TYPE_VEC4_F32;
        }

        throw new ShaderCompileError(
          this.file,
          expr.line,
          `undeclared identifier "${expr.name}"`,
          expr.column,
        );
      }
      case "unary": {
        const t = this.checkExpr(expr.arg, trackBuiltins);
        if (expr.op === "!") {
          if (t.kind === "scalar" && t.scalar === "bool") return TYPE_BOOL;
          if (t.kind === "vec" && t.scalar === "bool") return t;
          throw new ShaderCompileError(
            this.file,
            expr.line,
            `"!" expects bool, got ${typeLabel(t)}`,
            expr.column,
          );
        }
        return t;
      }
      case "binary": {
        const lt = this.checkExpr(expr.left, trackBuiltins);
        const logical = expr.op === "&&" || expr.op === "||";
        if (logical && this.spatial) this.nonUniformDepth++;
        const rt = this.checkExpr(expr.right, trackBuiltins);
        if (logical && this.spatial) this.nonUniformDepth--;
        if (logical) return TYPE_BOOL;
        if (
          expr.op === "==" ||
          expr.op === "!=" ||
          expr.op === "<" ||
          expr.op === "<=" ||
          expr.op === ">" ||
          expr.op === ">="
        ) {
          if (lt.kind === "vec" && rt.kind === "vec") {
            return { kind: "vec", size: lt.size, scalar: "bool" };
          }
          return TYPE_BOOL;
        }
        return this.resolveArithmeticType(expr.op, lt, rt, expr.line, expr.column);
      }
      case "member": {
        const target = this.checkExpr(expr.target, trackBuiltins);
        if (target.kind === "depthInput") {
          if (expr.prop === "valid") return TYPE_BOOL;
          if (expr.prop === "depth") return TYPE_F32;
          if (expr.prop === "world") return TYPE_VEC3_F32;
          throw new ShaderCompileError(
            this.file,
            expr.line,
            "unknown DepthInput field " + expr.prop,
            expr.column,
          );
        }
        if (target.kind !== "vec") {
          throw new ShaderCompileError(
            this.file,
            expr.line,
            `swizzle ".${expr.prop}" requires a vector, got ${typeLabel(target)}`,
            expr.column,
          );
        }
        const swiz = expr.prop;
        if (swiz.length < 1 || swiz.length > 4) {
          throw new ShaderCompileError(
            this.file,
            expr.line,
            `invalid vector swizzle ".${swiz}"`,
            expr.column,
          );
        }
        const xyzw = "xyzw".slice(0, target.size);
        const rgba = "rgba".slice(0, target.size);
        const allXyzw = [...swiz].every((c) => xyzw.includes(c));
        const allRgba = [...swiz].every((c) => rgba.includes(c));
        if (!allXyzw && !allRgba) {
          throw new ShaderCompileError(
            this.file,
            expr.line,
            `invalid swizzle ".${swiz}" on ${typeLabel(target)}`,
            expr.column,
          );
        }
        return swiz.length === 1
          ? { kind: "scalar", scalar: target.scalar }
          : { kind: "vec", size: swiz.length as 2 | 3 | 4, scalar: target.scalar };
      }
      case "index": {
        const target = this.checkExpr(expr.target, trackBuiltins);
        const idx = this.checkExpr(expr.index, trackBuiltins);
        if (
          idx.kind !== "scalar" ||
          (idx.scalar !== "i32" && idx.scalar !== "u32" && idx.scalar !== "abstract-int")
        ) {
          throw new ShaderCompileError(
            this.file,
            expr.index.line,
            `index must be an integer, got ${typeLabel(idx)}`,
            expr.index.column,
          );
        }
        if (target.kind === "array") return target.element;
        if (target.kind === "vec") return { kind: "scalar", scalar: target.scalar };
        if (target.kind === "mat") return { kind: "vec", size: target.size, scalar: "f32" };
        throw new ShaderCompileError(
          this.file,
          expr.line,
          `cannot index value of type ${typeLabel(target)}`,
          expr.column,
        );
      }
      case "call":
        return this.inferCall(expr, trackBuiltins);
    }
  }

  private resolveArithmeticType(
    op: string,
    lt: ShaderType,
    rt: ShaderType,
    line: number,
    column: number,
  ): ShaderType {
    if (op === "*") {
      if (
        lt.kind === "mat" &&
        rt.kind === "vec" &&
        lt.size === rt.size &&
        (rt.scalar === "f32" || rt.scalar === "f16")
      ) {
        return rt;
      }
      if (
        lt.kind === "vec" &&
        rt.kind === "mat" &&
        lt.size === rt.size &&
        (lt.scalar === "f32" || lt.scalar === "f16")
      ) {
        return lt;
      }
      if (lt.kind === "mat" && rt.kind === "mat" && lt.size === rt.size) {
        return lt;
      }
      if (lt.kind === "mat" && rt.kind === "scalar" && this.typesCompatible(TYPE_F32, rt)) {
        return lt;
      }
      if (lt.kind === "scalar" && rt.kind === "mat" && this.typesCompatible(TYPE_F32, lt)) {
        return rt;
      }
    }
    if (
      op === "/" &&
      lt.kind === "mat" &&
      rt.kind === "scalar" &&
      this.typesCompatible(TYPE_F32, rt)
    ) {
      return lt;
    }
    if (
      (op === "+" || op === "-") &&
      lt.kind === "mat" &&
      rt.kind === "mat" &&
      lt.size === rt.size
    ) {
      return lt;
    }
    return this.combineArithmeticTypes(lt, rt, line, column);
  }

  private combineArithmeticTypes(
    lt: ShaderType,
    rt: ShaderType,
    line: number,
    column: number,
  ): ShaderType {
    if (
      (lt.kind === "vec" && rt.kind === "scalar") ||
      (lt.kind === "scalar" && rt.kind === "vec")
    ) {
      const vec = lt.kind === "vec" ? lt : (rt as Extract<ShaderType, { readonly kind: "vec" }>);
      const scalar =
        lt.kind === "scalar" ? lt : (rt as Extract<ShaderType, { readonly kind: "scalar" }>);
      if (vec.scalar === "f32" || vec.scalar === "f16") {
        if (isFloatLikeScalar(scalar.scalar) || scalar.scalar === "abstract-int") {
          return vec.scalar === "f16" && scalar.scalar === "f32"
            ? { kind: "vec", size: vec.size, scalar: "f32" }
            : vec;
        }
      } else if (
        (vec.scalar === "i32" || vec.scalar === "u32") &&
        (scalar.scalar === vec.scalar || scalar.scalar === "abstract-int")
      ) {
        return vec;
      }
      throw new ShaderCompileError(
        this.file,
        line,
        `incompatible operand types ${typeLabel(lt)} and ${typeLabel(rt)}`,
        column,
      );
    }
    if (lt.kind === "vec" && rt.kind === "vec") {
      if (lt.size !== rt.size) {
        throw new ShaderCompileError(
          this.file,
          line,
          `mismatched vector sizes ${typeLabel(lt)} and ${typeLabel(rt)}`,
          column,
        );
      }
      if (
        (lt.scalar === "f32" || lt.scalar === "f16") &&
        (rt.scalar === "f32" || rt.scalar === "f16")
      ) {
        return {
          kind: "vec",
          size: lt.size,
          scalar: lt.scalar === "f32" || rt.scalar === "f32" ? "f32" : "f16",
        };
      }
      if (lt.scalar !== "bool" && lt.scalar === rt.scalar) {
        return lt;
      }
      throw new ShaderCompileError(
        this.file,
        line,
        `incompatible operand types ${typeLabel(lt)} and ${typeLabel(rt)}`,
        column,
      );
    }
    if (lt.kind === "scalar" && rt.kind === "scalar") {
      if (lt.scalar !== "bool" && rt.scalar !== "bool") {
        if (
          (isFloatLikeScalar(lt.scalar) || lt.scalar === "abstract-int") &&
          (isFloatLikeScalar(rt.scalar) || rt.scalar === "abstract-int")
        ) {
          if (lt.scalar === "f32" || rt.scalar === "f32") return TYPE_F32;
          if (lt.scalar === "f16" || rt.scalar === "f16") return TYPE_F16;
          if (lt.scalar === "abstract-float" || rt.scalar === "abstract-float") {
            return TYPE_ABS_FLOAT;
          }
          return TYPE_ABS_INT;
        }
        if (
          (lt.scalar === "i32" || lt.scalar === "abstract-int") &&
          (rt.scalar === "i32" || rt.scalar === "abstract-int")
        ) {
          return lt.scalar === "i32" || rt.scalar === "i32" ? TYPE_I32 : TYPE_ABS_INT;
        }
        if (
          (lt.scalar === "u32" || lt.scalar === "abstract-int") &&
          (rt.scalar === "u32" || rt.scalar === "abstract-int")
        ) {
          return lt.scalar === "u32" || rt.scalar === "u32" ? TYPE_U32 : TYPE_ABS_INT;
        }
      }
    }
    throw new ShaderCompileError(
      this.file,
      line,
      `incompatible operand types ${typeLabel(lt)} and ${typeLabel(rt)}`,
      column,
    );
  }

  private checkTextureBindingArg(arg: ExprNode, role: "texture" | "sampler"): string {
    if (arg.kind !== "ident") {
      throw new ShaderCompileError(
        this.file,
        arg.line,
        `textureSample ${role} argument must be a binding identifier`,
        arg.column,
      );
    }
    if (
      this.lookupLocalBinding(arg.name) !== undefined ||
      Object.hasOwn(this.uniforms, arg.name) ||
      Object.hasOwn(BUILTIN_VAR_TYPES, arg.name)
    ) {
      throw new ShaderCompileError(
        this.file,
        arg.line,
        `"${arg.name}" is not a ${role} binding`,
        arg.column,
      );
    }
    arg.inferredType = TYPE_VEC4_F32;
    return arg.name;
  }

  private requireUniform(expr: Extract<ExprNode, { kind: "call" }>) {
    this.currentFnUsesDerivative = true;
    if (this.nonUniformDepth || this.partialExit) {
      throw new ShaderCompileError(
        this.file,
        expr.line,
        `derivative builtin "${expr.callee}()" cannot be called in non-uniform control flow (inside branch/loop or after discard or early return)`,
        expr.column,
      );
    }
  }

  private inferCall(
    expr: Extract<ExprNode, { readonly kind: "call" }>,
    trackBuiltins: boolean,
  ): ShaderType {
    if (
      expr.callee === "textureSample" ||
      expr.callee === "textureSampleLevel" ||
      (this.spatial && expr.callee === "textureSampleGrad")
    ) {
      const level = expr.callee === "textureSampleLevel";
      const gradient = expr.callee === "textureSampleGrad";
      const expectedArgs = gradient ? 5 : level ? 4 : 3;
      if (expr.args.length !== expectedArgs) {
        throw new ShaderCompileError(
          this.file,
          expr.line,
          `${expr.callee} requires ${expectedArgs} arguments`,
          expr.column,
        );
      }
      const texture = this.checkTextureBindingArg(expr.args[0]!, "texture");
      const sampler = this.checkTextureBindingArg(expr.args[1]!, "sampler");
      if (
        this.spatial &&
        ((texture !== "uMap" && texture !== "uTexture") || sampler !== texture + "Sampler")
      ) {
        throw new ShaderCompileError(
          this.file,
          expr.line,
          `${expr.callee} requires uMap/uMapSampler or uTexture/uTextureSampler`,
          expr.column,
        );
      }
      for (let i = 2; i < expectedArgs; i++) {
        const arg = expr.args[i]!;
        const type = this.checkExpr(arg, trackBuiltins);
        if (i === 2 || this.spatial)
          this.assertAssignable(
            level && i === 3 ? TYPE_F32 : TYPE_VEC2_F32,
            type,
            arg.line,
            arg.column,
            expr.callee,
          );
      }
      if (this.spatial && texture === "uMap" && expr.callee === "textureSample")
        this.requireUniform(expr);
      if (trackBuiltins) {
        if (texture === "uMap") this.builtins.map = true;
        else if (texture === "uTexture") this.builtins.source = true;
      }
      return TYPE_VEC4_F32;
    }

    const argTypes = expr.args.map((a) => this.checkExpr(a, trackBuiltins));

    if (expr.callee === "sceneDepth" || expr.callee === "worldPosition") {
      if (this.post !== "scene")
        throw new ShaderCompileError(
          this.file,
          expr.line,
          expr.callee + " requires // @post scene on a spatial camera",
          expr.column,
        );
      if (argTypes.length !== 1)
        throw new ShaderCompileError(
          this.file,
          expr.line,
          expr.callee + " expects a vec2 UV",
          expr.column,
        );
      this.assertAssignable(TYPE_VEC2_F32, argTypes[0]!, expr.line, expr.column, expr.callee);
      if (trackBuiltins) {
        this.samplesDepth = true;
        if (expr.callee === "worldPosition") this.reconstruct = true;
      }
      return expr.callee === "worldPosition" ? { kind: "depthInput" } : TYPE_F32;
    }
    if (this.spatial && SPATIAL_BUILTINS.has(expr.callee)) {
      const gap = expr.callee === "sourceGap";
      const colorLod = expr.callee === "sceneColorLod";
      const size = expr.callee === "mapSize";
      const footprint = expr.callee === "uvFootprint";
      const layer = expr.callee === "layerGrad";
      const expected = size || gap ? 1 : colorLod ? 2 : footprint || layer ? 4 : 3;
      if (argTypes.length !== expected)
        throw new ShaderCompileError(
          this.file,
          expr.line,
          `${expr.callee} requires ${expected} arguments`,
          expr.column,
        );
      for (const [index, type] of argTypes.entries()) {
        const arg = expr.args[index]!;
        this.assertAssignable(
          size || (layer && index === 0)
            ? TYPE_I32
            : (footprint && index === 3) || (colorLod && index === 1)
              ? TYPE_F32
              : TYPE_VEC2_F32,
          type,
          arg.line,
          arg.column,
          expr.callee,
        );
      }
      if (trackBuiltins) {
        if (gap) {
          this.samplesDepth = true;
          this.usesView = true;
        } else if (colorLod) {
          this.samplesColorLod = this.builtins.source = true;
        } else if (footprint) this.reachableFns.add(expr.callee);
        else if (layer) this.usesLayers = true;
        else if (expr.callee === "detailGrad") this.usesDetail = true;
        else this.builtins.map = true;
      }
      if (gap) return TYPE_F32;
      return size ? TYPE_VEC2_F32 : footprint ? TYPE_VEC3_F32 : TYPE_VEC4_F32;
    }

    if (expr.typeArg !== undefined) {
      if (expr.args.length === 0) {
        throw new ShaderCompileError(
          this.file,
          expr.line,
          `constructor ${typeLabel(expr.typeArg)} requires arguments`,
          expr.column,
        );
      }
      return expr.typeArg;
    }

    if (
      expr.callee === "source" ||
      expr.callee === "map" ||
      (this.spatial && expr.callee === "detail")
    ) {
      if (argTypes.length !== 1) {
        throw new ShaderCompileError(
          this.file,
          expr.line,
          `${expr.callee}(uv) requires exactly 1 vec2<f32> argument`,
          expr.column,
        );
      }
      this.assertAssignable(TYPE_VEC2_F32, argTypes[0]!, expr.line, expr.column, expr.callee);
      if (this.spatial && expr.callee !== "source") this.requireUniform(expr);
      if (trackBuiltins) {
        if (expr.callee === "detail") this.usesDetail = true;
        else this.builtins[expr.callee] = true;
      }
      return TYPE_VEC4_F32;
    }

    switch (expr.callee) {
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
      case "vec2":
      case "vec2f":
        return TYPE_VEC2_F32;
      case "vec3":
      case "vec3f":
        return TYPE_VEC3_F32;
      case "vec4":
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
      case "mat2x2":
      case "mat2x2f":
        return TYPE_MAT2;
      case "mat3":
      case "mat3x3":
      case "mat3x3f":
        return TYPE_MAT3;
    }

    if (HIGHP_DISTANCE_BUILTINS.has(expr.callee)) {
      const expectedArgs = expr.callee === "length" ? 1 : 2;
      if (argTypes.length !== expectedArgs) {
        throw new ShaderCompileError(
          this.file,
          expr.line,
          `${expr.callee}() requires ${expectedArgs} argument(s)`,
          expr.column,
        );
      }
      for (const a of argTypes) {
        if (isHalfType(a)) {
          throw new ShaderCompileError(
            this.file,
            expr.line,
            `${expr.callee}() requires highp f32 arguments to prevent mobile fp16 255.94px overflow`,
            expr.column,
          );
        }
      }
      return TYPE_F32;
    }

    if (SAME_TYPE_MATH_BUILTINS.has(expr.callee)) {
      if (argTypes.length !== 1) {
        throw new ShaderCompileError(
          this.file,
          expr.line,
          `${expr.callee}() requires 1 argument`,
          expr.column,
        );
      }
      if (DERIVATIVE_BUILTINS.has(expr.callee)) this.requireUniform(expr);
      const arg = argTypes[0]!;
      if (arg.kind === "scalar" && arg.scalar === "abstract-int") {
        return expr.callee === "abs" || expr.callee === "sign" ? arg : TYPE_F32;
      }
      return arg;
    }

    if (
      expr.callee === "min" ||
      expr.callee === "max" ||
      expr.callee === "pow" ||
      expr.callee === "step" ||
      expr.callee === "atan2" ||
      expr.callee === "mod" ||
      expr.callee === "reflect"
    ) {
      if (argTypes.length !== 2) {
        throw new ShaderCompileError(
          this.file,
          expr.line,
          `${expr.callee}() requires 2 arguments`,
          expr.column,
        );
      }
      if (expr.callee === "atan2") return toHighpType(argTypes[0]!);
      if (
        (argTypes[0]!.kind === "scalar" &&
          argTypes[1]!.kind === "scalar" &&
          argTypes[0]!.scalar === "bool" &&
          argTypes[1]!.scalar === "bool") ||
        (argTypes[0]!.kind === "vec" &&
          argTypes[1]!.kind === "vec" &&
          argTypes[0]!.size === argTypes[1]!.size &&
          argTypes[0]!.scalar === "bool" &&
          argTypes[1]!.scalar === "bool")
      ) {
        return argTypes[0]!;
      }
      return this.combineArithmeticTypes(argTypes[0]!, argTypes[1]!, expr.line, expr.column);
    }

    if (
      expr.callee === "clamp" ||
      expr.callee === "mix" ||
      expr.callee === "smoothstep" ||
      expr.callee === "fma" ||
      expr.callee === "refract"
    ) {
      if (argTypes.length !== 3) {
        throw new ShaderCompileError(
          this.file,
          expr.line,
          `${expr.callee}() requires 3 arguments`,
          expr.column,
        );
      }
      if (expr.callee === "mix") {
        if (
          (argTypes[0]!.kind === "scalar" &&
            argTypes[1]!.kind === "scalar" &&
            argTypes[0]!.scalar === "bool" &&
            argTypes[1]!.scalar === "bool") ||
          (argTypes[0]!.kind === "vec" &&
            argTypes[1]!.kind === "vec" &&
            argTypes[0]!.size === argTypes[1]!.size &&
            argTypes[0]!.scalar === "bool" &&
            argTypes[1]!.scalar === "bool")
        ) {
          return argTypes[0]!;
        }
        return this.combineArithmeticTypes(argTypes[0]!, argTypes[1]!, expr.line, expr.column);
      }
      if (expr.callee === "smoothstep") {
        const t = argTypes[2]!;
        return t.kind === "scalar" && t.scalar === "abstract-int" ? TYPE_F32 : t;
      }
      if (expr.callee === "clamp" || expr.callee === "fma") {
        const combined01 = this.combineArithmeticTypes(
          argTypes[0]!,
          argTypes[1]!,
          expr.line,
          expr.column,
        );
        return this.combineArithmeticTypes(combined01, argTypes[2]!, expr.line, expr.column);
      }
      return argTypes[0]!;
    }

    if (expr.callee === "select") {
      if (argTypes.length !== 3) {
        throw new ShaderCompileError(
          this.file,
          expr.line,
          "select(falseVal, trueVal, cond) requires 3 arguments",
          expr.column,
        );
      }
      const left = argTypes[0]!;
      const right = argTypes[1]!;
      const mask = argTypes[2]!;
      const scalarMask = mask.kind === "scalar" && mask.scalar === "bool";
      const vectorMask =
        mask.kind === "vec" &&
        mask.scalar === "bool" &&
        left.kind === "vec" &&
        mask.size === left.size;
      if (!scalarMask && !vectorMask) {
        const arg = expr.args[2]!;
        throw new ShaderCompileError(
          this.file,
          arg.line,
          "select condition must be bool or a matching boolean vector",
          arg.column,
        );
      }
      if ((left.kind === "scalar" || left.kind === "vec") && left.kind === right.kind) {
        if (this.typesCompatible(left, right)) return left;
        if (this.typesCompatible(right, left)) return right;
        if (
          left.kind === "scalar" &&
          right.kind === "scalar" &&
          ((left.scalar === "abstract-int" && right.scalar === "abstract-float") ||
            (left.scalar === "abstract-float" && right.scalar === "abstract-int"))
        )
          return TYPE_ABS_FLOAT;
      }
      throw new ShaderCompileError(
        this.file,
        expr.line,
        `select requires matching scalar or vector values, got ${typeLabel(left)} and ${typeLabel(right)}`,
        expr.column,
      );
    }

    if (expr.callee === "cross") {
      if (argTypes.length !== 2) {
        throw new ShaderCompileError(
          this.file,
          expr.line,
          "cross() requires 2 vec3 arguments",
          expr.column,
        );
      }
      return TYPE_VEC3_F32;
    }

    if (expr.callee === "determinant") {
      if (argTypes.length !== 1) {
        throw new ShaderCompileError(
          this.file,
          expr.line,
          "determinant() requires 1 matrix argument",
          expr.column,
        );
      }
      return TYPE_F32;
    }

    if (expr.callee === "transpose") {
      if (argTypes.length !== 1) {
        throw new ShaderCompileError(
          this.file,
          expr.line,
          "transpose() requires 1 matrix argument",
          expr.column,
        );
      }
      return argTypes[0]!;
    }

    if (expr.callee === "all" || expr.callee === "any") {
      if (argTypes.length !== 1) {
        throw new ShaderCompileError(
          this.file,
          expr.line,
          `${expr.callee}() requires 1 argument`,
          expr.column,
        );
      }
      return TYPE_BOOL;
    }

    const userFn = this.fns.get(expr.callee);
    if (userFn) {
      if (argTypes.length !== userFn.params.length) {
        throw new ShaderCompileError(
          this.file,
          expr.line,
          `function "${expr.callee}" expects ${userFn.params.length} argument(s), got ${argTypes.length}`,
          expr.column,
        );
      }
      for (let i = 0; i < userFn.params.length; i += 1) {
        const param = userFn.params[i]!;
        const arg = expr.args[i]!;
        this.assertAssignable(
          param.type,
          argTypes[i]!,
          arg.line,
          arg.column,
          `argument "${param.name}" of ${expr.callee}()`,
        );
      }
      if (
        !this.checkedFns.has(userFn.name) ||
        (trackBuiltins && !this.reachableFns.has(userFn.name))
      ) {
        this.checkFunction(userFn, trackBuiltins);
      }
      const checked = this.checkedFns.get(userFn.name)!;
      if (checked.usesDerivative) {
        this.currentFnUsesDerivative = true;
        if (this.nonUniformDepth > 0 || this.partialExit) {
          throw new ShaderCompileError(
            this.file,
            expr.line,
            `function "${expr.callee}()" calls derivative builtins and cannot be invoked in non-uniform control flow`,
            expr.column,
          );
        }
      }
      // GLSL ES 3.00 §6.4: discard exits the fragment, return only exits the callee.
      if (this.spatial && checked.discards) this.partialExit = "discard";
      return userFn.returnType;
    }

    throw new ShaderCompileError(
      this.file,
      expr.line,
      `unknown function "${expr.callee}"`,
      expr.column,
    );
  }
}
