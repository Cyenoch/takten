import {
  defineRawResource,
  type AnyDataComponentDef,
  type EntityId,
  type World,
} from "@takten/ecs";
import type { AssetsApi } from "@takten/assets";
import { hashString, xxHash32Words } from "@takten/math";
import { Effect } from "effect";

import { Material, MAX_SHADER_PARAMS } from "./material";
import { PostShader } from "./post";

export { MAX_SHADER_PARAMS };

/** Numbers each scalar uniform type takes in packed floats. */
const SIZES = { float: 1, vec2: 2, vec3: 3, vec4: 4 } as const;

export type ScalarUniformType = keyof typeof SIZES;
export type ArrayUniformKind = `${ScalarUniformType}[]`;

export interface ArrayUniformType<T extends ArrayUniformKind = ArrayUniformKind> {
  readonly type: T;
  readonly length: number;
}

export type UniformType = ScalarUniformType | ArrayUniformType;
export type Uniforms = Readonly<Record<string, UniformType>>;

export type UniformValue<T extends UniformType> = T extends "float"
  ? number
  : T extends "vec2"
    ? readonly [number, number]
    : T extends "vec3"
      ? readonly [number, number, number]
      : T extends "vec4"
        ? readonly [number, number, number, number]
        : T extends ArrayUniformType
          ? ArrayLike<number>
          : never;

/**
 * Portable WebGL2 fragment uniform vector (`vec4`) budget per custom shader.
 * WebGL2 guarantees at least 224 fragment uniform vectors; reserving 32 for built-in uniforms leaves 192.
 */
export const MAX_SHADER_UNIFORM_VECTORS = 192;

/** Spatial programs bind individual vectors on every target, including native frame storage. */
export const shoreRippleSlots = [
  "shoreHit0",
  "shoreHit1",
  "shoreHit2",
  "shoreHit3",
  "shoreHit4",
  "shoreHit5",
  "shoreHit6",
  "shoreHit7",
  "shoreHit8",
  "shoreHit9",
  "shoreHit10",
  "shoreHit11",
] as const;

/**
 * Guaranteed WebGL2 uniform block capacity (`GL_MAX_UNIFORM_BLOCK_SIZE >= 16384` bytes = 1024 `vec4`s)
 * and aligned WGSL `var<uniform>` budget for shared global shader parameters.
 */
export const MAX_GLOBAL_SHADER_PARAMS_BYTES = 16384;
export const MAX_GLOBAL_SHADER_PARAMS_VECTORS = MAX_GLOBAL_SHADER_PARAMS_BYTES / 16;

const ARRAY_ELEMENT: Record<ArrayUniformKind, ScalarUniformType> = {
  "float[]": "float",
  "vec2[]": "vec2",
  "vec3[]": "vec3",
  "vec4[]": "vec4",
};

export function isArrayUniformType(type: UniformType): type is ArrayUniformType {
  return typeof type === "object" && type !== null;
}

/**
 * A fragment shader as plain data, also the content of a `.shader.json` file. `fragment` is GLSL ES 3.00 that
 * defines `vec4 effect(vec2 uv)`. uv runs 0..1 over the sprite or the screen, colours are premultiplied.
 *
 * `wgsl` is the same for WebGPU: `fn effect(uv: vec2<f32>) -> vec4<f32>`. Only a game that turns on WebGPU needs it, and
 * there every shader does: drawing with one that has none throws.
 *
 * The backend adds the version, the precision, the uniforms and, with the same names in both languages:
 * - `vec4 source(vec2 uv)`: the sprite's texture, or the picture so far in a `PostShader`
 * - `vec4 map(vec2 uv)`: the texture in the `map` field
 * - `vec2 screenUv`: 0..1 over what is being drawn to
 * - `vec2 uSize`: size of the source in pixels
 * - `float uTime`: simulated seconds
 * - `vec4 custom`: what `Instances.setCustom` of `@takten/shapes` set for this copy, otherwise 0; only in a `Material`
 */
export interface ShaderUniformLayoutMeta {
  readonly floatLength: number;
  readonly vectorCount: number;
  readonly hasArrays: boolean;
  readonly slots: readonly UniformSlot[];
}

export interface PostSource {
  readonly stage: "scene" | "display";
  readonly reads: readonly ("color" | "depth" | "inverseViewProjection")[];
}

export interface ShaderDef<U extends Uniforms = Uniforms> {
  readonly post?: PostSource;
  readonly sourceFile?: string;
  readonly spatial?: never;
  /** A reachable expression of the authored shader samples the auxiliary texture. */
  readonly requiresMap?: boolean;
  /** A local, per-sprite treatment that can share an ordered draw with ordinary sprites. */
  readonly spriteBatch?: "mixed";
  readonly name: string;
  readonly uniforms: U;
  readonly fragment: string;
  readonly wgsl?: string;
  /** Optional shared global UBO block referenced by this shader. */
  readonly globals?: GlobalShaderParamsDef;
  /** Optional AOT-computed uniform layout metadata (e.g. from `.takten/shaders.gen.ts`). */
  readonly aotLayout?: ShaderUniformLayoutMeta;
}

export interface UniformWriter<U extends Uniforms> {
  /** False after release, replacement, device loss or a change in the owning timeline. */
  isCurrent(): boolean;
  set<K extends keyof U & string>(name: K, value: UniformValue<U[K]>): void;
  commit(sample?: Partial<SpatialMaterialValues<U>>): void;
  release(): void;
}

/** The managed program identity is independent of entity, map and per-play inputs. */
export function surfaceHandle(shader: SurfaceProgram): number {
  return hashString(shader.sourceFile + "#" + shader.name + ":" + shader.sourceHash) || 1;
}

/** Prepared 3D surface. The compiler derives reads from reachable expressions. */
export interface SurfaceProgram<U extends Uniforms = Uniforms> {
  readonly name: string;
  readonly sourceFile: string;
  readonly sourceHash: string;
  readonly lighting: "pbr" | "unlit";
  readonly reads: readonly ("map" | "detail" | "layers" | "normal" | "opaqueColor" | "depth")[];
  readonly channels?: readonly ("tangentNormal" | "materialFactors" | "emission")[];
  readonly spatial: {
    readonly stage: "opaque";
    /** True if the surface or any active material channel can discard a fragment. */
    readonly discards?: boolean;
    /** True if the program reads camera, viewport or opaque scene inputs. */
    readonly viewDependent?: boolean;
    readonly uv: boolean;
    readonly normal: boolean;
    readonly color: boolean;
    /** A reachable sceneColorLod call needs the filtered opaque color pyramid. */
    readonly colorLod?: boolean;
    readonly depth: boolean;
    readonly horizon?: boolean;
    /** The program composes the material and vertex color itself. */
    readonly tint?: boolean;
    /** Signed opaque depth lookups away from the current pixel. */
    readonly depthSamples?: boolean;
    readonly map: boolean;
    readonly detail?: boolean;
    readonly layers?: boolean;
  };
  readonly uniforms: U;
  readonly fragment: string;
  readonly wgsl?: string;
}

export interface SpatialMaterialValues<U extends Uniforms = Uniforms> {
  readonly time: number;
  readonly map?: number;
  /** Independent straight linear color, repeated on both axes. */
  readonly detail?: number;
  /** A *.layers.png texture of repeating square layers with four independent linear channels. */
  readonly layers?: number;
  readonly uniforms: { readonly [K in keyof U]: UniformValue<U[K]> };
}

