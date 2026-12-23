import { animationKinds } from "@takten/animation/authoring";
import { CLIP_SUFFIX, MACHINE_SUFFIX, type AnimationSchema } from "@takten/animation/documents";
import { motionKind, type MotionDocument } from "@takten/animation/motion";
import { defineCommand, serializeDataJson, type DataKind } from "@takten/commands";
import { Schema } from "effect";
import { checkBytes, readVoxel } from "./document";
import { applyVoxel } from "./edit";
import { add, invalid } from "./geometry";
import { checkTransition } from "./guards";
import { voxelDocumentSchema, voxelEditSchema, type VoxelDocument } from "./schema";

const file = Schema.String.check(Schema.isPattern(/\.voxel$/));
const expectedDependencies = Schema.optionalKey(
  Schema.Record(
    Schema.NonEmptyString,
    Schema.NullOr(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
  ),
);
const command = defineCommand(
  "voxel.edit",
  "Creates a voxel model or applies guarded changes to its ordered parts and palette.",
  Schema.Union([
    Schema.Struct({ file, expectedDependencies, create: voxelDocumentSchema }),
    Schema.Struct({ file, expectedDependencies, ...voxelEditSchema.fields }),
  ]),
  (draft, input) => {
    draft.expectDependencies(input.expectedDependencies);
    const { file } = input;
    if (draft.kindOf(file)?.suffix !== ".voxel")
      invalid(file, "", "expected a registered .voxel file");
    if ("create" in input) {
      if (draft.data.has(file)) invalid(file, "", "voxel model already exists");
      draft.replaceData(file, input.create);
    } else {
      const doc = draft.dataFile(file) as VoxelDocument;
      const { document, shift } = applyVoxel(doc, input, file);
      draft.replaceData(file, document);
      // Joint pivots use absolute grid coordinates. Socket and key translations use local meters.
      if (shift.some((n) => n !== 0)) {
        for (const [path, data] of draft.data) {
          if (!path.endsWith(motionKind.suffix)) continue;
          const { model, rig } = data as MotionDocument;
          if (file !== draft.assetsDir + "/" + model || rig.kind === "imported") continue;
          const joints = Object.fromEntries(
            Object.entries(rig.joints).map(([id, joint]) => [
              id,
              { ...joint, pivot: add(joint.pivot, shift) },
            ]),
          );
          draft.setData(path, ["rig", "joints"], joints);
        }
      }
    }
  },
  { kinds: [".voxel"] },
);

export const voxelKind: DataKind = {
  suffix: ".voxel",
  commands: [command],
  parse(text, file) {
    checkBytes(text, file);
    return JSON.parse(text);
  },
  normalize(raw, file, previous) {
    const doc = readVoxel(raw, file);
    if (previous) checkTransition(previous as VoxelDocument, doc, {}, file);
    return doc;
  },
  serialize: serializeDataJson,
};

/** The project and browser must edit the same dependencies that the model compiler resolves. */
export function modelDataKinds(authored: readonly DataKind[], schema: AnimationSchema): DataKind[] {
  const existing = new Set(authored.map(({ suffix }) => suffix));
  for (const { suffix } of [voxelKind, motionKind]) {
    if (existing.has(suffix))
      throw new Error(
        `[authoring] ${suffix} is registered by both src/authoring.ts and @takten/media/models`,
      );
  }
  const playback = animationKinds(schema).filter(
    ({ suffix }) => (suffix === CLIP_SUFFIX || suffix === MACHINE_SUFFIX) && !existing.has(suffix),
  );
  return [...authored, voxelKind, motionKind, ...playback];
}
