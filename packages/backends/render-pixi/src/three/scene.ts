import type { AssetsApi, ModelDescriptor3D } from "@takten/assets";
import type { App } from "@takten/core";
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
  terrainSource,
  VisibilityRange3D,
  Sky3D,
  Fog3D,
  defaultResidency,
  type ResidencyPolicy,
  type ModelPose3D,
  type ModelSample3D,
  Billboard3D,
  Environment3D,
  Light3D,
  Model3D,
  ModelAnimation3D,
  modelPoseTargets3D,
  Primitive3D,
  Surface3D,
  SpatialMaterials,
  sampleModelAnimation3D,
  sampleDrawable3D,
  sampleModelPose3D,
} from "@takten/graphics3d";
import { affine3D, type Affine3D } from "@takten/math";
import {
  Render,
  isCanvasTextureHandle,
  isPortraitTextureHandle,
  isTargetPath,
  showsLayer,
  worldOfCamera,
  type BatchStats,
  type ModelSurfaceOptions,
  type PhysicalResourceLedger,
  type View3D,
} from "@takten/render";
import {
  GlobalTransform3D,
  Transform3D,
  transform3DRevision,
  sampleTransform3D,
} from "@takten/transform";
import type { Texture } from "pixi.js";
import {
  Vector3,
  Box3,
  PointLight,
  DirectionalLight,
  SpotLight,
  BoxGeometry,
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
import { interiors, selectDetail, worldError, type Range, type DetailHistory } from "./visibility";
import type { SpatialDevice } from "./device";
import {
  hasShear,
  Instances,
  type BatchSource,
  type Drawable,
  type RetainedParts,
} from "./instances";
import { viewOcclusion } from "./surface";
import type { PixiRenderOptions } from "../backend";
import { createLight, ViewLights, updateLight, type SpatialLight } from "./lights";
import { bindBake, updateBake, type BakedLight } from "./bakedShadow";
import { ViewMaterials } from "./viewMaterials";
import { Decals } from "./decals";
import { Cutaways } from "./cutaway";
import { minSpatialNdc, prepareSpatialCamera, type SpatialProjection } from "./depth";
import { defaultSurface, modifySurface, Surfaces, type SurfaceBinding } from "./materials";
import type { DeviceProgram, ProgramBinding } from "./programs";
import { bytesOf, geometryByteLength, measureScene } from "./measure";
import { textureStorage } from "./modelTextures";
import { alignBeam, ParticleDraws } from "./particleOutputs";
import { modelDescriptor, modelInstance, type ModelInstance } from "./models";
import { updateModelBounds } from "./modelBounds";
import { captureSurface, type SurfaceCapture } from "./modelSurface";

type Primitive = ReadonlyCursor<typeof Primitive3D.schema>;
type Shape = Primitive["kind"];
type Lamp = {
  readonly kind: ReadonlyCursor<typeof Light3D.schema>["kind"];
  readonly light: SpatialLight;
  baked?: BakedLight;
  layer: number;
  castShadow: boolean;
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
  restBounds?: { bounds: Box3; error: number };
  skeletons?: Set<SkinnedMesh["skeleton"]>;
  readonly root: Group;
  readonly parts: { mesh: Mesh; original: Material | Material[] }[];
}

interface EmissionSource {
  readonly descriptor: ModelDescriptor3D;
  readonly source: number;
  readonly scene: string;
  readonly generation: symbol;
  readonly restore: number;
  readonly epoch: number;
  actor?: Actor;
  capture?: SurfaceCapture;
  requested: boolean;
}

function setPlacement(root: Object3D, m: Readonly<Affine3D>): void {
  root.matrixAutoUpdate = false;
  root.matrix.set(
    m.m00,
    m.m01,
    m.m02,
    m.m03,
    m.m10,
    m.m11,
    m.m12,
    m.m13,
    m.m20,
    m.m21,
    m.m22,
    m.m23,
    0,
    0,
    0,
    1,
  );
}

type ViewCamera = OrthographicCamera | PerspectiveCamera;
function viewKey(view: View3D, destination?: number) {
  return [
    view.cameraWorld ? "presentation" : "game",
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
  const inputs = ["map", "normalMap", "emissiveMap", "detail", "layers"].filter(
    (_, index) => surface.handles[index] === handle,
  );
  return `${surface.program.shader.sourceFile} (${pass}, ${inputs.join(", ")})`;
}

function updateActor(
  actor: Actor,
  entity: EntityId,
  data: ReadonlyCursor<typeof Model3D.schema>,
  slot: string,
  surface: SurfaceBinding | ProgramBinding | undefined,
  world: World,
  surfaces: Surfaces,
) {
  const override = world.has(entity, SurfaceOverride3D)
    ? world.get(entity, SurfaceOverride3D)
    : undefined;
  let matched = false;
  let found = false;
  const targets: Mesh[] | undefined = surface && "program" in surface ? [] : undefined;
  for (const { mesh, original } of actor.parts) {
    // poseActor invalidates the rest bounds on every pose or transform change.
    if (!actor.restBounds) {
      updateModelBounds(mesh);
      mesh.frustumCulled = !hasShear(mesh.matrixWorld);
    }
    mesh.layers.set(0);
    mesh.castShadow = data.castShadow;
    mesh.receiveShadow = data.receiveShadow;
    const replace = (material: Material) => {
      const name = actor.model.slot(material);
      const selected = override && (!override.slot || override.slot === name);
      if (selected) matched = true;
      if (!surface || name !== slot)
        return selected ? surfaces.inherit(material, override) : material;
      if ("program" in surface) {
        const shader = surface.program.shader;
        for (const name of ["uv", "normal"] as const) {
          if (shader.spatial[name] && !mesh.geometry.hasAttribute(name))
            throw new Error(
              `[render-pixi] ${shader.sourceFile}: entity ${entity} slot "${slot}" missing ${name}`,
            );
        }
        targets!.push(mesh);
      }
      if (mesh instanceof InstancedMesh && surface.material.transparent) {
        throw new Error(
          `[render-pixi] entity ${entity} Surface3D.slot "${slot}" on an imported batch cannot blend`,
        );
      }
      found = true;
      return surface.material;
    };
    mesh.material =
      !surface && !override
        ? original
        : Array.isArray(original)
          ? original.map(replace)
          : replace(original);
  }
  if (override && !matched)
    throw new Error(
      "[render-pixi] entity " + entity + " SurfaceOverride3D.slot missing: " + override.slot,
    );
  if (surface && !found) {
    throw new Error(
      `[render-pixi] entity ${entity} Surface3D.slot "${slot}" missing in model ${data.skin || data.source} scene "${data.scene}"`,
    );
  }
  return targets;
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

function selectMesh(mesh: Mesh, caster: boolean, color: boolean): void {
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
  const { source, skin, layer, edgeShadow, castShadow, receiveShadow } = world.readColumns(Model3D);
  return [
    source,
    skin,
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

function bindWorld(world: World, scene: Scene, indexed: boolean, ledger?: PhysicalResourceLedger) {
  return {
    world,
    restore: world.restoreCount,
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
    billboards: world.query(Read(Billboard3D)),
    models: world.query(Read(Model3D)),
    cache: undefined as ReturnType<typeof modelCache> | undefined,
    rangeBase: indexed ? world.field(VisibilityRange3D, "base") : undefined,
    decals: world.query(Read(Decal3D)),
    lights: world.query(Read(Light3D)),
    meshes: new Map<EntityId, Mesh>(),
    actors: new Map<EntityId, Actor>(),
    emissionSources: new Map<EntityId, EmissionSource>(),
    lamps: new Map<EntityId, Lamp>(),
    instances: new Instances(scene, ledger),
  };
}

type WorldScene = ReturnType<typeof bindWorld>;
type Dormant = { state: WorldScene; entity: EntityId; actor: Actor };

function remove(root: Object3D): void {
  root.removeFromParent();
  root.dispose();
}

/** One flat ECS root per World and live entity. Imported hierarchies remain local to their root. */
export class SpatialScene {
  private readonly scene = new Scene();
  private readonly roots = this.scene.children;
  private readonly visibleRoots: Object3D[] = [];
  private readonly variants = new ViewMaterials();
  private readonly decals = new Decals();
  private readonly lights = new ViewLights();
  private readonly atmosphereShader: Atmosphere;
  private readonly detachLoss?: () => void;
  private readonly frustum = new Frustum();
  private readonly projectionView = new Matrix4();
  private readonly worlds: WorldScene[] = [];
  private readonly draws: Drawable[] = [];
  private readonly selected: Drawable[] = [];
  private readonly demands = new Map<number, { release: () => void; frame: number }>();
  private blockedTransfer: string | undefined;
  private alpha = 1;
  private readonly activeBatches: Instances[] = [];
  selection = {
    testedChunks: 0,
    rejectedChunks: 0,
    hiddenInteriors: 0,
    culledLights: 0,
    omittedLights: 0,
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
  private readonly geometry = new Map<Shape, BufferGeometry>();
  private readonly tiles = new Map<string, ReturnType<typeof terrainLevels>>();
  private readonly usedTiles = new Set<string>();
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
  private uploadRemaining: number;
  private staged = new WeakSet<object>();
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
    if (this.staged.has(model.resources)) return true;
    let geometry = 0;
    for (const size of model.geometryBytes.values()) geometry += size;
    if (streamed !== "ordinary") {
      let largest = 0;
      for (const resource of model.resources) {
        if (resource instanceof ModelTexture && textureStorage(resource) === resource)
          largest = Math.max(largest, resource.width * resource.height * 4);
      }
      const bytes = Math.max(largest, geometry);
      if (bytes > this.policy.uploadBytesPerFrame) {
        const reason =
          "[render-pixi] " +
          model.path +
          " transfer requires " +
          bytes +
          " bytes, available " +
          this.policy.uploadBytesPerFrame;
        if (streamed === "base") throw new Error(reason);
        this.blockedTransfer = reason;
        return false;
      }
    }
    for (const resource of model.resources) {
      if (
        !(resource instanceof ModelTexture) ||
        textureStorage(resource) !== resource ||
        this.staged.has(resource)
      )
        continue;
      if (!this.admit(resource.width * resource.height * 4)) return false;
      this.device.uploadModelTexture?.(resource);
      this.staged.add(resource);
    }
    if (!this.admit(geometry)) return false;
    this.device.bindModelTextures?.(model.resources);
    this.staged.add(model.resources);
    return true;
  }

  /** Startup uses the same physical texture owners and bounded slices as a live frame. */
  async stageRequired(model: ModelInstance, check: () => void) {
    while (!this.stage(model, "base")) {
      await yieldWarmupTask();
      check();
      this.uploadRemaining = this.policy.uploadBytesPerFrame;
    }
    this.trackModel(model);
  }

  /** Resume the transfers admitted by beginFrame. An actor stays hidden until
   * the next scene sample, even when its last texture finishes in this slice. */
  async stagePending(current: () => boolean) {
    const frame = this.frame;
    for (const { actors, world } of this.worlds) {
      for (const [entity, { state, model }] of actors) {
        if (state !== "loading" || this.staged.has(model.resources)) continue;
        // Base transfer sizes were checked on admission. A source can be
        // replaced, or its last actor removed, while the device yields.
        while (world.isAlive(entity) && model.current() && !this.stage(model)) {
          await yieldWarmupTask();
          if (!current() || frame !== this.frame) return;
          this.uploadRemaining = this.policy.uploadBytesPerFrame;
        }
      }
    }
  }

  private admit(bytes: number) {
    // An indivisible upload larger than the allowance gets an otherwise empty frame.
    if (bytes > this.uploadRemaining && this.uploadRemaining !== this.policy.uploadBytesPerFrame)
      return false;
    this.uploadRemaining = Math.max(0, this.uploadRemaining - bytes);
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
  }

  measure() {
    return {
      dormantActors: this.dormantActors,
      dormantBytes: this.dormantBytes,
      particleOutputs: this.particles.report(),
      instances: this.instances,
      posedModels: this.posedModels,
      paletteUploads: this.paletteUploads,
      paletteUploadBytes: this.paletteUploadBytes,
      sampledChannels: this.sampledChannels,
      ...measureScene(
        this.scene,
        this.cachedGeometries(),
        this.dormantMeshes(),
        this.device.ownsTexture,
        this.device.backend === "webgpu",
      ),
    };
  }

  private countBatch(mesh: InstancedMesh): void {
    mesh.onAfterRender = (_renderer, _scene, camera) => {
      if (camera === this.activeCamera) this.instances += mesh.count;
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
          | "createProgram"
          | "viewMaterial"
          | "copyLightLayout"
          | "setupDirectionalShadow"
          | "createAtmosphere"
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
    this.uploadRemaining = policy.uploadBytesPerFrame;
    this.surfaces = new Surfaces(device, textureOf, ledger);
    this.atmosphereShader = new Atmosphere(this.lights.cascades, device.createAtmosphere);
    this.particles = new ParticleDraws(
      this.scene,
      this.surfaces,
      (kind) => this.geometryFor(kind),
      (mesh) => this.countBatch(mesh),
      ledger,
    );
    if (app.components.has(Primitive3D.name))
      this.worlds.push(
        bindWorld(app.world, this.scene, app.components.has(VisibilityRange3D.name), ledger),
      );
    if (app.hasPresentation && app.presentationComponents.has(Primitive3D.name))
      this.worlds.push(bindWorld(app.presentation, this.scene, true, ledger));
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

  batchStats(): BatchStats[] {
    const result: BatchStats[] = [];
    for (const state of this.worlds) state.instances.report(result);
    for (const batch of this.activeBatches) batch.report(result);
    this.activeTransparent?.report(result);
    this.particles.reportBatches(result);
    return result;
  }

  beginFrame(
    alpha: number,
    views?: readonly View3D[],
    phase: "startup" | "current" = "current",
  ): void {
    this.lights.clear();
    this.variants.begin();
    this.decals.rows.length = 0;
    this.frame++;
    this.alpha = alpha;
    const reset =
      this.epoch !== this.app.timelineEpoch ||
      this.worlds.some((state) => state.restore !== state.world.restoreCount);
    for (const [source, demand] of this.demands)
      if (reset || demand.frame < this.frame - 1) {
        demand.release();
        this.demands.delete(source);
      }
    for (const state of this.worlds) {
      for (const [id, actor] of state.details) {
        actor.root.visible = false;
        if (
          reset ||
          actor.lastUsed < this.frame - 1 ||
          !state.world.isAlive(id) ||
          !actor.model.current()
        ) {
          this.disposeActor(actor);
          state.details.delete(id);
        }
      }
    }
    this.uploadRemaining = this.policy.uploadBytesPerFrame;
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
        this.app
          .get(Render)
          .targetViews.some(
            ({ texture, view }) => view.kind === "3d" && viewKey(view, texture) === key,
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
    this.hideSelected();
    this.usedTiles.clear();
    const idle: Dormant[] = [];
    for (const state of this.worlds) this.sync(state, alpha, views, phase, idle);
    for (const [key, tile] of this.tiles)
      if (!this.usedTiles.has(key)) {
        for (const level of tile.levels) this.releaseGeometry(level.geometry);
        this.tiles.delete(key);
      }
    this.decals.pack();
    this.evictDormant(idle);
    this.particles.sync(this.app, alpha, this.draws);
    this.surfaces.endFrame();
  }

  private evictDormant(idle: Dormant[]) {
    let bytes = 0;
    for (const { actor } of idle) bytes += actor.privateBytes;
    idle.sort(
      (a, b) =>
        a.actor.lastUsed - b.actor.lastUsed ||
        a.entity - b.entity ||
        Number(a.state.world !== this.app.world) - Number(b.state.world !== this.app.world),
    );
    let count = idle.length;
    for (const { state, actor, entity } of idle) {
      if (
        count <= this.policy.maxDormantActors &&
        bytes <= this.policy.maxDormantBytes &&
        this.frame - actor.lastUsed <= this.policy.idleFrames
      )
        break;
      this.disposeActor(actor);
      state.actors.delete(entity);
      bytes -= actor.privateBytes;
      count--;
    }
    this.dormantActors = count;
    this.dormantBytes = bytes;
  }

  inheritDeviceState(displayed: SpatialScene) {
    // Both scenes submit to the same device. A completed upload is usable in
    // either direction, even after the temporary scene releases its actors.
    this.staged = displayed.staged;
    this.device.copyLightLayout?.(displayed.scene, this.scene);
    this.atmosphereShader.inheritLightLayout(displayed.scene, this.scene);
  }

  releasePreparedShadows() {
    // The preview's material programs can outlive preparation without its shadow targets.
    this.lights.clear();
    this.endFrame();
  }

  endFrame() {
    // A map can serve an earlier view even when the final view disables shadows.
    for (const { lamps } of this.worlds)
      for (const { light } of lamps.values()) this.lights.releaseUnused(light);
  }

  backfillResources(): void {
    for (const kind of this.geometry.keys()) this.geometryFor(kind);
    for (const [key, tile] of this.tiles)
      for (const level of tile.storage) this.trackGeometry(key, level.geometry);
    for (const { actors } of this.worlds)
      for (const actor of actors.values()) {
        this.trackModel(actor.model);
        this.trackSkeletons(actor);
      }
  }

  private geometryFor(kind: Shape) {
    let geometry = this.geometry.get(kind);
    if (!geometry) {
      geometry = createGeometry(kind);
      this.geometry.set(kind, geometry);
    }
    return this.trackGeometry(kind, geometry);
  }

  private releaseGeometry(geometry: BufferGeometry) {
    const id = this.geometryIds.get(geometry);
    if (id !== undefined) {
      this.geometryIds.delete(geometry);
      this.ledger?.release(id);
    }
    geometry.dispose();
  }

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
        skeleton.boneTexture!.onUpdate = () => {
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
  ) {
    const pose =
      sampleModelPose3D(world, entity, alpha) ??
      sampleModelAnimation3D(this.app, world, entity, alpha, actor.model.durationOf);
    const { root } = actor;
    setPlacement(root, transform);
    // These roots are direct children of the identity scene. Compare the actual
    // sampled transform so attachments and interpolated frames invalidate the bounds.
    if (pose || !actor.restBounds || !root.matrix.equals(root.matrixWorld)) {
      actor.restBounds = undefined;
      actor.model.sample(pose);
      root.updateMatrixWorld(true);
    }
    return pose;
  }

  private currentEmissionSource(state: WorldScene, entity: EntityId) {
    const sampling = state.emissionSources.get(entity);
    if (!sampling) return;
    const { world } = state;
    if (
      world.isAlive(entity) &&
      world.has(entity, Model3D) &&
      (world.getField(entity, Model3D, "skin") || world.getField(entity, Model3D, "source")) ===
        sampling.source &&
      world.getField(entity, Model3D, "scene") === sampling.scene &&
      modelDescriptor(this.assets, sampling.source) === sampling.descriptor &&
      sampling.epoch === this.app.timelineEpoch &&
      sampling.restore === world.restoreCount
    )
      return sampling;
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
    const source = model.skin || model.source;
    const binding =
      `${label} source ${source} scene "${scene}"` + (slot === undefined ? "" : ` slot "${slot}"`);
    const transform =
      options.space === "local" ? affine3D.identity() : sampleDrawable3D(world, entity, alpha);
    if (!transform) throw new Error(`${binding}: missing attachment`);
    // A request between two camera draws must never re-pose their published actor.
    let sampling = this.currentEmissionSource(state, entity);
    if (!sampling) {
      const descriptor = modelDescriptor(this.assets, source);
      if (!descriptor) throw new Error(`${binding}: model not loaded`);
      sampling = {
        descriptor,
        source,
        scene,
        generation: Symbol(),
        restore: world.restoreCount,
        epoch: this.app.timelineEpoch,
        requested: false,
      };
      state.emissionSources.set(entity, sampling);
    }
    const actor = (sampling.actor ??= this.acquireActor(undefined, source, scene)!);
    this.poseActor(actor, world, entity, alpha, transform);
    const meshes = actor.parts.flatMap(({ mesh, original }, primitive) => {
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
      if (!model.current() || !this.staged.has(model.resources)) return false;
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

  private sync(
    state: WorldScene,
    alpha: number,
    views: readonly View3D[] | undefined,
    phase: "startup" | "current",
    idle: Dormant[],
  ): void {
    const { world, lamps, actors, meshes, instances } = state;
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
    ): ProgramBinding | undefined => {
      if (!usesProgram(entity)) return;
      const sample = bindings?.get(entity);
      if (!sample?.values)
        throw new Error(
          "[render-pixi] entity " + entity + " Surface3D.shader requires committed inputs",
        );
      const data = resolved(entity);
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
      );
    };
    instances.beginFrame(this.frame);
    const of = world === this.app.world ? undefined : "presentation";
    const shown = (entity: EntityId) => this.visible(entity, of);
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
      surface: SurfaceBinding | ProgramBinding,
      cast: boolean,
      receive: boolean,
      transform: Affine3D,
    ) => {
      const geometry = typeof kind === "string" ? this.geometryFor(kind) : kind;
      let mesh = meshes.get(entity);
      if (!mesh) {
        mesh = new Mesh(geometry, surface.material);
        mesh.userData = { world, entity };
        meshes.set(entity, mesh);
        this.scene.add(mesh);
      }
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
      if (data.slot && !world.has(entity, Model3D))
        throw new Error("entity " + entity + " Surface3D.slot missing: " + data.slot);
      if (!world.has(entity, SurfaceOverride3D)) return data;
      const override = world.get(entity, SurfaceOverride3D);
      if (override.slot && !world.has(entity, Model3D))
        throw new Error("entity " + entity + " SurfaceOverride3D.slot missing: " + override.slot);
      return !override.slot || override.slot === data.slot ? modifySurface(data, override) : data;
    };
    const surfaceOf = (entity: EntityId, plane = false) =>
      world.has(entity, Surface3D) || world.has(entity, SurfaceOverride3D)
        ? this.surfaces.surface(resolved(entity), plane)
        : undefined;

    const rangeOf = (entity: EntityId) =>
      state.rangeBase?.has(entity) ? world.get(entity, VisibilityRange3D) : undefined;
    let placed = 0;
    const place = (member: Placement) => {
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
    ) => {
      if (!range) {
        if (world.has(entity, Cutaway3D)) draw.mark = world.get(entity, Cutaway3D);
        if (actor) actor.restBounds = undefined;
        instances.add(entity, draw);
        return;
      }
      if (!(
        range.near >= 0 &&
        (range.far === 0 || range.far > range.near) &&
        range.hysteresis >= 0 &&
        range.hysteresis < 1 &&
        range.deviation >= 0 &&
        range.tolerance > 0 &&
        range.minimumDistance >= 0 &&
        range.shadowFar >= 0
      ))
        throw new Error("[graphics3D] invalid VisibilityRange3D on entity " + entity);
      const error = worldError(draw.root.matrixWorld, range.deviation);
      // Managed terrain shades fragments. Its vertices remain inside the exact tile bounds.
      const bounds =
        (actor?.restBounds?.error === error ? actor.restBounds.bounds : undefined) ??
        draw.terrain?.bounds ??
        (!("parts" in draw) &&
        draw.surface &&
        "program" in draw.surface &&
        !world.has(entity, Terrain3D)
          ? new Box3().makeEmpty()
          : new Box3().setFromObject(draw.root).expandByScalar(error));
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
        offset: 0,
      };
      place(member);
      if (actor && !pose) {
        actor.restBounds = { bounds, error };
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
      const plane = data.kind === "plane";
      const surface =
        programOf(entity, plane ? "plane" : "mesh") ??
        surfaceOf(entity, plane) ??
        this.surfaces.surface();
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
      let tile = this.tiles.get(key);
      if (!tile) {
        tile = terrainLevels(
          terrainSource(this.app, source),
          data,
          this.device.backend === "webgpu",
        );
        this.tiles.set(key, tile);
      }
      this.usedTiles.add(key);
      for (const level of tile.storage) this.trackGeometry(key, level.geometry);
      const { levels } = tile;
      const surface = programOf(entity, "terrain") ?? surfaceOf(entity) ?? this.surfaces.surface();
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
      submit(entity, { root, layer: data.layer, surface, terrain }, range, data);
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
      this.draws.push({
        root,
        layer: data.layer,
        surface,
        mark: world.has(entity, Cutaway3D) ? world.get(entity, Cutaway3D) : undefined,
        billboard: { width: data.width, height: data.height },
      });
    });
    for (const [entity, mesh] of meshes) {
      if (seen.has(entity)) continue;
      remove(mesh);
      meshes.delete(entity);
    }
    seen.clear();

    const prepareModel = (entity: EntityId, data: ReadonlyCursor<typeof Model3D.schema>) => {
      const previous = actors.get(entity);
      const range = rangeOf(entity);
      const base = range?.base;
      const source = base || data.skin || data.source;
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
      const pose = this.poseActor(actor, world, entity, alpha, transform);
      if (pose && "nodes" in pose) {
        this.posedModels++;
        this.sampledChannels += pose.sampledChannels;
      }
      const surface = world.has(entity, Surface3D)
        ? (programOf(entity, "mesh") ?? this.surfaces.surface(resolved(entity)))
        : undefined;
      const targets = updateActor(
        actor,
        entity,
        data,
        surface ? world.getField(entity, Surface3D, "slot") : "",
        surface,
        world,
        this.surfaces,
      );
      this.trackSkeletons(actor);
      submit(
        entity,
        { root, parts, layer: data.layer, surface, targets, edgeShadow: data.edgeShadow },
        range,
        data,
        base ? data.source : undefined,
        pose,
        actor,
      );
      return actor;
    };
    const used = this.syncModels(state, views, shown, prepareModel, place);
    finishChunks(state, placed);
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
        if (
          actor.state !== "loading" &&
          world.isAlive(entity) &&
          world.has(entity, Model3D) &&
          actor.model.current() &&
          ((state.rangeBase?.has(entity) && state.rangeBase.get(entity)) ||
            world.getField(entity, Model3D, "skin") ||
            world.getField(entity, Model3D, "source")) === actor.source &&
          world.getField(entity, Model3D, "scene") === actor.scene
        ) {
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
    instances.finish(this.draws, (mesh) => this.countBatch(mesh));

    state.lights.each((entity, data) => {
      if (!shown(entity)) return;
      let lamp = lamps.get(entity);
      if (!lamp || lamp.kind !== data.kind) {
        if (lamp) remove(lamp.light);
        const light = createLight(data.kind);
        light.userData = { world, entity };
        this.scene.add(light);
        lamp = {
          kind: data.kind,
          light,
          layer: data.layer,
          castShadow: data.castShadow,
          priority: data.priority,
          lowShadow: data.lowShadow,
        };
        lamps.set(entity, lamp);
      }
      seen.add(entity);
      lamp.layer = data.layer;
      lamp.castShadow = data.castShadow;
      lamp.priority = data.priority;
      lamp.lowShadow = data.lowShadow;
      const pose =
        data.kind === "ambient" ? affine3D.identity() : sampleTransform3D(world, entity, alpha);
      updateLight(lamp.light, data, pose, entity);
      lamp.baked = updateBake(lamp.baked, lamp.light, data, pose, entity);
    });
    for (const [entity, lamp] of lamps) {
      if (seen.has(entity)) continue;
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
    for (const { data } of this.decals.rows)
      if (showsLayer(view, data.layer))
        for (const handle of [data.texture, data.normalMap])
          if (handle && this.tracked(handle)) yield handle;
    const sky = this.atmosphere(view)?.sky?.image;
    if (sky && this.tracked(sky)) yield sky;
    const image = this.environment(view)?.image;
    if (image && this.tracked(image)) yield image;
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

  private refine(state: WorldScene, member: Placement, handle: number) {
    let demand = this.demands.get(handle);
    if (!demand) {
      demand = { frame: this.frame, release: this.assets.retain([handle], true) };
      this.demands.set(handle, demand);
    }
    demand.frame = this.frame;
    if (this.assets.status(handle).state !== "loaded") return;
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
    actor.model.sample(member.pose);
    actor.root.matrixAutoUpdate = false;
    actor.root.matrix.copy(draw.root.matrixWorld);
    actor.root.updateMatrixWorld(true);
    const targets = updateActor(
      actor,
      entity,
      data,
      draw.surface ? world.getField(entity, Surface3D, "slot") : "",
      draw.surface,
      world,
      this.surfaces,
    );
    return { ...draw, root: actor.root, parts: actor.parts, targets };
  }

  private hideSelected() {
    // Retained placements start each view hidden, including the first view of a new frame.
    for (const draw of this.selected) draw.root.visible = false;
    this.selected.length = 0;
  }

  private select(
    view: View3D,
    key: string,
    camera: ViewCamera,
    width: number,
    height: number,
    strength: number,
    shadowsEnabled: boolean,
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
      culledLights: 0,
      omittedLights: 0,
      levels: [],
    };
    const quality = this.app.get(Render).quality;
    let shadowMaps = 0;
    let field: BakedLight | undefined;
    const shadowView = {
      range: view.range,
      camera,
      quality,
      strength,
      setupDirectionalShadow: this.device.setupDirectionalShadow,
    };
    this.lights.beginView();
    this.variants.indoor.beginView(quality);
    const rooms = this.worlds.map((state) => {
      const { world } = state;
      const custom = this.materials.current(world);
      const hidden = state.interiors?.(
        this.alpha,
        view,
        camera,
        this.frustum,
        this.variants.indoor,
        state.meshes,
        (id) => !!custom?.has(id) || world.has(id, Cutaway3D),
      );
      for (const [id, { light, layer, priority, castShadow, lowShadow, baked }] of state.lamps) {
        light.visible = showsLayer(view, layer);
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
        if (light instanceof PointLight || light instanceof SpotLight) {
          const range =
            light.visible && hidden && light.distance && world.has(id, VisibilityRange3D)
              ? world.get(id, VisibilityRange3D)
              : undefined;
          if (range?.zone && hidden) {
            const box = new Box3().expandByPoint(light.position).expandByScalar(light.distance);
            if (hidden(range.zone, box)) light.visible = false;
          }
          this.lights.addLocal(
            light,
            camera,
            this.frustum,
            Number(world !== this.app.world),
            id,
            priority,
            castShadow,
            range,
          );
        } else if (
          light instanceof DirectionalLight &&
          this.lights.addDirectional(
            light,
            castShadow,
            lowShadow,
            shadowView,
            priority,
            Number(world !== this.app.world),
            id,
          )
        )
          shadowMaps++;
      }
      return { state, hidden };
    });
    this.variants.indoor.pack(camera);
    for (const { root, layer } of this.draws) {
      if (!(root instanceof PointLight)) continue;
      root.visible = showsLayer(view, layer);
      this.lights.addLocal(root, camera, this.frustum, 2, root.id, 0, false);
    }
    const { casters, omitted } = this.lights.admitLocal(quality, strength);
    this.selection.culledLights = this.lights.culled;
    this.selection.omittedLights = omitted;
    shadowMaps += casters;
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
      if (!batch) state.batches.set(key, (batch = new Instances(this.scene, this.ledger)));
      batch.beginFrame(this.frame, { frustum: this.frustum, cutaway, decalReceivers });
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
          const caster =
            shadows && member.castShadow && (!range.shadowFar || distance < range.shadowFar);
          let color = true;
          if (known) {
            if (!this.frustum.intersectsBox(bounds) || (range.far && distance > range.far))
              color = false;
            if (
              range.near &&
              bounds.getCenter(new Vector3()).distanceTo(camera.position) +
                bounds.getSize(new Vector3()).length() / 2 <
                range.near
            )
              color = false;
            if (range.zone && hidden(range.zone, bounds)) {
              this.selection.hiddenInteriors++;
              color = false;
            }
          }
          if (!color && !caster) continue;
          draw.mark = cutawayMark(world, entity, draw.mark);
          let selected = member.draw;
          if (exact) {
            const revision = transform3DRevision(world, entity);
            const prior = history?.get(entity);
            const source = draw.root;
            const choice = known
              ? selectDetail(
                  view,
                  camera,
                  bounds,
                  error,
                  range,
                  prior?.revision === revision && prior.source === source && prior.handle === exact
                    ? prior
                    : undefined,
                  width,
                  height,
                )
              : { exact: true, age: 1, pixels: Infinity };
            next.set(entity, {
              exact: choice.exact,
              age: choice.age,
              revision,
              source,
              handle: exact,
            });
            this.blockedTransfer = undefined;
            const detail = choice.exact ? this.refine(state, member, exact) : undefined;
            if (detail) selected = detail;
            this.selection.levels.push({
              entity,
              requested: choice.exact ? exact : range.base,
              displayed: detail ? exact : range.base,
              ...(choice.exact &&
                !detail && { fallback: this.blockedTransfer ?? this.assets.status(exact).state }),
              excessPx: detail ? 0 : Math.max(0, choice.pixels - range.tolerance),
            });
          }
          // The retained placement owns the original model at this transform. A finer
          // level has its own meshes, and casters must include parts outside the view.
          const retained =
            !caster && selected === draw ? state.cache?.bySlot[entitySlot(entity)] : undefined;
          if (retained?.member === member && batch.tryAddOpaque(entity, draw, retained)) continue;
          if ("parts" in selected) {
            for (const { mesh } of selected.parts) selectMesh(mesh, caster, color);
          } else selectMesh(selected.root, caster, color);
          batch.add(entity, selected);
        }
      }
      batch.finish(this.selected, (mesh) => this.countBatch(mesh));
    }
    return { shadowMaps, field };
  }

  prepareView(
    view: View3D,
    destination?: number,
    width = view.viewport.width,
    height = view.viewport.height,
    output?: object,
    screenshot = false,
  ) {
    this.device.beginView();
    this.variants.restore();
    const environment = this.environment(view);
    const { scene } = this;
    const key = viewKey(view, destination);
    const previous = this.cameras.get(key);
    const camera = cameraFor(view, this.device.renderer, previous);
    if (camera !== previous) {
      previous?.dispose();
      this.cameras.set(key, camera);
    }
    this.usedCameras.add(key);
    this.activeCamera = camera;
    const image =
      environment?.image && environment.image !== destination
        ? this.textureOf(environment.image)
        : undefined;
    scene.environment = image ? this.device.sample(image, "environment") : null;
    scene.environmentIntensity = environment?.intensity ?? 1;
    const atmosphere = this.atmosphere(view);
    const sky = atmosphere?.sky;
    const background =
      sky?.image && sky.image !== destination ? this.textureOf(sky.image) : undefined;
    scene.background = background ? this.device.sample(background, "sky") : null;
    scene.backgroundIntensity = sky?.intensity ?? 1;
    scene.backgroundRotation.y = sky?.yaw ?? 0;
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
    const focus = this.cutaways.sample(
      view,
      destination,
      this.projectionView,
      this.alpha,
      width,
      height,
      camera,
    );
    const { shadowMaps, field } = this.select(
      view,
      key,
      camera,
      width,
      height,
      strength,
      shadowsEnabled,
      destination,
      focus?.affects,
    );
    const draws = this.selected.length ? [...this.draws, ...this.selected] : this.draws;
    const inView = (mesh: Object3D) => !mesh.frustumCulled || this.frustum.intersectsObject(mesh);
    for (const {
      root,
      layer,
      surface,
      terrain,
      billboard,
      beamAxis,
      displacedBounds,
      targets,
    } of draws) {
      if (root instanceof PointLight) continue;
      root.visible =
        showsLayer(view, layer) &&
        (!displacedBounds || this.frustum.intersectsSphere(displacedBounds));
      if (!root.visible) continue;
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
        if (!visible || !surface.material.visible) continue;
        const { horizon } = surface.program;
        if (horizon) {
          const { range } = view;
          if (range && range.horizonEnd > range.horizonStart)
            horizon.set(range.horizonStart, 1 / (range.horizonEnd - range.horizonStart));
          else horizon.set(0, 0);
        }
        programs.push(surface.program);
      } else root.visible = !feedback && this.surfaces.bind(surface);
    }
    this.activeTransparent?.hide();
    let transparent = this.transparent.get(key);
    if (!transparent)
      this.transparent.set(key, (transparent = new Instances(this.scene, this.ledger)));
    transparent.beginFrame(this.frame);
    const spans: Drawable[] = [];
    transparent.transparent(
      draws,
      camera,
      this.app.world,
      this.originalOrder,
      inView,
      this.frustum,
      spans,
    );
    transparent.finish(spans, (mesh) => this.countBatch(mesh));
    this.atmosphereShader.bind(
      scene,
      view,
      atmosphere?.fog,
      skyMip(scene.background, camera, width, height),
      this.lights.hasLocal,
    );
    const requested = viewOcclusion(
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
    const softParticles = this.variants.apply(
      [...draws, ...spans],
      view,
      focus,
      this.decals,
      this.projectionView,
      width,
      height,
      (handle, data) => {
        if (handle === destination) throw new Error("Decal3D cannot read writing target " + handle);
        const texture = this.textureOf(handle);
        return texture && this.device.sample(texture, data ? "data" : "color");
      },
      (mesh) => mesh.layers.test(camera.layers) && inView(mesh),
      this.device,
      scene,
      shadowMaps,
      surface || undefined,
      field && fieldImage
        ? () => bindBake(field, camera, view.range, fieldImage, this.device)
        : undefined,
    );

    for (const [index, program] of programs.entries()) {
      const material = this.variants.programMaterial(program.material);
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
      scene,
      camera,
      programs,
      softParticles,
      surface,
      edgeShadows,
      exposure: environment?.exposure ?? 1,
      filmic: environment?.toneMapping === "aces",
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
    this.lights.clear();
    this.variants.dispose();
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
      for (const mesh of meshes.values()) remove(mesh);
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
    this.draws.length = 0;
    this.particles.dispose();
    this.surfaces.dispose();
    for (const geometry of this.cachedGeometries()) this.releaseGeometry(geometry);
    this.tiles.clear();
    this.geometry.clear();
    for (const target of this.modelIds.keys()) this.releaseShared({ target });
    this.trackedModels = new WeakMap();
    this.staged = new WeakSet();
    this.selected.length = 0;
    this.atmosphereShader.clear(this.scene);
    this.scene.background = null;
    this.scene.environment = null;
  }

  dispose(): void {
    this.detachLoss?.();
    this.clearResources();
    this.worlds.length = 0;
    this.scene.dispose();
  }
}