export interface GlobalShaderParamSlot<
  K extends string = string,
  T extends UniformType = UniformType,
> {
  readonly name: K;
  readonly type: T;
  readonly elementType: ScalarUniformType;
  readonly length: number;
  readonly isArray: boolean;
  /** Byte offset in the `std140` / WGSL 16-byte-aligned UBO buffer. */
  readonly byteOffset: number;
  /** Byte size (`4|8|12|16` for scalars, `length * 16` for arrays). */
  readonly byteSize: number;
  /** Float index (`byteOffset / 4`) inside the `Float32Array` backing store. */
  readonly floatOffset: number;
  /** Byte stride between consecutive elements (`16` for arrays, `byteSize` for scalars). */
  readonly elementStrideBytes: number;
  /** Float stride between consecutive elements (`elementStrideBytes / 4`). */
  readonly elementStrideFloats: number;
}

export interface GlobalShaderParamsLayout {
  readonly slots: readonly GlobalShaderParamSlot[];
  readonly slotByName: Readonly<Record<string, GlobalShaderParamSlot>>;
  /** Total buffer size in bytes, always a multiple of 16 and `<= MAX_GLOBAL_SHADER_PARAMS_BYTES`. */
  readonly byteLength: number;
  readonly floatLength: number;
  readonly vectorCount: number;
}

export interface GlobalShaderParamsInit<U extends Uniforms = Uniforms> {
  readonly name: string;
  readonly uniforms: U;
  readonly defaults?: { readonly [K in keyof U]?: UniformValue<U[K]> };
}

export interface GlobalShaderParamsDef<U extends Uniforms = Uniforms> {
  readonly name: string;
  readonly uniforms: U;
  readonly defaults?: { readonly [K in keyof U]?: UniformValue<U[K]> };
  readonly layout: GlobalShaderParamsLayout;
}

const RESERVED = new Set([
  "uSize",
  "uTime",
  "uParams",
  "uScalarParams",
  "uGlobalParams",
  "taktenGlobals",
  "source",
  "map",
  "screenUv",
  "custom",
  "effect",
  "main",
]);

function isReservedUniformName(name: string): boolean {
  return (
    RESERVED.has(name) ||
    name.startsWith("gl_") ||
    name.startsWith("uParams_") ||
    name.startsWith("uScalarParams_") ||
    name.startsWith("uGlobalParams_")
  );
}

function parseUniformSpec(
  name: string,
  spec: unknown,
  fail: (message: string) => Error,
): { readonly elementType: ScalarUniformType; readonly length: number; readonly isArray: boolean } {
  if (typeof spec === "string") {
    if (!Object.hasOwn(SIZES, spec)) {
      throw fail(
        `uniform "${name}" has type "${spec}"; use ${Object.keys(SIZES).join(", ")} or { type: "${Object.keys(ARRAY_ELEMENT).join(" | ")}", length }`,
      );
    }
    return { elementType: spec as ScalarUniformType, length: 1, isArray: false };
  }
  if (typeof spec === "object" && spec !== null && !Array.isArray(spec)) {
    const { type, length } = spec as { readonly type?: unknown; readonly length?: unknown };
    if (typeof type !== "string" || !Object.hasOwn(ARRAY_ELEMENT, type)) {
      throw fail(
        `uniform "${name}" has array type "${String(type)}"; use ${Object.keys(ARRAY_ELEMENT).join(", ")}`,
      );
    }
    if (typeof length !== "number" || !Number.isInteger(length) || length < 1) {
      throw fail(`uniform "${name}" length must be a positive integer, got ${String(length)}`);
    }
    return {
      elementType: ARRAY_ELEMENT[type as ArrayUniformKind],
      length,
      isArray: true,
    };
  }
  throw fail(`uniform "${name}" has an invalid type definition`);
}

function validateUniforms(shaderName: string, uniforms: unknown): UniformSlot[] {
  const fail = (message: string) => new Error(`[render] shader "${shaderName}": ${message}`);
  if (typeof uniforms !== "object" || uniforms === null || Array.isArray(uniforms)) {
    throw fail("uniforms must be a plain object");
  }
  const slots: UniformSlot[] = [];
  let offset = 0;
  let scalarFloats = 0;
  let arrayVectors = 0;
  for (const [name, spec] of Object.entries<unknown>(uniforms as Record<string, unknown>)) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name) || isReservedUniformName(name)) {
      throw fail(`"${name}" cannot be used as a uniform name`);
    }
    const parsed = parseUniformSpec(name, spec, fail);
    if (parsed.isArray) {
      arrayVectors += parsed.length;
    } else {
      scalarFloats += SIZES[parsed.elementType];
    }
    const vectors = Math.ceil(scalarFloats / 4) + arrayVectors;
    if (vectors > MAX_SHADER_UNIFORM_VECTORS) {
      throw fail(
        `uniform "${name}" exceeds the ${MAX_SHADER_UNIFORM_VECTORS}-vector uniform limit (needs ${vectors} vec4 slots)`,
      );
    }
    const size = SIZES[parsed.elementType] * parsed.length;
    slots.push({
      name,
      type: spec as UniformType,
      elementType: parsed.elementType,
      length: parsed.length,
      isArray: parsed.isArray,
      offset,
      size,
    });
    offset += size;
  }
  return slots;
}

