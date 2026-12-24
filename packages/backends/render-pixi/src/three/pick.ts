import type { App } from "@takten/core";
import { entitySlot, type EntityId, type World } from "@takten/ecs";
import {
  Render,
  worldOfCamera,
  type SpatialPick,
  type View,
  type View3D,
  type TargetView,
} from "@takten/render";
import {
  Bone,
  Frustum,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshLambertMaterial,
  NoBlending,
  Scene,
  Skeleton,
  SkinnedMesh,
  WebGLRenderer,
  WebGLRenderTarget,
  type Material,
  type BufferGeometry,
  type OrthographicCamera,
  type PerspectiveCamera,
  type Texture,
} from "three";

import { installCut, cutSample, type CoverageSample } from "./cutaway";
import type { SpatialDevice } from "./device";

type Camera = OrthographicCamera | PerspectiveCamera;
interface Source {
  retain(): () => void;
  current(): boolean;
}
interface Owner {
  world: World;
  entity: EntityId;
  modelInstance?: Source;
  entities?: EntityId[];
}

type Coverage = Pick<
  Material,
  | "side"
  | "vertexColors"
  | "opacity"
  | "depthTest"
  | "depthFunc"
  | "depthWrite"
  | "transparent"
  | "alphaTest"
  | "visible"
> & { map?: Texture | null; alphaMap?: Texture | null; cut?: CoverageSample };

export function idMaterial(original: Coverage, id: number) {
  const material = new MeshLambertMaterial({
    color: 0,
    map: original.map ?? null,
    alphaMap: original.alphaMap ?? null,
    side: original.side,
    vertexColors: original.vertexColors,
    opacity: original.opacity,
    depthTest: original.depthTest,
    depthFunc: original.depthFunc,
    depthWrite: original.depthWrite,
    transparent: original.transparent,
    blending: NoBlending,
    toneMapped: false,
    fog: false,
    alphaTest: original.alphaTest || (original.transparent ? 1e-7 : 0),
  });
  material.visible = original.visible;
  material.emissive.setRGB((id >> 16) / 255, ((id >> 8) & 255) / 255, (id & 255) / 255);
  return material;
}

interface Draw {
  owner: Owner;
  id: number;
  geometry: BufferGeometry;
  renderOrder: number;
  material: Coverage | Coverage[];
  matrix: Matrix4;
  instances?: Float32Array;
  coverage?: Float32Array;
  morph?: number[];
  skin?: {
    joints: Matrix4[];
    inverses: Matrix4[];
    bindMode: SkinnedMesh["bindMode"];
    bindMatrix: Matrix4;
  };
}

