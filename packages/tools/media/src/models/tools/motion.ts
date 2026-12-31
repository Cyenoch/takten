import {
  previewMotionEdit,
  resolveMotionTargets,
  type MotionDocument,
  type MotionInspection,
} from "@takten/animation/motion";
import { dataEqual } from "@takten/commands";
import type { LoadedAuthoring } from "@takten/build";
import { ProblemError } from "@takten/tools-host";
import { evaluateVoxel } from "@takten/voxel";
import { Predicate } from "effect";
import { renderMotionStrip } from "../evidence";
import { VoxelBudgetError } from "../voxel";
import { inspectMotion } from "../motion";
import { budgetDiagnostic, deliver, publish } from "./delivery";
import type { Selection } from "./input";
import { continuation, modelError, type Report } from "./report";
import type { Args, ModelRequest } from "./requests";
import { gameUsers, inspectRig, motionSource, supplied, validateUsers } from "./rig";
import { measurePoses } from "./samples";
import { overlapProbe } from "./overlap";

type MotionRequest = Extract<
  ModelRequest,
  { name: "motion.inspect" | "motion.preview" | "motion.export" }
>;
function trackChanges(before: MotionDocument | undefined, after: MotionDocument, clip: string) {
  const left = before?.clips[clip]?.tracks ?? [];
  const right = after.clips[clip]!.tracks;
  const changed = [];
  for (const track of right) {
    const { target, path, keys } = track;
    const original = left.find((t) => t.target === target && t.path === path);
    if (original && dataEqual(track, original)) continue;
    const old = new Map(original?.keys.map((key) => [key.time, key]));
    const edited = keys.filter((key) => !dataEqual(key, old.get(key.time)));
    for (const key of keys) old.delete(key.time);
    const wholeTrack =
      original?.interpolation !== track.interpolation || original.locked !== track.locked;
    const affected = wholeTrack ? keys : edited;
    const removed = [...old.keys()];
    changed.push({
      target,
      path,
      from: Math.min(affected[0]?.time ?? Infinity, removed[0] ?? Infinity),
      to: Math.max(affected.at(-1)?.time ?? -Infinity, removed.at(-1) ?? -Infinity),
      interpolation: track.interpolation,
      changed: edited.length,
      keys: edited.slice(0, 4),
      removed: removed.slice(0, 4),
      removedCount: old.size,
    });
  }
  for (const { target, path, keys } of left)
    if (!right.some((t) => t.target === target && t.path === path))
      changed.push({
        target,
        path,
        from: keys[0]!.time,
        to: keys.at(-1)!.time,
        removedCount: keys.length,
      });
  return changed;
}

function editEvidence(selection: Selection, args: Args<"motion.preview">) {
  const edits = args.commands?.filter((c) => c.name === "motion.edit") ?? [];
  const input = edits[0]?.input;
  if (
    edits.length !== 1 ||
    !selection.before?.motion ||
    !Predicate.isObject(input) ||
    input.file !== selection.input.motionFile ||
    !input.changes
  )
    return {};
  const { controls, contacts } = previewMotionEdit(
    selection.before.motion,
    input,
    selection.input.voxel,
  );
  return { controls, guards: { contacts } };
}

export function remap(
  source: MotionDocument,
  inspection: MotionInspection,
  targets?: Record<string, number>,
) {
  const delivered = supplied(inspection);
  const ids = new Map(Object.entries(inspection.targets).map(([id, node]) => [node.index, id]));
  const map: Record<string, string> = Object.create(null);
  for (const [key, index] of Object.entries(
    targets ?? resolveMotionTargets(source.rig, inspection),
  )) {
    const id = ids.get(index);
    if (!id) throw new Error("[INVALID_INPUT] Missing delivered target " + key);
    map[key] = id;
  }
  for (const [id, socket] of Object.entries(source.sockets))
    delivered.sockets[id] = { ...socket, target: map[socket.target]! };
  return { delivered, map };
}

