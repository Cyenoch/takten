import {
  materialTextureKind,
  parseTexturePath,
  readMaterialTexture,
  type AssetsApi,
  type AssetStatus,
  type LoaderBinding,
  type MaterialTextureKind,
  type Preparation,
} from "@takten/assets";
import type { App } from "@takten/core";
import { Time } from "@takten/core";
import { entitySlot, isNullEntity, Read, type EntityId, type World } from "@takten/ecs";
import { logger } from "@takten/log";
import { mat2d } from "@takten/math";
import { PlatformError, type PlatformApi } from "@takten/platform";
import type { NativeHostBindings, NativeHostHandle, NativeHostPtr } from "@takten/platform/native";
import {
  BlendMode,
  DEFAULT_LAYERS,
  emptyStats,
  isTargetPath,
  loadShader,
  Material,
  PostShader,
  qualityLevel,
  readShaderParamsInto,
  RenderBase,
  shaderParamSize,
  showsLayer,
  SortOrigin,
  TextureWrap,
  trackRenderTimeline,
  worldOfCamera,
  type CanvasHandle,
  type CanvasTexture,
  type CanvasTextureOptions,
  type DrawnPart,
  type GpuBackend,
  type Layers,
  type RenderStats,
  type RenderProof,
  type ShaderDef,
  type SpatialAAPolicy,
  type SpatialRender,
  type TextureSize,
  type VariantRequest,
  type View2D,
  type View,
  type TargetView,
} from "@takten/render";
import type { CompiledPrefab, PrefabShape } from "@takten/scene/runtime";
import {
  createFlashOf,
  Flash2D,
  NineSlice,
  nineSliceMesh,
  shownRect,
  Sprite,
  tilingMesh,
  TilingSprite,
} from "@takten/sprite";
import { DrawnTransforms, GlobalTransform2D, PrevGlobalTransform2D } from "@takten/transform";
import { Deferred, Effect, type Fiber } from "effect";

import {
  BUILTIN_SHADER_ADDITIVE,
  BUILTIN_SHADER_BATCH,
  BUILTIN_SHADER_MATERIAL_ADD,
  BUILTIN_SHADER_MATERIAL_MULTIPLY,
  BUILTIN_SHADER_MATERIAL_NORMAL,
  BUILTIN_SHADER_MATERIAL_SCREEN,
  BUILTIN_SHADER_UI_SDF,
  CMD_KIND_DRAW_INDEXED,
  CMD_KIND_SET_RENDER_TARGET,
  CMD_STRIDE_WORDS,
  FIRST_CUSTOM_SHADER_ID,
  NativeBatchBuffer,
  packRgbaU32,
  SHADER_FLAG_ADDITIVE,
  SHADER_FLAG_BLEND_MULTIPLY,
  SHADER_FLAG_BLEND_SCREEN,
  SHADER_FLAG_CUSTOM_GLSL,
  SHADER_FLAG_UI_SDF,
  WHITE_TEX_ID,
} from "./batch";
import { batchWgsl } from "./batcher.wgsl";
import { buildCustomFragmentGlsl, customShaderFlagsForBlend } from "./customShader";
import {
  NativePrefabPortraitCache,
  type NativePrefabPortraitHandle,
  type PrefabPortraitOptions,
} from "./prefabPortrait";
import type { NativeSurfaceProgram } from "./spatialGpu";
import type { NativeSpatialScene } from "./spatialScene";
import { UI_SDF_WGSL } from "./uiSdf.wgsl";

const log = logger("render-native");
const utf8 = new TextEncoder();

export interface NativeRenderOptions {
  readonly layers?: Layers;
  /** Per-view filter before UI. Auto selects FXAA on low and SMAA on medium and high. */
  readonly aa?: SpatialAAPolicy;
  /** Compiled spatial shaders to prepare when opening the device. */
  readonly surfacePrograms?: readonly NativeSurfaceProgram[];
  /** Maximum logical pixel ratio cap. Default: 2. */
  readonly maxPixelRatio?: number;
  /** Called when the native host signals window close / quit on `submitFrame`. */
  readonly onQuit?: () => void;
}

/** Resolved GPU texture + normalized UV sub-rectangle (atlas-friendly, single GPU texture per page). */
export interface NativeTextureEntry {
  readonly texId: number;
  /** Bottom-up RGBA8 material textures store one image or an array of layers. */
  readonly layers?: number;
  readonly renderTarget?: true;
  /** Build-time material rasters have bottom-up rows and independent channels. */
  readonly materialKind?: MaterialTextureKind;
  /** Ordinary image uploads can share the premultiplied sprite page with spatial draws. */
  readonly premultiplied?: boolean;
  /** Logical (untrimmed) sprite width in pixels. */
  readonly width: number;
  /** Logical (untrimmed) sprite height in pixels. */
  readonly height: number;
  /** Trimmed pixel rect width inside the atlas page (equals `width` when untrimmed). */
  readonly frameWidth: number;
  /** Trimmed pixel rect height inside the atlas page (equals `height` when untrimmed). */
  readonly frameHeight: number;
  /** Trimmed offset from original top-left corner in pixels (0 when untrimmed). */
  readonly trimX: number;
  readonly trimY: number;
  readonly u0: number;
  readonly v0: number;
  readonly u1: number;
  readonly v1: number;
  /** Physical atlas page dimensions in pixels (used for 0.5-texel UV clamping). */
  readonly pageWidth: number;
  readonly pageHeight: number;
  /** Non-zero when this texture was loaded from an atlas page; reference-counted on page unload. */
  readonly pageKey?: string;
}

interface PageEntry {
  readonly texId: number;
  readonly width: number;
  readonly height: number;
  refs: number;
}

export interface NativeDrawItem {
  layer: number;
  zIndex: number;
  ySort: number;
  tie: number;
  emit: (batch: NativeBatchBuffer, render: NativeRender, view: View2D | undefined) => void;
}

/** Sprites and tiles at the same depth follow entity order within their world. */
export function entityDrawOrder(entity: EntityId, isPresentation: boolean): number {
  return entitySlot(entity) + (isPresentation ? 0x100000 : 0);
}

export interface NativeContributor {
  /** Views drawing this frame, including refreshed camera targets. Screen layers draw once separately. */
  collect(
    alpha: number,
    realDt: number,
    emit: (item: NativeDrawItem) => void,
    views: readonly View[],
  ): void;
  dispose?(): void;
}

export interface NativeOffscreenPass {
  /** Emits one or more offscreen render passes into `batch`; returns number of GPU passes emitted. */
  emit(batch: NativeBatchBuffer, render: NativeRender): number;
}

interface ActiveViewPost {
  readonly shaderDef: ShaderDef;
  readonly shaderId: number;
  readonly mapHandle: number;
  readonly target: NativeTextureEntry;
}

export interface CameraOutput {
  readonly target: TargetView;
  readonly entry: NativeTextureEntry;
  /** Hide direct feedback. A shader input or a later writer is an authoring error. */
  readonly canSample: (texId: number, input?: string) => boolean;
}

interface SpriteRecord {
  entity: EntityId;
  presentation: boolean;
  submitted: boolean;
  slot: number;
  layer: number;
  zIndex: number;
  ySort: number;
  texId: number;
  u0: number;
  v0: number;
  u1: number;
  v1: number;
  tint: number;
  alpha: number;
  anchorX: number;
  anchorY: number;
  flipX: boolean;
  flipY: boolean;
  blend: number;
  flash: number;
  mA: number;
  mB: number;
  mC: number;
  mD: number;
  mTx: number;
  mTy: number;
  width: number;
  height: number;
  frameWidth: number;
  frameHeight: number;
  trimX: number;
  trimY: number;
  nineSliceLeft: number;
  nineSliceRight: number;
  nineSliceTop: number;
  nineSliceBottom: number;
  nineSliceW: number;
  nineSliceH: number;
  nineSliceScale: number;
  nineSliceFillX: number;
  nineSliceFillY: number;
  nineSliceDrawCenter: boolean;
  hasNineSlice: boolean;
}

type FrameItem = NativeDrawItem & { readonly sprite?: SpriteRecord };

/**
 * Pure-wgpu native desktop `RenderApi` implementation driven by `libtakten_native`.
 * Zero `pixi.js` and zero DOM dependencies. Renders both `app.world` and `app.presentation`,
 * supports world camera views + screen-space layers, atlas page deduplication, analytical
 * SDF UI boxes, and contributor plugins (`nativeShapes`, `nativeParticles`, `nativeTilemap`,
 * `nativeText`, `nativeUi`) — all submitted in a single `tn_submit_frame` FFI call per frame.
 */
export class NativeRender extends RenderBase {
  override get diagnosticBackend() {
    return "native" as const;
  }
  override readonly backend: GpuBackend | "none" = "webgpu";
  override readonly spatial: SpatialRender;
  override get pending(): boolean {
    return false;
  }

  readonly app: App;
  readonly host: NativeHostHandle | undefined;
  readonly bindings: NativeHostBindings;
  readonly hostPtr: NativeHostPtr;

  private readonly world: World;
  private readonly batch = new NativeBatchBuffer(1024, 128);
  private readonly textures = new Map<number, NativeTextureEntry>();
  private readonly portraitTextures = new Map<number, NativeTextureEntry>();
  private readonly pages = new Map<string, PageEntry>();
  private readonly pageInflight = new Map<string, Deferred.Deferred<PageEntry, PlatformError>>();
  private readonly contributors: NativeContributor[] = [];
  private readonly pendingOffscreenPasses: NativeOffscreenPass[] = [];
  // Canvas indices and negative output handles are stable when texture cameras skip refreshes.
  private readonly postTargets = new Map<number, NativeTextureEntry>();
  private readonly frameWorldItems: FrameItem[] = [];
  private readonly frameScreenItems: FrameItem[] = [];
  private readonly viewUboOffsets: number[] = [];
  private readonly postRtUboOffsets: number[] = [];
  private readonly postQuadUboOffsets: number[] = [];
  private readonly viewPosts: (ActiveViewPost | undefined)[] = [];

  private readonly worldSpritePool: SpriteRecord[] = [];
  private readonly presSpritePool: SpriteRecord[] = [];
  private readonly worldDrawn: DrawnTransforms;
  private readonly presDrawn: DrawnTransforms | undefined;
  private readonly scratchMat = mat2d.identity();

