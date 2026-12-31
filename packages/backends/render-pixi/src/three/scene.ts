import { AssetCapacityError, type AssetsApi, type ModelDescriptor3D } from "@takten/assets";
import { Time, type App } from "@takten/core";
import {
  Read,
  With,
  Without,
  entitySlot,
  type EntityId,
  type ReadonlyCursor,
  type World,
} from "@takten/ecs";
import {
  Cutaway3D,
  Decal3D,
  SurfaceOverride3D,
  Terrain3D,
  TerrainSurface3D,
  prepareTerrainMaterial3D,
  terrainSource,
  VisibilityRange3D,
  casterFade3D,
  validateVisibilityRange3D,
  Sky3D,
  Fog3D,
  Foliage3D,
  foliageProfile3D,
  sampleFoliage3D,
  type FoliageProfile3D,
  defaultResidency,
  type ResidencyPolicy,
  type ParticleBinding3D,
  type ModelPose3D,
  type ModelSample3D,
  Billboard3D,
  Environment3D,
  Ink3D,
  Light3D,
  LightProbeVolume3D,
  probeWorld3D,
  ReflectionProbe3D,
  PlanarReflection3D,
  Water3D,
  Model3D,
  ModelAnimation3D,
  OutlineSelection3D,
  type OutlineStyle3D,
  modelPoseTargets3D,
  Primitive3D,
  Silhouette3D,
  Surface3D,
  SpatialMaterials,
  sampleModelAnimation3D,
  sampleDrawable3D,
  sampleModelPose3D,
  tryVertexAnimation3D,
} from "@takten/graphics3d";
import { affine3D, type Affine3D } from "@takten/math";
import {
  Render,
  spatialLightLimits,
  requiredShadowLimits,
  isCanvasTextureHandle,
  isPortraitTextureHandle,
  isTargetPath,
  showsLayer,
  worldOfCamera,
  type BatchStats,
  type ModelSurfaceOptions,
  type PhysicalResourceLedger,
  type SpatialLightingCapture,
  type View3D,
} from "@takten/render";
import {
  GlobalTransform3D,
  StaticTransform3D,
  Transform3D,
  transform3DRevision,
  sampleTransform3D,
} from "@takten/transform";
import type { Texture } from "pixi.js";
import {
  Vector3,
  Box3,
  PointLight,
  RectAreaLight,
  DirectionalLight,
  SpotLight,
  BoxGeometry,
  CompressedTexture,
  CylinderGeometry,
  Frustum,
  Matrix4,
  Group,
  InstancedMesh,
  Mesh,
  OrthographicCamera,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  SkinnedMesh,
  SphereGeometry,
  BufferGeometry,
  Texture as ModelTexture,
  type Camera,
  type Material,
  type Object3D,
} from "three";
import { yieldWarmupTask } from "../warmupTask";
import { Atmosphere } from "./atmosphere";
import { skyMip } from "./sky";
import { selectTerrain, terrainLevels } from "./terrain";
import {
  interiors,
  selectDetail,
  setAffine,
  shadowError,
  worldError,
  type Range,
  type DetailHistory,
} from "./visibility";
import { ReflectionProbes } from "./reflectionProbes";
import { selectPlanars, type PlanarView } from "./planar";
import { PlaneSurface } from "./water";
import { WaterContacts } from "./ripples";
import type { SpatialDevice } from "./device";
import { supportsWboit } from "./transparency";
import {
  hasShear,
  Instances,
  type BatchSource,
  type Drawable,
  type RetainedParts,
} from "./instances";
import { crowds, crowdLayout, type CrowdDevice } from "./crowd";
import { geometryBatches } from "./geometryBatch";
import { isOcclusionReveal } from "./occlusion";
import { viewOcclusion } from "./surface";
import { selectOutlines } from "./outlines";
import type { PixiRenderOptions } from "../backend";
import { createLight, ViewLights, updateLight, type SpatialLight } from "./lights";
import { setLightingView, type LightingView } from "./lightingView";
import { ShadowCache } from "./casterCache";
import { bindBake, updateBake, type BakedLight } from "./bakedShadow";
import { ViewMaterials, type ViewSurfaceCapture } from "./viewMaterials";
import { Decals } from "./decals";
import { Cutaways } from "./cutaway";
import { minSpatialNdc, prepareSpatialCamera, type SpatialProjection } from "./depth";
import {
  defaultSurface,
  repeatSampling,
  modifySurface,
  surfaceInputs,
  Surfaces,
  type SurfaceBinding,
} from "./materials";
import type { DeviceProgram, ProgramBinding } from "./programs";
import { terrainSplat, type TerrainSplat, validateSurfaceDetail } from "./surfaceDetail";
import { bytesOf, geometryByteLength, measureScene, pendingBoneImages } from "./measure";
import { textureStorage } from "./modelTextures";
import { alignBeam, ParticleDraws } from "./particleOutputs";
import { modelDescriptor, modelInstance, type ModelInstance } from "./models";
import { updateModelBounds } from "./modelBounds";
import { vertexPlayback, type VertexPlayback } from "./vertexAnimation";
import { bindFoliageMesh, restoreFoliageBounds } from "./landscape";
import { captureSurface, type SurfaceCapture } from "./modelSurface";

type Primitive = ReadonlyCursor<typeof Primitive3D.schema>;
type Shape = Primitive["kind"] | "water";
type Lamp = {
  readonly kind: ReadonlyCursor<typeof Light3D.schema>["kind"];
  readonly light: SpatialLight;
  frame: number;
  baked?: BakedLight;
  layer: number;
  castShadow: boolean;
  occlusion: ReadonlyCursor<typeof Light3D.schema>["occlusion"];
  priority: number;
  lowShadow: boolean;
};

interface Actor {
  lastUsed: number;
  privateBytes: number;
  state: "loading" | "resident" | "dormant";
  readonly source: number;
  readonly scene: string;
  readonly model: ModelInstance;
  restBounds?: { bounds: Box3; error: number; padding: number };
  foliage?: FoliageProfile3D;
  skeletons?: Set<SkinnedMesh["skeleton"]>;
  readonly root: Group;
  readonly parts: { mesh: Mesh; original: Material | Material[] }[];
}

export interface SceneOutput {
  readonly destination?: number;
  view: View3D;
  state: "drawing" | "collapsed" | "paused" | "periodic" | "frozen";
  /** A picture can survive its models. Removed or replaced actors own no further demand. */
  modelUses?: WeakMap<Actor, ModelUse>;
}

type ModelUse = "base" | { readonly source: number; readonly excess: number };

interface DetailDemand {
  release: () => void;
  boundFrame: number;
  requestedFrame: number;
  interest: { priority: "detail"; excess: number };
}

interface EmissionSource {
  readonly descriptor: ModelDescriptor3D;
  readonly source: number;
  readonly scene: string;
  generation: symbol;
  outfit: number;
  readonly restore: number;
  readonly epoch: number;
  actor?: Actor;
  capture?: SurfaceCapture;
  requested: boolean;
}

function setPlacement(root: Object3D, m: Readonly<Affine3D>): void {
  root.matrixAutoUpdate = false;
  setAffine(root.matrix, m);
}

type ViewCamera = OrthographicCamera | PerspectiveCamera;
function viewKey(view: View3D, game: World, destination?: number) {
  return [
    worldOfCamera(view, game) === game ? "game" : "presentation",
    view.camera,
    view.seat ?? "shared",
    destination ?? "canvas",
  ].join("/");
}

function cameraFor(view: View3D, renderer: SpatialProjection, previous?: ViewCamera) {
  const { projection, viewport } = view;
  const { near, far } = projection;
  const aspect = viewport.width / viewport.height;
  let camera: ViewCamera;
  if (projection.kind === "perspective") {
    camera = previous instanceof PerspectiveCamera ? previous : new PerspectiveCamera();
    camera.fov = (projection.fovY * 180) / Math.PI;
    camera.aspect = aspect;
  } else {
    const half = projection.height / 2;
    camera = previous instanceof OrthographicCamera ? previous : new OrthographicCamera();
    camera.left = -half * aspect;
    camera.right = half * aspect;
    camera.top = half;
    camera.bottom = -half;
  }
  camera.near = near;
  camera.far = far;
  prepareSpatialCamera(camera, renderer);
  setPlacement(camera, view.pose);
  camera.updateMatrixWorld(true);
  camera.matrix.decompose(camera.position, camera.quaternion, camera.scale);
  return camera;
}

function createGeometry(kind: Shape) {
  switch (kind) {
    case "box":
      return new BoxGeometry();
    case "sphere":
      return new SphereGeometry(0.5);
    case "cylinder":
      return new CylinderGeometry(0.5, 0.5);
    case "plane":
      return new PlaneGeometry();
    case "water":
      return new PlaneGeometry(1, 1, 128, 128);
  }
}

function createActor(model: ModelInstance, source: number, scene: string): Actor {
  const root = new Group();
  root.add(model.root);
  const parts: Actor["parts"] = [];
  let privateBytes = 0;
  root.traverse((mesh) => {
    privateBytes += 2 * 16 * 8;
    if (!(mesh instanceof Mesh)) return;
    parts.push({ mesh, original: mesh.material });
  });
  return { source, scene, model, root, parts, lastUsed: 0, privateBytes, state: "resident" };
}

function releaseActor(actor: Actor): void {
  actor.root.removeFromParent();
  actor.root.dispose();
  actor.model.dispose();
}

function describeProgramInput(surface: ProgramBinding, handle: number) {
  const pass = surface.material.transparent ? "transparent -> opaque" : "opaque";
  const inputs = surfaceInputs.filter((_, index) => surface.handles[index] === handle);
  return `${surface.program.shader.sourceFile} (${pass}, ${inputs.join(", ")})`;
}

export function validateModelSlot(
  mesh: Mesh,
  surface: SurfaceBinding | ProgramBinding,
  slot: string,
  entity: EntityId | string,
) {
  if ("program" in surface) {
    const shader = surface.program.shader;
    for (const name of ["uv", "normal"] as const) {
      if (shader.spatial[name] && !mesh.geometry.hasAttribute(name))
        throw new Error(
          `[render-pixi] ${shader.sourceFile}: entity ${entity} slot "${slot}" missing ${name}`,
        );
    }
  }
  if (mesh instanceof InstancedMesh && surface.material.transparent)
    throw new Error(
      `[render-pixi] entity ${entity} Surface3D.slot "${slot}" on an imported batch cannot blend`,
    );
}

function updateActor(
  actor: Actor,
  entity: EntityId,
  data: ReadonlyCursor<typeof Model3D.schema>,
  slot: string,
  surface: SurfaceBinding | ProgramBinding | undefined,
  world: World,
  surfaces: Surfaces,
  foliage?: FoliageProfile3D,
  ground?: { slot: string; input?: ReturnType<typeof prepareTerrainMaterial3D> | TerrainSplat },
  refined = false,
  livePose = true,
) {
  const override = world.has(entity, SurfaceOverride3D)
    ? world.get(entity, SurfaceOverride3D)
    : undefined;
  let matched = false;
  let found = false;
  let planted = false;
  let grounded = false;
  const grounds: { mesh: Mesh; surface: ProgramBinding | SurfaceBinding }[] | undefined =
    ground?.input ? [] : undefined;
  const targets: Mesh[] | undefined = surface && "program" in surface ? [] : undefined;
  for (const { mesh, original } of actor.parts) {
    // poseActor invalidates the rest bounds on every pose or transform change.
    if (livePose && !actor.restBounds) {
      restoreFoliageBounds(mesh);
      updateModelBounds(mesh);
      mesh.frustumCulled = !hasShear(mesh.matrixWorld);
    }
    selectMesh(mesh, data.castShadow, true);
    mesh.receiveShadow = data.receiveShadow;
    const responds =
      foliage &&
      (!foliage.slot || (!Array.isArray(original) && actor.model.slot(original) === foliage.slot));
    if (responds) planted = true;
    bindFoliageMesh(mesh, responds ? foliage : undefined);
    const replace = (material: Material) => {
      const name = actor.model.slot(material);
      const selected = override && (!override.slot || override.slot === name);
      if (selected) matched = true;
      if (ground && ground.slot === name) {
        grounded = true;
        if (ground.input) {
          const location = `[render-pixi] entity ${entity} TerrainSurface3D slot "${name}"`;
          const source = selected ? surfaces.inherit(material, override) : material;
          const binding = surfaces.terrainSlot(ground.input, source, location, refined);
          const channel = binding.imported?.channel;
          if (
            !mesh.geometry.hasAttribute(channel ? "uv" + channel : "uv") ||
            !mesh.geometry.hasAttribute("normal")
          )
            throw new Error(location + " requires base texture coordinates and normals");
          grounds!.push({ mesh, surface: binding });
          return binding.material;
        }
      }
      if (!surface || name !== slot)
        return selected ? surfaces.inherit(material, override) : material;
      validateModelSlot(mesh, surface, slot, entity);
      targets?.push(mesh);
      found = true;
      return surface.material;
    };
    mesh.material =
      !surface && !override && !ground
        ? original
        : Array.isArray(original)
          ? original.map(replace)
          : replace(original);
  }
  if (foliage && !planted)
    throw new Error(
      `[render-pixi] entity ${entity} Foliage3D.slot "${foliage.slot}" missing in ${actor.model.path} scene "${data.scene}"`,
    );
  if (ground && !grounded)
    throw new Error(
      `[render-pixi] entity ${entity} TerrainSurface3D.slot "${ground.slot}" missing in ${actor.model.path} scene "${data.scene}"`,
    );
  if (override && !matched)
    throw new Error(
      "[render-pixi] entity " + entity + " SurfaceOverride3D.slot missing: " + override.slot,
    );
  if (surface && !found) {
    throw new Error(
      `[render-pixi] entity ${entity} Surface3D.slot "${slot}" missing in model ${data.skin || data.source} scene "${data.scene}"`,
    );
  }
  return { targets, grounds };
}

interface Placement {
  offset: number;
  entity: EntityId;
  range: Range;
  draw: BatchSource;
  castShadow: boolean;
  receiveShadow: boolean;
  bounds: Box3;
  error: number;
  exact?: number;
  pose?: ModelPose3D | ModelSample3D;
  playback?: VertexPlayback;
}

interface RetainedModel extends RetainedParts {
  readonly actor: Actor;
  readonly member: Placement;
  readonly generation: { residentFrame: number };
}

interface Chunk {
  bounds: Box3 | undefined;
  far: number;
  shadowFar: number;
  hasSurface: boolean;
  members: Placement[];
  count: number;
  changed: boolean;
}

// A mark can change between cameras. Reuse its snapshot only while every field matches.
function cutawayMark(world: World, entity: EntityId, previous: Drawable["mark"]) {
  if (!world.has(entity, Cutaway3D)) return;
  if (
    previous &&
    world.read(
      entity,
      Cutaway3D,
      (mark) =>
        mark.group === previous.group &&
        mark.mode === previous.mode &&
        mark.feather === previous.feather &&
        mark.minCoverage === previous.minCoverage &&
        mark.shadow === previous.shadow &&
        mark.fallback === previous.fallback,
    )
  )
    return previous;
  return world.get(entity, Cutaway3D);
}

