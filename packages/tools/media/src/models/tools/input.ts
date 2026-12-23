import { join } from "node:path";
import { motionKind, type MotionDocument } from "@takten/animation/motion";
import type { DocumentSet, SourceDocument } from "@takten/scene";
import { applyDocumentOps, applyDataOps, type DataSet, type DocumentOp } from "@takten/commands";
import type { ProjectSnapshot } from "@takten/session";
import type { SessionClient } from "@takten/session/client";
import { readRegularFileBytes, sha256Hex } from "@takten/tools-host";
import { readVoxel, type VoxelDocument } from "@takten/voxel";
import { voxelKind } from "@takten/voxel/authoring";
import { Predicate, Result } from "effect";
import type { ModelRequest } from "./requests";
import type { Proposal } from "./proposal";
import { conflict } from "./report";

const encode = new TextEncoder();
export function voxelBytes(doc: VoxelDocument) {
  return encode.encode(voxelKind.serialize(doc));
}
export function projectBytes(root: string, path: string, limit: number) {
  if (
    path.startsWith("releases/") ||
    path
      .split("/")
      .some(
        (part) => !part || part.startsWith(".") || part === "node_modules" || part === "dist",
      ) ||
    /[\\:\0]/.test(path)
  ) {
    throw new Error("[INVALID_INPUT] Expected a project-relative input: " + path);
  }
  const read = readRegularFileBytes(join(root, path), limit, path, { boundaryRoot: root });
  if (Result.isFailure(read)) throw read.failure;
  return read.success;
}

export interface ModelInput {
  model: string;
  bytes: Uint8Array;
  voxel?: VoxelDocument;
  motion?: MotionDocument;
  motionFile?: string;
  modelDigest: string;
  motionDigest?: string;
}

/** The session, disk scanner and preview commands all supply normalized DataKind values. */
export function resolveInput(
  root: string,
  assets: string,
  data: DataSet,
  model: string,
  inline?: VoxelDocument,
): ModelInput {
  const file = assets + "/" + model;
  let voxel: VoxelDocument | undefined;
  let bytes: Uint8Array;
  if (model.endsWith(".voxel")) {
    voxel = inline ?? (data.get(file) as VoxelDocument | undefined);
    if (!voxel) throw new Error("[NOT_FOUND] No editable model at " + file);
    bytes = voxelBytes(voxel);
  } else if (/\.glb$/i.test(model)) {
    bytes = projectBytes(root, file, Number.MAX_SAFE_INTEGER);
  } else throw new Error("[INVALID_INPUT] Expected a .voxel or .glb model: " + model);
  const result: ModelInput = {
    model,
    bytes,
    modelDigest: sha256Hex(bytes),
    ...(voxel && { voxel }),
  };
  if (!inline) {
    for (const [path, value] of data) {
      if (!path.endsWith(motionKind.suffix) || !("model" in value) || value.model !== model)
        continue;
      if (result.motion)
        throw new Error(
          "[CONFLICT] Duplicate motion documents for " +
            model +
            ": " +
            result.motionFile +
            " and " +
            path,
        );
      result.motionFile = path;
      result.motion = value as MotionDocument;
      result.motionDigest = sha256Hex(motionKind.serialize(value));
    }
  }
  return result;
}

export interface Selection {
  root: string;
  source: "disk" | "session";
  revision: string;
  diskRevision: string;
  input: ModelInput;
  before?: ModelInput;
  proposal?: Proposal;
  data: DataSet;
  documents: DocumentSet;
  assetsFolder: string;
  ops: readonly DocumentOp[];
  signal: AbortSignal;
  preview: (commands: Proposal["commands"]) => Promise<{ ops: readonly DocumentOp[] }>;
  recheck: () => Promise<void>;
}
function motionModel(data: DataSet, file: string) {
  const value = data.get(file);
  if (!file.endsWith(motionKind.suffix) || !value)
    throw new Error("[NOT_FOUND] No motion document at " + file);
  return (value as MotionDocument).model;
}
export function voxelPath(file: string | undefined, assetsFolder: string) {
  if (!file?.startsWith(assetsFolder + "/") || !file.endsWith(".voxel"))
    throw new Error("[INVALID_INPUT] Expected file under " + assetsFolder + "/ ending in .voxel");
  return file.slice(assetsFolder.length + 1);
}
function commandFile(input: unknown) {
  if (!Predicate.isObject(input) || typeof input.file !== "string")
    throw new Error("[INVALID_INPUT] Expected input.file");
  return input.file;
}

