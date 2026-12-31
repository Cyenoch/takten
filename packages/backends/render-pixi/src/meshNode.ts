import { multiplyColors, WHITE, type Rect } from "@takten/math";
import {
  hasArrayUniforms,
  shaderParamSize,
  SmoothMesh,
  TextureWrap,
  type MeshData,
  type ShaderDef,
} from "@takten/render";
import { INSTANCE_STRIDE, type Instances } from "@takten/shapes";
import {
  Bounds,
  Buffer,
  BufferUsage,
  Geometry,
  Matrix,
  Mesh,
  MeshGeometry,
  Shader,
  State,
  Texture,
  UniformGroup,
  type Container,
} from "pixi.js";

import { ColorMesh, WRAP_CODE, writeTrimBounds } from "./batchNodes";
import { measureWith } from "./bounds";
import {
  declareCustomParams,
  declareGlobalParams,
  hasGlobalArrayUniforms,
  paramUniformName,
  paramVectorCount,
} from "./customUniforms";
import type { Drawable } from "./device";
import { createGlobalUniformGroup } from "./globalUbo";
import { programs, setTexture, textureResources } from "./programs";
import { clipHasActiveFade, UiClipMeshShader } from "./uiClipMesh";
import type { UiClipState } from "./uiSdfPipe";

export { WRAP_CODE, writeTrimBounds };

const QUAD_UVS = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
const QUAD_INDICES = new Uint32Array([0, 1, 2, 0, 2, 3]);

export function spriteQuad(texture: Texture, anchorX: number, anchorY: number): MeshData {
  const { orig, trim } = texture;
  const origW = orig.width;
  const origH = orig.height;
  const trimX = trim ? trim.x : 0;
  const trimY = trim ? trim.y : 0;
  const quadW = trim ? trim.width : origW;
  const quadH = trim ? trim.height : origH;
  const x0 = trimX - anchorX * origW;
  const y0 = trimY - anchorY * origH;
  const u0 = trim && origW > 0 ? trimX / origW : 0;
  const v0 = trim && origH > 0 ? trimY / origH : 0;
  const u1 = trim && origW > 0 ? (trimX + quadW) / origW : 1;
  const v1 = trim && origH > 0 ? (trimY + quadH) / origH : 1;
  return {
    positions: new Float32Array([x0, y0, x0 + quadW, y0, x0 + quadW, y0 + quadH, x0, y0 + quadH]),
    uvs: trim ? new Float32Array([u0, v0, u1, v0, u1, v1, u0, v1]) : QUAD_UVS,
    indices: QUAD_INDICES,
    colors: undefined,
    color: WHITE,
  };
}

/** Meshes up to this many vertices are copied into the batch; above it a draw call of their own is cheaper. */
const BATCHED_VERTICES = 512;

/** The shader of a `Material` and what it reads this frame. */
export interface CustomShader {
  readonly def: ShaderDef;
  readonly map: Texture;
  readonly params: Float32Array;
  readonly time: number;
  readonly size?: readonly [number, number];
  readonly sourceRect?: readonly [number, number, number, number];
  readonly globalGroup?: UniformGroup;
}

