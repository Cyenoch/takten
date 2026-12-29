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
import type { NativeSpatialScene } from "./spatialScene";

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

/** Ordinary images start on the top row. Material files already have bottom-left UVs. */
export function withImage(material: SpatialMaterial, image?: NativeTextureEntry): SpatialMaterial {
  if (!image && !material.normalMap && !material.emissiveMap) return material;
  if (material.program || image?.layers) return { ...material, texture: image?.texId };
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

type TerrainSurface = ReturnType<NativeSpatialScene["terrainSurface"]>;

function layeredSurface(
  render: NativeRender,
  entity: EntityId,
  terrain: TerrainSurface,
  source: SpatialMaterial,
  image?: NativeTextureEntry,
): SpatialMaterial {
  const { slot, shader, values } = terrain;
  const label = `[render-native] entity ${entity} TerrainSurface3D slot "${slot}"`;
  if (source.kind === "basic" || (source.alphaMode ?? "opaque") !== "opaque")
    throw new Error(label + " requires an opaque lit material");
  if ((slot && !source.texture) || (image && (image.layers ?? 1) > 1))
    throw new Error(label + " requires a base color image");
  const layers = render.spatialImage(values.layers!);
  if (layers && (layers.layers ?? 0) < 4)
    throw new Error(label + " requires at least four RGBA8 layers in a *.layers.png texture");
  if (!layers || !source.texture) return source;
  // The host converts top-down image pages for managed map() sampling. Transform
  // the already cropped UV along with the page. Model and material UVs are ready.
  const result = {
    ...source,
    program: { ...values, shader, map: source.texture, layers: layers.texId },
  };
  if (image?.pageKey) {
    result.uvScaleY = -source.uvScaleY!;
    result.uvOffsetY = 1 - source.uvOffsetY!;
  }
  return result;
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
  terrain?: TerrainSurface,
  scene?: NativeModelScene,
  billboard?: number,
): readonly SpatialMaterial[] | undefined {
  const data = world.has(entity, Surface3D) ? world.get(entity, Surface3D) : undefined;
  const change = world.has(entity, SurfaceOverride3D)
    ? world.get(entity, SurfaceOverride3D)
    : undefined;
  if (!data && !change && !terrain && billboard === undefined) return scene ? undefined : plain;

  // Slot materials belong to the model scene, independent of each instance's pose.
  // Only explicit component values and committed inputs vary within this frame.
  const binding = data?.shader ? bindings?.get(entity) : undefined;
  const key =
    !data && !change && !terrain
      ? billboard!
      : JSON.stringify([data, change, billboard, binding?.values, terrain?.slot, terrain?.values]);
  let table = cache.get(scene);
  if (!table) cache.set(scene, (table = new Map()));
  const prior = table.get(key);
  if (prior) return prior;
  const parts = scene?.parts;
  if (terrain) {
    if (parts) {
      if (
        !terrain.slot ||
        data?.slot === terrain.slot ||
        !parts.some((part) => part.slot === terrain.slot)
      )
        throw new Error(
          `[render-native] entity ${entity} TerrainSurface3D requires a distinct model slot "${terrain.slot}"`,
        );
    } else if (terrain.slot || !data?.texture || data.shader) {
      throw new Error(
        `[render-native] entity ${entity} TerrainSurface3D requires Surface3D.texture without a slot or shader on Terrain3D`,
      );
    }
  }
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
  const image = render.spatialImage(billboard ?? data?.texture ?? 0);
  replacement = withImage(replacement, image);
  if (!parts) {
    if (data?.slot || change?.slot)
      throw new Error("[render-native] entity " + entity + " material slot requires Model3D");
    if (terrain) replacement = layeredSurface(render, entity, terrain, replacement, image);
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
  // Instances of a primitive share one resolved material and stay in the same draw.
  const materials = terrain || change ? new Map<SpatialMaterial, SpatialMaterial>() : undefined;
  const resolved = parts.map(({ slot, material }) => {
    const cached = materials?.get(material);
    if (cached) return cached;
    let result = data?.slot === slot ? replacement : material;
    if (terrain?.slot === slot) result = layeredSurface(render, entity, terrain, result);
    if (change && (!change.slot || change.slot === slot)) result = overrideMaterial(result, change);
    materials?.set(material, result);
    return result;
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
  outfit: number;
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
    outfit: number,
    parts: readonly NativeModelPart[],
    transform: Affine3D,
    options: ModelSurfaceOptions,
  ) {
    const selection = parts.filter(
      (part) => part.triangles && (options.slot === undefined || part.slot === options.slot),
    );
    const binding = `[render-native] entity ${entity} Model3D scene "${scene.name}"`;
    if (!selection.length) {
      if (options.slot === undefined) throw new Error(`${binding}: missing model surface`);
      throw new Error(`${binding}: missing surface slot "${options.slot}"`);
    }
    let entries = this.sources.get(world);
    if (!entries) {
      this.sources.set(world, (entries = new Map()));
      this.detach.push(world.onRemove(Model3D, (_, id) => this.sources.get(world)?.delete(id)));
    }
    // A detached sample owns its copied positions. Tracking its generation must
    // not keep the model packet alive after asset eviction.
    const prior = entries.get(entity);
    const source =
      prior?.scene.deref() === scene && prior.outfit === outfit
        ? prior
        : { scene: new WeakRef(scene), outfit, generation: Symbol() };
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
