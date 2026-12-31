import { associatedRole, spatialAstc } from "../astc";
import type { ToneMapping3D } from "@takten/graphics3d";
import { compressedTexture } from "./compressed";
import { bytesOf } from "./measure";
import { warmupGL } from "./warmup";
import { OpticsTargets, type OpticsPipeline, type ExposureMeter } from "./optics";
import { ReflectionTargets, type ReflectionPipeline, type ReflectionSettings } from "./reflections";
import { DepthPyramid, type DepthReducer } from "./hiz";
import { isOcclusionReveal, type GpuOcclusion } from "./occlusion";
import type { Drawable } from "./instances";
import { PlanarTargets } from "./planar";
import { RippleTargets, type RipplePass } from "./ripples";
import type { CreatePlane, PlaneSurface } from "./water";
import type { SpatialScene } from "./scene";
import { IndirectTargets, type IndirectPipeline, type IndirectSettings } from "./indirect";
import { ScatteringTargets, type ScatteringInputs, type ScatteringPass } from "./scattering";
import { Silhouettes, type Silhouette } from "./silhouettes";
import type { InkInput, InkSettings } from "./ink";
import { opaqueMaxLod, transmissionInputs, type OpaqueFilter } from "./pyramid";
import {
  SurfaceGeometry,
  SurfaceTargets,
  type SurfaceBackend,
  type ViewOcclusion,
} from "./surface";
import { createSky, type SkyShader } from "./sky";
import { PhysicalSkies, type SkyCamera, type SkyRequest } from "./physicalSky";
import type { EnvironmentPipeline } from "./environmentPass";
import {
  EnvironmentMaps,
  panoramaTexture,
  type EnvironmentFilter,
  type ProbeMaps,
} from "./environmentMaps";
import { Atmosphere, type CreateAtmosphereGPU } from "./atmosphere";
import { LocalLightBuffers } from "./localLightsGL";
import { bindDestination, destinationReaders, type DestinationSnapshot } from "./blend";
import { supportsWboit, weightedTarget, type RenderSplit } from "./transparency";
import type { Sampling } from "./materials";
import type { TerrainContact } from "./surfaceDetail";
import { TargetPool } from "../pool";
import { modelView, sampleView, selectModelView, textureStorage, trilinear } from "./modelTextures";
import type { DeviceProgram } from "./programs";
import type { ViewSurfaceCapture } from "./viewMaterials";
import { spatialDepthTexture } from "./depth";
import { OutlineTargets, type OutlineField, type ViewOutlines } from "./outlines";
import { readLinearPixel } from "./lightingPixel";
import { lightingView } from "./lightingView";
import { prepareAreaLights } from "./areaLights";
import { publishCoverage } from "./casterInputs";
import type { BindParticleDepth } from "./particleShaders";
import { geometryBatches } from "./geometryBatch";
import { activeDiagnostic, type DiagnosticSession } from "../diagnostics";
import {
  type PhysicalResourceLedger,
  type RenderFrameDiagnostic,
  type SpatialOcclusionDiagnostic,
  type SpatialCameraPost,
  type SurfaceProgram,
  effectLimits,
  pickQuality,
  qualityRenderProfile,
  spatialAnisotropy,
  type GpuBackend,
  type GpuCaps,
  type QualityTier,
} from "@takten/render";
import { RenderTexture, Sprite, Texture, type Renderer, type TextureSource } from "pixi.js";
import {
  ACESFilmicToneMapping,
  AgXToneMapping,
  NeutralToneMapping,
  LinearToneMapping,
  CompressedTexture,
  DataArrayTexture,
  DataTexture,
  type Material,
  type Object3D,
  EquirectangularReflectionMapping,
  ExternalTexture,
  HalfFloatType,
  SRGBColorSpace,
  LinearFilter,
  LinearMipmapLinearFilter,
  LinearMipmapNearestFilter,
  NearestFilter,
  ClampToEdgeWrapping,
  RepeatWrapping,
  MirroredRepeatWrapping,
  InstancedMesh,
  Mesh,
  UnsignedByteType,
  type Camera,
  type DirectionalLight,
  type DepthTexture,
  type PointLight,
  type SpotLight,
  type Matrix3,
  type RenderTarget,
  type RenderTargetOptions,
  type Scene,
  type Texture as ThreeTexture,
  type Vector2,
  type WebGLRenderer,
} from "three";
import type { WebGPURenderer } from "three/webgpu";

declare const ENGINE_SPATIAL_SSR: boolean | undefined;
declare const ENGINE_SPATIAL_SSIL: boolean | undefined;
declare const ENGINE_RENDER_DEBUG: boolean | undefined;

export const toneMappings = {
  neutral: NeutralToneMapping,
  agx: AgXToneMapping,
  aces: ACESFilmicToneMapping,
  linear: LinearToneMapping,
} as const satisfies Record<ToneMapping3D, number>;

export interface ViewColor {
  readonly occlusionDraws?: readonly Drawable[];
  readonly terrainContact?: TerrainContact;
  readonly planes?: readonly PlaneSurface[];
  readonly debug?: import("./debugViews").DebugFactory;
  readonly post?: SpatialCameraPost;
  readonly meter?: import("../backend").AutoExposure;
  readonly entries?: readonly import("./optics").SceneEntry[];
  readonly seconds?: number;
  readonly grade?: { texture: import("three").Data3DTexture; intensity: number };
  readonly edgeShadows?: ReadonlySet<Mesh>;
  readonly outlines?: ViewOutlines;
  readonly samples?: number;
  readonly surface?: ViewOcclusion | false;
  readonly reflections?: ReflectionSettings;
  readonly indirect?: IndirectSettings;
  readonly roots?: Object3D[];
  /** The displayed scene owns this frame number. Shader warm-up uses a separate scene. */
  readonly frame?: number;
  /** Screenshots omit any helpers attached for the viewport draw. */
  readonly pass?: "display" | "overlay" | "screenshot" | "variant";
  /** Scratch control renders inherit the displayed view's scene-input budget. */
  readonly inspectionOf?: object;
  readonly quality?: QualityTier;
  readonly view?: import("@takten/render").View3D;
  readonly programs?: readonly DeviceProgram[];
  readonly surfaces?: ViewSurfaceCapture;
  readonly softParticles?: ReadonlySet<BindParticleDepth>;
  readonly weighted?: ReadonlySet<Material>;
  readonly scattering?: ReadonlyMap<Material, ScatteringInputs>;
  readonly silhouettes?: ReadonlyMap<Mesh, Silhouette>;
  readonly stencil?: boolean;
  readonly ink?: InkSettings;
  readonly transmissive?: ReadonlySet<Material>;
  readonly clearColor: number;
  readonly clearAlpha: number;
  readonly exposure: number;
  readonly toneMapping: ToneMapping3D;
  readonly deband?: boolean;
  readonly linearOutput?: boolean;
  /** Warm the linear transfer as well as the current display output before a post effect switches on. */
  readonly prepareLinearOutput?: boolean;
}

type TextureRole = "color" | "premultiplied" | "data" | "sky" | "environment";
const materialRoles = ["material", "bakedShadow", "weights"] as const;
type MaterialRole = (typeof materialRoles)[number];

export interface SpatialDevice {
  allowHdr?: boolean;
  profile(tier: QualityTier): ReturnType<typeof qualityRenderProfile>;
  deblockInspection?: import("@takten/render").DeblockInspection;
  readonly shadingTier?: QualityTier;
  readonly backend: GpuBackend;
  /** Retire scene resources before Three replaces its WebGL renderer in place. */
  onContextLoss?(release: () => void): () => void;
  /** Optional physical resource ledger for lifetime attribution. */
  attachLedger?(ledger: PhysicalResourceLedger): void;
  backfillResources?(): void;
  resetExposure(key: object): void;
  readonly volumes?: import("../fields/volumeView").FluidVolumes;
  readonly particleCompute?: import("../compute/runtime").ParticleCompute;
  readonly captures: number;
  allowSurface(key: object, frame: number, screenshot: boolean): boolean;
  readonly skippedSceneInputs: readonly string[];
  viewMaterial?(source: Material, inputs: import("./viewMaterials").ViewInputs): Material;
  copyLightLayout?(displayed: Scene, staging: Scene): void;
  retireLighting?(scene: Scene): void;
  setupDirectionalShadow?(light: DirectionalLight, fade: Vector2): void;
  setupLocalShadow?(light: PointLight | SpotLight): void;
  readonly createAtmosphere?: CreateAtmosphereGPU;
  physicalSky?(request: SkyRequest): ReturnType<PhysicalSkies["prepare"]>;
  releasePhysicalSky?(camera: SkyCamera): void;
  reflectionProbe?(panorama: ThreeTexture): ProbeMaps;
  createPlane: CreatePlane;
  drawPlanars(
    scene: SpatialScene,
    view: import("@takten/render").View3D,
    key: { destination?: number },
    width: number,
    height: number,
  ): void;
  createProgram(shader: SurfaceProgram, vertexColors?: boolean, uvChannel?: number): DeviceProgram;
  readonly available: boolean;
  readonly renderer: WebGLRenderer | WebGPURenderer;
  readonly crowd?: import("./crowd").CrowdDevice;
  /** Additional sampled texture/sampler pairs that fit in this fragment stage. */
  remainingFragmentSlots(textures: number, samplers: number): number;
  setQuality(tier: QualityTier): void;
  prepareViews(tier: QualityTier): void;
  beginFrame(seconds: number, quality?: QualityTier): void;
  beginView(): void;
  sampleCount(requested?: number, tier?: QualityTier): number;
  compile(
    scene: Scene,
    camera: Camera,
    key: object,
    size: number,
    quality: QualityTier,
    linearOutput?: boolean,
    current?: () => boolean,
    requested?: number,
  ): void | Promise<unknown>;
  bindSky(scene: Scene, camera: Camera, width: number, height: number): (() => void) | undefined;
  draw(
    scene: Scene,
    camera: Camera,
    key: object,
    width: number,
    height: number,
    options: ViewColor,
  ): Texture;
  /** A frozen output may retire its scratch while preserving the published format. */
  release(key: object, reason?: "frozen"): { hdr: boolean; samples: number } | undefined;
  readLinearPixel(key: object, x: number, y: number): Promise<readonly [number, number, number]>;
  createShadowPreview?(
    depth: DepthTexture,
    ratio: number,
    reversed: boolean,
    bounds: import("three").Vector4,
  ): Material;
  bindModelTextures?(resources: readonly object[]): void;
  uploadModelTexture?(texture: ThreeTexture): void;
  validateMaterialTexture(source: TextureSource): void;
  prepareMaterialReplacement(previous: Texture, next: Texture): void;
  sample(
    texture: Texture,
    role?: TextureRole | "layers" | "bakedShadow" | "weights",
    sampling?: Sampling,
  ): ThreeTexture;
  retainCoverage(texture: ThreeTexture): (() => void) | undefined;
  targetBytes(): number;
  caps?(): GpuCaps;
  releaseDebugViews?(): void;
  ownsTexture?(texture: ThreeTexture): boolean;
  textureCosts?(): {
    textureBytes: number;
    mipBytes: number;
    scratchBytes: number;
    environmentBytes: number;
    conversionBytes: number;
    retiredBytes: number;
  };
  /** Physical target metrics of a single view's current render targets. */
  viewTargetInfo?(key: object):
    | {
        readonly occlusion?: SpatialOcclusionDiagnostic;
        readonly bytes: number;
        readonly targets?: NonNullable<
          RenderFrameDiagnostic["spatial"]
        >["views"][number]["targetBytes"];
        readonly hdr: boolean;
        readonly samples: number;
        readonly resolveBytes: number;
        readonly resolves: number;
        readonly captureBytes?: number;
        readonly depthBytes: number;
        readonly multisampleBytes: number;
      }
    | undefined;
  /** A named Pixi target has just been redrawn. */
  refresh(texture: Texture): void;
  enter(): void;
  leave(): void;
  restore(): void;
  dispose(): void | Promise<void>;
}