export async function motionReport(
  selection: Selection,
  request: MotionRequest,
  authoring: LoadedAuthoring,
): Promise<Report> {
  const { input, before, signal } = selection;
  const source = await motionSource(input);
  if (request.name === "motion.inspect")
    return { result: inspectRig(selection, source, request.args, authoring) };
  const output = await deliver(input, signal).catch((error) => {
    if (error instanceof VoxelBudgetError) throw budgetDiagnostic(error);
    throw error;
  });
  const { bytes, candidateHash } = output;
  const inspection =
    bytes === input.bytes && source.imported
      ? source.imported
      : await inspectMotion(bytes, input.model);
  const usage = gameUsers(selection, authoring);
  await validateUsers(input, output, usage, authoring);
  const { users, layers } = usage;
  const dependencies = [
    ...new Set([...users, ...layers].map((row) => String(row.file ?? row.id))),
  ].sort();
  const cost = {
    sourceBytes: input.bytes.length,
    glbBytes: bytes.length,
    ...("cost" in output && output.cost),
    channels: Object.values(inspection.clips).reduce((n, clip) => n + clip.tracks.length, 0),
    keys: Object.values(inspection.clips)
      .flatMap((c) => c.tracks)
      .reduce((n, t) => n + t.keys.length, 0),
  };
  const measured = {
    status: "ready",
    candidateHash,
    cost,
    portable: { scenes: inspection.scenes, clips: Object.keys(inspection.clips) },
    engineOnly: { sockets: Object.keys(input.motion?.sockets ?? {}), dependencies },
    units: { distance: "m", time: "s", rotation: "XYZW", world: "model space" },
  };
  if (request.name === "motion.export") {
    const receipt = await publish(selection, request.args, measured, bytes, "glb");
    return { result: { ...measured, ...receipt, format: "glb" } };
  }
  const args = request.args;
  const chosen = args.clip
    ? (source.takes.find((t) => t.id === args.clip) ??
      source.takes.find((t) => t.clip.name === args.clip))
    : source.takes.length === 1
      ? source.takes[0]
      : undefined;
  if (!chosen) {
    if (!source.takes.length && !args.clip && !args.times && args.images !== "strip")
      return { result: { ...measured, ...editEvidence(selection, args) } };
    throw new Error(
      "[INVALID_INPUT] Select a clip by id. Choose " + source.takes.map((t) => t.id).join(", "),
    );
  }
  const { clip, id, authored } = chosen;
  const doc = authored ? source.doc! : supplied(source.imported!);
  const key = authored ? id : clip.name;
  const previous = before && (await motionSource(before));
  const base = authored ? previous?.doc : previous?.imported && supplied(previous.imported);
  const old = base?.clips[key];
  const { delivered, map } = remap(
    doc,
    inspection,
    authored && "targets" in output ? output.targets : undefined,
  );
  if (!Object.hasOwn(delivered.clips, clip.name))
    throw new Error("[INVALID_INPUT] Missing delivered clip " + clip.name);
  const { cursor, expectedRevision: _revision, source: _source, ...filters } = args;
  const { start, token } = continuation(selection, ["motion", candidateHash, filters], cursor);
  const from = cursor ? start : (args.from ?? 0);
  const end = args.to ?? clip.duration;
  const to = args.times || args.contacts ? end : Math.min(end, from + 1024 / (args.rate ?? 60));
  if (end > clip.duration || (to === from && to < end))
    throw new Error("[INVALID_INPUT] Invalid sampling interval or rate.");
  const probes =
    input.voxel && "grid" in output
      ? {
          source: overlapProbe(
            output.selected.threshold === "exact" ? output.grid : evaluateVoxel(input.voxel),
            doc,
            args.allowedOverlaps,
          ),
          delivered: overlapProbe(output.grid, doc, args.allowedOverlaps, map),
        }
      : undefined;
  if (args.allowedOverlaps && !probes)
    throw new Error("[INVALID_INPUT] Overlap limits require a segmented voxel model.");
  const evidence = await measurePoses(
    { ...args, from, to },
    { doc, clip: key, ...(input.voxel && { grid: input.voxel }) },
    { doc: delivered, clip: clip.name },
    map,
    base && old
      ? { doc: base, clip: key, ...(before?.voxel && { grid: before.voxel }) }
      : undefined,
    signal,
    probes,
  );
  const overlap = evidence.deliveredOverlap;
  const needsReview = overlap && (!overlap.coverage.complete || overlap.penetrating > 0);
  if (args.allowedOverlaps && needsReview) {
    const message = overlap.coverage.complete
      ? "Delivered geometry exceeds the permitted overlap at a requested frame."
      : "Overlap coverage is incomplete. Request fewer frames or reduce the occupied volume.";
    const problem = {
      severity: "error" as const,
      code: overlap.coverage.complete ? "OVERLAP" : "LIMIT",
      message,
      report: { clip: id, candidateHash, overlap: evidence.overlap, deliveredOverlap: overlap },
    };
    throw new ProblemError(message, [problem]);
  }
  const result = {
    ...measured,
    ...((needsReview || !evidence.deliveryTolerance.passed) && { status: "review" }),
    complete: to === end,
    ...(to < end && { nextCursor: token(to) }),
    ...evidence,
    ...editEvidence(selection, args),
    clip: id,
    selector: clip.name,
    ...(before && {
      trackChanges: trackChanges(base, doc, key),
      changedFiles: [...new Set(selection.ops.map((op) => op.file))],
    }),
  };
  if (args.images !== "strip") return { result };
  signal.throwIfAborted();
  const times = evidence.coverage.requested;
  let compare;
  let previousStripUnavailable;
  if (before && old && times.every((time) => time <= old.duration)) {
    try {
      compare = { before: (await deliver(before, signal)).bytes, beforeClip: old.name };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof Error && error.name === "AbortError") throw error;
      previousStripUnavailable = modelError(error).problems[0];
    }
  }
  const { png, ...strip } = await renderMotionStrip(bytes, {
    ...args,
    ...compare,
    clip: clip.name,
    scene: clip.scene,
    times,
  });
  return {
    result: { ...result, strip, ...(previousStripUnavailable && { previousStripUnavailable }) },
    png,
  };
}
