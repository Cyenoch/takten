import { DataError } from "@takten/assets";
import {
  CommandError,
  dataEqual,
  defineCommand,
  serializeDataJson,
  type DataKind,
} from "@takten/commands";
import { DocumentError, jsonPointer } from "@takten/scene";
import { Schema as S } from "effect";
import { editFields, editInput, type MotionEditInput } from "./changes";
import { motionRemovalCheck, motionSuffix, renameMotionSelectors } from "./selectors";
import { sampleMotion } from "../pose";
import { keyPose, solvePose } from "../poseEdit";
import { checkMotionFile, checkMotionSize, id, readMotion, vector } from "./read";
import { changeRig, get } from "../rig";
import { changeTimeline, resampleRotation } from "../tracks";
import type { MotionDocument, MotionGrid } from "../types";

const decode = S.decodeUnknownSync(editInput, { onExcessProperty: "error" });
const gridSchema = S.Struct({
  parts: S.Record(S.String, S.Unknown),
  pivot: vector,
  cellSize: S.Finite.check(S.isGreaterThan(0)),
});
const readGrid = S.decodeUnknownSync(gridSchema);

function ancestry(doc: MotionDocument, id: string) {
  const rig = doc.rig;
  const nodes = rig.kind === "imported" ? rig.targets : rig.joints;
  const chain: string[] = [];
  let cursor: string | undefined = id;
  while (cursor) {
    chain.push(cursor);
    cursor = get<{ parent?: string }>(nodes, cursor).parent;
  }
  return chain;
}

function influences(doc: MotionDocument, target: string) {
  const rig = doc.rig;
  const nodes = rig.kind === "imported" ? rig.targets : rig.joints;
  const parents = ancestry(doc, target);
  const clips = Object.entries(doc.clips).flatMap(([key, clip]) => {
    const tracks = clip.tracks.filter((t) => parents.includes(t.target));
    return tracks.length ? [{ key, scene: clip.scene, duration: clip.duration, tracks }] : [];
  });
  const bindings =
    rig.kind === "imported"
      ? []
      : Object.keys(rig.bindings)
          .filter((part) => rig.bindings[part] === target)
          .sort();
  return { chain: parents.map((key) => ({ key, node: nodes[key]! })), clips, bindings };
}

function checkGuards(
  before: MotionDocument,
  after: MotionDocument,
  { guards, file = after.model }: MotionEditInput,
  grid?: MotionGrid,
) {
  for (const [i, id] of (guards?.unchangedTargets ?? []).entries()) {
    if (!dataEqual(influences(before, id), influences(after, id)))
      throw new DataError(
        file,
        ["guards", "unchangedTargets", i],
        "changed " + id + " or an ancestor",
      );
  }
  return (guards?.contacts ?? []).map(({ clip, socket, time, point, maxDistance }, i) => {
    const world = get(sampleMotion(after, clip, time, grid).sockets, socket);
    const dx = world.m03 - point[0],
      dy = world.m13 - point[1],
      dz = world.m23 - point[2];
    const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (!(distance <= maxDistance))
      throw new DataError(
        file,
        ["guards", "contacts", i],
        `${clip} ${socket} at ${time}: distance ${distance} exceeds ${maxDistance}`,
      );
    return { clip, socket, time, point: [world.m03, world.m13, world.m23], distance, maxDistance };
  });
}

