import {
  editMotion,
  readMotion,
  resolveMotionTargets,
  type MotionChange,
  type MotionDocument,
  type MotionInspection,
  type MotionRig,
} from "@takten/animation/motion";
import { readVoxel, type VoxelDocument } from "@takten/voxel";
import { Effect } from "effect";
import { useLayoutEffect, useState } from "react";
import { runEditorPromise, useEditor, useSession, type EditorService } from "../../client/api";

import { motionDependencies, type Dependencies } from "./motionCommands";

export interface Source {
  session: EditorService["connection"]["state"]["status"];
  revision: string;
  digest: string;
  dependencies: Dependencies;
  file: string;
  doc: MotionDocument;
  scenes: string[];
  defaultScene: string;
  imported: MotionInspection | null;
  voxel: VoxelDocument | undefined;
  conflict: string | null;
  rebind: MotionChange | null;
}

export async function inspect(
  editor: EditorService,
  model: string,
  signal: AbortSignal,
  expectedRevision?: string,
): Promise<Source> {
  const { status: session, data } = editor.connection.state;
  const result = (await editor.service.post(
    "/api/models/motion/inspect",
    { source: "session", model, topic: "workspace", expectedRevision },
    signal,
  )) as MotionInspection & { revision: string };
  signal.throwIfAborted();
  const { revision, digest } = result;
  const owners = [...data].filter(
    ([file, doc]) => file.endsWith(".motion3d.json") && "model" in doc && doc.model === model,
  );
  if (owners.length > 1)
    throw new Error(
      model + " · conflicting motion files: " + owners.map(([file]) => file).join(", "),
    );
  const file =
    owners[0]?.[0] ?? "motions/" + model.replace(/\.(glb|voxel)$/i, "") + ".motion3d.json";
  if (!owners.length && data.has(file)) throw new Error(file + " already belongs to another model");
  const asset = editor.assetFileOf(model);
  const voxel = model.endsWith(".voxel") ? readVoxel(data.get(asset), asset) : undefined;
  const imported = voxel ? null : result;
  const rig: MotionRig = imported?.rig ?? { kind: "parts", joints: {}, bindings: {} };
  let doc: MotionDocument = owners.length
    ? readMotion(owners[0]![1], file)
    : { version: 1, model, rig, sockets: {}, clips: {} };
  let conflict = null;
  let rebind: MotionChange | null = null;
  // A sidecar may deliberately contain only the chains used by its own authored takes.
  if (imported && doc.rig.kind === "imported" && owners.length) {
    try {
      if (
        doc.rig.digest === digest &&
        doc.rig.supplied !== undefined &&
        Object.keys(doc.rig.targets).length === Object.keys(imported.targets).length
      ) {
        resolveMotionTargets(doc.rig, imported);
      } else {
        const change = { kind: "rebind", rig: imported.rig, mapping: {} } as const;
        doc = editMotion(doc, { changes: [change] });
        rebind = change;
      }
    } catch (error) {
      conflict = String(error);
    }
  }
  if (imported && doc.rig.kind === "imported" && !conflict) {
    const byIndex = new Map(Object.entries(doc.rig.targets).map(([id, node]) => [node.index, id]));
    for (const take of Object.values(imported.clips)) {
      for (const track of take.tracks)
        track.target = byIndex.get(imported.targets[track.target]!.index)!;
    }
  }
  const dependencies = await motionDependencies(asset, digest, file, owners[0]?.[1]);
  return {
    session,
    revision,
    digest,
    dependencies,
    doc,
    file,
    rebind,
    imported,
    voxel,
    conflict,
    scenes: imported?.scenes ?? ["Model"],
    defaultScene: imported?.defaultScene ?? "Model",
  };
}

type Loading =
  | { kind: "pending"; source: Source | null }
  | { kind: "ready"; source: Source }
  | { kind: "failed"; source: Source | null; message: string };

export function useMotionSource(model: string) {
  const editor = useEditor();
  // Saving changes the project hash even when the history cursor stays put.
  const generation = useSession((state) => state.status);
  const assets = useSession((state) => state.assets);
  const [loading, setLoading] = useState<Loading>({ kind: "pending", source: null });
  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading((previous) => ({ kind: "pending", source: previous.source }));
    void runEditorPromise(
      Effect.tryPromise({
        try: async (signal) => {
          // An edit publishes the document change and final status before its reply.
          // Only inspect the settled session, avoiding a second project scan per key drag.
          await editor.connection.settled();
          signal.throwIfAborted();
          return inspect(editor, model, signal);
        },
        catch: (error) => error,
      }),
      signal,
    ).then(
      (source) => {
        if (!signal.aborted) setLoading({ kind: "ready", source });
      },
      (error) => {
        if (!signal.aborted)
          setLoading((previous) => ({
            kind: "failed",
            source: previous.source,
            message: String(error),
          }));
      },
    );
    return () => controller.abort();
  }, [model, editor, generation, assets]);
  return loading;
}
