import { deserialize, serialize } from "node:v8";
import { validateModelSelection3D, type ModelDescriptor3D } from "@takten/assets";
import { AssetsServiceKey, type AssetContext } from "@takten/build";
import { definePlugin } from "@takten/tools-host";
import { Effect, Layer } from "effect";

import { cached } from "../cache";
import { compileModel } from "./compile";

export const name = "models";

// Compiled entities include inherited prefab fields and the overrides of each placement.
function checkSelections(
  path: string,
  descriptor: ModelDescriptor3D,
  scenes: AssetContext["scenes"],
) {
  for (const { file, entities } of Object.values(scenes ?? {})) {
    for (const { id, components } of entities) {
      const { Model3D: model, Surface3D: surface, ModelAnimation3D: animation } = components;
      const source = model?.source;
      if (
        !source ||
        typeof source !== "object" ||
        !("asset" in source) ||
        source.asset !== "model3d" ||
        source.path !== path
      )
        continue;
      const location = `${file} entity "${id}"`;
      const scene = model!.scene as string;
      validateModelSelection3D(location, descriptor, {
        scene,
        clip: animation?.clip as string | undefined,
        material: surface?.slot as string | undefined,
        blend: surface?.alphaMode === "blend",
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
            extensions: ["glb"],
            async convert({ path, content }, { project, scenes }) {
              const bytes = await content.bytes();
              try {
                const packed = await cached(project, name, bytes, { path }, async () =>
                  serialize(await compileModel(path, bytes)),
                );
                const { descriptor, siblings }: Awaited<ReturnType<typeof compileModel>> =
                  deserialize(packed);
                checkSelections(path, descriptor, scenes);
                return {
                  name: path,
                  content: new Blob([JSON.stringify(descriptor)], { type: "application/json" }),
                  siblings,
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