export async function selectModel(
  root: string,
  client: SessionClient,
  snapshot: ProjectSnapshot,
  request: ModelRequest,
  signal: AbortSignal,
): Promise<Selection> {
  const { revision, source, diskRevision } = snapshot;
  const { assetsFolder } = client.state;
  const before = new Map(client.state.data);
  const documents = new Map(client.state.documents);
  // A managed source buffer can be newer than the visual documents in the handshake.
  for (const file of snapshot.deleted) {
    before.delete(file);
    documents.delete(file);
  }
  for (const file of Object.keys(snapshot.files)) {
    if (
      request.name === "voxel.inspect" &&
      file !== request.args.file &&
      !file.endsWith(motionKind.suffix)
    )
      continue;
    if (
      !before.has(file) &&
      !documents.has(file) &&
      !file.endsWith(".voxel") &&
      !file.endsWith(motionKind.suffix)
    )
      continue;
    const read = await client.request({ type: "read", file, expectedRevision: revision });
    if (read.format === "json") {
      if (documents.has(file)) documents.set(file, read.content as SourceDocument);
      else before.set(file, read.content);
    }
  }
  const args = request.args;
  const command = "command" in args ? args.command : undefined;
  const inline =
    "document" in args && args.document ? readVoxel(args.document, "document") : undefined;
  if (
    request.name === "voxel.preview" &&
    [command, args.file, inline].filter(Boolean).length !== 1
  ) {
    throw new Error("[INVALID_INPUT] Choose exactly one of file, document or command.");
  }
  let proposal: Proposal | undefined;
  if (request.name === "voxel.preview" && request.args.stamp) {
    const { stampProposal } = await import("./proposal");
    proposal = stampProposal(before, request.args);
  }
  if (request.name === "motion.preview" && request.args.copy) {
    const { copy, model, file } = request.args;
    const destination = model ?? (file && motionModel(before, file));
    if (!destination || destination === copy.model)
      throw new Error("[INVALID_INPUT] Choose a distinct destination model.");
    const { copyProposal } = await import("./proposal");
    proposal = await copyProposal(
      request.args,
      assetsFolder,
      resolveInput(root, assetsFolder, before, copy.model),
      resolveInput(root, assetsFolder, before, destination),
    );
  }
  const commands =
    proposal?.commands ?? (command ? [command] : "commands" in args ? args.commands : undefined);
  const edits = commands?.filter((c) => c.name === "motion.edit") ?? [];
  const files = new Set(edits.map((c) => commandFile(c.input)));
  if (files.size > 1 && !args.file && !("model" in args && args.model)) {
    throw new Error("[INVALID_INPUT] Select a model for a multi-motion batch.");
  }
  const file = command
    ? commandFile(command.input)
    : (args.file ?? (!("model" in args && args.model) ? files.values().next().value : undefined));
  const preview = (commands: Proposal["commands"]) =>
    client.request({
      type: "preview",
      label: "Edit",
      commands,
      expectedRevision: revision,
    });
  const ops = commands ? (await preview(commands)).ops : [];
  const isScene = ({ file }: DocumentOp) =>
    documents.has(file) || file.endsWith(".scene") || file.endsWith(".prefab");
  const data = applyDataOps(
    before,
    ops.filter((op) => !isScene(op)),
  );
  const scenes = applyDocumentOps(documents, ops.filter(isScene));
  let model: string;
  if (request.name.startsWith("voxel.")) {
    model = inline ? "inline.voxel" : voxelPath(file, assetsFolder);
  } else {
    const selected = "model" in args ? args.model : undefined;
    if (file) {
      model = motionModel(data, file);
      if (selected && model !== selected)
        throw new Error("[INVALID_INPUT] " + file + " targets " + model + ", not " + selected);
    } else if (selected) model = selected;
    else throw new Error("[INVALID_INPUT] Select a model or motion file.");
  }
  const input = resolveInput(root, assetsFolder, data, model, inline);
  const base =
    commands && (/\.glb$/i.test(model) || before.has(assetsFolder + "/" + model))
      ? resolveInput(root, assetsFolder, before, model)
      : undefined;
  const recheck = async () => {
    signal.throwIfAborted();
    const current = await client.request({ type: "snapshot", expectedRevision: revision });
    if (current.source !== source || current.diskRevision !== diskRevision)
      conflict("Model source changed.", current.revision);
    signal.throwIfAborted();
  };
  return {
    root,
    source,
    revision,
    diskRevision,
    data,
    documents: scenes,
    assetsFolder,
    input,
    ...(proposal && { proposal }),
    ops,
    ...(base && { before: base }),
    signal,
    preview,
    recheck,
  };
}
export type ModelSnapshot = Pick<Selection, "input" | "source" | "revision" | "diskRevision">;
export function identity({ input, source, revision, diskRevision }: ModelSnapshot) {
  const { model, modelDigest, motionFile, motionDigest } = input;
  return {
    source,
    revision,
    diskRevision,
    model,
    modelDigest,
    ...(motionFile && { motionFile, motionDigest }),
  };
}
