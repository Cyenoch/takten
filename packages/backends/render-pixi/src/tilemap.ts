import { Read, type EntityId } from "@takten/ecs";
import { Assets } from "@takten/assets";
import { Time, type Plugin } from "@takten/core";
import { mat2d, type Mat2d, type Rect } from "@takten/math";
import { Render, showsLayer, type View2D } from "@takten/render";
import {
  cellRandom,
  CHUNK_SIZE,
  EMPTY,
  MAX_ANIMATION_SLOTS,
  TileLayer,
  Tilemaps,
  TRANSPOSE,
  type PresentationTileLayer,
  type TileChunk,
  type TileSet,
  type TileSource,
} from "@takten/tilemap";
import { DrawnTransforms, GlobalTransform2D, PrevGlobalTransform2D } from "@takten/transform";
import {
  BindGroup,
  Buffer,
  BufferUsage,
  color32BitToUniform,
  Container,
  Geometry,
  getAdjustedBlendModeBlend,
  Matrix,
  Mesh,
  RenderContainer,
  Shader,
  Texture,
  UniformGroup,
  type DestroyOptions,
  type InstructionSet,
  type Renderer,
  type RenderLayer,
  type TextureSource,
  type WebGPURenderer,
} from "pixi.js";

import { PixiRender, worldOf, type PixiSync, type PixiSyncContext } from "./backend";
import { boundsOf, measureWith } from "./bounds";
import { createBlendOf } from "./drawn";
import { Part } from "./drawList";
import { SURFACE_CODE } from "./lightShaders";
import { setSurface } from "./normals";
import { unitQuad } from "./pass";
import { programs, setTexture, textureResources } from "./programs";

/** Where the picture goes, its frame in texture pixels, its colour, and its flags. */
const BYTES_PER_TILE = 24;

/** Quads of neighbouring cells compute their common corners from the same whole numbers, so no gap can open. */
const vertex = (animated: boolean, surface: boolean): string => `#version 300 es
in vec2 aPosition;
in vec2 aOrigin;
in vec4 aFrame;
in vec4 aTint;
in vec4 aFlags; // transform, animation slot, 1 to close cracks
uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform mat3 uTransformMatrix;
layout(std140) uniform region {
  vec4 uRegion; // position in the texture, size of one texel
${surface ? "  vec4 uNormalRegion; // start in the normal map, size of one pixel of the picture in it\n  float uMapped;\n" : ""}};
${animated ? `layout(std140) uniform animation {\n  vec4 uAnimation[${MAX_ANIMATION_SLOTS / 2}];\n};` : ""}
out vec2 vUv;
flat out vec4 vLimits;
flat out vec4 vColor;
${surface ? "out vec2 vNormalUv;\nflat out vec4 vNormalLimits;\nflat out vec4 vAxes;" : ""}
void main() {
  int transform = int(aFlags.x + 0.5);
  bool transposed = (transform & 4) != 0;
  vec2 size = transposed ? aFrame.wz : aFrame.zw;
  vec2 flip = vec2(transform & 1, (transform >> 1) & 1);
  vec2 corner = abs(aPosition - flip);
  if (transposed) corner = corner.yx;
  vec2 at = uRegion.xy + aFrame.xy;
  ${
    animated
      ? `int slot = int(aFlags.y + 0.5);
  vec4 offsets = uAnimation[slot >> 1];
  at += (slot & 1) == 0 ? offsets.xy : offsets.zw;`
      : ""
  }
  vUv = (at + corner * aFrame.zw) * uRegion.zw;
  vLimits = vec4(at + 0.5, at + aFrame.zw - 0.5) * uRegion.zwzw;
  vColor = vec4(aTint.rgb * aTint.a, aTint.a);
  ${surface ? SURFACE_AXES : ""}
  vec3 place = uProjectionMatrix * uWorldTransformMatrix * uTransformMatrix
    * vec3(aOrigin + aPosition * size + (aPosition - 0.5) * aFlags.z / 16.0, 1.0);
  gl_Position = vec4(place.xy, 0.0, 1.0);
}`;

/** Stays half a texel inside the tile: neither filtering nor rounding may pick up the next tile of the atlas. */
const FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
flat in vec4 vLimits;
flat in vec4 vColor;
uniform sampler2D uTexture;
uniform vec4 uColor;
uniform vec4 uWorldColorAlpha;
out vec4 finalColor;
void main() {
  finalColor = texture(uTexture, clamp(vUv, vLimits.xy, vLimits.zw)) * vColor * uColor * uWorldColorAlpha;
}`;

/** The same part of the normal map, and where the axes of the picture point after `corner` undid the flips. */
const SURFACE_AXES = `
  vec2 from = at - uRegion.xy;
  vNormalUv = uNormalRegion.xy + (from + corner * aFrame.zw) * uNormalRegion.zw;
  vNormalLimits = uNormalRegion.xyxy + vec4(from + 0.5, from + aFrame.zw - 0.5) * uNormalRegion.zwzw;
  vec2 to = 1.0 - 2.0 * flip;
  mat2 turn = mat2(uTransformMatrix);
  vec2 right = turn * (transposed ? vec2(0.0, to.y) : vec2(to.x, 0.0));
  vec2 down = turn * (transposed ? vec2(to.x, 0.0) : vec2(0.0, to.y));
  vAxes = vec4(normalize(right), normalize(down));`;

/** For the normal buffer. */
const SURFACE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
in vec2 vNormalUv;
flat in vec4 vLimits;
flat in vec4 vNormalLimits;
flat in vec4 vColor;
flat in vec4 vAxes;
uniform sampler2D uTexture;
uniform sampler2D uNormalMap;
layout(std140) uniform region {
  vec4 uRegion;
  vec4 uNormalRegion;
  float uMapped;
};
uniform vec4 uColor;
uniform vec4 uWorldColorAlpha;
out vec4 finalColor;
${SURFACE_CODE}
void main() {
  float alpha = texture(uTexture, clamp(vUv, vLimits.xy, vLimits.zw)).a * vColor.a * uColor.a * uWorldColorAlpha.a;
  vec4 map = texture(uNormalMap, clamp(vNormalUv, vNormalLimits.xy, vNormalLimits.zw));
  finalColor = (uMapped < 0.5 ? FLAT : surface(map, vAxes.xy, vAxes.zw, 1.0, 0.0)) * alpha;
}`;