function silhouette(world: World, entity: EntityId, previous?: Drawable["silhouette"]) {
  if (!world.has(entity, Silhouette3D)) return;
  if (
    previous &&
    world.read(
      entity,
      Silhouette3D,
      (style) => style.color === previous.color && style.opacity === previous.opacity,
    )
  )
    return previous;
  const style = world.get(entity, Silhouette3D);
  if (!(style.opacity >= 0 && style.opacity <= 1))
    throw new Error(`[render-pixi] entity ${entity} Silhouette3D.opacity must be in [0, 1]`);
  return style.opacity ? style : undefined;
}

function selectMesh(mesh: Mesh, caster: boolean, color: boolean): void {
  if (mesh.geometry.index?.count === 0) {
    // Keep children such as sockets visible even if this entire primitive is covered.
    mesh.layers.disableAll();
    mesh.castShadow = false;
    return;
  }
  mesh.castShadow = caster;
  mesh.layers.set(color ? 0 : 1);
}

function refit(chunk: Chunk): void {
  chunk.members.length = chunk.count;
  chunk.changed = false;
  chunk.hasSurface = false;
  chunk.bounds = chunk.bounds?.makeEmpty() ?? new Box3();
  chunk.far = 0;
  chunk.shadowFar = 0;
  for (const member of chunk.members) {
    if (member.draw.surface) chunk.hasSurface = true;
    // One unknown displacement prevents rejection of the entire chunk.
    if (member.bounds.isEmpty()) chunk.bounds = undefined;
    else chunk.bounds?.union(member.bounds);
    chunk.far = Math.max(chunk.far, member.range.far || Infinity);
    if (member.castShadow)
      chunk.shadowFar = Math.max(chunk.shadowFar, member.range.shadowFar || Infinity);
  }
}

function finishChunks(state: WorldScene, count: number) {
  // Replay query order only after a structural edit. A new first member can change
  // both chunk order and which render target dependencies are encountered first.
  if (state.regroup || count !== state.order.length) {
    state.regroup = false;
    state.order.length = count;
    state.chunks.length = 0;
    for (const chunk of state.placements.values()) chunk.count = 0;
    for (const member of state.order) {
      const id = member.range.chunk || member.entity;
      let chunk = state.placements.get(id);
      if (!chunk) {
        chunk = {
          bounds: undefined,
          far: 0,
          shadowFar: 0,
          hasSurface: false,
          members: [],
          count: 0,
          changed: false,
        };
        state.placements.set(id, chunk);
      }
      if (!chunk.count) state.chunks.push(chunk);
      const index = chunk.count++;
      member.offset = index;
      if (chunk.members[index] !== member) {
        chunk.members[index] = member;
        chunk.changed = true;
      }
    }
    for (const [id, chunk] of state.placements) {
      if (!chunk.count) state.placements.delete(id);
    }
  }
  for (const chunk of state.chunks)
    if (chunk.changed || chunk.count !== chunk.members.length) refit(chunk);
}

function modelColumns(world: World, capacity: number) {
  const { source, skin, outfit, layer, edgeShadow, castShadow, receiveShadow } =
    world.readColumns(Model3D);
  return [
    source,
    skin,
    outfit,
    layer,
    edgeShadow,
    castShadow,
    receiveShadow,
    ...Object.values(world.readColumns(VisibilityRange3D)),
    ...Object.values(world.readColumns(GlobalTransform3D)),
  ].map((live) => ({ live, previous: live.slice(0, capacity) }));
}

function modelCache(world: World) {
  const candidates = world.query(
    With(Model3D),
    With(Transform3D),
    With(VisibilityRange3D),
    Without(ModelAnimation3D),
    Without(Surface3D),
    Without(SurfaceOverride3D),
    Without(Foliage3D),
    Without(TerrainSurface3D),
  );
  const eligible = new Uint8Array(world.maxEntities + 1);
  const bySlot: (RetainedModel | undefined)[] = [];
  const generations = new WeakMap<ModelInstance["resources"], RetainedModel["generation"]>();
  let columns: ReturnType<typeof modelColumns> | undefined;
  return {
    bySlot,
    eligible,
    retain(actor: Actor, member: Placement) {
      const slot = entitySlot(member.entity);
      if (!eligible[slot]) return;
      const { resources } = actor.model;
      let generation = generations.get(resources);
      if (!generation) {
        generation = { residentFrame: 0 };
        generations.set(resources, generation);
      }
      bySlot[slot] = { actor, member, generation };
    },
    update(targets: ReadonlySet<EntityId>) {
      const slots = candidates.slots();
      eligible.fill(0);
      if (!slots.length) return;
      for (let i = 0; i < slots.length; i++) eligible[slots[i]!] = 1;
      for (const entity of targets) eligible[entitySlot(entity)] = 0;
      // Required components use dense storage, so candidate slots are ascending.
      const capacity = slots[slots.length - 1]! + 1;
      if (!columns) {
        columns = modelColumns(world, capacity);
        return;
      }
      // Invalidate all edited slots before a later model can fail validation.
      for (const column of columns) {
        const { live } = column;
        if (column.previous.length < capacity) {
          const expanded = live.slice(0, Math.max(capacity, column.previous.length * 2));
          expanded.set(column.previous);
          column.previous = expanded;
        }
        const { previous } = column;
        for (let i = 0; i < slots.length; i++) {
          const slot = slots[i]!;
          if (live[slot] === previous[slot]) continue;
          previous[slot] = live[slot]!;
          bySlot[slot] = undefined;
        }
      }
    },
  };
}

function bindWorld(
  world: World,
  scene: Scene,
  indexed: boolean,
  ledger?: PhysicalResourceLedger,
  crowd?: CrowdDevice,
) {
  return {
    world,
    restore: world.restoreCount,
    outlines: new OutlineSelection3D(world),
    interiors: indexed ? interiors(world) : undefined,
    placements: new Map<EntityId, Chunk>(),
    chunks: [] as Chunk[],
    order: [] as Placement[],
    regroup: false,
    details: new Map<EntityId, Actor>(),
    histories: new Map<string, { view: View3D; choices: Map<EntityId, DetailHistory> }>(),
    batches: new Map<string, Instances>(),
    terrain: indexed ? world.query(Read(Terrain3D)) : undefined,
    primitives: world.query(Read(Primitive3D)),
    water: world.field(Water3D, "octaves"),
    mirrors: world.field(PlanarReflection3D, "priority"),
    contacts: new WaterContacts(world),
    billboards: world.query(Read(Billboard3D)),
    models: world.query(Read(Model3D)),
    cache: undefined as ReturnType<typeof modelCache> | undefined,
    rangeBase: indexed ? world.field(VisibilityRange3D, "base") : undefined,
    foliage: indexed ? world.field(Foliage3D, "height") : undefined,
    ground: indexed ? world.field(TerrainSurface3D, "layers") : undefined,
    decals: world.query(Read(Decal3D)),
    lights: world.query(Read(Light3D)),
    meshes: new Map<
      EntityId,
      { mesh: Mesh; surface: SurfaceBinding | ProgramBinding | PlaneSurface }
    >(),
    actors: new Map<EntityId, Actor>(),
    emissionSources: new Map<EntityId, EmissionSource>(),
    lamps: new Map<EntityId, Lamp>(),
    instances: new Instances(scene, ledger, crowd),
  };
}

type WorldScene = ReturnType<typeof bindWorld>;
const lightBounds = new Box3();
const rangeVector = new Vector3();

function colorRange(
  range: Range,
  bounds: Box3,
  camera: ViewCamera,
  frustum: Frustum,
  distance: number,
) {
  if (range.shadowOnly) return false;
  if (bounds.isEmpty()) return true;
  if (!frustum.intersectsBox(bounds) || (range.far && distance > range.far)) return false;
  if (!range.near) return true;
  return (
    bounds.getCenter(rangeVector).distanceTo(camera.position) +
      bounds.getSize(rangeVector).length() / 2 >=
    range.near
  );
}
type Dormant = { state: WorldScene; entity: EntityId; actor: Actor };

function modelSource(model: ReadonlyCursor<typeof Model3D.schema>, base = 0) {
  const source = model.source;
  return source && (base || model.skin || source);
}

function matchesModel(
  world: World,
  entity: EntityId,
  binding: Pick<Actor, "source" | "scene">,
  rangeBase?: WorldScene["rangeBase"],
) {
  if (!world.has(entity, Model3D)) return false;
  const base = rangeBase?.has(entity) ? rangeBase.get(entity) : 0;
  return world.read(
    entity,
    Model3D,
    (model) => modelSource(model, base) === binding.source && model.scene === binding.scene,
  );
}

function remove(root: Object3D): void {
  root.removeFromParent();
  root.dispose();
}

function transferBytes(image: ModelTexture) {
  return image instanceof CompressedTexture ? bytesOf(image) : image.width * image.height * 4;
}

/** One flat ECS root per World and live entity. Imported hierarchies remain local to their root. */
export class SpatialScene {
  private readonly scene = new Scene();
  private readonly roots = this.scene.children;
  private readonly visibleRoots: Object3D[] = [];
  private readonly variants = new ViewMaterials();
  private readonly probeVolumes?: { isEmpty(): boolean };
  private readonly reflections?: ReflectionProbes;
  private readonly decals = new Decals();
  private readonly lights = new ViewLights();
  private expandedLights = false;
  private splitCasters = false;
  private shadows?: ShadowCache;
  lighting?: SpatialLightingCapture;
  surfacesCapture?: ViewSurfaceCapture;
  private readonly atmosphereShader: Atmosphere;
  private readonly detachLoss?: () => void;
  private readonly detachDrawables: (() => void)[] = [];
  private drawablesRemoved = false;
  private readonly frustum = new Frustum();
  private readonly projectionView = new Matrix4();
  private readonly worlds: WorldScene[] = [];
  private readonly outlines = new Map<World, ReadonlyMap<EntityId, OutlineStyle3D>>();
  private readonly draws: Drawable[] = [];
  private readonly planes: PlaneSurface[] = [];
  private readonly waterContacts: WaterContacts[] = [];
  private readonly selected: Drawable[] = [];
  private readonly demands = new Map<number, DetailDemand>();
  private blockedTransfer: string | undefined;
  private alpha = 1;
  private readonly activeBatches: Instances[] = [];
  selection = {
    testedChunks: 0,
    rejectedChunks: 0,
    hiddenInteriors: 0,
    unsealedInteriors: 0,
    portalOverflows: 0,
    culledLights: 0,
    omittedLights: 0,
    shadowLevels: [] as {
      entity: number;
      requested: number;
      displayed: number;
      excessTexels: number;
      fallback?: string;
    }[],
    levels: [] as {
      entity: number;
      requested: number;
      displayed: number;
      excessPx: number;
      fallback?: string;
    }[],
  };
  private readonly surfaces: Surfaces;
  private readonly particles: ParticleDraws;
  private readonly geometry = new Map<string, BufferGeometry>();
  private readonly tiles = new Map<string, ReturnType<typeof terrainLevels>>();
  private readonly cameras = new Map<string, ViewCamera>();
  private readonly usedCameras = new Set<string>();
  private frame = 0;
  private epoch: number;
  private dormantActors = 0;
  private dormantBytes = 0;
  private readonly transparent = new Map<string, Instances>();
  private activeTransparent?: Instances;
  private readonly originalOrder = new Map<Mesh, number>();
  private instances = 0;
  private posedModels = 0;
  private paletteUploads = 0;
  private paletteUploadBytes = 0;
  private sampledChannels = 0;
  private missingModel = false;
  private uploads = {
    bytes: 0,
    peak: 0,
    slices: 0,
    deferred: 0,
    refused: 0,
    staged: new WeakSet<object>(),
  };
  private readonly deferredLayers = new Set<number>();
  private readonly edgeLayers = new Set<number>();

  get pending() {
    return this.deferredLayers.size > 0;
  }

  pendingView(view: View3D) {
    for (const layer of this.deferredLayers) if (showsLayer(view, layer)) return true;
    return false;
  }

  /** Three accepts a complete image at a time. Preload images independently,
   * then admit the geometry together so a partial model never reaches a view. */
  private stage(model: ModelInstance, streamed: "ordinary" | "base" | "detail" = "ordinary") {
    const { staged } = this.uploads;
    if (staged.has(model.resources)) return true;
    let geometry = 0;
    for (const size of model.geometryBytes.values()) geometry += size;
    if (streamed !== "ordinary") {
      let largest = 0;
      for (const resource of model.resources) {
        if (resource instanceof ModelTexture && textureStorage(resource) === resource)
          largest = Math.max(largest, transferBytes(resource));
      }
      const bytes = Math.max(largest, geometry);
      if (bytes > this.policy.uploadBytesPerFrame) {
        this.uploads.refused++;
        const reason =
          "[render-pixi] " +
          model.path +
          " transfer requires " +
          bytes +
          " bytes, available " +
          this.policy.uploadBytesPerFrame;
        if (streamed === "base") throw new AssetCapacityError(reason, () => false);
        this.blockedTransfer = reason;
        return false;
      }
    }
    for (const resource of model.resources) {
      if (
        !(resource instanceof ModelTexture) ||
        textureStorage(resource) !== resource ||
        staged.has(resource)
      )
        continue;
      if (!this.admit(transferBytes(resource))) return false;
      this.device.uploadModelTexture?.(resource);
      staged.add(resource);
    }
    if (!this.admit(geometry)) return false;
    this.device.bindModelTextures?.(model.resources);
    staged.add(model.resources);
    return true;
  }

  /** Startup uses the same physical texture owners and bounded slices as a live frame. */
  async stageRequired(model: ModelInstance, check: () => void) {
    while (!this.stage(model, "base")) {
      const slice = this.uploads.slices;
      await yieldWarmupTask();
      check();
      this.beginTransfers(slice);
    }
    this.trackModel(model);
  }

  /** Resume the transfers admitted by beginFrame. An actor stays hidden until
   * the next scene sample, even when its last texture finishes in this slice. */
  async stagePending(current: () => boolean) {
    const frame = this.frame;
    for (const { actors, world, rangeBase } of this.worlds) {
      const of = world === this.app.world ? undefined : "presentation";
      for (const [entity, actor] of actors) {
        const { model } = actor;
        if (actor.state !== "loading" || this.uploads.staged.has(model.resources)) continue;
        // Base transfer sizes were checked on admission. A source can be
        // replaced, or its last actor removed, while the device yields.
        while (
          matchesModel(world, entity, actor, rangeBase) &&
          world.getField(entity, Model3D, "visible") &&
          this.visible(entity, of) &&
          model.current() &&
          !this.stage(model)
        ) {
          const slice = this.uploads.slices;
          await yieldWarmupTask();
          if (!current() || frame !== this.frame) return;
          this.beginTransfers(slice);
        }
      }
    }
  }

