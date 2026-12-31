import type { ModelDescriptor3D } from "@takten/assets";
import type {
  ModelSample3D,
  VertexAnimation3D,
  VertexAnimationClip3D,
  VertexAnimationPart3D,
} from "@takten/graphics3d";
import type { PhysicalResourceLedger, View3D } from "@takten/render";
import { showsLayer } from "@takten/render";
import {
  Box3,
  DataTexture,
  HalfFloatType,
  RGBAFormat,
  InstancedMesh,
  Vector3,
  type Matrix4,
  type Mesh,
  type Scene,
} from "three";

export interface VertexPlayback {
  readonly animation: VertexAnimation3D;
  readonly clip: VertexAnimationClip3D;
  readonly normalizedTime: number;
  readonly bounds: Box3;
  readonly live: boolean;
}

const eye = new Vector3();

/** A near view can request a live pose while another view samples the same playhead from the bake. */
export function vertexPlayback(
  animation: VertexAnimation3D,
  model: ModelDescriptor3D,
  scene: string,
  pose: ModelSample3D,
  parts: readonly { mesh: Mesh }[],
  matrix: Matrix4,
  views: readonly View3D[],
  layer: number,
  minimumDistance: number,
  maxTextureSize: number,
): VertexPlayback | undefined {
  if (
    animation.source !== model.resources[0]?.path ||
    model.scenes[animation.scene] !== (scene || model.defaultScene) ||
    pose.weight ||
    animation.parts.length !== parts.length
  )
    return;
  const clip = animation.clips.find((row) => model.clips[row.index]?.name === pose.clip);
  if (!clip) return;
  for (let i = 0; i < parts.length; i++) {
    const image = animation.parts[i]!;
    const { mesh } = parts[i]!;
    if (
      mesh instanceof InstancedMesh ||
      Array.isArray(mesh.material) ||
      mesh.material.transparent ||
      image.vertices !== mesh.geometry.getAttribute("position").count ||
      (image.texels === 3) !== mesh.geometry.hasAttribute("tangent") ||
      image.width > maxTextureSize ||
      image.data.length > maxTextureSize * image.width * 4
    )
      return;
  }
  const bounds = new Box3();
  bounds.min.fromArray(clip.min);
  bounds.max.fromArray(clip.max);
  // Include f32 decoding and the final vertex multiply at clip extrema.
  bounds.expandByScalar(8 * 2 ** -23 * Math.max(1, bounds.min.length(), bounds.max.length()));
  bounds.applyMatrix4(matrix);
  let live = false,
    distant = false;
  for (const view of views) {
    if (!showsLayer(view, layer)) continue;
    const { m03, m13, m23 } = view.pose;
    if (bounds.distanceToPoint(eye.set(m03, m13, m23)) < minimumDistance) live = true;
    else distant = true;
  }
  if (!distant) return;
  const duration = model.clips[clip.index]!.duration;
  return { animation, clip, normalizedTime: duration ? pose.seconds / duration : 0, bounds, live };
}

/** One immutable GPU image per scene and primitive, shared by material partitions,
 * overflow pages and held selection pictures. */
const images = new WeakMap<Scene, WeakMap<VertexAnimationPart3D, VertexImage>>();

export class VertexImage {
  private users = 0;
  private id?: number;
  readonly texture: DataTexture;
  uploadedBytes = 0;

  private constructor(
    readonly part: VertexAnimationPart3D,
    private readonly cache: WeakMap<VertexAnimationPart3D, VertexImage>,
    private readonly ledger?: PhysicalResourceLedger,
  ) {
    this.texture = new DataTexture(
      part.data,
      part.width,
      part.data.length / (part.width * 4),
      RGBAFormat,
      HalfFloatType,
    );
    this.texture.needsUpdate = true;
    this.texture.onUpdate = () => {
      this.uploadedBytes = part.data.byteLength;
    };
  }

  static acquire(scene: Scene, part: VertexAnimationPart3D, ledger?: PhysicalResourceLedger) {
    let cache = images.get(scene);
    if (!cache) images.set(scene, (cache = new WeakMap()));
    let image = cache.get(part);
    if (!image) cache.set(part, (image = new VertexImage(part, cache, ledger)));
    image.retain();
    return image;
  }

  track(owner: string) {
    if (this.ledger?.tracking && !this.ledger.isLive(this.id))
      this.id = this.ledger.create({
        owner,
        resourceClass: "texture",
        bytes: this.part.data.byteLength,
      });
  }

  retain() {
    this.users++;
  }

  release() {
    if (--this.users) return;
    this.cache.delete(this.part);
    this.texture.dispose();
    if (this.id !== undefined) this.ledger?.release(this.id);
  }
}