export const animationUniforms = () => ({
  uAnimation: {
    value: new Float32Array(MAX_ANIMATION_SLOTS * 2),
    type: "vec4<f32>" as const,
    size: MAX_ANIMATION_SLOTS / 2,
  },
});
export const regionUniforms = (region: Float32Array) => ({
  uRegion: { value: region, type: "vec4<f32>" as const },
});
export const surfaceUniforms = (region: Float32Array) => ({
  ...regionUniforms(region),
  uNormalRegion: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uMapped: { value: 0, type: "f32" as const },
});

/** Frames a chunk's buffers are kept after it left the view. */
const KEEP = 300;

/** Draws the tiles of one atlas into the normal buffer. */
interface SurfaceShaders {
  readonly still: Shader;
  readonly animated: Shader;
  readonly uniforms: { readonly uNormalRegion: Float32Array; uMapped: number };
}

/** Shaders of one atlas of a tile set. */
interface AtlasShaders {
  readonly still: Shader;
  readonly animated: Shader;
  surface: SurfaceShaders | undefined;
  /** Position in the texture, size of one texel. */
  readonly region: Float32Array;
  texture: Texture | undefined;
}

class TileSetShaders {
  private readonly animation = new UniformGroup(animationUniforms(), { ubo: true });
  private readonly atlases = new Map<number, AtlasShaders>();
  /** What `of` gave in this frame. */
  private readonly asked = new Map<number, AtlasShaders | undefined>();
  private frame = 0;
  version = 0;

  constructor(
    private readonly tileset: TileSet,
    private readonly textureOf: (path: string) => Texture | undefined,
  ) {}

  /** Call it in every frame in which a layer has this tile set. */
  begin(frame: number, seconds: number): void {
    if (this.frame === frame) return;
    this.frame = frame;
    this.asked.clear();
    if (this.tileset.animations.length === 0) return;
    this.tileset.animationOffsets(seconds, this.animation.uniforms.uAnimation as Float32Array);
  }

  usedIn(frame: number): boolean {
    return this.frame === frame;
  }

  /**
   * Undefined while the texture is loading. Ask in every frame that draws with it: a texture that nothing asks for may
   * be released, and is another object when it comes back.
   */
  of(source: TileSource): AtlasShaders | undefined {
    if (this.asked.has(source.id)) return this.asked.get(source.id);
    const texture = this.textureOf(source.texture);
    const atlas = texture && this.atlasWith(source, texture);
    this.asked.set(source.id, atlas);
    return atlas;
  }

  /** For an atlas that `of` gave in this frame. Call it in every frame that draws surfaces. */
  surfaceOf(source: TileSource): SurfaceShaders {
    const atlas = this.asked.get(source.id) as AtlasShaders;
    const texture = atlas.texture as Texture;
    atlas.surface ??= this.createSurface(atlas);
    const { still, animated, uniforms } = atlas.surface;
    const normal = source.normal === "" ? undefined : this.textureOf(source.normal);
    uniforms.uMapped = normal ? 1 : 0;
    if (normal) {
      const { x0, y0, x2, y2 } = normal.uvs;
      uniforms.uNormalRegion[0] = x0;
      uniforms.uNormalRegion[1] = y0;
      uniforms.uNormalRegion[2] = (x2 - x0) / texture.width;
      uniforms.uNormalRegion[3] = (y2 - y0) / texture.height;
    }
    const normalSource = (normal ?? Texture.EMPTY).source;
    setTexture(still, "uTexture", texture.source);
    setTexture(still, "uNormalMap", normalSource);
    setTexture(animated, "uTexture", texture.source);
    setTexture(animated, "uNormalMap", normalSource);
    return atlas.surface;
  }

  private createSurface({ region }: AtlasShaders): SurfaceShaders {
    const group = new UniformGroup(surfaceUniforms(region), { ubo: true });
    const make = (animated: boolean) =>
      new Shader({
        ...programs(
          animated ? "tile-surfaces-animated" : "tile-surfaces",
          { vertex: vertex(animated, true), fragment: SURFACE_FRAGMENT },
          (code) => code.tileWgsl(animated, true),
        ),
        resources: {
          ...textureResources("uTexture", Texture.EMPTY.source),
          ...textureResources("uNormalMap", Texture.EMPTY.source),
          region: group,
          ...(animated && { animation: this.animation }),
        },
      });
    return { still: make(false), animated: make(true), uniforms: group.uniforms };
  }

  private atlasWith(source: TileSource, texture: Texture): AtlasShaders {
    let atlas = this.atlases.get(source.id);
    if (!atlas) {
      atlas = this.createAtlas(texture);
      this.atlases.set(source.id, atlas);
    }
    if (atlas.texture !== texture) {
      const { width, height } = texture.source;
      atlas.region[0] = texture.frame.x;
      atlas.region[1] = texture.frame.y;
      atlas.region[2] = 1 / width;
      atlas.region[3] = 1 / height;
      for (const shader of [atlas.still, atlas.animated])
        setTexture(shader, "uTexture", texture.source);
      atlas.texture = texture;
      this.version++;
    }
    return atlas;
  }

  private createAtlas(texture: Texture): AtlasShaders {
    const region = new Float32Array(4);
    const group = new UniformGroup(regionUniforms(region), { ubo: true });
    const make = (animated: boolean) =>
      new Shader({
        ...programs(
          animated ? "tiles-animated" : "tiles",
          { vertex: vertex(animated, false), fragment: FRAGMENT },
          (code) => code.tileWgsl(animated, false),
        ),
        resources: {
          ...textureResources("uTexture", texture.source),
          region: group,
          ...(animated && { animation: this.animation }),
        },
      });
    return {
      still: make(false),
      animated: make(true),
      surface: undefined,
      region,
      texture: undefined,
    };
  }

