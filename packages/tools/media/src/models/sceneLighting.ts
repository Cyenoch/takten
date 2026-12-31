import { materialTextureKind } from "@takten/assets";
import { SurfaceField } from "@takten/graphics3d";
import { affine3D, type Affine3D, type Vec3 } from "@takten/math";
import {
  authoredTransform3D,
  buildResolvedScene,
  documentKind,
  type SceneData,
} from "@takten/scene";
import type { ProjectDocuments } from "@takten/session";
import type { VoxelDocument } from "@takten/voxel";
import { BoxGeometry, Color, CylinderGeometry, PlaneGeometry, SphereGeometry } from "three";
import { deliverModel } from "./deliver";
import { bakeDirectionalShadow } from "./directionalShadow";
import { decodeTexture } from "./gltfGeometry";
import type { LightProbeEmitter3D } from "./probeBake";
import { cachedLightProbeVolume } from "./probeCache";
import { linearColor } from "./probeScene";
import {
  lightProbeSurfaces,
  type LightProbeSurface3D,
  type LightProbeTexture3D,
} from "./probeSurfaces";

type Components = SceneData["entities"][number]["components"];
type Fields = Components[string];
const channels = ["texture", "normalMap", "metalnessMap", "emissiveMap"] as const;
type Maps = Partial<Record<(typeof channels)[number], Awaited<ReturnType<typeof decodeTexture>>>>;
export type SceneLightingRequest = {
  file: string;
  target: string;
  surfaces: readonly string[];
  expectedRevision?: string;
} & (
  | { kind: "shadow"; side: number }
  | { kind: "probe"; size: Vec3; resolution: Vec3; emitters: readonly string[] }
);

function primitiveSurface(kind: string, world: Affine3D, castShadow: boolean): LightProbeSurface3D {
  const mesh =
    kind === "box"
      ? new BoxGeometry()
      : kind === "sphere"
        ? new SphereGeometry(0.5)
        : kind === "cylinder"
          ? new CylinderGeometry(0.5, 0.5)
          : new PlaneGeometry();
  return {
    world,
    castShadow,
    positions: Float32Array.from(mesh.getAttribute("position").array),
    normals: Float32Array.from(mesh.getAttribute("normal").array),
    uv: Float32Array.from(mesh.getAttribute("uv").array),
    indices: Uint32Array.from(mesh.getIndex()!.array),
  };
}

function replacement(
  fields: Fields,
  base: LightProbeSurface3D,
  where: string,
  shadow: boolean,
  images: Maps,
): LightProbeSurface3D {
  const { world, castShadow, positions, indices, normals, tangents, slot } = base;
  const { kind, alphaMode, side } = fields;
  const refuse = (key: string): never => {
    throw new Error(where + ": cannot bake Surface3D." + key);
  };
  if (fields.shader) refuse("shader");
  if (kind === "physical" && fields.transmission) refuse("transmission");
  if (alphaMode !== "opaque" && alphaMode !== "mask" && alphaMode !== "blend")
    return refuse("alphaMode " + alphaMode);
  const maps: Partial<Record<(typeof channels)[number], LightProbeTexture3D>> = {};
  if (!shadow) {
    if (side === "back") refuse("side back");
    if (kind === "toon") refuse("kind toon");
    if (fields.subsurfaceMode !== "none") refuse("subsurfaceMode");
    for (const key of ["lightMap", "detailMap", "detailNormalMap", "hexTiling"])
      if (fields[key]) refuse(key);
    if (fields.heightMap && fields.parallaxScale) refuse("heightMap");
    const { wrapU, wrapV } = fields;
    const isWrap = (value: unknown) =>
      value === "clamp" || value === "repeat" || value === "mirror";
    if (!isWrap(wrapU) || !isWrap(wrapV)) return refuse("wrap");
    let uv: Float32Array | undefined;
    for (const key of channels) {
      const image = images[key];
      if (!image) continue;
      if (!base.uv) return refuse(key + " without UV0");
      // The renderer uses bottom-up project textures. Probe maps address the top row first.
      uv ??= base.uv.map((value, i) =>
        i % 2
          ? 1 - (value * Number(fields.uvScaleY) + Number(fields.uvOffsetY))
          : value * Number(fields.uvScaleX) + Number(fields.uvOffsetX),
      );
      maps[key] = {
        uv,
        pixels: image.data,
        width: image.info.width,
        height: image.info.height,
        wrapU,
        wrapV,
      };
    }
  }
  return {
    ...maps,
    world,
    castShadow,
    positions,
    indices,
    normals,
    tangents,
    slot,
    alphaMode,
    doubleSided: side === "double",
    unlit: kind === "basic",
    color: Number(fields.color),
    opacity: Number(fields.opacity),
    alphaCutoff: Number(fields.alphaCutoff),
    metalness: Number(fields.metalness),
    emissive: kind === "basic" ? 0 : Number(fields.emissive),
    emissiveIntensity: Number(fields.emissiveIntensity),
  };
}

