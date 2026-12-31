import type { App } from "@takten/core";
import { entitySlot, type EntityId, type World } from "@takten/ecs";
import {
  Render,
  SpatialMaterialBuffer,
  worldOfCamera,
  type SpatialPick,
  type View,
  type View3D,
  type TargetView,
} from "@takten/render";
import {
  Bone,
  BufferGeometry,
  Frustum,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshLambertMaterial,
  NoBlending,
  Scene,
  Skeleton,
  SkinnedMesh,
  Vector2,
  Vector3,
  Vector4,
  WebGLRenderer,
  WebGLRenderTarget,
  type Material,
  type OrthographicCamera,
  type PerspectiveCamera,
  type Texture,
  type TypedArray,
} from "three";

import { installCut, cutSample, type CoverageSample } from "./cutaway";
import type { SpatialDevice } from "./device";
import { cloneSpatialCamera, spatialDepthTexture } from "./depth";
import { installMaskGL } from "./maskGL";
import { surfaceBindings, type ProgramBinding } from "./programs";
import { installCoverage } from "./viewMaterials";
import { geometryGL } from "./visibilityGL";
import { boneTexture, crowds, skinAttributes, type CrowdBinding } from "./crowd";
import { installCrowdGL } from "./crowdGL";
import { geometryBatches } from "./geometryBatch";
import { retainTerrain } from "./terrain";
import {
  bendTexture,
  landscapeSamples,
  type FoliageBinding,
  type LandscapeInputs,
} from "./landscape";
import { installLandscapeGL } from "./landscapeGL";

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
  | "alphaHash"
  | "forceSinglePass"
  | "polygonOffset"
  | "polygonOffsetFactor"
  | "polygonOffsetUnits"
  | "visible"
> & {
  program?: Pick<
    ProgramBinding,
    "values" | "sampling" | "map" | "detail" | "layers" | "imported"
  > & {
    shader: ProgramBinding["program"]["shader"];
    vertexColors: boolean;
    tint: Vector4;
    horizon?: Vector2;
  };
  map?: Texture | null;
  alphaMap?: Texture | null;
  cut?: CoverageSample;
  foliage?: Omit<FoliageBinding, "field">;
  detail?: number;
};

const transparentCutoff = 1e-7;

function coverageState(original: Coverage) {
  return {
    side: original.side,
    forceSinglePass: original.forceSinglePass,
    polygonOffset: original.polygonOffset,
    polygonOffsetFactor: original.polygonOffsetFactor,
    polygonOffsetUnits: original.polygonOffsetUnits,
    depthTest: original.depthTest,
    depthFunc: original.depthFunc,
    depthWrite: original.depthWrite,
    transparent: original.transparent,
    blending: NoBlending,
    toneMapped: false,
    fog: false,
    alphaHash: original.alphaHash,
    alphaTest: original.alphaTest || (original.transparent ? transparentCutoff : 0),
    visible: original.visible,
  } as const;
}

export function idMaterial(original: Coverage, id: number) {
  const material = new MeshLambertMaterial({
    color: 0,
    map: original.map ?? null,
    alphaMap: original.alphaMap ?? null,
    vertexColors: original.vertexColors,
    opacity: original.opacity,
    ...coverageState(original),
  });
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
  instances?: {
    offset: number;
    count: number;
    coverage?: number;
    palette?:
      | { offset: number; rows: number; vertex: import("./vertexAnimation").VertexImage }
      | { offset: number; width: number; half: boolean; rows: number; vertex?: undefined };
  };
  morph?: number[];
  skin?: {
    joints: Matrix4[];
    inverses: Matrix4[];
    bindMode: SkinnedMesh["bindMode"];
    bindMatrix: Matrix4;
  };
}

// Only numeric data survives a picture. Leave resource ownership with the picture itself.
class PickStorage {
  readonly programs: {
    shader: ProgramBinding["program"]["shader"];
    values: SpatialMaterialBuffer;
  }[] = [];
  readonly tints: Vector4[] = [];
  readonly horizons: Vector2[] = [];
  readonly frustum = new Frustum();
  readonly projection = new Matrix4();
  readonly matrices: Matrix4[] = [];
  readonly joints: Matrix4[][] = [];
  readonly masks: CoverageSample[] = [];
  readonly entities: EntityId[][] = [];
  readonly morphs: number[][] = [];
  instances = new Float32Array(0);
  bend?: Uint8Array;
}

