import { Read, type ComponentSnapshot, type EntityId, type World } from "@takten/ecs";
import { ReflectionProbe3D, sampleDrawable3D, volumeInverse } from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { showsLayer, type QualityTier, type View3D } from "@takten/render";
import { Transform3D } from "@takten/transform";
import type { Texture } from "pixi.js";
import {
  Box3,
  InstancedMesh,
  Matrix3,
  Matrix4,
  SkinnedMesh,
  Sphere,
  UnsignedByteType,
  Vector3,
  Vector4,
  type Camera,
  type Frustum,
  type Mesh,
} from "three";
import type { SpatialDevice } from "./device";
import type { ProbeMaps } from "./environmentMaps";
import { setAffine } from "./visibility";

const budget = { low: 1, medium: 4, high: 8 };
const origin = new Vector3();
const mirrorX = new Vector3(-1, 1, 1);

interface Volume {
  entity: EntityId;
  data: ComponentSnapshot<typeof ReflectionProbe3D.schema>;
  world: Matrix4;
  inverse: Matrix4;
  box: Box3;
  sphere: Sphere;
  center: Vector3;
  x: Vector3;
  y: Vector3;
  z: Vector3;
  distance: number;
}

export interface ReflectionBinding {
  readonly index: number;
  /** View space to the orthonormal capture axes, in metres relative to the probe. */
  readonly capture: Matrix4;
  /** Capture metres to the authored volume, including inverse scale and shear. */
  readonly toLocal: Matrix3;
  /** Box half extents or sphere radii, followed by the local blend margin. */
  readonly extent: Vector4;
  /** Intensity, projection (-1 sphere, 0 directional, 1 box), last mip and SH encoding. */
  readonly params: Vector4;
  maps: ProbeMaps;
}

interface Selected {
  volume: Volume;
  texture: Texture;
  binding?: ReflectionBinding;
}

function visible(volume: Volume, frustum: Frustum) {
  // Support radii retain reflections, scale and shear in a sampled parent transform.
  for (const plane of frustum.planes) {
    const x = plane.normal.dot(volume.x);
    const y = plane.normal.dot(volume.y);
    const z = plane.normal.dot(volume.z);
    const extent =
      volume.data.shape === "sphere"
        ? Math.sqrt(x * x + y * y + z * z)
        : Math.abs(x) + Math.abs(y) + Math.abs(z);
    if (plane.distanceToPoint(volume.center) < -extent) return false;
  }
  return true;
}

function order(a: Volume, b: Volume) {
  return b.data.priority - a.data.priority || a.distance - b.distance || a.entity - b.entity;
}

/** A frame owns sampled volumes. A view admits captures before each draw chooses its local pair. */
export class ReflectionProbes {
  private readonly query;
  private readonly inverse = affine3D.identity();
  private readonly product = new Matrix4();
  private readonly model = new Matrix4();
  private readonly bounds = new Box3();
  private readonly candidates: Volume[] = [];
  private readonly admitted: Selected[] = [];
  private readonly slots: ReflectionBinding[] = [];
  private camera?: Camera;
  readonly volumes: Volume[] = [];

  constructor(
    private readonly world: World,
    private readonly device: Pick<SpatialDevice, "sample" | "reflectionProbe">,
    private readonly textureOf: (handle: number) => Texture | undefined,
    private readonly shown: (entity: EntityId) => boolean,
  ) {
    this.query = world.query(Read(ReflectionProbe3D));
  }

  beginFrame(alpha: number) {
    this.admitted.length = 0;
    const { world, volumes } = this;
    if (this.query.isEmpty()) {
      volumes.length = 0;
      return;
    }
    let count = 0;
    this.query.each((entity, input) => {
      if (
        !input.enabled ||
        !input.image ||
        !(input.intensity > 0) ||
        !this.shown(entity) ||
        !world.has(entity, Transform3D)
      )
        return;
      const pose = sampleDrawable3D(world, entity, alpha);
      if (!pose || !volumeInverse(this.inverse, pose)) return;
      const sphere = input.shape === "sphere";
      const x = sphere ? input.radius : input.halfExtentX;
      const y = sphere ? input.radius : input.halfExtentY;
      const z = sphere ? input.radius : input.halfExtentZ;
      if (!(x > 0 && y > 0 && z > 0)) return;
      const data = world.get(entity, ReflectionProbe3D);
      const row = (volumes[count++] ??= {
        entity,
        data,
        world: new Matrix4(),
        inverse: new Matrix4(),
        center: new Vector3(),
        box: new Box3(),
        sphere: new Sphere(),
        x: new Vector3(),
        y: new Vector3(),
        z: new Vector3(),
        distance: 0,
      });
      row.entity = entity;
      row.data = data;
      row.box.max.set(x, y, z);
      row.box.min.copy(row.box.max).negate();
      row.sphere.radius = input.radius;
      setAffine(row.world, pose);
      setAffine(row.inverse, this.inverse);
      row.center.setFromMatrixPosition(row.world);
      row.world.extractBasis(row.x, row.y, row.z);
      row.x.multiplyScalar(x);
      row.y.multiplyScalar(y);
      row.z.multiplyScalar(z);
    });
    volumes.length = count;
  }

