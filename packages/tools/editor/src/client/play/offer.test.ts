import { defineComponent, eid, f32 } from "@takten/ecs";
import type { CommandCall } from "@takten/commands";
import { ComponentRegistry, parseDocument, resolveDocument, type JsonValue } from "@takten/scene";
import { expect, test } from "bun:test";

import type { EditorService } from "../editor";
import { Store } from "../store";
import type { PlayEdit } from "./edits";
import { WriteBack } from "./offer";

const Follow = defineComponent("Follow", { target: eid(), speed: f32(1) });
const registry = new ComponentRegistry().register(Follow);
const ROOM = "scenes/room.scene";
const text = JSON.stringify({ entities: { bee: { Follow: {} }, door: {} } });
const documents = new Map([[ROOM, parseDocument(text, ROOM, registry)]]);

const edit = (field: string, value: JsonValue): PlayEdit => ({
  file: ROOM,
  entity: "bee",
  component: "Follow",
  field,
  value,
  gesture: field,
  step: 3,
  rewound: false,
});

function setUp(connected: "connecting" | "open", ...list: PlayEdit[]) {
  const connection = new Store({ connection: connected as string, documents });
  const written: CommandCall[] = [];
  const editor = {
    registry,
    connection,
    sourceDocument: (file: string) => resolveDocument(documents, registry, file),
    sendAll: async (_: string, commands: readonly CommandCall[]) => written.push(...commands) > 0,
  } as unknown as EditorService;
  const edits = new Store<{ readonly list: readonly PlayEdit[] }>({ list });
  return { connection, written, edits, writing: new WriteBack(editor, edits) };
}

test("after the page was loaded again the question stays until it is answered", async () => {
  const { writing, edits, written } = setUp("open", edit("speed", 4));
  writing.afterReload();
  expect(writing.state.offer).not.toBeNull();
  // Escape.
  writing.back();
  expect(writing.state.offer).not.toBeNull();
  await writing.write();
  expect(written.map(({ input }) => input)).toMatchObject([{ fields: { speed: 4 } }]);
  expect([writing.state.offer, edits.state.list]).toEqual([null, []]);
});

test("it can be answered with no, and comes as soon as there are documents", () => {
  const { writing, edits, connection } = setUp("connecting", edit("speed", 4));
  writing.afterReload();
  expect(writing.state.offer).toBeNull();
  connection.set({ connection: "open" });
  writing.finish();
  expect([writing.state.offer, edits.state.list]).toEqual([null, []]);
});

test("the question at the end of a run leads back to it, with what was set", () => {
  const { writing, edits } = setUp("open", edit("speed", 4));
  const went: string[] = [];
  writing.ask(
    { to: "stop", back: "running" },
    () => went.push("on"),
    () => went.push("back"),
  );
  writing.back();
  expect([went, writing.state.offer, edits.state.list.length]).toEqual([["back"], null, 1]);
});

test("an open question stays when there is another one, with its ticks", () => {
  const { writing } = setUp("open", edit("speed", 4));
  writing.afterReload();
  const { offer } = writing.state;
  const ticks = { [writing.groups(null)[0]?.rows[0]?.key ?? ""]: false };
  writing.set({ ticks });
  const went: string[] = [];
  writing.ask(
    { to: "stop", back: "running" },
    () => went.push("on"),
    () => went.push("back"),
  );
  expect(went).toEqual(["back"]);
  expect(writing.state).toMatchObject({ offer, ticks });
  // Nothing is ticked, so there is nothing to write, and what was set is still there.
  void writing.write();
  expect(writing.state).toMatchObject({ offer, ticks });
});

test("what refers to something the game created cannot be kept, but the rest can", async () => {
  const { writing, written } = setUp("open", edit("target", "#12"), edit("speed", 4));
  writing.afterReload();
  const [group] = writing.groups(null);
  const rows = group?.rows ?? [];
  expect(rows.map(({ fields, lost }) => [...fields, lost !== null])).toEqual([
    ["target", true],
    ["speed", false],
  ]);
  writing.set({ ticks: Object.fromEntries(rows.map(({ key }) => [key, true])) });
  await writing.write();
  expect(written.map(({ input }) => input)).toEqual([
    { file: ROOM, entity: "bee", component: "Follow", fields: { speed: 4 } },
  ]);
  const other = setUp("open", edit("target", "door"));
  other.writing.afterReload();
  await other.writing.write();
  expect(other.written).toHaveLength(1);
});