/** Colours are 0xRRGGBBAA integers, which lie in memory as A, B, G, R. */
const vertexShader = (instanced: boolean): string => `#version 300 es
in vec2 aPosition;
in vec2 aUV;
in vec4 aColor;
${instanced ? "in vec4 aMatrix;\nin vec2 aMove;\nin vec4 aTint;\nin vec4 aCustom;" : ""}
uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform mat3 uTransformMatrix;
uniform vec4 uWorldColorAlpha;
uniform vec4 uColor;
out vec2 vUv;
out vec4 vColor;
out vec4 custom;
out vec2 screenUv;
void main() {
  vec2 p = aPosition;
  vec4 color = aColor.abgr;
  custom = vec4(0.0);
  ${instanced ? "p = mat2(aMatrix.xy, aMatrix.zw) * p + aMove;\n  color *= aTint;\n  custom = aCustom;" : ""}
  vUv = aUV;
  vColor = vec4(color.rgb * color.a, color.a) * uColor * uWorldColorAlpha;
  p = (uProjectionMatrix * uWorldTransformMatrix * uTransformMatrix * vec3(p, 1.0)).xy;
  screenUv = vec2(p.x, p.y * sign(uProjectionMatrix[1][1])) * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

/** `custom` and `uSize` have to be declared before it. */
export const customCode = (def: ShaderDef, inline = false, instancedVectors?: number): string => `
in vec2 screenUv;
uniform sampler2D uMap;
// The map can be a region of an atlas page: 0 to 1 is the region, never its neighbours. map(fract(uv)) repeats it.
vec4 map(vec2 uv) { return texture(uMap, clamp((uMapMatrix * vec3(uv, 1.0)).xy, uMapClamp.xy, uMapClamp.zw)); }
${declareGlobalParams(def.globals)}
${declareCustomParams(def, inline, instancedVectors)}
${def.fragment}`;

export const meshSampling = (def?: ShaderDef) => `uniform sampler2D uTexture;
layout(std140) uniform meshValues {
  mat3 uTextureMatrix;
  vec4 uClampFrame;
  vec2 uWrap; // a TextureWrap per axis
  vec4 uFlash; // how much of the colour it replaces in its alpha
  vec4 ${paramUniformName(def)}[${paramVectorCount(def)}];
  vec2 uSize;
  float uTime;
  mat3 uMapMatrix;
  vec4 uMapClamp;
  vec4 uTrimBounds;
  vec4 uSourceRect;
};
${WRAP_CODE}
vec4 source(vec2 p) {
  vec2 mapped = uSourceRect.xy + p * uSourceRect.zw;
  vec2 w = wrapped(mapped);
  if (any(lessThan(w, uTrimBounds.xy)) || any(greaterThan(w, uTrimBounds.zw))) {
    return vec4(0.0);
  }
  vec2 uv = (uTextureMatrix * vec3(w, 1.0)).xy;
  return texture(uTexture, clamp(uv, uClampFrame.xy, uClampFrame.zw));
}
`;

/** `source` wraps inside the texture's part of its image, which the GPU's own wrapping cannot. */
export const meshFragment = (def?: ShaderDef): string => `#version 300 es
precision highp float;
in vec2 vUv;
in vec4 vColor;
out vec4 finalColor;
${meshSampling(def)}
${def ? `in vec4 custom;${customCode(def)}` : ""}
void main() {
  ${def && hasGlobalArrayUniforms(def.globals) ? "_taktenInitGlobals();\n  " : ""}${def && hasArrayUniforms(def) ? "_taktenInitParams();\n  " : ""}finalColor = ${def ? "effect" : "source"}(vUv) * vColor;
  finalColor.rgb = mix(finalColor.rgb, uFlash.rgb * finalColor.a, uFlash.a);
}`;

export const meshUniforms = (def?: ShaderDef) => {
  const vectors = paramVectorCount(def);
  const paramName = paramUniformName(def);
  return {
    uTextureMatrix: { value: new Matrix(), type: "mat3x3<f32>" as const },
    uClampFrame: { value: new Float32Array(4), type: "vec4<f32>" as const },
    uWrap: { value: new Float32Array(2), type: "vec2<f32>" as const },
    uFlash: { value: new Float32Array(4), type: "vec4<f32>" as const },
    [paramName]: {
      value: new Float32Array(vectors * 4),
      type: "vec4<f32>" as const,
      size: vectors,
    },
    uSize: { value: new Float32Array(2), type: "vec2<f32>" as const },
    uTime: { value: 0, type: "f32" as const },
    uMapMatrix: { value: new Matrix(), type: "mat3x3<f32>" as const },
    uMapClamp: { value: new Float32Array(4), type: "vec4<f32>" as const },
    uTrimBounds: { value: new Float32Array(4), type: "vec4<f32>" as const },
    uSourceRect: { value: new Float32Array([0, 0, 1, 1]), type: "vec4<f32>" as const },
  };
};

class MeshShader {
  readonly shader: Shader;
  private readonly group: UniformGroup;
  private readonly params: Float32Array;
  private readonly paramCount: number;

  constructor(
    instanced: boolean,
    readonly def: ShaderDef | undefined,
  ) {
    const structures = meshUniforms(def);
    this.group = new UniformGroup(structures, { ubo: true });
    this.params = (this.group.uniforms as Record<string, Float32Array>)[
      paramUniformName(def)
    ] as Float32Array;
    this.paramCount = def ? shaderParamSize(def) : 0;
    this.shader = new Shader({
      ...programs(
        `mesh${instanced ? "-instances" : ""}${def ? `-${def.name}` : ""}`,
        { vertex: vertexShader(instanced), fragment: meshFragment(def) },
        (code) => code.meshWgsl(instanced, structures, def),
      ),
      resources: {
        meshValues: this.group,
        ...textureResources("uTexture", Texture.WHITE.source),
        ...(def && textureResources("uMap", Texture.EMPTY.source)),
        ...(def?.globals && { taktenGlobals: createGlobalUniformGroup(def.globals) }),
      },
    });
  }

  /** `flash` is 0xAABBGGRR. */
  use(
    texture: Texture,
    wrapX: number,
    wrapY: number,
    flash: number,
    custom: CustomShader | undefined,
  ): void {
    const uniforms = this.group.uniforms as {
      uTextureMatrix: Matrix;
      uClampFrame: Float32Array;
      uWrap: Float32Array;
      uFlash: Float32Array;
      uSize: Float32Array;
      uTime: number;
      uMapMatrix: Matrix;
      uMapClamp: Float32Array;
      uTrimBounds: Float32Array;
      uSourceRect: Float32Array;
    };
    const { textureMatrix } = texture;
    setTexture(this.shader, "uTexture", texture.source);
    uniforms.uTextureMatrix = textureMatrix.mapCoord;
    uniforms.uClampFrame.set(textureMatrix.uClampFrame);
    uniforms.uWrap[0] = wrapX;
    uniforms.uWrap[1] = wrapY;
    for (let i = 0; i < 4; i++) uniforms.uFlash[i] = ((flash >>> (8 * i)) & 0xff) / 0xff;
    writeTrimBounds(texture, uniforms.uTrimBounds);
    const sr = custom?.sourceRect;
    uniforms.uSourceRect[0] = sr ? sr[0] : 0;
    uniforms.uSourceRect[1] = sr ? sr[1] : 0;
    uniforms.uSourceRect[2] = sr ? sr[2] : 1;
    uniforms.uSourceRect[3] = sr ? sr[3] : 1;
    if (!custom) return;
    if (custom.globalGroup && this.shader.resources.taktenGlobals !== custom.globalGroup) {
      this.shader.resources.taktenGlobals = custom.globalGroup;
    }
    setTexture(this.shader, "uMap", custom.map.source);
    uniforms.uMapMatrix = custom.map.textureMatrix.mapCoord;
    uniforms.uMapClamp.set(custom.map.textureMatrix.uClampFrame);
    this.params.fill(0);
    const count = Math.min(this.paramCount, custom.params.length, this.params.length);
    for (let i = 0; i < count; i++) this.params[i] = custom.params[i] as number;
    uniforms.uSize[0] = custom.size?.[0] ?? texture.width;
    uniforms.uSize[1] = custom.size?.[1] ?? texture.height;
    uniforms.uTime = custom.time;
  }
}

/** For `Compositor.prepare`: compiles a mesh-backed custom shader (e.g. one with uniform arrays). */
export function createMeshShaderWarmup(def: ShaderDef): {
  into(target: Texture): Drawable;
  destroy(): void;
} {
  const geometry = new Geometry({
    attributes: {
      aPosition: { buffer: new Float32Array([0, 0, 1, 0, 1, 1]), format: "float32x2" },
      aUV: { buffer: new Float32Array([0, 0, 1, 0, 1, 1]), format: "float32x2" },
      aColor: { buffer: new Uint32Array([WHITE, WHITE, WHITE]), format: "unorm8x4" },
    },
    indexBuffer: new Uint32Array([0, 1, 2]),
  });
  const meshShader = new MeshShader(false, def);
  const state = State.for2d();
  return {
    into: (target) => ({ geometry, shader: meshShader.shader, state, target }),
    destroy() {
      geometry.destroy(true);
      meshShader.shader.destroy();
    },
  };
}

/** The shader for this frame: the one from before if the material still has the same. */
function shaderFor(
  known: MeshShader | undefined,
  instanced: boolean,
  custom: CustomShader | undefined,
): MeshShader {
  if (known && known.def === custom?.def) return known;
  const next = new MeshShader(instanced, custom?.def);
  known?.shader.destroy();
  return next;
}

const colorsOf = ({ colors, positions }: MeshData): Uint32Array =>
  colors ?? new Uint32Array(positions.length / 2).fill(WHITE);

/** `tint` is 0xRRGGBB. */
function paint(target: Container, color: number, tint: number, alpha: number): void {
  const mixed = multiplyColors(color, ((tint << 8) | 0xff) >>> 0);
  target.tint = mixed >>> 8;
  target.alpha = (alpha * (mixed & 0xff)) / 0xff;
}

function reachOf(positions: Float32Array): number {
  let squared = 0;
  for (let i = 0; i < positions.length; i += 2) {
    const x = positions[i] as number;
    const y = positions[i + 1] as number;
    squared = Math.max(squared, x * x + y * y);
  }
  return Math.sqrt(squared);
}

const leavesTexture = (uvs: Float32Array): boolean => uvs.some((t) => t < -1e-4 || t > 1 + 1e-4);

/** True when UVs leave a trimmed texture's packed sub-rect (requires `uClampFrame`) or hit Pixi's `isSimple` edge case. */
function leavesTrimmedFrame(uvs: Float32Array, texture: Texture): boolean {
  const { trim, orig } = texture;
  if (!trim) return false;
  if (texture.textureMatrix.isSimple) return true;
  const u0 = orig.width > 0 ? trim.x / orig.width - 1e-4 : 0;
  const v0 = orig.height > 0 ? trim.y / orig.height - 1e-4 : 0;
  const u1 = orig.width > 0 ? (trim.x + trim.width) / orig.width + 1e-4 : 1;
  const v1 = orig.height > 0 ? (trim.y + trim.height) / orig.height + 1e-4 : 1;
  for (let i = 0; i < uvs.length; i += 2) {
    const u = uvs[i] as number;
    const v = uvs[i + 1] as number;
    if (u < u0 || u > u1 || v < v0 || v > v1) return true;
  }
  return false;
}

/** Scales closer together than this share a rim, so that a slow zoom does not move vertices every frame. */
export const rimScale = (scale: number): number => 2 ** (Math.round(Math.log2(scale) * 4) / 4);

/**
 * Draws `MeshData`. It is batched with the sprites around it unless it is large, repeats its texture or has a custom
 * shader; then it is a draw call of its own.
 */
export class MeshNode {
  readonly mesh: ColorMesh;
  private readonly geometry = new MeshGeometry({
    positions: new Float32Array(0),
    uvs: new Float32Array(0),
    indices: new Uint32Array(0),
  });
  private readonly colors = new Buffer({
    data: new Uint32Array(0),
    usage: BufferUsage.VERTEX | BufferUsage.COPY_DST,
    shrinkToFit: false,
  });
  private own: MeshShader | undefined;
  private clipShader: UiClipMeshShader | undefined;
  private uiClip: UiClipState | undefined;
  private drawTexture: Texture | undefined;
  private drawCustom: CustomShader | undefined;
  private rawWrapX = 0;
  private rawWrapY = 0;
  /** How far the mesh gets from its origin. */
  reach = 0;
  private inputs: readonly number[] | undefined;
  private data: MeshData | undefined;
  private soft: { readonly mesh: SmoothMesh; scaleX: number; scaleY: number } | undefined;
  /** What the geometry holds, and what the colour buffer of the own shader holds. */
  private shown: MeshData | undefined;
  private colored: MeshData | undefined;
  private leaves = false;

  constructor() {
    this.geometry.batchMode = "batch";
    this.geometry.addAttribute("aColor", { buffer: this.colors, format: "unorm8x4" });
    this.mesh = new ColorMesh({ geometry: this.geometry });
  }

  /** The triangles of the last `update`. */
  get shape(): MeshData | undefined {
    return this.data;
  }

  /** Builds the triangles again if `inputs` changed. Returns whether there is anything to draw. */
  update(inputs: readonly number[], build: () => MeshData | undefined): boolean {
    const last = this.inputs;
    if (last?.length === inputs.length && inputs.every((v, i) => Object.is(v, last[i])))
      return this.data !== undefined;
    const data = build();
    // Something is still loading, so the same inputs can give a mesh next time.
    this.inputs = data && [...inputs];
    this.data = data?.indices.length ? data : undefined;
    this.reach = this.data ? reachOf(this.data.positions) : 0;
    this.soft = undefined;
    return this.data !== undefined;
  }

  /** Call after writing new values into the `positions` of the mesh that `update` was given. */
  moved(): void {
    this.geometry.getBuffer("aPosition").update();
  }

  /** The same for its `colors`. */
  recolored(): void {
    this.mesh.setVertexColors(this.data?.colors);
    this.colored = undefined;
    if (this.mesh.shader && this.shown) {
      this.colored = this.shown;
      this.colors.data = colorsOf(this.shown);
      this.colors.update();
    }
    this.geometry.getBuffer("aPosition").update();
  }

  /** Attaches or clears an analytic rounded UI clip / `edgeFade` owned by this mesh. */
  setUiClip(clip: UiClipState | undefined): void {
    this.uiClip = clip;
    this.syncShader();
  }

  /**
   * Fades the outline out over one device pixel; one local unit is `scaleX` by `scaleY` of them large. Call it every
   * frame after `update`, with 0 for hard edges.
   */
  smooth(scaleX: number, scaleY: number): void {
    const { data } = this;
    if (!data) return;
    if (!(scaleX > 0 && scaleY > 0)) {
      this.soft = undefined;
      return;
    }
    const x = rimScale(scaleX);
    const y = rimScale(scaleY);
    this.soft ??= { mesh: new SmoothMesh(data), scaleX: 0, scaleY: 0 };
    if (this.soft.scaleX === x && this.soft.scaleY === y) return;
    this.soft.mesh.resize(x, y);
    this.soft.scaleX = x;
    this.soft.scaleY = y;
    if (this.shown === this.soft.mesh.data) this.moved();
  }

  get rimOutset() {
    return this.soft ? SmoothMesh.maxOutset / Math.min(this.soft.scaleX, this.soft.scaleY) : 0;
  }

  /** `texture` undefined is plain colour. The wraps are `TextureWrap`s. Call it after showing the mesh. */
  draw(
    texture: Texture | undefined,
    wrapX: number,
    wrapY: number,
    tint: number,
    alpha: number,
    custom?: CustomShader,
  ): void {
    const { mesh } = this;
    const data = this.soft?.mesh.data ?? this.data;
    // Smoothing can discard every triangle. A zero-size WebGL batch would
    // make Pixi draw the entire shared index buffer at this batch's offset.
    if (!data?.indices.length) {
      mesh.visible = false;
      return;
    }
    if (data !== this.shown) this.show(data);
    this.drawTexture = texture;
    this.drawCustom = custom;
    this.rawWrapX = wrapX;
    this.rawWrapY = wrapY;
    mesh.texture = texture ?? Texture.WHITE;
    mesh.wrapX = this.leaves ? wrapX : TextureWrap.Clamp;
    mesh.wrapY = this.leaves ? wrapY : TextureWrap.Clamp;
    paint(mesh, data.color, tint, alpha);
    this.syncShader();
  }

  private syncShader(): void {
    const data = this.shown;
    if (!data) return;
    const { mesh } = this;
    const texture = this.drawTexture;
    const image = texture ?? Texture.WHITE;
    const custom = this.drawCustom;
    const large = data.positions.length / 2 > BATCHED_VERTICES;
    const needOwn = Boolean(
      custom || large || (texture && (this.leaves || leavesTrimmedFrame(data.uvs, texture))),
    );
    const useClip = !custom && clipHasActiveFade(this.uiClip);
    if (useClip || needOwn) {
      if (this.colored !== data) {
        this.colored = data;
        this.colors.data = colorsOf(data);
        this.colors.update();
      }
    }
    const prevPipe = mesh.renderPipeId;
    const wasUnbatched = mesh.shader !== null;
    if (useClip) {
      this.clipShader ??= new UiClipMeshShader();
      const clipShader = this.clipShader;
      mesh.renderPipeId = "uiClipMesh";
      mesh.onUiClipExecute = (tick) => {
        if (this.uiClip) {
          clipShader.sync(mesh.texture, mesh.flash, this.uiClip, mesh.wrapX, mesh.wrapY, tick);
        }
      };
      mesh.shader = clipShader.shader;
      mesh.customShaderDef = undefined;
    } else if (needOwn) {
      mesh.renderPipeId = "mesh";
      mesh.onUiClipExecute = undefined;
      this.own = shaderFor(this.own, false, custom);
      this.own.use(image, this.rawWrapX, this.rawWrapY, mesh.flash, custom);
      mesh.shader = this.own.shader;
      mesh.customShaderDef = custom?.def;
    } else {
      mesh.renderPipeId = "mesh";
      mesh.onUiClipExecute = undefined;
      mesh.shader = null;
      mesh.customShaderDef = undefined;
    }
    const isUnbatched = mesh.shader !== null;
    if (wasUnbatched === isUnbatched && prevPipe !== mesh.renderPipeId && mesh.parentRenderGroup) {
      mesh.parentRenderGroup.structureDidChange = true;
    }
  }

  destroy(): void {
    this.mesh.onUiClipExecute = undefined;
    this.mesh.destroy();
    this.geometry.destroy(true);
    this.own?.shader.destroy();
    this.clipShader?.destroy();
  }

  private show(data: MeshData): void {
    const { geometry } = this;
    this.shown = data;
    geometry.positions = data.positions;
    geometry.uvs = data.uvs;
    geometry.indices = data.indices;
    this.mesh.setVertexColors(data.colors);
    this.leaves = leavesTexture(data.uvs);
  }
}

function boxAround({ positions }: MeshData, { data, count }: Instances): Rect | undefined {
  const own = new Bounds();
  own.addVertexData(positions, 0, positions.length);
  const all = new Bounds();
  const m = new Matrix();
  for (let i = 0; i < count; i++) {
    const at = i * INSTANCE_STRIDE;
    m.set(...(data.subarray(at, at + 6) as unknown as Parameters<Matrix["set"]>));
    all.addBounds(own, m);
  }
  const { x, y, width, height } = all;
  return all.isPositive ? { x, y, width, height } : undefined;
}

class InstancedMesh extends Mesh<Geometry, Shader> {
  flash = 0;
}

/** Draws one mesh at many places with a single call. */
export class InstancedMeshNode {
  mesh: InstancedMesh | undefined;
  private own: MeshShader | undefined;
  private data: MeshData | undefined;
  private instances: Instances | undefined;
  private buffer: Buffer | undefined;
  private version = -1;

  update(data: MeshData, instances: Instances): InstancedMesh {
    if (!this.mesh || this.data !== data || this.instances !== instances) {
      this.data = data;
      this.instances = instances;
      this.rebuild(data, instances);
    }
    const mesh = this.mesh as InstancedMesh;
    if (this.version !== instances.version) {
      this.version = instances.version;
      this.buffer?.update(instances.count * INSTANCE_STRIDE * 4);
      mesh.geometry.instanceCount = instances.count;
    }
    return mesh;
  }

  draw(
    texture: Texture | undefined,
    wrap: number,
    tint: number,
    alpha: number,
    custom?: CustomShader,
  ): void {
    if (!this.mesh || !this.data) return;
    const image = texture ?? Texture.WHITE;
    this.own = shaderFor(this.own, true, custom);
    this.own.use(image, wrap, wrap, this.mesh.flash, custom);
    this.mesh.shader = this.own.shader;
    this.mesh.texture = image;
    paint(this.mesh, this.data.color, tint, alpha);
  }

  destroy(): void {
    this.destroyMesh();
    this.own?.shader.destroy();
  }

  private rebuild(data: MeshData, instances: Instances): void {
    this.destroyMesh();
    const buffer = new Buffer({
      data: instances.data,
      usage: BufferUsage.VERTEX | BufferUsage.COPY_DST,
    });
    const each = { buffer, stride: INSTANCE_STRIDE * 4, instance: true };
    const geometry = new Geometry({
      attributes: {
        aPosition: { buffer: data.positions, format: "float32x2" },
        aUV: { buffer: data.uvs, format: "float32x2" },
        aColor: { buffer: colorsOf(data), format: "unorm8x4" },
        aMatrix: { ...each, format: "float32x4", offset: 0 },
        aMove: { ...each, format: "float32x2", offset: 16 },
        aTint: { ...each, format: "unorm8x4", offset: 24 },
        aCustom: { ...each, format: "float32x4", offset: 28 },
      },
      indexBuffer: data.indices,
    });
    this.buffer = buffer;
    this.version = -1;
    this.own ??= new MeshShader(true, undefined);
    this.mesh = new InstancedMesh({ geometry, shader: this.own.shader });
    measureWith(this.mesh, () => boxAround(data, instances));
  }

  private destroyMesh(): void {
    const geometry = this.mesh?.geometry;
    this.mesh?.destroy();
    geometry?.destroy(true);
    this.mesh = undefined;
  }
}
