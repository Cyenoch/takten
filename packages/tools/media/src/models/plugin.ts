import { deserialize, serialize } from "node:v8";
import { motionKind } from "@takten/animation/motion";
import { validateModelSelection3D, type ModelDescriptor3D } from "@takten/assets";
import { AssetsServiceKey, type AssetContext } from "@takten/build";
import { modelLevelKind, type ModelLevel } from "@takten/build/model-level";
import { parseData } from "@takten/commands";
import { definePlugin, sha256Hex } from "@takten/tools-host";
import { voxelKind } from "@takten/voxel/authoring";
import { Effect, Layer } from "effect";

import { cached, toolVersion } from "../cache";
import { compileModel } from "./compile";
import { deliverModel, voxelSource } from "./deliver";

export const name = "models";

// Compiled entities include inherited prefab fields and the overrides of each placement.
function checkSelections(
  path: string,
  descriptor: ModelDescriptor3D,
  scenes: AssetContext["scenes"],
) {
  for (const { file, entities, presentation } of Object.values(scenes ?? {})) {
    for (const { id, components } of [...entities, ...(presentation?.entities ?? [])]) {
      const {
        Model3D: model,
        Surface3D: surface,
        ModelAnimation3D: animation,
        Outline3D: outline,
      } = components;
      if (!model) continue;
      const matches = (source: unknown) =>
        source !== null &&
        typeof source === "object" &&
        "asset" in source &&
        source.asset === "model3d" &&
        "path" in source &&
        source.path === path;
      const displayed =
        matches(model.skin || model.source) || matches(components.VisibilityRange3D?.base);
      if (!displayed && !matches(model.source)) continue;
      const location = `${file} entity "${id}"`;
      const scene = model.scene as string;
      validateModelSelection3D(location, descriptor, {
        scene,
        outfit: displayed ? (model.outfit as number | undefined) : undefined,
        clip: animation?.clip as string | undefined,
        part: displayed && outline?.scope !== "subtree" ? String(outline?.part ?? "") : undefined,
        material: displayed ? (surface?.slot as string | undefined) : undefined,
        blend: displayed && surface?.alphaMode === "blend",
      });
      for (const key of ["SurfaceOverride3D", "Foliage3D", "TerrainSurface3D"]) {
        const slot = displayed && components[key]?.slot;
        if (slot)
          validateModelSelection3D(location + " " + key + ".slot", descriptor, {
            scene,
            material: String(slot),
          });
      }
      if (animation?.clip2) {
        validateModelSelection3D(location + " ModelAnimation3D.clip2", descriptor, {
          scene,
          clip: animation.clip2 as string,
        });
      }
    }
  }
}

export const modelsPlugin = definePlugin({
  name,
  requires: [AssetsServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const assets = yield* AssetsServiceKey;
        yield* assets.importer(
          name,
          {
            kind: "model3d",
            extensions: ["glb", "voxel", "lod"],
            async convert({ path, content }, context) {
              const { project, scenes, target, motion, readModelAnimation, signal } = context;
              const bytes = await content.bytes();
              try {
                const voxel = path.endsWith(".voxel") ? voxelSource(path, bytes) : undefined;
                const level = /\.lod$/i.test(path)
                  ? (parseData(
                      modelLevelKind,
                      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
                      path,
                    ) as ModelLevel)
                  : undefined;
                const source = level
                  ? await context.readModelSource!(level.source)
                  : voxel
                    ? new TextEncoder().encode(voxelKind.serialize(voxel))
                    : bytes;
                const options = {
                  descriptorVersion: 3,
                  path,
                  target,
                  readModelAnimation,
                  animationVersion: 2,
                  ...(level && {
                    level,
                    simplifier: toolVersion("meshoptimizer"),
                    transform: toolVersion("@gltf-transform/functions"),
                  }),
                  ...(motion && { motion: sha256Hex(motionKind.serialize(motion)) }),
                };
                const packed = await cached(
                  project,
                  name,
                  source,
                  options,
                  async () => {
                    const result = await deliverModel(
                      level?.source ?? path,
                      voxel ?? source,
                      motion,
                      signal,
                    );
                    const inputs = readModelAnimation
                      ? {
                          ...("targets" in result && { targets: result.targets }),
                          ...(motion && { sockets: motion.sockets, takes: motion.clips }),
                        }
                      : undefined;
                    return serialize(await compileModel(path, result.bytes, inputs, level));
                  },
                  signal,
                );
                const {
                  descriptor,
                  siblings,
                  modelAnimation,
                }: Awaited<ReturnType<typeof compileModel>> = deserialize(packed);
                checkSelections(path, descriptor, scenes);
                return {
                  name: voxel || level ? path + ".json" : path,
                  ...(level && { levelSource: level.source }),
                  content: new Blob([JSON.stringify(descriptor)], { type: "application/json" }),
                  siblings,
                  ...(modelAnimation && { modelAnimation }),
                };
              } catch (cause) {
                throw new Error(
                  `[models] ${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
                  { cause },
                );
              }
            },
          },
          name,
        );
      }),
    ),
});

export default modelsPlugin;
