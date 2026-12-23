import type { AssetsApi } from "@takten/assets";
import type { App } from "@takten/core";
import { Read, type EntityId, type ReadonlyCursor, type World } from "@takten/ecs";
import {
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
  type View3D,
} from "@takten/render";
import { sampleTransform3D } from "@takten/transform";
import type { Texture } from "pixi.js";
import {
  BoxGeometry,
  CylinderGeometry,
  Group,
  InstancedMesh,
  Mesh,
  OrthographicCamera,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  SkinnedMesh,
  SphereGeometry,
  type BufferGeometry,
  type Camera,
  type Material,
  type Object3D,
} from "three";
import type { SpatialDevice } from "./device";
import { hasShear, Instances, type Drawable } from "./instances";
import { createLight, setShadow, updateLight, type SpatialLight } from "./lights";
import { Surfaces, type SurfaceBinding } from "./materials";
import { measureScene } from "./measure";
import { modelInstance, type ModelInstance } from "./models";

type Primitive = ReadonlyCursor<typeof Primitive3D.schema>;
type Shape = Primitive["kind"];
type Lamp = {
  readonly kind: ReadonlyCursor<typeof Light3D.schema>["kind"];
  readonly light: SpatialLight;
  layer: number;
  castShadow: boolean;
};

interface Actor {
  readonly source: number;
  readonly scene: string;
  readonly model: ModelInstance;
  readonly root: Group;
  readonly parts: { mesh: Mesh; original: Material | Material[] }[];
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
  return { source, scene, model, root, parts };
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
  surface: SurfaceBinding | undefined,
): void {
  let found = false;
  for (const { mesh, original } of actor.parts) {
    mesh.castShadow = data.castShadow;
    mesh.receiveShadow = data.receiveShadow;
    const replace = (material: Material) => {
      if (!surface || actor.model.slot(material) !== slot) return material;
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
      `[render-pixi] entity ${entity} Surface3D.slot "${slot}" missing in model ${data.source} scene "${data.scene}"`,
    );
  }
}