  private beginTransfers(previous = this.uploads.slices) {
    // A live frame or a sibling preparation may already have opened this slice.
    if (previous !== this.uploads.slices) return;
    this.uploads.bytes = 0;
    this.uploads.slices++;
  }

  modelUploads() {
    const { bytes, peak, slices, deferred, refused } = this.uploads;
    return { limit: this.policy.uploadBytesPerFrame, bytes, peak, slices, deferred, refused };
  }

  private admit(bytes: number) {
    if (!this.uploads.slices) this.beginTransfers();
    // Only ordinary, non-streamed models can take a whole slice for one oversized upload.
    if (this.uploads.bytes && this.uploads.bytes + bytes > this.policy.uploadBytesPerFrame) {
      this.uploads.deferred++;
      return false;
    }
    this.uploads.bytes += bytes;
    this.uploads.peak = Math.max(this.uploads.peak, this.uploads.bytes);
    return true;
  }
  private activeCamera: Camera | undefined;

  get instanceCount() {
    return this.instances;
  }

  get complete() {
    if (this.missingModel) return false;
    for (const { actors, details } of this.worlds) {
      for (const actor of details.values()) if (!actor.model.current()) return false;
      for (const actor of actors.values()) if (!actor.model.current()) return false;
    }
    return true;
  }

  particleCoverage(view: View3D) {
    return this.particles.coverage(view, this.projectionView, minSpatialNdc(this.device.renderer));
  }

  private *dormantMeshes() {
    if (!this.dormantActors) return;
    for (const { actors } of this.worlds)
      for (const actor of actors.values()) {
        if (actor.state !== "dormant") continue;
        for (const { mesh } of actor.parts) yield mesh;
      }
  }

  private *cachedGeometries() {
    yield* this.geometry.values();
    for (const tile of this.tiles.values()) for (const level of tile.levels) yield level.geometry;
    for (const { actors, details } of this.worlds) {
      for (const actor of actors.values()) yield* actor.model.geometryBytes.keys();
      for (const actor of details.values()) yield* actor.model.geometryBytes.keys();
    }
  }

  measure() {
    const resources = measureScene(
      this.scene,
      this.cachedGeometries(),
      this.dormantMeshes(),
      this.device.ownsTexture,
      this.device.backend === "webgpu",
    );
    return {
      dormantActors: this.dormantActors,
      dormantBytes: this.dormantBytes,
      particleOutputs: this.particles.report(),
      instances: this.instances,
      posedModels: this.posedModels,
      paletteUploads: this.paletteUploads,
      paletteUploadBytes: this.paletteUploadBytes,
      sampledChannels: this.sampledChannels,
      ...resources,
      textureBytes:
        resources.textureBytes +
        this.variants.probes.textureBytes +
        this.variants.plants.textureBytes,
      probeBytes: this.variants.probes.textureBytes,
      shadowAtlasBytes: this.shadows?.activeBytes ?? 0,
      cachedShadowBytes: this.shadows?.cachedBytes ?? 0,
      targetBytes:
        resources.targetBytes + (this.shadows?.activeBytes ?? 0) + (this.shadows?.cachedBytes ?? 0),
    };
  }

  private geometryMode() {
    if (this.device.backend === "webgpu") return "webgpu";
    return this.device.caps?.().multiDraw ? "multiDraw" : "webgl2";
  }

  private countBatch(mesh: Mesh): void {
    const crowd = crowds.get(mesh);
    if (crowd)
      crowd.onUpload = (bytes) => {
        this.paletteUploads++;
        this.paletteUploadBytes += bytes;
      };
    mesh.onAfterRender = (_renderer, _scene, camera, geometry) => {
      if (camera === this.activeCamera && !isOcclusionReveal(geometry))
        this.instances +=
          mesh instanceof InstancedMesh ? mesh.count : geometryBatches.get(mesh)!.visible;
    };
  }

  private readonly modelIds = new Map<BufferGeometry | ModelTexture | Material, number>();
  private trackedModels = new WeakMap<ModelInstance["resources"], number>();
  private readonly releaseShared = (event: {
    target: BufferGeometry | ModelTexture | Material;
  }) => {
    const resource = event.target;
    const id = this.modelIds.get(resource);
    if (id !== undefined) this.ledger?.release(id);
    resource.removeEventListener("dispose", this.releaseShared);
    this.modelIds.delete(resource);
  };

  private trackModel(model: ModelInstance) {
    const ledger = this.ledger;
    if (!ledger?.tracking || this.trackedModels.get(model.resources) === ledger.deviceGeneration)
      return;
    for (const resource of model.resources) {
      if (resource instanceof ModelTexture && textureStorage(resource) !== resource) continue;
      if (ledger.isLive(this.modelIds.get(resource))) continue;
      const resourceClass =
        resource instanceof BufferGeometry
          ? "buffer"
          : resource instanceof ModelTexture
            ? "texture"
            : "material";
      const bytes =
        resource instanceof BufferGeometry
          ? model.geometryBytes.get(resource)!
          : resource instanceof ModelTexture
            ? bytesOf(resource)
            : 0;
      this.modelIds.set(
        resource,
        ledger.create({ resourceClass, bytes, owner: "spatial.model:" + model.path }),
      );
      resource.addEventListener("dispose", this.releaseShared);
    }
    this.trackedModels.set(model.resources, ledger.deviceGeneration);
  }

  private readonly geometryIds = new WeakMap<BufferGeometry, number>();
  private readonly skeletonIds = new WeakMap<SkinnedMesh["skeleton"], number>();

  constructor(
    private readonly app: App,
    private readonly assets: AssetsApi,
    private readonly device: Pick<
      SpatialDevice,
      "backend" | "beginView" | "sample" | "remainingFragmentSlots"
    > &
      Partial<
        Pick<
          SpatialDevice,
          | "allowSurface"
          | "caps"
          | "profile"
          | "createProgram"
          | "createPlane"
          | "viewMaterial"
          | "crowd"
          | "copyLightLayout"
          | "retireLighting"
          | "setupDirectionalShadow"
          | "setupLocalShadow"
          | "caps"
          | "createAtmosphere"
          | "physicalSky"
          | "releasePhysicalSky"
          | "reflectionProbe"
          | "onContextLoss"
          | "bindModelTextures"
          | "uploadModelTexture"
          | "ownsTexture"
        >
      > & {
        readonly renderer: SpatialProjection & { shadowMap: { enabled: boolean } };
      },
    private readonly textureOf: (handle: number) => Texture | undefined,
    private readonly visible: (entity: EntityId, of?: "presentation") => boolean,
    private readonly materials = new SpatialMaterials(app),
    private readonly ledger?: PhysicalResourceLedger,
    private readonly policy: ResidencyPolicy = defaultResidency,
    readonly cutaways = new Cutaways(app),
    private readonly contactShadows?: PixiRenderOptions["contactShadows"],
    private readonly particleSample?: readonly ParticleBinding3D[],
  ) {
    // The scene root is fixed. Keep Three's recursive updates inside visible
    // subtrees, including off-camera shadow casters and attached helpers.
    this.scene.matrixWorldAutoUpdate = false;
    this.scene.onBeforeRender = () => {
      for (const root of this.scene.children) {
        if (root.visible) root.updateMatrixWorld(true);
      }
    };
    this.epoch = app.timelineEpoch;
    this.surfaces = new Surfaces(device, textureOf, ledger);
    this.atmosphereShader = new Atmosphere(this.lights.cascades, device.createAtmosphere);
    this.particles = new ParticleDraws(
      this.scene,
      this.surfaces,
      (kind) => this.geometryFor(kind),
      (mesh) => this.countBatch(mesh),
      ledger,
    );
    if (particleSample) return;
    const source = probeWorld3D(app);
    const components = source === app.world ? app.components : app.presentationComponents;
    if (components.has(LightProbeVolume3D.name)) {
      this.probeVolumes = source.query(Read(LightProbeVolume3D));
    }
    if (components.has(ReflectionProbe3D.name)) {
      const domain = source === app.world ? undefined : "presentation";
      this.reflections = new ReflectionProbes(source, device, textureOf, (id) =>
        visible(id, domain),
      );
    }
    if (app.components.has(Primitive3D.name))
      this.worlds.push(
        bindWorld(
          app.world,
          this.scene,
          app.components.has(VisibilityRange3D.name),
          ledger,
          device.crowd,
        ),
      );
    if (app.hasPresentation && app.presentationComponents.has(Primitive3D.name))
      this.worlds.push(bindWorld(app.presentation, this.scene, true, ledger, device.crowd));
    for (const state of this.worlds) {
      this.waterContacts.push(state.contacts);
      // Invalidate the last draw set without walking the World on every paused frame.
      const removed = (_: World, id: EntityId) => {
        if (state.meshes.has(id) || state.actors.has(id)) this.drawablesRemoved = true;
      };
      for (const component of [Primitive3D, Billboard3D, Model3D, Transform3D, Surface3D])
        this.detachDrawables.push(state.world.onRemove(component, removed));
      if (state.terrain) this.detachDrawables.push(state.world.onRemove(Terrain3D, removed));
    }
    this.detachLoss = device.onContextLoss?.(() => {
      this.materials.invalidateWriters();
      this.cutaways.resetFade();
      this.clearResources();
    });
  }

  observeFallbacks() {
    const restore = this.worlds.map((state) => state.instances.observeFallbacks());
    for (const batch of this.activeBatches) restore.push(batch.observeFallbacks());
    if (this.activeTransparent) restore.push(this.activeTransparent.observeFallbacks());
    return () => {
      for (const reset of restore.reverse()) reset();
    };
  }

  particleVisibility() {
    return this.particles.visibility();
  }

  batchStats(): BatchStats[] {
    const result: BatchStats[] = [];
    for (const state of this.worlds) state.instances.report(result);
    for (const batch of this.activeBatches) batch.report(result);
    this.activeTransparent?.report(result);
    this.particles.reportBatches(result);
    return result;
  }

  private retireDetails(before: number) {
    if (!this.demands.size) return;
    for (const [source, demand] of this.demands)
      if (demand.boundFrame !== this.frame || demand.requestedFrame < before) {
        demand.release();
        this.demands.delete(source);
      }
    for (const state of this.worlds)
      for (const [id, actor] of state.details) {
        if (actor.lastUsed === this.frame) continue;
        if (actor.lastUsed < before || !this.demands.has(actor.source) || !state.actors.has(id)) {
          this.disposeActor(actor);
          state.details.delete(id);
        }
      }
  }

  private keepModels({ view, modelUses }: SceneOutput) {
    if (!modelUses) return;
    for (const state of this.worlds) {
      const { world } = state;
      const of = world === this.app.world ? undefined : "presentation";
      for (const [entity, actor] of state.actors) {
        const use = modelUses.get(actor);
        if (
          !use ||
          actor.state !== "resident" ||
          !world.isActive(entity) ||
          !world.has(entity, Transform3D) ||
          !matchesModel(world, entity, actor, state.rangeBase) ||
          !this.visible(entity, of)
        )
          continue;
        const data = world.get(entity, Model3D);
        if (!data.visible || !showsLayer(view, data.layer) || !actor.model.current()) continue;
        // Only a fresh selection can submit this root to another camera.
        actor.root.visible = false;
        actor.lastUsed = this.frame;
        if (use === "base" || data.source !== use.source || !state.rangeBase?.has(entity)) continue;
        const demand = this.demands.get(use.source);
        if (!demand) continue;
        const detail = state.details.get(entity);
        if (detail) {
          if (detail.source !== use.source || !detail.model.current()) continue;
          detail.lastUsed = this.frame;
        }
        this.requestDetail(demand, use.excess);
      }
    }
  }

  beginFrame(
    alpha: number,
    views?: readonly View3D[],
    phase: "startup" | "current" = "current",
    outputs: readonly SceneOutput[] = [],
  ): void {
    // Prepare the widest shared layout before compiling even the first camera's exclusive materials.
    this.expandedLights =
      !!views &&
      views.length > 1 &&
      views.some((view) => (this.environment(view)?.localLights ?? "auto") !== "auto");
    const drawing = views?.length !== 0;
    const reset =
      this.epoch !== this.app.timelineEpoch ||
      this.worlds.some((state) => state.restore !== state.world.restoreCount);
    // WebGL programs belong to materials. WebGPU also holds them through the render objects.
    // A paused camera can release its targets while the same ECS drawables keep both warm.
    const idleScene = !drawing && !reset && !this.drawablesRemoved;
    const betweenUpdates = idleScene && outputs.some((output) => output.state === "periodic");
    const keepDrawables = idleScene && outputs.some((output) => output.state === "paused");
    if (betweenUpdates) this.variants.restore();
    else this.variants.begin();
    if (drawing) this.reflections?.beginFrame(alpha);
    else this.reflections?.clear();
    this.decals.rows.length = 0;
    this.frame++;
    this.alpha = alpha;
    if (reset) this.invalidateShadows();
    else {
      this.retireLighting();
      this.shadows?.begin();
    }
    for (const state of this.worlds)
      for (const actor of state.details.values()) actor.root.visible = false;
    this.beginTransfers();
    this.deferredLayers.clear();
    this.edgeLayers.clear();
    for (const [mesh, order] of this.originalOrder) mesh.renderOrder = order;
    this.originalOrder.clear();
    this.activeTransparent?.hide();
    for (const batch of this.activeBatches) batch.hide();
    this.activeBatches.length = 0;
    this.activeTransparent = undefined;
    for (const state of this.worlds) {
      if (state.restore === state.world.restoreCount && this.epoch === this.app.timelineEpoch)
        continue;
      state.histories.clear();
      state.contacts.generation++;
      // Active clones are sampled absolutely below, including after a seek.
      for (const [entity, actor] of state.actors)
        if (actor.state !== "resident") {
          this.disposeActor(actor);
          state.actors.delete(entity);
        }
      state.restore = state.world.restoreCount;
    }
    this.epoch = this.app.timelineEpoch;
    this.instances = 0;
    this.posedModels = this.sampledChannels = 0;
    this.paletteUploads = this.paletteUploadBytes = 0;
    this.missingModel = false;
    for (const [key, camera] of this.cameras) {
      if (this.usedCameras.has(key)) continue;
      if (
        outputs.some(
          ({ destination, view, state }) =>
            state !== "paused" && viewKey(view, this.app.world, destination) === key,
        )
      )
        continue;
      camera.dispose();
      this.cameras.delete(key);
      for (const state of this.worlds) {
        state.batches.get(key)?.dispose();
        state.batches.delete(key);
        state.histories.delete(key);
      }
      this.transparent.get(key)?.dispose();
      this.transparent.delete(key);
    }
    this.usedCameras.clear();
    this.draws.length = 0;
    this.planes.length = 0;
    this.hideSelected();
    const idle: Dormant[] = [];
    this.splitCasters = false;
    this.outlines.clear();
    if (!reset)
      for (const output of outputs) if (output.state === "periodic") this.keepModels(output);
    if (drawing) {
      for (const state of this.worlds) this.syncLights(state, alpha, views);
      for (const state of this.worlds) {
        const selected = state.outlines.sync();
        if (selected.size) this.outlines.set(state.world, selected);
        this.sync(state, alpha, views, phase, idle);
      }
    } else {
      // Retire detached inputs and advance residency without sampling a new pose.
      const held = outputs.some((output) => output.state !== "paused");
      for (const state of this.worlds) {
        finishChunks(state, 0);
        this.retireActors(state, 0, idle);
        if (betweenUpdates) continue;
        if (!keepDrawables) {
          this.retireMeshes(state, undefined, held);
          state.instances.dispose();
        }
        for (const { light } of state.lamps.values()) remove(light);
        state.lamps.clear();
      }
    }
    // Retire detached sources even during preparation, which may skip endFrame.
    this.retireDetails(reset ? this.frame : this.frame - 1);
    this.evictDormant(idle);
    if (betweenUpdates) return;
    if (!keepDrawables)
      for (const [key, tile] of this.tiles)
        if (tile.frame !== this.frame) this.releaseTile(key, tile);
    this.decals.pack();
    this.particles.sync(this.app, alpha, this.draws, drawing ? this.particleSample : []);
    if (this.particleSample) {
      const { layers } = this.particles.report();
      if (layers.length !== this.particleSample.length || layers.some((row) => !row.admitted))
        throw new Error("Particle outputs exceed the active profile or lack drawable geometry");
    }
    if (!keepDrawables) this.surfaces.endFrame();
    this.drawablesRemoved = false;
  }