interface Published {
  readonly texture: Texture;
  update(): void;
  dispose(): void;
}

interface SpatialCaps extends GpuCaps {
  readonly limits: Pick<GPUSupportedLimits, "maxTextureDimension2D" | "maxTextureArrayLayers">;
}

interface Transfer<T extends RenderTarget, Cube extends RenderTarget> extends Pick<
  SpatialDevice,
  | "createPlane"
  | "crowd"
  | "available"
  | "onContextLoss"
  | "renderer"
  | "createProgram"
  | "viewMaterial"
  | "copyLightLayout"
  | "retireLighting"
  | "setupDirectionalShadow"
  | "setupLocalShadow"
  | "createShadowPreview"
  | "createAtmosphere"
  | "beginFrame"
  | "enter"
  | "leave"
  | "dispose"
  | "particleCompute"
  | "volumes"
> {
  readonly pixi: Renderer;
  readonly setLTC?: typeof import("three/webgpu").RectAreaLightNode.setLTC;
  readonly shadowBlit?: import("./casterPass").ShadowBlit;
  createOptics(): OpticsPipeline<T>;
  createSurface(): SurfaceBackend<T>;
  caps(): SpatialCaps;
  readonly samples: number;
  supportedSamples?(requested: number, hdr: boolean, stencil: boolean): number;
  readonly Target: new (width: number, height: number, options: RenderTargetOptions) => T;
  createFilter(halfFloat: boolean): EnvironmentFilter<Cube>;
  createEnvironmentPass?(): EnvironmentPipeline;
  supportsAerialVolume?(): boolean;
  createSkyShader?(direction: Matrix3): SkyShader;
  bind(target: T): void;
  createSnapshot(linear: T, color: boolean, depth: boolean, filter: OpaqueFilter): OpaqueSnapshot;
  createDestination(linear: T): DestinationSnapshot;
  renderSplit: RenderSplit<T>;
  createDepthReducer(): DepthReducer<T>;
  createOcclusion?(): GpuOcclusion<T>;
  createSoftwareOcclusion?(): import("./occlusionGL").SoftwareOcclusion;
  createRipples(): RipplePass<T>;
  createReflections?(): ReflectionPipeline<T>;
  createIndirect?(): IndirectPipeline<T>;
  createScattering(): ScatteringPass<T>;
  bindApertures?(): () => void;
  publish(target: T): Published;
  borrow(texture: Texture): GPUTexture | WebGLTexture;
  bindSampler(texture: ExternalTexture, owner: ThreeTexture): { dispose(): void };
  decode(source: ExternalTexture, role: TextureRole): void;
  encode(
    source: ThreeTexture,
    options: ViewColor,
    edges?: RenderTarget,
    selection?: OutlineField,
    ink?: InkInput,
  ): void;
}

interface OpaqueSnapshot {
  readonly target: RenderTarget;
  readonly color: boolean;
  readonly filter: OpaqueFilter;
  readonly pyramid?: { bytes: number; scratch: RenderTarget };
  readonly split?: boolean;
  /** Return the number of extra resolves required by this copy. */
  copy(split: boolean): number;
}

/** Use the first actual transparent slot in Three's main render list, including glass
 * that does not read the snapshot. Keep every caster in the shadow lists. */
function captureBeforeTransparency(
  renderer: SpatialDevice["renderer"],
  linear: RenderTarget,
  scene: Scene,
  camera: Camera,
  afterOpaque: () => void,
  force: boolean,
) {
  const before = new Map<Object3D, Object3D["onBeforeRender"]>();
  const transparent = (material: Material) => material.visible && material.transparent;
  function restore() {
    for (const [object, callback] of before) object.onBeforeRender = callback;
    before.clear();
  }
  let captured = false;
  const processOpaque = () => {
    restore();
    afterOpaque();
    captured = true;
  };
  const capture: Object3D["onBeforeRender"] = function (this: Object3D, ...args) {
    const original = before.get(this)!;
    const [, , eye, , material] = args;
    if (material.transparent && eye === camera && renderer.getRenderTarget() === linear) {
      processOpaque();
    }
    original.apply(this, args);
  };
  try {
    scene.traverseVisible((object) => {
      const material = (object as { material?: Material | Material[] }).material;
      if (
        !material ||
        !(Array.isArray(material) ? material.some(transparent) : transparent(material))
      )
        return;
      before.set(object, object.onBeforeRender);
      object.onBeforeRender = capture;
    });
    renderer.render(scene, camera);
    // An opaque-only scene reaches the end without a transparent callback.
    if (force && !captured) processOpaque();
    return captured;
  } finally {
    restore();
  }
}

function snapshotBytes({ target, pyramid }: OpaqueSnapshot) {
  const color = target.textures.length ? bytesOf(target.texture) : 0;
  return color + (target.depthTexture ? bytesOf(target.depthTexture) : 0) + (pyramid?.bytes ?? 0);
}

interface Picture<T extends RenderTarget> {
  readers: number;
  contact?: SurfaceTargets<T>;
  ripples?: RippleTargets<T>;
  wboit?: ReturnType<typeof weightedTarget<T>>;
  wboitId?: number;
  surface?: SurfaceTargets<T>;
  outlines?: OutlineTargets<T>;
  reflections?: ReflectionTargets<T>;
  hiz?: DepthPyramid<T>;
  culling?: GpuOcclusion<T>;
  software?: import("./occlusionGL").SoftwareOcclusion;
  occlusion?: SpatialOcclusionDiagnostic;
  indirect?: IndirectTargets<T>;
  scattering?: ScatteringTargets<T>;
  optics?: OpticsTargets<T>;
  meter?: ExposureMeter;
  ev?: ThreeTexture;
  meterId?: number;
  surfaceFrame?: number;
  opaque?: OpaqueSnapshot;
  opaqueFrame?: {
    frame: number;
    helpers: boolean;
    reflection?: ReflectionSettings;
    indirect?: IndirectSettings;
  };
  destinationResolve?: DestinationSnapshot;
  resolves: number;
  destinationId?: number;
  linear: T;
  display: T;
  published?: Published;
  linearId?: number;
  displayId?: number;
  publishedId?: number;
  opaqueId?: number;
  pyramidId?: number;
}

interface SampleVersion {
  views?: Map<string, SampleView>;
  references: number;
  ledgerId?: number;
  baselineReaders?: number;
}

interface MaterialSample extends SampleVersion {
  readonly texture: DataTexture | DataArrayTexture | CompressedTexture;
  state: "published" | "retired";
}

interface Sample<T> extends SampleVersion {
  target: T;
  borrowed?: ExternalTexture;
  readonly producer: Texture;
  readonly map: Map<Texture, Sample<T>>;
  defaultBinding?: boolean;
  state: "dirty" | "published" | "retired";
  dispose(): void;
}

interface SampleView {
  readonly texture: ExternalTexture;
  used: boolean;
  readers: number;
  dispose(): void;
}

interface ModelView {
  readonly texture: ExternalTexture;
  references: number;
  release(): void;
  dispose(): void;
}

interface ModelSampler {
  current: ModelView;
  readonly variants: Map<number, ModelView>;
  dispose(): void;
}