  private readonly whBuf = new Uint32Array(2);
  private readonly targetStorage = new Float64Array(5);
  private readonly readbackWH = new Uint32Array(2);
  private readbackBuf = new Uint8Array(0);
  private pngReadbackBuf = new Uint8Array(256 * 1024);

  private assetsApi: Pick<AssetsApi, "status"> | undefined;
  private targetTimeline?: () => boolean;
  private writing?: CameraOutput;
  private textureAssets: LoaderBinding<NativeTextureEntry> | undefined;
  private shaderAssets: LoaderBinding<ShaderDef> | undefined;
  private _prefabPortraits: NativePrefabPortraitCache | undefined;
  private readonly customShaderByDef = new WeakMap<ShaderDef, Map<number, number>>();
  private readonly customShaderIds = new Map<string, number>();
  private readonly failedShaders = new Set<string>();
  private nextCustomShaderId = FIRST_CUSTOM_SHADER_ID;
  private paramScratch = new Float32Array(256);
  private nextTexId = 2; // 0 = white 1x1, 1 = glyph atlas 2048x2048
  private shadersRegistered = false;
  private disposed = false;
  private disposing = false;
  private sortCount = 0;
  private frameSeq = 0;

  constructor(
    app: App,
    bindings: NativeHostBindings,
    hostPtr: NativeHostPtr,
    private readonly options: NativeRenderOptions = {},
    host?: NativeHostHandle,
    private readonly scene?: NativeSpatialScene,
  ) {
    super(options.layers ?? DEFAULT_LAYERS, { width: 1280, height: 720, pixelRatio: 1 });
    this.spatial = scene ?? { kind: "disabled" };
    if (scene) this.deviceQuality = "medium";
    if (options.maxPixelRatio !== undefined) this.setMaxPixelRatio(options.maxPixelRatio);
    this.app = app;
    this.world = app.world;
    this.host = host;
    this.bindings = bindings;
    this.hostPtr = hostPtr;
    this.worldDrawn = new DrawnTransforms(app.world);
    this.presDrawn = app.hasPresentation ? new DrawnTransforms(app.presentation) : undefined;
    // Register reserved 1x1 white texture metadata.
    this.textures.set(WHITE_TEX_ID, {
      texId: WHITE_TEX_ID,
      width: 1,
      height: 1,
      frameWidth: 1,
      frameHeight: 1,
      trimX: 0,
      trimY: 0,
      u0: 0,
      v0: 0,
      u1: 1,
      v1: 1,
      pageWidth: 1,
      pageHeight: 1,
    });
  }

  /** Registers a feature render contributor (shapes, particles, tilemap, text, UI). */
  addContributor(contributor: NativeContributor): () => void {
    this.contributors.push(contributor);
    return () => {
      const idx = this.contributors.indexOf(contributor);
      if (idx >= 0) this.contributors.splice(idx, 1);
    };
  }

  /** Enqueues a one-shot offscreen bake pass to run at the start of the next `frame()`. */
  enqueueOffscreenPass(pass: NativeOffscreenPass): void {
    this.pendingOffscreenPasses.push(pass);
  }

  /** Allocates a fresh offscreen GPU render-target texture (`texId >= 2`). */
  createRenderTarget(
    pixelWidth: number,
    pixelHeight: number,
    logicalWidth = pixelWidth,
    logicalHeight = pixelHeight,
  ): number {
    const texId = this.nextTexId++;
    this.ensureRenderTarget(texId, pixelWidth, pixelHeight, logicalWidth, logicalHeight);
    return texId;
  }

  /** Creates or resizes an offscreen GPU render-target texture under `texId` (`>= 2`). */
  ensureRenderTarget(
    texId: number,
    pixelWidth: number,
    pixelHeight: number,
    logicalWidth = pixelWidth,
    logicalHeight = pixelHeight,
  ): NativeTextureEntry {
    if (this.disposed) {
      throw new Error("[render-native] ensureRenderTarget: renderer is disposed");
    }
    if (!this.bindings.createRenderTarget) {
      throw new Error(
        "[render-native] native bindings do not export tn_create_render_target for offscreen RenderTarget",
      );
    }
    const pw = Math.max(1, Math.round(pixelWidth));
    const ph = Math.max(1, Math.round(pixelHeight));
    const rc = this.bindings.createRenderTarget(this.hostPtr, texId, pw, ph);
    if (rc < 0) {
      throw new Error(
        `[render-native] createRenderTarget(${texId}, ${pw}x${ph}) failed (code ${rc}): ${this.host?.lastError() ?? ""}`,
      );
    }
    const entry: NativeTextureEntry = {
      texId,
      renderTarget: true,
      premultiplied: true,
      width: logicalWidth,
      height: logicalHeight,
      frameWidth: logicalWidth,
      frameHeight: logicalHeight,
      trimX: 0,
      trimY: 0,
      u0: 0,
      v0: 0,
      u1: 1,
      v1: 1,
      pageWidth: pw,
      pageHeight: ph,
    };
    this.textures.set(texId, entry);
    return entry;
  }

  /** Registers a negative portrait texture handle so UI `Image` and `Sprite` resolve it cleanly. */
  registerPortraitTexture(handle: number, entry: NativeTextureEntry): void {
    this.portraitTextures.set(handle, entry);
  }

  /** Unregisters a negative portrait texture handle on cache eviction or disposal. */
  unregisterPortraitTexture(handle: number): void {
    this.portraitTextures.delete(handle);
  }

  /** Returns the asset loading status from the bound `AssetsApi`, if any. */
  getAssetStatus(handle: number): AssetStatus | undefined {
    return this.assetsApi?.status(handle);
  }

  get prefabPortraitCache(): NativePrefabPortraitCache {
    this._prefabPortraits ??= new NativePrefabPortraitCache(this);
    return this._prefabPortraits;
  }

  /** Renders or acquires a ref-counted offscreen portrait texture for a compiled prefab. */
  acquirePrefabPortrait<TShape = PrefabShape>(
    options: PrefabPortraitOptions<TShape>,
  ): NativePrefabPortraitHandle {
    return this.prefabPortraitCache.acquire(options);
  }

  /** Convenience alias for `acquirePrefabPortrait`. */
  renderPrefabPortrait<TShape = PrefabShape>(
    options: PrefabPortraitOptions<TShape>,
  ): NativePrefabPortraitHandle {
    return this.prefabPortraitCache.acquire(options);
  }

  invalidatePrefabPortrait(keyOrHandle: string | number): boolean {
    if (!this._prefabPortraits) return false;
    return typeof keyOrHandle === "number"
      ? this._prefabPortraits.invalidateHandle(keyOrHandle)
      : this._prefabPortraits.invalidate(keyOrHandle);
  }

  invalidatePrefabPortraitsFor(prefabOrFile: string | CompiledPrefab): number {
    return this._prefabPortraits?.invalidateByPrefab(prefabOrFile) ?? 0;
  }

  /** Registers built-in WGSL sprite/mesh/additive/UI-SDF pipelines with `libtakten_native`. */
  registerBuiltinShaders(): void {
    if (this.shadersRegistered || this.disposed) return;
    const batchSrc = utf8.encode(batchWgsl(1, false, false));
    const rc1 = this.bindings.registerShader(this.hostPtr, BUILTIN_SHADER_BATCH, batchSrc, 0);
    if (rc1 < 0) {
      throw new Error(`[render-native] failed to register batch shader (code ${rc1})`);
    }
    const addSrc = utf8.encode(batchWgsl(1, false, true));
    const rc2 = this.bindings.registerShader(
      this.hostPtr,
      BUILTIN_SHADER_ADDITIVE,
      addSrc,
      SHADER_FLAG_ADDITIVE,
    );
    if (rc2 < 0) {
      throw new Error(`[render-native] failed to register additive shader (code ${rc2})`);
    }
    const sdfSrc = utf8.encode(UI_SDF_WGSL);
    const rc3 = this.bindings.registerShader(
      this.hostPtr,
      BUILTIN_SHADER_UI_SDF,
      sdfSrc,
      SHADER_FLAG_UI_SDF,
    );
    if (rc3 < 0) {
      throw new Error(`[render-native] failed to register UI SDF shader (code ${rc3})`);
    }
    const matGlsl = utf8.encode(buildCustomFragmentGlsl(undefined));
    const matVariants: readonly (readonly [number, number])[] = [
      [BUILTIN_SHADER_MATERIAL_NORMAL, SHADER_FLAG_CUSTOM_GLSL],
      [BUILTIN_SHADER_MATERIAL_ADD, SHADER_FLAG_CUSTOM_GLSL | SHADER_FLAG_ADDITIVE],
      [BUILTIN_SHADER_MATERIAL_MULTIPLY, SHADER_FLAG_CUSTOM_GLSL | SHADER_FLAG_BLEND_MULTIPLY],
      [BUILTIN_SHADER_MATERIAL_SCREEN, SHADER_FLAG_CUSTOM_GLSL | SHADER_FLAG_BLEND_SCREEN],
    ];
    for (const [id, flags] of matVariants) {
      const rc = this.bindings.registerShader(this.hostPtr, id, matGlsl, flags);
      if (rc < 0) {
        throw new Error(
          `[render-native] failed to register material shader ${id} (code ${rc}): ${this.host?.lastError() ?? ""}`,
        );
      }
    }
    this.shadersRegistered = true;
  }

  /** Returns the built-in material shader ID for the given `BlendMode`. */
  builtinMaterialShader(blend: number): number {
    switch (blend) {
      case BlendMode.Add:
        return BUILTIN_SHADER_MATERIAL_ADD;
      case BlendMode.Multiply:
        return BUILTIN_SHADER_MATERIAL_MULTIPLY;
      case BlendMode.Screen:
        return BUILTIN_SHADER_MATERIAL_SCREEN;
      default:
        return BUILTIN_SHADER_MATERIAL_NORMAL;
    }
  }

  /** Resolves a `Material.shader` asset handle to its `ShaderDef`. */
  resolveShader(handle: number): ShaderDef | undefined {
    if (handle === 0) return undefined;
    return this.shaderAssets?.get(handle);
  }

