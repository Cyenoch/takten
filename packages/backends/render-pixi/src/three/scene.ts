import type { AssetsApi, ModelDescriptor3D } from "@takten/assets";
import type { App } from "@takten/core";
import { Read, type EntityId, type ReadonlyCursor, type World } from "@takten/ecs";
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
  Billboard3D,
  Environment3D,
  Light3D,
  Model3D,
  Primitive3D,
  Surface3D,
  sampleModelAnimation3D,
  sampleDrawable3D,
  sampleModelPose3D,
} from "@takten/graphics3d";
import { heightfieldMesh, affine3D, type Affine3D } from "@takten/math";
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
import { transform3DRevision, sampleTransform3D } from "@takten/transform";
import type { Texture } from "pixi.js";
import {
  Vector3,
  WebGPUCoordinateSystem,
  Box3,
  PointLight,
  SpotLight,
  FogExp2,
  BufferAttribute,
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
import { interiors, selectDetail, worldError, type Range, type DetailHistory } from "./visibility";
import type { SpatialDevice } from "./device";
import { hasShear, Instances, type Drawable } from "./instances";
import { createLight, setShadow, updateLight, type SpatialLight } from "./lights";
import { ViewMaterials } from "./viewMaterials";
import { Decals } from "./decals";
import { Cutaways } from "./cutaway";
import { defaultSurface, modifySurface, Surfaces, type SurfaceBinding } from "./materials";
import { SpatialMaterials, type DeviceProgram, type ProgramBinding } from "./programs";
import { bytesOf, measureScene } from "./measure";
import { textureStorage } from "./modelTextures";
import { alignBeam, ParticleDraws } from "./particleOutputs";
import { modelDescriptor, modelInstance, type ModelInstance } from "./models";
import { captureSurface, type SurfaceCapture } from "./modelSurface";

type Primitive = ReadonlyCursor<typeof Primitive3D.schema>;
type Shape = Primitive["kind"];
type Lamp = {
  readonly kind: ReadonlyCursor<typeof Light3D.schema>["kind"];
  readonly light: SpatialLight;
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

function place(root: Object3D, m: Readonly<Affine3D>): void {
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
  root.updateMatrixWorld(true);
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

function cameraFor(view: View3D, previous?: ViewCamera) {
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
  camera.updateProjectionMatrix();
  place(camera, view.pose);
  camera.matrix.decompose(camera.position, camera.quaternion, camera.scale);
  return camera;
}

function geometryByteLength(geometry: BufferGeometry): number {
  const buffers = new Set(Object.values(geometry.attributes).map((attribute) => attribute.array));
  for (const attributes of Object.values(geometry.morphAttributes))
    for (const attribute of attributes) buffers.add(attribute.array);
  if (geometry.index) buffers.add(geometry.index.array);
  let bytes = 0;
  for (const buffer of buffers) bytes += buffer.byteLength;
  return bytes;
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
  model.root.traverse((mesh) => {
    if (!(mesh instanceof Mesh)) return;
    parts.push({ mesh, original: mesh.material });
  });
  return { source, scene, model, root, parts, lastUsed: 0, privateBytes: 0, state: "resident" };
}

function releaseActor(actor: Actor): void {
  actor.root.removeFromParent();
  actor.root.dispose();
  actor.model.dispose();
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
  entity: EntityId;
  range: Range;
  draw: Drawable;
  mesh?: Mesh;
  bounds: Box3;
  error: number;
  exact?: number;
}

function bindWorld(world: World, scene: Scene, indexed: boolean, ledger?: PhysicalResourceLedger) {
  return {
    world,
    restore: world.restoreCount,
    interiors: indexed ? interiors(world) : undefined,
    placements: new Map<EntityId, { bounds: Box3; members: Placement[] }>(),
    details: new Map<EntityId, Actor>(),
    histories: new Map<string, { view: View3D; choices: Map<EntityId, DetailHistory> }>(),
    batches: new Map<string, Instances>(),
    terrain: indexed ? world.query(Read(Terrain3D)) : undefined,
    primitives: world.query(Read(Primitive3D)),
    billboards: world.query(Read(Billboard3D)),
    models: world.query(Read(Model3D)),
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

function remove(root: Object3D): void {
  root.removeFromParent();
  root.dispose();
}

/** One flat ECS root per World and live entity. Imported hierarchies remain local to their root. */
export class SpatialScene {
  private readonly scene = new Scene();
  private readonly variants = new ViewMaterials();
  private readonly decals = new Decals();
  private readonly atmosphereGL = new Atmosphere();
  private readonly fogGPU = new FogExp2(0, 0);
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
  private readonly tiles = new Map<string, BufferGeometry>();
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
    if (streamed !== "ordinary") {
      let largest = 0;
      for (const resource of model.resources) {
        if (resource instanceof BufferGeometry) geometry += geometryByteLength(resource);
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
      if (streamed === "ordinary" && resource instanceof BufferGeometry)
        geometry += geometryByteLength(resource);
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
    return this.particles.coverage(view, this.projectionView);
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
      ...measureScene(this.scene, this.geometry.values()),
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
          ? geometryByteLength(resource)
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
    private readonly device: Pick<SpatialDevice, "sample"> &
      Partial<
        Pick<
          SpatialDevice,
          | "createProgram"
          | "viewMaterial"
          | "onContextLoss"
          | "bindModelTextures"
          | "uploadModelTexture"
        >
      > & {
        readonly renderer: { shadowMap: { enabled: boolean } };
      },
    private readonly textureOf: (handle: number) => Texture | undefined,
    private readonly visible: (entity: EntityId, of?: "presentation") => boolean,
    private readonly materials = new SpatialMaterials(app),
    private readonly ledger?: PhysicalResourceLedger,
    private readonly policy: ResidencyPolicy = defaultResidency,
    readonly cutaways = new Cutaways(app),
  ) {
    this.epoch = app.timelineEpoch;
    this.uploadRemaining = policy.uploadBytesPerFrame;
    this.surfaces = new Surfaces(device, textureOf, ledger);
    this.particles = new ParticleDraws(
      this.scene,
      this.surfaces,
      (kind) => this.geometryFor(kind),
      (mesh) => this.countBatch(mesh),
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
    return result;
  }

  beginFrame(alpha: number, views?: readonly View3D[]): void {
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
      state.placements.clear();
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
    this.usedTiles.clear();
    for (const state of this.worlds) this.sync(state, alpha, views);
    for (const [key, tile] of this.tiles)
      if (!this.usedTiles.has(key)) {
        this.releaseGeometry(tile);
        this.tiles.delete(key);
      }
    this.decals.pack();
    this.evictDormant();
    this.particles.sync(this.app, alpha, this.draws);
    this.surfaces.endFrame();
  }

  private evictDormant() {
    const idle: { state: WorldScene; entity: EntityId; actor: Actor }[] = [];
    let bytes = 0;
    for (const state of this.worlds)
      for (const [entity, actor] of state.actors) {
        if (actor.state !== "dormant") continue;
        bytes += actor.privateBytes;
        idle.push({ state, entity, actor });
      }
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

  backfillResources(): void {
    for (const kind of this.geometry.keys()) this.geometryFor(kind);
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
        bytes: geometryByteLength(geometry),
      });
      this.geometryIds.set(geometry, id);
    }
    return geometry;
  }

  private trackSkeletons(actor: Actor) {
    if (!this.ledger?.tracking) return;
    for (const { mesh } of actor.parts) {
      if (mesh instanceof SkinnedMesh && !this.ledger.isLive(this.skeletonIds.get(mesh.skeleton))) {
        this.skeletonIds.set(
          mesh.skeleton,
          this.ledger.create({
            resourceClass: "skeleton",
            owner: "spatial.skeleton:" + actor.model.path,
            bytes: mesh.skeleton.boneMatrices?.byteLength ?? 0,
          }),
        );
      }
    }
  }

  private disposeActor(actor: Actor): void {
    for (const { mesh } of actor.parts) {
      if (!(mesh instanceof SkinnedMesh)) continue;
      const id = this.skeletonIds.get(mesh.skeleton);
      if (id !== undefined) {
        this.skeletonIds.delete(mesh.skeleton);
        this.ledger?.release(id);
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
    const skeletons = new Set<SkinnedMesh["skeleton"]>();
    actor.root.traverse(() => {
      actor.privateBytes += 2 * 16 * 8;
    });
    for (const { mesh } of actor.parts) {
      if (mesh instanceof InstancedMesh) {
        this.countBatch(mesh);
        actor.privateBytes +=
          mesh.instanceMatrix.array.byteLength + (mesh.instanceColor?.array.byteLength ?? 0);
      }
      if (mesh instanceof SkinnedMesh) {
        const skeleton = mesh.skeleton;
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
    actor.model.sample(pose);
    place(actor.root, transform);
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

  private sync(state: WorldScene, alpha: number, views?: readonly View3D[]): void {
    const { world, lamps, actors, meshes, instances } = state;
    const bindings = this.materials.current(world);
    const programOf = (entity: EntityId): ProgramBinding | undefined => {
      if (!world.has(entity, Surface3D) || !world.getField(entity, Surface3D, "shader")) return;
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
        world.has(entity, Billboard3D) ||
          (world.has(entity, Primitive3D) &&
            world.getField(entity, Primitive3D, "kind") === "plane")
          ? "plane"
          : "mesh",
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
      mesh.geometry = geometry;
      mesh.material = surface.material;
      mesh.castShadow = cast;
      mesh.receiveShadow = receive;
      place(mesh, transform);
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
      world.has(entity, Surface3D) ||
      (!world.has(entity, Model3D) && world.has(entity, SurfaceOverride3D))
        ? this.surfaces.surface(resolved(entity), plane)
        : undefined;

    const submit = (entity: EntityId, draw: Drawable, mesh?: Mesh, exact?: number) => {
      if (world.has(entity, Cutaway3D)) draw.mark = world.get(entity, Cutaway3D);
      if (!state.interiors || !world.has(entity, VisibilityRange3D)) {
        instances.add(entity, draw, mesh, this.draws);
        return;
      }
      const range = world.get(entity, VisibilityRange3D);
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
      let unknown = !!(draw.surface && "program" in draw.surface);
      draw.root.traverse((part) => {
        if (part instanceof SkinnedMesh || (part instanceof Mesh && part.morphTargetInfluences))
          unknown = true;
      });
      const bounds = unknown
        ? new Box3().makeEmpty()
        : new Box3().setFromObject(draw.root).expandByScalar(error);
      const id = range.chunk || entity;
      let chunk = state.placements.get(id);
      if (!chunk) state.placements.set(id, (chunk = { bounds: new Box3(), members: [] }));
      chunk.bounds.union(bounds);
      chunk.members.push({ entity, range, draw, mesh, bounds, error, exact });
      draw.root.visible = false;
    };
    state.primitives.each((entity, data) => {
      if (!data.visible || !shown(entity)) return;
      if (world.has(entity, Billboard3D) || world.has(entity, Model3D)) {
        throw new Error(`[render-pixi] entity ${entity} Primitive3D requires a single drawable`);
      }
      const transform = sampleDrawable3D(world, entity, alpha);
      if (!transform) return;
      const surface =
        programOf(entity) ?? surfaceOf(entity, data.kind === "plane") ?? this.surfaces.surface();
      const root = meshFor(
        entity,
        data.kind,
        surface,
        data.castShadow,
        data.receiveShadow,
        transform,
      );
      submit(entity, { root, layer: data.layer, surface }, root);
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
      if (!transform) return;
      const { source, x, z, endX, endZ, stride } = data;
      const key = JSON.stringify([source, x, z, endX, endZ, stride]);
      let geometry = this.tiles.get(key);
      if (!geometry) {
        const field = terrainSource(this.app, source);
        const tile = heightfieldMesh(
          field,
          x,
          z,
          endX || field.columns,
          endZ || field.rows,
          stride,
        );
        geometry = new BufferGeometry();
        geometry.setAttribute("position", new BufferAttribute(tile.positions, 3));
        geometry.setAttribute("normal", new BufferAttribute(tile.normals, 3));
        geometry.setAttribute("uv", new BufferAttribute(tile.uv, 2));
        geometry.setIndex(tile.indices);
        this.tiles.set(key, geometry);
      }
      this.usedTiles.add(key);
      const surface = programOf(entity) ?? surfaceOf(entity) ?? this.surfaces.surface();
      const root = meshFor(
        entity,
        this.trackGeometry(key, geometry),
        surface,
        data.castShadow,
        data.receiveShadow,
        transform,
      );
      submit(entity, { root, layer: data.layer, surface }, root);
    });
    state.billboards.each((entity, data) => {
      if (!data.visible || !shown(entity)) return;
      if (world.has(entity, Model3D)) {
        throw new Error(`[render-pixi] entity ${entity} Billboard3D requires a single drawable`);
      }
      const transform = sampleDrawable3D(world, entity, alpha);
      if (!transform) return;
      const surface =
        programOf(entity) ??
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

    state.models.each((entity, data) => {
      if (
        !data.visible ||
        !data.source ||
        !shown(entity) ||
        (views && !views.some((view) => showsLayer(view, data.layer)))
      )
        return;
      const transform = sampleDrawable3D(world, entity, alpha);
      if (!transform) return;
      const previous = actors.get(entity);
      const base =
        state.interiors && world.has(entity, VisibilityRange3D)
          ? world.getField(entity, VisibilityRange3D, "base")
          : 0;
      const actor = this.acquireActor(previous, base || data.skin || data.source, data.scene);
      if (!actor) {
        this.missingModel = true;
        return;
      }
      if (actor !== previous) {
        this.addToScene(actor, world, entity);
        actors.set(entity, actor);
      }
      seen.add(entity);
      if (!this.stage(actor.model, base ? "base" : "ordinary")) {
        this.deferredLayers.add(data.layer);
        actor.root.visible = false;
        actor.state = "loading";
        this.missingModel = true;
        return;
      }
      this.trackModel(actor.model);
      actor.state = "resident";
      actor.lastUsed = this.frame;
      const { root, parts } = actor;
      const pose = this.poseActor(actor, world, entity, alpha, transform);
      if (pose && "nodes" in pose) {
        this.posedModels++;
        this.sampledChannels += pose.sampledChannels;
      }
      const surface = programOf(entity) ?? surfaceOf(entity);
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
      for (const { mesh } of parts) {
        mesh.frustumCulled = !(
          mesh instanceof SkinnedMesh ||
          mesh.morphTargetInfluences ||
          hasShear(mesh.matrixWorld)
        );
      }
      const single =
        (!pose || parts[0]?.mesh instanceof SkinnedMesh) && parts.length === 1
          ? parts[0]!.mesh
          : undefined;
      submit(
        entity,
        { root, layer: data.layer, surface, targets },
        single,
        base ? data.source : undefined,
      );
    });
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
    for (const [entity, actor] of actors) {
      if (seen.has(entity)) continue;
      if (
        actor.state !== "loading" &&
        world.isAlive(entity) &&
        world.has(entity, Model3D) &&
        actor.model.current() &&
        world.getField(entity, Model3D, "source") === actor.source &&
        world.getField(entity, Model3D, "scene") === actor.scene
      ) {
        actor.state = "dormant";
        actor.root.visible = false;
        for (const part of actor.parts) part.mesh.material = part.original;
        continue;
      }
      this.disposeActor(actor);
      actors.delete(entity);
    }
    instances.finish(this.draws, (mesh) => this.countBatch(mesh));
    seen.clear();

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
      for (const chunk of state.placements.values())
        for (const member of chunk.members) yield member.draw;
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
      ) {
        return `${surface.program.shader.sourceFile} (transparent -> opaque, map)`;
      }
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
    for (const { mesh } of actor.parts)
      mesh.frustumCulled = !(
        mesh instanceof SkinnedMesh ||
        mesh.morphTargetInfluences ||
        hasShear(mesh.matrixWorld)
      );
    return {
      draw: { ...draw, root: actor.root, targets },
      mesh: actor.parts.length === 1 ? actor.parts[0]!.mesh : undefined,
    };
  }

  private select(
    view: View3D,
    key: string,
    camera: ViewCamera,
    width: number,
    height: number,
    shadows: boolean,
    destination: number | undefined,
  ) {
    for (const batch of this.activeBatches) batch.hide();
    this.activeBatches.length = 0;
    this.selected.length = 0;
    this.selection = {
      testedChunks: 0,
      rejectedChunks: 0,
      hiddenInteriors: 0,
      omittedLights: 0,
      levels: [],
    };
    for (const state of this.worlds) {
      if (!state.interiors) continue;
      const { world, placements } = state;
      for (const actor of state.details.values()) actor.root.visible = false;
      const custom = this.materials.current(world);
      const hidden = state.interiors(
        this.alpha,
        view,
        camera,
        this.frustum,
        state.meshes,
        (id) => !!custom?.has(id) || world.has(id, Cutaway3D),
      );
      for (const [id, { light }] of state.lamps) {
        if (
          !light.visible ||
          !(light instanceof PointLight || light instanceof SpotLight) ||
          !light.distance ||
          !world.has(id, VisibilityRange3D)
        )
          continue;
        const box = new Box3().expandByPoint(light.position).expandByScalar(light.distance);
        if (hidden(world.getField(id, VisibilityRange3D, "zone"), box)) light.visible = false;
      }
      if (!placements.size && !state.batches.has(key)) continue;
      let batch = state.batches.get(key);
      if (!batch) state.batches.set(key, (batch = new Instances(this.scene, this.ledger)));
      batch.beginFrame(this.frame);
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
      for (const chunk of placements.values()) {
        this.selection.testedChunks++;
        const rejected =
          !shadows &&
          chunk.members.every((m) => !m.bounds.isEmpty()) &&
          !this.frustum.intersectsBox(chunk.bounds);
        if (rejected) this.selection.rejectedChunks++;
        for (const member of chunk.members) {
          const { entity, range, draw, exact, bounds, error } = member;
          draw.root.visible = false;
          if (rejected || !showsLayer(view, draw.layer)) continue;
          const known = !bounds.isEmpty();
          const distance = known ? bounds.distanceToPoint(camera.position) : 0;
          const cast = world.has(entity, Model3D)
            ? world.getField(entity, Model3D, "castShadow")
            : world.has(entity, Terrain3D)
              ? world.getField(entity, Terrain3D, "castShadow")
              : world.getField(entity, Primitive3D, "castShadow");
          const caster = cast && shadows && (!range.shadowFar || distance < range.shadowFar);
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
          let selected = member.draw,
            mesh = member.mesh;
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
            if (detail) {
              selected = detail.draw;
              mesh = detail.mesh;
            }
            this.selection.levels.push({
              entity,
              requested: choice.exact ? exact : range.base,
              displayed: detail ? exact : range.base,
              ...(choice.exact &&
                !detail && { fallback: this.blockedTransfer ?? this.assets.status(exact).state }),
              excessPx: detail ? 0 : Math.max(0, choice.pixels - range.tolerance),
            });
          }
          selected.root.visible = true;
          selected.root.traverse((part) => {
            if (part instanceof Mesh) {
              part.castShadow = caster;
              part.layers.set(color ? 0 : 1);
            }
          });
          batch.add(entity, selected, mesh, this.selected);
        }
      }
      batch.finish(this.selected, (mesh) => this.countBatch(mesh));
    }
  }

  prepareView(
    view: View3D,
    destination?: number,
    width = view.viewport.width,
    height = view.viewport.height,
  ) {
    this.variants.restore();
    const environment = this.environment(view);
    const { scene } = this;
    const key = viewKey(view, destination);
    const previous = this.cameras.get(key);
    const camera = cameraFor(view, previous);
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
    scene.background = background ? this.device.sample(background, "environment") : null;
    scene.backgroundIntensity = sky?.intensity ?? 1;
    scene.backgroundRotation.y = sky?.yaw ?? 0;
    const fog = atmosphere?.fog;
    const gpu = "isWebGPURenderer" in this.device.renderer;
    if (gpu && fog) {
      this.fogGPU.color.setHex(fog.color);
      this.fogGPU.density = fog.density;
      scene.fog = this.fogGPU;
    } else scene.fog = null;
    const quality = this.app.get(Render).quality;
    let shadows = false;
    for (const { lamps } of this.worlds) {
      for (const { light, layer, castShadow, lowShadow } of lamps.values()) {
        light.visible = showsLayer(view, layer);
        const reach = !view.range || view.range.shadowDistance > view.projection.near;
        if (
          setShadow(
            light,
            reach && castShadow && (environment?.shadows ?? true),
            quality,
            lowShadow,
            view.range?.shadowStrength,
          )
        )
          shadows = true;
      }
    }
    this.device.renderer.shadowMap.enabled = shadows;
    this.surfaces.beginView();
    const programs: DeviceProgram[] = [];
    this.frustum.setFromProjectionMatrix(
      this.projectionView.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
      camera.coordinateSystem,
    );
    this.select(view, key, camera, width, height, shadows, destination);
    const draws = this.selected.length ? [...this.draws, ...this.selected] : this.draws;
    const inView = (mesh: Object3D) => !mesh.frustumCulled || this.frustum.intersectsObject(mesh);
    for (const { root, layer, surface, billboard, beamAxis, displacedBounds, targets } of draws) {
      root.visible =
        showsLayer(view, layer) &&
        (!displacedBounds || this.frustum.intersectsSphere(displacedBounds));
      if (!root.visible) continue;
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
            surface.program.shader.sourceFile + ": cannot read writing attachment " + destination,
          );
        const visible = targets
          ? targets.some((mesh) => mesh.visible && inView(mesh))
          : inView(root);
        surface.material.visible = visible && this.surfaces.bind(surface);
        if (!targets) root.visible = surface.material.visible;
        if (!surface.material.visible) continue;
        programs.push(surface.program);
      } else root.visible = !feedback && this.surfaces.bind(surface);
    }
    const lights = this.scene.children.flatMap((light) => {
      if (!light.visible || !(light instanceof PointLight || light instanceof SpotLight)) return [];
      const { entity, world: owner } = light.userData;
      const priority =
        this.worlds.find((state) => state.world === owner)?.lamps.get(entity)?.priority ?? 0;
      const score =
        light.intensity / Math.max(1e-6, light.position.distanceToSquared(camera.position));
      return [
        {
          light,
          priority,
          score,
          entity: entity ?? light.id,
          domain: Number(owner !== this.app.world),
        },
      ];
    });
    lights.sort(
      (a, b) =>
        b.priority - a.priority || b.score - a.score || a.domain - b.domain || a.entity - b.entity,
    );
    const limit = quality === "low" ? 4 : quality === "medium" ? 8 : 16;
    for (const { light } of lights.slice(limit)) light.visible = false;
    this.selection.omittedLights = Math.max(0, lights.length - limit);
    this.activeTransparent?.hide();
    let transparent = this.transparent.get(key);
    if (!transparent)
      this.transparent.set(key, (transparent = new Instances(this.scene, this.ledger)));
    transparent.beginFrame(this.frame);
    transparent.transparent(draws, camera, this.app.world, this.originalOrder, inView);
    const spans: Drawable[] = [];
    transparent.finish(spans, (mesh) => this.countBatch(mesh));
    if (!gpu) this.atmosphereGL.bind(scene, view, fog);
    const focus = this.cutaways.sample(
      view,
      destination,
      this.projectionView,
      this.alpha,
      width,
      height,
      camera.coordinateSystem === WebGPUCoordinateSystem ? 0 : -1,
    );
    this.variants.apply(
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
      this.device.viewMaterial,
    );

    for (const [index, program] of programs.entries()) {
      const material = this.variants.programMaterial(program.material);
      if (material !== program.material) programs[index] = { ...program, material };
    }
    this.activeTransparent = transparent;
    return {
      scene,
      camera,
      programs,
      exposure: environment?.exposure ?? 1,
      filmic: environment?.toneMapping === "aces",
    };
  }

  private clearResources() {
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
      state.placements.clear();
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
    for (const geometry of this.geometry.values()) this.releaseGeometry(geometry);
    for (const tile of this.tiles.values()) this.releaseGeometry(tile);
    this.tiles.clear();
    this.geometry.clear();
    for (const target of this.modelIds.keys()) this.releaseShared({ target });
    this.trackedModels = new WeakMap();
    this.staged = new WeakSet();
    this.selected.length = 0;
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