  destroy(): void {
    for (const { still, animated, surface } of this.atlases.values()) {
      for (const shader of [still, animated, surface?.still, surface?.animated]) shader?.destroy();
    }
  }
}

/** The tiles of a chunk that share an atlas and a depth, back to front. */
interface Batch {
  readonly source: TileSource;
  readonly depth: number;
  animated: boolean;
  /** Places in the chunk. */
  readonly tiles: number[];
  /** Around the centres of the tiles. */
  left: number;
  right: number;
  top: number;
  bottom: number;
}

const cellX = (chunk: TileChunk, i: number): number => chunk.cx * CHUNK_SIZE + (i % CHUNK_SIZE);
const cellY = (chunk: TileChunk, i: number): number =>
  chunk.cy * CHUNK_SIZE + Math.floor(i / CHUNK_SIZE);

function tileGeometry(
  { tileset }: PresentationTileLayer,
  chunk: TileChunk,
  tiles: readonly number[],
): Geometry {
  const data = new DataView(new ArrayBuffer(tiles.length * BYTES_PER_TILE));
  const { shape, offset } = tileset.grid.def;
  // Where rows are shifted, corners lie on the sides of other squares, and rounding leaves cracks in rotated views.
  const grow = shape === "square" && offset !== undefined ? 1 : 0;
  const p = { x: 0, y: 0 };
  tiles.forEach((i, n) => {
    const cell = chunk.cells[i] as number;
    const { frame, offsetX, offsetY, tint, animation } = tileset.tile(cell);
    const transform = tileset.transformOf(cell);
    const [x, y] = [cellX(chunk, i), cellY(chunk, i)];
    tileset.grid.cellToLocal(p, x, y);
    const [width, height] =
      transform & TRANSPOSE ? [frame.height, frame.width] : [frame.width, frame.height];
    const at = n * BYTES_PER_TILE;
    data.setFloat32(at, p.x + offsetX - width / 2, true);
    data.setFloat32(at + 4, p.y + offsetY - height / 2, true);
    data.setUint16(at + 8, frame.x, true);
    data.setUint16(at + 10, frame.y, true);
    data.setUint16(at + 12, frame.width, true);
    data.setUint16(at + 14, frame.height, true);
    data.setUint32(at + 16, tint, false);
    data.setUint8(at + 20, transform);
    const phase = animation ? Math.floor(cellRandom(0, x, y) * animation.slots) : 0;
    data.setUint8(at + 21, animation ? animation.slot + phase : 0);
    data.setUint8(at + 22, grow);
  });
  const buffer = new Buffer({
    data: new Uint8Array(data.buffer),
    usage: BufferUsage.VERTEX | BufferUsage.COPY_DST,
  });
  const instanced = (
    format: "float32x2" | "uint16x4" | "unorm8x4" | "uint8x4",
    offset: number,
  ) => ({
    buffer,
    format,
    offset,
    stride: BYTES_PER_TILE,
    instance: true,
  });
  return new Geometry({
    attributes: {
      aPosition: { buffer: unitQuad(), format: "float32x2" },
      aOrigin: instanced("float32x2", 0),
      aFrame: instanced("uint16x4", 8),
      aTint: instanced("unorm8x4", 16),
      aFlags: instanced("uint8x4", 20),
    },
    topology: "triangle-strip",
    instanceCount: tiles.length,
  });
}

interface ChunkNode {
  version: number;
  seenAt: number;
  meshes: ChunkMesh[];
}

/** Tiles of one chunk that share an atlas and a depth. */
class ChunkMesh extends Mesh<Geometry, Shader> {
  /** The same tiles in the normal buffer, from when they are first drawn there. */
  surface: Mesh<Geometry, Shader> | undefined;

  constructor(
    geometry: Geometry,
    shader: Shader,
    readonly batch: Batch,
  ) {
    super({ geometry, shader });
  }

  override destroy(): void {
    const { geometry } = this;
    this.surface?.destroy();
    super.destroy();
    geometry.destroy(true);
  }
}

type TileRenderBundle = ReturnType<WebGPURenderer["encoder"]["endBundle"]>;

interface GpuBundleEncoder {
  beginBundle(label?: string): void;
  endBundle(): TileRenderBundle;
  isBundleValid(bundle: TileRenderBundle | undefined): boolean;
  executeBundle(bundle: TileRenderBundle | TileRenderBundle[]): void;
  draw(options: { geometry: Geometry; shader: Shader; state: ChunkMesh["state"] }): void;
}

const bundleGlobalUniformDesc = () => ({
  uProjectionMatrix: { value: new Matrix(), type: "mat3x3<f32>" as const },
  uWorldTransformMatrix: { value: new Matrix(), type: "mat3x3<f32>" as const },
  uWorldColorAlpha: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uResolution: { value: new Float32Array(2), type: "vec2<f32>" as const },
});

const bundleLocalUniformDesc = () => ({
  uTransformMatrix: { value: new Matrix(), type: "mat3x3<f32>" as const },
  uColor: { value: new Float32Array([1, 1, 1, 1]), type: "vec4<f32>" as const },
  uRound: { value: 0, type: "f32" as const },
});

/**
 * Depth container for static tile chunks. On WebGPU without animated tiles, records all visible
 * chunk draws once into a `GPURenderBundle` and replays via `executeBundle`, validating with
 * `isBundleValid` and invalidating on tile/chunk/camera/target/device changes. WebGL2 uses normal
 * `MeshPipe` rendering untouched.
 */
class TileDepthContainer extends Container<ChunkMesh> {
  layerAnimated = false;
  depthAnimated = false;
  bundleDirty = true;
  private bundle: TileRenderBundle | undefined;
  private bundleProxy: RenderContainer | undefined;
  private globalUniforms: UniformGroup | undefined;
  private globalBindGroup: BindGroup | undefined;
  private localUniforms: UniformGroup | undefined;
  private localBindGroup: BindGroup | undefined;
  private lastBundleMode = false;
  private readonly snap = new Float64Array(20);
  private snapWorldColor = 0;
  private snapGroupColor = 0;
  private snapRound = 0;
  private snapBlend = "";