function inherit(base: LightProbeSurface3D, override: Fields): LightProbeSurface3D {
  const mask = Number(override.fields);
  const result = { ...base };
  if (mask & SurfaceField.Tint) {
    const tint = new Color(Number(override.tint));
    if (typeof base.color === "number")
      result.color = new Color(base.color).multiply(tint).getHex();
    else {
      const [r, g, b] = linearColor(base.color ?? 0xffffff, "color");
      result.color = [r * tint.r, g * tint.g, b * tint.b];
    }
  }
  if (mask & SurfaceField.Opacity) result.opacity = (base.opacity ?? 1) * Number(override.opacity);
  if (mask & SurfaceField.Metalness) result.metalness = Number(override.metalness);
  if (mask & SurfaceField.Emission)
    result.emissiveIntensity = (base.emissiveIntensity ?? 1) * Number(override.emission);
  if (mask & SurfaceField.Cutoff && base.alphaMode === "mask")
    result.alphaCutoff = Number(override.cutoff);
  return result;
}

function effectiveSurfaces(
  input: LightProbeSurface3D[],
  parts: Components,
  where: string,
  shadow: boolean,
  images: Maps,
) {
  const { Surface3D: surface, SurfaceOverride3D: override } = parts;
  if (surface && !input.some((s) => (s.slot ?? "") === surface.slot))
    throw new Error(where + ": unknown Surface3D.slot " + (surface.slot || "(default)"));
  if (override?.slot && !input.some((s) => s.slot === override.slot))
    throw new Error(where + ": unknown SurfaceOverride3D.slot " + override.slot);
  return input.map((base) => {
    const slot = base.slot ?? "";
    const location = where + " slot " + (slot || "(default)");
    let current =
      surface?.slot === slot ? replacement(surface, base, location, shadow, images) : base;
    if (current.transmission) throw new Error(location + ": cannot bake imported transmission");
    if (override && (!override.slot || override.slot === slot))
      current = inherit(current, override);
    if (shadow && current.alphaMode && current.alphaMode !== "opaque")
      throw new Error(
        location + ": directional shadows require opaque casters, got " + current.alphaMode,
      );
    return current;
  });
}

/** Runtime evaluates nine coefficients at normalize(Mᵀ n). Only a similarity preserves
 * the angles between those normals and the baker's uniformly sampled local rays. */
function probeScale(world: Affine3D, where: string) {
  const message =
    where +
    ": LightProbeVolume3D baking requires uniform world scale without shear. " +
    "Reset scale on the volume and its parents, then adjust Size (m).";
  let pose;
  try {
    pose = affine3D.decompose(world);
  } catch (cause) {
    throw new Error(message, { cause });
  }
  const scale = Math.abs(pose.scaleX);
  if (Math.max(Math.abs(pose.scaleY - scale), Math.abs(pose.scaleZ - scale)) > scale * 1e-6)
    throw new Error(message);
  return scale;
}

