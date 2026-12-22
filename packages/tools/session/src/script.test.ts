import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProject, sha256Hex } from "@takten/tools-host";
import { Effect } from "effect";
import { ComponentRegistry } from "@takten/scene";
import { Transform2D } from "@takten/transform";
import { ProjectDocuments, type ProjectDocumentsOptions } from "./documents";
import { SessionClient } from "./client";
import { SessionHub, projectInfoOf } from "./hub";

import { readScript, executeScript } from "./script";

let root: string;
const script = "scripts/place.author.ts";
const request = { script, seed: 7, args: { nested: { x: 3 } } };
const snapshot = { revision: "base", files: { "room.scene": "{}" }, deleted: [] };
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "takten-script-"));
  await Bun.write(
    join(root, "takten.json"),
    JSON.stringify({ name: "Test", startScene: "room.scene" }),
  );
  await Bun.write(join(root, "src/main.ts"), "export {}");
  await Bun.write(join(root, script), "export default () => []");
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function openProject(options?: ProjectDocumentsOptions) {
  const project = await loadProject(root);
  await Bun.write(join(root, "room.scene"), JSON.stringify({ entities: {} }));
  await Bun.write(
    join(root, "light.prefab"),
    JSON.stringify({ root: "lamp", entities: { lamp: { Transform2D: {} } } }),
  );
  const docs = await ProjectDocuments.open(
    project,
    { registry: new ComponentRegistry().register(Transform2D) },
    () => undefined,
    options,
  );
  const hub = new SessionHub(
    docs,
    (error) => {
      throw error;
    },
    [],
    () => projectInfoOf(project),
    project,
  );
  const client = new SessionClient((events, id) => {
    const wire = hub.connect(
      (message) => queueMicrotask(() => events.message(JSON.stringify(message))),
      { kind: "user", id },
    );
    return { send: (text) => void wire.receive(text), close: wire.close };
  });
  await client.ready();
  return {
    client,
    [Symbol.dispose]() {
      client.dispose();
      hub.dispose();
    },
  };
}

test("a plan binds the module graph, arguments, commands and base revision without rerunning the script", async () => {
  const helper = join(root, "scripts/id.ts");
  await Bun.write(helper, 'export const id = "first"');
  await Bun.write(
    join(root, script),
    `import {id} from "./id";
    export default () => [{name:"entity.create", input:{file:"room.scene",entity:id}}]`,
  );
  using connection = await openProject();
  const { client } = connection;
  const plan = await client.request({ type: "scriptPreview", input: request });
  expect(plan.commands[0]?.input).toEqual({ file: "room.scene", entity: "first" });
  expect(client.state.history).toHaveLength(0);
  await expect(
    client.request({
      type: "scriptApply",
      plan: { ...plan, input: { ...request, args: { x: 1 } } },
    }),
  ).rejects.toThrow(/input/i);
  await expect(
    client.request({ type: "scriptApply", plan: { ...plan, commands: [] } }),
  ).rejects.toThrow(/batch/i);
  await Bun.write(helper, 'export const id = "other"');
  const changed = await client.request({ type: "snapshot" });
  await expect(client.request({ type: "scriptApply", plan })).rejects.toMatchObject({
    code: "CONFLICT",
    message: expect.stringMatching(/place\.author\.ts.*dependency/i),
    currentRevision: changed.revision,
  });
  await rm(helper);
  const missing = await client.request({ type: "snapshot" });
  await expect(client.request({ type: "scriptApply", plan })).rejects.toMatchObject({
    code: "CONFLICT",
    currentRevision: missing.revision,
  });
  await expect(
    client.request({ type: "scriptPreview", input: request, expectedRevision: plan.revision }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    currentRevision: missing.revision,
  });
  await Bun.write(helper, 'export const id = "first"');
  await client.run("entity.create", { file: "room.scene", entity: "manual" });
  const current = await client.request({ type: "snapshot" });
  await expect(client.request({ type: "scriptApply", plan })).rejects.toMatchObject({
    code: "CONFLICT",
    currentRevision: current.revision,
  });
  await Bun.write(
    join(root, script),
    'export default () => [{name:"entity.create",input:{file:"room.scene",entity:"new"}},{name:"missing",input:{}}]',
  );
  await expect(client.request({ type: "scriptPreview", input: request })).rejects.toThrow(
    /place\.author\.ts.*commands\[1\].*missing/,
  );
  expect(client.state.history).toHaveLength(1);
});

test("a script preserves the session's project path refusal", async () => {
  await Bun.write(
    join(root, script),
    'export default () => [{name:"entity.create",input:{file:"../room.scene",entity:"lamp"}}]',
  );
  using connection = await openProject();
  await expect(
    connection.client.request({ type: "scriptPreview", input: request }),
  ).rejects.toMatchObject({
    code: "OUTSIDE_PROJECT",
  });
});