  /** Lazily compiles and caches a `ShaderDef` + `BlendMode` pipeline in `libtakten_native`. */
  compileCustomShader(def: ShaderDef, blend: number): number {
    if (this.disposed) return 0;
    const byBlend = this.customShaderByDef.get(def);
    const fastHit = byBlend?.get(blend);
    if (fastHit !== undefined) return fastHit;

    const glsl = buildCustomFragmentGlsl(def);
    const key = `${blend}\0${glsl}`;
    const existing = this.customShaderIds.get(key);
    if (existing !== undefined) {
      let map = byBlend;
      if (!map) {
        map = new Map();
        this.customShaderByDef.set(def, map);
      }
      map.set(blend, existing);
      return existing;
    }
    if (this.failedShaders.has(key)) return 0;

    if (!this.shadersRegistered) this.registerBuiltinShaders();
    const id = this.nextCustomShaderId++;
    const flags = customShaderFlagsForBlend(blend);
    const rc = this.bindings.registerShader(this.hostPtr, id, utf8.encode(glsl), flags);
    if (rc < 0) {
      this.failedShaders.add(key);
      log.error("custom shader compilation failed", {
        shader: def.name,
        blend,
        code: rc,
        error: this.host?.lastError() ?? "",
      });
      return 0;
    }
    this.customShaderIds.set(key, id);
    let map = byBlend;
    if (!map) {
      map = new Map();
      this.customShaderByDef.set(def, map);
    }
    map.set(blend, id);
    return id;
  }

  /** Pushes `CustomValues` uniform block and binds it for a custom-shader or material draw. */
  bindCustomMaterial(
    batch: NativeBatchBuffer,
    tex: NativeTextureEntry | undefined,
    mapTex: NativeTextureEntry | undefined,
    wrapX: number,
    wrapY: number,
    flashRgba: number,
    sizeW: number,
    sizeH: number,
    time: number,
    params?: Float32Array,
    paramCount = 0,
    clampEdge = false,
  ): void {
    const t = tex ?? this.textures.get(WHITE_TEX_ID)!;
    const m = mapTex ?? this.textures.get(WHITE_TEX_ID)!;
    const offset = this.writeCustomUniforms(
      batch,
      t,
      m,
      wrapX,
      wrapY,
      flashRgba,
      sizeW,
      sizeH,
      time,
      params,
      paramCount,
      clampEdge,
    );
    batch.setCustom(offset, m.texId);
  }

  private writeCustomUniforms(
    batch: NativeBatchBuffer,
    t: NativeTextureEntry,
    m: NativeTextureEntry,
    wrapX: number,
    wrapY: number,
    flashRgba: number,
    sizeW: number,
    sizeH: number,
    time: number,
    params: Float32Array | undefined,
    paramCount: number,
    clampEdge: boolean,
  ): number {
    const tHalfU = t.pageWidth > 1 ? 0.5 / t.pageWidth : 0;
    const tHalfV = t.pageHeight > 1 ? 0.5 / t.pageHeight : 0;
    const mHalfU = m.pageWidth > 1 ? 0.5 / m.pageWidth : 0;
    const mHalfV = m.pageHeight > 1 ? 0.5 / m.pageHeight : 0;
    const trimU0 = t.width > 0 ? t.trimX / t.width : 0;
    const trimV0 = t.height > 0 ? t.trimY / t.height : 0;
    const trimU1 = t.width > 0 ? (t.trimX + t.frameWidth) / t.width : 1;
    const trimV1 = t.height > 0 ? (t.trimY + t.frameHeight) / t.height : 1;
    const flashR = ((flashRgba >>> 24) & 0xff) / 255;
    const flashG = ((flashRgba >>> 16) & 0xff) / 255;
    const flashB = ((flashRgba >>> 8) & 0xff) / 255;
    const flashA = (flashRgba & 0xff) / 255;

    return batch.pushCustomUniforms(
      t.u0,
      t.v0,
      t.u1,
      t.v1,
      Math.min(t.u1, t.u0 + tHalfU),
      Math.min(t.v1, t.v0 + tHalfV),
      Math.max(t.u0, t.u1 - tHalfU),
      Math.max(t.v0, t.v1 - tHalfV),
      m.u0,
      m.v0,
      m.u1,
      m.v1,
      Math.min(m.u1, m.u0 + mHalfU),
      Math.min(m.v1, m.v0 + mHalfV),
      Math.max(m.u0, m.u1 - mHalfU),
      Math.max(m.v0, m.v1 - mHalfV),
      trimU0,
      trimV0,
      trimU1,
      trimV1,
      flashR,
      flashG,
      flashB,
      flashA,
      sizeW,
      sizeH,
      time,
      wrapX,
      wrapY,
      params,
      paramCount,
      clampEdge,
    );
  }

  writePostUniforms(
    batch: NativeBatchBuffer,
    view: View,
    shader: ShaderDef,
    mapHandle: number,
    time: number,
    source?: NativeTextureEntry,
  ) {
    const world = worldOfCamera(view, this.world);
    const inputs = this.scene?.materials.postInputs(world, view.camera);
    const needed = shaderParamSize(shader);
    if (needed > this.paramScratch.length) {
      this.paramScratch = new Float32Array(Math.max(needed, this.paramScratch.length * 2));
    }
    const count =
      inputs?.length ??
      readShaderParamsInto(world, view.camera, PostShader, shader, this.paramScratch);
    const white = this.textures.get(WHITE_TEX_ID)!;
    const map = this.resolveTexture(mapHandle, "PostShader.map") ?? white;
    const offset = this.writeCustomUniforms(
      batch,
      source ?? white,
      map,
      TextureWrap.Clamp,
      TextureWrap.Clamp,
      0,
      view.viewport.width,
      view.viewport.height,
      time,
      inputs ?? this.paramScratch,
      count,
      true,
    );
    return { offset, map: map.texId };
  }

  /** Regular RGBA8 pages are premultiplied. Material textures retain the authored channels. */
  uploadTexture(
    handle: number,
    rgba: Uint8Array,
    width: number,
    height: number,
    linear = true,
    material?: { readonly kind: MaterialTextureKind; readonly layers: number },
  ): void {
    if (this.disposing || this.disposed) {
      throw new Error("[render-native] uploadTexture: renderer is disposed");
    }
    const rc = this.bindings.uploadTexture(
      this.hostPtr,
      handle,
      rgba,
      width,
      height,
      linear,
      material,
    );
    if (rc < 0) {
      throw new Error(
        `[render-native] uploadTexture(${handle}, ${width}x${height}) failed (code ${rc})`,
      );
    }
    this.textures.set(handle, {
      texId: handle,
      layers: material?.layers,
      premultiplied: !material,
      materialKind: material?.kind,
      width,
      height,
      frameWidth: width,
      frameHeight: height,
      trimX: 0,
      trimY: 0,
      u0: 0,
      v0: 0,
      u1: 1,
      v1: 1,
      pageWidth: width,
      pageHeight: height,
    });
  }

  /** Allocates a new GPU texture handle from raw straight RGBA8 pixels (premultiplies before upload). */
  uploadStraightRgba(rgba: Uint8Array, width: number, height: number, linear = true): number {
    const premul = new Uint8Array(rgba.byteLength);
    for (let i = 0; i < rgba.byteLength; i += 4) {
      const a = rgba[i + 3]!;
      if (a === 255) {
        premul[i] = rgba[i]!;
        premul[i + 1] = rgba[i + 1]!;
        premul[i + 2] = rgba[i + 2]!;
        premul[i + 3] = 255;
      } else if (a > 0) {
        premul[i] = ((rgba[i]! * a + 127) / 255) | 0;
        premul[i + 1] = ((rgba[i + 1]! * a + 127) / 255) | 0;
        premul[i + 2] = ((rgba[i + 2]! * a + 127) / 255) | 0;
        premul[i + 3] = a;
      }
    }
    const id = this.nextTexId++;
    this.uploadTexture(id, premul, width, height, linear);
    return id;
  }

  destroyTexture(handle: number): void {
    if (!this.textures.delete(handle)) return;
    if (handle >= 2 && !this.disposed) {
      this.bindings.destroyTexture(this.hostPtr, handle);
    }
  }

  /** Resolves an asset handle, negative portrait handle, or direct texture ID to its GPU texture. */
  resolveTexture(
    handle: number,
    input?: "Material.map" | "PostShader.map",
  ): NativeTextureEntry | undefined {
    if (handle === 0) return undefined;
    if (handle < 0) return this.portraitTextures.get(handle);
    const entry = this.spatialImage(handle) ?? this.textures.get(handle);
    if (entry?.renderTarget && this.writing && !this.writing.canSample(entry.texId, input)) return;
    return entry;
  }

  /** Asset handles and transient device IDs occupy overlapping number ranges. */
  spatialImage(handle: number): NativeTextureEntry | undefined {
    const entry = handle ? this.textureAssets?.get(handle) : undefined;
    // The loader owns the ID. A resize replaces its GPU allocation and dimensions.
    return entry?.renderTarget ? this.textures.get(entry.texId) : entry;
  }

  spatialTexture(handle: number): number {
    return this.spatialImage(handle)?.texId ?? 0;
  }