function bindWorld(world: World, scene: Scene) {
  return {
    world,
    primitives: world.query(Read(Primitive3D)),
    billboards: world.query(Read(Billboard3D)),
    models: world.query(Read(Model3D)),
    lights: world.query(Read(Light3D)),
    meshes: new Map<EntityId, Mesh>(),
    actors: new Map<EntityId, Actor>(),
    lamps: new Map<EntityId, Lamp>(),
    instances: new Instances(scene, world),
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
  private readonly worlds: WorldScene[] = [];
  private readonly draws: Drawable[] = [];
  private readonly surfaces: Surfaces;
  private readonly geometry = new Map<Shape, BufferGeometry>();
  private readonly cameras = new Map<string, ViewCamera>();
  private readonly usedCameras = new Set<string>();
  private instances = 0;
  private posedModels = 0;
  private paletteUploads = 0;
  private paletteUploadBytes = 0;
  private sampledChannels = 0;
  private missingModel = false;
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

  measure() {
    return {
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

  constructor(
    private readonly app: App,
    private readonly assets: AssetsApi,
    private readonly device: Pick<SpatialDevice, "sample"> & {
      readonly renderer: { shadowMap: { enabled: boolean } };
    },
    private readonly textureOf: (handle: number) => Texture | undefined,
    private readonly visible: (entity: EntityId, of?: "presentation") => boolean,
  ) {
    this.surfaces = new Surfaces(device, textureOf);
    if (app.components.has(Primitive3D.name)) this.worlds.push(bindWorld(app.world, this.scene));
    if (app.hasPresentation && app.presentationComponents.has(Primitive3D.name))
      this.worlds.push(bindWorld(app.presentation, this.scene));
  }

  beginFrame(alpha: number): void {
    this.instances = 0;
    this.posedModels = this.sampledChannels = 0;
    this.paletteUploads = this.paletteUploadBytes = 0;
    this.missingModel = false;
    for (const [key, camera] of this.cameras) {
      if (this.usedCameras.has(key)) continue;
      camera.dispose();
      this.cameras.delete(key);
    }
    this.usedCameras.clear();
    this.draws.length = 0;
    for (const state of this.worlds) this.sync(state, alpha);
    this.surfaces.endFrame();
  }

  private sync(state: WorldScene, alpha: number): void {
    const { world, lamps, actors, meshes, instances } = state;
    instances.beginFrame();
    const of = world === this.app.world ? undefined : "presentation";
    const shown = (entity: EntityId) => this.visible(entity, of);
    const seen = new Set<EntityId>();
    const meshFor = (
      entity: EntityId,
      kind: Shape,
      surface: SurfaceBinding,
      cast: boolean,
      receive: boolean,
      transform: Affine3D,
    ) => {
      let geometry = this.geometry.get(kind);
      if (!geometry) {
        geometry = createGeometry(kind);
        this.geometry.set(kind, geometry);
      }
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
      const surface = surfaceOf(entity, data.kind === "plane") ?? this.surfaces.surface();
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
      const surface = world.has(entity, Surface3D)
        ? world.read(entity, Surface3D, (tint) => this.surfaces.billboard(data.texture, tint))
        : this.surfaces.billboard(data.texture);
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
      if (!data.visible || !data.source || !shown(entity)) return;
      const transform = sampleDrawable3D(world, entity, alpha);
      if (!transform) return;
      let actor = actors.get(entity);
      if (
        !actor ||
        actor.source !== data.source ||
        actor.scene !== data.scene ||
        !actor.model.current()
      ) {
        const model = modelInstance(this.assets, data.source, data.scene);
        if (!model) {
          this.missingModel = true;
          return;
        }
        if (actor) releaseActor(actor);
        actor = createActor(model, data.source, data.scene);
        for (const { mesh } of actor.parts) {
          if (mesh instanceof InstancedMesh) this.countBatch(mesh);
          if (mesh instanceof SkinnedMesh) {
            const skeleton = mesh.skeleton;
            if (!skeleton.boneTexture) skeleton.computeBoneTexture();
            skeleton.boneTexture!.onUpdate = () => {
              this.paletteUploads++;
              this.paletteUploadBytes += skeleton.boneMatrices!.byteLength;
            };
          }
        }
        actor.root.userData = { world, entity, modelInstance: model };
        this.scene.add(actor.root);
        actors.set(entity, actor);
      }
      seen.add(entity);
      const { root, model, parts } = actor;
      const controlled = sampleModelPose3D(world, entity, alpha);
      const pose =
        controlled ?? sampleModelAnimation3D(this.app, world, entity, alpha, model.durationOf);
      if (controlled) {
        this.posedModels++;
        this.sampledChannels += controlled.sampledChannels;
      }
      model.sample(pose);
      const surface = surfaceOf(entity);
      updateActor(
        actor,
        entity,
        data,
        surface ? world.getField(entity, Surface3D, "slot") : "",
        surface,
      );
      place(root, transform);
      for (const { mesh } of parts) {
        mesh.frustumCulled = !(
          mesh instanceof SkinnedMesh ||
          mesh.morphTargetInfluences ||
          hasShear(mesh.matrixWorld)
        );
      }
      const single = !pose && parts.length === 1 ? parts[0]!.mesh : undefined;
      instances.add(entity, { root, layer: data.layer, surface }, single, this.draws);
    });
    for (const [entity, actor] of actors) {
      if (seen.has(entity)) continue;
      releaseActor(actor);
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

  prepareView(view: View3D, destination?: number) {
    const world = worldOfCamera(view, this.app.world);
    const environment = this.environment(view);
    const { scene } = this;
    const key = `${world === this.app.world ? "game" : "presentation"}/${view.camera}/${destination ?? "canvas"}`;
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
    for (const { root, layer, surface, billboard } of this.draws) {
      root.visible =
        showsLayer(view, layer) &&
        (!surface ||
          (!(destination && surface.handles.includes(destination)) && this.surfaces.bind(surface)));
      if (!root.visible || !billboard) continue;
      root.scale.set(billboard.width, billboard.height, 1);
      root.matrix.compose(root.position, camera.quaternion, root.scale);
      root.updateMatrixWorld(true);
    }
    return {
      scene,
      camera,
      exposure: environment?.exposure ?? 1,
      filmic: environment?.toneMapping === "aces",
    };
  }

  dispose(): void {
    for (const { meshes, actors, lamps, instances } of this.worlds) {
      instances.dispose();
      for (const mesh of meshes.values()) remove(mesh);
      for (const actor of actors.values()) releaseActor(actor);
      for (const { light } of lamps.values()) remove(light);
    }
    this.worlds.length = 0;
    for (const camera of this.cameras.values()) camera.dispose();
    this.cameras.clear();
    this.draws.length = 0;
    this.surfaces.dispose();
    for (const geometry of this.geometry.values()) geometry.dispose();
    this.geometry.clear();
    this.scene.dispose();
  }
}
