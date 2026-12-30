import { bindingBones, type Binding2D } from "@takten/animation/editing";
import { freeName } from "@takten/commands";
import { mat2d, detAtan2, type Mat2d, type Vec2, type Rect } from "@takten/math";
import {
  componentsOf,
  entitiesOf,
  jsonEqual,
  normalizeDocument,
  type ComponentRegistry,
  type JsonObject,
  type SourceDocument,
} from "@takten/scene";

/** Follow the skin reference even when the generated prefab was renamed. */
export function rigTarget(documents: ReadonlyMap<string, SourceDocument>, skin: string) {
  const files: string[] = [];
  for (const [file, doc] of documents) {
    if (!file.endsWith(".prefab")) continue;
    if (
      Object.values(entitiesOf(doc)).some(
        (entity) => componentsOf(entity).SkinnedMesh2D?.skin === skin,
      )
    ) {
      files.push(file);
    }
  }
  if (files.length) {
    const file = files.sort()[0]!;
    return { file, existing: documents.get(file), files };
  }
  const name = skin
    .split("/")
    .at(-1)!
    .replace(/\.skin\.json$/, "");
  const path = freeName("prefabs/" + name, (stem) => documents.has(stem + ".prefab"));
  return { file: path + ".prefab", existing: undefined, files };
}

function prefab(
  skin: string,
  binding: Binding2D,
  angles: ReadonlyMap<string, number>,
): SourceDocument {
  const entities: Record<string, JsonObject> = {
    rig: {
      Transform2D: {},
      AnimationPlayer: {},
      SkinnedMesh2D: { skin, texture: binding.texture },
    },
  };
  for (const bone of bindingBones(binding)) {
    const { x, y, rotation, length } = bone;
    const posed = angles.get(bone.name) ?? rotation;
    entities["joint-" + bone.name] = {
      parent: bone.parent ? "joint-" + bone.parent : "rig",
      Transform2D: { x, y, rotation: posed },
      Bone2D: { length, restX: x, restY: y, restRotation: rotation },
      AnimationPart: { id: bone.name },
    };
  }
  for (const [name, layer] of Object.entries(binding.layers ?? {})) {
    entities["art-" + name] = {
      parent: "rig",
      Transform2D: { x: layer.x, y: layer.y },
      Sprite: { texture: layer.texture, zIndex: layer.order, anchorX: 0, anchorY: 0 },
    };
  }
  return { root: "rig", entities };
}

export function createRig(skin: string, binding: Binding2D, frames: Record<string, Mat2d>) {
  const angles = new Map<string, number>();
  for (const bone of bindingBones(binding)) {
    const frame = frames[bone.name]!;
    const local = bone.parent
      ? mat2d.multiply(
          mat2d.identity(),
          mat2d.invert(mat2d.identity(), frames[bone.parent]!),
          frame,
        )
      : frame;
    const posed = detAtan2(local.b, local.a);
    angles.set(bone.name, posed);
  }
  return prefab(skin, binding, angles);
}

/** Keep the user's posed angles relative to rest. Every other field must match the generated rig. */
export function updatedRig(
  { existing: original, file, files }: ReturnType<typeof rigTarget>,
  registry: ComponentRegistry,
  skin: string,
  previous: Binding2D,
  next: Binding2D,
) {
  if (!original) return;
  if (
    previous.texture === next.texture &&
    jsonEqual(previous.bones, next.bones) &&
    jsonEqual(previous.layers ?? {}, next.layers ?? {})
  )
    return;
  if (files.length > 1)
    throw new Error(
      "Multiple prefabs use this skin. Resolve the rig references before editing: " +
        files.join(", "),
    );
  const entities = entitiesOf(original);
  const angles = new Map<string, number>();
  const offsets = new Map<string, number>();
  for (const bone of bindingBones(previous)) {
    const entity = entities["joint-" + bone.name];
    const angle = entity && componentsOf(entity).Transform2D?.rotation;
    const value = typeof angle === "number" ? angle : 0;
    angles.set(bone.name, value);
    offsets.set(bone.name, value - bone.rotation);
  }
  const expected = normalizeDocument(prefab(skin, previous, angles), file, registry);
  if (!jsonEqual(expected, original))
    throw new Error(
      file +
        " differs from the generated rig. Review its source, bones and layers before updating the skin.",
    );
  const posed = new Map<string, number>();
  for (const bone of bindingBones(next)) {
    posed.set(bone.name, bone.rotation + (offsets.get(bone.name) ?? 0));
  }
  const result = normalizeDocument(prefab(skin, next, posed), file, registry);
  return jsonEqual(result, original) ? undefined : result;
}

export function fitRig(
  width: number,
  height: number,
  vertices: readonly Vec2[],
  joints: readonly Vec2[],
  layers: readonly Rect[],
): Rect {
  let left = 0,
    top = 0,
    right = width,
    bottom = height;
  function include(x: number, y: number) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  for (const v of vertices) include(v.x, v.y);
  for (const v of joints) include(v.x, v.y);
  for (const layer of layers) {
    include(layer.x, layer.y);
    include(layer.x + layer.width, layer.y + layer.height);
  }
  const pad = Math.max(width, height) * 0.08;
  return {
    x: left - pad,
    y: top - pad,
    width: right - left + pad * 2,
    height: bottom - top + pad * 2,
  };
}