  constructor(private readonly depth: number) {
    super({ sortableChildren: true });
  }

  setAnimated(layerAnimated: boolean, depthAnimated: boolean): void {
    if (this.layerAnimated === layerAnimated && this.depthAnimated === depthAnimated) return;
    this.layerAnimated = layerAnimated;
    this.depthAnimated = depthAnimated;
    this.invalidateBundle(true);
  }

  invalidateBundle(structureChanged = false): void {
    this.bundle = undefined;
    this.bundleDirty = true;
    if (structureChanged) {
      if (this.parentRenderGroup) this.parentRenderGroup.structureDidChange = true;
      if (this.renderGroup) this.renderGroup.structureDidChange = true;
    }
  }

  override collectRenderables(
    instructionSet: InstructionSet,
    renderer: Renderer,
    currentLayer: RenderLayer,
  ): void {
    if (
      (this.parentRenderLayer && this.parentRenderLayer !== currentLayer) ||
      this.globalDisplayStatus < 7 ||
      !this.includeInBuild
    ) {
      return;
    }
    if (this.sortableChildren) this.sortChildren();
    const useBundle = this.canUseBundle(renderer);
    if (useBundle !== this.lastBundleMode) {
      this.lastBundleMode = useBundle;
      if (!useBundle) this.bundle = undefined;
    }
    if (useBundle) {
      this.bundleProxy ??= new RenderContainer({
        label: `tile-bundle-${this.depth}`,
        render: (r) => this.renderWithBundle(r),
      });
      this.bundleProxy.visible = this.visible;
      this.bundleProxy.renderable = this.renderable;
      const customRender = (
        renderer.renderPipes as unknown as {
          customRender?: { addRenderable(c: Container, set: InstructionSet): void };
        }
      ).customRender;
      if (customRender) {
        customRender.addRenderable(this.bundleProxy, instructionSet);
        return;
      }
    }
    super.collectRenderables(instructionSet, renderer, currentLayer);
  }

  override destroy(options?: DestroyOptions): void {
    this.bundle = undefined;
    this.bundleDirty = true;
    this.bundleProxy?.destroy();
    this.bundleProxy = undefined;
    this.globalBindGroup?.destroy();
    this.globalBindGroup = undefined;
    this.localBindGroup?.destroy();
    this.localBindGroup = undefined;
    this.globalUniforms?.buffer?.destroy();
    this.globalUniforms = undefined;
    this.localUniforms?.buffer?.destroy();
    this.localUniforms = undefined;
    super.destroy(options);
  }

  private canUseBundle(renderer: Renderer): boolean {
    if (renderer.name !== "webgpu" || this.layerAnimated || this.depthAnimated) return false;
    if (this.children.length === 0) return false;
    const encoder = (renderer as unknown as { encoder?: Partial<GpuBundleEncoder> }).encoder;
    return (
      typeof encoder?.beginBundle === "function" &&
      typeof encoder?.endBundle === "function" &&
      typeof encoder?.isBundleValid === "function" &&
      typeof encoder?.executeBundle === "function"
    );
  }

  private renderWithBundle(renderer: Renderer): void {
    if (!this.visible || !this.renderable || this.alpha <= 0) return;
    let firstVisibleMesh: ChunkMesh | undefined;
    for (let i = 0; i < this.children.length; i++) {
      const mesh = this.children[i]!;
      if (mesh.visible) {
        firstVisibleMesh = mesh;
        break;
      }
    }
    if (!firstVisibleMesh) return;

    const webgpu = renderer as unknown as WebGPURenderer & {
      uid?: number;
      encoder: GpuBundleEncoder;
      ubo?: { updateUniformGroup(group: UniformGroup): void };
      _roundPixels?: number;
      gc?: { now: number };
    };
    const { encoder } = webgpu;
    const uid = webgpu.uid ?? 0;
    const colorAlpha = firstVisibleMesh.groupColorAlpha;

    let valid =
      this.bundle !== undefined &&
      !this.bundleDirty &&
      this.snapBlend === this.groupBlendMode &&
      this.hasValidGpuResources(uid) &&
      encoder.isBundleValid(this.bundle);

    if (!valid) {
      this.bundle = undefined;
      this.recordBundle(webgpu, encoder, colorAlpha);
      valid = this.bundle !== undefined && encoder.isBundleValid(this.bundle);
    } else if (!this.matchesUniforms(webgpu, colorAlpha)) {
      this.syncUniforms(webgpu, colorAlpha, true);
    }

    if (valid && this.bundle !== undefined) {
      const now = webgpu.gc?.now;
      if (now !== undefined) {
        (this.globalBindGroup as unknown as { _touch?(t: number): void } | undefined)?._touch?.(
          now,
        );
        (this.localBindGroup as unknown as { _touch?(t: number): void } | undefined)?._touch?.(now);
        for (let i = 0; i < this.children.length; i++) {
          const mesh = this.children[i]!;
          if (!mesh.visible) continue;
          const buffers = mesh.geometry?.buffers;
          if (buffers) {
            for (let b = 0; b < buffers.length; b++) {
              (buffers[b] as unknown as { _gcLastUsed: number })._gcLastUsed = now;
            }
          }
          if (mesh.shader) {
            const group2 = mesh.shader.groups[2] as unknown as
              { _touch?(t: number): void } | undefined;
            group2?._touch?.(now);
          }
        }
      }
      encoder.executeBundle(this.bundle);
    }
  }