  private evictDormant(idle: Dormant[]) {
    idle.sort(
      (a, b) =>
        a.actor.lastUsed - b.actor.lastUsed ||
        a.entity - b.entity ||
        Number(a.state.world !== this.app.world) - Number(b.state.world !== this.app.world),
    );
    // Work newest first. Stop checking generations at the budget limit because current() marks use.
    let count = 0;
    let bytes = 0;
    let withinBudget = true;
    for (let i = idle.length - 1; i >= 0; i--) {
      const { state, actor, entity } = idle[i]!;
      withinBudget &&=
        count < this.policy.maxDormantActors &&
        bytes + actor.privateBytes <= this.policy.maxDormantBytes &&
        this.frame - actor.lastUsed <= this.policy.idleFrames;
      if (withinBudget && actor.model.current()) {
        count++;
        bytes += actor.privateBytes;
        continue;
      }
      this.disposeActor(actor);
      state.actors.delete(entity);
    }
    this.dormantActors = count;
    this.dormantBytes = bytes;
  }

  inheritDeviceState(displayed: SpatialScene) {
    // Both scenes submit to the same device. A completed upload is usable in
    // either direction, even after the temporary scene releases its actors.
    this.uploads = displayed.uploads;
    this.device.copyLightLayout?.(displayed.scene, this.scene);
    this.atmosphereShader.inheritLightLayout(displayed.scene, this.scene);
  }

  releasePreparedShadows() {
    // Retire the temporary maps. Disposing the lights here also drops WebGPU's
    // prepared shadow materials before the first live draw can acquire their pipelines.
    this.retireDetails(this.frame);
    this.retireLighting();
    this.shadows?.begin();
    this.shadows?.end();
  }

  private retireLighting() {
    this.lights.clear();
    this.lighting = undefined;
    if (!this.activeCamera) return;
    this.activeCamera = undefined;
    setLightingView(this.scene, undefined);
    Atmosphere.retire(this.scene);
    this.device.retireLighting?.(this.scene);
  }

  invalidateShadows() {
    this.retireLighting();
    this.shadows?.dispose();
    this.shadows = undefined;
  }

  endFrame() {
    // All views have selected their levels. Only a requested refinement still owns a lease.
    this.retireDetails(this.frame);
    this.shadows?.end();
  }

  backfillResources(): void {
    for (const plane of this.planes) plane.track();
    this.variants.probes.backfillResources();
    this.variants.plants.backfillResources();
    this.shadows?.backfillResources();
    for (const { instances, batches } of this.worlds) {
      instances.backfillResources();
      for (const batch of batches.values()) batch.backfillResources();
    }
    for (const [kind, geometry] of this.geometry) this.trackGeometry(kind, geometry);
    for (const [key, tile] of this.tiles)
      for (const level of tile.storage) this.trackGeometry(key, level.geometry);
    for (const { actors } of this.worlds)
      for (const actor of actors.values()) {
        this.trackModel(actor.model);
        this.trackSkeletons(actor);
      }
  }

  private geometryFor(kind: Shape, tangents = false) {
    const key = tangents ? kind + "/tangents" : kind;
    let geometry = this.geometry.get(key);
    if (!geometry) {
      geometry = createGeometry(kind);
      if (tangents) geometry.computeTangents();
      this.geometry.set(key, geometry);
    }
    return this.trackGeometry(key, geometry);
  }

  private terrainField(source: string) {
    try {
      return terrainSource(this.app, source);
    } catch (cause) {
      // A dangling reference aborts frame sync before the unused-tile sweep.
      for (const [key, tile] of this.tiles) if (tile.source === source) this.releaseTile(key, tile);
      throw cause;
    }
  }

  private releaseTile(key: string, tile: ReturnType<typeof terrainLevels>) {
    this.tiles.delete(key);
    tile.release();
  }

  private readonly releaseGeometry = (geometry: BufferGeometry) => {
    const id = this.geometryIds.get(geometry);
    if (id !== undefined) {
      this.geometryIds.delete(geometry);
      this.ledger?.release(id);
    }
    geometry.dispose();
  };

  private trackGeometry(kind: string, geometry: BufferGeometry) {
    if (this.ledger?.tracking && !this.ledger.isLive(this.geometryIds.get(geometry))) {
      const id = this.ledger.create({
        resourceClass: "buffer",
        owner: `spatial.geometry:${kind}`,
        bytes: geometryByteLength(geometry, this.device.backend === "webgpu"),
      });
      this.geometryIds.set(geometry, id);
    }
    return geometry;
  }

  private trackSkeletons(actor: Actor) {
    if (!actor.skeletons || !this.ledger?.tracking) return;
    for (const skeleton of actor.skeletons) {
      if (this.ledger.isLive(this.skeletonIds.get(skeleton))) continue;
      this.skeletonIds.set(
        skeleton,
        this.ledger.create({
          resourceClass: "skeleton",
          owner: "spatial.skeleton:" + actor.model.path,
          bytes: skeleton.boneMatrices?.byteLength ?? 0,
        }),
      );
    }
  }

  private disposeActor(actor: Actor): void {
    if (actor.skeletons) {
      for (const skeleton of actor.skeletons) {
        const id = this.skeletonIds.get(skeleton);
        if (id !== undefined) {
          this.skeletonIds.delete(skeleton);
          this.ledger?.release(id);
        }
      }
    }
    releaseActor(actor);
  }

  private acquireActor(previous: Actor | undefined, source: number, scene: string) {
    if (
      previous &&
      previous.source === source &&
      previous.scene === scene &&
      previous.model.current()
    )
      return previous;
    const model = modelInstance(this.assets, source, scene);
    if (!model) return;
    if (previous) this.disposeActor(previous);
    return createActor(model, source, scene);
  }

  private addToScene(actor: Actor, world: World, entity: EntityId) {
    for (const { mesh } of actor.parts) {
      if (mesh instanceof InstancedMesh) {
        this.countBatch(mesh);
        actor.privateBytes +=
          mesh.instanceMatrix.array.byteLength + (mesh.instanceColor?.array.byteLength ?? 0);
      }
      if (mesh instanceof SkinnedMesh) {
        const skeleton = mesh.skeleton;
        const skeletons = (actor.skeletons ??= new Set());
        if (skeletons.has(skeleton)) continue;
        skeletons.add(skeleton);
        if (!skeleton.boneTexture) skeleton.computeBoneTexture();
        actor.privateBytes += skeleton.boneMatrices!.byteLength;
        const image = skeleton.boneTexture!;
        pendingBoneImages.add(image);
        image.onUpdate = () => {
          pendingBoneImages.delete(image);
          this.paletteUploads++;
          this.paletteUploadBytes += skeleton.boneMatrices!.byteLength;
        };
      }
    }
    actor.root.userData = { world, entity, modelInstance: actor.model };
    this.scene.add(actor.root);
  }

  private poseActor(
    actor: Actor,
    world: World,
    entity: EntityId,
    alpha: number,
    transform: Affine3D,
    outfit: number,
    range?: Range,
    views?: readonly View3D[],
    layer = 0,
  ) {
    actor.model.selectOutfit(outfit);
    const pose =
      sampleModelPose3D(world, entity, alpha) ??
      sampleModelAnimation3D(this.app, world, entity, alpha, actor.model.durationOf);
    const { root } = actor;
    setPlacement(root, transform);
    let playback: VertexPlayback | undefined;
    if (range?.minimumDistance && views && pose && !("nodes" in pose)) {
      const bake = tryVertexAnimation3D(this.app, actor.model.path);
      const device = bake && this.device.crowd;
      if (
        bake &&
        device &&
        !hasShear(root.matrix) &&
        root.matrix.determinant() > 0 &&
        actor.parts.every(({ mesh }) => crowdLayout(mesh.geometry, device, true))
      ) {
        playback = vertexPlayback(
          bake,
          modelDescriptor(this.assets, actor.source)!,
          actor.scene,
          pose,
          actor.parts,
          root.matrix,
          views,
          layer,
          range.minimumDistance,
          device.maxTextureSize,
        );
      }
      if (playback && !playback.live) {
        actor.restBounds = undefined;
        root.matrixWorld.copy(root.matrix);
        return { pose, playback };
      }
    }
    // These roots are direct children of the identity scene. Compare the actual
    // sampled transform so attachments and interpolated frames invalidate the bounds.
    if (pose || !actor.restBounds || !root.matrix.equals(root.matrixWorld)) {
      actor.restBounds = undefined;
      actor.model.sample(pose);
      root.updateMatrixWorld(true);
    }
    return { pose, playback };
  }

  private currentEmissionSource(
    state: WorldScene,
    entity: EntityId,
    descriptor?: ModelDescriptor3D,
  ) {
    const sampling = state.emissionSources.get(entity);
    if (!sampling) return;
    const { world } = state;
    if (
      sampling.epoch === this.app.timelineEpoch &&
      sampling.restore === world.restoreCount &&
      matchesModel(world, entity, sampling) &&
      // A paused emitter may inspect residency, but only sampling may request the source.
      (descriptor
        ? descriptor === sampling.descriptor
        : this.assets.status(sampling.source).state === "loaded")
    ) {
      const outfit = world.getField(entity, Model3D, "outfit");
      if (sampling.outfit !== outfit) {
        sampling.outfit = outfit;
        sampling.generation = Symbol();
        sampling.capture = undefined;
      }
      return sampling;
    }
    if (sampling.actor) this.disposeActor(sampling.actor);
    state.emissionSources.delete(entity);
    return undefined;
  }

  modelSurface(world: World, entity: EntityId, options: ModelSurfaceOptions) {
    const { alpha, slot } = options;
    const state = this.worlds.find((item) => item.world === world);
    const label = `[render-pixi] entity ${entity} Model3D`;
    if (!state || !world.isActive(entity) || !world.has(entity, Model3D))
      throw new Error(`${label}: expected a live model in this app`);
    if (!(alpha >= 0 && alpha <= 1)) throw new Error(`${label}: expected alpha in [0, 1]`);
    const model = world.get(entity, Model3D);
    const { scene } = model;
    const source = modelSource(model);
    const binding =
      `${label} source ${source} scene "${scene}"` + (slot === undefined ? "" : ` slot "${slot}"`);
    const transform =
      options.space === "local" ? affine3D.identity() : sampleDrawable3D(world, entity, alpha);
    if (!transform) throw new Error(`${binding}: missing attachment`);
    // A request between two camera draws must never re-pose their published actor.
    const descriptor = modelDescriptor(this.assets, source);
    if (!descriptor) throw new Error(`${binding}: model not loaded`);
    let sampling = this.currentEmissionSource(state, entity, descriptor);
    if (!sampling) {
      sampling = {
        descriptor,
        source,
        scene,
        generation: Symbol(),
        outfit: model.outfit,
        restore: world.restoreCount,
        epoch: this.app.timelineEpoch,
        requested: false,
      };
      state.emissionSources.set(entity, sampling);
    }
    const actor = (sampling.actor ??= this.acquireActor(undefined, source, scene)!);
    this.poseActor(actor, world, entity, alpha, transform, model.outfit);
    const meshes = actor.parts.flatMap(({ mesh, original }, primitive) => {
      if (mesh.geometry.index?.count === 0) return [];
      if (slot !== undefined && (Array.isArray(original) || actor.model.slot(original) !== slot))
        return [];
      return [{ mesh, primitive }];
    });
    sampling.capture = captureSurface(
      binding,
      sampling.generation,
      meshes,
      options,
      sampling.capture,
    );
    sampling.requested = true;
    return sampling.capture.surface;
  }

  private syncModels(
    state: WorldScene,
    views: readonly View3D[] | undefined,
    shown: (entity: EntityId) => boolean,
    prepare: (entity: EntityId, data: ReadonlyCursor<typeof Model3D.schema>) => Actor | undefined,
    place: (member: Placement) => void,
  ): number {
    const { world, models } = state;
    const count = models.count();
    if (!count) return 0;

    // The presentation World has the full affine transform. Simulation interpolates
    // its own history, and an unindexed pose provider can affect any entity.
    const targets = world !== this.app.world && modelPoseTargets3D(world);
    if (targets) (state.cache ??= modelCache(world)).update(targets);
    else state.cache = undefined;

    const showsModel = (layer: number) => {
      if (!views) return true;
      for (const view of views) if (showsLayer(view, layer)) return true;
      return false;
    };
    // All clones of the loaded source share residency. Skeletons belong to each actor.
    const resident = (entry: RetainedModel) => {
      const { model } = entry.actor;
      if (!model.current() || !this.uploads.staged.has(model.resources)) return false;
      entry.generation.residentFrame = this.frame;
      this.trackModel(model);
      return true;
    };
    const { cache } = state;
    const columns = world.readColumns(Model3D);
    let used = 0;
    const [data] = models.cursors;
    const visibleLayers: boolean[] = [];
    const tracking = this.ledger?.tracking;
    for (let i = 0; i < count; i++) {
      const entity = models.seek(i);
      const slot = entitySlot(entity);
      const handle = columns.source[slot]!;
      const layer = columns.layer[slot]!;
      const edgeShadow = !!columns.edgeShadow[slot];
      if (edgeShadow && handle) this.edgeLayers.add(layer);
      if (!columns.visible[slot] || !handle || !shown(entity)) continue;
      if (!(visibleLayers[layer] ??= showsModel(layer))) continue;

      let actor: Actor | undefined;
      const entry = cache?.bySlot[slot];
      if (
        entry &&
        cache?.eligible[slot] &&
        entry.member.entity === entity &&
        entry.actor.scene === data.scene &&
        (entry.generation.residentFrame === this.frame || resident(entry))
      ) {
        actor = entry.actor;
        if (tracking) this.trackSkeletons(actor);
        place(entry.member);
      } else {
        if (cache && entry) cache.bySlot[slot] = undefined;
        actor = prepare(entity, data);
        if (!actor) continue;
      }
      actor.lastUsed = this.frame;
      used++;
    }
    return used;
  }