  /**
   * Binds the `"texture"` asset loader so `Assets` handles decode PNG/WebP/JPEG directly
   * in Rust (`tn_upload_image_bytes`), deduplicating shared atlas pages into single GPU
   * textures with normalized UV sub-rectangles for optimal draw-call batching.
   */
  bindAssets(
    assets: AssetsApi,
    platform: Pick<PlatformApi, "loadImage" | "texturePath" | "fetchText" | "fetchBytes">,
    runPageFiber?: <A, E>(
      key: string,
      effect: Effect.Effect<A, E>,
      options?: { readonly onlyIfMissing?: boolean },
    ) => Fiber.Fiber<A, E>,
  ): void {
    this.assetsApi = assets;
    this.shaderAssets = assets.setLoader<ShaderDef, unknown>("shader", {
      load: (path) => loadShader(path, (url) => platform.fetchText(url)),
      unload: () => {},
    });

    const isDisposed = () => this.disposed || this.disposing;
    const allocTexId = () => this.nextTexId++;
    const { bindings, hostPtr, host, pages, pageInflight, textures, whBuf } = this;
    const loadAndUploadPage = (
      pageKey: string,
      fetchUrl: string,
      linear: boolean,
      premultiply: boolean,
    ): Effect.Effect<PageEntry, PlatformError> =>
      Effect.gen(function* () {
        if (isDisposed()) {
          return yield* new PlatformError({
            detail: `[render-native] cannot load "${fetchUrl}": renderer is disposed`,
          });
        }
        const loaded = yield* platform.loadImage(fetchUrl).pipe(
          Effect.mapError((cause) =>
            cause instanceof PlatformError
              ? cause
              : new PlatformError({
                  detail: `[render-native] loadImage("${fetchUrl}") failed: ${cause instanceof Error ? cause.message : String(cause)}`,
                  cause,
                }),
          ),
        );
        if (isDisposed()) {
          return yield* new PlatformError({
            detail: `[render-native] aborted upload of "${fetchUrl}": renderer was disposed`,
          });
        }
        const bytes = loaded.source as unknown as Uint8Array;
        if (!(bytes instanceof Uint8Array)) {
          return yield* new PlatformError({
            detail: `[render-native] expected Uint8Array bytes from loadImage("${fetchUrl}")`,
          });
        }
        if (!bindings.uploadImageBytes) {
          return yield* new PlatformError({
            detail: `[render-native] native bindings do not export uploadImageBytes for "${fetchUrl}"`,
          });
        }
        const texId = allocTexId();
        const rc = bindings.uploadImageBytes(
          hostPtr,
          texId,
          bytes,
          linear,
          premultiply,
          0,
          0,
          0,
          0,
          whBuf,
        );
        if (rc < 0) {
          return yield* new PlatformError({
            detail: `[render-native] failed to decode/upload "${fetchUrl}": ${host?.lastError() || `code ${rc}`}`,
          });
        }
        const width = whBuf[0]!;
        const height = whBuf[1]!;
        const entry: PageEntry = { texId, width, height, refs: 0 };
        textures.set(texId, {
          texId,
          width,
          height,
          frameWidth: width,
          frameHeight: height,
          trimX: 0,
          trimY: 0,
          u0: 0,
          v0: 0,
          u1: 1,
          v1: 1,
          pageWidth: width,
          pageHeight: height,
        });
        pages.set(pageKey, entry);
        return entry;
      });

    const acquirePage = (
      pageKey: string,
      fetchUrl: string,
      linear: boolean,
      premultiply: boolean,
    ): Effect.Effect<PageEntry, PlatformError> =>
      Effect.gen(function* () {
        if (isDisposed()) {
          return yield* new PlatformError({
            detail: `[render-native] cannot load "${fetchUrl}": renderer is disposed`,
          });
        }
        const existing = pages.get(pageKey);
        if (existing) {
          existing.refs += 1;
          return existing;
        }
        let deferred = pageInflight.get(pageKey);
        let owner = false;
        if (!deferred) {
          deferred = Deferred.makeUnsafe<PageEntry, PlatformError>();
          pageInflight.set(pageKey, deferred);
          owner = true;
          if (runPageFiber) {
            const targetDeferred = deferred;
            runPageFiber(
              pageKey,
              loadAndUploadPage(pageKey, fetchUrl, linear, premultiply).pipe(
                Effect.onExit((exit) =>
                  Effect.gen(function* () {
                    if (pageInflight.get(pageKey) === targetDeferred) {
                      pageInflight.delete(pageKey);
                    }
                    yield* Deferred.done(targetDeferred, exit);
                  }),
                ),
              ),
              { onlyIfMissing: true },
            );
          }
        }

        let entry: PageEntry;
        if (owner && !runPageFiber) {
          const targetDeferred = deferred;
          entry = yield* loadAndUploadPage(pageKey, fetchUrl, linear, premultiply).pipe(
            Effect.onExit((exit) =>
              Effect.gen(function* () {
                if (pageInflight.get(pageKey) === targetDeferred) {
                  pageInflight.delete(pageKey);
                }
                yield* Deferred.done(targetDeferred, exit);
              }),
            ),
          );
        } else {
          entry = yield* Deferred.await(deferred);
        }
        if (isDisposed()) {
          return yield* new PlatformError({
            detail: `[render-native] aborted load of "${fetchUrl}": renderer was disposed`,
          });
        }
        entry.refs += 1;
        return entry;
      });

    const releasePage = (pageKey: string) => {
      const page = this.pages.get(pageKey);
      if (!page) return;
      page.refs -= 1;
      if (page.refs <= 0) {
        this.pages.delete(pageKey);
        this.destroyTexture(page.texId);
      }
    };

    this.textureAssets = assets.setLoader<NativeTextureEntry, unknown>("texture", {
      load: (path) =>
        Effect.gen({ self: this }, function* () {
          const resolved = isTargetPath(path) ? path : (platform.texturePath?.(path) ?? path);
          const parsed = parseTexturePath(resolved);
          const rect =
            parsed.region ?? (resolved !== path ? parseTexturePath(path).region : undefined);
          if (isTargetPath(parsed.url)) {
            return yield* Effect.try({
              try: () => {
                if (rect) throw new Error("a camera target cannot be an atlas region");
                return this.ensureRenderTarget(allocTexId(), 1, 1);
              },
              catch: (cause) =>
                new PlatformError({
                  detail: `[render-native] camera target "${path}": ${String(cause)}`,
                  cause,
                }),
            });
          }
          const kind = materialTextureKind(parsed.url);
          if (kind) {
            const bytes = yield* platform.fetchBytes(parsed.url);
            return yield* Effect.try({
              try: () => {
                const { data, width, height, layers } = readMaterialTexture(bytes, kind);
                const texId = allocTexId();
                this.uploadTexture(texId, data, width, height, true, { kind, layers });
                return textures.get(texId)!;
              },
              catch: (cause) =>
                new PlatformError({
                  detail: `[render-native] material texture "${path}": ${String(cause)}`,
                  cause,
                }),
            });
          }
          const { fetchUrl, premultiply } = splitTextureAlphaQuery(parsed.url);
          const linear = true;
          const pageKey = `${linear ? "L" : "N"}:${premultiply ? "P" : "S"}:${fetchUrl}`;
          const page = yield* acquirePage(pageKey, fetchUrl, linear, premultiply);
          if (!rect) {
            return {
              texId: page.texId,
              premultiplied: premultiply,
              width: page.width,
              height: page.height,
              frameWidth: page.width,
              frameHeight: page.height,
              trimX: 0,
              trimY: 0,
              u0: 0,
              v0: 0,
              u1: 1,
              v1: 1,
              pageWidth: page.width,
              pageHeight: page.height,
              pageKey,
            };
          }
          const fw = Math.min(rect.width, Math.max(0, page.width - rect.x));
          const fh = Math.min(rect.height, Math.max(0, page.height - rect.y));
          const origW = rect.origWidth ?? fw;
          const origH = rect.origHeight ?? fh;
          const trimX = rect.trimX ?? 0;
          const trimY = rect.trimY ?? 0;
          return {
            texId: page.texId,
            premultiplied: premultiply,
            width: origW,
            height: origH,
            frameWidth: fw,
            frameHeight: fh,
            trimX,
            trimY,
            u0: rect.x / page.width,
            v0: rect.y / page.height,
            u1: (rect.x + fw) / page.width,
            v1: (rect.y + fh) / page.height,
            pageWidth: page.width,
            pageHeight: page.height,
            pageKey,
          };
        }),
      // Images can be held by retained 2D items. Camera views resolve their
      // texture on every frame, including those that reuse a previous picture.
      inUse: (entry) => !entry.renderTarget,
      unload: (entry) => {
        if (entry.pageKey) {
          releasePage(entry.pageKey);
        } else {
          this.destroyTexture(entry.texId);
        }
      },
    });
  }

  override textureSize(handle: number): TextureSize | undefined {
    const tex = this.resolveTexture(handle);
    return tex ? { width: tex.width, height: tex.height } : undefined;
  }

  override createCanvasTexture(
    _canvas: CanvasHandle,
    _options?: CanvasTextureOptions,
  ): CanvasTexture {
    throw new Error(
      "[render-native] createCanvasTexture is not supported on the native backend (no browser Canvas2D)",
    );
  }

  protected override prepareVariants(
    request: VariantRequest,
    onProgress?: (fraction: number) => void,
  ): Preparation<readonly RenderProof[]> {
    return this.scene
      ? this.scene.prepareVariants(this, request, onProgress)
      : super.prepareVariants(request, onProgress);
  }

  protected override prepareCurrent(onProgress?: (fraction: number) => void) {
    return Effect.try({
      try: () => {
        this.registerBuiltinShaders();
        this.scene?.prepare(this);
        onProgress?.(1);
      },
      catch: (cause) =>
        new PlatformError({
          detail: `[render-native] preparation failed: ${String(cause)}`,
          cause,
        }),
    });
  }

  override drawnParts(): readonly DrawnPart[] {
    return this.spriteParts();
  }

  override drawnPartsOf(entity: EntityId): readonly DrawnPart[] {
    return this.spriteParts(entity);
  }

  /** Keep the sorted records for picking, even when no camera needed a particular quad. */
  private spriteParts(entity?: EntityId): DrawnPart[] {
    const parts: DrawnPart[] = [];
    for (const items of [this.frameWorldItems, this.frameScreenItems]) {
      for (const { sprite } of items) {
        if (!sprite || sprite.presentation) continue;
        if (entity === undefined ? !sprite.submitted : sprite.entity !== entity) continue;
        const width = sprite.hasNineSlice ? sprite.nineSliceW : sprite.width;
        const height = sprite.hasNineSlice ? sprite.nineSliceH : sprite.height;
        parts.push({
          entity: sprite.entity,
          layer: sprite.layer,
          matrix: {
            a: sprite.mA,
            b: sprite.mB,
            c: sprite.mC,
            d: sprite.mD,
            tx: sprite.mTx,
            ty: sprite.mTy,
          },
          bounds: { x: -sprite.anchorX * width, y: -sprite.anchorY * height, width, height },
        });
      }
    }
    return parts;
  }

