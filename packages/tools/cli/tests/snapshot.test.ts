import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAuthoring } from "@takten/build";
import { sha256Hex } from "@takten/tools-host";
import { Schema } from "effect";
import sharp from "sharp";

import { cliIn, configure, connectAgent, openTestTools, SCENE, serve, stopAll } from "./testbed";

setDefaultTimeout(90_000);
let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "takten-snapshot-test-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const { newProject, engine } = cliIn(() => temp);
const launch = { steps: 5, seed: 37 };
const shot = { step: 5, seed: 37, width: 1280, height: 720 };

test("a real MCP client queries, checks, captures and runs accepted X=128, then reproduces it from disk", async () => {
  const root = await newProject("position");
  const tools = await openTestTools(root);
  const live = await tools.serveLive({ port: 0, authoring: await loadAuthoring(tools.project) });
  const { client, call, json } = await connectAgent(root);
  try {
    const before = await json("run", { ...launch, source: "disk" });
    const diskScene = await Bun.file(join(root, SCENE)).text();
    const generated = await Bun.file(join(root, ".takten/documents.ts")).text();
    await live.documents.run(
      "component.set",
      {
        file: SCENE,
        entity: "player",
        component: "Transform2D",
        fields: { x: 128 },
      },
      "user:editor",
    );
    const { revision } = await json("list");
    const identity = { source: "session", revision };
    const read = await client.callTool({ name: "read", arguments: { file: SCENE } });
    expect(read.structuredContent).toMatchObject({
      ...identity,
      content: { entities: { player: { Transform2D: { x: 128 } } } },
    });
    const bounds = await json("scene.bounds", { ids: ["player"] });
    expect(bounds).toMatchObject({ snapshot: identity, entities: [{ id: "player", x: 128 }] });
    const current = await json("run", { ...launch, expectedRevision: revision });
    expect(current).toMatchObject(identity);
    expect(current.hash).not.toBe(before.hash);
    expect(current.codeHash).toBe(before.codeHash);
    expect(current.contentHash).not.toBe(before.contentHash);
    const check = await client.callTool({ name: "check", arguments: {} });
    expect(check.structuredContent).toMatchObject({
      ...identity,
      ok: true,
      contentHash: current.contentHash,
    });
    const picture = await client.callTool({ name: "screenshot", arguments: shot });
    expect(picture.structuredContent).toMatchObject({
      ...identity,
      step: 5,
      hash: current.hash,
      contentHash: current.contentHash,
    });
    const [image] = Schema.decodeUnknownSync(
      Schema.Tuple([
        Schema.Struct({ type: Schema.Literal("image"), data: Schema.String }),
        Schema.Unknown,
      ]),
    )(picture.content);
    const pixels = await sharp(Buffer.from(image.data, "base64")).removeAlpha().raw().toBuffer();
    const rgb = (x: number) => pixels.subarray((360 * 1280 + x) * 3, (360 * 1280 + x + 1) * 3);
    expect(rgb(640)).toEqual(rgb(50));
    expect(rgb(768)).not.toEqual(rgb(50));
    expect((await json("scene.bounds", { source: "disk" })).entities[0].x).toBe(0);
    expect(await json("run", { ...launch, source: "disk" })).toEqual(before);
    expect((await call("run", { ...launch, expectedRevision: before.revision })).failed).toBeTrue();
    expect(await Bun.file(join(root, SCENE)).text()).toBe(diskScene);
    expect(await Bun.file(join(root, ".takten/documents.ts")).text()).toBe(generated);
    const fromCli = await engine(
      "run",
      root,
      "--steps",
      "5",
      "--seed",
      "37",
      "--source",
      "session",
      "--expected-revision",
      revision,
      "--json",
    );
    expect(JSON.parse(fromCli.stdout).result).toEqual(current);
    await json("save", { files: [SCENE], expectedRevision: revision });
    const diskPicture = await client.callTool({
      name: "screenshot",
      arguments: { ...shot, source: "disk" },
    });
    expect(diskPicture.content).toMatchObject([
      { type: "image", data: image.data },
      { type: "text" },
    ]);
    const saved = await json("run", { ...launch, source: "disk" });
    expect(saved).toMatchObject({
      source: "disk",
      seed: launch.seed,
      hash: current.hash,
      initialHash: current.initialHash,
      codeHash: current.codeHash,
      contentHash: current.contentHash,
      assetHash: current.assetHash,
    });
  } finally {
    await client.close();
    await live.stop();
    await tools.dispose();
  }
});