function copyNumbers<T extends number>(source: T[], target: T[]) {
  target.length = source.length;
  for (let i = 0; i < source.length; i++) target[i] = source[i]!;
  return target;
}

/** Keep sampled data only. The one-pixel scene and all ID resources are demand driven. */
function sample(device: SpatialDevice, scene: Scene, camera: Camera, storage = new PickStorage()) {
  let allocations = 0;
  let matrices = 0,
    skeletons = 0,
    masks = 0,
    batches = 0,
    programs = 0,
    horizons = 0,
    morphs = 0,
    used = 0;
  const matrix = (source: Matrix4) => {
    if (matrices === storage.matrices.length) {
      storage.matrices.push(new Matrix4());
      allocations++;
    }
    return storage.matrices[matrices++]!.copy(source);
  };
  function copyInstances(source: TypedArray, length: number) {
    const start = used;
    used += length;
    if (used > storage.instances.length) {
      const expanded = new Float32Array(Math.max(used, storage.instances.length * 2));
      expanded.set(storage.instances);
      storage.instances = expanded;
      allocations++;
    }
    if (source.length === length) storage.instances.set(source, start);
    else for (let i = 0; i < length; i++) storage.instances[start + i] = source[i]!;
    return start;
  }
  const draws: Draw[] = [];
  let fullRaster = false;
  const sources = new Set<Source>();
  const releases: (() => void)[] = [];
  const materials = new Map<Material, Coverage>();
  let fieldCopied = false;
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
      alphaHash,
      forceSinglePass,
      polygonOffset,
      polygonOffsetFactor,
      polygonOffsetUnits,
      visible,
    } = material;
    fullRaster ||= alphaHash;
    const masked =
      transparent || alphaHash || alphaTest > 0 || !!material.userData.instanceCoverage;
    const landscape = landscapeSamples.get(material);
    const plant = landscape?.foliage;
    const map = masked || plant ? (material.map ?? null) : null;
    const alphaMap = masked ? (material.alphaMap ?? null) : null;
    if (map) textures.add(map);
    if (alphaMap) textures.add(alphaMap);
    const binding = surfaceBindings.get(material);
    let program: Coverage["program"];
    if (binding && visible) {
      const { shader, vertexColors, tint, horizon } = binding.program;
      if (
        !shader.spatial.color &&
        !shader.spatial.depth &&
        (masked || shader.spatial.discards !== false)
      ) {
        fullRaster ||= shader.spatial.viewDependent !== false;
        if (binding.map) textures.add(binding.map);
        if (binding.detail) textures.add(binding.detail);
        if (binding.layers) textures.add(binding.layers);
        let snapshot = storage.programs[programs];
        if (snapshot?.shader !== shader) {
          snapshot = { shader, values: new SpatialMaterialBuffer(shader) };
          storage.programs[programs] = snapshot;
          allocations++;
        }
        program = {
          shader,
          vertexColors,
          tint: (storage.tints[programs++] ??= new Vector4()).copy(tint),
          horizon: horizon && (storage.horizons[horizons++] ??= new Vector2()).copy(horizon),
          values: snapshot.values.copy(binding.values),
          map: binding.map,
          detail: binding.detail,
          layers: binding.layers,
          sampling: binding.sampling,
          imported: binding.imported,
        };
      }
    }
    const source = cutSample.get(material);
    let cut: CoverageSample | undefined;
    if (source) {
      cut = storage.masks[masks++] ??= {
        projection: new Matrix4(),
        circle: new Vector4(),
        raster: new Vector4(),
        edge: new Vector4(),
      };
      cut.projection.copy(source.projection);
      cut.circle.copy(source.circle);
      cut.raster.copy(source.raster);
      cut.edge.copy(source.edge);
    }
    let foliage: Coverage["foliage"];
    if (plant) {
      if (!fieldCopied) {
        const bytes = plant.field.image.data as Uint8Array;
        if (storage.bend?.length !== bytes.length) {
          storage.bend = new Uint8Array(bytes.length);
          allocations++;
        }
        storage.bend.set(bytes);
        fieldCopied = true;
      }
      foliage = {
        wind: plant.wind.clone(),
        eye: plant.eye.clone(),
        origin: plant.origin.clone(),
        motion: plant.motion,
        mask: plant.mask,
        heights: plant.heights,
      };
    }
    const result = {
      program,
      foliage,
      detail: landscape?.detail?.x,
      cut,
      side,
      vertexColors,
      opacity,
      depthTest,
      depthFunc,
      depthWrite,
      transparent,
      alphaTest,
      alphaHash,
      forceSinglePass,
      polygonOffset,
      polygonOffsetFactor,
      polygonOffsetUnits,
      visible,
      map,
      alphaMap,
    };
    materials.set(material, result);
    return result;
  }
  const frustum = storage.frustum.setFromProjectionMatrix(
    storage.projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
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
      if (mesh instanceof InstancedMesh && !mesh.count) return;
      const group = geometryBatches.get(mesh);
      if (group) {
        const material = Array.isArray(mesh.material)
          ? mesh.material.map(coverage)
          : coverage(mesh.material);
        for (const member of group.members) {
          const source = member.draw.root.userData.modelInstance;
          if (source) sources.add(source);
          draws.push({
            owner: { world: owner.world, entity: member.entity },
            id: mesh.id,
            geometry: member.mesh.geometry,
            renderOrder: mesh.renderOrder,
            material,
            matrix: matrix(group.slots.get(member.mesh.geometry)!.matrix),
          });
        }
        return;
      }
      const draw: Draw = {
        owner: { world: owner.world, entity: owner.entity },
        id: mesh.id,
        geometry: owner.entities ? mesh.userData.sourceGeometry : mesh.geometry,
        renderOrder: mesh.renderOrder,
        material: Array.isArray(mesh.material)
          ? mesh.material.map(coverage)
          : coverage(mesh.material),
        matrix: matrix(mesh.matrixWorld),
      };
      if (owner.modelInstance) sources.add(owner.modelInstance);
      else {
        const release = retainTerrain(draw.geometry);
        if (release) releases.push(release);
      }
      if (owner.entities)
        draw.owner.entities = copyNumbers(owner.entities, (storage.entities[batches++] ??= []));
      if (mesh.morphTargetInfluences)
        draw.morph = copyNumbers(mesh.morphTargetInfluences, (storage.morphs[morphs++] ??= []));
      if (mesh instanceof SkinnedMesh) {
        const joints = (storage.joints[skeletons++] ??= []);
        joints.length = mesh.skeleton.bones.length;
        for (let i = 0; i < joints.length; i++)
          joints[i] = matrix(mesh.skeleton.bones[i]!.matrixWorld);
        draw.skin = {
          joints,
          inverses: mesh.skeleton.boneInverses,
          bindMode: mesh.bindMode,
          bindMatrix: matrix(mesh.bindMatrix),
        };
      }
      if (mesh instanceof InstancedMesh) {
        const attribute = mesh.geometry.getAttribute("tkCoverage");
        const offset = copyInstances(mesh.instanceMatrix.array, 16 * mesh.count);
        const coverage = attribute && copyInstances(attribute.array, 2 * mesh.count);
        // A blended batch reads its per-instance cutoff instead of the material's alphaTest.
        if (coverage !== undefined && !Array.isArray(draw.material) && draw.material.transparent) {
          for (let i = coverage + 1; i < used; i += 2) storage.instances[i] ||= transparentCutoff;
        }
        draw.instances = { offset, count: mesh.count, coverage };
        const crowd = crowds.get(mesh);
        if (crowd) {
          const { width, image } = crowd.texture;
          const data = image.data!;
          const rows = copyInstances(crowd.rows.array, mesh.count * crowd.rows.stride);
          if (crowd.vertex) {
            const image = crowd.vertex;
            image.retain();
            releases.push(() => image.release());
            draw.instances.palette = { offset: used, rows, vertex: image };
          } else {
            draw.instances.palette = {
              offset: used,
              width,
              half: data instanceof Uint16Array,
              rows,
            };
            for (let i = 0; i < mesh.count; i++) {
              const start = crowd.rows.array[i * crowd.rows.stride]! * width * 4;
              storage.instances[rows + i * crowd.rows.stride] = i;
              copyInstances(data.subarray(start, start + width * 4), width * 4);
            }
          }
        }
      }
      draws.push(draw);
    });
  }
  const sampledCamera = cloneSpatialCamera(camera);
  for (const source of sources) releases.push(source.retain());
  for (const texture of textures) {
    const release = device.retainCoverage(texture);
    if (release) releases.push(release);
  }
  return {
    draws,
    sources,
    fullRaster,
    camera: sampledCamera,
    references: 1,
    releases,
    storage,
    allocations,
  };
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
  return picture.storage;
}