  private recordBundle(
    webgpu: WebGPURenderer & {
      ubo?: { updateUniformGroup(group: UniformGroup): void };
      _roundPixels?: number;
    },
    encoder: GpuBundleEncoder,
    colorAlpha: number,
  ): void {
    this.ensureBindGroups();
    this.syncUniforms(webgpu, colorAlpha, false);

    let finished = false;
    encoder.beginBundle(`tile-depth-${this.depth}`);
    try {
      for (let i = 0; i < this.children.length; i++) {
        const mesh = this.children[i]!;
        if (!mesh.visible) continue;
        const shader = mesh.shader;
        if (!shader) continue;
        const texSource =
          (shader.resources["uTexture"] as TextureSource | undefined) ?? Texture.WHITE.source;
        mesh.state.blendMode = getAdjustedBlendModeBlend(this.groupBlendMode, texSource);
        shader.groups[0] = this.globalBindGroup!;
        shader.groups[1] = this.localBindGroup!;
        try {
          encoder.draw({ geometry: mesh.geometry, shader, state: mesh.state });
        } finally {
          shader.groups[0] = null as never;
          shader.groups[1] = null as never;
        }
      }
      this.bundle = encoder.endBundle();
      this.bundleDirty = false;
      finished = true;
    } finally {
      if (!finished) {
        try {
          encoder.endBundle();
        } catch {
          // Ignore secondary errors if beginBundle failed before recording.
        }
        this.bundle = undefined;
        this.bundleDirty = true;
      }
    }
  }

  private syncUniforms(
    webgpu: WebGPURenderer & {
      ubo?: { updateUniformGroup(group: UniformGroup): void };
      _roundPixels?: number;
    },
    colorAlpha: number,
    uploadToUbo: boolean,
  ): void {
    const globalData = webgpu.globalUniforms.globalUniformData;
    const pm = globalData.projectionMatrix;
    const wm = globalData.worldTransformMatrix;
    const wtx = wm.tx - globalData.offset.x;
    const wty = wm.ty - globalData.offset.y;
    const res = globalData.resolution;
    const lt = this.groupTransform;
    const round =
      (webgpu._roundPixels ?? 0) |
      ((this as unknown as { _roundPixels?: number })._roundPixels ?? 0);

    const gu = this.globalUniforms!.uniforms as {
      uProjectionMatrix: Matrix;
      uWorldTransformMatrix: Matrix;
      uWorldColorAlpha: Float32Array;
      uResolution: Float32Array;
    };
    gu.uProjectionMatrix.copyFrom(pm);
    gu.uWorldTransformMatrix.copyFrom(wm);
    gu.uWorldTransformMatrix.tx = wtx;
    gu.uWorldTransformMatrix.ty = wty;
    color32BitToUniform(globalData.worldColor, gu.uWorldColorAlpha, 0);
    gu.uResolution[0] = res[0] ?? 0;
    gu.uResolution[1] = res[1] ?? 0;
    this.globalUniforms!.update();

    const lu = this.localUniforms!.uniforms as {
      uTransformMatrix: Matrix;
      uColor: Float32Array;
      uRound: number;
    };
    lu.uTransformMatrix.copyFrom(lt);
    color32BitToUniform(colorAlpha, lu.uColor, 0);
    lu.uRound = round;
    this.localUniforms!.update();

    if (uploadToUbo) {
      webgpu.ubo?.updateUniformGroup(this.globalUniforms!);
      webgpu.ubo?.updateUniformGroup(this.localUniforms!);
    }

    this.captureSnapshot(webgpu, round, colorAlpha);
  }

  private hasValidGpuResources(rendererUid: number): boolean {
    const globalEntry = (this.globalBindGroup as unknown as { _gpuEntry?: unknown } | undefined)
      ?._gpuEntry;
    const localEntry = (this.localBindGroup as unknown as { _gpuEntry?: unknown } | undefined)
      ?._gpuEntry;
    if (globalEntry == null || localEntry == null) return false;
    for (let i = 0; i < this.children.length; i++) {
      const mesh = this.children[i]!;
      if (!mesh.visible) continue;
      const buffers = mesh.geometry?.buffers;
      if (buffers) {
        for (let b = 0; b < buffers.length; b++) {
          const gpuData = (buffers[b] as unknown as { _gpuData?: Record<number, unknown> })
            ._gpuData;
          if (!gpuData || !gpuData[rendererUid]) return false;
        }
      }
    }
    return true;
  }

  private ensureBindGroups(): void {
    if (!this.globalUniforms) {
      this.globalUniforms = new UniformGroup(bundleGlobalUniformDesc(), {
        ubo: true,
        isStatic: true,
      });
      this.globalBindGroup = new BindGroup({ 0: this.globalUniforms });
    }
    if (!this.localUniforms) {
      this.localUniforms = new UniformGroup(bundleLocalUniformDesc(), {
        ubo: true,
        isStatic: true,
      });
      this.localBindGroup = new BindGroup({ 0: this.localUniforms });
    }
  }

  private readBundleUniforms(
    webgpu: WebGPURenderer & { _roundPixels?: number },
    out: Float64Array,
  ): number {
    const globalData = webgpu.globalUniforms.globalUniformData;
    const pm = globalData.projectionMatrix;
    const wm = globalData.worldTransformMatrix;
    const res = globalData.resolution;
    const lt = this.groupTransform;
    out[0] = pm.a;
    out[1] = pm.b;
    out[2] = pm.c;
    out[3] = pm.d;
    out[4] = pm.tx;
    out[5] = pm.ty;
    out[6] = wm.a;
    out[7] = wm.b;
    out[8] = wm.c;
    out[9] = wm.d;
    out[10] = wm.tx - globalData.offset.x;
    out[11] = wm.ty - globalData.offset.y;
    out[12] = res[0] ?? 0;
    out[13] = res[1] ?? 0;
    out[14] = lt.a;
    out[15] = lt.b;
    out[16] = lt.c;
    out[17] = lt.d;
    out[18] = lt.tx;
    out[19] = lt.ty;
    return (
      (webgpu._roundPixels ?? 0) |
      ((this as unknown as { _roundPixels?: number })._roundPixels ?? 0)
    );
  }