/** Keep sampled data only. The one-pixel scene and all ID resources are demand driven. */
function sample(device: SpatialDevice, scene: Scene, camera: Camera) {
  const draws: Draw[] = [];
  const sources = new Set<Source>();
  const releases: (() => void)[] = [];
  const materials = new Map<Material, Coverage>();
  const textures = new Set<Texture>();
  function coverage(
    material: Material & { map?: Texture | null; alphaMap?: Texture | null },
  ): Coverage {
    const prior = materials.get(material);
    if (prior) return prior;
    const {
      side,
      vertexColors,
      opacity,
      depthTest,
      depthFunc,
      depthWrite,
      transparent,
      alphaTest,
      visible,
    } = material;
    const masked = transparent || alphaTest > 0 || !!material.userData.instanceCoverage;
    const map = masked ? (material.map ?? null) : null;
    const alphaMap = masked ? (material.alphaMap ?? null) : null;
    if (map) textures.add(map);
    if (alphaMap) textures.add(alphaMap);
    const cut = cutSample.get(material);
    const result = {
      cut: cut && {
        projection: cut.projection.clone(),
        circle: cut.circle.clone(),
        raster: cut.raster.clone(),
        edge: cut.edge.clone(),
      },
      side,
      vertexColors,
      opacity,
      depthTest,
      depthFunc,
      depthWrite,
      transparent,
      alphaTest,
      visible,
      map,
      alphaMap,
    };
    materials.set(material, result);
    return result;
  }
  const frustum = new Frustum().setFromProjectionMatrix(
    new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
    camera.coordinateSystem,
    camera.reversedDepth,
  );
  // SpatialScene owns the direct children. Imported glTF extras on descendants are arbitrary data.
  for (const root of scene.children) {
    if (!root.userData.world) continue;
    const owner = root.userData as Owner;
    root.traverseVisible((mesh) => {
      if (!(mesh instanceof Mesh) || !mesh.layers.test(camera.layers)) return;
      if (mesh.frustumCulled && !frustum.intersectsObject(mesh)) return;
      if (owner.modelInstance) sources.add(owner.modelInstance);
      const draw: Draw = {
        owner: owner.entities ? { ...owner, entities: owner.entities.slice() } : { ...owner },
        id: mesh.id,
        geometry: owner.entities ? mesh.userData.sourceGeometry : mesh.geometry,
        renderOrder: mesh.renderOrder,
        material: Array.isArray(mesh.material)
          ? mesh.material.map(coverage)
          : coverage(mesh.material),
        matrix: mesh.matrixWorld.clone(),
      };
      if (mesh.morphTargetInfluences) draw.morph = mesh.morphTargetInfluences.slice();
      if (mesh instanceof SkinnedMesh) {
        draw.skin = {
          joints: mesh.skeleton.bones.map((bone) => bone.matrixWorld.clone()),
          inverses: mesh.skeleton.boneInverses,
          bindMode: mesh.bindMode,
          bindMatrix: mesh.bindMatrix.clone(),
        };
      }
      if (mesh instanceof InstancedMesh) {
        const attribute = mesh.geometry.getAttribute("tkCoverage");
        if (attribute)
          draw.coverage = new Float32Array(attribute.array.subarray(0, 2 * mesh.count));
        draw.instances = new Float32Array(mesh.instanceMatrix.array.subarray(0, 16 * mesh.count));
      }
      draws.push(draw);
    });
  }
  const sampledCamera = camera.clone();
  for (const source of sources) releases.push(source.retain());
  for (const texture of textures) {
    const release = device.retainCoverage(texture);
    if (release) releases.push(release);
  }
  return { draws, sources, camera: sampledCamera, references: 1, releases };
}

interface Picture extends ReturnType<typeof sample> {
  view: View3D;
  width: number;
  height: number;
  destination: number | undefined;
}

function release(picture: ReturnType<typeof sample>) {
  if (--picture.references) return;
  picture.camera.dispose();
  for (const unpin of picture.releases) unpin();
}

function buildSelection(picture: ReturnType<typeof sample>, game: World, device: SpatialDevice) {
  const scene = new Scene();
  const identities = new Map<number, Owner>();
  const materials: Material[] = [];
  const skeletons: Skeleton[] = [];
  // The renderer breaks equal transparent depths by object ID. Create proxies in that same order.
  const ordered = picture.draws.slice().sort((a, b) => a.id - b.id);
  for (const {
    owner,
    geometry,
    renderOrder,
    material,
    matrix,
    instances,
    coverage: perInstance,
    morph,
    skin: binding,
  } of ordered) {
    const count = instances ? instances.length / 16 : 1;
    for (let i = 0; i < count; i++) {
      const entity = owner.entities?.[i] ?? owner.entity;
      const id = ((owner.world === game ? 1 : 2) << 16) | entitySlot(entity);
      identities.set(id, { world: owner.world, entity });
      const variant = (original: Coverage) => {
        const result = idMaterial(
          perInstance
            ? { ...original, opacity: perInstance[2 * i]!, alphaTest: perInstance[2 * i + 1]! }
            : original,
          id,
        );
        if (original.cut) {
          if (device.viewMaterial) {
            const masked = device.viewMaterial(result, { cut: original.cut });
            materials.push(masked);
            result.dispose();
            return masked;
          }
          installCut(result, original.cut);
        }
        materials.push(result);
        return result;
      };
      const coverage = Array.isArray(material) ? material.map(variant) : variant(material);
      let proxy: Mesh;
      if (binding) {
        const skin = new SkinnedMesh(geometry, coverage);
        const bones = binding.joints.map((world) => {
          const bone = new Bone();
          bone.matrixWorld.copy(world);
          return bone;
        });
        const skeleton = new Skeleton(bones, binding.inverses);
        skeletons.push(skeleton);
        skin.bindMode = binding.bindMode;
        skin.bind(skeleton, binding.bindMatrix);
        proxy = skin;
      } else {
        proxy = new Mesh(geometry, coverage);
      }
      if (morph) proxy.morphTargetInfluences = morph;
      proxy.renderOrder = renderOrder;
      proxy.matrixAutoUpdate = false;
      proxy.matrix.copy(matrix);
      if (instances) proxy.matrix.multiply(new Matrix4().fromArray(instances, i * 16));
      proxy.frustumCulled = false;
      scene.add(proxy);
    }
  }
  return {
    scene,
    identities,
    dispose(keepMaterials = false) {
      for (const skeleton of skeletons) skeleton.dispose();
      if (!keepMaterials) for (const material of materials) material.dispose();
      for (const proxy of scene.children) proxy.dispose();
      scene.clear();
      scene.dispose();
    },
    releaseMaterials() {
      for (const material of materials) material.dispose();
    },
  };
}