function selectionBatch(
  source: BufferGeometry,
  material: Material | Material[],
  instances: NonNullable<Draw["instances"]>,
  values: Float32Array,
  ids: InstancedBufferAttribute,
) {
  const { offset, count, coverage } = instances;
  const geometry = new BufferGeometry();
  geometry.setIndex(source.index);
  for (const [name, attribute] of Object.entries(source.attributes))
    geometry.setAttribute(name, attribute);
  if (!instances.palette) geometry.morphAttributes = source.morphAttributes;
  geometry.morphTargetsRelative = source.morphTargetsRelative;
  geometry.setDrawRange(source.drawRange.start, source.drawRange.count);
  for (const group of source.groups)
    geometry.addGroup(group.start, group.count, group.materialIndex);
  geometry.setAttribute("tkPickId", ids);
  if (instances.palette)
    skinAttributes(
      geometry,
      values.subarray(instances.palette.rows, instances.palette.offset),
      !!instances.palette.vertex,
    );
  if (coverage !== undefined) {
    const rows = values.subarray(coverage, coverage + 2 * count);
    geometry.setAttribute("tkCoverage", new InstancedBufferAttribute(rows, 2));
  }
  const batch = new InstancedMesh(geometry, material, count);
  batch.userData.sourceGeometry = source;
  batch.instanceMatrix.array.set(values.subarray(offset, offset + 16 * count));
  return batch;
}