  private matchesUniforms(
    webgpu: WebGPURenderer & { _roundPixels?: number },
    colorAlpha: number,
  ): boolean {
    const round = this.readBundleUniforms(webgpu, SNAP_SCRATCH);
    const s = this.snap;
    for (let i = 0; i < 20; i++) {
      if (s[i] !== SNAP_SCRATCH[i]) return false;
    }
    return (
      this.snapWorldColor === webgpu.globalUniforms.globalUniformData.worldColor &&
      this.snapGroupColor === colorAlpha &&
      this.snapRound === round
    );
  }

  private captureSnapshot(
    webgpu: WebGPURenderer & { _roundPixels?: number },
    round: number,
    colorAlpha: number,
  ): void {
    this.readBundleUniforms(webgpu, this.snap);
    this.snapWorldColor = webgpu.globalUniforms.globalUniformData.worldColor;
    this.snapGroupColor = colorAlpha;
    this.snapRound = round;
    this.snapBlend = this.groupBlendMode;
  }
}

/** One container per depth, so that chunks of a layer keep their order whatever is between its depths. */
interface DepthNode {
  readonly container: TileDepthContainer;
  /** What to add to the z of the layer, or the y to sort by. */
  readonly depth: number;
  /** What `container` is in the normal buffer. */
  readonly surfaces: Container;
}

class LayerNode {
  seenAt = 0;
  private readonly chunks = new Map<number, ChunkNode>();
  private readonly depths = new Map<number, DepthNode>();
  private readonly visibleScratch = new Set<TileChunk>();
  private readonly boxScratch: MutableRect = { x: 0, y: 0, width: 0, height: 0 };
  private lastShaderVersion = -1;

  constructor(
    readonly layer: PresentationTileLayer,
    private readonly shaders: TileSetShaders,
  ) {}

  /** Shows the chunks that reach into one of the boxes, which are relative to the layer. */
  show(boxes: readonly Rect[], frame: number): void {
    const { reach, grid } = this.layer.tileset;
    const beyond = Math.max(0, reach - Math.min(grid.width, grid.height) / 2);
    const visible = this.visibleScratch;
    visible.clear();
    const box = this.boxScratch;
    for (let i = 0; i < boxes.length; i++) {
      const { x, y, width, height } = boxes[i]!;
      box.x = x - beyond;
      box.y = y - beyond;
      box.width = width + 2 * beyond;
      box.height = height + 2 * beyond;
      for (const chunk of this.layer.chunksIn(box)) visible.add(chunk);
    }
    for (const chunk of visible) {
      this.showChunk(chunk, this.chunks.get(chunk.key), boxes, frame);
    }
    visible.clear();
    for (const [key, node] of this.chunks) {
      if (node.seenAt === frame) continue;
      for (const mesh of node.meshes) {
        if (mesh.visible) {
          mesh.visible = false;
          this.depths.get(mesh.batch.depth)?.container.invalidateBundle(true);
        }
      }
      if (frame - node.seenAt > KEEP) {
        this.chunks.delete(key);
        destroyMeshes(node);
      }
    }
    const shaderChanged = this.lastShaderVersion !== this.shaders.version;
    this.lastShaderVersion = this.shaders.version;
    let layerAnimated = false;
    for (const node of this.chunks.values()) {
      for (const mesh of node.meshes) {
        if (mesh.visible && mesh.batch.animated) {
          layerAnimated = true;
          break;
        }
      }
      if (layerAnimated) break;
    }
    for (const depthNode of this.depths.values()) {
      let depthAnimated = false;
      const children = depthNode.container.children;
      for (let i = 0; i < children.length; i++) {
        const mesh = children[i]!;
        if (mesh.visible && mesh.batch.animated) {
          depthAnimated = true;
          break;
        }
      }
      depthNode.container.setAnimated(layerAnimated, depthAnimated);
      if (shaderChanged) depthNode.container.invalidateBundle(false);
    }
  }

  eachDepth(visit: (node: DepthNode) => void): void {
    for (const node of this.depths.values()) {
      if (node.container.children.length > 0) visit(node);
      else {
        this.depths.delete(node.depth);
        node.container.destroy();
        node.surfaces.destroy();
      }
    }
  }

  destroy(): void {
    for (const node of this.chunks.values()) destroyMeshes(node);
    for (const { container, surfaces } of this.depths.values()) {
      container.destroy();
      surfaces.destroy();
    }
    this.chunks.clear();
    this.depths.clear();
  }

  private showChunk(
    chunk: TileChunk,
    node: ChunkNode | undefined,
    boxes: readonly Rect[],
    frame: number,
  ): void {
    let current = node;
    if (current?.version !== chunk.version) {
      const meshes = this.build(chunk);
      if (meshes) {
        if (current) {
          for (const old of current.meshes) {
            this.depths.get(old.batch.depth)?.container.invalidateBundle(true);
          }
          destroyMeshes(current);
        }
        current = { version: chunk.version, seenAt: frame, meshes };
        this.chunks.set(chunk.key, current);
        for (const m of meshes) {
          this.depths.get(m.batch.depth)?.container.invalidateBundle(true);
        }
      }
    }
    if (!current) return;
    current.seenAt = frame;
    const { reach } = this.layer.tileset;
    for (const mesh of current.meshes) {
      const { source, top, bottom } = mesh.batch;
      const inView = boxes.some((v) => top - reach < v.y + v.height && bottom + reach > v.y);
      const nextVisible = inView && this.shaders.of(source) !== undefined;
      if (mesh.visible !== nextVisible) {
        mesh.visible = nextVisible;
        this.depths.get(mesh.batch.depth)?.container.invalidateBundle(true);
      }
    }
  }