function validateShaderDef<U extends Uniforms>(def: ShaderDef<U>): void {
  const shaderName =
    typeof def === "object" && def !== null && typeof def.name === "string" && def.name.length > 0
      ? def.name
      : "<unnamed>";
  const fail = (message: string) => new Error(`[render] shader "${shaderName}": ${message}`);
  if (typeof def !== "object" || def === null || typeof def.name !== "string" || !def.name) {
    throw fail("shader definition requires a non-empty name");
  }
  if (def.spatial !== undefined) throw fail("use Surface3D.shader for a spatial shader");
  if (def.requiresMap !== undefined && typeof def.requiresMap !== "boolean")
    throw fail("requiresMap must be a boolean when provided");
  if (typeof def.fragment !== "string") {
    throw fail("shader definition requires a fragment string");
  }
  if (def.wgsl !== undefined && typeof def.wgsl !== "string") {
    throw fail("wgsl must be a string when provided");
  }
  if (def.post !== undefined) {
    const post = def.post;
    if (
      !post ||
      (post.stage !== "scene" && post.stage !== "display") ||
      !Array.isArray(post.reads) ||
      post.reads.some(
        (read) =>
          read !== "color" &&
          !(post.stage === "scene" && (read === "depth" || read === "inverseViewProjection")),
      )
    )
      throw fail("invalid post stage or camera reads");
  }
  const slots = validateUniforms(def.name, def.uniforms);
  if (def.spriteBatch !== undefined) {
    if (def.spriteBatch !== "mixed") throw fail('spriteBatch must be "mixed"');
    if (slots.some((slot) => slot.isArray || slot.offset + slot.size > MAX_SHADER_PARAMS))
      throw fail("mixed sprite batches require up to 16 non-array parameter floats");
  }
  if (def.globals !== undefined) {
    validateGlobalShaderParamsDef(def.globals);
    for (const slot of slots) {
      if (Object.hasOwn(def.globals.layout.slotByName, slot.name)) {
        throw fail(
          `uniform "${slot.name}" collides with global shader param "${slot.name}" in "${def.globals.name}"`,
        );
      }
    }
  }
  if (def.aotLayout !== undefined) {
    const expectedFloatLength = slots.reduce((sum, s) => sum + s.size, 0);
    const expectedHasArrays = slots.some((s) => s.isArray);
    let scalarFloats = 0;
    let arrayVectors = 0;
    for (const s of slots) {
      if (s.isArray) arrayVectors += s.length;
      else scalarFloats += s.size;
    }
    const expectedVectors = Math.ceil(scalarFloats / 4) + arrayVectors;
    if (
      def.aotLayout.floatLength !== expectedFloatLength ||
      def.aotLayout.vectorCount !== expectedVectors ||
      def.aotLayout.hasArrays !== expectedHasArrays ||
      def.aotLayout.slots.length !== slots.length
    ) {
      throw fail("aotLayout metadata does not match uniforms");
    }
  }
  if (!/\bvec4\s+effect\s*\(\s*vec2\b/.test(def.fragment)) {
    throw fail("the fragment does not define `vec4 effect(vec2 uv)`");
  }
  if (def.wgsl !== undefined && !/\bfn\s+effect\s*\(/.test(def.wgsl)) {
    throw fail("the wgsl does not define `fn effect(uv: vec2<f32>) -> vec4<f32>`");
  }
  if (/^\s*(#version|precision)\b/m.test(def.fragment)) {
    throw fail("leave out #version and precision; the backend adds them");
  }
}

function computeGlobalLayout(name: string, uniforms: unknown): GlobalShaderParamsLayout {
  const fail = (message: string) =>
    new Error(`[render] global shader params "${name}": ${message}`);
  if (typeof uniforms !== "object" || uniforms === null || Array.isArray(uniforms)) {
    throw fail("uniforms must be a plain object");
  }
  const entries = Object.entries<unknown>(uniforms as Record<string, unknown>);
  if (entries.length === 0) {
    throw fail("uniforms must declare at least one field");
  }
  const slots: GlobalShaderParamSlot[] = [];
  const slotByName: Record<string, GlobalShaderParamSlot> = Object.create(null);
  let cursor = 0;
  for (const [field, spec] of entries) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(field) || isReservedUniformName(field)) {
      throw fail(`"${field}" cannot be used as a uniform name`);
    }
    if (Object.hasOwn(slotByName, field)) {
      throw fail(`duplicate uniform "${field}"`);
    }
    const parsed = parseUniformSpec(field, spec, fail);
    const scalarBytes = SIZES[parsed.elementType] * 4;
    const alignBytes = parsed.isArray || scalarBytes >= 12 ? 16 : scalarBytes;
    const elementStrideBytes = parsed.isArray ? 16 : scalarBytes;
    const byteSize = parsed.isArray ? parsed.length * 16 : scalarBytes;
    const byteOffset = Math.ceil(cursor / alignBytes) * alignBytes;
    cursor = byteOffset + byteSize;
    const alignedTotalBytes = Math.ceil(cursor / 16) * 16;
    if (alignedTotalBytes > MAX_GLOBAL_SHADER_PARAMS_BYTES) {
      throw fail(
        `uniform "${field}" exceeds the ${MAX_GLOBAL_SHADER_PARAMS_BYTES}-byte std140 UBO limit (needs ${alignedTotalBytes} bytes)`,
      );
    }
    const slot: GlobalShaderParamSlot = {
      name: field,
      type: spec as UniformType,
      elementType: parsed.elementType,
      length: parsed.length,
      isArray: parsed.isArray,
      byteOffset,
      byteSize,
      floatOffset: byteOffset / 4,
      elementStrideBytes,
      elementStrideFloats: elementStrideBytes / 4,
    };
    slots.push(slot);
    slotByName[field] = slot;
  }
  const byteLength = Math.ceil(cursor / 16) * 16;
  return {
    slots,
    slotByName,
    byteLength,
    floatLength: byteLength / 4,
    vectorCount: byteLength / 16,
  };
}

function validateGlobalShaderParamsDef(def: GlobalShaderParamsDef): void {
  if (typeof def !== "object" || def === null || typeof def.name !== "string" || !def.name) {
    throw new Error("[render] global shader params definition requires a non-empty name");
  }
  const expected = computeGlobalLayout(def.name, def.uniforms);
  if (
    typeof def.layout !== "object" ||
    def.layout === null ||
    def.layout.byteLength !== expected.byteLength ||
    def.layout.vectorCount !== expected.vectorCount ||
    def.layout.slots.length !== expected.slots.length
  ) {
    throw new Error(`[render] global shader params "${def.name}": invalid or mismatched layout`);
  }
}

/**
 * Defines a shared global shader uniform block with strict `std140` / WGSL 16-byte (`vec4`) alignment
 * and enforces the portable 16384-byte (`1024 vec4`) UBO capacity limit at definition time.
 */
export function defineGlobalShaderParams<const U extends Uniforms>(
  init: GlobalShaderParamsInit<U>,
): GlobalShaderParamsDef<U> {
  const name =
    typeof init === "object" && init !== null && typeof init.name === "string" ? init.name : "";
  if (!name || !/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(
      `[render] global shader params requires a non-empty identifier name, got "${name}"`,
    );
  }
  const layout = computeGlobalLayout(name, init.uniforms);
  const def: GlobalShaderParamsDef<U> = {
    name,
    uniforms: init.uniforms,
    ...(init.defaults !== undefined && { defaults: init.defaults }),
    layout,
  };
  if (init.defaults !== undefined) {
    const scratch = new Float32Array(layout.floatLength);
    writeGlobalShaderParamsInto(def, init.defaults, scratch, 0);
  }
  return def;
}

/** Returns true when two `GlobalShaderParamsDef` describe the exact same `std140` block schema. */
export function sameGlobalShaderParamsSchema(
  a: GlobalShaderParamsDef,
  b: GlobalShaderParamsDef,
): boolean {
  if (a === b) return true;
  if (
    a.name !== b.name ||
    a.layout.byteLength !== b.layout.byteLength ||
    a.layout.vectorCount !== b.layout.vectorCount ||
    a.layout.slots.length !== b.layout.slots.length
  ) {
    return false;
  }
  for (let i = 0; i < a.layout.slots.length; i++) {
    const sa = a.layout.slots[i]!;
    const sb = b.layout.slots[i]!;
    if (
      sa.name !== sb.name ||
      sa.elementType !== sb.elementType ||
      sa.isArray !== sb.isArray ||
      sa.length !== sb.length ||
      sa.byteOffset !== sb.byteOffset ||
      sa.byteSize !== sb.byteSize
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Validates and writes `values` in-place into `target` starting at `offset` using `def`'s `std140` layout,
 * allocating zero heap memory. Returns `def.layout.floatLength`.
 */
export function writeGlobalShaderParamsInto<U extends Uniforms>(
  def: GlobalShaderParamsDef<U>,
  values: { readonly [K in keyof U]?: UniformValue<U[K]> },
  target: Float32Array,
  offset = 0,
): number {
  const { layout, name } = def;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new Error(`[render] global shader params "${name}": invalid target offset ${offset}`);
  }
  if (target.length - offset < layout.floatLength) {
    throw new Error(
      `[render] global shader params "${name}": target Float32Array too small (need ${layout.floatLength} at offset ${offset}, got ${target.length})`,
    );
  }
  if (typeof values !== "object" || values === null || Array.isArray(values)) {
    throw new Error(`[render] global shader params "${name}": values must be a plain object`);
  }
  for (const key in values) {
    if (!Object.hasOwn(values, key)) continue;
    const raw = (values as Record<string, unknown>)[key];
    if (raw === undefined) continue;
    const slot = layout.slotByName[key];
    if (!slot) {
      throw new Error(`[render] global shader params "${name}": unknown uniform "${key}"`);
    }
    const elemSize = SIZES[slot.elementType];
    const base = offset + slot.floatOffset;
    if (!slot.isArray && elemSize === 1) {
      if (typeof raw !== "number") {
        throw new Error(
          `[render] global shader params "${name}": uniform "${key}" expects a number, got ${typeof raw}`,
        );
      }
      target[base] = raw;
      continue;
    }
    const expectedCount = elemSize * slot.length;
    if (!isArrayLikeNumbers(raw)) {
      throw new Error(
        `[render] global shader params "${name}": uniform "${key}" expects ${expectedCount} numbers, got ${typeof raw}`,
      );
    }
    if (raw.length !== expectedCount) {
      const desc = slot.isArray
        ? `${slot.elementType}[${slot.length}] (${expectedCount} floats)`
        : `${slot.elementType} (${expectedCount} floats)`;
      throw new Error(
        `[render] global shader params "${name}": uniform "${key}" expects ${desc}, got length ${raw.length}`,
      );
    }
    if (!slot.isArray) {
      for (let i = 0; i < elemSize; i++) {
        target[base + i] = raw[i] as number;
      }
    } else {
      for (let elem = 0; elem < slot.length; elem++) {
        const dst = base + elem * 4;
        const src = elem * elemSize;
        for (let k = 0; k < elemSize; k++) {
          target[dst + k] = raw[src + k] as number;
        }
      }
    }
  }
  return layout.floatLength;
}

/** Reads one typed field from a packed `std140` global shader parameter buffer. */
export function readGlobalShaderParamValue<U extends Uniforms, K extends keyof U & string>(
  def: GlobalShaderParamsDef<U>,
  field: K,
  source: Float32Array,
  offset = 0,
): UniformValue<U[K]> {
  const slot = def.layout.slotByName[field];
  if (!slot) {
    throw new Error(`[render] global shader params "${def.name}": unknown uniform "${field}"`);
  }
  const elemSize = SIZES[slot.elementType];
  const base = offset + slot.floatOffset;
  if (!slot.isArray && elemSize === 1) {
    return (source[base] ?? 0) as UniformValue<U[K]>;
  }
  if (!slot.isArray) {
    const out: number[] = [];
    for (let i = 0; i < elemSize; i++) out.push(source[base + i] ?? 0);
    return out as unknown as UniformValue<U[K]>;
  }
  const out = new Float32Array(slot.length * elemSize);
  for (let elem = 0; elem < slot.length; elem++) {
    const src = base + elem * 4;
    const dst = elem * elemSize;
    for (let k = 0; k < elemSize; k++) {
      out[dst + k] = source[src + k] ?? 0;
    }
  }
  return out as unknown as UniformValue<U[K]>;
}

/** Checks the definition and returns it; keeps the uniform names and types for `setUniforms`. */
export function defineShader<const U extends Uniforms>(def: ShaderDef<U>): ShaderDef<U> {
  validateShaderDef(def);
  return def;
}

export interface UniformSlot {
  readonly name: string;
  readonly type: UniformType;
  /** Element type for scalars and arrays alike (`float`, `vec2`, `vec3`, `vec4`). */
  readonly elementType: ScalarUniformType;
  /** Element count (`1` for scalars, `type.length` for arrays). */
  readonly length: number;
  /** True when declared as a fixed-length array uniform. */
  readonly isArray: boolean;
  /** First index in the packed parameter buffer. */
  readonly offset: number;
  /** Total float count (`SIZES[elementType] * length`). */
  readonly size: number;
}

const slotCache = new WeakMap<Uniforms, readonly UniformSlot[]>();

/** Where each uniform lives in the packed parameter buffer: one after the other, in declaration order. */
function cachedSlots(uniforms: Uniforms, shaderName = "<shader>"): readonly UniformSlot[] {
  let cached = slotCache.get(uniforms);
  if (cached === undefined) {
    cached = validateUniforms(shaderName, uniforms);
    slotCache.set(uniforms, cached);
  }
  return cached;
}

/** Where each uniform lives in the packed parameter buffer: one after the other, in declaration order. */
export function uniformSlots(uniforms: Uniforms, shaderName = "<shader>"): UniformSlot[] {
  return [...cachedSlots(uniforms, shaderName)];
}

function totalParamSize(uniforms: Uniforms, shaderName = "<shader>"): number {
  const slots = cachedSlots(uniforms, shaderName);
  const last = slots[slots.length - 1];
  return last ? last.offset + last.size : 0;
}

/** Total number of floats needed by all uniforms of a shader. */
export function shaderParamSize(def: Pick<ShaderDef, "uniforms" | "aotLayout">): number {
  return def.aotLayout ? def.aotLayout.floatLength : totalParamSize(def.uniforms);
}

/** Worst-case WebGL2 `vec4` uniform slots needed by a shader's custom uniforms. */
export function shaderUniformVectors(def: Pick<ShaderDef, "uniforms" | "aotLayout">): number {
  if (def.aotLayout) return def.aotLayout.vectorCount;
  let scalarFloats = 0;
  let arrayVectors = 0;
  for (const slot of cachedSlots(def.uniforms)) {
    if (slot.isArray) arrayVectors += slot.length;
    else scalarFloats += slot.size;
  }
  return Math.ceil(scalarFloats / 4) + arrayVectors;
}

/** True when any uniform in the shader is declared as a fixed-length array. */
export function hasArrayUniforms(def: Pick<ShaderDef, "uniforms" | "aotLayout">): boolean {
  if (def.aotLayout) return def.aotLayout.hasArrays;
  for (const type of Object.values(def.uniforms)) {
    if (isArrayUniformType(type)) return true;
  }
  return false;
}

/**
 * Arena-backed storage for extended shader parameters (`> MAX_SHADER_PARAMS` floats).
 * Registered by `registerRenderComponents` so snapshots, rollback, cross-World restores and
 * deterministic state hashes include all uniform arrays with zero external side tables.
 *
 * Layout in 32-bit words (little-endian):
 * - Word 0: `nextToken` (`u32`, starts at 1)
 * - Records starting at word 1, each `RECORD_HEADER_WORDS + floatCount` words:
 *   - `+0`: `entity` (`EntityId` u32)
 *   - `+1`: `(isPost ? POST_KIND_BIT : 0) | floatCount` (`u32`)
 *   - `+2`: `hash1` (`u32`, xxHash32 seed 0 of shader layout key)
 *   - `+3`: `token` (`u32`, unique allocation token >= 1)
 *   - `+4`: `hash2` (`u32`, xxHash32 seed 1 of shader layout key)
 *   - `+5..`: `floatCount` IEEE-754 `f32` values (canonicalized NaN)
 *
 * The owning component (`Material` or `PostShader`) stores `[EXT_MAGIC_A, wordOffset, tokenLow16, tokenHigh16]`
 * in `params[12..15]`; removing or resetting the component zeroes `params` in the Arena and breaks the link.
 */
const DEFAULT_SHADER_PARAM_BYTES = 256 * 1024;
export const ShaderParamData = defineRawResource("ShaderParamData", DEFAULT_SHADER_PARAM_BYTES, {
  resizable: true,
});

const RECORD_HEADER_WORDS = 5;
const POST_KIND_BIT = 0x80000000;
const SIZE_MASK = 0x7fffffff;
/** Exact 24-bit prime integer in `f32` marking an extended parameter link in `params[12]`. */
const EXT_MAGIC_A = 16777213;
const CANONICAL_F32_NAN = 0x7fc00000;

interface LayoutHash {
  readonly hash1: number;
  readonly hash2: number;
}

const layoutHashCache = new WeakMap<ShaderDef, LayoutHash>();

function hashStringWords(text: string): Uint32Array {
  const words = new Uint32Array(Math.ceil(text.length / 2));
  for (let i = 0; i < text.length; i++) {
    const at = i >> 1;
    words[at] = (words[at] as number) | (text.charCodeAt(i) << ((i & 1) * 16));
  }
  return words;
}

function shaderLayoutHashes(shader: ShaderDef): LayoutHash {
  const cached = layoutHashCache.get(shader);
  if (cached) return cached;
  const key = `${shader.name}|${uniformSlots(shader.uniforms, shader.name)
    .map((s) => `${s.name}:${s.elementType}${s.isArray ? `[${s.length}]` : ""}`)
    .join(",")}`;
  const words = hashStringWords(key);
  const computed: LayoutHash = {
    hash1: xxHash32Words(words, 0),
    hash2: xxHash32Words(words, 1),
  };
  layoutHashCache.set(shader, computed);
  return computed;
}

function paramLinkOf(params: { get(index: number): number }): {
  readonly wordOffset: number;
  readonly token: number;
} | null {
  if (params.get(12) !== EXT_MAGIC_A) return null;
  const wordOffset = params.get(13);
  const low = params.get(14);
  const high = params.get(15);
  if (
    !Number.isInteger(wordOffset) ||
    wordOffset < 1 ||
    !Number.isInteger(low) ||
    low < 0 ||
    low > 0xffff ||
    !Number.isInteger(high) ||
    high < 0 ||
    high > 0xffff
  ) {
    return null;
  }
  const token = (low | (high << 16)) >>> 0;
  return token === 0 ? null : { wordOffset, token };
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function writeCanonicalFloat(dv: DataView, byteOffset: number, value: number): void {
  if (Number.isNaN(value)) {
    dv.setUint32(byteOffset, CANONICAL_F32_NAN, true);
  } else {
    dv.setFloat32(byteOffset, value, true);
  }
}

function matchRecord(
  bytes: Uint8Array,
  wordOffset: number,
  entity: EntityId,
  isPost: boolean,
  token: number,
): { readonly size: number; readonly hash1: number; readonly hash2: number } | null {
  const totalWords = bytes.byteLength >>> 2;
  if (wordOffset < 1 || wordOffset + RECORD_HEADER_WORDS > totalWords) return null;
  const dv = viewOf(bytes);
  const base = wordOffset * 4;
  const recEntity = dv.getUint32(base, true);
  const kindAndSize = dv.getUint32(base + 4, true);
  const recIsPost = (kindAndSize & POST_KIND_BIT) !== 0;
  const size = kindAndSize & SIZE_MASK;
  if (size <= 0 || wordOffset + RECORD_HEADER_WORDS + size > totalWords) return null;
  const recToken = dv.getUint32(base + 12, true);
  if (recEntity !== entity >>> 0 || recIsPost !== isPost || recToken !== token) return null;
  return {
    size,
    hash1: dv.getUint32(base + 8, true),
    hash2: dv.getUint32(base + 16, true),
  };
}

function isRecordLive(
  world: World,
  entity: EntityId,
  isPost: boolean,
  wordOffset: number,
  token: number,
): boolean {
  if (entity === 0 || token === 0) return false;
  const comp: AnyDataComponentDef<typeof Material.schema> = isPost
    ? (PostShader as unknown as AnyDataComponentDef<typeof Material.schema>)
    : Material;
  let hasComp = false;
  try {
    hasComp = world.has(entity, comp);
  } catch {
    return false;
  }
  if (!hasComp) return false;
  return world.read(entity, comp, ({ params }) => {
    const link = paramLinkOf(params);
    return link !== null && link.wordOffset === wordOffset && link.token === token;
  });
}

function measureLiveWords(world: World, bytes: Uint8Array): number {
  const totalWords = bytes.byteLength >>> 2;
  if (totalWords <= 1) return 1;
  const dv = viewOf(bytes);
  let liveWords = 1;
  for (let at = 1; at + RECORD_HEADER_WORDS <= totalWords;) {
    const base = at * 4;
    const entity = dv.getUint32(base, true) as EntityId;
    const kindAndSize = dv.getUint32(base + 4, true);
    const isPost = (kindAndSize & POST_KIND_BIT) !== 0;
    const size = kindAndSize & SIZE_MASK;
    if (size <= 0 || at + RECORD_HEADER_WORDS + size > totalWords) break;
    const token = dv.getUint32(base + 12, true);
    const recordWords = RECORD_HEADER_WORDS + size;
    if (isRecordLive(world, entity, isPost, at, token)) {
      liveWords += recordWords;
    }
    at += recordWords;
  }
  return liveWords;
}

function compactShaderParams(world: World): Uint8Array {
  const bytes = world.readRawResource(ShaderParamData);
  const totalWords = bytes.byteLength >>> 2;
  if (totalWords <= 1) return bytes;
  const dv = viewOf(bytes);
  let writeWord = 1;
  for (let at = 1; at + RECORD_HEADER_WORDS <= totalWords;) {
    const base = at * 4;
    const entity = dv.getUint32(base, true) as EntityId;
    const kindAndSize = dv.getUint32(base + 4, true);
    const isPost = (kindAndSize & POST_KIND_BIT) !== 0;
    const size = kindAndSize & SIZE_MASK;
    if (size <= 0 || at + RECORD_HEADER_WORDS + size > totalWords) break;
    const token = dv.getUint32(base + 12, true);
    const recordWords = RECORD_HEADER_WORDS + size;
    if (isRecordLive(world, entity, isPost, at, token)) {
      if (writeWord !== at) {
        world
          .rawResource(ShaderParamData)
          .copyWithin(writeWord * 4, at * 4, (at + recordWords) * 4);
        const comp = (isPost ? PostShader : Material) as typeof Material;
        world.mutate(entity, comp, ({ params }) => {
          params.set(13, writeWord);
        });
      }
      writeWord += recordWords;
    }
    at += recordWords;
  }
  return world.resizeRawResource(ShaderParamData, writeWord * 4);
}

function nextAllocToken(dv: DataView): number {
  const current = dv.getUint32(0, true);
  const token = current === 0 ? 1 : current;
  const next = (token + 1) >>> 0;
  dv.setUint32(0, next === 0 ? 1 : next, true);
  return token;
}

function writeRecordHeader(
  dv: DataView,
  wordOffset: number,
  entity: EntityId,
  isPost: boolean,
  size: number,
  hashes: LayoutHash,
  token: number,
): void {
  const base = wordOffset * 4;
  dv.setUint32(base, entity >>> 0, true);
  dv.setUint32(base + 4, ((isPost ? POST_KIND_BIT : 0) | size) >>> 0, true);
  dv.setUint32(base + 8, hashes.hash1, true);
  dv.setUint32(base + 12, token, true);
  dv.setUint32(base + 16, hashes.hash2, true);
}

function clearRecord(bytes: Uint8Array, wordOffset: number, size: number): void {
  const dv = viewOf(bytes);
  const base = wordOffset * 4;
  dv.setUint32(base, 0, true);
  dv.setUint32(base + 12, 0, true);
  bytes.fill(0, base + RECORD_HEADER_WORDS * 4, base + (RECORD_HEADER_WORDS + size) * 4);
}

function allocateExtendedRecord(
  world: World,
  entity: EntityId,
  isPost: boolean,
  size: number,
  hashes: LayoutHash,
): { readonly bytes: Uint8Array; readonly wordOffset: number; readonly token: number } {
  const recordBytes = (RECORD_HEADER_WORDS + size) * 4;
  let bytes = world.readRawResource(ShaderParamData);
  if (bytes.byteLength === 0) {
    if (4 + recordBytes > ShaderParamData.maxByteLength) {
      throw new Error(
        `[render] extended shader parameter Arena capacity exceeded (${4 + recordBytes} > ${ShaderParamData.maxByteLength} bytes)`,
      );
    }
    bytes = world.resizeRawResource(ShaderParamData, 4);
    viewOf(bytes).setUint32(0, 1, true);
  }

  // First try to reuse any dead record of the exact same float count so entity pooling never grows Arena usage.
  const totalWords = bytes.byteLength >>> 2;
  let dv = viewOf(bytes);
  for (let at = 1; at + RECORD_HEADER_WORDS <= totalWords;) {
    const base = at * 4;
    const recEntity = dv.getUint32(base, true) as EntityId;
    const kindAndSize = dv.getUint32(base + 4, true);
    const recIsPost = (kindAndSize & POST_KIND_BIT) !== 0;
    const recSize = kindAndSize & SIZE_MASK;
    if (recSize <= 0 || at + RECORD_HEADER_WORDS + recSize > totalWords) break;
    const recToken = dv.getUint32(base + 12, true);
    if (recSize === size && !isRecordLive(world, recEntity, recIsPost, at, recToken)) {
      bytes = world.rawResource(ShaderParamData);
      const token = nextAllocToken(dv);
      bytes.fill(0, base + RECORD_HEADER_WORDS * 4, base + (RECORD_HEADER_WORDS + size) * 4);
      writeRecordHeader(dv, at, entity, isPost, size, hashes, token);
      return { bytes, wordOffset: at, token };
    }
    at += RECORD_HEADER_WORDS + recSize;
  }

  if (bytes.byteLength + recordBytes > ShaderParamData.maxByteLength) {
    const compactedBytes = measureLiveWords(world, bytes) * 4;
    if (compactedBytes + recordBytes > ShaderParamData.maxByteLength) {
      throw new Error(
        `[render] extended shader parameter Arena capacity exceeded (${compactedBytes + recordBytes} > ${ShaderParamData.maxByteLength} bytes)`,
      );
    }
    bytes = compactShaderParams(world);
  }
  const wordOffset = bytes.byteLength >>> 2;
  bytes = world.resizeRawResource(ShaderParamData, bytes.byteLength + recordBytes);
  dv = viewOf(bytes);
  const token = nextAllocToken(dv);
  writeRecordHeader(dv, wordOffset, entity, isPost, size, hashes, token);
  return { bytes, wordOffset, token };
}

function isArrayLikeNumbers(value: unknown): value is ArrayLike<number> {
  return (
    Array.isArray(value) ||
    ArrayBuffer.isView(value) ||
    (typeof value === "object" &&
      value !== null &&
      typeof (value as { length?: unknown }).length === "number")
  );
}

function checkedSlotValue(
  shaderName: string,
  slot: UniformSlot,
  value: unknown,
): number | ArrayLike<number> {
  const { name, size, isArray, elementType, length } = slot;
  if (!isArray && elementType === "float") {
    if (typeof value !== "number") {
      throw new Error(
        `[render] shader "${shaderName}": uniform "${name}" expects a number, got ${typeof value}`,
      );
    }
    return value;
  }
  if (!isArrayLikeNumbers(value)) {
    throw new Error(
      `[render] shader "${shaderName}": uniform "${name}" expects ${size} numbers, got ${typeof value}`,
    );
  }
  if (value.length !== size) {
    const desc = isArray
      ? `${elementType}[${length}] (${size} floats)`
      : `${elementType} (${size} floats)`;
    throw new Error(
      `[render] shader "${shaderName}": uniform "${name}" expects ${desc}, got length ${value.length}`,
    );
  }
  return value;
}

function validateSlotWrite(
  shaderName: string,
  slot: UniformSlot,
  value: unknown,
): readonly number[] {
  const checked = checkedSlotValue(shaderName, slot, value);
  return typeof checked === "number" ? [checked] : Array.from(checked);
}

/** Prepare a complete set of per-instance inputs outside ECS storage. */
export function packShaderParams<U extends Uniforms>(
  shader: ShaderDef<U>,
  uniforms: { readonly [K in keyof U]: UniformValue<U[K]> },
): Float32Array {
  const params = new Float32Array(shaderParamSize(shader));
  writeShaderParamsInto(shader, uniforms, params);
  return params;
}

/** Pack into private staging storage. Publish only after every input has passed validation. */
export function writeShaderParamsInto(
  shader: ShaderDef | SurfaceProgram,
  inputs: Readonly<Record<string, unknown>>,
  target: Float32Array | Float64Array,
  previous?: Float32Array,
): void {
  const { uniforms } = shader;
  const name = shader.spatial ? shader.sourceFile : shader.name;
  if (target.length < shaderParamSize(shader))
    throw new Error(name + ": shader parameter buffer too small");
  for (const key in inputs) {
    if (Object.hasOwn(inputs, key) && !Object.hasOwn(uniforms, key))
      throw new Error(`[render] ${name}: unknown uniform "${key}"`);
  }
  if (previous) target.set(previous);
  const slots = cachedSlots(uniforms, name);
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]!;
    const value = inputs[slot.name];
    if (previous && value === undefined) continue;
    const checked = checkedSlotValue(name, slot, value);
    for (let j = 0; j < slot.size; j++) {
      const scalar = typeof checked === "number" ? checked : checked[j]!;
      if (!Number.isFinite(scalar) || !Number.isFinite(Math.fround(scalar)))
        throw new Error(`[render] ${name}: non-finite input "${slot.name}"`);
      target[slot.offset + j] = scalar;
    }
  }
}

function requireSpatialTexture(
  file: string,
  input: "map" | "detail" | "layers",
  handle?: number,
): void {
  if (handle === undefined || handle === 0)
    throw new Error(`[render] ${file}: missing ${input} texture`);
  if (!Number.isSafeInteger(handle) || handle > 0xffff_ffff)
    throw new Error(`[render] ${file}: invalid ${input} texture handle ${handle}`);
}

function validateSpatialInputs(
  shader: SurfaceProgram,
  time: number,
  map?: number,
  detail?: number,
  layers?: number,
) {
  const name = shader.sourceFile;
  if (shader.spatial.stage !== "opaque") {
    throw new Error(
      `[render] ${name}: transparent -> ${shader.spatial.stage} requires completed opaque input`,
    );
  }
  if (shader.spatial.map) requireSpatialTexture(name, "map", map);
  if (shader.spatial.detail) requireSpatialTexture(name, "detail", detail);
  if (shader.spatial.layers) requireSpatialTexture(name, "layers", layers);
  if (!Number.isFinite(time) || !Number.isFinite(Math.fround(time)))
    throw new Error(`[render] ${name}: invalid time`);
}

/** Reusable scalar and vector storage owned by one binding or retained picture. */
export class SpatialMaterialBuffer {
  readonly #shader: SurfaceProgram;
  #staging?: Float64Array;
  readonly uniforms: Record<string, number | number[]> = {};
  time = 0;
  map?: number;
  detail?: number;
  layers?: number;

  constructor(shader: SurfaceProgram) {
    this.#shader = shader;
    for (const slot of cachedSlots(shader.uniforms, shader.sourceFile)) {
      this.uniforms[slot.name] =
        slot.type === "float" ? 0 : Array.from({ length: slot.size }, () => 0);
    }
  }

  /** A retained picture owns a copy even if the same writer changes before the readback. */
  copy(values: SpatialMaterialValues) {
    this.time = values.time;
    this.map = values.map;
    this.detail = values.detail;
    this.layers = values.layers;
    for (const name in this.uniforms) {
      const value = values.uniforms[name]!;
      if (typeof value === "number") this.uniforms[name] = value;
      else {
        const vector = this.uniforms[name] as number[];
        for (let i = 0; i < vector.length; i++) vector[i] = value[i]!;
      }
    }
    return this;
  }

  /** Apply the entire sample only after validation. Preserve JS precision until device upload. */
  commit(
    inputs: Readonly<Record<string, unknown>>,
    time: number,
    map?: number,
    detail?: number,
    layers?: number,
  ) {
    const shader = this.#shader;
    validateSpatialInputs(shader, time, map, detail, layers);
    const staging = (this.#staging ??= new Float64Array(shaderParamSize(shader)));
    writeShaderParamsInto(shader, inputs, staging);
    this.time = time;
    this.map = map;
    if (shader.spatial.detail) this.detail = detail;
    if (shader.spatial.layers) this.layers = layers;
    const slots = cachedSlots(shader.uniforms, shader.sourceFile);
    for (let i = 0; i < slots.length; i++) {
      const { name, offset } = slots[i]!;
      const value = this.uniforms[name]!;
      if (typeof value === "number") this.uniforms[name] = staging[offset]!;
      else for (let j = 0; j < value.length; j++) value[j] = staging[offset + j]!;
    }
    return this;
  }
}

/** Validate and copy a one-off sample, such as a particle's material inputs. */
export function sampleSpatialMaterial(
  shader: SurfaceProgram,
  values: SpatialMaterialValues,
): SpatialMaterialValues {
  return new SpatialMaterialBuffer(shader).commit(
    values.uniforms,
    values.time,
    values.map,
    values.detail,
    values.layers,
  );
}

/**
 * Writes uniforms of a shader for an entity's `Material` or `PostShader`.
 * Shaders up to `MAX_SHADER_PARAMS` floats write directly into `component.params`;
 * larger shaders store their packed values inside the World's `ShaderParamData` Arena resource.
 */
export function setUniforms<U extends Uniforms>(
  world: World,
  entity: EntityId,
  component: typeof Material | typeof PostShader,
  shader: ShaderDef<U>,
  values: { readonly [K in keyof U]?: UniformValue<U[K]> },
): void {
  const slots = uniformSlots(shader.uniforms, shader.name);
  for (const key of Object.keys(values)) {
    if (values[key] !== undefined && !Object.hasOwn(shader.uniforms, key)) {
      throw new Error(`[render] shader "${shader.name}": unknown uniform "${key}"`);
    }
  }
  const writes: { readonly offset: number; readonly data: readonly number[] }[] = [];
  for (const slot of slots) {
    const value = values[slot.name];
    if (value === undefined) continue;
    writes.push({ offset: slot.offset, data: validateSlotWrite(shader.name, slot, value) });
  }

  const last = slots.at(-1);
  const totalSize = last ? last.offset + last.size : 0;
  const isPost = component.name === "PostShader";

  if (totalSize <= MAX_SHADER_PARAMS) {
    const hasParamStore = world.hasResource(ShaderParamData);
    world.mutate(entity, component as typeof Material, ({ params }) => {
      if (hasParamStore) {
        const link = paramLinkOf(params);
        if (link) {
          const bytes = world.readRawResource(ShaderParamData);
          const matched = matchRecord(bytes, link.wordOffset, entity, isPost, link.token);
          if (matched) {
            clearRecord(world.rawResource(ShaderParamData), link.wordOffset, matched.size);
            for (let i = 0; i < MAX_SHADER_PARAMS; i++) params.set(i, 0);
          }
        }
      }
      for (const { offset, data } of writes) {
        for (let i = 0; i < data.length; i++) params.set(offset + i, data[i] as number);
      }
    });
    return;
  }

  // Ensures the entity is alive and carries the component before touching Arena resources.
  const currentLink = world.read(entity, component as typeof Material, ({ params }) =>
    paramLinkOf(params),
  );
  if (!world.hasResource(ShaderParamData)) {
    throw new Error(
      `[render] shader "${shader.name}" needs ${totalSize} floats (> ${MAX_SHADER_PARAMS}) and requires ShaderParamData in WorldConfig.resources (registered by registerRenderComponents)`,
    );
  }

  const hashes = shaderLayoutHashes(shader);
  let bytes = world.readRawResource(ShaderParamData);
  const matched = currentLink
    ? matchRecord(bytes, currentLink.wordOffset, entity, isPost, currentLink.token)
    : null;

  let wordOffset: number;
  let token: number;
  let relink = false;
  let releasePrevious = false;

  if (
    matched &&
    currentLink &&
    matched.size === totalSize &&
    matched.hash1 === hashes.hash1 &&
    matched.hash2 === hashes.hash2
  ) {
    if (writes.length === 0) return;
    bytes = world.rawResource(ShaderParamData);
    wordOffset = currentLink.wordOffset;
    token = currentLink.token;
  } else if (matched && currentLink && matched.size === totalSize) {
    bytes = world.rawResource(ShaderParamData);
    const dv = viewOf(bytes);
    wordOffset = currentLink.wordOffset;
    token = nextAllocToken(dv);
    const payloadStart = (wordOffset + RECORD_HEADER_WORDS) * 4;
    bytes.fill(0, payloadStart, payloadStart + totalSize * 4);
    writeRecordHeader(dv, wordOffset, entity, isPost, totalSize, hashes, token);
    relink = true;
  } else {
    // Allocate-before-release: keep any previous record intact until the new record is allocated.
    const allocated = allocateExtendedRecord(world, entity, isPost, totalSize, hashes);
    bytes = allocated.bytes;
    wordOffset = allocated.wordOffset;
    token = allocated.token;
    relink = true;
    releasePrevious = Boolean(matched && currentLink);
  }

  const dv = viewOf(bytes);
  const payloadBase = (wordOffset + RECORD_HEADER_WORDS) * 4;
  for (const { offset, data } of writes) {
    for (let i = 0; i < data.length; i++) {
      writeCanonicalFloat(dv, payloadBase + (offset + i) * 4, data[i] as number);
    }
  }

  if (relink) {
    let previousWordOffset = 0;
    let previousSize = 0;
    world.mutate(entity, component as typeof Material, ({ params }) => {
      if (releasePrevious && matched) {
        const prevLink = paramLinkOf(params);
        if (prevLink && (prevLink.wordOffset !== wordOffset || prevLink.token !== token)) {
          const prevMatched = matchRecord(
            bytes,
            prevLink.wordOffset,
            entity,
            isPost,
            prevLink.token,
          );
          if (prevMatched) {
            previousWordOffset = prevLink.wordOffset;
            previousSize = prevMatched.size;
          }
        }
      }
      for (let i = 0; i < 12; i++) params.set(i, 0);
      params.set(12, EXT_MAGIC_A);
      params.set(13, wordOffset);
      params.set(14, token & 0xffff);
      params.set(15, token >>> 16);
    });
    if (previousWordOffset > 0 && previousSize > 0) {
      clearRecord(bytes, previousWordOffset, previousSize);
    }
  }
}

function copyShaderParams(
  world: World,
  entity: EntityId,
  component: typeof Material | typeof PostShader,
  shader: ShaderDef,
  totalSize: number,
  target: Float32Array,
  offset: number,
  countToRead: number,
): void {
  const isPost = component.name === "PostShader";

  if (totalSize <= MAX_SHADER_PARAMS) {
    const hasParamStore = world.hasResource(ShaderParamData);
    world.read(entity, component as typeof Material, ({ params }) => {
      if (hasParamStore) {
        const link = paramLinkOf(params);
        if (
          link &&
          matchRecord(
            world.readRawResource(ShaderParamData),
            link.wordOffset,
            entity,
            isPost,
            link.token,
          )
        ) {
          target.fill(0, offset, offset + countToRead);
          return;
        }
      }
      for (let i = 0; i < countToRead; i++) target[offset + i] = params.get(i);
    });
    return;
  }

  const link = world.read(entity, component as typeof Material, ({ params }) =>
    paramLinkOf(params),
  );
  if (!link || !world.hasResource(ShaderParamData)) {
    target.fill(0, offset, offset + totalSize);
    return;
  }
  const bytes = world.readRawResource(ShaderParamData);
  const matched = matchRecord(bytes, link.wordOffset, entity, isPost, link.token);
  const hashes = shaderLayoutHashes(shader);
  if (
    !matched ||
    matched.size !== totalSize ||
    matched.hash1 !== hashes.hash1 ||
    matched.hash2 !== hashes.hash2
  ) {
    target.fill(0, offset, offset + totalSize);
    return;
  }
  const dv = viewOf(bytes);
  const payloadBase = (link.wordOffset + RECORD_HEADER_WORDS) * 4;
  for (let i = 0; i < totalSize; i++) {
    target[offset + i] = dv.getFloat32(payloadBase + i * 4, true);
  }
}

/**
 * Reads the packed uniform floats of a shader for an entity's `Material` or `PostShader` in place into `target`
 * starting at `offset`, without allocating a buffer. Returns the number of parameter floats for `shader`.
 */
export function readShaderParamsInto(
  world: World,
  entity: EntityId,
  component: typeof Material | typeof PostShader,
  shader: ShaderDef,
  target: Float32Array,
  offset = 0,
): number {
  const totalSize = totalParamSize(shader.uniforms, shader.name);
  if (!Number.isInteger(offset) || offset < 0) {
    throw new Error(`[render] shader "${shader.name}": invalid target offset ${offset}`);
  }
  if (target.length - offset < totalSize) {
    throw new Error(
      `[render] shader "${shader.name}": target Float32Array too small (need ${totalSize} at offset ${offset}, got ${target.length})`,
    );
  }
  copyShaderParams(world, entity, component, shader, totalSize, target, offset, totalSize);
  return totalSize;
}

/**
 * Reads the packed uniform floats of a shader for an entity's `Material` or `PostShader`.
 * Always returns a fresh `Float32Array` of at least `shaderParamSize(shader)` floats.
 */
export function readShaderParams(
  world: World,
  entity: EntityId,
  component: typeof Material | typeof PostShader,
  shader: ShaderDef,
): Float32Array {
  const totalSize = totalParamSize(shader.uniforms, shader.name);
  const length = totalSize <= MAX_SHADER_PARAMS ? MAX_SHADER_PARAMS : totalSize;
  const out = new Float32Array(length);
  copyShaderParams(world, entity, component, shader, totalSize, out, 0, length);
  return out;
}

const INLINE = "inline:";

function serializeGlobalDefaults(
  defaults: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(defaults)) {
    if (value === undefined) continue;
    out[key] =
      ArrayBuffer.isView(value) && !(value instanceof DataView)
        ? Array.from(value as unknown as ArrayLike<number>)
        : value;
  }
  return out;
}

/** Handle of a shader written in code. A shader in a file is `assets.asset("shader", "glow.shader.json")`. */
export function shaderHandle(assets: Pick<AssetsApi, "byPath">, def: ShaderDef): number {
  validateShaderDef(def);
  const { name, uniforms, fragment, wgsl, globals, requiresMap, spriteBatch } = def;
  const serializedGlobals =
    globals === undefined
      ? undefined
      : {
          name: globals.name,
          uniforms: globals.uniforms,
          ...(globals.defaults !== undefined && {
            defaults: serializeGlobalDefaults(globals.defaults),
          }),
        };
  // The path carries the whole definition, so equal shaders share a handle on every machine.
  return assets.byPath(
    "shader",
    INLINE +
      JSON.stringify({
        name,
        uniforms,
        fragment,
        wgsl,
        requiresMap,
        spriteBatch,
        post: def.post,
        sourceFile: def.sourceFile,
        ...(serializedGlobals !== undefined && { globals: serializedGlobals }),
      }),
  );
}

/** For backends: the definition behind a path of asset kind `shader`. */
export function loadShader<E>(
  path: string,
  fetchText: (url: string) => Effect.Effect<string, E>,
): Effect.Effect<ShaderDef, E | Error> {
  return Effect.suspend(() => {
    const read = path.startsWith(INLINE)
      ? Effect.succeed(path.slice(INLINE.length))
      : fetchText(path);
    return read.pipe(
      Effect.flatMap((text) =>
        Effect.try({
          try: () => {
            const data: unknown = JSON.parse(text);
            const def = data as Partial<ShaderDef> | null;
            if (
              typeof def !== "object" ||
              def === null ||
              typeof def.fragment !== "string" ||
              !["string", "undefined"].includes(typeof def.wgsl) ||
              typeof def.uniforms !== "object" ||
              def.uniforms === null ||
              Array.isArray(def.uniforms)
            ) {
              throw new Error(
                'expected { "name", "uniforms": { name: type }, "fragment", "wgsl"? }',
              );
            }
            let globals: GlobalShaderParamsDef | undefined;
            if (def.globals !== undefined) {
              if (
                typeof def.globals !== "object" ||
                def.globals === null ||
                Array.isArray(def.globals)
              ) {
                throw new Error(
                  'expected "globals" to be { "name", "uniforms": { name: type }, "defaults"? }',
                );
              }
              const rawGlobals = def.globals as Partial<GlobalShaderParamsInit>;
              globals = defineGlobalShaderParams({
                name: typeof rawGlobals.name === "string" ? rawGlobals.name : "",
                uniforms: rawGlobals.uniforms as Uniforms,
                ...(rawGlobals.defaults !== undefined && { defaults: rawGlobals.defaults }),
              });
            }
            const { name = path, uniforms, fragment, wgsl, requiresMap, spriteBatch } = def;
            return defineShader({
              name,
              requiresMap,
              spriteBatch,
              ...(def.post && { post: def.post, sourceFile: def.sourceFile }),
              uniforms,
              fragment,
              ...(wgsl !== undefined && { wgsl }),
              ...(globals !== undefined && { globals }),
            });
          },
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        }),
      ),
    );
  });
}