  private groundFor(state: WorldScene, entity: EntityId, field?: { width: number; depth: number }) {
    if (!state.ground?.has(entity)) return;
    const { world } = state;
    const data = world.get(entity, TerrainSurface3D);
    const { slot, layers } = data;
    if (
      world.has(entity, Model3D) &&
      (!slot ||
        (world.has(entity, Surface3D) && world.getField(entity, Surface3D, "slot") === slot))
    )
      throw new Error(
        `[render-pixi] entity ${entity} TerrainSurface3D requires a distinct model slot "${slot}"`,
      );
    if (data.albedoLayers || data.splatMap || data.splatMap2) {
      const input = terrainSplat(data, this.textureOf, entity, this.app.get(Render).quality, field);
      return { slot, input, paired: true };
    }
    const input = prepareTerrainMaterial3D(this.app, data);
    const stack = this.textureOf(layers)?.source;
    if (stack && (stack.viewDimension !== "2d-array" || stack.arrayLayerCount < 4))
      throw new Error(
        `[render-pixi] entity ${entity} TerrainSurface3D slot "${slot}" requires four RGBA8 layers in a *.layers.png texture`,
      );
    return { slot, input: stack ? input : undefined };
  }

  private sync(
    state: WorldScene,
    alpha: number,
    views: readonly View3D[] | undefined,
    phase: "startup" | "current",
    idle: Dormant[],
  ): void {
    const { world, actors, meshes, instances } = state;
    const bindings = this.materials.current(world);
    const usesProgram = (entity: EntityId) =>
      world.has(entity, Surface3D) && world.getField(entity, Surface3D, "shader") !== 0;
    // The first pose input callback can only bind a surface after publication.
    const awaitingInputs =
      phase === "startup"
        ? (entity: EntityId) => usesProgram(entity) && !bindings?.get(entity)?.values
        : undefined;
    const programOf = (
      entity: EntityId,
      kind: "mesh" | "plane" | "terrain",
      vertexColors = false,
    ): ProgramBinding | undefined => {
      if (!usesProgram(entity)) return;
      const sample = bindings?.get(entity);
      if (!sample?.values)
        throw new Error(
          "[render-pixi] entity " + entity + " Surface3D.shader requires committed inputs",
        );
      const data = resolved(entity);
      if (data.subsurfaceMode !== "none" && sample.shader.lighting !== "pbr")
        throw new Error(
          "[render-pixi] entity " + entity + " Surface3D.subsurfaceMode requires a lit shader",
        );
      if (
        (sample.shader.spatial.color || sample.shader.spatial.depth) &&
        data.alphaMode !== "blend"
      )
        throw new Error(
          sample.shader.sourceFile + ": opaque surface cannot read its own attachment",
        );
      return this.surfaces.program(
        { shader: sample.shader, values: sample.values },
        kind,
        data.color,
        data.opacity,
        data.blend,
        data.sourceAlpha,
        data,
        vertexColors,
      );
    };
    instances.beginFrame(
      this.frame,
      undefined,
      this.probeVolumes?.isEmpty() === false,
      this.reflections,
    );
    const of = world === this.app.world ? undefined : "presentation";
    const shown = (entity: EntityId) => this.visible(entity, of);
    state.contacts.sample(alpha, shown);
    state.decals.each((entity, data) => {
      if (!data.visible || !shown(entity)) return;
      const pose = sampleDrawable3D(world, entity, alpha);
      if (pose)
        this.decals.rows.push({
          entity,
          domain: Number(world !== this.app.world),
          data: world.get(entity, Decal3D),
          pose: { ...pose },
        });
    });
    const seen = new Set<EntityId>();
    const meshFor = (
      entity: EntityId,
      kind: Shape | BufferGeometry,
      surface: SurfaceBinding | ProgramBinding | PlaneSurface,
      cast: boolean,
      receive: boolean,
      transform: Affine3D,
    ) => {
      const geometry =
        typeof kind === "string"
          ? this.geometryFor(kind, "toon" in surface && !!surface.toon?.bands.z)
          : kind;
      let entry = meshes.get(entity);
      if (!entry) {
        const mesh = new Mesh(geometry, surface.material);
        mesh.userData = { world, entity };
        entry = { mesh, surface };
        meshes.set(entity, entry);
        this.scene.add(mesh);
      }
      if (entry.surface !== surface && entry.surface instanceof PlaneSurface)
        entry.surface.dispose();
      entry.surface = surface;
      const { mesh } = entry;
      seen.add(entity);
      mesh.layers.set(0);
      if (mesh.geometry !== geometry) {
        mesh.geometry = geometry;
        if (geometry.morphAttributes.position) {
          if (!mesh.morphTargetInfluences) mesh.updateMorphTargets();
        } else if (mesh.morphTargetInfluences) {
          mesh.morphTargetInfluences = undefined;
          mesh.morphTargetDictionary = undefined;
        }
      }
      mesh.material = surface.material;
      mesh.castShadow = cast;
      mesh.receiveShadow = receive;
      setPlacement(mesh, transform);
      mesh.updateMatrixWorld(true);
      mesh.frustumCulled = !hasShear(mesh.matrixWorld);
      return mesh;
    };
    const resolved = (entity: EntityId) => {
      const data = world.has(entity, Surface3D) ? world.get(entity, Surface3D) : defaultSurface;
      validateSurfaceDetail(data, entity);
      if (
        data.kind === "toon" &&
        !(
          data.toonSteps >= 2 &&
          data.rimPower > 0 &&
          Number.isFinite(data.rimPower) &&
          data.specularStep >= 0 &&
          data.specularStep <= 1 &&
          data.hairAnisotropy >= 0 &&
          data.hairAnisotropy <= 1
        )
      )
        throw new Error(
          `[render-pixi] entity ${entity} Surface3D requires toonSteps >= 2, positive rimPower and specularStep/hairAnisotropy in [0, 1]`,
        );
      if (!(data.weatherMask >= 0 && data.weatherMask <= 1))
        throw new Error(`[render-pixi] entity ${entity} Surface3D.weatherMask must be in [0, 1]`);
      if (data.subsurfaceMode !== "none") {
        if (data.kind === "basic" || (!data.shader && world.has(entity, Billboard3D)))
          throw new Error(
            "[render-pixi] entity " + entity + " Surface3D.subsurfaceMode requires a lit surface",
          );
        if (
          data.subsurfaceMode === "separable" &&
          (!(data.subsurfaceRadius > 0) || !Number.isFinite(data.subsurfaceRadius))
        )
          throw new Error(
            "[render-pixi] entity " +
              entity +
              " Surface3D.subsurfaceRadius must be finite and positive",
          );
      }
      if (data.slot && !world.has(entity, Model3D))
        throw new Error("entity " + entity + " Surface3D.slot missing: " + data.slot);
      if (!world.has(entity, SurfaceOverride3D)) return data;
      const override = world.get(entity, SurfaceOverride3D);
      if (override.slot && !world.has(entity, Model3D))
        throw new Error("entity " + entity + " SurfaceOverride3D.slot missing: " + override.slot);
      return !override.slot || override.slot === data.slot ? modifySurface(data, override) : data;
    };
    const surfaceOf = (
      entity: EntityId,
      kind: "mesh" | "plane" | "terrain",
      vertexColors = false,
    ) =>
      programOf(entity, kind, vertexColors) ??
      this.surfaces.surface(
        world.has(entity, Surface3D) || world.has(entity, SurfaceOverride3D)
          ? resolved(entity)
          : undefined,
        kind === "plane",
        vertexColors,
      );

    const rangeOf = (entity: EntityId) =>
      state.rangeBase?.has(entity) ? world.get(entity, VisibilityRange3D) : undefined;
    let placed = 0;
    const place = (member: Placement) => {
      const demand = member.exact && this.demands.get(member.exact);
      if (demand) demand.boundFrame = this.frame;
      const prior = state.order[placed];
      if (prior !== member) {
        state.order[placed] = member;
        if (!prior || prior.entity !== member.entity || prior.range.chunk !== member.range.chunk) {
          state.regroup = true;
        } else if (!state.regroup) {
          const group = state.placements.get(member.range.chunk || member.entity)!;
          member.offset = prior.offset;
          group.members[member.offset] = member;
          group.changed = true;
        }
      }
      placed++;
    };
    const submit = (
      entity: EntityId,
      draw: BatchSource,
      range: Range | undefined,
      { castShadow, receiveShadow }: Pick<Placement, "castShadow" | "receiveShadow">,
      exact?: number,
      pose?: ModelPose3D | ModelSample3D,
      actor?: Actor,
      playback?: VertexPlayback,
    ) => {
      draw.staticGeometry =
        !pose &&
        !draw.terrain &&
        !draw.foliage &&
        !draw.billboard &&
        (!!range?.chunk || world.has(entity, StaticTransform3D));
      draw.staticCaster =
        this.splitCasters &&
        castShadow &&
        !pose &&
        !draw.foliage &&
        !draw.billboard &&
        (world.has(entity, StaticTransform3D) || (!!state.terrain && world.has(entity, Terrain3D)));
      draw.occluder = range?.occluder;
      if (!range) {
        if (world.has(entity, Cutaway3D)) draw.mark = world.get(entity, Cutaway3D);
        draw.silhouette = silhouette(world, entity);
        if (actor) actor.restBounds = undefined;
        if (draw.billboard) this.draws.push(draw);
        else instances.add(entity, draw);
        return;
      }
      validateVisibilityRange3D(entity, range);
      const error = worldError(draw.root.matrixWorld, range.deviation);
      const padding = draw.plane?.inputs.water?.margin ?? draw.foliage?.padding ?? 0;
      let bounds =
        actor?.restBounds?.error === error && actor.restBounds.padding === padding
          ? actor.restBounds.bounds
          : draw.terrain?.bounds;
      // Fixed-stride terrain has no LOD record, but its fragment program preserves the tile bounds.
      if (
        !bounds &&
        !("parts" in draw) &&
        draw.surface &&
        "program" in draw.surface &&
        !(state.terrain && world.has(entity, Terrain3D))
      ) {
        bounds = new Box3().makeEmpty();
      } else if (draw.billboard) {
        // All camera-facing orientations fit in the sphere around the anchor.
        const { width, height } = draw.billboard;
        bounds = new Box3()
          .expandByPoint(draw.root.position)
          .expandByScalar(Math.hypot(width, height) / 2);
      }
      if (playback && !playback.live) bounds = playback.bounds;
      bounds ??= new Box3().setFromObject(draw.root).expandByScalar(error + padding);
      if (playback?.live) bounds.union(playback.bounds);
      const member = {
        entity,
        range,
        draw,
        bounds,
        error,
        castShadow,
        receiveShadow,
        exact,
        pose,
        playback,
        offset: 0,
      };
      if (draw.plane) draw.plane.visibility = { range, bounds };
      place(member);
      if (actor && !pose) {
        actor.restBounds = { bounds, error, padding };
        state.cache?.retain(actor, member);
      }
      draw.root.visible = false;
    };
    state.primitives.each((entity, data) => {
      if (data.edgeShadow) this.edgeLayers.add(data.layer);
      if (!data.visible || !shown(entity)) return;
      if (world.has(entity, Billboard3D) || world.has(entity, Model3D)) {
        throw new Error(`[render-pixi] entity ${entity} Primitive3D requires a single drawable`);
      }
      const transform = sampleDrawable3D(world, entity, alpha);
      if (!transform || awaitingInputs?.(entity)) return;
      const water = state.water.has(entity);
      if (water || state.mirrors.has(entity)) {
        if (data.kind !== "plane" || usesProgram(entity))
          throw new Error(
            "[render-pixi] entity " + entity + " needs a Primitive3D plane without a custom shader",
          );
        const existing = meshes.get(entity)?.surface;
        if (!this.device.createPlane)
          throw new Error("[render-pixi] missing planar material factory");
        const plane =
          existing instanceof PlaneSurface && !!existing.water === water
            ? existing
            : new PlaneSurface(this.device.createPlane, water, this.ledger);
        const animated =
          water && state.water.get(entity) > 0 && world.getField(entity, Water3D, "amplitude") > 0;
        const root = meshFor(
          entity,
          animated ? "water" : "plane",
          plane,
          data.castShadow,
          data.receiveShadow,
          transform,
        );
        plane.place(
          world,
          entity,
          root,
          data.layer,
          resolved(entity).color,
          this.app.world.resource(Time).elapsed,
        );
        plane.contacts = this.waterContacts;
        plane.visibility = undefined;
        this.planes.push(plane);
        submit(
          entity,
          {
            root,
            layer: data.layer,
            plane,
            surface: undefined,
            displacedBounds: water ? plane.bounds : undefined,
          },
          rangeOf(entity),
          data,
        );
        return;
      }
      const surface = surfaceOf(entity, data.kind === "plane" ? "plane" : "mesh");
      const root = meshFor(
        entity,
        data.kind,
        surface,
        data.castShadow,
        data.receiveShadow,
        transform,
      );
      submit(
        entity,
        { root, layer: data.layer, surface, edgeShadow: data.edgeShadow },
        rangeOf(entity),
        data,
      );
    });

    state.terrain?.each((entity, data) => {
      if (!data.visible || !shown(entity)) return;
      if (
        world.has(entity, Primitive3D) ||
        world.has(entity, Model3D) ||
        world.has(entity, Billboard3D)
      )
        throw new Error("[render-pixi] entity " + entity + " Terrain3D requires a single drawable");
      const transform = sampleDrawable3D(world, entity, alpha);
      if (!transform || awaitingInputs?.(entity)) return;
      const { source, x, z, endX, endZ, stride, morphBand } = data;
      if (!(morphBand >= 0 && morphBand <= 1))
        throw new Error("[graphics3D] invalid Terrain3D.morphBand on entity " + entity);
      const key = JSON.stringify([source, x, z, endX, endZ, stride, morphBand > 0]);
      const field = this.terrainField(source);
      let tile = this.tiles.get(key);
      if (tile?.field !== field) {
        const next = terrainLevels(
          field,
          data,
          this.device.backend === "webgpu",
          this.releaseGeometry,
          tile,
        );
        if (tile !== next) {
          this.tiles.set(key, next);
          tile?.release();
        }
        tile = next;
      }
      tile.frame = this.frame;
      for (const level of tile.storage) this.trackGeometry(key, level.geometry);
      const { levels } = tile;
      const ground = this.groundFor(state, entity, field);
      const vertexColors = tile.mesh.colors !== undefined;
      let surface: SurfaceBinding | ProgramBinding;
      if (ground) {
        const paint = resolved(entity);
        if (
          ground.slot ||
          (!paint.texture && !ground.paired) ||
          paint.shader ||
          paint.kind === "basic" ||
          paint.alphaMode !== "opaque"
        )
          throw new Error(
            `[render-pixi] entity ${entity} TerrainSurface3D requires an opaque lit Surface3D with a texture and no slot or shader`,
          );
        surface =
          ground.input && "shader" in ground.input
            ? this.surfaces.program(
                {
                  shader: ground.input.shader,
                  values: { ...ground.input.values, map: paint.texture },
                },
                "terrain",
                paint.color,
                paint.opacity,
                paint.blend,
                paint.sourceAlpha,
                paint,
                vertexColors,
              )
            : this.surfaces.surface(paint, false, vertexColors, ground.input);
      } else surface = surfaceOf(entity, "terrain", vertexColors);
      const root = meshFor(
        entity,
        levels[0]!.geometry,
        surface,
        data.castShadow,
        data.receiveShadow,
        transform,
      );
      const range = rangeOf(entity);
      const terrain =
        levels.length > 1
          ? {
              levels,
              bounds: new Box3().setFromObject(root),
              band: morphBand,
              minimumDistance:
                range?.minimumDistance ?? VisibilityRange3D.schema.minimumDistance.defaultValue,
              tolerance: range?.tolerance ?? VisibilityRange3D.schema.tolerance.defaultValue,
            }
          : undefined;
      submit(entity, { root, layer: data.layer, surface, terrain, heightfield: true }, range, data);
    });
    state.billboards.each((entity, data) => {
      if (!data.visible || !shown(entity)) return;
      if (world.has(entity, Model3D)) {
        throw new Error(`[render-pixi] entity ${entity} Billboard3D requires a single drawable`);
      }
      const transform = sampleDrawable3D(world, entity, alpha);
      if (!transform || awaitingInputs?.(entity)) return;
      const surface =
        programOf(entity, "plane") ??
        (world.has(entity, Surface3D) || world.has(entity, SurfaceOverride3D)
          ? this.surfaces.billboard(data.texture, resolved(entity))
          : this.surfaces.billboard(data.texture));
      const root = meshFor(
        entity,
        "plane",
        surface,
        data.castShadow,
        data.receiveShadow,
        transform,
      );
      root.position.setFromMatrixPosition(root.matrix);
      submit(
        entity,
        {
          root,
          layer: data.layer,
          surface,
          billboard: { width: data.width, height: data.height },
        },
        rangeOf(entity),
        data,
      );
    });
    this.retireMeshes(state, seen);
    const prepareModel = (entity: EntityId, data: ReadonlyCursor<typeof Model3D.schema>) => {
      const previous = actors.get(entity);
      const range = rangeOf(entity);
      const base = range?.base;
      const source = modelSource(data, base);
      const transform = sampleDrawable3D(world, entity, alpha);
      if (!transform || awaitingInputs?.(entity)) return;
      const actor = this.acquireActor(previous, source, data.scene);
      if (!actor) {
        this.missingModel = true;
        return;
      }
      if (actor !== previous) {
        this.addToScene(actor, world, entity);
        actors.set(entity, actor);
      } else if (actor.state === "dormant") this.scene.add(actor.root);
      if (!this.stage(actor.model, base ? "base" : "ordinary")) {
        this.deferredLayers.add(data.layer);
        actor.root.visible = false;
        actor.state = "loading";
        this.missingModel = true;
        return actor;
      }
      this.trackModel(actor.model);
      actor.state = "resident";
      const { root, parts } = actor;
      const bakeRange =
        range &&
        !base &&
        !data.outfit &&
        !data.skin &&
        !(range.shadowFade && data.castShadow) &&
        !world.has(entity, Surface3D) &&
        !world.has(entity, SurfaceOverride3D) &&
        !state.foliage?.has(entity) &&
        !state.ground?.has(entity)
          ? range
          : undefined;
      const { pose, playback } = this.poseActor(
        actor,
        world,
        entity,
        alpha,
        transform,
        data.outfit,
        bakeRange,
        views,
        data.layer,
      );
      if (pose && "nodes" in pose) {
        this.posedModels++;
        this.sampledChannels += pose.sampledChannels;
      }
      const surface = world.has(entity, Surface3D)
        ? (programOf(entity, "mesh", true) ?? this.surfaces.surface(resolved(entity)))
        : undefined;
      const foliage = state.foliage?.has(entity)
        ? world.read(entity, Foliage3D, (data) => foliageProfile3D(data, actor.foliage))
        : undefined;
      actor.foliage = foliage;
      const fitted = updateActor(
        actor,
        entity,
        data,
        surface ? world.getField(entity, Surface3D, "slot") : "",
        surface,
        world,
        this.surfaces,
        foliage,
        this.groundFor(state, entity),
        false,
        !playback || playback.live,
      );
      this.trackSkeletons(actor);
      submit(
        entity,
        {
          root,
          parts,
          layer: data.layer,
          surface,
          ...fitted,
          foliage,
          edgeShadow: data.edgeShadow,
        },
        range,
        data,
        base ? data.source : undefined,
        pose,
        actor,
        playback,
      );
      return actor;
    };
    const used = this.syncModels(state, views, shown, prepareModel, place);
    finishChunks(state, placed);
    this.retireActors(state, used, idle);
    instances.finish(this.draws, (mesh) => this.countBatch(mesh), this.geometryMode());
  }