/** Resolve occurrences before the revision scan so only the requested source bytes stay alive. */
export async function sceneLightingInputs(
  documents: ProjectDocuments,
  request: SceneLightingRequest,
  signal?: AbortSignal,
) {
  const { file, target } = request;
  if (documentKind(file) !== "scene") throw new Error(file + ": select a scene");
  const ids = new Set(request.surfaces);
  if (!ids.size || ids.size !== request.surfaces.length)
    throw new Error(file + ": choose distinct stationary surfaces");
  const { revision, scene, binaries, assetsDir, data } = await documents.inspect(
    request.expectedRevision,
    ({ revision }, _, session, binaries) => ({
      revision,
      scene: buildResolvedScene(session.resolve(file), session.registry, true),
      binaries,
      assetsDir: session.assetsDir,
      data: session.data,
    }),
    (session) => {
      signal?.throwIfAborted();
      const resolved = session.resolve(file);
      const paths = [];
      for (const id of ids) {
        const entity = resolved.entities.get(id);
        const model = entity?.presentation?.Model3D ?? entity?.components.Model3D;
        if (typeof model?.source === "string" && /\.glb$/i.test(model.source))
          paths.push(session.assetsDir + "/" + model.source);
        const surface = entity?.presentation?.Surface3D ?? entity?.components.Surface3D;
        if (surface && request.kind === "probe")
          for (const key of channels) {
            const path = surface[key];
            if (typeof path === "string" && path) paths.push(session.assetsDir + "/" + path);
          }
      }
      return paths;
    },
  );
  const indices = new Map(scene.entities.map(({ id }, i) => [id, i]));
  function placement(id: string) {
    const index = indices.get(id);
    if (index === undefined) throw new Error(file + "#" + id + ": missing occurrence");
    const parts = scene.entities[index]!.components;
    if (!parts.Transform3D || parts.SocketAttachment3D)
      throw new Error(file + "#" + id + ": expected a fixed Transform3D");
    return { parts, world: authoredTransform3D(scene, index) };
  }
  const selected = placement(target);
  const shadow = request.kind === "shadow";
  if (shadow ? selected.parts.Light3D?.kind !== "directional" : !selected.parts.LightProbeVolume3D)
    throw new Error(
      file + "#" + target + ": expected " + (shadow ? "a directional light" : "a probe volume"),
    );
  const metersPerUnit = shadow ? 1 : probeScale(selected.world, file + "#" + target);
  const local = shadow ? undefined : affine3D.invert(affine3D.identity(), selected.world);
  const surfaces: LightProbeSurface3D[] = [];
  const scenes = new Map<string, LightProbeSurface3D[]>();
  const textures = new Map<string, Awaited<ReturnType<typeof decodeTexture>>>();
  const sources: Record<string, string> = {};
  for (const id of ids) {
    signal?.throwIfAborted();
    const { parts, world } = placement(id);
    const where = file + "#" + id;
    const { Model3D: model, Primitive3D: primitive, ModelAnimation3D: motion } = parts;
    const drawable = model ?? primitive;
    if (!drawable || (model && primitive))
      throw new Error(where + ": choose one model or primitive");
    if (
      motion?.clip ||
      motion?.clip2 ||
      parts.Foliage3D ||
      parts.Water3D ||
      parts.TerrainSurface3D ||
      model?.outfit ||
      model?.skin
    )
      throw new Error(
        where +
          " slot " +
          (parts.TerrainSurface3D?.slot ||
            parts.Foliage3D?.slot ||
            parts.Surface3D?.slot ||
            "(default)") +
          ": expected a fixed surface in the authored pose",
      );
    const castShadow = !!drawable.castShadow;
    if (shadow && !castShadow) throw new Error(where + ": enable castShadow before baking");
    const transform = local ? affine3D.multiply(affine3D.identity(), local, world) : world;
    let input: LightProbeSurface3D[];
    if (model) {
      const source = model.source;
      if (!source || typeof source !== "object" || !("path" in source))
        throw new Error(where + ": missing Model3D.source");
      const path = assetsDir + "/" + source.path;
      const key = JSON.stringify([path, model.scene]);
      let original = scenes.get(key);
      if (!original) {
        const voxel = source.path.endsWith(".voxel") && data.get(path);
        const binary = binaries.get(path);
        const bytes = voxel
          ? (await deliverModel(source.path, voxel as VoxelDocument, undefined, signal)).bytes
          : binary?.bytes;
        if (!bytes) throw new Error(where + ": expected a GLB or voxel source at " + path);
        if (binary) sources[source.path] = binary.digest;
        original = await lightProbeSurfaces(bytes, {
          name: where + " " + path,
          scene: String(model.scene),
        });
        if (!original.length) throw new Error(where + ": empty GLB scene in " + path);
        scenes.set(key, original);
      }
      input = original.map((surface) => ({
        ...surface,
        castShadow,
        world: affine3D.multiply(affine3D.identity(), transform, surface.world),
      }));
    } else input = [primitiveSurface(String(drawable.kind), transform, castShadow)];
    const images: Maps = {};
    const surface = parts.Surface3D;
    if (surface && !shadow)
      for (const key of channels) {
        const asset = surface[key];
        if (!asset || (surface.kind === "basic" && key !== "texture")) continue;
        const path = typeof asset === "object" && "path" in asset ? asset.path : "";
        const binary = binaries.get(assetsDir + "/" + path);
        const at =
          where + " slot " + (surface.slot || "(default)") + " Surface3D." + key + " " + path;
        if (!binary || materialTextureKind(path) === "layers")
          throw new Error(at + ": expected a fixed image with UV0");
        sources[path] = binary.digest;
        let image = textures.get(path);
        if (!image) {
          try {
            image = await decodeTexture(binary.bytes);
          } catch (cause) {
            throw new Error(at + ": " + String(cause), { cause });
          }
          textures.set(path, image);
        }
        images[key] = image;
      }
    for (const item of effectiveSurfaces(input, parts, where, shadow, images)) surfaces.push(item);
  }
  return { revision, sources, surfaces, selected, local, metersPerUnit, placement };
}