function applyChanges(doc: MotionDocument, input: MotionEditInput, grid?: MotionGrid) {
  const draft = structuredClone(doc);
  const resampled: ReturnType<typeof resampleRotation>[] = [];
  const controls: ReturnType<typeof solvePose>[] = [];
  for (const [i, change] of (input.changes ?? []).entries()) {
    try {
      if (!("clip" in change)) changeRig(draft, change);
      else
        switch (change.kind) {
          case "setKey":
          case "resetPose":
          case "copyPose":
          case "mirrorPose":
            keyPose(draft, change, grid);
            break;
          case "aim":
          case "reach":
            controls.push(solvePose(draft, change, grid));
            break;
          case "resampleRotation":
            resampled.push(resampleRotation(draft, change));
            break;
          case "copyAction":
          case "copyClip":
          case "importClip":
            changeTimeline(draft, change);
            // Repeated copies can expand a small batch far beyond the source budget.
            checkMotionSize(JSON.stringify(draft) + "\n", input.file ?? doc.model);
            break;
          default:
            changeTimeline(draft, change);
        }
    } catch (error) {
      const where = [
        change.kind,
        "clip" in change ? change.clip : "",
        "target" in change ? change.target : "",
        "time" in change ? change.time : "",
      ]
        .filter((value) => value !== "")
        .join(" ");
      throw new DataError(
        input.file ?? doc.model,
        ["changes", i],
        where + ": " + (error instanceof Error ? error.message : String(error)),
      );
    }
  }
  const after = readMotion(draft, input.file ?? doc.model);
  const contacts = checkGuards(doc, after, input, grid);
  return { document: after, controls, contacts, resampled };
}

export function previewMotionEdit(doc: MotionDocument, input: unknown, grid?: MotionGrid) {
  const request = decode(input);
  if (!request.changes || request.create)
    throw new Error("Expected changes for an existing motion document");
  return applyChanges(doc, request, grid);
}
export function editMotion(doc: MotionDocument, input: unknown, grid?: MotionGrid): MotionDocument {
  return previewMotionEdit(doc, input, grid).document;
}

export const motionEdit = defineCommand(
  "motion.edit",
  "Create a model motion file or edit its rig, sockets, takes and keys atomically.",
  S.Struct({ file: id, ...editFields }),
  (draft, input) => {
    draft.expectDependencies(input.expectedDependencies);
    const { file, create, changes } = input;
    try {
      checkMotionFile(file);
      if (!!create === !!changes) throw new Error("Expected exactly one of create or changes");
      if (create && draft.data.has(file))
        throw new CommandError({ code: "TARGET_EXISTS", message: file + " already exists" });
      const doc = readMotion(create ?? draft.dataFile(file), file);
      const modelFile = draft.assetsDir + "/" + doc.model;
      if (input.expectedModelDigest)
        draft.expectDependencies({ [modelFile]: input.expectedModelDigest });
      const source = doc.rig.kind === "imported" ? undefined : draft.data.get(modelFile);
      const grid = source ? readGrid(source) : undefined;
      const { document } = applyChanges(doc, input, grid);
      if (grid && document.rig.kind !== "imported") {
        for (const part of Object.keys(document.rig.bindings)) {
          if (!Object.hasOwn(grid.parts, part))
            throw new DataError(
              file,
              ["rig", "bindings", part],
              "unknown voxel part in " + modelFile,
            );
        }
      }
      if (changes?.some((change) => change.kind === "renameClip"))
        renameMotionSelectors(draft, doc, document);
      draft.replaceData(file, document);
    } catch (error) {
      if (error instanceof CommandError) throw error;
      const path = error instanceof DataError ? jsonPointer(error.path.map(String)) : "";
      const message = error instanceof Error ? error.message : String(error);
      throw new CommandError({
        code: "INVALID_INPUT",
        message: error instanceof DataError ? message : file + " " + message,
        issues: [{ file, path, message }],
      });
    }
  },
  { kinds: [motionSuffix] },
);

export const motionKind: DataKind = {
  suffix: motionSuffix,
  removalCheck: motionRemovalCheck,
  assets: (data) => [{ path: ["model"], asset: (data as MotionDocument).model }],
  commands: [motionEdit],
  parse(text, file) {
    checkMotionSize(text, file);
    return JSON.parse(text);
  },
  serialize: serializeDataJson,
  normalize(raw, file) {
    try {
      checkMotionFile(file);
      return readMotion(raw, file);
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      throw new DocumentError({
        issues: [{ file, path: jsonPointer(error.path.map(String)), message: error.reason }],
      });
    }
  },
};
