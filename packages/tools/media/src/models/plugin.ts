import { deserialize, serialize } from "node:v8";
import { motionKind } from "@takten/animation/motion";
import {
  decodeEnvironment,
  validateModelSelection3D,
  type ModelDescriptor3D,
} from "@takten/assets";
import { AssetsServiceKey, type AssetContext } from "@takten/build";
import { modelLevelKind, type ModelLevel } from "@takten/build/model-level";
import { parseData } from "@takten/commands";
import { definePlugin, isMiniGameTarget, matchesAny, sha256Hex } from "@takten/tools-host";
import { voxelKind } from "@takten/voxel/authoring";
import { Effect, Layer, Schema } from "effect";
import { FloatType } from "three";
import { EXRLoader } from "three/addons/loaders/EXRLoader.js";
import { HDRLoader } from "three/addons/loaders/HDRLoader.js";

import { cached } from "../cache";
import { Config as TexturesConfig } from "../textures/plugin";
import { compileModel } from "./compile";
import { deliverModel, voxelSource } from "./deliver";

export const name = "models";

const compressionMode = Schema.Literals(["meshopt", "quantize", "none"]);
export const Config = Schema.Struct({
  compression: Schema.optionalKey(
    Schema.Union([
      compressionMode,
      Schema.Struct({
        web: Schema.optionalKey(compressionMode),
        native: Schema.optionalKey(compressionMode),
        wechat: Schema.optionalKey(compressionMode),
        douyin: Schema.optionalKey(compressionMode),
      }),
    ]),
  ),
});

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
  Config,
  requires: [AssetsServiceKey],
  layer: ({ compression }) =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const assets = yield* AssetsServiceKey;
        yield* assets.importer(
          "environment",
          {
            kind: "texture",
            extensions: ["hdr", "exr"],
            async convert({ path, content }, { target }) {
              decodeEnvironment(path, await content.bytes(), {
                hdr: new HDRLoader().setDataType(FloatType),
                exr: new EXRLoader().setDataType(FloatType),
              });
              return { name: isMiniGameTarget(target) ? path + ".bin" : path, content };
            },
          },
          name,
        );
        yield* assets.importer(
          name,
          {
            kind: "model3d",
            extensions: ["glb", "voxel", "lod"],
            async convert({ path, content }, context) {
              const { project, scenes, target, motion, readModelAnimation, signal } = context;
              const bytes = await content.bytes();
              try {
                const platform = target === "dev" ? "web" : target;
                const configured =
                  typeof compression === "string" ? compression : compression?.[platform];
                const mode = configured ?? (isMiniGameTarget(platform) ? "quantize" : "auto");
                if (mode === "meshopt" && isMiniGameTarget(platform))
                  throw new Error(
                    `config.compression: ${platform} loads WebAssembly from packaged paths. Select quantize or none.`,
                  );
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
                const textures = project.config.plugins.find(
                  (p) => p.use === "@takten/media/textures",
                );
                const astc =
                  textures && target !== "dev" && target !== "native"
                    ? Schema.decodeUnknownSync(TexturesConfig)(textures.config).astc.find((rule) =>
                        matchesAny(rule.include, path),
                      )
                    : undefined;
                if (astc && (!astc.mipmaps || astc.role === "data" || astc.normalMap))
                  throw new Error("model color textures require mipmaps: true and role: color");
                const options = {
                  astc,
                  descriptorVersion: 4,
                  compression: mode,
                  path,
                  target,
                  readModelAnimation,
                  animationVersion: 2,
                  level,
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
                    return serialize(
                      await compileModel(path, result.bytes, inputs, level, astc, mode, signal),
                    );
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
                  modelInput: {
                    target,
                    bytes,
                    ...(level && { levelBytes: source }),
                    ...(motion && { motion }),
                    ...(readModelAnimation && { readModelAnimation }),
                  },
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