test("session selection fails offline and release and frozen checks select saved files", async () => {
  const root = await newProject("disk");
  const absent = await engine("run", root, "--steps", "1", "--source", "session", "--json");
  expect(absent.code).toBe(1);
  expect(absent.stdout).toMatch(/no live session/);
  const tools = await openTestTools(root);
  const live = await tools.serveLive({ port: 0, authoring: await loadAuthoring(tools.project) });
  try {
    await live.documents.acquireSourceEdit(SCENE, "lost", 1);
    const dirty = await engine("run", root, "--steps", "1", "--json");
    expect(dirty.code).toBe(1);
    expect(dirty.stdout).toMatch(/main.scene.*unavailable/);
    const disk = await engine("run", root, "--source", "disk", "--steps", "1", "--json");
    const { revision } = JSON.parse(disk.stdout).result;
    for (const args of [
      ["check", root, "--frozen"],
      ["build", root, "--target", "web"],
    ]) {
      const rejected = await engine(...args, "--source", "session", "--json");
      expect(rejected.code).not.toBe(0);
      expect(rejected.stdout).toContain("disk");
      const outcome = await engine(...args, "--json");
      expect(JSON.parse(outcome.stdout)).toMatchObject({
        ok: true,
        result: { source: "disk", revision },
      });
    }
    const unsupported = await engine(
      "release",
      root,
      "--target",
      "web",
      "--source",
      "session",
      "--json",
    );
    expect(unsupported.code).not.toBe(0);
    const release = await engine(
      "release",
      root,
      "--target",
      "web",
      "--source",
      "disk",
      "--expected-revision",
      revision,
      "--json",
    );
    expect(JSON.parse(release.stdout)).toMatchObject({
      ok: true,
      result: { source: "disk", revision, target: "web" },
    });
    await live.documents.handoffSourceEdit(SCENE, "lost");
    await Bun.write(join(root, SCENE), '{"entities":{}}');
    const stale = await engine("check", root, "--frozen", "--json");
    expect(stale.code).toBe(1);
    expect(stale.stdout).toContain(SCENE);
  } finally {
    await live.stop();
    await tools.dispose();
  }
});

test("an attached preview keeps accepted asset text across later disk and source changes", async () => {
  const root = await newProject("preview");
  const file = "assets/note.txt";
  const saved = "on disk";
  await Bun.write(join(root, file), saved);
  const tools = await openTestTools(root);
  let text = "accepted";
  const live = await tools.serveLive({
    port: 0,
    authoring: await loadAuthoring(tools.project),
    getLiveSourceBuffers: () =>
      new Map([[file, { text, version: 1, baseHash: sha256Hex(saved), ownerSessionId: "editor" }]]),
  });
  const servers: Bun.Subprocess[] = [];
  try {
    const url = await serve(
      join(import.meta.dir, "../src/main.ts"),
      servers,
      "dev",
      root,
      "--no-services",
      "--no-server",
    );
    expect((await fetch(url)).status).toBe(200);
    text = "later";
    await Bun.write(join(root, file), "later");
    expect(await (await fetch(new URL(file, url))).text()).toBe("accepted");
  } finally {
    await stopAll(servers);
    await live.stop();
    await tools.dispose();
  }
});

