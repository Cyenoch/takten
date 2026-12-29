import { expect, test } from "bun:test";
import { vfxKind } from "@takten/animation/authoring";
import { readVfx } from "@takten/animation/vfx";
import { EditSession, parseData } from "@takten/commands";
import { ComponentRegistry } from "@takten/scene";

import type { EditorService } from "../../client/api";
import { commitLayers, frameAt, retime, rowId, rowsOf, setFrame } from "./vfxEditing";

const file = "assets/impact.vfx.json";
const ring = {
  id: "armor",
  start: 0.1,
  duration: 0.8,
  source: { plane: "plate.png", alphaMode: "mask" },
  placement: { kind: "ring", count: 3, radii: [1, 2], stagger: 0.02 },
  keys: { cutoff: { "0": 0, "0.40": { value: 0.8, ease: "linear" } } },
} as const;

test("an interval clone keeps its local reveal keys through retiming, undo and reopen", async () => {
  const saved = parseData(
    vfxKind,
    JSON.stringify({ formatVersion: 2, space: "spatial", layers: [ring] }),
    file,
  );
  const session = new EditSession({
    registry: new ComponentRegistry(),
    documents: new Map(),
    kinds: [vfxKind],
    data: new Map([[file, saved]]),
  });
  const source = "user:editor";
  const errors: unknown[] = [];
  const state = {
    get data() {
      return session.data;
    },
    status: { revision: 0 },
  };
  const editor = {
    connection: { state, request: async () => ({ revision: String(state.status.revision) }) },
    report(error: unknown) {
      errors.push(error);
    },
    sendAll: async (...[label, commands, expected]: Parameters<EditorService["sendAll"]>) => {
      expect(await expected).toBe(String(state.status.revision));
      session.runBatch(commands, source, { label });
      state.status.revision++;
      return true;
    },
  } as unknown as EditorService;
  const current = () => readVfx(session.data.get(file), file);
  const original = current();
  const copied = retime(
    original.layers,
    [{ row: rowId(ring), time: ring.start }],
    (t) => t + 0.2,
    true,
  );
  expect(await commitLayers(editor, file, original, 0, copied.layers)).toBe(true);
  const copy = current().layers[1]!;
  expect(copy.id).not.toBe(ring.id);
  expect(copy.start).toBeCloseTo(0.3);
  const rows = rowsOf(current(), new Set([copy.id]));
  expect(rows[1]?.spans?.[0]?.end).toBeCloseTo(copy.start + 0.84);
  const time = rows[2]!.times[1]!;
  expect(time).toBeCloseTo(0.7);
  expect(frameAt(copy, "cutoff", copy.start + 0.2).value).toBeCloseTo(0.4);
  const changed = setFrame(copy, "cutoff", time, { value: 0.6 });
  expect(await commitLayers(editor, file, current(), 1, [ring, changed])).toBe(true);
  expect(frameAt(current().layers[1]!, "cutoff", time)).toEqual({ value: 0.6 });
  expect(await commitLayers(editor, file, original, 0, [changed])).toBe(false);
  expect(errors).toHaveLength(1);
  session.undo(source);
  const reopened = parseData(vfxKind, vfxKind.serialize(session.data.get(file)!), file);
  expect(reopened).toEqual({
    formatVersion: 2,
    space: "spatial",
    layers: [ring, { ...ring, id: copy.id, start: copy.start }],
  });
  session.undo(source);
  expect(session.data.get(file)).toEqual(saved);
});

test("a retime collision leaves every selected channel intact", () => {
  const selected = [{ row: rowId(ring, "cutoff"), time: 0.5 }];
  expect(retime([ring], selected, () => ring.start)).toEqual({ layers: [ring], selected });
});
