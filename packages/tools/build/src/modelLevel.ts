import { animationKinds } from "@takten/animation/authoring";
import { CLIP_SUFFIX, MACHINE_SUFFIX, type AnimationSchema } from "@takten/animation/documents";
import { motionKind } from "@takten/animation/motion";
import { serializeDataJson, type DataKind } from "@takten/commands";
import { DocumentError } from "@takten/scene";
import { voxelKind } from "@takten/voxel/authoring";
import { Result, Schema } from "effect";

const recipe = Schema.Struct({
  source: Schema.NonEmptyString.check(Schema.isPattern(/\.glb$/i)),
  scene: Schema.optionalKey(Schema.NonEmptyString),
  ratio: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThan(1))),
  error: Schema.Finite.check(Schema.isGreaterThan(0)),
});

export type ModelLevel = typeof recipe.Type;

/** The editable recipe is an asset. Its runtime value is a compiled rigid model. */
export const modelLevelKind: DataKind = {
  suffix: ".lod",
  normalize(raw, file) {
    const decoded = Schema.decodeUnknownResult(recipe)(raw, { onExcessProperty: "error" });
    if (Result.isFailure(decoded))
      throw new DocumentError({ issues: [{ file, path: "", message: decoded.failure.message }] });
    return decoded.success;
  },
  serialize: serializeDataJson,
  assets: (data) => [{ path: ["source"], asset: (data as ModelLevel).source }],
};

/** The project and browser must edit the same dependencies that the model compiler resolves. */
export function modelDataKinds(authored: readonly DataKind[], schema: AnimationSchema): DataKind[] {
  const existing = new Set(authored.map(({ suffix }) => suffix));
  const managed = [voxelKind, motionKind, modelLevelKind];
  for (const { suffix } of managed) {
    if (existing.has(suffix))
      throw new Error(
        `[authoring] ${suffix} is registered by both src/authoring.ts and @takten/media/models`,
      );
  }
  const playback = animationKinds(schema).filter(
    ({ suffix }) => (suffix === CLIP_SUFFIX || suffix === MACHINE_SUFFIX) && !existing.has(suffix),
  );
  return [...authored, ...managed, ...playback];
}
