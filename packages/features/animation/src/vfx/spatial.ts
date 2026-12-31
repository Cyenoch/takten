import {
  Assets,
  DataReader,
  validateModelSelection3D,
  type ModelDescriptor3D,
} from "@takten/assets";
import { bindParticles3D, Billboard3D, Model3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import { bindSpatialProgram } from "@takten/particles/spatial";
import { affine3D, detCos, detSin } from "@takten/math";
import { blendModes, effectLimits as limits, Render } from "@takten/render";
import {
  addTransform3D,
  currentTransform3D,
  sampleTransform3D,
  Transform3D,
} from "@takten/transform";
import { AnimatorContract } from "../layer";
import type { SpatialFactory, SpatialPose, VfxSpatialSource } from "./types";

type ModelSource = Extract<VfxSpatialSource, { model: string }>;

/** Count the selected scene's primitive occurrences, including imported instance arrays. */
export function rigidGeometry(file: string, model: ModelDescriptor3D, source: ModelSource) {
  const scene = source.scene || model.defaultScene;
  validateModelSelection3D(file, model, {
    scene,
    material: source.slot,
    blend: source.alphaMode === "blend",
  });
  const gltf = new DataReader(model.gltf, file);
  const nodes = gltf.at("nodes");
  const accessors = gltf.at("accessors");
  const texturedSlot =
    source.texture && source.slot ? model.materials.indexOf(source.slot) : undefined;
  const pending: DataReader[] = gltf
    .at("scenes")
    .item(model.scenes.indexOf(scene))
    .optional("nodes", (list) => list.list(), []);
  const visited = new Set<number>();
  let triangles = 0;
  let batches = 0;
  while (pending.length) {
    const id = pending.pop()!.integer(0, model.nodeNames.length - 1);
    if (visited.has(id)) continue;
    visited.add(id);
    const node = nodes.item(id);
    for (const child of node.optional("children", (list) => list.list(), [])) pending.push(child);
    if (!node.has("mesh")) continue;
    if (node.has("skin")) node.at("skin").fail("expected a rigid effect model");
    let instances = 1;
    if (node.has("extensions") && node.at("extensions").has("EXT_mesh_gpu_instancing")) {
      const attributes = node.at("extensions").at("EXT_mesh_gpu_instancing").at("attributes");
      const semantic = ["TRANSLATION", "ROTATION", "SCALE"].find((key) => attributes.has(key));
      if (!semantic) return attributes.fail("missing instance transform");
      const attribute = attributes.at(semantic);
      instances = accessors.item(attribute.integer(0)).at("count").integer(1);
    }
    const mesh = gltf.at("meshes").item(node.at("mesh").integer(0));
    for (const primitive of mesh.at("primitives").list()) {
      if (primitive.has("targets")) primitive.at("targets").fail("expected a rigid effect model");
      if (
        texturedSlot !== undefined &&
        primitive.at("material").value === texturedSlot &&
        !primitive.at("attributes").has("TEXCOORD_0")
      ) {
        primitive.fail(`slot "${source.slot}" requires TEXCOORD_0 for "${source.texture}"`);
      }
      const index = primitive.has("indices")
        ? primitive.at("indices")
        : primitive.at("attributes").at("POSITION");
      const count = accessors.item(index.integer(0)).at("count").integer(3);
      triangles += instances * (count / 3);
      batches++;
    }
  }
  if (!batches) throw new Error(`${file} scene "${scene}" has no rigid geometry`);
  if (batches > limits.high.batches || triangles > limits.high.triangles)
    throw new Error(
      `${file} scene "${scene}" exceeds spatial limits (${batches} batches, ${triangles} triangles)`,
    );
  return { batches, triangles };
}

// Yaw about world Y, then pitch about local X and roll about local Z.
function rotation({ pitch, yaw, roll }: SpatialPose) {
  const sx = detSin(pitch / 2),
    cx = detCos(pitch / 2);
  const sy = detSin(yaw / 2),
    cy = detCos(yaw / 2);
  const sz = detSin(roll / 2),
    cz = detCos(roll / 2);
  return {
    qx: sx * cy * cz + cx * sy * sz,
    qy: cx * sy * cz - sx * cy * sz,
    qz: cx * cy * sz - sx * sy * cz,
    qw: cx * cy * cz + sx * sy * sz,
  };
}

export const spatialEffects: SpatialFactory = (app) => {
  const assets = app.get(Assets);
  const render = app.get(Render);
  const prepared = new WeakMap<
    VfxSpatialSource,
    {
      model: number;
      texture: number;
      frames?: number[];
      worldSize?: number;
      batches: number;
      triangles: number;
    }
  >();
  const usage = render.effectUsage;
  const groups = new Map<string, number>();
  let rejection: string | undefined;

  function validate(source: VfxSpatialSource, file: string) {
    const { spatial } = render;
    if (spatial.kind === "disabled" || !app.presentationComponents.has(Model3D.name))
      throw new Error(`${file}: spatial effects require graphics3D and spatial rendering`);
    if (!app.hasPresentation)
      throw new Error(`${file}: spatial effects require presentationEntities`);
    const path =
      "model" in source ? source.texture : "plane" in source ? source.plane : source.billboard;
    const loaded = (name: string) => {
      const handle = assets.byPath("texture", name);
      if (assets.status(handle).state !== "loaded")
        throw new Error(`${file} texture "${name}" is not loaded`);
      return handle;
    };
    if (typeof path === "object") {
      const frames = path.frames.map(loaded);
      const worldSize = path.review?.height ?? path.worldSize;
      prepared.set(source, {
        model: 0,
        texture: frames[0]!,
        frames,
        worldSize,
        batches: 1,
        triangles: 2,
      });
      return;
    }
    const texture = path ? loaded(path) : 0;
    if ("model" in source) {
      const model = assets.byPath("model3d", source.model);
      const descriptor = spatial.model(model);
      if (!descriptor) throw new Error(`${file} model "${source.model}" is not loaded`);
      const cost = rigidGeometry(`${file} model "${source.model}"`, descriptor, source);
      prepared.set(source, { model, texture, ...cost });
    } else {
      prepared.set(source, { model: 0, texture, batches: 1, triangles: 2 });
    }
  }

  return {
    validate,
    sampleAnchor({ world, entity, socket, bone }, alpha) {
      if (!world.isActive(entity) || !world.has(entity, Transform3D)) return undefined;
      const animators = app.tryGet(AnimatorContract);
      const models = (world === app.world ? animators?.simulation : animators?.presentation)
        ?.models;
      if (socket) return models?.socket(entity, socket, alpha);
      const attached = models?.attachment(entity, alpha);
      if (attached === null) return undefined;
      const matrix =
        attached ??
        (alpha === undefined || world !== app.world
          ? currentTransform3D(world, entity)
          : sampleTransform3D(world, entity, alpha));
      if (!bone) return { ...matrix };
      const joint = models?.sample(entity, alpha)?.byId.get(bone);
      if (joint) return affine3D.multiply(affine3D.identity(), matrix, joint.global);
      return undefined;
    },
    bindRecipe: (rows, outputs, layer) => bindSpatialProgram(app, rows, outputs, layer),
    bindProgram(view, output, layer) {
      return bindParticles3D(app, view, [{ kind: "billboard", layer, ...output }]);
    },
    get quality() {
      return render.quality;
    },
    captureModels(layers) {
      const { spatial } = render;
      if (spatial.kind === "disabled") throw new Error("[vfx] spatial rendering is disabled");
      const models = layers.flatMap(({ source }) => {
        if (!("model" in source)) return [];
        const handle = prepared.get(source)!.model;
        return [{ handle, descriptor: spatial.model(handle) }];
      });
      return () => models.every(({ handle, descriptor }) => spatial.model(handle) === descriptor);
    },
    validateLayer(layer, file) {
      if (render.layers.defs[layer]?.space !== "world")
        throw new Error(`${file} play.layer: expected a world render layer, got ${layer}`);
    },
    get rejection() {
      return rejection;
    },
    create(source, layer) {
      const cost = prepared.get(source);
      if (!cost) throw new Error("[vfx] spatial source must be validated before playback");
      const world = app.presentation;
      const limit = limits[render.quality];
      const group = JSON.stringify([layer, source]);
      const first = !groups.has(group);
      rejection = undefined;
      if (world.aliveCount >= world.maxEntities)
        rejection = `presentationEntities (${world.maxEntities})`;
      else if (usage.instances >= limit.instances)
        rejection = `${render.quality} instances (${limit.instances})`;
      else if (first && usage.batches + cost.batches > limit.batches)
        rejection = `${render.quality} batches (${limit.batches})`;
      else if (usage.triangles + cost.triangles > limit.triangles)
        rejection = `${render.quality} triangles (${limit.triangles})`;
      if (rejection) return undefined;
      const entity = world.spawn();
      const surface = !("model" in source) || source.slot !== undefined;
      try {
        addTransform3D(world, entity);
        if ("model" in source) {
          world.add(entity, Model3D, { layer, source: cost.model, scene: source.scene ?? "" });
        } else if ("plane" in source) {
          world.add(entity, Primitive3D, { layer, kind: "plane" });
        } else {
          world.add(entity, Billboard3D, { layer, texture: cost.texture });
        }
        if (surface) {
          world.add(entity, Surface3D, {
            kind: "basic",
            blend: blendModes[source.blend ?? "normal"],
            sourceAlpha: source.sourceAlpha ?? "straight",
            side: "double",
            slot: "model" in source ? (source.slot ?? "") : "",
            texture: "billboard" in source ? 0 : cost.texture,
            alphaMode:
              "billboard" in source
                ? "blend"
                : (source.alphaMode ?? ("plane" in source ? "blend" : "opaque")),
          });
        }
      } catch (cause) {
        world.destroyImmediate(entity);
        throw cause;
      }
      groups.set(group, (groups.get(group) ?? 0) + 1);
      usage.instances++;
      if (first) usage.batches += cost.batches;
      usage.triangles += cost.triangles;
      const worldSize = cost.worldSize ?? 1;
      return {
        entity,
        triangles: cost.triangles,
        update(pose, anchor, phase = 0) {
          const { x, y, z, scale, visible } = pose;
          const scaleX = scale * pose.scaleX;
          const scaleY = scale * pose.scaleY;
          if ("billboard" in source) {
            const point = { x, y, z };
            if (anchor) affine3D.transformPoint(point, anchor, point);
            const size = anchor && affine3D.decompose(anchor);
            world.set(entity, Transform3D, point);
            world.set(entity, Billboard3D, {
              texture: cost.frames
                ? cost.frames[
                    Math.min(cost.frames.length - 1, Math.floor(phase * cost.frames.length + 1e-9))
                  ]!
                : cost.texture,
              width: worldSize * scaleX * (size?.scaleX ?? 1),
              height: worldSize * scaleY * (size?.scaleY ?? 1),
              visible,
            });
          } else {
            // A layer can animate through zero scale. Compose the rigid pose first.
            let transform = { x, y, z, ...rotation(pose), scaleX: 1, scaleY: 1, scaleZ: 1 };
            if (anchor) {
              const local = affine3D.fromTRS(affine3D.identity(), transform);
              transform = affine3D.decompose(affine3D.multiply(local, anchor, local));
            }
            transform.scaleX *= scaleX;
            transform.scaleY *= scaleY;
            transform.scaleZ *= scale * pose.scaleZ;
            world.set(entity, Transform3D, transform);
            if ("model" in source) world.set(entity, Model3D, { visible });
            else world.set(entity, Primitive3D, { visible });
          }
          if (surface)
            world.set(entity, Surface3D, {
              color: pose.tint,
              opacity: pose.opacity,
              alphaCutoff: pose.cutoff,
            });
        },
        release() {
          if (!world.destroyImmediate(entity)) return;
          usage.instances--;
          const left = groups.get(group)! - 1;
          if (left) groups.set(group, left);
          else {
            groups.delete(group);
            usage.batches -= cost.batches;
          }
          usage.triangles -= cost.triangles;
        },
      };
    },
  };
};