  private retireMeshes({ meshes, world }: WorldScene, seen?: Set<EntityId>, held = false) {
    for (const [entity, { mesh, surface }] of meshes) {
      if (seen?.has(entity)) continue;
      if (surface instanceof PlaneSurface) {
        // A held camera keys its ripple field and mirror projection by this surface.
        if (held && world.has(entity, Primitive3D)) continue;
        surface.dispose();
      }
      remove(mesh);
      meshes.delete(entity);
    }
  }

  private retireActors(state: WorldScene, used: number, idle: Dormant[]) {
    const { world, actors } = state;
    for (const entity of state.emissionSources.keys()) {
      const sampling = this.currentEmissionSource(state, entity);
      if (!sampling) continue;
      // A paused emitter can resume at its old location without retaining a second rig.
      if (sampling.actor && !sampling.requested) {
        this.disposeActor(sampling.actor);
        sampling.actor = undefined;
        sampling.capture = undefined;
      }
      sampling.requested = false;
    }
    if (used !== actors.size) {
      const { cache } = state;
      for (const [entity, actor] of actors) {
        if (actor.lastUsed === this.frame) continue;
        const slot = entitySlot(entity);
        if (cache?.bySlot[slot]?.actor === actor) cache.bySlot[slot] = undefined;
        if (actor.state !== "loading" && matchesModel(world, entity, actor, state.rangeBase)) {
          idle.push({ state, entity, actor });
          if (actor.state === "dormant") continue;
          actor.state = "dormant";
          actor.restBounds = undefined;
          // Retain the private pose in the dormant budget, outside the live scene and its traversal.
          actor.root.removeFromParent();
          for (const part of actor.parts) part.mesh.material = part.original;
          continue;
        }
        this.disposeActor(actor);
        actors.delete(entity);
      }
    }
  }

  // World batches are shared across cameras. Only split if a view can use shadow maps.
  private syncLights(state: WorldScene, alpha: number, views?: readonly View3D[]) {
    const { world, lamps } = state;
    const of = world === this.app.world ? undefined : "presentation";
    state.lights.each((entity, data) => {
      if (!this.visible(entity, of)) return;
      let lamp = lamps.get(entity);
      if (!lamp || lamp.kind !== data.kind) {
        if (lamp) remove(lamp.light);
        const light = createLight(data.kind);
        light.userData = { world, entity };
        this.scene.add(light);
        lamp = {
          kind: data.kind,
          light,
          frame: this.frame,
          layer: data.layer,
          castShadow: data.castShadow,
          occlusion: data.occlusion,
          priority: data.priority,
          lowShadow: data.lowShadow,
        };
        lamps.set(entity, lamp);
      }
      lamp.frame = this.frame;
      lamp.layer = data.layer;
      lamp.castShadow = data.castShadow;
      lamp.occlusion = data.occlusion;
      lamp.priority = data.priority;
      lamp.lowShadow = data.lowShadow;
      const pose =
        data.kind === "ambient" ? affine3D.identity() : sampleTransform3D(world, entity, alpha);
      updateLight(lamp.light, data, pose, entity);
      lamp.baked = updateBake(lamp.baked, lamp.light, data, pose, entity);
      if (
        !this.splitCasters &&
        data.castShadow &&
        data.intensity > 0 &&
        (data.kind === "directional" ||
          (data.range > 0 && (data.kind === "point" || data.kind === "spot")))
      ) {
        const tier = this.app.get(Render).quality;
        const limits =
          data.occlusion === "required" ? requiredShadowLimits[tier] : spatialLightLimits[tier];
        if (
          data.kind === "directional"
            ? tier === "low" && !data.lowShadow
            : !(data.kind === "spot" ? limits.spotSize : limits.pointSize)
        )
          return;
        this.splitCasters =
          !views ||
          views.some(
            (view) =>
              showsLayer(view, data.layer) &&
              this.environment(view)?.shadows !== false &&
              (!view.range ||
                (view.range.shadowStrength > 0 &&
                  view.range.shadowDistance > view.projection.near)),
          );
      }
    });
    for (const [entity, lamp] of lamps) {
      if (lamp.frame === this.frame) continue;
      remove(lamp.light);
      lamps.delete(entity);
    }
  }

  private environment(view: View3D) {
    const world = worldOfCamera(view, this.app.world);
    return this.worlds.some((state) => state.world === world) &&
      world.has(view.camera, Environment3D)
      ? world.get(view.camera, Environment3D)
      : undefined;
  }

  private ink(view: View3D) {
    const world = worldOfCamera(view, this.app.world);
    if (!this.worlds.some((state) => state.world === world) || !world.has(view.camera, Ink3D))
      return;
    const ink = world.get(view.camera, Ink3D);
    if (!(
      ink.opacity >= 0 &&
      ink.opacity <= 1 &&
      ink.depthThreshold > 0 &&
      ink.normalThreshold > 0 &&
      ink.normalThreshold <= 2 &&
      ink.grazingBoost >= 0 &&
      Number.isFinite(ink.depthThreshold + ink.grazingBoost)
    ))
      throw new Error(
        `[render-pixi] camera ${view.camera} Ink3D requires bounded opacity and valid depth, normal and grazing thresholds`,
      );
    return ink.opacity ? ink : undefined;
  }

  private tracked(handle: number) {
    return (
      handle !== 0 &&
      !isPortraitTextureHandle(handle) &&
      (isCanvasTextureHandle(handle) || isTargetPath(this.assets.nameOf(handle)))
    );
  }

  private atmosphere(view: View3D) {
    const world = worldOfCamera(view, this.app.world);
    if (!this.worlds.some((state) => state.world === world && state.interiors)) return;
    return {
      sky: world.has(view.camera, Sky3D) ? world.get(view.camera, Sky3D) : undefined,
      fog: world.has(view.camera, Fog3D) ? world.get(view.camera, Fog3D) : undefined,
    };
  }

  private *candidates() {
    yield* this.draws;
    for (const state of this.worlds)
      for (const chunk of state.chunks) {
        if (!chunk.hasSurface) continue;
        for (const member of chunk.members) if (member.draw.surface) yield member.draw;
      }
  }

  *reads(view: View3D): Iterable<number> {
    for (const plane of this.planes)
      if (showsLayer(view, plane.layer))
        for (const handle of plane.handles) if (this.tracked(handle)) yield handle;
    for (const { data } of this.decals.rows)
      if (showsLayer(view, data.layer))
        for (const handle of [data.texture, data.normalMap])
          if (handle && this.tracked(handle)) yield handle;
    const sky = this.atmosphere(view)?.sky;
    if (sky?.mode === "image" && this.tracked(sky.image)) yield sky.image;
    const lighting = this.environment(view);
    if (lighting?.sourceMode === "image" && this.tracked(lighting.image)) yield lighting.image;
    if (this.reflections)
      for (const { data } of this.reflections.volumes)
        if (showsLayer(view, data.layer) && this.tracked(data.image)) yield data.image;
    for (const { layer, surface } of this.candidates()) {
      if (!surface || !showsLayer(view, layer)) continue;
      for (const handle of surface.handles) if (this.tracked(handle)) yield handle;
    }
  }

  materialReader(view: View3D, handle: number) {
    for (const { surface, layer } of this.candidates()) {
      if (
        surface &&
        "program" in surface &&
        showsLayer(view, layer) &&
        surface.handles.includes(handle)
      )
        return describeProgramInput(surface, handle);
    }
    return undefined;
  }

  private requestDetail(demand: DetailDemand, excess: number) {
    demand.interest.excess =
      demand.requestedFrame === this.frame ? Math.max(demand.interest.excess, excess) : excess;
    demand.boundFrame = demand.requestedFrame = this.frame;
  }

  private refine(state: WorldScene, member: Placement, handle: number, excess: number) {
    let demand = this.demands.get(handle);
    if (!demand) {
      const interest = { priority: "detail" as const, excess };
      demand = {
        boundFrame: this.frame,
        requestedFrame: this.frame,
        interest,
        release: this.assets.retain([handle], interest),
      };
      this.demands.set(handle, demand);
    } else this.requestDetail(demand, excess);
    const status = this.assets.status(handle);
    if (status.state === "failed") {
      const { cause } = status.error;
      if (cause instanceof AssetCapacityError && cause.canAdmit()) this.assets.retry(handle);
      this.blockedTransfer = status.error.message;
    }
    if (status.state !== "loaded") return;
    const { world, details } = state;
    const { entity, draw } = member;
    const data = world.get(entity, Model3D);
    const prior = details.get(entity);
    const actor = this.acquireActor(prior, handle, data.scene);
    if (!actor) return;
    if (actor !== prior) {
      this.addToScene(actor, world, entity);
      details.set(entity, actor);
    }
    actor.root.visible = false;
    actor.lastUsed = this.frame;
    if (!this.stage(actor.model, "detail")) return;
    this.trackModel(actor.model);
    actor.model.selectOutfit(data.outfit);
    actor.model.sample(member.pose);
    actor.root.matrixAutoUpdate = false;
    actor.root.matrix.copy(draw.root.matrixWorld);
    actor.root.updateMatrixWorld(true);
    const fitted = updateActor(
      actor,
      entity,
      data,
      draw.surface ? world.getField(entity, Surface3D, "slot") : "",
      draw.surface,
      world,
      this.surfaces,
      draw.foliage,
      this.groundFor(state, entity),
      true,
    );
    return { ...draw, root: actor.root, parts: actor.parts, ...fitted };
  }

