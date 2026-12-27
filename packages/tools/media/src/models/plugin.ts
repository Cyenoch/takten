import { deserialize, serialize } from "node:v8";
import { motionKind } from "@takten/animation/motion";
import { validateModelSelection3D, type ModelDescriptor3D } from "@takten/assets";
import { AssetsServiceKey, type AssetContext } from "@takten/build";
import { definePlugin, sha256Hex } from "@takten/tools-host";
import { voxelKind } from "@takten/voxel/authoring";
import { Effect, Layer } from "effect";

import { cached } from "../cache";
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
      const { Model3D: model, Surface3D: surface, ModelAnimation3D: animation } = components;
      if (
        !model ||
        ![model.source, components.VisibilityRange3D?.base].some(
          (source) =>
            source &&
            typeof source === "object" &&
            "asset" in source &&
            source.asset === "model3d" &&
            source.path === path,
        )
      )
        continue;
      const location = `${file} entity "${id}"`;
      const scene = model.scene as string;
      validateModelSelection3D(location, descriptor, {
        scene,
        clip: animation?.clip as string | undefined,
        material: surface?.slot as string | undefined,
        blend: surface?.alphaMode === "blend",
      });
      if (components.SurfaceOverride3D?.slot)
        validateModelSelection3D(location + " SurfaceOverride3D.slot", descriptor, {
          scene,
          material: String(components.SurfaceOverride3D.slot),
        });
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
            extensions: ["glb", "voxel"],
            async convert(
              { path, content },
              { project, scenes, target, motion, readModelAnimation, signal },
            ) {
              const bytes = await content.bytes();
              try {
                const voxel = path.endsWith(".voxel") ? voxelSource(path, bytes) : undefined;
                const source = voxel ? new TextEncoder().encode(voxelKind.serialize(voxel)) : bytes;
                const options = {
                  descriptorVersion: 2,
                  path,
                  target,
                  readModelAnimation,
                  animationVersion: 2,
                  ...(motion && { motion: sha256Hex(motionKind.serialize(motion)) }),
                };
                const packed = await cached(
                  project,
                  name,
                  source,
                  options,
                  async () => {
                    const result = await deliverModel(path, voxel ?? bytes, motion, signal);
                    const inputs = readModelAnimation
                      ? {
                          ...("targets" in result && { targets: result.targets }),
                          ...(motion && { sockets: motion.sockets, takes: motion.clips }),
                        }
                      : undefined;
                    return serialize(await compileModel(path, result.bytes, inputs));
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
                  name: voxel ? path + ".json" : path,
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