function drawId(device: SpatialDevice, scene: Scene, camera: Camera, target: WebGLRenderTarget) {
  const { renderer } = device;
  renderer.setRenderTarget(target);
  renderer.setClearColor(0, 0);
  renderer.clear();
  renderer.render(scene, camera);
}

/** Compile the same coverage and deformation paths as a real request, without a readback. */
export function prepareIds(
  device: SpatialDevice,
  scene: Scene,
  camera: Camera,
  game: World,
  pin?: (release: () => void) => void,
) {
  const picture = sample(device, scene, camera);
  const selection = buildSelection(picture, game, device);
  const target = new WebGLRenderTarget(1, 1);
  let retained = false;
  try {
    device.enter();
    try {
      drawId(device, selection.scene, picture.camera, target);
    } finally {
      device.leave();
    }
    if (pin) {
      pin(selection.releaseMaterials);
      retained = true;
    }
  } finally {
    target.dispose();
    selection.dispose(retained);
    release(picture);
  }
}

export function readId(
  device: SpatialDevice,
  scene: Scene,
  camera: Camera,
  target: WebGLRenderTarget,
) {
  const { renderer } = device;
  device.enter();
  try {
    drawId(device, scene, camera, target);
    return renderer instanceof WebGLRenderer
      ? renderer.readRenderTargetPixelsAsync(target, 0, 0, 1, 1, new Uint8Array(4))
      : renderer.readRenderTargetPixelsAsync(target, 0, 0, 1, 1);
  } finally {
    device.leave();
  }
}

interface Display {
  picture: Picture;
  intent: number;
  reading: boolean;
  queued?: (proceed: boolean) => void;
}

function supersede(display: Display) {
  display.queued?.(false);
  delete display.queued;
  return ++display.intent;
}

export class SpatialPicker {
  private readonly displays = new Set<Display>();
  private readonly pending: Picture[] = [];

  constructor(
    private readonly app: App,
    private readonly device: SpatialDevice,
    private readonly timelineCurrent: () => boolean,
  ) {}

  private matches(display: Display, view: View3D) {
    const prior = display.picture.view;
    return (
      prior.camera === view.camera &&
      prior.cameraWorld === view.cameraWorld &&
      prior.seat === view.seat
    );
  }

  retain(views: readonly View[], targets: readonly TargetView[]) {
    for (const display of this.displays) {
      const { destination } = display.picture;
      const matches = (view: View) => view.kind === "3d" && this.matches(display, view);
      const retained =
        destination === undefined
          ? views.some(matches)
          : targets.some((target) => target.texture === destination && matches(target.view));
      if (!retained) {
        supersede(display);
        this.displays.delete(display);
        release(display.picture);
      }
    }
  }

  stage(
    view: View3D,
    scene: Scene,
    camera: Camera,
    width: number,
    height: number,
    destination?: number,
  ) {
    this.pending.push({
      view,
      width,
      height,
      destination,
      ...sample(this.device, scene, camera),
    });
  }

  /** Only publish after the destination's final composite succeeded. */
  commit() {
    for (const picture of this.pending) this.publish(picture);
    this.pending.length = 0;
  }

  discard() {
    for (const picture of this.pending) release(picture);
    this.pending.length = 0;
  }