test("a scoped play handle keeps its own prefab, table and imported module until close", async () => {
  const root = await newProject("held");
  await configure(root, { tables: { schema: "src/tables.ts", dir: "tables" } });
  const prefab = "prefabs/player.prefab";
  const table = "tables/offsets.csv";
  const code = "src/delta.ts";
  const originalModule = "export const delta = 1;";
  const initial = await Bun.file(join(root, SCENE)).json();
  await Bun.write(join(root, prefab), JSON.stringify({ ...initial, root: "player" }));
  await Bun.write(
    join(root, SCENE),
    JSON.stringify({ entities: { player: { prefab: "prefabs/player" } } }),
  );
  await Bun.write(
    join(root, "src/tables.ts"),
    `
    import { col, defineDatabase, defineTable } from "@takten/tables/schema";
    const offsets = defineTable("offsets", { columns: { id: col.id(), dx: col.int() } });
    export default defineDatabase({ tables: { offsets } });
  `,
  );
  await Bun.write(join(root, table), "id,dx\nplayer,2\n");
  await Bun.write(join(root, code), originalModule);
  const main = join(root, "src/main.ts");
  await Bun.write(
    main,
    `
    import { Tables } from "@takten/tables";
    import { offsets } from "@project/tables";
    import { delta } from "./delta";
  ` +
      (await Bun.file(main).text()).replace(
        "transform.x += move.x * SPEED * dt;",
        'transform.x += delta + app.get(Tables).get(offsets, "player").dx;',
      ),
  );
  const tools = await openTestTools(root);
  const buffers = new Map<
    string,
    { text: string; version: number; baseHash: string; ownerSessionId: string }
  >();
  const live = await tools.serveLive({
    port: 0,
    authoring: await loadAuthoring(tools.project),
    getLiveSourceBuffers: () => buffers,
  });
  const { client, call, json } = await connectAgent(root);
  try {
    const start = () => json("run_start", { seed: 7, width: 480, height: 240 });
    const x = async (run: string) =>
      (await json("run_entities", { run, components: ["Player", "Transform2D"] })).entities[0]
        .components.Transform2D.x;
    const first = await start();
    await live.documents.run(
      "component.set",
      {
        file: prefab,
        entity: "player",
        component: "Transform2D",
        fields: { x: 30 },
      },
      "user:editor",
    );
    await live.documents.acquireSourceEdit(table, "editor", 1);
    buffers.set(table, {
      text: "id,dx\nplayer,5\n",
      version: 1,
      baseHash: sha256Hex("id,dx\nplayer,2\n"),
      ownerSessionId: "editor",
    });
    buffers.set(code, {
      text: "export const delta = 7;",
      version: 2,
      baseHash: sha256Hex(originalModule),
      ownerSessionId: "editor",
    });
    const second = await start();
    expect(second.codeHash).not.toBe(first.codeHash);
    expect(second.contentHash).not.toBe(first.contentHash);
    for (const [run, revision, position] of [
      [first.run, first.revision, 15],
      [second.run, second.revision, 90],
    ] as const) {
      expect(await json("run_frames", { run, frames: 5 })).toMatchObject({ revision, step: 5 });
      expect(await x(run)).toBe(position);
      expect(
        await json("scene.bounds", { run, components: ["Player", "Transform2D"] }),
      ).toMatchObject({ revision, entities: [{ x: position }] });
      const picture = await client.callTool({ name: "run_picture", arguments: { run } });
      expect(picture.structuredContent).toMatchObject({ revision, step: 5 });
      expect((await call("run_close", { run })).failed).toBeFalse();
      expect((await call("run_entities", { run })).failed).toBeTrue();
    }
    expect(await Bun.file(join(root, code)).text()).toBe(originalModule);
    expect(await Bun.file(join(root, table)).text()).toBe("id,dx\nplayer,2\n");
  } finally {
    await client.close();
    await live.stop();
    await tools.dispose();
  }
});