  override screenshot(): Effect.Effect<string, PlatformError> {
    return Effect.try({
      try: () => {
        if (this.bindings.readbackPng) {
          let rc = this.bindings.readbackPng(this.hostPtr, this.pngReadbackBuf);
          if (rc < -1) {
            const needed = -rc;
            this.pngReadbackBuf = new Uint8Array(needed + 1024);
            rc = this.bindings.readbackPng(this.hostPtr, this.pngReadbackBuf);
          }
          if (rc < 0) {
            throw new Error(`tn_readback_png failed: ${this.host?.lastError() || `code ${rc}`}`);
          }
          const pngBytes = this.pngReadbackBuf.subarray(0, rc);
          return `data:image/png;base64,${pngBytes.toBase64()}`;
        }
        const w = Math.max(1, Math.round(this.size.width * this.size.pixelRatio));
        const h = Math.max(1, Math.round(this.size.height * this.size.pixelRatio));
        const needed = w * h * 4;
        if (this.readbackBuf.byteLength < needed) {
          this.readbackBuf = new Uint8Array(needed);
        }
        const rc = this.bindings.readbackRgba(this.hostPtr, this.readbackBuf, this.readbackWH);
        if (rc < 0) {
          throw new Error(`tn_readback_rgba failed with code ${rc}`);
        }
        const outW = this.readbackWH[0] ?? w;
        const outH = this.readbackWH[1] ?? h;
        const bytes = this.readbackBuf.subarray(0, outW * outH * 4);
        return `data:application/octet-stream;base64,${bytes.toBase64()}`;
      },
      catch: (cause) =>
        new PlatformError({
          detail: `[render-native] screenshot failed: ${cause instanceof Error ? cause.message : String(cause)}`,
          cause,
        }),
    });
  }

  /** Collects visible `Sprite`, `NineSlice`, `TilingSprite`, and shaded-sprite entities from one World. */
  private collectSprites(
    world: World,
    drawn: DrawnTransforms,
    pool: SpriteRecord[],
    isPresentation: boolean,
    alpha: number,
    views: readonly View[],
    emit: (item: FrameItem) => void,
  ): number {
    const q = world.query(Read(Sprite), Read(GlobalTransform2D), Read(PrevGlobalTransform2D));
    const [s, global, prev] = q.cursors;
    const materials = world.query(Read(Material));
    const hasMaterials = materials.count() > 0;
    const blendField = hasMaterials ? world.field(Material, "blend") : undefined;
    const shaderField = hasMaterials ? world.field(Material, "shader") : undefined;
    const mapField = hasMaterials ? world.field(Material, "map") : undefined;
    const nineSliceQ = world.query(Read(NineSlice));
    const hasNineSlice = nineSliceQ.count() > 0;
    const tilingQ = world.query(Read(TilingSprite));
    const hasTiling = tilingQ.count() > 0;
    const tileViews = hasTiling ? views.filter((view) => view.kind === "2d") : [];
    const screenView = hasTiling
      ? [
          {
            matrix: mat2d.identity(),
            viewport: { x: 0, y: 0, width: this.size.width, height: this.size.height },
          },
        ]
      : [];
    const flashQ = world.query(Read(Flash2D));
    const flashOf = flashQ.count() > 0 ? createFlashOf(world) : undefined;
    const sortOriginQ = world.query(Read(SortOrigin));
    const hasSortOrigin = sortOriginQ.count() > 0;
    const sortOriginY = hasSortOrigin ? world.field(SortOrigin, "offsetY") : undefined;
    const elapsedTime = world.hasResource(Time)
      ? world.resource(Time).elapsed + alpha * this.app.stepDt
      : 0;
    const m = this.scratchMat;
    const visKind = isPresentation ? ("presentation" as const) : undefined;
    let count = 0;
    let records = 0;

    for (let i = 0, n = q.count(); i < n; i++) {
      const entity = q.seek(i);
      if (!this.isEntityVisible(entity, visKind)) continue;
      if (!s.visible || s.alpha <= 0) continue;

      const tex = this.resolveTexture(s.texture);
      if (!tex || tex.width <= 0 || tex.height <= 0) continue;

      drawn.between(m, entity, prev, global, alpha);

      const blend = blendField?.has(entity) === true ? blendField.get(entity) : BlendMode.Normal;
      const customShaderHandle = shaderField?.has(entity) === true ? shaderField.get(entity) : 0;
      const flashRgba = flashOf ? flashOf(entity) : 0;
      const layerDef = this.layers.defs[s.layer];
      let ySort = 0;
      if (layerDef?.sort === "y") {
        const oy = sortOriginY?.has(entity) ? sortOriginY.get(entity) : 0;
        ySort = m.ty + oy * Math.hypot(m.c, m.d);
      }
      const tie = entityDrawOrder(entity, isPresentation);

      // TilingSprite path (repeats texture inside atlas sub-rect or standalone texture).
      if (hasTiling && world.has(entity, TilingSprite)) {
        const ts = world.get(entity, TilingSprite);
        if (ts.scaleX > 0 && ts.scaleY > 0 && ts.width >= 0 && ts.height >= 0) {
          const views = layerDef?.space === "screen" ? screenView : tileViews;
          if (!views.length) continue;
          const shown =
            ts.width === 0 || ts.height === 0
              ? shownRect(views, m)
              : {
                  x: -s.anchorX * ts.width,
                  y: -s.anchorY * ts.height,
                  width: ts.width,
                  height: ts.height,
                };
          const mesh = tilingMesh(
            ts,
            { width: tex.width, height: tex.height },
            s.anchorX,
            s.anchorY,
            shown,
          );
          const mA = m.a;
          const mB = m.b;
          const mC = m.c;
          const mD = m.d;
          const mTx = m.tx;
          const mTy = m.ty;
          const tint = s.tint;
          const a = s.alpha;
          const wrapX = ts.mirrorX ? TextureWrap.Mirror : TextureWrap.Repeat;
          const wrapY = ts.mirrorY ? TextureWrap.Mirror : TextureWrap.Repeat;
          const shaderId = this.builtinMaterialShader(blend);
          const capturedTex = tex;
          emit({
            layer: s.layer,
            zIndex: s.zIndex,
            ySort,
            tie,
            emit: (batch) => {
              if (this.writing && !this.writing.canSample(capturedTex.texId)) return;
              this.bindCustomMaterial(
                batch,
                capturedTex,
                undefined,
                wrapX,
                wrapY,
                flashRgba,
                capturedTex.width,
                capturedTex.height,
                elapsedTime,
              );
              batch.pushMesh(
                mesh.positions,
                mesh.uvs,
                mesh.indices,
                mA,
                mB,
                mC,
                mD,
                mTx,
                mTy,
                ((tint >>> 16) & 0xff) / 255,
                ((tint >>> 8) & 0xff) / 255,
                (tint & 0xff) / 255,
                a,
                shaderId,
                capturedTex.texId,
                mesh.colors,
                0,
              );
            },
          });
          count++;
        }
        continue;
      }

      // Custom Material.shader path on Sprite.
      if (customShaderHandle !== 0) {
        const def = this.resolveShader(customShaderHandle);
        if (def) {
          const shaderId = this.compileCustomShader(def, blend);
          if (shaderId !== 0) {
            const needed = shaderParamSize(def);
            if (needed > this.paramScratch.length) {
              this.paramScratch = new Float32Array(Math.max(needed, this.paramScratch.length * 2));
            }
            const paramCount = readShaderParamsInto(
              world,
              entity,
              Material,
              def,
              this.paramScratch,
            );
            const paramsCopy = paramCount > 0 ? this.paramScratch.slice(0, paramCount) : undefined;
            const mapHandle = mapField?.has(entity) === true ? mapField.get(entity) : 0;
            const mA = m.a;
            const mB = m.b;
            const mC = m.c;
            const mD = m.d;
            const mTx = m.tx;
            const mTy = m.ty;
            const tint = s.tint;
            const a = s.alpha;
            const ax = s.anchorX;
            const ay = s.anchorY;
            const fx = s.flipX;
            const fy = s.flipY;
            const capturedTex = tex;
            emit({
              layer: s.layer,
              zIndex: s.zIndex,
              ySort,
              tie,
              emit: (batch) => {
                if (this.writing && !this.writing.canSample(capturedTex.texId)) return;
                this.bindCustomMaterial(
                  batch,
                  capturedTex,
                  this.resolveTexture(mapHandle, "Material.map"),
                  TextureWrap.Clamp,
                  TextureWrap.Clamp,
                  flashRgba,
                  capturedTex.width,
                  capturedTex.height,
                  elapsedTime,
                  paramsCopy,
                  paramCount,
                );
                const w = capturedTex.width;
                const h = capturedTex.height;
                const lx0 = -ax * w;
                const ly0 = -ay * h;
                const lx1 = lx0 + w;
                const ly1 = ly0 + h;
                const u0 = fx ? 1 : 0;
                const u1 = fx ? 0 : 1;
                const v0 = fy ? 1 : 0;
                const v1 = fy ? 0 : 1;
                batch.pushQuad(
                  mA * lx0 + mC * ly0 + mTx,
                  mB * lx0 + mD * ly0 + mTy,
                  mA * lx1 + mC * ly0 + mTx,
                  mB * lx1 + mD * ly0 + mTy,
                  mA * lx1 + mC * ly1 + mTx,
                  mB * lx1 + mD * ly1 + mTy,
                  mA * lx0 + mC * ly1 + mTx,
                  mB * lx0 + mD * ly1 + mTy,
                  u0,
                  v0,
                  u1,
                  v0,
                  u1,
                  v1,
                  u0,
                  v1,
                  ((tint >>> 16) & 0xff) / 255,
                  ((tint >>> 8) & 0xff) / 255,
                  (tint & 0xff) / 255,
                  a,
                  shaderId,
                  capturedTex.texId,
                  0,
                  0,
                );
              },
            });
            count++;
          }
        }
        continue;
      }

      let rec = pool[records++];
      if (!rec) {
        rec = {
          entity,
          presentation: isPresentation,
          submitted: false,
          slot: 0,
          layer: 0,
          zIndex: 0,
          ySort: 0,
          texId: 0,
          u0: 0,
          v0: 0,
          u1: 1,
          v1: 1,
          tint: 0xffffff,
          alpha: 1,
          anchorX: 0.5,
          anchorY: 0.5,
          flipX: false,
          flipY: false,
          blend: BlendMode.Normal,
          flash: 0,
          mA: 1,
          mB: 0,
          mC: 0,
          mD: 1,
          mTx: 0,
          mTy: 0,
          width: 0,
          height: 0,
          frameWidth: 0,
          frameHeight: 0,
          trimX: 0,
          trimY: 0,
          nineSliceLeft: 0,
          nineSliceRight: 0,
          nineSliceTop: 0,
          nineSliceBottom: 0,
          nineSliceW: 0,
          nineSliceH: 0,
          nineSliceScale: 1,
          nineSliceFillX: 0,
          nineSliceFillY: 0,
          nineSliceDrawCenter: true,
          hasNineSlice: false,
        };
        pool.push(rec);
      }

      rec.entity = entity;
      rec.submitted = false;
      rec.slot = tie;
      rec.layer = s.layer;
      rec.zIndex = s.zIndex;
      rec.ySort = ySort;
      rec.texId = tex.texId;
      rec.u0 = tex.u0;
      rec.v0 = tex.v0;
      rec.u1 = tex.u1;
      rec.v1 = tex.v1;
      rec.tint = s.tint;
      rec.alpha = s.alpha;
      rec.anchorX = s.anchorX;
      rec.anchorY = s.anchorY;
      rec.flipX = s.flipX;
      rec.flipY = s.flipY;
      rec.blend = blend;
      rec.flash = flashRgba;
      rec.mA = m.a;
      rec.mB = m.b;
      rec.mC = m.c;
      rec.mD = m.d;
      rec.mTx = m.tx;
      rec.mTy = m.ty;
      rec.width = tex.width;
      rec.height = tex.height;
      rec.frameWidth = tex.frameWidth;
      rec.frameHeight = tex.frameHeight;
      rec.trimX = tex.trimX;
      rec.trimY = tex.trimY;

      if (hasNineSlice && world.has(entity, NineSlice)) {
        const ns = world.get(entity, NineSlice);
        rec.hasNineSlice = true;
        rec.nineSliceLeft = ns.left;
        rec.nineSliceRight = ns.right;
        rec.nineSliceTop = ns.top;
        rec.nineSliceBottom = ns.bottom;
        rec.nineSliceW = ns.width;
        rec.nineSliceH = ns.height;
        rec.nineSliceScale = ns.scale;
        rec.nineSliceFillX = ns.fillX;
        rec.nineSliceFillY = ns.fillY;
        rec.nineSliceDrawCenter = ns.drawCenter;
      } else {
        rec.hasNineSlice = false;
      }

      const itemRec = rec;
      const capturedTex = tex;
      emit({
        sprite: itemRec,
        layer: rec.layer,
        zIndex: rec.zIndex,
        ySort: rec.ySort,
        tie: rec.slot,
        emit: (batch, _render, view) => {
          if (view && !spriteInView(itemRec, view)) return;
          if (this.writing && !this.writing.canSample(capturedTex.texId)) return;
          emitSpriteRecord(batch, this, itemRec, capturedTex, elapsedTime);
          itemRec.submitted = true;
        },
      });
      count++;
    }
    return count;
  }

