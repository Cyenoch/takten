import type { FoliageProfile3D, FoliageSample3D } from "@takten/graphics3d";
import type { PhysicalResourceLedger, View3D } from "@takten/render";
import {
  DataTexture,
  InstancedMesh,
  LinearFilter,
  RGFormat,
  Sphere,
  Vector2,
  Vector3,
  Vector4,
  type Material,
  type Mesh,
} from "three";

type BoundedMesh = Mesh & { boundingSphere?: Sphere | null };

/** A placement can move farther than a sibling sharing its geometry. */
export const foliageMeshes = new WeakMap<
  Mesh,
  {
    profile: FoliageProfile3D;
    rest?: Sphere | null;
    expanded: Sphere;
  }
>();

/** Poses and instance updates always rebuild their bounds from the unpadded sphere. */
export function restoreFoliageBounds(mesh: BoundedMesh) {
  const previous = foliageMeshes.get(mesh);
  if (!previous) return;
  if (previous.rest === undefined) delete mesh.boundingSphere;
  else mesh.boundingSphere = previous.rest;
}

export function bindFoliageMesh(mesh: BoundedMesh, profile?: FoliageProfile3D) {
  let binding = foliageMeshes.get(mesh);
  if (!profile) {
    if (binding) {
      restoreFoliageBounds(mesh);
      foliageMeshes.delete(mesh);
    }
    return;
  }
  if (binding && mesh.boundingSphere === binding.expanded) {
    if (profile === binding.profile) return;
    restoreFoliageBounds(mesh);
  }
  if (!binding) {
    binding = { profile, expanded: new Sphere() };
    foliageMeshes.set(mesh, binding);
  }
  if (mesh instanceof InstancedMesh && !mesh.boundingSphere) mesh.computeBoundingSphere();
  if (!mesh.boundingSphere && !mesh.geometry.boundingSphere) mesh.geometry.computeBoundingSphere();
  binding.profile = profile;
  binding.rest = mesh.boundingSphere;
  const sphere = binding.expanded.copy(mesh.boundingSphere ?? mesh.geometry.boundingSphere!);
  const scale = mesh.matrixWorld.getMaxScaleOnAxis();
  if (scale > 0) sphere.radius += profile.padding / scale;
  mesh.boundingSphere = sphere;
}

export interface FoliageBinding {
  readonly wind: Vector4;
  readonly eye: Vector3;
  readonly origin: Vector2;
  readonly motion: Vector4;
  readonly mask: Vector4;
  readonly heights: boolean;
  readonly field: DataTexture;
}

export interface LandscapeInputs {
  foliage?: FoliageBinding;
  /** Signed detail fraction and the pixel offset for an off-axis pick. */
  detail?: Vector3;
  /** Override the display mask on the shadow map only. */
  caster?: Vector3;
}

export const landscapeSamples = new WeakMap<Material, LandscapeInputs>();

const worldSphere = new Sphere();

export function touchesField(mesh: Mesh, area: FoliageSample3D["bounds"]) {
  if (!area) return false;
  const sphere = foliageMeshes.get(mesh)?.expanded;
  if (!sphere || !mesh.frustumCulled) return true;
  const { center, radius } = worldSphere.copy(sphere).applyMatrix4(mesh.matrixWorld);
  return (
    center.x + radius >= area.minX &&
    center.x - radius <= area.maxX &&
    center.z + radius >= area.minZ &&
    center.z - radius <= area.maxZ
  );
}

export const contactSamples = new WeakMap<DataTexture, FoliageSample3D>();

export function bendTexture(data: Uint8Array<ArrayBufferLike>) {
  const size = Math.sqrt(data.length / 2);
  const texture = new DataTexture(data, size, size, RGFormat);
  texture.magFilter = texture.minFilter = LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

/** The field is shared by all vegetation in a view. A held pick owns a copy of its bytes. */
export class ViewPlants {
  private readonly eye = new Vector3();
  private readonly origin = new Vector2();
  private readonly wind = new Vector4();
  private readonly textures = new Map<
    boolean,
    { field: DataTexture; used: boolean; allocation?: number }
  >();
  private revision = -1;
  private ledger?: PhysicalResourceLedger;
  private sample?: FoliageSample3D;

  beginFrame() {
    for (const [active, entry] of this.textures) {
      if (!entry.used) this.releaseTexture(active);
      else entry.used = false;
    }
    this.sample = undefined;
  }

  view(view: View3D, sample?: FoliageSample3D, ledger?: PhysicalResourceLedger) {
    this.sample = sample;
    this.ledger = ledger;
    this.eye.set(view.pose.m03, view.pose.m13, view.pose.m23);
    if (sample) {
      this.wind.fromArray(sample.wind);
      this.origin.set(sample.originX, sample.originZ);
    } else {
      this.wind.set(0, 0, 0, 0);
      this.origin.set(0, 0);
    }
  }

  active(mesh: Mesh, profile: FoliageProfile3D) {
    return (
      profile.mask[3]! > 0 ||
      (profile.motion[2]! > 0 && this.wind.z > 0) ||
      (profile.motion[3]! > 0 && touchesField(mesh, this.sample?.bounds))
    );
  }

  field(): DataTexture {
    const { sample, textures } = this;
    const active = !!sample?.bend;
    let entry = textures.get(active);
    if (!entry) {
      entry = { field: bendTexture(sample?.bend ?? new Uint8Array([128, 128])), used: true };
      textures.set(active, entry);
      this.backfillResources();
    } else if (sample?.bend && this.revision !== sample.revision) {
      entry.field.image.data = sample.bend;
      entry.field.needsUpdate = true;
    }
    if (sample?.bend && this.revision !== sample.revision) {
      contactSamples.set(entry.field, sample);
      this.revision = sample.revision;
    }
    entry.used = true;
    return entry.field;
  }

  bind(profile: FoliageProfile3D, heights: boolean): FoliageBinding {
    return {
      wind: this.wind,
      origin: this.origin,
      eye: this.eye,
      field: this.field(),
      motion: new Vector4().fromArray(profile.motion),
      mask: new Vector4().fromArray(profile.mask),
      heights,
    };
  }

  get textureBytes() {
    let bytes = 0;
    for (const { field } of this.textures.values()) bytes += field.image.data!.byteLength;
    return bytes;
  }

  backfillResources() {
    if (!this.ledger?.tracking) return;
    for (const entry of this.textures.values()) {
      if (!this.ledger.isLive(entry.allocation))
        entry.allocation = this.ledger.create({
          resourceClass: "texture",
          owner: "spatial.foliage",
          bytes: entry.field.image.data!.byteLength,
        });
    }
  }

  private releaseTexture(active: boolean) {
    const { field, allocation } = this.textures.get(active)!;
    field.dispose();
    if (allocation !== undefined) this.ledger!.release(allocation);
    this.textures.delete(active);
    if (active) this.revision = -1;
  }

  dispose() {
    for (const active of this.textures.keys()) this.releaseTexture(active);
    this.sample = undefined;
  }
}