  private submitLevel(
    state: WorldScene,
    batch: Instances,
    member: Placement,
    level: BatchSource,
    color: boolean,
    fade: number,
    detail = 0,
    independent = false,
  ) {
    const { world } = state;
    const { entity } = member;
    const caster = fade > 0;
    // Only the original, color-only placement owns retained rigid part bounds.
    const retained =
      !caster && level === member.draw ? state.cache?.bySlot[entitySlot(entity)] : undefined;
    if (!detail && retained?.member === member && batch.tryAddOpaque(entity, level, retained))
      return;
    const separate = caster && (fade < 1 || (independent && !!detail));
    const draw =
      detail || separate
        ? {
            ...level,
            surface:
              detail > 0 && !(independent && caster) && level.surface?.material.transparent
                ? undefined
                : level.surface,
            detailCoverage: detail,
            casterMask: separate ? { fade, detail: independent ? 0 : detail } : undefined,
          }
        : level;
    if ("parts" in draw) {
      for (const { mesh } of draw.parts) {
        // Blended slots are identical on both levels and draw once on the base.
        const shared = detail > 0 && !Array.isArray(mesh.material) && mesh.material.transparent;
        if (shared && !(independent && caster)) {
          mesh.layers.disableAll();
          mesh.castShadow = false;
        } else selectMesh(mesh, caster, color && !shared);
      }
    } else selectMesh(draw.root, caster, color);
    if (draw.billboard) {
      this.selected.push(draw);
      return;
    }
    draw.staticCaster =
      caster &&
      !member.pose &&
      !draw.foliage &&
      !detail &&
      !separate &&
      (world.has(entity, StaticTransform3D) || (!!state.terrain && world.has(entity, Terrain3D)));
    batch.add(entity, draw);
  }

  private hideSelected() {
    // Retained placements start each view hidden, including the first view of a new frame.
    for (const draw of this.selected) draw.root.visible = false;
    this.selected.length = 0;
  }

  private hiddenRooms(
    state: WorldScene,
    view: View3D,
    camera: ViewCamera,
    destination: number | undefined,
    report: { unsealedInteriors: number; portalOverflows: number },
  ) {
    const { world } = state;
    return state.interiors?.(
      this.alpha,
      view,
      camera,
      this.frustum,
      this.variants.indoor,
      (id) => {
        const wall = state.meshes.get(id);
        if (!wall || world.has(id, Cutaway3D)) return;
        const { mesh, surface } = wall;
        if ("program" in surface) {
          if (surface.program.shader.spatial.discards !== false || !(surface.program.tint.w >= 1))
            return;
        } else if (!(surface.material.opacity >= 1)) return;
        // A missing input or attachment feedback suppresses the entire color draw.
        for (const handle of surface.handles)
          if (handle && (handle === destination || !this.textureOf(handle))) return;
        return mesh.matrixWorld;
      },
      report,
    );
  }

  private select(
    view: View3D,
    key: string,
    camera: ViewCamera,
    width: number,
    height: number,
    strength: number,
    shadowsEnabled: boolean,
    mode: LightingView["mode"],
    screenshot: boolean,
    destination: number | undefined,
    cutaway: ((group: number) => boolean) | undefined,
  ) {
    for (const batch of this.activeBatches) batch.hide();
    this.activeBatches.length = 0;
    this.hideSelected();
    this.selection = {
      testedChunks: 0,
      rejectedChunks: 0,
      hiddenInteriors: 0,
      unsealedInteriors: 0,
      portalOverflows: 0,
      culledLights: 0,
      omittedLights: 0,
      shadowLevels: [],
      levels: [],
    };
    const quality = this.app.get(Render).quality;
    let field: BakedLight | undefined;
    const shadowView = {
      range: view.range,
      camera,
      quality,
      strength,
      setupDirectionalShadow: this.device.setupDirectionalShadow,
    };
    this.lights.beginView(camera, this.lighting);
    const owner = worldOfCamera(view, this.app.world);
    const modelUses =
      destination !== undefined && !screenshot ? new WeakMap<Actor, ModelUse>() : undefined;
    const weather = this.particleSample
      ? undefined
      : this.variants.weather.sample(
          owner,
          view.camera,
          this.app.world.resource(Time).elapsed,
          this.worlds.some((state) => state.world === owner),
        );
    this.variants.indoor.beginView(quality, !!weather);
    const rooms = this.worlds.map((state) => {
      const { world } = state;
      if (modelUses)
        for (const [entity, actor] of state.actors)
          if (
            actor.lastUsed === this.frame &&
            showsLayer(view, world.getField(entity, Model3D, "layer"))
          )
            modelUses.set(actor, "base");
      const hidden = this.hiddenRooms(state, view, camera, destination, this.selection);
      const domain = Number(world !== this.app.world);
      for (const [
        id,
        { kind, light, layer, priority, castShadow, occlusion, lowShadow, baked },
      ] of state.lamps) {
        light.visible = showsLayer(view, layer);
        const visibleLayer = light.visible;
        if (baked?.handle && light.visible && shadowsEnabled) {
          if (field)
            throw new Error(
              "[render-pixi] only one visible Light3D.bakedShadow is allowed per view",
            );
          if (baked.handle === destination)
            throw new Error(
              "[render-pixi] Light3D.bakedShadow cannot read writing target " + destination,
            );
          field = baked;
        }
        if (light instanceof RectAreaLight) {
          this.lights.addArea(light, camera, this.frustum, domain, id, priority);
          continue;
        }
        if (light instanceof PointLight || light instanceof SpotLight) {
          const range =
            light.visible && hidden && light.distance && world.has(id, VisibilityRange3D)
              ? world.get(id, VisibilityRange3D)
              : undefined;
          if (range?.zone && hidden) {
            const box = lightBounds
              .set(light.position, light.position)
              .expandByScalar(light.distance);
            if (hidden(range.zone, box)) light.visible = false;
          }
          this.lights.addLocal(
            light,
            camera,
            this.frustum,
            domain,
            id,
            priority,
            castShadow,
            range,
            occlusion,
            visibleLayer ? "interior" : "layer",
          );
          continue;
        }
        if (
          light instanceof DirectionalLight &&
          this.lights.addDirectional(light, castShadow, lowShadow, shadowView, priority, domain, id)
        )
          continue;
        this.lighting?.light(light, {
          kind,
          domain,
          entity: id,
          priority,
          intensity: light.intensity,
          decision: light.visible ? "admitted" : "layer",
          shadow: light.castShadow ? "mapped" : baked?.handle && shadowsEnabled ? "baked" : "off",
        });
      }
      return { state, hidden };
    });
    this.variants.indoor.pack(camera);
    if (!this.particleSample) {
      this.variants.probes.view(this.app, view, quality, this.alpha, this.ledger, this.lighting);
      this.variants.plants.view(view, sampleFoliage3D(this.app, view, this.alpha), this.ledger);
    }
    this.reflections?.select(view, camera, this.frustum, quality, destination);
    let particleOrdinal = 0;
    for (const { root, layer } of this.draws) {
      if (!(root instanceof PointLight)) continue;
      root.visible = showsLayer(view, layer);
      this.lights.addLocal(root, camera, this.frustum, 2, particleOrdinal++, 0, false);
    }
    const caps = this.device.caps?.();
    const { omitted, areaLights } = this.lights.admitLocal(
      quality,
      strength,
      mode,
      shadowsEnabled,
      caps?.maxTextureSize,
    );
    const shadowMaps = this.lights.projections.length;
    const atlas = shadowMaps
      ? (this.shadows ??= new ShadowCache(this.ledger, caps?.mobile))
      : undefined;
    if (atlas) atlas.pcss = this.lights.pcss;
    for (const { light } of this.lights.projections) {
      if (!(light instanceof DirectionalLight)) this.device.setupLocalShadow?.(light);
    }
    setLightingView(this.scene, {
      sun: this.lights.sun?.light,
      areaLights,
      mode,
      expanded: this.expandedLights || mode !== "auto",
      admitted: this.lights.admitted,
      quality,
      camera,
      diagnostic: this.lighting,
      probes: this.variants.probes.selection,
      indoor: this.variants.indoor.enabled ? this.variants.indoor.table : undefined,
      shadows: atlas,
    });
    this.selection.culledLights = this.lights.culled;
    this.selection.omittedLights = omitted;
    const shadows = shadowMaps > 0;
    this.device.renderer.shadowMap.enabled = shadows;
    let decalReceivers = 0;
    for (const { data } of this.decals.rows) {
      if (showsLayer(view, data.layer)) decalReceivers |= data.receiverMask;
    }
    for (const { state, hidden } of rooms) {
      if (!hidden) continue;
      const { world, chunks } = state;
      if (!chunks.length && !state.batches.has(key)) continue;
      let batch = state.batches.get(key);
      if (!batch)
        state.batches.set(key, (batch = new Instances(this.scene, this.ledger, this.device.crowd)));
      batch.beginFrame(
        this.frame,
        { frustum: this.frustum, cutaway, decalReceivers },
        this.variants.probes.selection.enabled,
        this.reflections,
      );
      this.activeBatches.push(batch);
      const render = this.app.get(Render);
      const last = state.histories.get(key);
      const displayed =
        last &&
        (destination === undefined
          ? render.displayedViews.includes(last.view)
          : render.displayedTarget(destination) === last.view);
      const history =
        displayed &&
        last.view.viewport.width === view.viewport.width &&
        last.view.viewport.height === view.viewport.height
          ? last.choices
          : undefined;
      const next = new Map<EntityId, DetailHistory>();
      if (!screenshot)
        render.onPresented(view, () => state.histories.set(key, { view, choices: next }));
      for (const chunk of chunks) {
        this.selection.testedChunks++;
        if (chunk.bounds) {
          // The distance to the union is a lower bound for every member. A caster
          // outside the color frustum can still reach a visible receiver.
          const distance = chunk.bounds.distanceToPoint(camera.position);
          if (
            (!shadows || distance >= chunk.shadowFar) &&
            (distance > chunk.far || !this.frustum.intersectsBox(chunk.bounds))
          ) {
            this.selection.rejectedChunks++;
            continue;
          }
        }
        for (const member of chunk.members) {
          const { entity, range, draw, exact, bounds, error } = member;
          if (!showsLayer(view, draw.layer)) continue;
          const known = !bounds.isEmpty();
          const distance = known ? bounds.distanceToPoint(camera.position) : 0;
          const fade = shadows && member.castShadow ? casterFade3D(range, distance) : 0;
          let color = colorRange(range, bounds, camera, this.frustum, distance);
          if (known && !range.shadowOnly && range.zone && hidden(range.zone, bounds)) {
            this.selection.hiddenInteriors++;
            color = false;
          }
          if (!color && !fade) continue;
          draw.mark = cutawayMark(world, entity, draw.mark);
          draw.silhouette = silhouette(world, entity, draw.silhouette);
          const independent = fade > 0 && range.shadowTolerance > 0;
          if (!exact || (!color && !independent && range.transition)) {
            const { playback } = member;
            const baked =
              playback &&
              (!playback.live ||
                playback.bounds.distanceToPoint(camera.position) >= range.minimumDistance);
            this.submitLevel(
              state,
              batch,
              member,
              baked ? { ...draw, playback } : draw,
              color,
              fade,
            );
            continue;
          }
          const texels = independent ? shadowError(this.lights.projections, bounds, error) : 0;
          const shadowExact = texels > range.shadowTolerance;
          let choice;
          if (color || !independent) {
            const revision = transform3DRevision(world, entity);
            const prior = history?.get(entity);
            const source = draw.root;
            choice =
              screenshot && last?.view === view && prior
                ? { ...prior, pixels: 0 }
                : known
                  ? selectDetail(
                      view,
                      camera,
                      bounds,
                      error,
                      range,
                      prior?.revision === revision &&
                        prior.source === source &&
                        prior.handle === exact
                        ? prior
                        : undefined,
                      width,
                      height,
                    )
                  : { exact: true, blend: 1, age: 1, pixels: Infinity };
            next.set(entity, {
              exact: choice.exact,
              blend: choice.blend,
              age: choice.age,
              revision,
              source,
              handle: exact,
            });
          }
          this.blockedTransfer = undefined;
          const requested = choice?.exact || shadowExact;
          const excess = Math.max(
            0,
            (choice?.pixels ?? 0) - range.tolerance,
            texels - range.shadowTolerance,
          );
          const detail = requested ? this.refine(state, member, exact, excess) : undefined;
          if (requested && modelUses)
            modelUses.set(state.actors.get(entity)!, { source: exact, excess });
          const fallback =
            requested && !detail
              ? (this.blockedTransfer ?? this.assets.status(exact).state)
              : undefined;
          const fineColor = !!(choice?.exact && detail);
          const blend = fineColor && choice?.blend && choice.blend < 1 ? choice.blend : 0;
          const fineShadow = independent ? shadowExact && !!detail : fineColor;
          if (choice) {
            this.selection.levels.push({
              entity,
              requested: choice.exact ? exact : range.base,
              displayed: fineColor ? exact : range.base,
              ...(choice.exact && fallback && { fallback }),
              excessPx: fineColor ? 0 : Math.max(0, choice.pixels - range.tolerance),
            });
          }
          if (independent) {
            this.selection.shadowLevels.push({
              entity,
              requested: shadowExact ? exact : range.base,
              displayed: fineShadow ? exact : range.base,
              ...(shadowExact && fallback && { fallback }),
              excessTexels: fineShadow ? 0 : Math.max(0, texels - range.shadowTolerance),
            });
          }
          const baseColor = color && (!fineColor || !!blend);
          const baseShadow = !fineShadow || (!independent && !!blend);
          if (baseColor || (fade && baseShadow))
            this.submitLevel(
              state,
              batch,
              member,
              draw,
              baseColor,
              baseShadow ? fade : 0,
              -blend,
              independent,
            );
          if (detail)
            this.submitLevel(
              state,
              batch,
              member,
              detail,
              color && fineColor,
              fineShadow ? fade : 0,
              blend,
              independent,
            );
        }
      }
      batch.finish(this.selected, (mesh) => this.countBatch(mesh), this.geometryMode());
    }
    return { shadowMaps, field, weather, modelUses };
  }

  private resetCamera(view: View3D, key: string) {
    const previous = this.cameras.get(key);
    const camera = cameraFor(view, this.device.renderer, previous);
    if (camera !== previous) {
      previous?.dispose();
      this.cameras.set(key, camera);
    }
    this.usedCameras.add(key);
    return camera;
  }

  get hasPlanars() {
    return this.planes.some((plane) => plane.settings);
  }

  planarViews(view: View3D, destination?: number) {
    const key = viewKey(view, this.app.world, destination);
    const camera = this.resetCamera(view, key);
    this.frustum.setFromProjectionMatrix(
      this.projectionView.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
      camera.coordinateSystem,
      camera.reversedDepth,
    );
    const tier = this.app.get(Render).quality;
    let rooms: Map<World, ReturnType<SpatialScene["hiddenRooms"]>> | undefined;
    const visible = this.planes.filter((plane) => {
      if (!plane.settings || !showsLayer(view, plane.layer)) return false;
      if (plane.handles.some((handle) => handle && !this.textureOf(handle))) return false;
      if (!plane.visibility) return true;
      const { range, bounds } = plane.visibility;
      if (!colorRange(range, bounds, camera, this.frustum, bounds.distanceToPoint(camera.position)))
        return false;
      if (!range.zone) return true;
      if (!rooms) {
        this.variants.indoor.beginView(tier);
        const report = { unsealedInteriors: 0, portalOverflows: 0 };
        rooms = new Map(
          this.worlds.map((state) => [
            state.world,
            this.hiddenRooms(state, view, camera, destination, report),
          ]),
        );
      }
      return !rooms.get(plane.mesh.userData.world)?.(range.zone, bounds);
    });
    return selectPlanars(visible, view, camera, this.frustum, tier, key, (name) =>
      this.resetCamera(view, name),
    );
  }