  private publish(picture: Picture) {
    const { view, destination, width, height } = picture;
    for (const display of this.displays) {
      if (!this.matches(display, view) || display.picture.destination !== destination) continue;
      const prior = display.picture;
      if (destination !== undefined || prior.width !== width || prior.height !== height)
        supersede(display);
      display.picture = picture;
      release(prior);
      return;
    }
    this.displays.add({ picture, intent: 0, reading: false });
  }

  async pick(view: View3D, x: number, y: number): Promise<SpatialPick> {
    if (!this.device.available) return { kind: "unavailable", reason: "spatial device lost" };
    const candidates = Array.from(this.displays).filter((entry) => this.matches(entry, view));
    const display =
      candidates.length < 2
        ? candidates[0]
        : candidates.find(({ picture }) =>
            picture.destination === undefined
              ? this.app.get(Render).displayedViews.includes(view)
              : this.app.get(Render).displayedTarget(picture.destination) === view,
          );
    if (!display) return { kind: "unavailable", reason: "camera has no displayed sample" };
    const intent = supersede(display);
    const { picture } = display;
    const {
      width,
      height,
      view: { viewport },
    } = picture;
    const px = Math.floor(((x - viewport.x) * width) / viewport.width);
    const py = Math.floor(((y - viewport.y) * height) / viewport.height);
    if (!(px >= 0 && py >= 0 && px < width && py < height)) return { kind: "miss" };
    const renderer = this.device.renderer;
    const valid = () =>
      this.displays.has(display) &&
      display.intent === intent &&
      this.timelineCurrent() &&
      this.device.available &&
      this.device.renderer === renderer &&
      (!view.camera || worldOfCamera(view, this.app.world).isAlive(view.camera)) &&
      Array.from(picture.sources).every((source) => source.current());
    if (!valid()) return { kind: "stale" };
    picture.references++;
    // A burst owns at most one readback and the most recent waiting intent per camera.
    let acquired = !display.reading;
    try {
      if (!acquired) {
        acquired = await new Promise<boolean>((resolve) => {
          display.queued = resolve;
        });
        if (!acquired || !valid()) return { kind: "stale" };
      }
      display.reading = true;
      const camera = picture.camera.clone();
      camera.setViewOffset(width, height, px, py, 1, 1);
      // setViewOffset resets perspective aspect to the rounded raster dimensions.
      if ("aspect" in camera && "aspect" in picture.camera) {
        camera.aspect = picture.camera.aspect;
        camera.updateProjectionMatrix();
      }
      const selection = buildSelection(picture, this.app.world, this.device);
      const target = new WebGLRenderTarget(1, 1);
      let bytes;
      try {
        bytes = await readId(this.device, selection.scene, camera, target);
      } catch (cause) {
        // WebGPU can abort the pending buffer map before device.lost resolves.
        if (cause instanceof Error && cause.name === "AbortError") return { kind: "stale" };
        throw cause;
      } finally {
        target.dispose();
        camera.dispose();
        selection.dispose();
      }
      if (!valid()) return { kind: "stale" };
      const id = (bytes[0]! << 16) | (bytes[1]! << 8) | bytes[2]!;
      if (!id) return { kind: "miss" };
      const owner = selection.identities.get(id);
      if (!owner) return { kind: "unavailable", reason: "unrecognized spatial ID " + id };
      return owner.world.isAlive(owner.entity) ? { kind: "hit", ...owner } : { kind: "stale" };
    } catch (cause) {
      return valid()
        ? { kind: "unavailable", reason: "camera " + view.camera + " selection: " + String(cause) }
        : { kind: "stale" };
    } finally {
      release(picture);
      if (acquired) {
        const next = display.queued;
        delete display.queued;
        display.reading = !!next;
        next?.(true);
      }
    }
  }

  invalidateTarget(destination: number) {
    for (const display of this.displays) {
      if (display.picture.destination !== destination) continue;
      supersede(display);
      this.displays.delete(display);
      release(display.picture);
    }
  }

  invalidate() {
    this.discard();
    for (const display of this.displays) {
      supersede(display);
      release(display.picture);
    }
    this.displays.clear();
  }

  dispose() {
    this.invalidate();
  }
}