  select(view: View3D, camera: Camera, frustum: Frustum, tier: QualityTier, destination?: number) {
    this.camera = camera;
    this.admitted.length = 0;
    this.candidates.length = 0;
    for (const row of this.volumes) {
      if (
        row.data.image === destination ||
        !showsLayer(view, row.data.layer) ||
        !visible(row, frustum)
      )
        continue;
      row.distance = row.center.distanceToSquared(camera.position);
      this.candidates.push(row);
    }
    this.candidates.sort(order);
    for (const volume of this.candidates) {
      const texture = this.textureOf(volume.data.image);
      if (texture) this.admitted.push({ volume, texture });
      if (this.admitted.length === budget[tier]) break;
    }
  }

  get enabled() {
    return this.admitted.length > 0;
  }

  private intersects(row: Volume, mesh: Mesh, matrix?: readonly number[], baked?: Box3) {
    const owner =
      mesh instanceof InstancedMesh || mesh instanceof SkinnedMesh ? mesh : mesh.geometry;
    if (baked) this.bounds.copy(baked).applyMatrix4(row.inverse);
    else {
      if (!owner.boundingBox) owner.computeBoundingBox();
      const model = matrix ? this.model.fromArray(matrix) : mesh.matrixWorld;
      this.bounds
        .copy(owner.boundingBox!)
        .applyMatrix4(this.product.multiplyMatrices(row.inverse, model));
    }
    return row.data.shape === "sphere"
      ? this.bounds.intersectsSphere(row.sphere)
      : this.bounds.intersectsBox(row.box);
  }

  // An instance group cannot bind another cubemap halfway through the draw.
  // Partition by intersecting volumes before camera-specific sorting and admission.
  batchKey(key: string, mesh: Mesh, matrix?: readonly number[], baked?: Box3) {
    for (const row of this.volumes)
      if (this.intersects(row, mesh, matrix, baked)) key += "/reflection/" + row.entity;
    return key;
  }

  private bind(selected: Selected, index: number) {
    if (selected.binding) return selected.binding;
    const { volume, texture } = selected;
    const { data } = volume;
    const { device, camera } = this;
    if (!camera || !device.reflectionProbe)
      throw new Error("[render-pixi] missing reflection probe device");
    const maps = device.reflectionProbe(device.sample(texture, "sky"));
    const slot = (this.slots[index] ??= {
      index,
      maps,
      capture: new Matrix4(),
      toLocal: new Matrix3(),
      extent: new Vector4(),
      params: new Vector4(),
    });
    slot.maps = maps;
    // Keep the sampled forward and up axes orthogonal, even under inherited shear.
    // lookAt builds a right-handed frame. Flip X for a mirrored volume.
    slot.capture.identity().lookAt(volume.z, origin, volume.y);
    if (volume.world.determinantAffine() < 0) slot.capture.scale(mirrorX);
    slot.toLocal.setFromMatrix4(this.product.multiplyMatrices(volume.inverse, slot.capture));
    slot.capture.setPosition(volume.center).invert().multiply(camera.matrixWorld);
    const half = volume.box.max;
    const margin = Number.isFinite(data.blendDistance) ? Math.max(0, data.blendDistance) : 0;
    slot.extent.set(half.x, half.y, half.z, margin);
    const shape = data.shape === "sphere" ? -1 : Number(data.boxProjection);
    slot.params.set(
      data.intensity,
      shape,
      maps.cube.mipmaps.length - 1,
      Number(maps.harmonics.type === UnsignedByteType),
    );
    selected.binding = slot;
    return slot;
  }

  receiver(mesh: Mesh, limit: number, matrix?: readonly number[], baked?: Box3) {
    let pair: ReflectionBinding[] | undefined;
    for (let i = 0; i < this.admitted.length; i++) {
      const row = this.admitted[i]!;
      if (!this.intersects(row.volume, mesh, matrix, baked)) continue;
      (pair ??= []).push(this.bind(row, i));
      if (pair.length === limit) break;
    }
    return pair;
  }

  clear() {
    this.camera = undefined;
    this.slots.length = this.admitted.length = this.volumes.length = this.candidates.length = 0;
  }
}