  /** Undefined while a texture is loading: the old picture stays until then. */
  private build(chunk: TileChunk): ChunkMesh[] | undefined {
    const batches = this.batch(chunk);
    const meshes: ChunkMesh[] = [];
    const atlases = batches.map((b) => this.shaders.of(b.source));
    if (atlases.includes(undefined)) return undefined;
    batches.forEach((batch, i) => {
      const { still, animated } = atlases[i] as AtlasShaders;
      const geometry = tileGeometry(this.layer, chunk, batch.tiles);
      const mesh = new ChunkMesh(geometry, batch.animated ? animated : still, batch);
      const { tint } = this.layer.source;
      mesh.tint = tint >>> 8;
      mesh.alpha = (tint & 0xff) / 255;
      // Tiles may reach into the chunk below, which is drawn later.
      mesh.zIndex = chunk.key + batch.source.id / 256;
      const { reach } = this.layer.tileset;
      const { left, right, top, bottom } = batch;
      const box = {
        x: left - reach,
        y: top - reach,
        width: right - left + 2 * reach,
        height: bottom - top + 2 * reach,
      };
      measureWith(mesh, () => box);
      this.depthOf(batch.depth).addChild(mesh);
      meshes.push(mesh);
    });
    return meshes;
  }

  private batch(chunk: TileChunk): Batch[] {
    const { tileset, source } = this.layer;
    const batches = new Map<string, Batch>();
    const p = { x: 0, y: 0 };
    chunk.cells.forEach((cell, i) => {
      if (cell === EMPTY) return;
      const tile = tileset.tile(cell);
      if (tile.source.texture === "") return;
      tileset.grid.cellToLocal(p, cellX(chunk, i), cellY(chunk, i));
      const depth = source.ySort ? p.y + tile.ySortOffset + tile.zIndex : tile.zIndex;
      const key = `${depth}/${tile.source.id}`;
      let batch = batches.get(key);
      if (!batch) {
        const box = { left: p.x, right: p.x, top: p.y, bottom: p.y };
        batch = { source: tile.source, depth, animated: false, tiles: [], ...box };
        batches.set(key, batch);
      }
      batch.animated ||= tile.animation !== undefined;
      batch.tiles.push(i);
      batch.left = Math.min(batch.left, p.x);
      batch.right = Math.max(batch.right, p.x);
      batch.top = Math.min(batch.top, p.y);
      batch.bottom = Math.max(batch.bottom, p.y);
    });
    return [...batches.values()];
  }

  private showSurface(mesh: ChunkMesh, surfaces: Container): void {
    if (mesh.visible) {
      const { still, animated } = this.shaders.surfaceOf(mesh.batch.source);
      if (!mesh.surface) {
        const shader = mesh.batch.animated ? animated : still;
        mesh.surface = new Mesh({ geometry: mesh.geometry, shader });
        mesh.surface.alpha = mesh.alpha;
        mesh.surface.zIndex = mesh.zIndex;
        surfaces.addChild(mesh.surface);
      }
    }
    if (mesh.surface) mesh.surface.visible = mesh.visible;
  }

  private depthOf(depth: number): TileDepthContainer {
    let node = this.depths.get(depth);
    if (!node) {
      const container = new TileDepthContainer(depth);
      const surfaces = new Container({ sortableChildren: true });
      measureWith(container, () =>
        around(container.children.filter((c) => c.visible).flatMap((c) => boundsOf(c) ?? [])),
      );
      setSurface(container, {
        get mapped() {
          return container.children.some((c) => c.visible && c.batch.source.normal !== "");
        },
        picture: () => {
          for (const mesh of container.children) this.showSurface(mesh, surfaces);
          return surfaces;
        },
      });
      node = { container, depth, surfaces };
      this.depths.set(depth, node);
    }
    return node.container;
  }
}

function around(boxes: readonly Rect[]): Rect | undefined {
  if (boxes.length === 0) return undefined;
  const first = boxes[0]!;
  let x = first.x;
  let y = first.y;
  let right = first.x + first.width;
  let bottom = first.y + first.height;
  for (let i = 1; i < boxes.length; i++) {
    const b = boxes[i]!;
    if (b.x < x) x = b.x;
    if (b.y < y) y = b.y;
    const r = b.x + b.width;
    const bt = b.y + b.height;
    if (r > right) right = r;
    if (bt > bottom) bottom = bt;
  }
  return { x, y, width: right - x, height: bottom - y };
}

function destroyMeshes({ meshes }: ChunkNode): void {
  for (const mesh of meshes) mesh.destroy();
}

interface MutableRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const SNAP_SCRATCH = new Float64Array(20);
const boxToLayer = mat2d.identity();
const layerInv = mat2d.identity();
const boxCorner = { x: 0, y: 0 };

/** The part of a layer that a view shows, as a box relative to the layer. */
function visibleBox(view: View2D, m: Readonly<Mat2d>, out?: MutableRect): Rect {
  mat2d.invert(boxToLayer, mat2d.multiply(boxToLayer, view.matrix, m));
  return boxAround(boxToLayer, view.viewport, out);
}

function boxAround(
  m: Readonly<Mat2d>,
  { x, y, width, height }: Rect,
  out: MutableRect = { x: 0, y: 0, width: 0, height: 0 },
): Rect {
  mat2d.transformPoint(boxCorner, m, x, y);
  let left = boxCorner.x;
  let right = boxCorner.x;
  let top = boxCorner.y;
  let bottom = boxCorner.y;
  mat2d.transformPoint(boxCorner, m, x + width, y);
  if (boxCorner.x < left) left = boxCorner.x;
  if (boxCorner.x > right) right = boxCorner.x;
  if (boxCorner.y < top) top = boxCorner.y;
  if (boxCorner.y > bottom) bottom = boxCorner.y;
  mat2d.transformPoint(boxCorner, m, x, y + height);
  if (boxCorner.x < left) left = boxCorner.x;
  if (boxCorner.x > right) right = boxCorner.x;
  if (boxCorner.y < top) top = boxCorner.y;
  if (boxCorner.y > bottom) bottom = boxCorner.y;
  mat2d.transformPoint(boxCorner, m, x + width, y + height);
  if (boxCorner.x < left) left = boxCorner.x;
  if (boxCorner.x > right) right = boxCorner.x;
  if (boxCorner.y < top) top = boxCorner.y;
  if (boxCorner.y > bottom) bottom = boxCorner.y;
  out.x = left;
  out.y = top;
  out.width = right - left;
  out.height = bottom - top;
  return out;
}