export async function bakeSceneLighting(
  { project, documents }: { project: { root: string }; documents: ProjectDocuments },
  request: SceneLightingRequest,
  signal?: AbortSignal,
) {
  const { revision, sources, surfaces, selected, local, metersPerUnit, placement } =
    await sceneLightingInputs(documents, request, signal);
  signal?.throwIfAborted();
  if (request.kind === "probe") {
    if (new Set(request.emitters).size !== request.emitters.length)
      throw new Error(request.file + ": duplicate emitter");
    const lights = request.emitters.map((id): LightProbeEmitter3D => {
      const { parts, world } = placement(id);
      const light = parts.Light3D;
      const kind = light?.kind;
      if (!light || (kind !== "point" && kind !== "spot" && kind !== "directional"))
        throw new Error(
          request.file +
            "#" +
            id +
            ": expected a point, spot or directional emitter, got " +
            (kind ?? "no Light3D"),
        );
      const m = affine3D.multiply(affine3D.identity(), local!, world);
      const direction = { x: -m.m02, y: -m.m12, z: -m.m22 };
      const power = { color: Number(light.color), intensity: Number(light.intensity) };
      if (kind === "directional") return { kind, ...power, direction };
      const source = {
        ...power,
        position: { x: m.m03, y: m.m13, z: m.m23 },
        range: Number(light.range),
      };
      if (kind === "point") return { kind, ...source };
      return {
        kind,
        ...source,
        direction,
        angle: Number(light.angle),
        penumbra: Number(light.penumbra),
      };
    });
    const { size, resolution } = request;
    const result = await cachedLightProbeVolume(
      project.root,
      { size, resolution, surfaces, lights, metersPerUnit },
      signal,
    );
    signal?.throwIfAborted();
    await documents.snapshot(revision);
    return {
      kind: request.kind,
      revision,
      sources,
      name: String(selected.parts.LightProbeVolume3D!.source),
      ...result,
    };
  }
  const { m02: x, m12: y, m22: z } = selected.world;
  const { bakedTexelSize, bakedHeightUnit } = selected.parts.Light3D!;
  const bytes = await bakeDirectionalShadow(
    surfaces,
    { x, y, z },
    {
      side: request.side,
      bakedTexelSize: Number(bakedTexelSize),
      bakedHeightUnit: Number(bakedHeightUnit),
    },
    signal,
  );
  signal?.throwIfAborted();
  await documents.snapshot(revision);
  return { kind: request.kind, revision, sources, bytes };
}