function buildSelection(
  picture: ReturnType<typeof sample>,
  game: World,
  device: SpatialDevice,
  width: number,
  height: number,
  px = 0,
  py = 0,
) {
  const scene = new Scene();
  const identities = new Map<number, Owner>();
  const materials: Material[] = [];
  let field: ReturnType<typeof bendTexture> | undefined;
  const skeletons: Skeleton[] = [];
  const palettes: Texture[] = [];
  const values = picture.storage.instances;
  // The renderer breaks equal transparent depths by object ID. Create proxies in that same order.
  const ordered = picture.draws.slice().sort((a, b) => a.id - b.id);
  for (const {
    owner,
    geometry,
    renderOrder,
    material,
    matrix,
    instances,
    morph,
    skin: binding,
  } of ordered) {
    const count = instances?.count ?? 1;
    const ids = instances && new InstancedBufferAttribute(new Float32Array(count * 3), 3);
    let id = 0;
    const domain = owner.world === game ? 1 : 2;
    for (let i = 0; i < count; i++) {
      const entity = owner.entities?.[i] ?? owner.entity;
      const slot = entitySlot(entity);
      id = (domain << 16) | slot;
      identities.set(id, { world: owner.world, entity });
      ids?.setXYZ(i, domain / 255, (slot >> 8) / 255, (slot & 255) / 255);
    }
    const saved = instances?.palette;
    let palette: CrowdBinding | undefined;
    if (saved?.vertex) palette = { texture: saved.vertex.texture, vertex: saved.vertex };
    else if (saved) {
      const data = values.subarray(saved.offset, saved.offset + count * saved.width * 4);
      const texture = boneTexture(saved.half ? new Uint16Array(data) : data, saved.width);
      palette = { texture };
      palettes.push(texture);
    }
    const variant = (original: Coverage) => {
      const landscape: LandscapeInputs = {};
      if (original.foliage) {
        field ??= bendTexture(picture.storage.bend!);
        landscape.foliage = { ...original.foliage, field };
      }
      if (original.detail) landscape.detail = new Vector3(original.detail, px, py);
      const snapshot = original.program;
      let result: Material;
      if (snapshot) {
        const {
          shader,
          vertexColors,
          tint,
          horizon,
          map,
          detail,
          layers,
          values,
          sampling,
          imported,
        } = snapshot;
        const program = device.createProgram(shader, vertexColors, imported?.channel);
        result = program.material;
        Object.assign(result, coverageState(original));
        program.tint.copy(tint);
        if (horizon) program.horizon!.copy(horizon);
        program.update(values, map, detail, layers, sampling, imported);
        program.bind(picture.camera, width, height);
      } else result = idMaterial(original, id);
      const rows = instances?.coverage !== undefined;
      const pick = instances
        ? "instances"
        : snapshot
          ? new Vector4(domain, (id >> 8) & 255, id & 255, 255).divideScalar(255)
          : undefined;
      if (
        device.viewMaterial &&
        (pick || original.cut || result.alphaTest > 0 || original.foliage || original.detail)
      ) {
        const masked = device.viewMaterial(result, {
          cut: original.cut,
          instances: rows,
          palette,
          pick,
          ...landscape,
        });
        result.dispose();
        result = masked;
      } else {
        if (rows) installCoverage(result);
        else if (!snapshot && result.alphaTest > 0 && original.vertexColors) installMaskGL(result);
        if (palette) installCrowdGL(result, palette);
        if (original.cut) installCut(result, original.cut);
        if (original.foliage || original.detail) installLandscapeGL(result, landscape);
        if (pick) {
          const masked = geometryGL(result, false, undefined, pick);
          result.dispose();
          result = masked;
        }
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
    } else if (instances && ids) {
      proxy = selectionBatch(geometry, coverage, instances, values, ids);
    } else proxy = new Mesh(geometry, coverage);
    if (morph) proxy.morphTargetInfluences = morph;
    proxy.renderOrder = renderOrder;
    proxy.matrixAutoUpdate = false;
    proxy.matrix.copy(matrix);
    proxy.frustumCulled = false;
    scene.add(proxy);
  }
  return {
    scene,
    identities,
    dispose() {
      for (const skeleton of skeletons) skeleton.dispose();
      for (const image of palettes) image.dispose();
      field?.dispose();
      for (const material of materials) material.dispose();
      for (const proxy of scene.children) {
        proxy.dispose();
        if (proxy instanceof InstancedMesh) {
          // The picture borrows the source vertex and index buffers from the live scene.
          const layout = proxy.geometry;
          layout.setIndex(null);
          for (const name of Object.keys(proxy.userData.sourceGeometry.attributes))
            layout.deleteAttribute(name);
          layout.morphAttributes = {};
          layout.dispose();
        }
      }
      scene.clear();
      scene.dispose();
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
  const selection = buildSelection(picture, game, device, 1, 1);
  const target = new WebGLRenderTarget(1, 1, {
    depthTexture: spatialDepthTexture(1, 1, picture.camera.reversedDepth),
  });
  let retained = false;
  try {
    device.enter();
    try {
      drawId(device, selection.scene, picture.camera, target);
    } finally {
      device.leave();
    }
    if (pin) {
      pin(() => selection.dispose());
      retained = true;
    }
  } finally {
    target.dispose();
    if (!retained) selection.dispose();
    release(picture);
  }
}

export function readId(
  device: SpatialDevice,
  scene: Scene,
  camera: Camera,
  target: WebGLRenderTarget,
  x = 0,
  y = 0,
  width = 1,
  height = 1,
) {
  const { renderer } = device;
  device.enter();
  try {
    drawId(device, scene, camera, target);
    return renderer instanceof WebGLRenderer
      ? renderer.readRenderTargetPixelsAsync(
          target,
          x,
          target.height - height - y,
          width,
          height,
          new Uint8Array(4 * width * height),
        )
      : renderer.readRenderTargetPixelsAsync(target, x, y, width, height);
  } finally {
    device.leave();
  }
}

interface Display {
  picture: Picture;
  spare?: PickStorage;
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

  private displayFor(view: View3D, destination?: number) {
    for (const display of this.displays) {
      if (display.picture.destination === destination && this.matches(display, view))
        return display;
    }
    return undefined;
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

  /** Return the number of new pose matrices and instance or bend buffers for this sample. */
  stage(
    view: View3D,
    scene: Scene,
    camera: Camera,
    width: number,
    height: number,
    destination?: number,
  ) {
    const display = this.displayFor(view, destination);
    const storage = display?.spare;
    if (display) display.spare = undefined;
    const picture = sample(this.device, scene, camera, storage);
    this.pending.push({
      view,
      width,
      height,
      destination,
      ...picture,
    });
    return picture.allocations;
  }

  /** Only publish after the destination's final composite succeeded. */
  commit() {
    for (const picture of this.pending) this.publish(picture);
    this.pending.length = 0;
  }

  discard() {
    for (const picture of this.pending) {
      const storage = release(picture);
      const display = this.displayFor(picture.view, picture.destination);
      if (display) display.spare = storage;
    }
    this.pending.length = 0;
  }

  private publish(picture: Picture) {
    const { view, destination, width, height } = picture;
    const display = this.displayFor(view, destination);
    if (display) {
      const prior = display.picture;
      if (destination !== undefined || prior.width !== width || prior.height !== height)
        supersede(display);
      display.picture = picture;
      // A pending or queued read keeps the old storage until its own final release.
      display.spare = release(prior);
      return;
    }
    this.displays.add({ picture, intent: 0, reading: false });
  }

  /** Inspect the original coverage without advancing or superseding pointer reads. */
  async readIds(view: View3D, destination?: number) {
    const picture = this.displayFor(view, destination)?.picture;
    if (!picture || !this.device.available || !this.timelineCurrent())
      throw new Error("No displayed spatial sample for camera " + view.camera);
    const { width, height } = picture;
    picture.references++;
    try {
      const selection = buildSelection(picture, this.app.world, this.device, width, height);
      const target = new WebGLRenderTarget(width, height, {
        depthTexture: spatialDepthTexture(width, height, picture.camera.reversedDepth),
      });
      try {
        const bytes = await readId(
          this.device,
          selection.scene,
          picture.camera,
          target,
          0,
          0,
          width,
          height,
        );
        const rgba = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (this.device.backend === "webgl2") {
          const stride = 4 * width;
          const row = new Uint8Array(stride);
          for (
            let top = 0, bottom = rgba.length - stride;
            top < bottom;
            top += stride, bottom -= stride
          ) {
            row.set(rgba.subarray(top, top + stride));
            rgba.copyWithin(top, bottom, bottom + stride);
            rgba.set(row, bottom);
          }
        }
        return { width, height, rgba };
      } finally {
        target.dispose();
        selection.dispose();
      }
    } finally {
      release(picture);
    }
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
      const camera = cloneSpatialCamera(picture.camera);
      // Hash derivatives and screen-space material inputs need the displayed raster.
      const { fullRaster } = picture;
      if (!fullRaster) camera.setViewOffset(width, height, px, py, 1, 1);
      // setViewOffset resets perspective aspect to the rounded raster dimensions.
      if (!fullRaster && "aspect" in camera && "aspect" in picture.camera) {
        camera.aspect = picture.camera.aspect;
        camera.updateProjectionMatrix();
      }
      const selection = buildSelection(
        picture,
        this.app.world,
        this.device,
        width,
        height,
        fullRaster ? 0 : px,
        fullRaster ? 0 : py,
      );
      const w = fullRaster ? width : 1,
        h = fullRaster ? height : 1;
      const target = new WebGLRenderTarget(w, h, {
        depthTexture: spatialDepthTexture(w, h, picture.camera.reversedDepth),
      });
      if (fullRaster) {
        target.scissor.set(px, this.device.backend === "webgl2" ? height - 1 - py : py, 1, 1);
        target.scissorTest = true;
      }
      let bytes;
      try {
        bytes = await readId(
          this.device,
          selection.scene,
          camera,
          target,
          fullRaster ? px : 0,
          fullRaster ? py : 0,
        );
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
