import type { ComponentSnapshot, EntityId, World } from "@takten/ecs";
import {
  createModelSurface3D,
  Model3D,
  Surface3D,
  SurfaceField,
  SurfaceOverride3D,
  type ModelSurfacePart3D,
  type SpatialMaterials,
} from "@takten/graphics3d";
import { affine3D, multiplyColors, type Affine3D } from "@takten/math";
import type { ModelSurfaceOptions, SpatialMaterialValues, SurfaceProgram } from "@takten/render";

import type { NativeRender, NativeTextureEntry } from "./backend";
import type { SpatialMaterial } from "./spatialGpu";
import { nativeModelPosition, type NativeModelPart, type NativeModelScene } from "./spatialModel";

type Override = ComponentSnapshot<typeof SurfaceOverride3D.schema>;

function overrideMaterial(original: SpatialMaterial, change: Override): SpatialMaterial {
  const { fields } = change;
  return {
    ...original,
    color:
      fields & SurfaceField.Tint
        ? multiplyColors(original.color ?? 0xffffff, change.tint)
        : original.color,
    opacity:
      fields & SurfaceField.Opacity ? (original.opacity ?? 1) * change.opacity : original.opacity,
    emissiveIntensity:
      fields & SurfaceField.Emission
        ? (original.emissiveIntensity ?? 1) * change.emission
        : original.emissiveIntensity,
    roughness: fields & SurfaceField.Roughness ? change.roughness : original.roughness,
    metalness: fields & SurfaceField.Metalness ? change.metalness : original.metalness,
    alphaCutoff: fields & SurfaceField.Cutoff ? change.cutoff : original.alphaCutoff,
  };
}

const standard: SpatialMaterial = { kind: "standard" };

type Bindings = ReturnType<SpatialMaterials["current"]>;

export function bindProgram(
  render: NativeRender,
  shader: SurfaceProgram,
  values: SpatialMaterialValues,
) {
  return {
    ...values,
    shader,
    map: render.spatialTexture(values.map ?? 0),
    detail: render.spatialTexture(values.detail ?? 0),
    layers: render.spatialTexture(values.layers ?? 0),
  };
}

/** Images start on the top row. Built-in meshes have bottom-left UVs. */
export function withImage(material: SpatialMaterial, image?: NativeTextureEntry): SpatialMaterial {
  if (!image && !material.normalMap && !material.emissiveMap) return material;
  if (material.program) return { ...material, texture: image?.texId };
  const width = image ? image.u1 - image.u0 : 1;
  const height = image ? image.v1 - image.v0 : 1;
  return {
    ...material,
    texture: image?.texId,
    texturePremultiplied: image?.premultiplied,
    uvScaleX: (material.uvScaleX ?? 1) * width,
    uvScaleY: -(material.uvScaleY ?? 1) * height,
    uvOffsetX: (image?.u0 ?? 0) + (material.uvOffsetX ?? 0) * width,
    uvOffsetY: (image?.v1 ?? 1) - (material.uvOffsetY ?? 0) * height,
    normalScaleY: -(material.normalScale ?? 1),
  };
}

const plain = [standard];
export type FrameSurfaces = Map<
  NativeModelScene | undefined,
  Map<string | number, readonly SpatialMaterial[]>
>;

export function resolveSurface(
  cache: FrameSurfaces,
  render: NativeRender,
  world: World,
  entity: EntityId,
  bindings: Bindings,
  scene?: NativeModelScene,
  billboard?: number,
): readonly SpatialMaterial[] | undefined {
  const data = world.has(entity, Surface3D) ? world.get(entity, Surface3D) : undefined;
  const change = world.has(entity, SurfaceOverride3D)
    ? world.get(entity, SurfaceOverride3D)
    : undefined;
  if (!data && !change && billboard === undefined) return scene ? undefined : plain;

  // Slot materials belong to the model scene, independent of each instance's pose.
  // Only explicit component values and committed inputs vary within this frame.
  const binding = data?.shader ? bindings?.get(entity) : undefined;
  const key =
    !data && !change ? billboard! : JSON.stringify([data, change, billboard, binding?.values]);
  let table = cache.get(scene);
  if (!table) cache.set(scene, (table = new Map()));
  const prior = table.get(key);
  if (prior) return prior;
  const parts = scene?.parts;
  let replacement: SpatialMaterial = standard;
  if (data) {
    let program: SpatialMaterial["program"];
    if (data.shader) {
      if (!binding?.values)
        throw new Error(
          "[render-native] entity " + entity + " Surface3D.shader requires committed inputs",
        );
      const { shader, values } = binding;
      if ((shader.spatial.color || shader.spatial.depth) && data.alphaMode !== "blend")
        throw new Error(shader.sourceFile + ": opaque surface cannot read its own attachment");
      program = bindProgram(render, shader, values);
    }
    replacement = {
      ...data,
      texture: undefined,
      program,
      normalMap: render.spatialTexture(data.normalMap),
      emissiveMap: render.spatialTexture(data.emissiveMap),
    };
  }
  if (billboard !== undefined) {
    replacement = {
      ...replacement,
      kind: "basic",
      side: "double",
      alphaMode: data?.alphaMode ?? "blend",
    };
  }
  replacement = withImage(replacement, render.spatialImage(billboard ?? data?.texture ?? 0));
  if (!parts) {
    if (data?.slot || change?.slot)
      throw new Error("[render-native] entity " + entity + " material slot requires Model3D");
    const resolved = [change ? overrideMaterial(replacement, change) : replacement];
    table.set(key, resolved);
    return resolved;
  }
  if (data && !parts.some((part) => part.slot === data.slot))
    throw new Error("[render-native] entity " + entity + " Surface3D.slot missing: " + data.slot);
  if (change?.slot && !parts.some((part) => part.slot === change.slot))
    throw new Error(
      "[render-native] entity " + entity + " SurfaceOverride3D.slot missing: " + change.slot,
    );
  const resolved = parts.map((part) => {
    const original = data?.slot === part.slot ? replacement : part.material;
    return change && (!change.slot || change.slot === part.slot)
      ? overrideMaterial(original, change)
      : original;
  });
  table.set(key, resolved);
  return resolved;
}

