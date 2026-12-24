import type { AssetsApi, ModelDescriptor3D } from "@takten/assets";
import type { App } from "@takten/core";
import { Read, type EntityId, type ReadonlyCursor, type World } from "@takten/ecs";
import {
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
import { sampleTransform3D } from "@takten/transform";
import type { Texture } from "pixi.js";
import {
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
import type { SpatialDevice } from "./device";
import { hasShear, Instances, type Drawable } from "./instances";
import { createLight, setShadow, updateLight, type SpatialLight } from "./lights";
import { Surfaces, type SurfaceBinding } from "./materials";
import { SpatialMaterials, type SurfaceProgram, type ProgramBinding } from "./programs";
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
) {
  let found = false;
  const targets: Mesh[] | undefined = surface && "program" in surface ? [] : undefined;
  for (const { mesh, original } of actor.parts) {
    mesh.castShadow = data.castShadow;
    mesh.receiveShadow = data.receiveShadow;
    const replace = (material: Material) => {
      if (!surface || actor.model.slot(material) !== slot) return material;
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
    mesh.material = !surface
      ? original
      : Array.isArray(original)
        ? original.map(replace)
        : replace(original);
  }
  if (surface && !found) {
    throw new Error(
      `[render-pixi] entity ${entity} Surface3D.slot "${slot}" missing in model ${data.skin || data.source} scene "${data.scene}"`,
    );
  }
  return targets;
}

function bindWorld(world: World, scene: Scene, ledger?: PhysicalResourceLedger) {
  return {
    world,
    restore: world.restoreCount,
    primitives: world.query(Read(Primitive3D)),
    billboards: world.query(Read(Billboard3D)),
    models: world.query(Read(Model3D)),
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
  private readonly detachLoss?: () => void;
  private readonly frustum = new Frustum();
  private readonly projectionView = new Matrix4();
  private readonly worlds: WorldScene[] = [];
  private readonly draws: Drawable[] = [];
  private readonly surfaces: Surfaces;
  private readonly particles: ParticleDraws;
  private readonly geometry = new Map<Shape, BufferGeometry>();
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
  private uploadRemaining = 0;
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
  private stage(model: ModelInstance) {
    if (this.staged.has(model.resources)) return true;
    let geometry = 0;
    for (const resource of model.resources) {
      if (resource instanceof BufferGeometry) geometry += geometryByteLength(resource);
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
    for (const { actors } of this.worlds) {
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
          "createProgram" | "onContextLoss" | "bindModelTextures" | "uploadModelTexture"
        >
      > & {
        readonly renderer: { shadowMap: { enabled: boolean } };
      },
    private readonly textureOf: (handle: number) => Texture | undefined,
    private readonly visible: (entity: EntityId, of?: "presentation") => boolean,
    private readonly materials = new SpatialMaterials(app),
    private readonly ledger?: PhysicalResourceLedger,
    private readonly policy: ResidencyPolicy = defaultResidency,
  ) {
    this.epoch = app.timelineEpoch;
    this.surfaces = new Surfaces(device, textureOf, ledger);
    this.particles = new ParticleDraws(
      this.scene,
      this.surfaces,
      (kind) => this.geometryFor(kind),
      (mesh) => this.countBatch(mesh),
    );
    if (app.components.has(Primitive3D.name))
      this.worlds.push(bindWorld(app.world, this.scene, ledger));
    if (app.hasPresentation && app.presentationComponents.has(Primitive3D.name))
      this.worlds.push(bindWorld(app.presentation, this.scene, ledger));
    this.detachLoss = device.onContextLoss?.(() => {
      this.clearResources();
    });
  }

  observeFallbacks() {
    const restore = this.worlds.map((state) => state.instances.observeFallbacks());
    if (this.activeTransparent) restore.push(this.activeTransparent.observeFallbacks());
    return () => {
      for (const reset of restore.reverse()) reset();
    };
  }

  batchStats(): BatchStats[] {
    const result: BatchStats[] = [];
    for (const state of this.worlds) state.instances.report(result);
    this.activeTransparent?.report(result);
    return result;
  }

  beginFrame(alpha: number, views?: readonly View3D[]): void {
    this.frame++;
    this.uploadRemaining = views ? this.policy.uploadBytesPerFrame : Infinity;
    this.deferredLayers.clear();
    for (const [mesh, order] of this.originalOrder) mesh.renderOrder = order;
    this.originalOrder.clear();
    this.activeTransparent?.hide();
    this.activeTransparent = undefined;
    for (const state of this.worlds) {
      if (state.restore === state.world.restoreCount && this.epoch === this.app.timelineEpoch)
        continue;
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
      camera.dispose();
      this.cameras.delete(key);
      this.transparent.get(key)?.dispose();
      this.transparent.delete(key);
    }
    this.usedCameras.clear();
    this.draws.length = 0;
    for (const state of this.worlds) this.sync(state, alpha, views);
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
    const overrides = this.materials.current(world);
    const programOf = (entity: EntityId): ProgramBinding | undefined => {
      const sample = overrides?.get(entity);
      return sample ? this.surfaces.program(sample) : undefined;
    };
    instances.beginFrame(this.frame);
    const of = world === this.app.world ? undefined : "presentation";
    const shown = (entity: EntityId) => this.visible(entity, of);
    const seen = new Set<EntityId>();
    const meshFor = (
      entity: EntityId,
      kind: Shape,
      surface: SurfaceBinding | ProgramBinding,
      cast: boolean,
      receive: boolean,
      transform: Affine3D,
    ) => {
      const geometry = this.geometryFor(kind);
      let mesh = meshes.get(entity);
      if (!mesh) {
        mesh = new Mesh(geometry, surface.material);
        mesh.userData = { world, entity };
        meshes.set(entity, mesh);
        this.scene.add(mesh);
      }
      seen.add(entity);
      mesh.geometry = geometry;
      mesh.material = surface.material;
      mesh.castShadow = cast;
      mesh.receiveShadow = receive;
      place(mesh, transform);
      mesh.frustumCulled = !hasShear(mesh.matrixWorld);
      return mesh;
    };
    const surfaceOf = (entity: EntityId, plane = false) =>
      world.has(entity, Surface3D)
        ? world.read(entity, Surface3D, (data) => this.surfaces.surface(data, plane))
        : undefined;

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
      instances.add(entity, { root, layer: data.layer, surface }, root, this.draws);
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
        (world.has(entity, Surface3D)
          ? world.read(entity, Surface3D, (tint) => this.surfaces.billboard(data.texture, tint))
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
      const actor = this.acquireActor(previous, data.skin || data.source, data.scene);
      if (!actor) {
        this.missingModel = true;
        return;
      }
      if (actor !== previous) {
        this.addToScene(actor, world, entity);
        actors.set(entity, actor);
      }
      seen.add(entity);
      if (!this.stage(actor.model)) {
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
      instances.add(entity, { root, layer: data.layer, surface, targets }, single, this.draws);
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
    instances.finish(this.draws, (mesh) => this.countBatch(mesh), this.surfaces);
    seen.clear();

    state.lights.each((entity, data) => {
      if (!shown(entity)) return;
      let lamp = lamps.get(entity);
      if (!lamp || lamp.kind !== data.kind) {
        if (lamp) remove(lamp.light);
        const light = createLight(data.kind);
        light.userData = { world, entity };
        this.scene.add(light);
        lamp = { kind: data.kind, light, layer: data.layer, castShadow: data.castShadow };
        lamps.set(entity, lamp);
      }
      seen.add(entity);
      lamp.layer = data.layer;
      lamp.castShadow = data.castShadow;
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

  *reads(view: View3D): Iterable<number> {
    const image = this.environment(view)?.image;
    if (image && this.tracked(image)) yield image;
    for (const { layer, surface } of this.draws) {
      if (!surface || !showsLayer(view, layer)) continue;
      for (const handle of surface.handles) if (this.tracked(handle)) yield handle;
    }
  }

  materialReader(view: View3D, handle: number) {
    for (const { surface, layer } of this.draws) {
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

  prepareView(view: View3D, destination?: number) {
    const world = worldOfCamera(view, this.app.world);
    const environment = this.environment(view);
    const { scene } = this;
    const key = `${world === this.app.world ? "game" : "presentation"}/${view.camera}/${view.seat ?? 0}/${destination ?? "canvas"}`;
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
    const quality = this.app.get(Render).quality;
    let shadows = false;
    for (const { lamps } of this.worlds) {
      for (const { light, layer, castShadow } of lamps.values()) {
        light.visible = showsLayer(view, layer);
        if (setShadow(light, castShadow && (environment?.shadows ?? true), quality)) shadows = true;
      }
    }
    this.device.renderer.shadowMap.enabled = shadows;
    this.surfaces.beginView();
    const programs: SurfaceProgram[] = [];
    this.frustum.setFromProjectionMatrix(
      this.projectionView.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
      camera.coordinateSystem,
    );
    const inView = (mesh: Object3D) => !mesh.frustumCulled || this.frustum.intersectsObject(mesh);
    for (const { root, layer, surface, billboard, beamAxis, displacedBounds, targets } of this
      .draws) {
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
        const visible = targets
          ? targets.some((mesh) => mesh.visible && inView(mesh))
          : inView(root);
        const handle = surface.handles[0];
        const image = handle && visible && !feedback ? this.textureOf(handle) : undefined;
        surface.material.visible = visible && !feedback && (!handle || !!image);
        if (!targets) root.visible = surface.material.visible;
        if (!surface.material.visible) continue;
        surface.program.update(surface.values, image && this.device.sample(image));
        programs.push(surface.program);
      } else root.visible = !feedback && this.surfaces.bind(surface);
    }
    this.activeTransparent?.hide();
    let transparent = this.transparent.get(key);
    if (!transparent)
      this.transparent.set(key, (transparent = new Instances(this.scene, this.ledger)));
    transparent.beginFrame(this.frame);
    transparent.transparent(this.draws, camera, this.app.world, this.originalOrder, inView);
    transparent.finish(undefined, (mesh) => this.countBatch(mesh));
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
    for (const batch of this.transparent.values()) batch.dispose();
    this.transparent.clear();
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
    for (const geometry of this.geometry.values()) {
      const id = this.geometryIds.get(geometry);
      if (id !== undefined) {
        this.geometryIds.delete(geometry);
        this.ledger?.release(id);
      }
      geometry.dispose();
    }
    this.geometry.clear();
    for (const target of this.modelIds.keys()) this.releaseShared({ target });
    this.trackedModels = new WeakMap();
    this.staged = new WeakSet();
    this.scene.environment = null;
  }

  dispose(): void {
    this.detachLoss?.();
    this.clearResources();
    this.worlds.length = 0;
    this.scene.dispose();
  }
}
