import { voxelKind } from "@takten/voxel/authoring";
import type { VoxelDocument, VoxelGrid } from "@takten/voxel";
import { useLayoutEffect, useMemo, useState } from "react";
import { useEditor, useSession } from "../../client/api";
import type { Proposal } from "./canvas";
import { runJob } from "./jobs";
import { words } from "./controls";

interface Strokes {
  base: number;
  inputs: readonly VoxelDocument[];
  next: VoxelGrid;
}

async function digest(doc: VoxelDocument) {
  const bytes = new TextEncoder().encode(voxelKind.serialize(doc));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("");
}

/** Keep picking on the latest locally validated grid while the session records each stroke. */
export function useStrokes(file: string, doc: VoxelDocument, revision: number) {
  const editor = useEditor();
  const connection = editor.connection;
  const connected = useSession((state) => state.connection === "open");
  const [strokes, setStrokes] = useState<Strokes>();
  const [error, setError] = useState<{ doc: VoxelDocument; message: string }>();
  const current = useMemo(() => {
    if (!strokes) return;
    if (!strokes.inputs.length && strokes.next.doc === doc)
      return strokes.base === revision ? strokes : { ...strokes, base: revision };
    if (!connected) return;
    const index = revision - strokes.base;
    const expected = index === strokes.inputs.length ? strokes.next.doc : strokes.inputs[index];
    if (!expected) return;
    if (expected !== doc && voxelKind.serialize(expected) !== voxelKind.serialize(doc)) return;
    return strokes;
  }, [connected, doc, revision, strokes]);
  // An unmatched source must finish replay before it can accept input.
  const source = current ? undefined : doc;
  useLayoutEffect(() => {
    if (!source) return;
    setError(undefined);
    return runJob({ kind: "evaluate", doc: source }, (answer) => {
      if ("error" in answer) setError({ doc: source, message: answer.error });
      if ("grid" in answer)
        setStrokes({
          base: connection.state.status.revision,
          inputs: [],
          next: { ...answer.grid, doc: source },
        });
    });
  }, [source, connection]);
  // Release acknowledged inputs while retaining the exact picking grid.
  useLayoutEffect(() => {
    if (current && current.base !== revision)
      setStrokes({
        base: revision,
        inputs: current.inputs.slice(revision - current.base),
        next: current.next,
      });
  }, [current, revision]);
  const grid = strokes?.next;
  const position = current ? current.base + current.inputs.length : revision;
  // Strokes and reviewed edits both have an evaluated grid. Keep it through the
  // matching session update, and discard it if the project refuses the edit.
  async function submit(next: VoxelGrid, request: Promise<boolean>) {
    if (!current) return false;
    const input = current.next.doc;
    setStrokes({ base: current.base, inputs: [...current.inputs, input], next });
    const ok = await request;
    if (!ok) {
      setStrokes((pending) => {
        if (!pending?.inputs.includes(input)) return pending;
        return pending.base === current.base ? current : undefined;
      });
    }
    return ok;
  }
  function draw({ next, changes }: Proposal) {
    if (!current) return;
    const input = current.next.doc;
    const work = connection.requestOrdered(async () => {
      if (connection.state.status.revision !== position) throw new Error(words.changed);
      const expectedDependencies = { [file]: await digest(input) };
      return {
        type: "run" as const,
        name: "voxel.edit",
        input: { file, changes, expectedDependencies },
      };
    });
    void submit(next, editor.attempt(work));
  }
  function acceptDraft(next: VoxelGrid) {
    setStrokes({ base: revision, inputs: [], next });
  }
  return {
    grid,
    position,
    pending: position !== revision,
    draw,
    submit,
    acceptDraft,
    loading: !current,
    error: error?.doc === doc ? error.message : undefined,
  };
}