/** Keep a sampled surface independent of the next camera draw and of loader eviction. */
function capturePart(part: NativeModelPart, transform: Affine3D): ModelSurfacePart3D {
  const { primitive, instance, triangles, geometry } = part;
  const count = geometry.vertices.byteLength / geometry.stride;
  const positions = new Float64Array(count * 3);
  const point = { x: 0, y: 0, z: 0 };
  for (let i = 0; i < count; i++) {
    nativeModelPosition(point, part, i);
    affine3D.transformPoint(point, transform, point);
    positions[i * 3] = point.x;
    positions[i * 3 + 1] = point.y;
    positions[i * 3 + 2] = point.z;
  }
  const sign = affine3D.determinant(transform) * affine3D.determinant(part.transform) < 0 ? -1 : 1;
  // Geometry indices are a view into the complete model packet, including image bytes.
  const indices = geometry.indices.slice();
  const normals = new Float64Array(triangles * 3);
  const areas = new Float64Array(triangles);
  for (let i = 0; i < triangles; i++) {
    const a = indices[i * 3]! * 3,
      b = indices[i * 3 + 1]! * 3,
      c = indices[i * 3 + 2]! * 3;
    const ux = positions[b]! - positions[a]!,
      uy = positions[b + 1]! - positions[a + 1]!,
      uz = positions[b + 2]! - positions[a + 2]!;
    const vx = positions[c]! - positions[a]!,
      vy = positions[c + 1]! - positions[a + 1]!,
      vz = positions[c + 2]! - positions[a + 2]!;
    const x = uy * vz - uz * vy,
      y = uz * vx - ux * vz,
      z = ux * vy - uy * vx;
    const length = Math.sqrt(x * x + y * y + z * z);
    areas[i] = length * 0.5;
    if (length === 0) continue;
    normals[i * 3] = (sign * x) / length;
    normals[i * 3 + 1] = (sign * y) / length;
    normals[i * 3 + 2] = (sign * z) / length;
  }
  return {
    primitive,
    instance,
    triangles,
    area: (face) => areas[face]!,
    point(face, u, v) {
      const at = face * 3;
      const a = indices[at]! * 3,
        b = indices[at + 1]! * 3,
        c = indices[at + 2]! * 3;
      const coordinate = (axis: number) =>
        positions[a + axis]! * u + positions[b + axis]! * v + positions[c + axis]! * (1 - (u + v));
      return {
        position: { x: coordinate(0), y: coordinate(1), z: coordinate(2) },
        normal: { x: normals[at]!, y: normals[at + 1]!, z: normals[at + 2]! },
      };
    },
  };
}

interface SurfaceSource {
  scene: WeakRef<NativeModelScene>;
  generation: symbol;
}

export class SurfaceSources {
  private readonly sources = new Map<World, Map<EntityId, SurfaceSource>>();

  private readonly detach: (() => void)[] = [];

  clear() {
    for (const stop of this.detach) stop();
    this.detach.length = 0;
    this.sources.clear();
  }

  capture(
    world: World,
    entity: EntityId,
    scene: NativeModelScene,
    parts: readonly NativeModelPart[],
    transform: Affine3D,
    options: ModelSurfaceOptions,
  ) {
    const selection =
      options.slot === undefined ? parts : parts.filter((part) => part.slot === options.slot);
    const binding = `[render-native] entity ${entity} Model3D scene "${scene.name}"`;
    if (!selection.length) throw new Error(`${binding}: missing surface slot "${options.slot}"`);
    let entries = this.sources.get(world);
    if (!entries) {
      this.sources.set(world, (entries = new Map()));
      this.detach.push(world.onRemove(Model3D, (_, id) => this.sources.get(world)?.delete(id)));
    }
    // A detached sample owns its copied positions. Tracking its generation must
    // not keep the model packet alive after asset eviction.
    const prior = entries.get(entity);
    const source =
      prior?.scene.deref() === scene ? prior : { scene: new WeakRef(scene), generation: Symbol() };
    const surface = createModelSurface3D(
      binding,
      source.generation,
      selection.map((part) => capturePart(part, transform)),
      options.weights,
    );
    entries.set(entity, source);
    return surface;
  }
}