  preparePlanar(pass: PlanarView, destination: number | undefined, width: number, height: number) {
    const { lighting, surfacesCapture } = this;
    this.lighting = this.surfacesCapture = undefined;
    try {
      return this.prepareView(pass.view, destination, width, height, undefined, true, pass);
    } finally {
      this.lighting = lighting;
      this.surfacesCapture = surfacesCapture;
    }
  }

  prepareView(
    view: View3D,
    destination?: number,
    width = view.viewport.width,
    height = view.viewport.height,
    output?: object,
    screenshot = false,
    mirror?: PlanarView,
  ) {
    this.device.beginView();
    this.variants.restore();
    const environment = this.environment(view);
    const { scene } = this;
    if (this.lighting) {
      this.lighting.report.mode = environment?.localLights ?? "auto";
      this.lighting.report.exposure = environment?.exposure ?? 1;
    }
    const key = mirror?.key ?? viewKey(view, this.app.world, destination);
    const camera = mirror?.camera ?? this.resetCamera(view, key);
    this.activeCamera = camera;
    const atmosphere = this.atmosphere(view);
    const sky = atmosphere?.sky;
    const linked = environment?.sourceMode === "sky";
    const background =
      sky?.mode === "image" && sky.image && sky.image !== destination
        ? this.textureOf(sky.image)
        : undefined;
    const image = linked
      ? background
      : environment?.image && environment.image !== destination
        ? this.textureOf(environment.image)
        : undefined;
    scene.environment = image ? this.device.sample(image, "environment") : null;
    scene.environmentIntensity =
      (environment?.intensity ?? 1) * (linked ? (sky?.intensity ?? 1) : 1);
    scene.background = background ? this.device.sample(background, "sky") : null;
    scene.backgroundIntensity = sky?.intensity ?? 1;
    scene.backgroundRotation.y = sky?.mode === "image" ? sky.yaw : 0;
    scene.environmentRotation.y = linked ? scene.backgroundRotation.y : 0;
    this.surfaces.beginView();
    const programs: DeviceProgram[] = [];
    this.frustum.setFromProjectionMatrix(
      this.projectionView.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
      camera.coordinateSystem,
      camera.reversedDepth,
    );
    const reach = !view.range || view.range.shadowDistance > view.projection.near;
    const shadowsEnabled = environment?.shadows ?? true;
    const strength = reach && shadowsEnabled ? (view.range?.shadowStrength ?? 1) : 0;
    // A reflection is a physical capture. Sampling an eye's cutaway from
    // the reflected camera can also reset its fade when the focus is clipped.
    const focus = mirror
      ? undefined
      : this.cutaways.sample(
          view,
          destination,
          this.projectionView,
          this.alpha,
          width,
          height,
          camera,
        );
    const { shadowMaps, field, weather, modelUses } = this.select(
      view,
      key,
      camera,
      width,
      height,
      strength,
      shadowsEnabled,
      environment?.localLights ?? "auto",
      screenshot,
      destination,
      focus?.affects,
    );
    const tier = this.app.get(Render).quality;
    let aerial;
    if (sky?.mode === "physical") {
      if (!this.device.physicalSky) throw new Error("[render-pixi] missing physical sky device");
      const physical = this.device.physicalSky({
        camera,
        settings: sky,
        quality: tier,
        sun: this.lights.sun?.light,
        refreshAngle: linked ? environment.skyRefreshAngle : undefined,
      });
      scene.background = physical.background;
      aerial = physical.aerial;
      if (linked) scene.environment = physical.environment!;
    } else this.device.releasePhysicalSky?.(camera);
    const draws = this.selected.length ? [...this.draws, ...this.selected] : this.draws;
    let planes: PlaneSurface[] | undefined;
    const inView = (mesh: Object3D) => !mesh.frustumCulled || this.frustum.intersectsObject(mesh);
    for (const {
      root,
      layer,
      plane,
      surface,
      terrain,
      billboard,
      beamAxis,
      displacedBounds,
      targets,
      grounds,
    } of draws) {
      if (root instanceof PointLight) continue;
      root.visible =
        showsLayer(view, layer) &&
        (!displacedBounds || this.frustum.intersectsSphere(displacedBounds));
      if (!root.visible) continue;
      if (root instanceof InstancedMesh) crowds.get(root)?.view(this.frustum);
      if (plane) {
        root.visible = !mirror && inView(root);
        if (!root.layers.test(camera.layers)) continue;
        if (root.visible && plane.water) {
          const maps = plane.inputs.water!;
          const normal = (handle: number) => {
            if (!handle) return;
            if (destination === handle)
              throw new Error("[render-pixi] Water3D cannot sample writing target " + handle);
            const source = this.textureOf(handle);
            if (!source) root.visible = false;
            return source && this.device.sample(source, "data", repeatSampling);
          };
          maps.map = normal(plane.water.normalMap);
          maps.second = normal(plane.water.detailMap);
        }
        if (root.visible) {
          plane.view(view, scene, camera, this.reflections);
          (planes ??= []).push(plane);
        }
        continue;
      }
      if (terrain && root instanceof Mesh)
        selectTerrain(root, terrain, view, camera, width, height);
      if (beamAxis) alignBeam(root, beamAxis, camera);
      if (billboard) {
        root.scale.set(billboard.width, billboard.height, 1);
        root.quaternion.copy(camera.quaternion);
        if (billboard.angle) root.rotateZ(billboard.angle);
        root.updateMatrix();
        root.updateMatrixWorld(true);
      }
      if (grounds) {
        for (const { mesh, surface: ground } of grounds) {
          const visible = mesh.visible && mesh.layers.test(camera.layers) && inView(mesh);
          const caster = shadowMaps > 0 && mesh.visible && mesh.castShadow;
          ground.material.visible = (visible || caster) && this.surfaces.bind(ground);
          if (visible && ground.material.visible && "program" in ground)
            programs.push(ground.program);
        }
      }
      if (!surface) continue;
      const feedback = destination && surface.handles.includes(destination);
      if ("program" in surface) {
        // A slot can be culled independently of the rest of the model.
        if (feedback)
          throw new Error(
            describeProgramInput(surface, destination) +
              ": cannot read writing attachment " +
              destination,
          );
        const visible = targets
          ? targets.some((mesh) => mesh.visible && mesh.layers.test(camera.layers) && inView(mesh))
          : root.layers.test(camera.layers) && inView(root);
        // Offscreen slots can still cast shadows. Only a color draw needs scene captures.
        const caster =
          shadowMaps > 0 &&
          (targets ? targets.some((mesh) => mesh.visible && mesh.castShadow) : root.castShadow);
        surface.material.visible = (visible || !!caster) && this.surfaces.bind(surface);
        if (!targets) root.visible = surface.material.visible;
        if (!surface.material.visible) continue;
        const { horizon } = surface.program;
        if (horizon) {
          const { range } = view;
          if (range && range.horizonEnd > range.horizonStart)
            horizon.set(range.horizonStart, 1 / (range.horizonEnd - range.horizonStart));
          else horizon.set(0, 0);
        }
        if (caster) surface.program.bindShadow?.(camera, width, height);
        if (visible) programs.push(surface.program);
      } else root.visible = !feedback && this.surfaces.bind(surface);
    }
    this.activeTransparent?.hide();
    let transparent = this.transparent.get(key);
    if (!transparent)
      this.transparent.set(key, (transparent = new Instances(this.scene, this.ledger)));
    transparent.beginFrame(
      this.frame,
      undefined,
      this.variants.probes.selection.enabled,
      this.reflections,
    );
    const spans: Drawable[] = [];
    const wboit =
      view.transparency === "wboit" &&
      supportsWboit(this.device.caps?.(), this.device.profile?.(tier).linearHdr);
    transparent.transparent(
      draws,
      camera,
      this.app.world,
      this.originalOrder,
      inView,
      this.frustum,
      spans,
      this.particles.availableBatches,
      wboit,
    );
    transparent.finish(spans, (mesh) => this.countBatch(mesh));
    this.atmosphereShader.bind(
      scene,
      view,
      atmosphere?.fog,
      skyMip(scene.background, camera, width, height),
      this.lights.hasLocal,
      aerial,
      width,
      height,
    );
    const requested =
      !mirror &&
      viewOcclusion(
        this.contactShadows,
        view,
        destination,
        this.app.get(Render).quality,
        this.lights.primary?.light,
        environment,
      );
    const surface =
      requested && output && this.device.allowSurface?.(output, this.frame, screenshot) === false
        ? (false as const)
        : requested;
    const fieldImage = field && this.textureOf(field.handle);
    const submitted = spans.length ? [...draws, ...spans] : draws;
    const contact = this.variants.terrainContact;
    if (
      submitted.some(
        ({ root, surface }) =>
          root.visible &&
          surface &&
          "finish" in surface &&
          surface.finish?.settings.w &&
          inView(root),
      )
    ) {
      for (const draw of submitted) {
        const { root } = draw;
        if (
          (draw.heightfield || draw.members?.[0]?.draw.heightfield) &&
          root instanceof Mesh &&
          root.visible &&
          root.layers.test(camera.layers) &&
          inView(root)
        )
          contact.roots.push(root);
      }
    }
    const softParticles = this.variants.apply(
      submitted,
      view,
      focus,
      this.decals,
      this.projectionView,
      width,
      height,
      (handle, data, sampling) => {
        if (handle === destination) throw new Error("Decal3D cannot read writing target " + handle);
        const texture = this.textureOf(handle);
        return texture && this.device.sample(texture, data ? "data" : "color", sampling);
      },
      (mesh) => mesh.layers.test(camera.layers) && inView(mesh),
      this.device,
      scene,
      shadowMaps,
      surface || undefined,
      field && fieldImage
        ? () => bindBake(field, camera, view.range, fieldImage, this.device)
        : undefined,
      this.surfacesCapture,
      weather,
      wboit,
      this.reflections,
    );

    if (this.lights.projections.length)
      this.shadows!.select(
        this.lights.projections,
        this.lights.layout,
        submitted,
        camera,
        width,
        height,
        environment?.shadowCache ?? true,
        this.lighting,
      );
    for (const [index, program] of programs.entries()) {
      const material = this.variants.programMaterial(program.material);
      this.surfacesCapture?.programs.set(
        material,
        program.shader.lighting === "unlit" ? "managedUnlit" : "managedLit",
      );
      if (material !== program.material) programs[index] = { ...program, material };
    }
    this.activeTransparent = transparent;
    // Choose the attachment layout from layer membership. Frustum culling changes
    // only this frame's mask, never the programs of unrelated scenery.
    let edgeShadows: ReadonlySet<Mesh> | undefined;
    for (const layer of this.edgeLayers) {
      if (showsLayer(view, layer)) {
        edgeShadows = this.variants.edgeShadows;
        break;
      }
    }
    return {
      frame: this.frame,
      modelUses,
      planes,
      occlusionDraws: !mirror && view.occlusionCulling === "auto" ? submitted : undefined,
      baked: fieldImage ? field?.binding : undefined,
      scene,
      camera,
      programs,
      softParticles,
      weighted: this.variants.weighted,
      scattering: this.variants.scattering,
      terrainContact: contact.roots.length ? contact : undefined,
      silhouettes: this.variants.silhouettes,
      stencil: this.variants.stencil,
      ink: this.ink(view),
      transmissive: this.variants.transmissive,
      surface,
      edgeShadows,
      outlines: this.outlines.size
        ? selectOutlines(this.outlines, draws, camera, this.app.world, inView)
        : undefined,
      exposure: environment?.exposure ?? 1,
      toneMapping: environment?.toneMapping ?? "linear",
    };
  }

  // A light can see a caster outside the camera. Keep every selected root,
  // including shadow-only geometry, in its original traversal order.
  useVisibleRoots() {
    for (const root of this.roots) if (root.visible) this.visibleRoots.push(root);
    this.scene.children = this.visibleRoots;
  }

  restoreRoots() {
    this.scene.children = this.roots;
    this.visibleRoots.length = 0;
  }

  private clearResources() {
    this.restoreRoots();
    this.invalidateShadows();
    this.variants.dispose();
    this.reflections?.clear();
    this.decals.dispose();
    for (const batch of this.transparent.values()) batch.dispose();
    this.transparent.clear();
    this.activeBatches.length = 0;
    for (const { release } of this.demands.values()) release();
    this.demands.clear();
    for (const state of this.worlds) {
      for (const actor of state.details.values()) this.disposeActor(actor);
      for (const batch of state.batches.values()) batch.dispose();
      state.batches.clear();
      state.details.clear();
      state.histories.clear();
      state.cache = undefined;
      state.order.length = 0;
      state.regroup = false;
      state.placements.clear();
      state.chunks.length = 0;
    }
    this.activeTransparent = undefined;
    this.originalOrder.clear();
    for (const { meshes, actors, emissionSources, lamps, instances } of this.worlds) {
      instances.dispose();
      for (const { mesh, surface } of meshes.values()) {
        if (surface instanceof PlaneSurface) surface.dispose();
        remove(mesh);
      }
      for (const actor of actors.values()) this.disposeActor(actor);
      for (const { actor } of emissionSources.values()) if (actor) this.disposeActor(actor);
      for (const { light } of lamps.values()) remove(light);
      meshes.clear();
      actors.clear();
      emissionSources.clear();
      lamps.clear();
    }
    for (const camera of this.cameras.values()) camera.dispose();
    this.cameras.clear();
    this.planes.length = 0;
    this.draws.length = 0;
    this.particles.dispose();
    this.surfaces.dispose();
    for (const geometry of this.geometry.values()) this.releaseGeometry(geometry);
    for (const tile of this.tiles.values()) tile.release();
    this.tiles.clear();
    this.geometry.clear();
    for (const target of this.modelIds.keys()) this.releaseShared({ target });
    this.trackedModels = new WeakMap();
    this.uploads = { bytes: 0, peak: 0, slices: 0, deferred: 0, refused: 0, staged: new WeakSet() };
    this.selected.length = 0;
    this.atmosphereShader.clear(this.scene);
    this.scene.background = null;
    this.scene.environment = null;
  }

  dispose(): void {
    this.detachLoss?.();
    for (const detach of this.detachDrawables) detach();
    this.clearResources();
    this.waterContacts.length = 0;
    this.worlds.length = 0;
    this.scene.dispose();
  }
}