export function spatialDevice<T extends RenderTarget, Cube extends RenderTarget>(
  transfer: Transfer<T, Cube>,
): SpatialDevice {
  const { pixi, Target, samples, enter, leave } = transfer;
  const webGPU = pixi.name === "webgpu";
  let allowHdr = true;
  function spatialProfile(tier: QualityTier) {
    return qualityRenderProfile(tier, allowHdr && caps().halfFloatTargets, "3d");
  }
  function sampleCount(
    requested = samples,
    tier = quality ?? pickQuality(caps()),
    stencil = false,
  ) {
    if (requested <= 1) return 0;
    const hdr = spatialProfile(tier).linearHdr;
    return transfer.supportedSamples?.(requested, hdr, stencil) ?? (requested === 4 ? 4 : 0);
  }
  let captures = 0;
  let scenePasses = 0;
  let geometry: SurfaceGeometry<T> | undefined;
  let debugViews: import("./debugViews").DebugViews<T> | undefined;
  let reflections: ReflectionPipeline<T> | undefined;
  let ripplePass: RipplePass<T> | undefined;
  let depthReducer: DepthReducer<T> | undefined;
  let indirectPipeline: IndirectPipeline<T> | undefined;
  let scatterPass: ScatteringPass<T> | undefined;
  let silhouettes: Silhouettes<T> | undefined;
  let optics: OpticsPipeline<T> | undefined;
  const skippedSceneInputs: string[] = [];
  const pictures = new Map<object, Picture<T>>();
  // Mirrors render before the primary view selects its stencil and MSAA attachments.
  const planars = new Map<object, PlanarTargets<T>>();
  const skies = new Map<Scene, ReturnType<typeof createSky>>();
  let physical: PhysicalSkies | undefined;
  const modelSamplers = new Map<ExternalTexture, ModelSampler>();
  const modelViews = new WeakMap<ThreeTexture, ModelView>();
  const inputs = {
    color: new Map<Texture, Sample<T>>(),
    premultiplied: new Map<Texture, Sample<T>>(),
    data: new Map<Texture, Sample<T>>(),
    environment: new Map<Texture, Sample<T>>(),
  };
  // Sharing a conversion requires the same color transfer and mip allocation.
  // UV transforms, wrap modes and anisotropy only affect the sampling view.
  const mipTargets = {
    color: new Map<Texture, Sample<T>>(),
    premultiplied: new Map<Texture, Sample<T>>(),
    data: new Map<Texture, Sample<T>>(),
  };
  const inputMaps = [...Object.values(inputs), ...Object.values(mipTargets)];
  const views = new Map<ThreeTexture, SampleView>();
  const wraps = {
    clamp: ClampToEdgeWrapping,
    repeat: RepeatWrapping,
    mirror: MirroredRepeatWrapping,
  };
  const regions = new WeakMap<TextureSource, Map<string, { input: Texture; users: number }>>();
  const regionRefs = new Map<Texture, { input: Texture; release: () => void }>();

  // Multiple asset handles may describe exactly the same rectangle on an atlas.
  // Its stable representative outlives any one handle, including the first one.
  function regionOf(texture: Texture) {
    if (texture instanceof RenderTexture) return texture;
    const ref = regionRefs.get(texture);
    if (ref) return ref.input;
    const { source, frame, orig, trim, rotate } = texture;
    const key = [
      frame.x,
      frame.y,
      frame.width,
      frame.height,
      orig.width,
      orig.height,
      trim?.x,
      trim?.y,
      trim?.width,
      trim?.height,
      rotate,
    ].join("/");
    let byRegion = regions.get(source);
    if (!byRegion) regions.set(source, (byRegion = new Map()));
    let region = byRegion.get(key);
    if (!region) {
      const input = new Texture({
        source,
        frame: frame.clone(),
        orig: orig.clone(),
        trim: trim?.clone(),
        rotate,
      });
      byRegion.set(key, (region = { input, users: 0 }));
    }
    region.users++;
    const release = () => {
      texture.off("update", release).off("destroy", release);
      source.off("unload", release);
      regionRefs.delete(texture);
      if (--region.users === 0) {
        byRegion.delete(key);
        region.input.destroy();
      }
    };
    regionRefs.set(texture, { input: region.input, release });
    source.on("unload", release);
    texture.on("update", release).on("destroy", release);
    return region.input;
  }
  // Coverage reads may outlive their input, especially for a frozen portrait.
  const versions = new Map<ThreeTexture, Sample<T> | MaterialSample>();
  const environments = new EnvironmentMaps(
    () => transfer.createFilter(caps().halfFloatTargets),
    enter,
    leave,
  );
  let environmentPass: EnvironmentPipeline | undefined;
  function environmentPipeline() {
    if (!transfer.createEnvironmentPass)
      throw new Error("[render-pixi] missing environment pipeline");
    return (environmentPass ??= transfer.createEnvironmentPass());
  }
  const scratch = new TargetPool();
  const converted = new Set<T>();
  const free = new Map<Texture, T>();
  const materials = new Map<TextureSource, Partial<Record<MaterialRole, MaterialSample>>>();
  const ids = new WeakMap<T, number>();
  const conversionBytes = (target: T) => bytesOf(target.texture);
  function dropTarget(target: T) {
    if (!converted.delete(target)) return;
    const id = ids.get(target);
    if (id !== undefined) ledger?.release(id);
    target.dispose();
  }
  function dropFree(texture: Texture) {
    const target = free.get(texture);
    if (!target) return;
    free.delete(texture);
    texture.off("destroy", dropFree).off("update", dropFree);
    dropTarget(target);
  }
  let capabilities: SpatialCaps | undefined;
  let quality: QualityTier | undefined;
  let ledger: PhysicalResourceLedger | undefined;
  let lightBuffers: LocalLightBuffers | undefined;
  let areaLights: ReturnType<typeof prepareAreaLights> | undefined;
  let nextReaderId = 1;

  function prepareAreaTables(scene: Scene) {
    if (areaLights || !lightingView(scene)?.areaLights) return;
    areaLights = prepareAreaLights(transfer.renderer, caps().float32Filterable, transfer.setLTC);
    areaLights.track(ledger);
  }

  function linearDepthBytes(linear: T) {
    // r188 also allocates a single-sample depth attachment on the WebGL resolve FBO.
    const { renderer } = transfer;
    const extra =
      linear.samples > 0 &&
      "extensions" in renderer &&
      !renderer.extensions.has("WEBGL_multisampled_render_to_texture");
    return linear.width * linear.height * 4 * (Math.max(1, linear.samples) + Number(extra));
  }

  function linearBytes(linear: T) {
    return bytesOf(linear.texture) * (1 + linear.samples) + linearDepthBytes(linear);
  }

  function trackPicture(picture: Picture<T>): void {
    if (!ledger?.tracking) return;
    const { linear, display, opaque } = picture;
    const pixels = linear.width * linear.height;
    const colorBytes = linear.texture.type === HalfFloatType ? 8 : 4;
    const displayBytes = display.texture.type === HalfFloatType ? 8 : 4;
    if (!ledger.isLive(picture.linearId)) {
      picture.linearId = ledger.create({
        resourceClass: "target",
        owner: "spatial.view.linear",
        bytes: linearBytes(linear),
        pass: "world3D",
      });
    }
    if (!ledger.isLive(picture.displayId)) {
      picture.displayId = ledger.create({
        resourceClass: "target",
        owner: "spatial.view.display",
        bytes: pixels * displayBytes,
        pass: "world3D.encode",
      });
    }
    if (picture.published && webGPU && !ledger.isLive(picture.publishedId))
      picture.publishedId = ledger.create({
        resourceClass: "texture",
        owner: "spatial.view.published",
        bytes: pixels * displayBytes,
      });
    if (picture.destinationResolve && !ledger.isLive(picture.destinationId))
      picture.destinationId = ledger.create({
        resourceClass: linear.samples ? "target" : "texture",
        owner: "spatial.view.destination",
        bytes: pixels * colorBytes,
      });
    if (picture.wboit && !ledger.isLive(picture.wboitId))
      picture.wboitId = ledger.create({
        resourceClass: "target",
        owner: "spatial.view.wboit",
        bytes: picture.wboit.bytes,
        pass: "world3D",
      });
    picture.surface?.track(ledger);
    picture.contact?.track(ledger);
    picture.outlines?.track(ledger);
    picture.reflections?.track(ledger);
    picture.hiz?.track(ledger);
    picture.culling?.track(ledger);
    picture.ripples?.track(ledger);
    picture.indirect?.track(ledger);
    picture.scattering?.track(ledger);
    picture.optics?.track(ledger);
    if (picture.meter && !ledger.isLive(picture.meterId))
      picture.meterId = ledger.create({
        resourceClass: "target",
        owner: "spatial.view.exposure",
        bytes: picture.meter.bytes,
        pass: "world3D",
      });
    if (opaque?.pyramid && !ledger.isLive(picture.pyramidId))
      picture.pyramidId = ledger.create({
        resourceClass: "target",
        owner: "spatial.view.pyramid.scratch",
        pass: "world3D",
        bytes: bytesOf(opaque.pyramid.scratch.texture),
      });
    if (opaque && !ledger.isLive(picture.opaqueId))
      picture.opaqueId = ledger.create({
        resourceClass: "target",
        owner: "spatial.view.opaque",
        bytes:
          snapshotBytes(opaque) - (opaque.pyramid ? bytesOf(opaque.pyramid.scratch.texture) : 0),
        pass: "world3D.opaque",
      });
  }

  function trackTexture(target: T) {
    if (!ledger?.tracking) return;
    const previous = ids.get(target);
    if (ledger.isLive(previous)) return previous;
    const id = ledger.create({
      resourceClass: "texture",
      owner: "spatial.sample",
      bytes: conversionBytes(target),
    });
    ids.set(target, id);
    return id;
  }

  function releaseMaterial(source: TextureSource) {
    const samples = materials.get(source)!;
    materials.delete(source);
    source.off("unload", releaseMaterial);
    for (const sample of Object.values(samples)) {
      sample.state = "retired";
      releaseVersion(sample);
    }
  }

  function uploadTexture(texture: ThreeTexture) {
    enter();
    try {
      transfer.renderer.initTexture(texture);
    } finally {
      leave();
    }
  }

  function validateMaterialTexture(source: TextureSource) {
    // Invalid storage can fail asynchronously on WebGPU or only set a WebGL error flag.
    const { width, height, arrayLayerCount } = source;
    const { maxTextureDimension2D: edge, maxTextureArrayLayers: layers } = caps().limits;
    if (width > edge || height > edge || arrayLayerCount > layers) {
      const backend = webGPU ? "WebGPU" : "WebGL2";
      throw new Error(
        `[render-pixi] ${source.label}: material texture ${width}x${height}x${arrayLayerCount} exceeds ${backend} limits (${edge}x${edge}, ${layers} array layers)`,
      );
    }
  }

  function materialSample(source: TextureSource, role: MaterialRole = "material"): MaterialSample {
    const samples = materials.get(source);
    if (samples?.[role]) return samples[role];
    validateMaterialTexture(source);
    // The asset owns the immutable, bottom-up bytes. Only Three uploads them.
    const { resource, width, height, arrayLayerCount } = source;
    const chain = spatialAstc.get(source);
    const hdr = source.format === "rgba16float";
    const texture = hdr
      ? panoramaTexture(resource, width, height, caps().halfFloatTargets)
      : chain
        ? compressedTexture(chain)
        : source.viewDimension === "2d-array"
          ? new DataArrayTexture(resource, width, height, arrayLayerCount)
          : new DataTexture(resource, width, height);
    if (texture instanceof CompressedTexture) {
      const { minFilter, magFilter } = samplingFilters(
        source,
        source.minFilter === "linear",
        false,
      );
      texture.minFilter = minFilter;
      texture.magFilter = magFilter;
    } else if (texture instanceof DataArrayTexture) {
      // Packed heights use integer loads. Nearest, level-zero storage also
      // keeps r188 from binding an unused sampler on WebGPU.
      if (role === "material") {
        texture.wrapS = texture.wrapT = RepeatWrapping;
        texture.magFilter = LinearFilter;
        texture.minFilter = LinearMipmapLinearFilter;
        texture.generateMipmaps = true;
      }
    } else if (!hdr) {
      // Splat bytes are four independent coefficients. Filter and build mips in linear RGBA8.
      if (role !== "weights") texture.colorSpace = SRGBColorSpace;
      const mipmapped = source.minFilter === "linear" && source.magFilter === "linear";
      Object.assign(texture, samplingFilters(source, mipmapped, false));
    }
    texture.needsUpdate = true;
    // External sampler views bind the native storage immediately.
    try {
      uploadTexture(texture);
    } catch (error) {
      texture.dispose();
      throw error;
    }
    const sample: MaterialSample = { texture, references: 1, state: "published" };
    if (samples) samples[role] = sample;
    else {
      materials.set(source, { [role]: sample });
      source.on("unload", releaseMaterial);
    }
    versions.set(texture, sample);
    trackSample(sample);
    return sample;
  }

  function trackSample(sample: Sample<T> | MaterialSample) {
    if (!ledger?.tracking) return;
    if ("texture" in sample) {
      if (!ledger.isLive(sample.ledgerId)) {
        sample.ledgerId = ledger.create({
          resourceClass: "texture",
          owner:
            sample.texture.mapping === EquirectangularReflectionMapping
              ? "spatial.environment.panorama"
              : sample.texture instanceof DataArrayTexture
                ? "spatial.layers"
                : sample.texture instanceof CompressedTexture
                  ? "spatial.astc"
                  : sample.texture.colorSpace === SRGBColorSpace
                    ? "spatial.srgba"
                    : "spatial.weights",
          bytes: bytesOf(sample.texture),
        });
        sample.baselineReaders = 0;
      }
      return;
    }
    if (!converted.has(sample.target)) return;
    if (ledger.isLive(sample.ledgerId)) return;
    sample.ledgerId = trackTexture(sample.target);
    sample.baselineReaders = 0;
  }

  function pictureBytes(picture: Picture<T>): number {
    const { linear, display, published, opaque } = picture;
    const pixels = linear.width * linear.height;
    const displayBytes = display.texture.type === HalfFloatType ? 8 : 4;
    let bytes = linearBytes(linear);
    if (opaque) bytes += snapshotBytes(opaque);
    if (picture.wboit) bytes += picture.wboit.bytes;
    if (picture.surface) bytes += picture.surface.bytes;
    if (picture.contact) bytes += picture.contact.bytes;
    if (picture.outlines) bytes += picture.outlines.bytes;
    if (picture.reflections) bytes += picture.reflections.bytes;
    if (picture.hiz) bytes += picture.hiz.bytes;
    if (picture.ripples) bytes += picture.ripples.bytes;
    if (picture.indirect) bytes += picture.indirect.bytes;
    if (picture.scattering) bytes += picture.scattering.bytes;
    if (picture.optics) bytes += picture.optics.bytes;
    if (picture.meter) bytes += picture.meter.bytes;
    if (picture.destinationResolve) bytes += bytesOf(picture.destinationResolve.texture);
    bytes += display.width * display.height * displayBytes;
    if (published && webGPU) bytes += pixels * displayBytes;
    return bytes;
  }

  function caps() {
    return (capabilities ??= transfer.caps());
  }

  function anisotropy(texture: ThreeTexture, requested = 0, tier = quality) {
    return trilinear(texture)
      ? spatialAnisotropy(tier ?? pickQuality(caps()), caps(), requested)
      : 1;
  }

  // Each glTF binding fixes the physical image, UV transform, wrap and filters.
  // Only the effective anisotropy can differ between displayed pictures.
  function acquireModelView(
    source: ExternalTexture,
    variants: Map<number, ModelView>,
    limit: number,
  ) {
    const prior = variants.get(limit);
    if (prior) {
      prior.references++;
      return prior;
    }
    const texture = modelView(source, limit);
    const binding = transfer.bindSampler(texture, textureStorage(source));
    const view: ModelView = {
      texture,
      references: 1,
      release() {
        if (--view.references === 0) view.dispose();
      },
      dispose() {
        if (!variants.delete(limit)) return;
        modelViews.delete(texture);
        binding.dispose();
        texture.dispose();
        texture.sourceTexture = null;
      },
    };
    variants.set(limit, view);
    modelViews.set(texture, view);
    return view;
  }

  function setQuality(tier: QualityTier) {
    if (quality === tier) return;
    const changes: { source: ExternalTexture; sampler: ModelSampler; next: ModelView }[] = [];
    // Allocate before publication so a failure preserves every live material.
    try {
      for (const [source, sampler] of modelSamplers) {
        const limit = anisotropy(source, 0, tier);
        if (sampler.current.texture.anisotropy === limit) continue;
        const next = acquireModelView(source, sampler.variants, limit);
        changes.push({ source, sampler, next });
      }
    } catch (error) {
      for (const { next } of changes) next.release();
      throw error;
    }
    for (const { source, sampler, next } of changes) {
      selectModelView(source, next.texture);
      sampler.current.release();
      sampler.current = next;
    }
    quality = tier;
  }

  // Private draws need the same quality and active volumes as the next picture.
  // Only a presented frame advances Three's clock and ages shared resources.
  function prepareViews(tier: QualityTier) {
    captures = scenePasses = 0;
    setQuality(tier);
    transfer.volumes?.beginFrame(ledger);
  }

  function pictureFor(
    key: object,
    width: number,
    height: number,
    multisampling: number,
    hdr: boolean,
    linearOutput?: boolean,
    stencil?: boolean,
  ) {
    const type = hdr ? HalfFloatType : UnsignedByteType;
    const displayType = linearOutput && hdr ? HalfFloatType : UnsignedByteType;
    let picture = pictures.get(key);
    const linear = () =>
      new Target(width, height, {
        type,
        samples: multisampling,
        resolveDepthBuffer: false,
        resolveStencilBuffer: false,
        stencilBuffer: !!stencil,
        depthTexture: spatialDepthTexture(width, height, caps().reversedZ, stencil),
      });
    if (
      !picture ||
      picture.linear.texture.type !== type ||
      picture.linear.samples !== multisampling ||
      picture.display.texture.type !== displayType ||
      picture.display.width !== width ||
      picture.display.height !== height ||
      picture.published?.texture.destroyed
    ) {
      releasePicture(key);
      picture = {
        readers: 0,
        resolves: 0,
        linear: linear(),
        display: new Target(width, height, { type: displayType, depthBuffer: false }),
      };
      pictures.set(key, picture);
    } else if (stencil !== undefined && picture.linear.stencilBuffer !== stencil) {
      // These attachments reference the old depth or framebuffer. Keep the published
      // color and exposure history when a focus comes and goes.
      releaseSnapshot(picture);
      releaseWeighted(picture);
      releaseDestination(picture);
      picture.linear.dispose();
      if (picture.linearId !== undefined) ledger?.release(picture.linearId);
      picture.linearId = undefined;
      picture.linear = linear();
    }
    trackPicture(picture);
    return picture;
  }

  function releaseSnapshot(picture: Picture<T>) {
    if (picture.opaqueId !== undefined) ledger?.release(picture.opaqueId);
    if (picture.pyramidId !== undefined) ledger?.release(picture.pyramidId);
    picture.opaque?.pyramid?.scratch.dispose();
    picture.opaque?.target.dispose();
    picture.opaque = picture.opaqueFrame = undefined;
    picture.opaqueId = picture.pyramidId = undefined;
  }

  function releaseWeighted(picture: Picture<T>) {
    picture.wboit?.target.dispose();
    if (picture.wboitId !== undefined) ledger?.release(picture.wboitId);
    picture.wboitId = picture.wboit = undefined;
  }

  function releaseDestination(picture: Picture<T>) {
    picture.destinationResolve?.dispose();
    if (picture.destinationId !== undefined) ledger?.release(picture.destinationId);
    picture.destinationId = picture.destinationResolve = undefined;
  }

  function releaseMeter(picture: Picture<T>) {
    picture.meter?.dispose();
    if (picture.meterId !== undefined) ledger?.release(picture.meterId);
    picture.meter = picture.ev = picture.meterId = undefined;
  }

  function release(key: object, reason?: "frozen") {
    const picture = pictures.get(key);
    if (reason === "frozen") {
      // Metering, waves and planar projections carry history into the next refresh.
      // A lighting inspection can still be reading the last linear target.
      if (
        !picture ||
        picture.readers ||
        picture.meter ||
        picture.ripples ||
        picture.culling ||
        picture.software ||
        planars.get(key)?.bytes
      )
        return;
      const format = {
        hdr: picture.linear.texture.type === HalfFloatType,
        samples: Math.max(1, picture.linear.samples),
      };
      releasePicture(key);
      return format;
    }
    releasePlanars(key);
    releasePicture(key);
    return undefined;
  }

  function releasePlanars(key: object) {
    const slots = planars.get(key);
    if (!slots) return;
    planars.delete(key);
    slots.dispose(ledger);
  }

  function releasePicture(key: object) {
    const picture = pictures.get(key);
    if (!picture) return;
    pictures.delete(key);
    if (picture.linearId !== undefined) ledger?.release(picture.linearId);
    if (picture.displayId !== undefined) ledger?.release(picture.displayId);
    if (picture.publishedId !== undefined) ledger?.release(picture.publishedId);
    releaseSnapshot(picture);
    releaseDestination(picture);
    releaseWeighted(picture);
    picture.published?.dispose();
    picture.display.dispose();
    picture.linear.dispose();
    releaseMeter(picture);
    picture.surface?.dispose(ledger);
    picture.contact?.dispose(ledger);
    picture.outlines?.dispose(ledger);
    picture.reflections?.dispose(ledger);
    picture.hiz?.dispose(ledger);
    picture.culling?.dispose(ledger);
    picture.ripples?.dispose(ledger);
    picture.indirect?.dispose(ledger);
    picture.scattering?.dispose(ledger);
    picture.optics?.dispose(ledger);
  }

  function drawContact(
    owner: Pick<Picture<T>, "contact">,
    contact: TerrainContact | undefined,
    scene: Scene,
    camera: Camera,
    width: number,
    height: number,
  ) {
    const prior = owner.contact;
    if (prior && (!contact || prior.target.width !== width || prior.target.height !== height)) {
      prior.dispose(ledger);
      owner.contact = undefined;
    }
    if (!contact) return;
    const field = (owner.contact ??= new SurfaceTargets(
      Target,
      width,
      height,
      camera.reversedDepth,
      undefined,
      false,
      true,
      "terrainContact",
    ));
    if (ledger?.tracking) field.track(ledger);
    geometry ??= new SurfaceGeometry(transfer.createSurface());
    transfer.bind(field.target);
    const override = scene.overrideMaterial;
    scene.overrideMaterial = null;
    try {
      geometry.render(transfer.renderer, scene, camera, contact.roots, undefined, true);
      contact.target = field.target;
    } finally {
      scene.overrideMaterial = override;
    }
  }

  function restore() {
    transfer.volumes?.dispose(ledger);
    lightBuffers?.dispose();
    lightBuffers = undefined;
    areaLights?.release(ledger);
    areaLights = undefined;
    capabilities = undefined;
    debugViews?.dispose(ledger);
    debugViews = undefined;
    quality = undefined;
    for (const source of materials.keys()) releaseMaterial(source);
    physical?.dispose();
    physical = undefined;
    environmentPass?.dispose();
    environmentPass = undefined;
    environments.dispose();
    for (const ref of regionRefs.values()) ref.release();
    for (const sampler of modelSamplers.values()) sampler.dispose();
    for (const key of pictures.keys()) releasePicture(key);
    for (const key of planars.keys()) releasePlanars(key);
    geometry?.dispose();
    geometry = undefined;
    silhouettes?.dispose();
    silhouettes = undefined;
    reflections?.dispose();
    reflections = undefined;
    ripplePass?.dispose();
    ripplePass = undefined;
    depthReducer?.dispose();
    depthReducer = undefined;
    indirectPipeline?.dispose();
    indirectPipeline = undefined;
    scatterPass?.dispose();
    scatterPass = undefined;
    optics?.dispose();
    optics = undefined;
    for (const scene of skies.keys()) releaseSky(scene);
    for (const map of inputMaps) {
      for (const sample of map.values()) sample.dispose();
    }
    for (const texture of free.keys()) dropFree(texture);
    for (const view of views.values()) view.dispose();
    for (const target of converted) dropTarget(target);
    versions.clear();
    scratch.dispose();
  }

  function disposeSky(event: { target: Scene }) {
    releaseSky(event.target);
  }

  function releaseSky(scene: Scene) {
    scene.removeEventListener("dispose", disposeSky);
    skies.get(scene)?.dispose();
    skies.delete(scene);
  }

  function bindSky(scene: Scene, camera: Camera, width: number, height: number) {
    const map = scene.background;
    if (!map || !("mapping" in map) || map.mapping !== EquirectangularReflectionMapping) return;
    let sky = skies.get(scene);
    if (!sky) {
      sky = createSky(transfer.createSkyShader);
      skies.set(scene, sky);
      scene.addEventListener("dispose", disposeSky);
    }
    return sky.attach(scene, camera, map, width, height);
  }

  function samplingFilters(source: TextureSource, generateMipmaps: boolean, environment: boolean) {
    const magFilter = !environment && source.magFilter === "nearest" ? NearestFilter : LinearFilter;
    const minNearest = !environment && source.minFilter === "nearest";
    let minFilter: ThreeTexture["minFilter"] = minNearest ? NearestFilter : LinearFilter;
    if (generateMipmaps)
      minFilter =
        !environment && source.mipmapFilter === "nearest"
          ? LinearMipmapNearestFilter
          : LinearMipmapLinearFilter;
    return { magFilter, minFilter, generateMipmaps } as const;
  }

  function createSample(
    texture: Texture,
    map: Map<Texture, Sample<T>>,
    role: TextureRole,
    generateMipmaps: boolean,
  ): Sample<T> {
    const { source } = texture;
    const invalidate = () => {
      sample.state = "dirty";
    };
    const dispose = () => {
      if (sample.state === "retired") return;
      sample.state = "retired";
      map.delete(texture);
      texture.off("destroy", dispose).off("update", dispose);
      source.off("unload", unload).off("update", invalidate).off("styleChange", unload);
      sample.borrowed?.dispose();
      sample.borrowed = undefined;
      releaseVersion(sample);
    };
    const unload = () => {
      dropFree(texture);
      dispose();
    };
    const targetWidth = Math.round(texture.width * source.resolution);
    const targetHeight = Math.round(texture.height * source.resolution);
    const environment = map === inputs.environment;
    const { magFilter, minFilter } = samplingFilters(source, generateMipmaps, environment);
    let target = role === "color" ? free.get(texture) : undefined;
    if (
      target &&
      (target.width !== targetWidth ||
        target.height !== targetHeight ||
        target.texture.magFilter !== magFilter ||
        target.texture.minFilter !== minFilter)
    ) {
      dropFree(texture);
      target = undefined;
    }
    if (target) {
      texture.off("destroy", dropFree).off("update", dropFree);
      free.delete(texture);
    } else {
      target = new Target(targetWidth, targetHeight, {
        type: UnsignedByteType,
        depthBuffer: false,
        anisotropy: 1,
        magFilter,
        minFilter,
        generateMipmaps,
        ...(role !== "data" && { colorSpace: SRGBColorSpace }),
        ...(environment && { mapping: EquirectangularReflectionMapping, wrapS: RepeatWrapping }),
      });
      converted.add(target);
    }
    const sample: Sample<T> = {
      target,
      producer: texture,
      map,
      references: 1,
      state: "dirty",
      dispose,
    };
    texture.on("destroy", dispose).on("update", dispose);
    source.on("unload", unload).on("update", invalidate).on("styleChange", unload);
    map.set(texture, sample);
    versions.set(sample.target.texture, sample);
    return sample;
  }

  function sampledTexture(
    sample: Sample<T> | MaterialSample,
    sampling?: Sampling | "sky",
  ): ThreeTexture {
    const owner = "texture" in sample ? sample.texture : sample.target.texture;
    const limit = sampling === "sky" ? 1 : anisotropy(owner, sampling?.anisotropy);
    if (!sampling && limit === 1) return owner;
    const bindings = (sample.views ??= new Map());
    const key =
      sampling === "sky"
        ? "sky"
        : sampling
          ? [
              sampling.wrapU,
              sampling.wrapV,
              sampling.uvScaleX,
              sampling.uvScaleY,
              sampling.uvOffsetX,
              sampling.uvOffsetY,
              sampling.channel ?? 0,
              limit,
            ].join("/")
          : String(limit);
    const prior = bindings.get(key);
    if (prior) {
      prior.used = true;
      return prior.texture;
    }
    const texture = sampleView(owner);
    texture.anisotropy = limit;
    if (sampling === "sky") {
      // Keep the native image and any material samplers. The sky owns only its wrap and filtering.
      texture.mapping = EquirectangularReflectionMapping;
      texture.wrapS = RepeatWrapping;
      texture.magFilter = LinearFilter;
      texture.minFilter =
        owner.generateMipmaps || owner.mipmaps.length > 1 ? LinearMipmapLinearFilter : LinearFilter;
    } else if (sampling) {
      texture.channel = sampling.channel ?? 0;
      texture.wrapS = wraps[sampling.wrapU];
      texture.wrapT = wraps[sampling.wrapV];
      texture.repeat.set(sampling.uvScaleX, sampling.uvScaleY);
      texture.offset.set(sampling.uvOffsetX, sampling.uvOffsetY);
      texture.updateMatrix();
    }
    const binding = transfer.bindSampler(texture, owner);
    const view: SampleView = {
      texture,
      used: true,
      readers: 0,
      dispose() {
        bindings.delete(key);
        views.delete(texture);
        if (sampling === "sky") environments.release(texture);
        binding.dispose();
        texture.dispose();
        texture.sourceTexture = null;
        // Default conversions live with their producer. Transformed-only
        // conversions retire with their last sampler, including live target mips.
        if ("target" in sample && !sample.defaultBinding && !bindings.size) sample.dispose();
      },
    };
    bindings.set(key, view);
    views.set(texture, view);
    return texture;
  }

  function materialPanorama(source: TextureSource, role: "sky" | "environment") {
    const sample = materialSample(source);
    const map =
      sample.texture.mapping === EquirectangularReflectionMapping
        ? sample.texture
        : sampledTexture(sample, "sky");
    activeDiagnostic(pixi)?.read(source);
    return role === "sky" ? map : environments.filter(map);
  }

  function releaseVersion(sample: Sample<T> | MaterialSample) {
    if (--sample.references > 0) {
      if (sample.state === "retired" && sample.ledgerId !== undefined) {
        ledger?.retire(sample.ledgerId);
      }
      return;
    }
    if (sample.views) for (const view of sample.views.values()) view.dispose();
    if ("texture" in sample) {
      versions.delete(sample.texture);
      environments.release(sample.texture);
      if (sample.ledgerId !== undefined) ledger?.release(sample.ledgerId);
      sample.texture.dispose();
      if (sample.texture instanceof CompressedTexture) sample.texture.mipmaps = [];
      else sample.texture.image.data = null;
      return;
    }
    versions.delete(sample.target.texture);
    environments.release(sample.target.texture);
    const { target, producer, map } = sample;
    const active = map.get(producer);
    if (
      (map === inputs.color || map === mipTargets.color) &&
      active?.defaultBinding &&
      !producer.destroyed &&
      converted.has(target) &&
      active.target.width === target.width &&
      active.target.height === target.height &&
      !free.has(producer)
    ) {
      free.set(producer, target);
      producer.once("destroy", dropFree).once("update", dropFree);
      if (sample.ledgerId !== undefined) ledger?.reuse(sample.ledgerId);
    } else dropTarget(target);
  }

  function borrow(input: Texture) {
    const borrowed = new ExternalTexture(transfer.borrow(input));
    borrowed.generateMipmaps = false;
    borrowed.minFilter = LinearFilter;
    return borrowed;
  }

  function decode(borrowed: ExternalTexture, target: T, role: TextureRole) {
    enter();
    try {
      transfer.bind(target);
      transfer.decode(borrowed, role);
    } finally {
      leave();
    }
  }

  function convert(texture: Texture, sample: Sample<T>, role: TextureRole) {
    const { target } = sample;
    const { source, frame } = texture;
    if (
      !source.antialias &&
      !texture.trim &&
      !texture.rotate &&
      frame.x === 0 &&
      frame.y === 0 &&
      frame.width === source.width &&
      frame.height === source.height &&
      (texture instanceof RenderTexture ||
        (source.alphaMode !== "no-premultiply-alpha" && source.uploadMethodId === "image"))
    ) {
      sample.borrowed ??= borrow(texture);
      decode(sample.borrowed, target, role);
      return;
    }
    // Let Pixi expand trimmed/rotated atlas frames and resolve multisample renderbuffers.
    const { width, height } = target;
    const input = scratch.acquire({ width, height });
    const sprite = new Sprite({ texture, width, height });
    let borrowed: ExternalTexture | undefined;
    try {
      pixi.render({ container: sprite, target: input, clear: true, clearColor: [0, 0, 0, 0] });
      borrowed = borrow(input);
      decode(borrowed, target, role);
    } finally {
      borrowed?.dispose();
      sprite.destroy();
      // GlRenderTargetSystem.resetState keeps the current target. Shader warmup
      // reads its color attachments before another Pixi draw can replace it.
      if (pixi.name === "webgl" && transfer.available)
        pixi.renderTarget.bind({ target: pixi.view.texture, clear: false });
      scratch.release(input);
    }
  }

  return {
    backend: webGPU ? "webgpu" : "webgl2",
    profile: spatialProfile,
    get allowHdr() {
      return allowHdr;
    },
    set allowHdr(value: boolean) {
      allowHdr = value;
    },
    get shadingTier() {
      return quality ?? pickQuality(caps());
    },
    setQuality,
    bindSky,
    physicalSky(request) {
      if (!physical) {
        let volumeSupport: boolean | undefined;
        physical = new PhysicalSkies(environmentPipeline(), environments, {
          webGPU,
          enter,
          leave,
          halfFloat: caps().halfFloatTargets,
          get volumeSupport() {
            return (volumeSupport ??= transfer.supportsAerialVolume?.() ?? false);
          },
        });
        physical.backfill(ledger);
      }
      return physical.prepare(request);
    },
    releasePhysicalSky(camera) {
      physical?.release(camera);
    },
    reflectionProbe(source) {
      return environments.probe(source, Target, environmentPipeline());
    },
    uploadModelTexture: uploadTexture,
    bindModelTextures(resources) {
      for (const texture of resources) {
        if (!(texture instanceof ExternalTexture) || modelSamplers.has(texture)) continue;
        if (textureStorage(texture) === texture) continue;
        enter();
        try {
          const variants = new Map<number, ModelView>();
          const current = acquireModelView(texture, variants, anisotropy(texture));
          selectModelView(texture, current.texture);
          const release = () => {
            modelSamplers.delete(texture);
            texture.removeEventListener("dispose", release);
            selectModelView(texture, texture);
            for (const view of variants.values()) view.dispose();
          };
          modelSamplers.set(texture, { current, variants, dispose: release });
          texture.addEventListener("dispose", release);
        } finally {
          leave();
        }
      }
    },
    attachLedger(nextLedger) {
      ledger = nextLedger;
      scratch.attachLedger(nextLedger);
      this.backfillResources?.();
    },
    resetExposure(key) {
      const picture = pictures.get(key);
      if (picture) picture.ev = undefined;
    },
    backfillResources() {
      scratch.backfill();
      environments.backfill(ledger);
      physical?.backfill(ledger);
      lightBuffers?.backfill(ledger);
      areaLights?.track(ledger);
      debugViews?.track(ledger);
      for (const target of converted) trackTexture(target);
      for (const picture of pictures.values()) trackPicture(picture);
      if (ledger?.tracking) {
        for (const slots of planars.values()) slots.track(ledger);
      }
      for (const sample of versions.values()) {
        trackSample(sample);
        if (!ledger?.tracking || sample.ledgerId === undefined) continue;
        const readers = sample.references - (sample.state === "retired" ? 0 : 1);
        const missing = readers - ledger.readersOf(sample.ledgerId).length;
        for (let i = 0; i < missing; i++) {
          sample.baselineReaders = (sample.baselineReaders ?? 0) + 1;
          ledger.addReader(sample.ledgerId, "coverage:baseline:" + sample.baselineReaders);
        }
        if (sample.state === "retired") ledger.retire(sample.ledgerId);
      }
    },
    createProgram: transfer.createProgram,
    createPlane: transfer.createPlane,
    validateMaterialTexture,
    prepareMaterialReplacement(previous, next) {
      const material = materials.get(previous.source);
      for (const role of materialRoles) if (material?.[role]) materialSample(next.source, role);
      const old = regionRefs.get(previous)?.input ?? previous;
      for (const role of ["color", "premultiplied", "data"] as const)
        if (inputs[role].has(old) || mipTargets[role].has(old))
          this.sample(next, role === "premultiplied" ? associatedRole(next.source) : role);
      if (inputs.environment.has(old)) this.sample(next, "environment");
    },
    viewMaterial: transfer.viewMaterial,
    copyLightLayout: transfer.copyLightLayout,
    retireLighting: transfer.retireLighting,
    setupDirectionalShadow: transfer.setupDirectionalShadow,
    setupLocalShadow: transfer.setupLocalShadow,
    createShadowPreview: transfer.createShadowPreview,
    createAtmosphere: transfer.createAtmosphere,
    onContextLoss: transfer.onContextLoss,
    particleCompute: transfer.particleCompute,
    volumes: transfer.volumes,
    skippedSceneInputs,
    allowSurface(key, frame, screenshot) {
      return screenshot
        ? pictures.get(key)?.surfaceFrame === frame
        : scenePasses < effectLimits[quality ?? pickQuality(caps())].scenePasses;
    },
    get captures() {
      return captures;
    },
    get available() {
      return transfer.available;
    },
    get crowd() {
      return transfer.crowd;
    },
    get renderer() {
      return transfer.renderer;
    },
    releaseDebugViews() {
      debugViews?.dispose(ledger);
      debugViews = undefined;
    },
    caps() {
      const { limits: _limits, ...hardware } = caps();
      return hardware;
    },
    remainingFragmentSlots(textures, samplers) {
      if ("gpu" in pixi) {
        const { limits } = pixi.gpu.device;
        return Math.min(
          limits.maxSampledTexturesPerShaderStage - textures,
          limits.maxSamplersPerShaderStage - samplers,
        );
      }
      return pixi.limits.maxTextures - textures;
    },
    enter,
    leave,
    release,
    restore,
    readLinearPixel(key, x, y) {
      const picture = pictures.get(key);
      if (!picture) throw new Error("Lighting view was released");
      enter();
      try {
        picture.readers++;
        return readLinearPixel(transfer.renderer, picture.linear, x, y)
          .then((color) => {
            if (pictures.get(key) !== picture) throw new Error("Lighting view was replaced");
            return color;
          })
          .finally(() => {
            picture.readers--;
          });
      } finally {
        leave();
      }
    },
    viewTargetInfo(key) {
      const picture = pictures.get(key);
      if (!picture) return undefined;
      const slots = planars.get(key);
      const { linear, wboit, opaque, destinationResolve } = picture;
      const linearColor = bytesOf(linear.texture);
      const destination = destinationResolve ? bytesOf(destinationResolve.texture) : 0;
      const pyramid = opaque?.pyramid?.bytes ?? 0;
      const captureBytes = opaque ? snapshotBytes(opaque) : 0;
      const weightedColor = wboit?.target.samples ? wboit.colorBytes : 0;
      return {
        bytes: pictureBytes(picture) + (slots?.bytes ?? 0),
        occlusion: picture.occlusion,
        targets: {
          wboit: wboit?.bytes ?? 0,
          destination,
          opaque: captureBytes - pyramid,
          pyramid,
          hiz: picture.hiz?.bytes ?? 0,
          ssr: picture.reflections?.bytes ?? 0,
          planar: slots?.mirrorBytes ?? 0,
          ripples: picture.ripples?.bytes ?? 0,
          ssil: picture.indirect?.bytes ?? 0,
          subsurface: picture.scattering?.bytes ?? 0,
          surface:
            (picture.surface?.bytes ?? 0) +
            (picture.contact?.bytes ?? 0) +
            (slots?.contactBytes ?? 0),
          optics: (picture.optics?.bytes ?? 0) + (picture.meter?.bytes ?? 0),
        },
        depthBytes:
          linearDepthBytes(picture.linear) +
          (picture.surface ? bytesOf(picture.surface.target.depthTexture!) : 0) +
          (picture.contact ? bytesOf(picture.contact.target.depthTexture!) : 0) +
          (picture.hiz?.bytes ?? 0) +
          (slots?.depthBytes ?? 0) +
          (picture.scattering?.depthBytes ?? 0) +
          (picture.outlines?.depthBytes ?? 0) +
          (picture.opaque?.target.depthTexture ? bytesOf(picture.opaque.target.depthTexture) : 0),
        resolves: picture.linear.samples ? picture.resolves : 0,
        captureBytes,
        resolveBytes: linear.samples ? linearColor + destination + weightedColor : 0,
        multisampleBytes: (linearColor + weightedColor) * linear.samples,
        hdr: picture.linear.texture.type === HalfFloatType,
        samples: Math.max(1, picture.linear.samples || 1),
      };
    },
    ownsTexture: (texture) => versions.has(texture),
    textureCosts() {
      let textureBytes = areaLights?.bytes ?? 0;
      let mipBytes = 0;
      let scratchBytes = scratch.transientBytes;
      for (const { opaque } of pictures.values())
        if (opaque?.pyramid) scratchBytes += bytesOf(opaque.pyramid.scratch.texture);
      const environmentBytes = environments.bytes;
      let conversion = 0;
      let retiredBytes = 0;
      for (const target of converted) conversion += conversionBytes(target);
      for (const sample of versions.values()) {
        if ("texture" in sample) {
          const bytes = bytesOf(sample.texture);
          textureBytes += bytes;
          mipBytes +=
            bytes -
            (sample.texture instanceof CompressedTexture
              ? sample.texture.mipmaps[0]!.data.byteLength
              : sample.texture.image.data!.byteLength);
          if (sample.state === "retired") retiredBytes += bytes;
        } else if (sample.state === "retired" && converted.has(sample.target))
          retiredBytes += conversionBytes(sample.target);
      }
      return {
        textureBytes,
        mipBytes,
        scratchBytes,
        environmentBytes,
        conversionBytes: conversion,
        retiredBytes,
      };
    },
    targetBytes() {
      let bytes =
        scratch.transientBytes +
        environments.bytes +
        (physical?.bytes ?? 0) +
        (transfer.volumes?.bytes() ?? 0) +
        (debugViews?.targetBytes ?? 0);
      for (const picture of pictures.values()) {
        bytes += pictureBytes(picture);
      }
      for (const slots of planars.values()) bytes += slots.bytes;
      for (const target of converted) bytes += conversionBytes(target);
      return bytes;
    },
    retainCoverage(texture) {
      const model = modelViews.get(texture);
      if (model) {
        model.references++;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          model.release();
        };
      }
      const sample = versions.get(textureStorage(texture));
      if (!sample) return;
      const view = views.get(texture);
      if (view) view.readers++;
      sample.references++;
      const trackedId = ledger?.tracking ? sample.ledgerId : undefined;
      const readerId = nextReaderId++;
      if (trackedId !== undefined) ledger?.addReader(trackedId, "coverage:" + readerId);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (view) view.readers--;
        if (sample.ledgerId !== undefined) {
          if (trackedId === sample.ledgerId)
            ledger?.removeReader(trackedId, "coverage:" + readerId);
          else if (sample.baselineReaders)
            ledger?.removeReader(sample.ledgerId, "coverage:baseline:" + sample.baselineReaders--);
        }
        releaseVersion(sample);
      };
    },
    prepareViews,
    beginFrame(seconds, tier) {
      environments.beginFrame();
      for (const view of views.values()) {
        if (!view.used && !view.readers) view.dispose();
        else view.used = false;
      }
      scratch.endFrame();
      transfer.beginFrame(seconds);
      prepareViews(tier ?? pickQuality(caps()));
    },
    beginView() {
      // Screenshots skip beginFrame, and spatial reads can precede Pixi's first prerender.
      pixi.gc.now = performance.now();
    },
    sampleCount,
    compile(scene, camera, key, size, tier, linearOutput, current = () => true, requested) {
      const { renderer } = transfer;
      const shadows = renderer.shadowMap.enabled;
      const { linearHdr } = spatialProfile(tier);
      const picture = pictureFor(
        key,
        size,
        size,
        sampleCount(requested, tier),
        linearHdr,
        linearOutput,
      );
      const submit = <Result>(compile: () => Result) => {
        const local = Atmosphere.prepare(scene);
        const previous = renderer.shadowMap.enabled;
        enter();
        try {
          renderer.shadowMap.enabled = shadows;
          prepareAreaTables(scene);
          local?.bind(camera);
          transfer.bind(picture.linear);
          return compile();
        } finally {
          renderer.shadowMap.enabled = previous;
          local?.restore();
          leave();
        }
      };
      if ("extensions" in renderer) return warmupGL(renderer, scene, camera, current, submit);
      return submit(() => renderer.compileAsync(scene, camera));
    },
    drawPlanars(spatial, view, key, width, height) {
      const tier = quality ?? pickQuality(caps());
      const { linearHdr } = spatialProfile(tier);
      const views = linearHdr ? spatial.planarViews(view, key.destination) : undefined;
      if (!views?.length) return releasePlanars(key);
      let slots = planars.get(key);
      if (!slots) planars.set(key, (slots = new PlanarTargets<T>()));
      const diagnostic = activeDiagnostic(pixi);
      const start = diagnostic?.timestampSlot();
      try {
        slots.update(
          Target,
          width,
          height,
          views,
          (pass, slot) => {
            const { target } = slot;
            const { scene, camera, programs, softParticles, transmissive, terrainContact } =
              spatial.preparePlanar(pass, key.destination, target.width, target.height);
            const local = Atmosphere.localLights(scene);
            const { renderer } = transfer;
            const shadows = lightingView(scene)?.shadows;
            let detachSky;
            let atlasSamplers;
            const hidden = new Set<Material | Mesh>();
            enter();
            try {
              prepareAreaTables(scene);
              local?.bind(camera);
              renderer.setClearColor(view.clearColor, 1);
              // Scene readers need a completed opaque image. A secondary view never samples its own write.
              for (const program of programs) {
                if (program.shader.spatial.color || program.shader.spatial.depth) {
                  if (program.material.visible) hidden.add(program.material);
                } else program.bind(camera, target.width, target.height);
              }
              if (softParticles) for (const bind of softParticles) bind(camera);
              if (transmissive)
                for (const material of transmissive) if (material.visible) hidden.add(material);
              for (const reader of destinationReaders(scene, camera)) hidden.add(reader);
              for (const reader of hidden) reader.visible = false;
              drawContact(slot, terrainContact, scene, camera, target.width, target.height);
              shadows?.render(renderer, transfer.shadowBlit);
              if (!webGPU && shadows?.pcss) {
                shadows.active.bindSamplers();
                atlasSamplers = shadows.active;
              }
              detachSky = bindSky(scene, camera, target.width, target.height);
              transfer.bind(target);
              renderer.render(scene, camera);
            } finally {
              for (const reader of hidden) reader.visible = true;
              if (terrainContact) terrainContact.target = undefined;
              atlasSamplers?.unbindSamplers();
              detachSky?.();
              local?.restore();
              leave();
            }
          },
          ledger,
        );
        diagnostic?.recordStage("planarReflection", start);
      } catch (error) {
        release(key);
        throw error;
      }
    },
    draw(scene, camera, key, width, height, options) {
      const tier = options.quality ?? quality ?? pickQuality(caps());
      const profile = spatialProfile(tier);
      // Retain the view's admission decision even if removing an overlay changes the targets.
      const screenshot = options.pass === "screenshot";
      const source = screenshot ? pictures.get(options.inspectionOf ?? key) : undefined;
      const displayed = source?.opaqueFrame;
      const replay = screenshot && displayed?.frame === options.frame ? displayed : undefined;
      const stencil =
        !!options.stencil || !!options.scattering?.size || !!options.silhouettes?.size;
      const picture = pictureFor(
        key,
        width,
        height,
        sampleCount(options.samples, tier, stencil),
        profile.linearHdr,
        options.linearOutput,
        stencil,
      );
      const local = Atmosphere.localLights(scene, !!options.roots);
      enter();
      let detachSky;
      let atlasSamplers;
      try {
        prepareAreaTables(scene);
        if (!webGPU && !lightBuffers) {
          lightBuffers = LocalLightBuffers.for(transfer.renderer as WebGLRenderer);
          lightBuffers.backfill(ledger);
        }
        local?.bind(camera);
        transfer.renderer.setClearColor(options.clearColor, options.clearAlpha);
        let reflection =
          tier === "high" && profile.linearHdr && (width > 1 || height > 1)
            ? screenshot
              ? replay?.reflection
              : options.reflections
            : undefined;
        let programs = options.programs;
        let indirect = screenshot ? replay?.indirect : options.indirect;
        let softParticles = options.softParticles;
        let transmissive = options.transmissive?.size ? options.transmissive : undefined;
        let water = options.planes?.some((plane) => plane.water);
        const compute = options.pass === "variant" ? undefined : transfer.particleCompute;
        let volume =
          options.pass === "variant" ? undefined : transfer.volumes?.select(camera, options.view);
        skippedSceneInputs.length = 0;
        if (indirect && (tier !== "high" || !caps().halfFloatTargets)) {
          skippedSceneInputs.push("ssil");
          indirect = undefined;
        }
        if (options.view?.transparency === "wboit" && !supportsWboit(caps(), profile.linearHdr))
          skippedSceneInputs.push("wboit");
        // Preparation visits each shader independently. At runtime only consumers
        // of an unavailable view input yield, while the base scene still draws.
        if (
          options.view &&
          (screenshot ? !replay : scenePasses >= effectLimits[tier].scenePasses)
        ) {
          if (reflection) {
            skippedSceneInputs.push("ssr");
            reflection = undefined;
          }
          if (indirect) {
            skippedSceneInputs.push("ssil");
            indirect = undefined;
          }
          if (softParticles) {
            skippedSceneInputs.push("softParticles");
            for (const bind of softParticles) bind(camera);
            softParticles = undefined;
          }
          if (transmissive) {
            skippedSceneInputs.push("transmission");
            for (const material of transmissive) material.visible = false;
            transmissive = undefined;
          }
          if (water) {
            skippedSceneInputs.push("water");
            water = false;
          }
          if (volume) {
            skippedSceneInputs.push("volume");
            volume = false;
          }
          programs = programs?.filter(({ shader, material }) => {
            if (!shader.spatial.color && !shader.spatial.depth) return true;
            skippedSceneInputs.push(shader.sourceFile);
            material.visible = false;
            return false;
          });
        }
        const depth =
          !!water ||
          !!softParticles ||
          !!volume ||
          !!programs?.some(({ shader }) => shader.spatial.depth);
        const filtered =
          !!water ||
          !!transmissive ||
          !!indirect ||
          programs?.some(({ shader }) => shader.spatial.colorLod);
        const filter: OpaqueFilter =
          filtered && (width > 1 || height > 1) ? "filtered" : reflection ? "hardware" : "none";
        const color =
          !!filtered || !!reflection || !!programs?.some(({ shader }) => shader.spatial.color);
        if (picture.reflections && !reflection) {
          picture.reflections.dispose(ledger);
          picture.reflections = undefined;
        }
        if (picture.indirect && !indirect) {
          picture.indirect.dispose(ledger);
          picture.indirect = undefined;
        }
        if (
          picture.opaque &&
          (picture.opaque.color !== color ||
            !!picture.opaque.target.depthTexture !== depth ||
            picture.opaque.filter !== filter)
        ) {
          releaseSnapshot(picture);
        }
        if ((color || depth) && !picture.opaque) {
          picture.opaque = transfer.createSnapshot(picture.linear, color, depth, filter);
          trackPicture(picture);
        }
        const opaque = picture.opaque;
        if (!screenshot && !options.planes?.some((plane) => plane.settings)) releasePlanars(key);
        // Reuse a clean display snapshot, replacing one that contained viewport helpers.
        const reuse = !!replay && replay === picture.opaqueFrame && !replay.helpers;
        const renderer = transfer.renderer;
        const weighted = options.weighted?.size ? options.weighted : undefined;
        if (weighted && !picture.wboit) {
          picture.wboit = weightedTarget(Target, picture.linear, webGPU);
          if (webGPU) {
            // r188 initializes each target's depth on first use, even with autoClearDepth off.
            // Do that before the opaque pass populates the shared attachment.
            transfer.bind(picture.wboit.target);
            renderer.clearDepth();
            transfer.bind(picture.linear);
          }
          trackPicture(picture);
        } else if (!weighted && picture.wboit) releaseWeighted(picture);
        if (softParticles)
          for (const bind of softParticles) bind(camera, opaque!.target.depthTexture!);
        if (transmissive)
          for (const material of transmissive)
            transmissionInputs.get(material)!(opaque!.target.texture, opaqueMaxLod(width, height));
        if (programs)
          for (const program of programs)
            program.bind(
              camera,
              width,
              height,
              program.material.transparent ? opaque?.target : undefined,
            );
        drawContact(picture, options.terrainContact, scene, camera, width, height);
        const lighting = options.surface || undefined;
        const canUseSurface =
          !!lighting ||
          !!indirect ||
          !!reflection ||
          !options.view ||
          (screenshot
            ? source?.surfaceFrame === options.frame
            : scenePasses < effectLimits[tier].scenePasses);
        const edges = canUseSurface ? options.edgeShadows : undefined;
        const ink = canUseSurface ? options.ink : undefined;
        if (options.ink && !ink) skippedSceneInputs.push("ink");
        const multisampled = picture.linear.samples > 1;
        const needsDepth = options.entries?.some((entry) =>
          entry.shader.post!.reads.includes("depth"),
        );
        if (needsDepth && multisampled && !canUseSurface)
          throw new Error(
            "[render-pixi] camera " +
              options.view?.camera +
              ": no scene-input slot for PostShader depth",
          );
        const focus = !!options.post?.dof && (!multisampled || canUseSurface);
        if (options.post?.dof && !focus) skippedSceneInputs.push("dof");
        const requested = options.inspectionOf ? undefined : options.outlines;
        const outlines = !multisampled || canUseSurface ? requested : undefined;
        if (requested && !outlines) skippedSceneInputs.push("outlines");
        const needSurface =
          !!options.debug ||
          !!indirect ||
          !!lighting ||
          !!reflection ||
          !!edges?.size ||
          !!ink ||
          ((focus || !!outlines || needsDepth) && multisampled);
        if (picture.outlines && (!outlines || picture.outlines.flood !== outlines.jump > 1)) {
          picture.outlines.dispose(ledger);
          picture.outlines = undefined;
        }
        if (options.surface === false) skippedSceneInputs.push("occlusion");
        if (
          picture.surface &&
          ((!needSurface && !edges) ||
            picture.surface.edgeShadows !== !!edges ||
            !!picture.surface.albedo !== !!indirect ||
            !!picture.surface.mask !== !!lighting ||
            !!picture.surface.horizons !== !!lighting?.aoStrength)
        ) {
          picture.surface.dispose(ledger);
          picture.surface = undefined;
          picture.surfaceFrame = undefined;
        }
        const diagnostic = options.view && activeDiagnostic(pixi);
        if (needSurface) {
          const surface = (picture.surface ??= new SurfaceTargets(
            Target,
            width,
            height,
            camera.reversedDepth,
            lighting,
            !!edges,
            !!indirect,
          ));
          trackPicture(picture);
          if (!screenshot || picture.surfaceFrame !== options.frame) {
            const prepass = diagnostic?.timestampSlot();
            geometry ??= new SurfaceGeometry(transfer.createSurface());
            transfer.bind(surface.target);
            // An editor override belongs to the color pass, just like its helper roots.
            const override = scene.overrideMaterial;
            scene.overrideMaterial = null;
            try {
              geometry.render(transfer.renderer, scene, camera, options.roots, edges, !!indirect);
            } finally {
              scene.overrideMaterial = override;
            }
            diagnostic?.recordStage("depthNormalPrepass", prepass);
            if (lighting) {
              const shade = diagnostic?.timestampSlot();
              geometry.shade(surface, camera, lighting);
              diagnostic?.recordStage("gtaoSsil", shade);
            }
            picture.surfaceFrame = options.frame;
          }
          if (lighting) lighting.visibility = surface.mask!.texture;
          if (options.view && !screenshot) scenePasses++;
        }
        const nearest =
          !!reflection ||
          (water && options.planes?.some((plane) => plane.water && plane.water.turbidity > 0));
        const draws = !screenshot && !scene.overrideMaterial ? options.occlusionDraws : undefined;
        if (!webGPU && !screenshot) {
          if (draws) picture.software ??= transfer.createSoftwareOcclusion!();
          else picture.software = undefined;
        }
        picture.occlusion = undefined;
        let culling: GpuOcclusion<T> | undefined;
        if (draws && webGPU && tier !== "low" && (width > 1 || height > 1)) {
          const pass = (picture.culling ??= transfer.createOcclusion!());
          pass.batches.collect(draws, camera);
          if (pass.batches.rows.length) culling = pass;
        }
        if (!culling && !screenshot && picture.culling) {
          picture.culling.dispose(ledger);
          picture.culling = undefined;
        }
        const channels = picture.culling
          ? nearest
            ? "both"
            : "farthest"
          : nearest
            ? "nearest"
            : undefined;
        if (picture.hiz && picture.hiz.channels !== channels) {
          picture.hiz.dispose(ledger);
          picture.hiz = undefined;
        }
        if (channels && !picture.hiz && (width > 1 || height > 1)) {
          depthReducer ??= transfer.createDepthReducer();
          picture.hiz = new DepthPyramid(Target, width, height, depthReducer.type, channels);
          trackPicture(picture);
        }
        const pairedSurface =
          culling && reflection ? picture.surface!.target.depthTexture! : undefined;
        let composite: (() => void) | undefined;
        if ((typeof ENGINE_SPATIAL_SSR === "undefined" || ENGINE_SPATIAL_SSR) && reflection) {
          const pipeline = (reflections ??= transfer.createReflections!());
          const targets = (picture.reflections ??= new ReflectionTargets(Target, width, height));
          trackPicture(picture);
          const surface = picture.surface!.target;
          const linear = picture.linear;
          const hiz = picture.hiz!;
          pipeline.uniforms.set(camera, scene, reflection, hiz.levels.length);
          composite = () => {
            if (!reuse) pipeline.trace(targets.trace, hiz, surface, opaque!.target.texture);
            pipeline.resolve(
              linear,
              surface,
              targets.trace.texture,
              opaque!.target.texture,
              scene.environment,
            );
          };
        }
        const lights = lightingView(scene);
        const shadows = lights?.shadows;
        if (shadows) {
          const start = diagnostic?.timestampSlot();
          shadows.render(transfer.renderer, transfer.shadowBlit);
          diagnostic?.recordStage("shadowAtlas", start, lights.diagnostic?.cost);
          if (!webGPU && shadows.pcss) {
            shadows.active.bindSamplers();
            atlasSamplers = shadows.active;
          }
        }
        if (options.scattering?.size && !scene.overrideMaterial) {
          const start = diagnostic?.timestampSlot();
          const targets = (picture.scattering ??= new ScatteringTargets(Target, width, height));
          trackPicture(picture);
          scatterPass ??= transfer.createScattering();
          transfer.bind(targets.source);
          scatterPass.render(renderer, scene, camera, targets, options.scattering, options.roots);
          diagnostic?.recordStage("subsurface", start);
        } else if (picture.scattering) {
          picture.scattering.dispose(ledger);
          picture.scattering = undefined;
        }
        if (!screenshot) {
          if (water && tier !== "low" && options.planes?.some((plane) => plane.water?.ripples)) {
            if (caps().halfFloatTargets) {
              const start = diagnostic?.timestampSlot();
              const targets = (picture.ripples ??= new RippleTargets<T>());
              ripplePass ??= transfer.createRipples();
              targets.update(Target, ripplePass, options.planes, camera, options.view, ledger);
              diagnostic?.recordStage("waterRipples", start);
            } else skippedSceneInputs.push("waterRipples");
          } else if (picture.ripples) {
            picture.ripples.dispose(ledger);
            picture.ripples = undefined;
          }
        }
        const waterView = water
          ? {
              opaque: opaque!.target,
              multisampled,
              hiz: picture.hiz,
              reflection,
              surface: picture.surface?.target.texture,
              ripples: (source ?? picture).ripples,
            }
          : undefined;
        if (options.planes) {
          const slots = planars.get(options.inspectionOf ?? key);
          for (const plane of options.planes) plane.bind(slots, camera, scene, waterView);
        }
        detachSky = bindSky(scene, camera, width, height);
        picture.resolves = 1;
        const readers = destinationReaders(scene, camera);
        if (readers.length && !picture.destinationResolve) {
          picture.destinationResolve = transfer.createDestination(picture.linear);
          trackPicture(picture);
        } else if (!readers.length && picture.destinationResolve) releaseDestination(picture);
        transfer.bind(picture.linear);
        const reset =
          picture.destinationResolve &&
          bindDestination(readers, picture.destinationResolve, picture.linear);
        const restoreApertures = options.stencil ? transfer.bindApertures?.() : undefined;
        try {
          if (volume) transfer.volumes!.draw(scene, camera, opaque!.target.depthTexture!);
          if (compute) {
            const start = diagnostic?.timestampSlot();
            compute.draw(scene, camera, options.view, diagnostic);
            diagnostic?.recordStage("particles", start);
          }
          if (diagnostic?.lighting) {
            const capture = lightingView(scene)?.diagnostic;
            if (capture) {
              capture.report.clearAlpha = options.clearAlpha;
              if (options.pass === "overlay") capture.report.overlay = true;
            }
          }
          const colorStart = diagnostic?.timestampSlot();
          if (draws && picture.software)
            picture.occlusion = picture.software.select(draws, camera, width, height, !!diagnostic);
          const split = !!culling || !!weighted || !!opaque?.split;
          const afterOpaque = () => {
            if (split) diagnostic?.recordStage("opaque", colorStart);
            if (opaque && !reuse) picture.resolves += opaque.copy(split);
            if (
              (typeof ENGINE_SPATIAL_SSIL === "undefined" ||
                ENGINE_SPATIAL_SSIL ||
                ENGINE_RENDER_DEBUG) &&
              indirect
            ) {
              const start = diagnostic?.timestampSlot();
              const targets = (picture.indirect ??= new IndirectTargets(Target, width, height));
              trackPicture(picture);
              const pipeline = (indirectPipeline ??= transfer.createIndirect!());
              pipeline.uniforms.set(camera, indirect, opaqueMaxLod(width, height));
              pipeline.draw(
                targets,
                picture.surface!,
                opaque!.target.texture,
                picture.linear,
                reuse,
              );
              picture.resolves++;
              diagnostic?.recordStage("gtaoSsil", start);
            }
            if (nearest && picture.hiz) {
              const start = diagnostic?.timestampSlot();
              if (!reuse && !pairedSurface) {
                const source = reflection ? picture.surface!.target : opaque!.target;
                picture.hiz.build(depthReducer!, source.depthTexture!, camera.reversedDepth);
                transfer.bind(picture.linear);
              }
              if (composite) {
                composite();
                picture.resolves++;
              }
              diagnostic?.recordStage("hizSsr", start);
            }
          };
          const draw = () => {
            if (split) {
              const extra = transfer.renderSplit(
                scene,
                camera,
                picture.linear,
                afterOpaque,
                weighted && { target: picture.wboit!.target, materials: weighted },
                culling &&
                  (() => {
                    picture.occlusion = culling.render(
                      scene,
                      camera,
                      picture.linear,
                      picture.hiz!,
                      depthReducer!,
                      ledger,
                      diagnostic,
                      pairedSurface,
                    );
                  }),
              );
              picture.resolves += extra;
              return !!opaque;
            }
            if (opaque && (composite || indirect || !reuse))
              return captureBeforeTransparency(
                renderer,
                picture.linear,
                scene,
                camera,
                afterOpaque,
                !!composite || !!indirect,
              );
            renderer.render(scene, camera);
            return false;
          };
          const captured = diagnostic
            ? drawTracked(draw, scene, camera, diagnostic, options.surfaces)
            : draw();
          if (!split) diagnostic?.recordStage("opaque", colorStart);
          if (captured === true) {
            picture.opaqueFrame =
              options.frame === undefined
                ? undefined
                : {
                    frame: options.frame,
                    helpers: options.pass === "overlay",
                    reflection,
                    indirect,
                  };
            if (!screenshot) {
              captures++;
              if (!needSurface && options.view) scenePasses++;
            }
          }
        } finally {
          picture.software?.restore();
          restoreApertures?.();
          if (reset) picture.resolves += reset();
          compute?.detach();
        }
        if (options.silhouettes?.size && !scene.overrideMaterial) {
          geometry ??= new SurfaceGeometry(transfer.createSurface());
          silhouettes ??= new Silhouettes(geometry.backend);
          transfer.bind(picture.linear);
          silhouettes.draw(renderer, camera, options.silhouettes);
          picture.resolves += 2;
        }
        // Inspection only reads the linear image. Keep its scratch output private.
        if (options.inspectionOf) return Texture.EMPTY;
        const postStart = diagnostic?.timestampSlot();
        const sceneDepth = multisampled
          ? picture.surface?.target.depthTexture
          : picture.linear.depthTexture;
        const post = options.post;
        const bloom = !!post?.bloom;
        const meter = profile.linearHdr ? options.meter : undefined;
        if (meter) {
          picture.meter ??= (optics ??= transfer.createOptics()).meter();
          if (!screenshot || !picture.ev)
            picture.ev = picture.meter.update(
              picture.linear.texture,
              meter,
              options.seconds ?? 0,
              !picture.ev || !!meter.snap,
            );
        } else if (picture.meter) releaseMeter(picture);
        const curve = !!post?.color?.tonemap;
        const combine = curve || !!meter;
        const entries = options.entries;
        if (picture.optics && !picture.optics.matches(tier, focus, bloom, combine, entries)) {
          picture.optics.dispose(ledger);
          picture.optics = undefined;
        }
        let radiance = picture.linear.texture;
        if (post && (focus || bloom || combine || entries)) {
          const targets = (picture.optics ??= new OpticsTargets(
            Target,
            picture.linear,
            picture.display,
            tier,
            profile,
            focus,
            bloom,
            combine,
            entries,
          ));
          trackPicture(picture);
          radiance = targets.render(
            (optics ??= transfer.createOptics()),
            radiance,
            sceneDepth,
            post,
            camera.reversedDepth,
            options.exposure,
            picture.ev,
            entries,
            camera,
          );
        }
        let field: OutlineField | undefined;
        if (outlines) {
          const targets = (picture.outlines ??= new OutlineTargets(
            Target,
            width,
            height,
            camera.reversedDepth,
            outlines.jump > 1,
          ));
          geometry ??= new SurfaceGeometry(transfer.createSurface());
          field = targets.render(
            transfer.renderer,
            transfer.bind,
            camera,
            geometry,
            outlines,
            sceneDepth!,
            ledger,
          );
        }
        const outputColor = curve ? { ...options, exposure: 1 } : options;
        const edgeTarget = edges?.size ? picture.surface?.target : undefined;
        const lines = ink && {
          settings: ink,
          surface: picture.surface!.target,
          inverse: camera.projectionMatrixInverse,
        };
        if (options.prepareLinearOutput) {
          // WebGPU uses a different material and attachment format. Reuse the prepared scene image.
          const target = new Target(1, 1, {
            type: picture.linear.texture.type,
            depthBuffer: false,
          });
          try {
            transfer.bind(target);
            transfer.encode(
              radiance,
              { ...outputColor, linearOutput: true },
              edgeTarget,
              field,
              lines,
            );
          } finally {
            target.dispose();
          }
        }
        transfer.bind(picture.display);
        transfer.encode(radiance, outputColor, edgeTarget, field, lines);
        if (options.debug && options.view?.debugView) {
          debugViews ??= options.debug(transfer.renderer, Target, transfer.bind);
          debugViews.draw(
            options.view.debugView,
            scene,
            camera,
            picture.display,
            picture.surface!.target,
            picture.linear.texture,
            picture.reflections?.trace.texture,
            picture.surface?.horizons && picture.surface.mask?.texture,
            picture.indirect?.bounce.texture,
            ledger,
          );
        }
        if (!picture.published) {
          picture.published = transfer.publish(picture.display);
          trackPicture(picture);
        }
        diagnostic?.recordStage("postProcess", postStart);
        picture.published.update();
        return picture.published.texture;
      } catch (error) {
        release(key);
        throw error;
      } finally {
        if (options.terrainContact) options.terrainContact.target = undefined;
        if (options.scattering)
          for (const inputs of options.scattering.values()) inputs.value = null;
        local?.restore();
        atlasSamplers?.unbindSamplers();
        detachSky?.();
        transfer.volumes?.detach();
        leave();
      }
    },
    refresh(texture) {
      texture = regionRefs.get(texture)?.input ?? texture;
      for (const map of inputMaps) {
        const sample = map.get(texture);
        if (sample) sample.state = "dirty";
      }
    },
    sample(texture, role = "color", sampling) {
      // Pixi RenderTexture.create uses a plain TextureSource with no uploader.
      // A framed view of it is a Texture. Canvas-backed game handles are dynamic.
      const { source } = texture;
      const chain = spatialAstc.get(source);
      const panorama = role === "sky" || role === "environment";
      if (chain) {
        if (
          texture.trim ||
          texture.rotate ||
          texture.frame.width !== chain.width ||
          texture.frame.height !== chain.height
        )
          throw new Error(`[render-pixi] ${source.label}: spatial ASTC requires a whole image`);
        if (panorama && chain.transfer === "srgb") return materialPanorama(source, role);
        if (role !== (chain.transfer === "srgb" ? "color" : "data"))
          throw new Error(
            `[render-pixi] ${source.label}: ASTC transfer ${chain.transfer} conflicts with ${role}`,
          );
        return sampledTexture(materialSample(source), sampling);
      }
      if (role === "layers" || role === "bakedShadow") {
        if (source.viewDimension !== "2d-array")
          throw new Error("[render-pixi] the layers input requires a .layers.png texture");
        return materialSample(source, role === "layers" ? "material" : role).texture;
      }
      if (source.viewDimension === "2d-array")
        throw new Error(`[render-pixi] ${role} requires a 2D texture, received material layers`);
      if (source.uploadMethodId === "buffer" && source.format === "rgba16float") {
        if (!panorama)
          throw new Error(
            `[render-pixi] ${source.label}: HDR panoramas cannot be sampled as ${role}`,
          );
        return materialPanorama(source, role);
      }
      const straight = source.uploadMethodId === "buffer" && source.format === "rgba8unorm-srgb";
      if (role === "weights") {
        if (!straight) throw new Error("[render-pixi] terrain weights require a .srgba.png map");
        return sampledTexture(materialSample(source, role), sampling);
      }
      if (straight) {
        if (panorama) return materialPanorama(source, role);
        if (role !== "color")
          throw new Error(
            `[render-pixi] ${role} sampling conflicts with straight sRGB and independent alpha in .srgba.png`,
          );
        return sampledTexture(materialSample(source), sampling);
      }
      const dynamic =
        texture instanceof RenderTexture || texture.dynamic || source.uploadMethodId === "unknown";
      texture = regionOf(texture);
      // One sRGB attachment preserves LDR shadow detail and filters in linear
      // light. Either panorama role may arrive first, including after refresh.
      const mipmapped =
        panorama ||
        ((!dynamic || sampling !== undefined) &&
          source.minFilter === "linear" &&
          source.magFilter === "linear");
      const map = panorama ? inputs.environment : mipmapped ? mipTargets[role] : inputs[role];
      const prior = map.get(texture);
      // A cached conversion bypasses Pixi drawing. Access its source so Pixi counts this read.
      if (prior && source.autoGarbageCollect) transfer.borrow(texture);
      if (prior?.state === "dirty" && prior.references > 1) prior.dispose();
      const sample = map.get(texture) ?? createSample(texture, map, role, mipmapped);
      trackSample(sample);
      activeDiagnostic(pixi)?.read(texture.source);
      try {
        if (sample.state === "dirty") {
          convert(texture, sample, role);
          if (panorama) sample.target.texture.needsPMREMUpdate = true;
          publishCoverage(sample.target.texture, dynamic);
          sample.state = "published";
        }
        if (role === "sky") return sample.target.texture;
        if (role === "environment") return environments.filter(sample.target.texture);
        const binding = sampledTexture(sample, sampling);
        if (!sampling) sample.defaultBinding = true;
        return binding;
      } catch (error) {
        // A failed extra sampler must not evict other readers of a published image.
        if (sample.state === "dirty" || (!sample.defaultBinding && !sample.views?.size))
          sample.dispose();
        throw error;
      }
    },
    dispose() {
      restore();
      transfer.particleCompute?.dispose();
      return transfer.dispose();
    },
  };
}