  private ensurePostTarget(key: number, view: View, ratio: number): NativeTextureEntry {
    const { width, height } = view.viewport;
    const pw = Math.max(1, Math.round(width * ratio));
    const ph = Math.max(1, Math.round(height * ratio));
    const cached = this.postTargets.get(key);
    if (
      cached &&
      cached.pageWidth === pw &&
      cached.pageHeight === ph &&
      cached.width === width &&
      cached.height === height
    )
      return cached;
    const entry = this.ensureRenderTarget(cached?.texId ?? this.nextTexId++, pw, ph, width, height);
    this.postTargets.set(key, entry);
    return entry;
  }

  override setViews(views: readonly View[], targets: readonly TargetView[] = []): void {
    const spatial =
      views.find((v) => v.kind === "3d") ?? targets.find((t) => t.view.kind === "3d")?.view;
    if (spatial && !this.scene)
      throw new Error(
        `[render-native] camera ${spatial.camera}: 3D views require a spatial renderer`,
      );
    if (targets.length > 1) {
      const outputs = new Set<number>();
      for (const { texture } of targets) {
        if (outputs.has(texture))
          throw new Error("[render-native] duplicate camera writers for target " + texture);
        outputs.add(texture);
      }
    }
    super.setViews(views, targets);
  }

  protected override selectTargetView(target: TargetView): View | undefined {
    const entry = this.spatialImage(target.texture);
    if (!entry?.renderTarget) return;
    if (!this.targetTimeline?.()) return target.view;
    return this.holdTarget(target, entry)?.view ?? target.view;
  }

  override displayedTarget(texture: number) {
    const last = this.targetSamples.get(texture);
    if (last && this.targetTimeline?.() && last.resource === this.spatialImage(texture))
      return last.view;
    return undefined;
  }

  /** Resolve sizes before collecting sprites. Only a successful submit commits these candidates. */
  private planTargets() {
    if (!this.targetTimeline?.()) {
      this.targetSamples.clear();
      this.targetTimeline = this.scene?.trackTimeline() ?? trackRenderTimeline(this.app);
    }
    const held = new Map<number, { age: number }>();
    const writes: CameraOutput[] = [];
    const order = new Map<number, number>();
    const targets = this.targetViews;
    for (const [index, target] of targets.entries()) {
      const { texture, view } = target;
      let entry = this.spatialImage(texture);
      if (!entry) continue;
      if (!entry.renderTarget)
        throw new Error(
          `[render-native] RenderTarget2D.texture ${texture} is an image file. Use targetTexture()`,
        );
      // Sampling order follows the declared cameras even on a held frame.
      order.set(entry.texId, index);
      const sample = this.holdTarget(target, entry);
      if (sample) {
        held.set(texture, sample);
        continue;
      }
      const { width, height } = view.viewport;
      if (entry.width !== width || entry.height !== height)
        entry = this.ensureRenderTarget(entry.texId, width, height);
      writes.push({
        target,
        entry,
        canSample(texId, input) {
          const writer = order.get(texId);
          if (writer === undefined || writer < index) return true;
          if (writer > index)
            throw new Error(
              `[render-native] target ${texture} reads later target ${targets[writer]!.texture}`,
            );
          if (input)
            throw new Error(`[render-native] ${input} cannot read writing attachment ${texture}`);
          return false;
        },
      });
    }
    return { held, writes };
  }

  // The scaled canvas belongs to the whole frame, including games without a 3D scene.
  private measureTargets(stats: RenderStats, presented: boolean) {
    const bytes = this.targetStorage;
    const result = this.bindings.spatialTargetBytes?.(this.hostPtr, bytes);
    if (result === undefined) return;
    if (result < 0)
      throw new Error(
        "[render-native] spatial target bytes: " + (this.host?.lastError() ?? result),
      );
    if (presented && bytes[4]) {
      // A single presentation triangle resolves all cameras and screen layers.
      stats.passes++;
      stats.draws++;
      stats.vertices += 3;
    }
    stats.targetBytes = bytes[0]!;
    stats.textureBytes = bytes[3]!;
    return stats.targetBytes + bytes[1]! + bytes[2]!;
  }

