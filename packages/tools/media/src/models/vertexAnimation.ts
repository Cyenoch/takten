import { validateModelSelection3D } from "@takten/assets";
import { openModelGeometry, type ImportedFile } from "@takten/build";
import {
  encodeVertexAnimation3D,
  type VertexAnimationClip3D,
  type VertexAnimationPart3D,
} from "@takten/graphics3d";
import { AnimationMixer, Box3, DataUtils, Matrix3, InstancedMesh, Mesh, Vector3 } from "three";

export interface VertexAnimationBake3D {
  readonly scene?: string;
  readonly clips: readonly string[];
  /** Samples per second, plus a final frame at the clip's exact duration. */
  readonly fps: number;
  /** Maximum width and height of each primitive's texture. Defaults to 4096. */
  readonly maxTextureSize?: number;
}

const { toHalfFloat, fromHalfFloat } = DataUtils;

function writeDirection(image: Uint16Array, offset: number, direction: Vector3) {
  image[offset] = toHalfFloat(direction.x);
  image[offset + 1] = toHalfFloat(direction.y);
  image[offset + 2] = toHalfFloat(direction.z);
}

function imageFor(mesh: Mesh, frames: number, size: number, path: string): VertexAnimationPart3D {
  const vertices = mesh.geometry.getAttribute("position").count;
  const texels = mesh.geometry.hasAttribute("tangent") ? 3 : 2;
  const width = Math.min(vertices * texels, size);
  const rowsPerFrame = Math.ceil((vertices * texels) / width);
  const height = rowsPerFrame * frames;
  if (height > size)
    throw new Error(
      path +
        " " +
        mesh.name +
        ": vertex animation " +
        width +
        "x" +
        height +
        " exceeds texture size " +
        size,
    );
  return { vertices, texels, width, rowsPerFrame, data: new Uint16Array(width * height * 4) };
}

/** Bake the final vertex order after conversion, including meshopt decoding and quantization. */
export async function bakeVertexAnimation3D(file: ImportedFile, options: VertexAnimationBake3D) {
  const { name } = file;
  const { clips, fps, maxTextureSize = 4096 } = options;
  if (!(
    fps > 0 &&
    Number.isFinite(fps) &&
    Number.isSafeInteger(maxTextureSize) &&
    maxTextureSize > 0
  ))
    throw new Error(name + ": vertex animation requires a positive fps and integer texture size");
  if (!clips.length || new Set(clips).size !== clips.length)
    throw new Error(name + ": expected distinct vertex animation clips");
  const { descriptor, parse, gltf } = await openModelGeometry(name, file);
  const sceneName = options.scene || descriptor.defaultScene;
  const sceneIndex = descriptor.scenes.indexOf(sceneName);
  let totalFrames = 0;
  const takes = clips.map((clip) => {
    validateModelSelection3D(name, descriptor, { scene: sceneName, clip });
    const index = descriptor.clips.findIndex((entry) => entry.name === clip);
    if (index < 0) throw new Error(name + ": missing vertex animation clip " + clip);
    const duration = descriptor.clips[index]!.duration;
    const frames = Math.max(2, Math.ceil(fps * duration) + 1);
    const firstFrame = totalFrames;
    totalFrames += frames;
    return { index, duration, frames, firstFrame };
  });
  const selected = gltf.at("scenes").item(sceneIndex).value;
  const { scene, animations } = await parse({ ...descriptor.gltf, scene: 0, scenes: [selected] });
  const meshes: Mesh[] = [];
  scene.traverse((object) => {
    if (!(object instanceof Mesh)) return;
    if (
      object instanceof InstancedMesh ||
      Array.isArray(object.material) ||
      object.material.transparent
    )
      throw new Error(
        name + " " + object.name + ": vertex animation requires individual opaque primitives",
      );
    meshes.push(object);
  });
  if (!meshes.length) throw new Error(name + ": no mesh primitives in " + sceneName);
  const parts = meshes.map((mesh) => imageFor(mesh, totalFrames, maxTextureSize, name));
  const mixer = new AnimationMixer(scene);
  const base = new Vector3();
  const value = new Vector3();
  const normalMatrix = new Matrix3();
  const table: VertexAnimationClip3D[] = [];
  for (const { index, duration, frames, firstFrame } of takes) {
    const action = mixer.clipAction(animations[index]!).play();
    action.paused = true;
    const bounds = new Box3();
    const deltas = new Box3();
    const positions = parts.map(({ vertices }) => new Float32Array(frames * vertices * 3));
    for (let frame = 0; frame < frames; frame++) {
      action.time = (duration * frame) / (frames - 1);
      mixer.update(0);
      scene.updateMatrixWorld(true);
      for (const [part, mesh] of meshes.entries()) {
        const { geometry, matrixWorld } = mesh;
        const { vertices, texels, width, rowsPerFrame, data } = parts[part]!;
        const start = (firstFrame + frame) * width * rowsPerFrame * 4;
        normalMatrix.getNormalMatrix(matrixWorld);
        for (let i = 0; i < vertices; i++) {
          const at = start + i * texels * 4;
          mesh.getVertexAttribute("position", i, value).applyMatrix4(matrixWorld);
          bounds.expandByPoint(value);
          value.sub(base.fromBufferAttribute(geometry.getAttribute("position"), i));
          deltas.expandByPoint(value);
          value.toArray(positions[part]!, (frame * vertices + i) * 3);
          // GLTFLoader uses derivative-based flat shading when NORMAL is absent.
          if (geometry.hasAttribute("normal")) {
            mesh.getVertexAttribute("normal", i, value).applyNormalMatrix(normalMatrix);
            value.sub(base.fromBufferAttribute(geometry.getAttribute("normal"), i));
            writeDirection(data, at + 4, value);
          }
          if (texels === 3) {
            mesh.getVertexAttribute("tangent", i, value).transformDirection(matrixWorld);
            value.sub(base.fromBufferAttribute(geometry.getAttribute("tangent"), i));
            writeDirection(data, at + 8, value);
          }
        }
      }
    }
    mixer.stopAllAction();
    const deltaMin = Float32Array.from(deltas.min.toArray());
    const deltaSpan = Float32Array.from(deltas.getSize(value).toArray());
    for (const [part, { vertices, texels, width, rowsPerFrame, data }] of parts.entries()) {
      const attribute = meshes[part]!.geometry.getAttribute("position");
      for (let frame = 0; frame < frames; frame++) {
        const start = (firstFrame + frame) * width * rowsPerFrame * 4;
        for (let i = 0; i < vertices; i++) {
          const at = start + i * texels * 4;
          base.fromBufferAttribute(attribute, i);
          for (let axis = 0; axis < 3; axis++) {
            const min = deltaMin[axis]!,
              span = deltaSpan[axis]!;
            const delta = positions[part]![(frame * vertices + i) * 3 + axis]!;
            const packed = toHalfFloat(span ? (delta - min) / span : 0);
            data[at + axis] = packed;
            value.setComponent(axis, base.getComponent(axis) + min + fromHalfFloat(packed) * span);
          }
          // Endpoints bound linear interpolation, including half-float rounding.
          bounds.expandByPoint(value);
        }
      }
    }
    table.push({
      index,
      frames,
      firstFrame,
      deltaMin,
      deltaSpan,
      min: Float32Array.from(bounds.min.toArray()),
      max: Float32Array.from(bounds.max.toArray()),
    });
  }
  mixer.uncacheRoot(scene);
  return encodeVertexAnimation3D({
    source: descriptor.resources[0]!.path,
    scene: sceneIndex,
    clips: table,
    parts,
  });
}