/** Mirrors every `TileLayer` into meshes, one per visible chunk, atlas and depth. */
export function createTilemapSync(context: PixiSyncContext): PixiSync {
  const { app, drawList, textureOf } = context;
  const world = worldOf(context);
  const assets = app.get(Assets);
  const render = app.get(Render);
  const tilemaps = app.get(Tilemaps);
  const layerFor =
    world === app.world
      ? (entity: EntityId) => tilemaps.tryLayer(entity)
      : (entity: EntityId) => tilemaps.tryPresentationLayer(entity);
  const q = world.query(Read(TileLayer), Read(GlobalTransform2D), Read(PrevGlobalTransform2D));
  const [t, global, prev] = q.cursors;
  const blendOf = createBlendOf(world);
  const nodes = new Map<EntityId, LayerNode>();
  const shaders = new Map<TileSet, TileSetShaders>();
  const m = mat2d.identity();
  const drawn = new DrawnTransforms(world);
  const boxPool: MutableRect[] = [];
  const boxesScratch: Rect[] = [];
  const viewsScratch: View2D[] = [];
  const screenRect: MutableRect = { x: 0, y: 0, width: 0, height: 0 };
  let frame = 0;

  const textureFor = (path: string) => textureOf(assets.byPath("texture", path));

  const shadersOf = (tileset: TileSet): TileSetShaders => {
    let known = shaders.get(tileset);
    if (!known) {
      known = new TileSetShaders(tileset, textureFor);
      shaders.set(tileset, known);
    }
    return known;
  };

  const nodeFor = (
    entity: EntityId,
    layer: PresentationTileLayer,
    set: TileSetShaders,
  ): LayerNode => {
    let node = nodes.get(entity);
    if (node?.layer !== layer) {
      node?.destroy();
      node = new LayerNode(layer, set);
      nodes.set(entity, node);
    }
    return node;
  };

  const allocBox = (at: number): MutableRect => {
    let box = boxPool[at];
    if (!box) {
      box = { x: 0, y: 0, width: 0, height: 0 };
      boxPool[at] = box;
    }
    return box;
  };

  /** Boxes of everything that shows a renderer layer this frame. */
  const boxesFor = (entity: EntityId, index: number): readonly Rect[] => {
    const at = drawList.squashed.of(entity, m);
    boxesScratch.length = 0;
    if (render.layers.defs[index]?.space === "screen") {
      const { width, height } = render.size;
      screenRect.width = width;
      screenRect.height = height;
      const screenView = render.screenLayerTransform;
      if (screenView) {
        mat2d.invert(layerInv, mat2d.multiply(layerInv, screenView, at));
      } else {
        mat2d.invert(layerInv, at);
      }
      boxesScratch.push(boxAround(layerInv, screenRect, allocBox(0)));
      return boxesScratch;
    }
    viewsScratch.length = 0;
    for (const v of render.views) {
      if (v.kind === "2d" && showsLayer(v, index)) viewsScratch.push(v);
    }
    for (const target of render.targetViews) {
      if (target.view.kind === "2d" && showsLayer(target.view, index))
        viewsScratch.push(target.view);
    }
    const seen = drawList.seenBy(entity, viewsScratch);
    for (let i = 0; i < seen.length; i++) {
      boxesScratch.push(visibleBox(seen[i] as View2D, at, allocBox(i)));
    }
    return boxesScratch;
  };

  return {
    update(alpha) {
      frame++;
      // Accumulating dt can put a frame just before a whole-millisecond tile boundary.
      const { step, dt } = world.resource(Time);
      const seconds = (step + alpha) * dt;
      for (let i = 0, n = q.count(); i < n; i++) {
        const entity = q.seek(i);
        const live = layerFor(entity);
        if (!live) continue;
        drawn.between(m, entity, prev, global, alpha);
        const { offsetX, offsetY, zIndex, visible, ySort } = live.source;
        m.tx += m.a * offsetX + m.c * offsetY;
        m.ty += m.b * offsetX + m.d * offsetY;
        const set = shadersOf(live.tileset);
        set.begin(frame, seconds);
        const node = nodeFor(entity, live, set);
        node.seenAt = frame;
        const shown = visible && t.visible && t.alpha > 0 && m.a * m.d !== m.b * m.c;
        node.show(shown ? boxesFor(entity, t.layer) : [], frame);
        node.eachDepth(({ container, depth }) => {
          const nextBlend = blendOf(entity);
          if (
            container.tint !== t.tint ||
            container.alpha !== t.alpha ||
            container.blendMode !== nextBlend
          ) {
            container.tint = t.tint;
            container.alpha = t.alpha;
            container.blendMode = nextBlend;
            container.invalidateBundle(false);
          }
          const z = zIndex + t.zIndex + (ySort ? 0 : depth);
          const line = ySort ? m.d * depth + m.ty : undefined;
          const part = Part.Tiles + depth / 2 ** 32;
          drawList.show(container, entity, t.layer, z, m, part, Infinity, line);
        });
      }
      for (const [entity, node] of nodes) {
        if (node.seenAt === frame) continue;
        nodes.delete(entity);
        node.destroy();
      }
      for (const [tileset, set] of shaders) {
        if (set.usedIn(frame)) continue;
        shaders.delete(tileset);
        set.destroy();
      }
    },
    dispose() {
      for (const node of nodes.values()) node.destroy();
      for (const s of shaders.values()) s.destroy();
      nodes.clear();
      shaders.clear();
    },
  };
}

/** Draws the layers of `tilemapPlugin()`. */
export function pixiTilemap(): Plugin {
  return {
    name: "render-pixi.tilemap",
    requires: ["render", "tilemap"],
    build(b) {
      b.startup((app) => {
        const render = app.get(Render);
        if (!(render instanceof PixiRender)) {
          throw new Error("[render-pixi] pixiTilemap() needs pixiRender() as the render backend");
        }
        render.addSync(createTilemapSync, { presentation: true });
      });
    },
  };
}