  frame(alpha: number, realDt: number): void {
    const frame = this.frameSeq++;
    this.beginRenderFrameMetrics(frame, this.app);
    if (this.disposed) return;
    const request = this.consumeDiagnosticRequest();
    if (request) this.setFrameDiagnostic(undefined);
    if (!this.shadersRegistered) this.registerBuiltinShaders();

    const canvas = this.views;
    const targets = this.targetViews.length ? this.planTargets() : undefined;
    const views = targets?.writes.length
      ? [...targets.writes.map((write) => write.target.view), ...canvas]
      : canvas;
    const scene = this.scene;
    const diagnostics = scene?.beginFrame(
      this,
      alpha,
      realDt,
      !!request || this.collecting,
      request?.lighting,
    );

    const { width, height, pixelRatio } = this.size;
    const batch = this.batch;
    const elapsedTime = this.world.hasResource(Time)
      ? this.world.resource(Time).elapsed + alpha * this.app.stepDt
      : 0;

    const worldItems = this.frameWorldItems;
    const screenItems = this.frameScreenItems;
    worldItems.length = 0;
    screenItems.length = 0;

    const routeItem = (item: FrameItem) => {
      const def = this.layers.defs[item.layer];
      if (def?.space === "screen") {
        if (!this.screenLayersHidden) screenItems.push(item);
      } else {
        worldItems.push(item);
      }
    };

    let drawnCount = this.collectSprites(
      this.world,
      this.worldDrawn,
      this.worldSpritePool,
      false,
      alpha,
      views,
      routeItem,
    );
    if (this.app.hasPresentation && this.presDrawn) {
      drawnCount += this.collectSprites(
        this.app.presentation,
        this.presDrawn,
        this.presSpritePool,
        true,
        alpha,
        views,
        routeItem,
      );
    }

    const worldSprites = worldItems.length;
    for (let i = 0; i < this.contributors.length; i++) {
      this.contributors[i]!.collect(alpha, realDt, routeItem, views);
    }

    if (worldItems.length > 1) sortDrawItems(worldItems);
    if (screenItems.length > 1) sortDrawItems(screenItems);
    this.sortCount = drawnCount;

    const fullPxW = Math.max(1, Math.round(width * pixelRatio));
    const fullPxH = Math.max(1, Math.round(height * pixelRatio));

    // Spatial views run their custom reader inside the ordered linear camera chain.
    const viewPosts = this.viewPosts;
    viewPosts.length = 0;
    let anyPost = false;
    if (this.bindings.createRenderTarget !== undefined) {
      const tierLevel = qualityLevel(this.quality);
      for (let vi = 0; vi < views.length; vi++) {
        viewPosts.push(undefined);
        const view = views[vi]!;
        if (view.kind === "3d") continue;
        const cam = view.camera;
        if (isNullEntity(cam)) continue;
        const camWorld = worldOfCamera(view, this.world);
        if (!camWorld.isAlive(cam) || !camWorld.has(cam, PostShader)) continue;
        let shaderHandle = 0;
        let mapHandle = 0;
        camWorld.read(cam, PostShader, (p) => {
          if (p.enabled && p.shader > 0 && tierLevel >= p.minQuality) {
            shaderHandle = p.shader;
            mapHandle = p.map;
          }
        });
        if (shaderHandle === 0) continue;
        const def = this.resolveShader(shaderHandle);
        if (!def) continue;
        const shaderId = this.compileCustomShader(def, BlendMode.Normal);
        if (shaderId === 0) continue;
        const output = targets?.writes[vi];
        const key = output ? -output.target.texture : vi - (targets?.writes.length ?? 0);
        const target = this.ensurePostTarget(key, view, output ? 1 : pixelRatio);
        viewPosts[vi] = {
          shaderDef: def,
          shaderId,
          mapHandle,
          target,
        };
        anyPost = true;
      }
    }

    for (const [key, entry] of this.postTargets) {
      if (key < 0 && targets?.held.has(-key)) continue;
      if (viewPosts.some((post) => post?.target === entry)) continue;
      this.destroyTexture(entry.texId);
      this.postTargets.delete(key);
    }

    const mainClearRgba = packRgbaU32(canvas[0]!.clearColor, 1);

    const emitPass = (): number => {
      let passCount = 0;
      batch.reset();
      scene?.beginBatch(batch, targets?.held);

      const hasOffscreenBakes = this.pendingOffscreenPasses.length > 0;

      // Allocate dynamic UBO slots: world views (and post-RT/fullscreen quads) + screen-space UI.
      this.viewUboOffsets.length = 0;
      this.postRtUboOffsets.length = 0;
      this.postQuadUboOffsets.length = 0;
      for (let i = 0; i < views.length; i++) {
        const v = views[i]!;
        if (v.kind === "3d") {
          this.viewUboOffsets.push(0);
          this.postRtUboOffsets.push(0);
          this.postQuadUboOffsets.push(0);
          continue;
        }
        const localMatrix =
          v.viewport.x !== 0 || v.viewport.y !== 0
            ? {
                a: v.matrix.a,
                b: v.matrix.b,
                c: v.matrix.c,
                d: v.matrix.d,
                tx: v.matrix.tx - v.viewport.x,
                ty: v.matrix.ty - v.viewport.y,
              }
            : v.matrix;
        if (viewPosts[i]) {
          this.viewUboOffsets.push(0);
          this.postRtUboOffsets.push(
            batch.pushGlobals(v.viewport.width, v.viewport.height, localMatrix),
          );
          this.postQuadUboOffsets.push(batch.pushGlobals(v.viewport.width, v.viewport.height));
        } else {
          this.viewUboOffsets.push(
            batch.pushGlobals(v.viewport.width, v.viewport.height, localMatrix),
          );
          this.postRtUboOffsets.push(0);
          this.postQuadUboOffsets.push(0);
        }
      }
      const screenUbo = batch.pushGlobals(width, height);

      // 0. Queued one-shot offscreen bake passes (e.g., PrefabPortrait) before world & UI.
      for (let i = 0; i < this.pendingOffscreenPasses.length; i++) {
        passCount += this.pendingOffscreenPasses[i]!.emit(batch, this);
      }

      let onSurface = !hasOffscreenBakes && !anyPost && !targets?.writes.length;
      let surfaceCleared = onSurface;
      let viewportRestricted = false;
      if (onSurface) {
        passCount += 1;
      }

      const switchToSurface = () => {
        if (onSurface) return;
        batch.setRenderTarget(0, surfaceCleared ? 0 : mainClearRgba, !surfaceCleared);
        onSurface = true;
        surfaceCleared = true;
        viewportRestricted = false;
        passCount += 1;
      };

      // 1. World views (camera space)
      for (let vi = 0; vi < views.length; vi++) {
        const view = views[vi]!;
        const post = viewPosts[vi];
        const output = targets?.writes[vi];
        this.writing = output;
        // Snap shared edges once. Rounding widths independently can leave a strip of clear color.
        const vx = output ? 0 : Math.round(view.viewport.x * pixelRatio);
        const vy = output ? 0 : Math.round(view.viewport.y * pixelRatio);
        const vw =
          output?.entry.pageWidth ??
          Math.max(1, Math.round((view.viewport.x + view.viewport.width) * pixelRatio) - vx);
        const vh =
          output?.entry.pageHeight ??
          Math.max(1, Math.round((view.viewport.y + view.viewport.height) * pixelRatio) - vy);
        const isSubViewport = !output && (vx !== 0 || vy !== 0 || vw !== fullPxW || vh !== fullPxH);
        // Spatial sky and the post quad already supply premultiplied coverage.
        const background =
          view.kind === "3d" ? 0 : packRgbaU32(view.clearColor, output?.target.clearAlpha ?? 1);

        if (post && view.kind === "2d") {
          // 1a. Render world items into offscreen scene RenderTarget.
          batch.setRenderTarget(post.target.texId, background, true);
          onSurface = false;
          passCount += 1;
          batch.setGlobals(this.postRtUboOffsets[vi]!);
          for (let i = 0; i < worldItems.length; i++) {
            const item = worldItems[i]!;
            if (!showsLayer(view, item.layer)) continue;
            item.emit(batch, this, view);
          }

          // 1b. Composite the post result onto its final destination.
          if (output) {
            batch.setRenderTarget(output.entry.texId, 0, true);
            viewportRestricted = false;
            passCount++;
          } else switchToSurface();
          if (isSubViewport) {
            batch.setViewport(vx, vy, vw, vh);
            batch.pushScissor(vx, vy, vw, vh);
            viewportRestricted = true;
          } else if (viewportRestricted) {
            batch.setViewport(0, 0, fullPxW, fullPxH);
            viewportRestricted = false;
          }
          batch.setGlobals(this.postQuadUboOffsets[vi]!);

          const uniforms = this.writePostUniforms(
            batch,
            view,
            post.shaderDef,
            post.mapHandle,
            elapsedTime,
            post.target,
          );
          batch.setCustom(uniforms.offset, uniforms.map);
          const qw = view.viewport.width;
          const qh = view.viewport.height;
          batch.pushQuad(
            0,
            0,
            qw,
            0,
            qw,
            qh,
            0,
            qh,
            0,
            0,
            1,
            0,
            1,
            1,
            0,
            1,
            1,
            1,
            1,
            1,
            post.shaderId,
            post.target.texId,
            0,
            0,
          );
          if (isSubViewport) {
            batch.clearScissor();
          }
        } else {
          if (output) {
            batch.setRenderTarget(output.entry.texId, background, true);
            onSurface = false;
            viewportRestricted = false;
            passCount++;
          } else switchToSurface();
          if (view.kind === "3d") {
            // The host restores the preceding 2D viewport on this destination.
            scene!.drawView(batch, view, vx, vy, vw, vh, output, elapsedTime);
            continue;
          }
          batch.setGlobals(this.viewUboOffsets[vi]!);
          if (isSubViewport) {
            batch.setViewport(vx, vy, vw, vh);
            batch.pushScissor(vx, vy, vw, vh);
            viewportRestricted = true;
          } else if (viewportRestricted) {
            batch.setViewport(0, 0, fullPxW, fullPxH);
            viewportRestricted = false;
          }
          for (let i = 0; i < worldItems.length; i++) {
            const item = worldItems[i]!;
            if (!showsLayer(view, item.layer)) continue;
            item.emit(batch, this, view);
          }
          if (isSubViewport) {
            batch.clearScissor();
          }
        }
      }

      // 2. Screen-space layers (UI, screen overlays) rendered on surface above PostShader.
      if (screenItems.length > 0) {
        switchToSurface();
        if (viewportRestricted) {
          batch.setViewport(0, 0, fullPxW, fullPxH);
          viewportRestricted = false;
        }
        batch.setGlobals(screenUbo);
        for (let i = 0; i < screenItems.length; i++) {
          screenItems[i]!.emit(batch, this, undefined);
        }
      }
      return passCount;
    };

    const genBefore = this.host?.atlasGeneration();
    let passCount: number;
    try {
      passCount = emitPass();
      // Only publish the batch that survived a glyph atlas wrap.
      if (genBefore !== undefined && this.host && this.host.atlasGeneration() !== genBefore)
        passCount = emitPass();
    } finally {
      this.writing = undefined;
      scene?.endBatch();
    }

    const clear = canvas[0]!.clearColor;
    const clearR = ((clear >>> 16) & 0xff) / 255;
    const clearG = ((clear >>> 8) & 0xff) / 255;
    const clearB = (clear & 0xff) / 255;

    const rc = batch.submitTo(
      this.bindings,
      this.hostPtr,
      clearR,
      clearG,
      clearB,
      1,
      fullPxW,
      fullPxH,
    );
    const presented = rc === 0;
    const submitted = presented || rc === 2;
    if (submitted) {
      if (targets) {
        // Offscreen schedules advance on successful submissions, even when the canvas is skipped.
        for (const sample of targets.held.values()) sample.age++;
        for (const { target, entry } of targets.writes) this.publishTarget(target, entry);
      }
      if (presented) this.publishCanvas();
      scene?.submitted(presented);
      this.pendingOffscreenPasses.length = 0;
    } else if (rc === 1) {
      this.options.onQuit?.();
    } else if (rc < 0) {
      log.error("tn_submit_frame failed", { code: rc, error: this.host?.lastError() });
    }

    if (this.collecting || request) {
      const stats = request ? emptyStats() : this.stats;
      stats.draws = submitted ? batch.drawCalls : 0;
      stats.vertices = submitted ? batch.indexCount + batch.spatialIndices : 0;
      stats.passes = submitted ? passCount : 0;
      stats.uploadBytes = batch.activeUboBytes + batch.vertexBytes + batch.indexBytes;
      stats.culled = 0;
      if (submitted) {
        for (const item of worldItems) {
          if (item.sprite && !item.sprite.submitted) stats.culled++;
        }
      }
      stats.drawn = submitted
        ? worldSprites - stats.culled + screenItems.length + (scene?.drawn ?? 0)
        : 0;
      if (rc === 2) {
        // The host skips all swapchain passes, including the final post quad.
        // SpatialDiagnostics charges each spatial pass by its submission record.
        const commands = batch.commandsU32;
        let surface = true;
        stats.passes = 0;
        stats.drawn = scene?.drawn ?? 0;
        for (const item of worldItems) {
          if (
            views.some(
              (view, i) =>
                view.kind === "2d" &&
                (targets?.writes[i] || viewPosts[i]) &&
                showsLayer(view, item.layer) &&
                (!item.sprite || (item.sprite.submitted && spriteInView(item.sprite, view))),
            )
          )
            stats.drawn++;
        }
        for (let at = 0; at < batch.commandCount * CMD_STRIDE_WORDS; at += CMD_STRIDE_WORDS) {
          if (commands[at] === CMD_KIND_SET_RENDER_TARGET) {
            surface = commands[at + 1] === 0;
            if (!surface) stats.passes++;
          } else if (surface && commands[at] === CMD_KIND_DRAW_INDEXED) {
            stats.draws--;
            stats.vertices -= commands[at + 4]!;
          }
        }
        if (!stats.passes) stats.uploadBytes = 0;
      }
      const targetBytes = submitted ? this.measureTargets(stats, presented) : undefined;
      const spatial =
        diagnostics && submitted
          ? scene?.measure(diagnostics, batch, stats, presented, targetBytes)
          : undefined;
      if (diagnostics && submitted)
        this.setLastFrameResources(this.ledger.snapshot(diagnostics.costs));
      if (request && submitted) {
        if (this.collecting) Object.assign(this.stats, stats);
        this.setFrameDiagnostic({
          backend: this.diagnosticBackend,
          tier: this.quality,
          frame,
          step: this.app.stepIndex,
          deviceGeneration: this.deviceGeneration,
          gpuUnavailable: "unsupported",
          stats,
          spatial,
          passes: [],
          batchBreaks: [],
          resources: this.renderResources(),
        });
      }
    }
  }