/** Observe Three's final color pass after layer selection, material checks and frustum culling. */
function drawTracked(
  draw: () => boolean,
  scene: Scene,
  camera: Camera,
  diagnostic: DiagnosticSession,
  surfaces?: ViewSurfaceCapture,
) {
  const { submissions } = diagnostic;
  const lighting = lightingView(scene);
  if (lighting) lighting.session = diagnostic;
  const previous = new Map<Mesh, Mesh["onAfterRender"]>();
  try {
    for (const root of scene.children) {
      const { world, entity, entities, particles, particleSources, modelInstance } = root.userData;
      const surface = surfaces?.roots.has(root) ? surfaces : undefined;
      if (
        !surface &&
        !modelInstance &&
        !(root instanceof Mesh && geometryBatches.has(root)) &&
        (!submissions || (world !== submissions.world && !particles))
      )
        continue;
      root.traverseVisible((mesh) => {
        if (!(mesh instanceof Mesh)) return;
        const after = mesh.onAfterRender;
        previous.set(mesh, after);
        mesh.onAfterRender = function (...args) {
          after.apply(this, args);
          if (args[2] !== camera || isOcclusionReveal(args[3])) return;
          const group = geometryBatches.get(mesh);
          if ((group && !group.visible) || (mesh instanceof InstancedMesh && !mesh.count)) return;
          surface?.submit(mesh, args[4]);
          if (group) {
            for (const member of group.visibleMembers()) {
              const source = member.draw.root.userData.modelInstance;
              if (source) diagnostic.recordModel(source.path);
              if (submissions && world === submissions.world)
                submissions.entities.add(member.entity);
            }
            return;
          }
          if (modelInstance) diagnostic.recordModel(modelInstance.path);
          if (!submissions || (world !== submissions.world && !particles)) return;
          if (particles) {
            submissions.particles.add(particles);
            if (particleSources)
              for (const source of particleSources) submissions.particles.add(source);
          } else if (entities) for (const id of entities) submissions.entities.add(id);
          else submissions.entities.add(entity);
        };
      });
    }
    return draw();
  } finally {
    if (lighting) lighting.session = undefined;
    for (const [mesh, after] of previous) mesh.onAfterRender = after;
  }
}