test("accepted dependency overlays drive the worker without exposing unrelated source buffers", async () => {
  const helper = "scripts/id.ts";
  const disk = 'export const id="disk"';
  await Bun.write(join(root, helper), disk);
  await Bun.write(
    join(root, script),
    `import {id} from "./id";
    export default ({files}) => {
      if (files["scripts/id.ts"]) throw Error("source leak");
      return [{name:"entity.create",input:{file:"room.scene",entity:id}}];
    }`,
  );
  const buffer = {
    text: 'export const id="live"',
    version: 1,
    ownerSessionId: "editor",
    baseHash: sha256Hex(disk),
  };
  using connection = await openProject({ getLiveSourceBuffers: () => new Map([[helper, buffer]]) });
  const { client } = connection;
  const plan = await client.request({ type: "scriptPreview", input: request });
  expect(plan.commands[0]?.input).toMatchObject({ entity: "live" });
  buffer.text = 'export const id="edited"';
  buffer.version++;
  await expect(client.request({ type: "scriptApply", plan })).rejects.toThrow(/dependency/);
  expect(client.state.history).toHaveLength(0);
});

test("only trusted named scripts can start, with frozen inputs and a bounded result", async () => {
  const project = await loadProject(root);
  const read = (path: string, trusted = true) =>
    Effect.runPromise(readScript(project, path, snapshot, trusted));
  await symlink(import.meta.path, join(root, "scripts/outside.author.ts"));
  await expect(read(script, false)).rejects.toThrow(/trust/i);
  for (const path of [
    "../place.author.ts",
    "scripts/outside.author.ts",
    "scripts/ordinary.ts",
    "export default () => []",
    "/tmp/x.author.ts",
  ]) {
    await expect(read(path)).rejects.toThrow();
  }
  const run = async (body: string) => {
    await Bun.write(join(root, script), body);
    return Effect.runPromise(executeScript(await read(script), request, snapshot));
  };
  expect(
    await run(`export default view => {
    if (![view, view.files, view.args.nested].every(Object.isFrozen)) throw Error("mutable");
    return [{ name: "test", input: [view.seed, view.args.nested.x, view.files["room.scene"]] }];
  }`),
  ).toEqual([{ name: "test", input: [7, 3, "{}"] }]);
  await expect(run('throw Error("top level"); export default () => []')).rejects.toThrow(
    "top level",
  );
  await expect(run('export default () => { throw Error("stopped") }')).rejects.toThrow("stopped");
  await expect(run("export default () => Array(1025).fill({})")).rejects.toThrow(/commands/);
  await expect(run('export default () => [{name:"x", input:"x".repeat(1100000)}]')).rejects.toThrow(
    /bytes/,
  );
  await expect(run("export default () => { while (true) {} }")).rejects.toThrow(/time/);
});

test("twelve linked lights form one step, preserve manual edits and replace only a reviewed conflict", async () => {
  await Bun.write(
    join(root, script),
    `
    export default ({files}) => {
      if (!files["room.scene"]) throw Error("missing scene");
      return Array.from({length:12},(_, i) => ({
        name:"prefab.instantiate",
        input:{file:"room.scene", entity:"light-"+i, prefab:"light",
          ...(i ? {parent:"light-0"} : {}),
          overrides:{lamp:{ Transform2D:{x:i*10} }}}
      }))
    }`,
  );
  using connection = await openProject();
  const { client } = connection;
  const preview = () => client.request({ type: "scriptPreview", input: request });
  const plan = await preview();
  expect(plan.commands).toHaveLength(12);
  expect(plan.affectedFiles).toEqual(["room.scene"]);
  expect(client.state.history).toHaveLength(0);
  const initial = client.state.documents.get("room.scene");
  const apply = () => client.request({ type: "scriptApply", plan });
  const receipt = await apply();
  expect(await apply()).toEqual({ ...receipt, replay: true });
  expect(client.state.history).toHaveLength(1);
  expect(client.state.documents.get("room.scene")?.entities).toMatchObject({
    "light-11": { parent: "light-0" },
  });
  await client.request({ type: "undo" });
  expect(client.state.documents.get("room.scene")).toEqual(initial);
  await client.request({ type: "redo" });
  const target = { file: "room.scene", entity: "light-3" };
  await client.run("component.set", { ...target, component: "Transform2D", fields: { x: 77 } });
  await client.run("entity.create", {
    file: "room.scene",
    entity: "decoration",
    parent: "light-3",
  });
  const manual = client.state.documents.get("room.scene");
  const count = client.state.history.length;
  const repeat = await preview();
  expect(repeat.skipped).toHaveLength(11);
  expect(repeat.conflicts).toMatchObject([{ ...target, replace: false }]);
  expect(repeat.commands).toHaveLength(0);
  await client.request({ type: "scriptApply", plan: repeat });
  expect(client.state.history).toHaveLength(count);
  expect(client.state.documents.get("room.scene")).toEqual(manual);
  const selected = await client.request({
    type: "scriptPreview",
    input: { ...request, replace: [target] },
  });
  expect(selected.conflicts).toMatchObject([{ ...target, replace: true }]);
  await client.request({ type: "scriptApply", plan: selected });
  expect(client.state.documents.get("room.scene")?.entities).toMatchObject({
    "light-3": { overrides: { lamp: { Transform2D: { x: 30 } } } },
    decoration: { parent: "light-3" },
  });
  await client.request({ type: "undo" });
  expect(client.state.documents.get("room.scene")).toEqual(manual);
});