  get lastSortedCount(): number {
    return this.sortCount;
  }

  dispose(): void {
    if (this.disposed || this.disposing) return;
    this.disposing = true;
    try {
      this.disposeFeatures();
    } finally {
      this.disposeResources();
    }
  }

  private disposeResources(): void {
    this.scene?.dispose();
    this._prefabPortraits?.dispose();
    this._prefabPortraits = undefined;
    for (const c of this.contributors) c.dispose?.();
    this.contributors.length = 0;
    this.pendingOffscreenPasses.length = 0;
    this.postTargets.clear();
    this.viewPosts.length = 0;
    this.portraitTextures.clear();
    this.textureAssets?.release();
    this.shaderAssets?.release();
    for (const texId of this.textures.keys()) {
      if (texId >= 2) this.bindings.destroyTexture(this.hostPtr, texId);
    }
    this.textures.clear();
    this.pages.clear();
    for (const [pageKey, deferred] of this.pageInflight) {
      Deferred.doneUnsafe(
        deferred,
        Effect.fail(
          new PlatformError({
            detail: `[render-native] aborted load "${pageKey}": renderer disposed`,
          }),
        ),
      );
    }
    this.pageInflight.clear();
    this.worldSpritePool.length = 0;
    this.presSpritePool.length = 0;
    this.frameWorldItems.length = 0;
    this.frameScreenItems.length = 0;
    this.disposed = true;
    this.clearSamples();
    this.disposing = false;
  }
}

/** Project the logical quad, which contains either flipped trim and the full flash/material quad. */
function spriteInView(sprite: SpriteRecord, { matrix: m, viewport }: View2D): boolean {
  if (sprite.hasNineSlice) return true;
  const { mA, mB, mC, mD, mTx, mTy, width, height, anchorX, anchorY } = sprite;
  const cx = (0.5 - anchorX) * width;
  const cy = (0.5 - anchorY) * height;
  const x = mA * cx + mC * cy + mTx;
  const y = mB * cx + mD * cy + mTy;
  const px = m.a * x + m.c * y + m.tx - viewport.x;
  const py = m.b * x + m.d * y + m.ty - viewport.y;
  const rx = (Math.abs(m.a * mA + m.c * mB) * width + Math.abs(m.a * mC + m.c * mD) * height) / 2;
  const ry = (Math.abs(m.b * mA + m.d * mB) * width + Math.abs(m.b * mC + m.d * mD) * height) / 2;
  return px >= -rx && px <= viewport.width + rx && py >= -ry && py <= viewport.height + ry;
}

function emitSpriteRecord(
  batch: NativeBatchBuffer,
  render: NativeRender,
  e: SpriteRecord,
  tex: NativeTextureEntry,
  time: number,
): void {
  const r = ((e.tint >>> 16) & 0xff) / 255;
  const g = ((e.tint >>> 8) & 0xff) / 255;
  const b = (e.tint & 0xff) / 255;
  const a = e.alpha;
  const needsMaterial =
    e.flash !== 0 || e.blend === BlendMode.Multiply || e.blend === BlendMode.Screen;
  const shaderId = needsMaterial
    ? render.builtinMaterialShader(e.blend)
    : e.blend === BlendMode.Add
      ? BUILTIN_SHADER_ADDITIVE
      : BUILTIN_SHADER_BATCH;
  const addTag = !needsMaterial && e.blend === BlendMode.Add ? 1 : 0;

  if (needsMaterial) {
    render.bindCustomMaterial(
      batch,
      tex,
      undefined,
      TextureWrap.Clamp,
      TextureWrap.Clamp,
      e.flash,
      tex.width,
      tex.height,
      time,
    );
  }

  if (e.hasNineSlice) {
    const mesh = nineSliceMesh(
      {
        width: e.nineSliceW,
        height: e.nineSliceH,
        left: e.nineSliceLeft,
        right: e.nineSliceRight,
        top: e.nineSliceTop,
        bottom: e.nineSliceBottom,
        scale: e.nineSliceScale,
        fillX: e.nineSliceFillX,
        fillY: e.nineSliceFillY,
        drawCenter: e.nineSliceDrawCenter,
      },
      { width: e.width, height: e.height },
      e.anchorX,
      e.anchorY,
    );
    const mappedUvs = new Float32Array(mesh.uvs.length);
    if (needsMaterial) {
      for (let i = 0; i < mesh.uvs.length; i += 2) {
        mappedUvs[i] = e.flipX ? 1 - mesh.uvs[i]! : mesh.uvs[i]!;
        mappedUvs[i + 1] = e.flipY ? 1 - mesh.uvs[i + 1]! : mesh.uvs[i + 1]!;
      }
    } else {
      const uSpan = e.u1 - e.u0;
      const vSpan = e.v1 - e.v0;
      for (let i = 0; i < mesh.uvs.length; i += 2) {
        const lu = e.flipX ? 1 - mesh.uvs[i]! : mesh.uvs[i]!;
        const lv = e.flipY ? 1 - mesh.uvs[i + 1]! : mesh.uvs[i + 1]!;
        mappedUvs[i] = e.u0 + lu * uSpan;
        mappedUvs[i + 1] = e.v0 + lv * vSpan;
      }
    }
    batch.pushMesh(
      mesh.positions,
      mappedUvs,
      mesh.indices,
      e.mA,
      e.mB,
      e.mC,
      e.mD,
      e.mTx,
      e.mTy,
      r,
      g,
      b,
      a,
      shaderId,
      e.texId,
      mesh.colors,
      addTag,
    );
    return;
  }

  const w = e.width;
  const h = e.height;
  const fw = e.frameWidth;
  const fh = e.frameHeight;
  const txOff = e.flipX ? w - e.trimX - fw : e.trimX;
  const tyOff = e.flipY ? h - e.trimY - fh : e.trimY;
  const lx0 = needsMaterial ? -e.anchorX * w : -e.anchorX * w + txOff;
  const ly0 = needsMaterial ? -e.anchorY * h : -e.anchorY * h + tyOff;
  const lx1 = needsMaterial ? lx0 + w : lx0 + fw;
  const ly1 = needsMaterial ? ly0 + h : ly0 + fh;

  const u0 = needsMaterial ? (e.flipX ? 1 : 0) : e.flipX ? e.u1 : e.u0;
  const u1 = needsMaterial ? (e.flipX ? 0 : 1) : e.flipX ? e.u0 : e.u1;
  const v0 = needsMaterial ? (e.flipY ? 1 : 0) : e.flipY ? e.v1 : e.v0;
  const v1 = needsMaterial ? (e.flipY ? 0 : 1) : e.flipY ? e.v0 : e.v1;

  const { mA, mB, mC, mD, mTx, mTy } = e;
  batch.pushQuad(
    mA * lx0 + mC * ly0 + mTx,
    mB * lx0 + mD * ly0 + mTy,
    mA * lx1 + mC * ly0 + mTx,
    mB * lx1 + mD * ly0 + mTy,
    mA * lx1 + mC * ly1 + mTx,
    mB * lx1 + mD * ly1 + mTy,
    mA * lx0 + mC * ly1 + mTx,
    mB * lx0 + mD * ly1 + mTy,
    u0,
    v0,
    u1,
    v0,
    u1,
    v1,
    u0,
    v1,
    r,
    g,
    b,
    a,
    shaderId,
    e.texId,
    0,
    addTag,
  );
}

function splitTextureAlphaQuery(url: string): {
  readonly fetchUrl: string;
  readonly premultiply: boolean;
} {
  const qIndex = url.indexOf("?");
  if (qIndex < 0) {
    return { fetchUrl: url, premultiply: true };
  }
  const base = url.slice(0, qIndex);
  const query = url.slice(qIndex + 1);
  const params = new URLSearchParams(query);
  if (params.get("alphaMode") !== "no-premultiply-alpha") {
    return { fetchUrl: url, premultiply: true };
  }
  params.delete("alphaMode");
  const rest = params.toString();
  return {
    fetchUrl: rest ? `${base}?${rest}` : base,
    premultiply: false,
  };
}

function compareItems(a: NativeDrawItem, b: NativeDrawItem): number {
  if (a.layer !== b.layer) return a.layer - b.layer;
  if (a.zIndex !== b.zIndex) return a.zIndex - b.zIndex;
  if (a.ySort !== b.ySort) return a.ySort - b.ySort;
  return a.tie - b.tie;
}

export function sortDrawItems(arr: NativeDrawItem[]): void {
  arr.sort(compareItems);
}
