import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAuthoring, NATIVE_HOST_LIB_ENV, nativeHostLibraryName } from "@takten/build";
import { defineCommand } from "@takten/commands";
import { ComponentRegistry } from "@takten/scene";
import { describeCatalog } from "@takten/session";
import { ENGINE_ROOT } from "@takten/tools-host";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import sharp from "sharp";

import { editInputOf } from "../src/editing";
import { ScopedRuns } from "../src/mcp/openRuns";
import { defineTool } from "../src/mcp/server";

import {
  cliIn,
  configure,
  connectAgent,
  createLamp,
  errorOf,
  eventually,
  followPage,
  openTestTools,
  SCENE,
  serve,
  stopAll,
} from "./testbed";

setDefaultTimeout(60_000);

/** Outside the repository: nothing may depend on its node_modules. */
let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-cli-test-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const { newProject, engine } = cliIn(() => temp);

describe("takten mcp, with the client of the official SDK", () => {
  test("MCP and CLI select the same reviewed revision and refuse stale edits and unreviewed saves", async () => {
    const project = await newProject("review-save");
    const tools = await openTestTools(project);
    const live = await tools.serveLive({ port: 0, authoring: await loadAuthoring(tools.project) });
    const { client, call, json } = await connectAgent(project);
    try {
      const listed = await client.listTools();
      for (const name of ["list", "read", "edit", "save"]) {
        const output = listed.tools.find((tool) => tool.name === name)?.outputSchema;
        expect(output?.required).toContain("revision");
        expect(output?.required).toContain("source");
      }
      const savedScene = await Bun.file(join(project, SCENE)).json();
      const commands = [createLamp("accepted")];
      const editFile = join(project, "batch.json");
      await Bun.write(editFile, JSON.stringify({ commands }));
      const dry = await engine(
        "apply",
        editFile,
        project,
        "--source",
        "session",
        "--dry-run",
        "--json",
      );
      const plan = await json("edit", { commands, dryRun: true });
      expect(JSON.parse(dry.stdout).result).toMatchObject({
        source: "session",
        revision: plan.revision,
        operation: plan.operation,
      });
      const receipt = await client.callTool({
        name: "edit",
        arguments: { commands, expectedRevision: plan.revision },
      });
      const liveRead = await client.callTool({ name: "read", arguments: { file: SCENE } });
      const { revision } = Schema.decodeUnknownSync(
        Schema.Struct({ revision: Schema.NonEmptyString }),
      )(liveRead.structuredContent);
      expect(receipt.structuredContent).toMatchObject({ operation: plan.operation, revision });
      expect(liveRead.structuredContent).toMatchObject({
        source: "session",
        format: "json",
        content: { entities: { accepted: {} } },
      });
      const disk = await client.callTool({
        name: "read",
        arguments: { file: SCENE, source: "disk" },
      });
      expect(disk.structuredContent).toMatchObject({ source: "disk", content: savedScene });
      expect(disk.structuredContent).not.toMatchObject({ revision });
      const stale = await engine(
        "apply",
        editFile,
        project,
        "--source",
        "session",
        "--expected-revision",
        plan.revision,
        "--json",
      );
      expect(stale.code).toBe(1);
      expect(stale.stdout).toContain("CONFLICT");
      const current = await json("list");
      expect(current.revision).toBe(revision);
      expect((await call("save")).failed).toBeTrue();
      expect(await Bun.file(join(project, SCENE)).json()).toEqual(savedScene);
      expect(
        (await json("save", { files: [SCENE], expectedRevision: current.revision })).saved,
      ).toEqual([SCENE]);
      expect((await json("read", { file: SCENE, source: "disk" })).entities.accepted).toBeDefined();
    } finally {
      await client.close();
      await live.stop();
      await tools.dispose();
    }
  });
  test("CLI and MCP agree on named modes, ambiguous files, parameter errors and explicit layouts", async () => {
    const project = await newProject("scene-modes");
    await configure(project, { startScene: { id: "title" } });
    await Bun.write(join(project, SCENE), '{"entities":{}}');
    await Bun.write(
      join(project, "src/main.ts"),
      `
      import { createApp } from "@takten/core";
      import { defineScene } from "@takten/scene/runtime";
      import { Effect, Schema } from "effect";
      export const inputs = [];
      export const scenes = [
        defineScene({ id: "title" }),
        defineScene({ id: "battle", layout: "${SCENE}" }),
        defineScene({
          id: "training", layout: "${SCENE}", params: Schema.Struct({ difficulty: Schema.Int }),
          onEnter(ctx) { if (ctx.params.difficulty !== 2) throw new Error("wrong parameters"); ctx.spawn(); }
        }),
      ];
      export const configure = options => Effect.succeed(createApp(options));
    `,
    );
    const { client, call, json } = await connectAgent(project);
    try {
      const run = (scene: object | string) =>
        engine(
          "run",
          project,
          "--steps",
          "2",
          "--seed",
          "1",
          "--json",
          "--scene",
          typeof scene === "string" ? scene : JSON.stringify(scene),
        );
      for (const [scene, error] of [
        [{ modeFor: SCENE }, /battle.*training.*layout-only/],
        [{ id: "training", params: { difficulty: "easy" } }, /difficulty/],
      ] as const) {
        const cli = await run(scene);
        expect(cli.code).not.toBe(0);
        expect(cli.stdout + cli.stderr).toMatch(error);
        const mcp = await call("run", { steps: 2, scene });
        expect(mcp.failed).toBe(true);
        expect(mcp.text).toMatch(error);
      }
      for (const scene of [SCENE, { id: "training", params: { difficulty: 2 } }]) {
        const cli = await run(scene);
        expect(cli.code).toBe(0);
        const mcp = await json("run", { seed: 1, steps: 2, scene });
        expect(mcp).toMatchObject({
          ...JSON.parse(cli.stdout).result,
          launch:
            typeof scene === "string"
              ? { kind: "layout", file: SCENE }
              : { kind: "definition", ...scene },
        });
      }
    } finally {
      await client.close();
    }
  });

  test("an agent can read, edit, run and look at the project", async () => {
    const project = await newProject("mcp");
    // Output of the game must not end up between the messages.
    const main = join(project, "src/main.ts");
    await Bun.write(main, `console.log("hello from the game");\n${await Bun.file(main).text()}`);
    await Bun.write(
      join(project, "plugins/loud.ts"),
      `import { definePlugin } from "@takten/tools-host";
import { Layer } from "effect";
console.log("hello from the plugin");
process.stdout.write("written directly\\n");
export default definePlugin({ name: "loud", layer: () => Layer.empty });`,
    );
    await configure(project, { plugins: [{ use: "./plugins/loud.ts" }] });
    const { client, errors, call, json } = await connectAgent(project);
    try {
      const { tools } = await client.listTools();
      expect(tools.map(({ name }) => name)).toContain("edit");
      expect(tools.map(({ name }) => name)).not.toContain("explain_tiles");
      const allDescriptions = tools.map(({ description }) => description ?? "").join("\n");
      expect(allDescriptions).toContain(".takten/scene.schema.json");
      expect(allDescriptions).toContain(".takten/documents.ts");
      expect(tools.find(({ name }) => name === "read")?.description).toContain("CSV");
      const before = await json("run", { steps: 5 });
      expect((await call("edit", { commands: [createLamp("a")] })).failed).toBe(false);
      expect(Object.keys((await json("read", { file: SCENE })).entities)).toEqual(["a", "player"]);
      expect((await json("run", { steps: 5 })).hash).not.toBe(before.hash);

      const refused = await call("edit", {
        commands: [{ name: "entity.create", input: { file: SCENE } }],
      });
      expect(refused.failed).toBe(true);
      expect(refused.text).toContain("entity");

      expect((await call("list")).failed).toBe(false);
      expect((await call("list", { force: true })).failed).toBe(true);
      expect(() => defineTool("bad", "Does nothing.", Schema.Struct({}), async () => [])).toThrow(
        /emptyInput/,
      );

      await Bun.write(join(project, "assets/unused.mp3"), "a sound");
      const rename = {
        name: "asset.rename",
        input: { from: "assets/unused.mp3", to: "assets/hop.mp3" },
      };
      const mixed = await call("edit", { commands: [rename, createLamp("b")] });
      expect([mixed.failed, mixed.text]).toEqual([true, expect.stringContaining("only command")]);
      expect((await call("edit", { commands: [rename] })).text).toBe(
        "moved assets/unused.mp3 to assets/hop.mp3",
      );
      expect(await Bun.file(join(project, "assets/unused.mp3")).exists()).toBe(false);
      expect(await Bun.file(join(project, "assets/hop.mp3")).text()).toBe("a sound");

      const { image } = await call("screenshot", { width: 64, height: 36 });
      expect(await sharp(image).metadata()).toMatchObject({ format: "png", width: 64, height: 36 });
      expect(errors).toEqual([]);
    } finally {
      await client.close();
    }
  });

  test("with the editor open, the commands that agents are told and may run are those of its session", async () => {
    const project = await newProject("mcp-live");
    const authoring = join(project, "src/authoring.ts");
    const template = await Bun.file(authoring).text();
    // A command of the project that does what a built-in one does.
    const withCommand = (name: string) => `${template}
import { builtinCommands } from "@takten/commands";
const remove = builtinCommands.find((command) => command.name === "entity.delete");
export const commands = [{ ...remove, name: "${name}" }];
`;
    await Bun.write(authoring, withCommand("test.old"));
    const servers: Bun.Subprocess[] = [];
    const sockets: WebSocket[] = [];
    const link = await serve(join(import.meta.dir, "../src/main.ts"), servers, "editor", project);
    const page = followPage(sockets, link);
    const { client, call, json } = await connectAgent(project);
    const told = async () => {
      const { tools } = await client.listTools();
      const edit = JSON.stringify(tools.find(({ name }) => name === "edit")?.inputSchema);
      return ["test.old", "test.new"].filter((name) => edit.includes(`"${name}"`));
    };
    const run = (name: string, entity: string) =>
      call("edit", { commands: [{ name, input: { file: SCENE, entity } }] });
    try {
      expect(await told()).toEqual(["test.old"]);
      expect((await call("edit", { commands: [createLamp("a"), createLamp("b")] })).failed).toBe(
        false,
      );
      // The editor keeps its commands while the lamps are not saved.
      await Bun.write(authoring, withCommand("test.new"));
      await eventually(
        async () => errorOf(page.at(-1)),
        (error) => error === null,
      );
      expect(await told()).toEqual(["test.old"]);
      expect(await run("test.old", "a")).toMatchObject({ failed: false });
      expect(await run("test.new", "b")).toMatchObject({
        failed: true,
        text: expect.stringContaining('UNKNOWN_COMMAND: there is no command "test.new"'),
      });

      const { revision, contributors } = await json("list");
      expect((await call("save")).failed).toBe(true);
      expect(
        (await call("save", { files: [SCENE], expectedRevision: revision, contributors })).failed,
      ).toBe(false);
      await eventually(
        async () => page.at(-1),
        (message) => message === "reload",
      );
      expect(await told()).toEqual(["test.new"]);
      expect(await run("test.new", "b")).toMatchObject({ failed: false });
      expect(await run("test.old", "player")).toMatchObject({
        failed: true,
        text: expect.stringContaining('UNKNOWN_COMMAND: there is no command "test.old"'),
      });
    } finally {
      await client.close();
      for (const socket of sockets) socket.close();
      await stopAll(servers);
    }
  }, 120_000);

  test("a long-lived MCP client reflects reloaded startScene and assets from the live editor", async () => {
    const project = await newProject("mcp-live-config");
    const servers: Bun.Subprocess[] = [];
    const sockets: WebSocket[] = [];
    const link = await serve(join(import.meta.dir, "../src/main.ts"), servers, "editor", project);
    const page = followPage(sockets, link);
    const { client, call, json } = await connectAgent(project);
    try {
      const before = await json("list");
      expect(before.openInEditor).toBe(true);
      expect(before.startScene).toBe(SCENE);
      expect(before.assets).toEqual(["player.png"]);

      const altScene = "scenes/alt.scene";
      const samplePng = await Bun.file(join(project, "assets/player.png")).bytes();
      await Bun.write(join(project, altScene), JSON.stringify({ entities: {} }));
      await Bun.write(join(project, "media/star.png"), samplePng);
      await configure(project, { startScene: altScene, assets: "media" });
      await eventually(
        async () => {
          const next = await json("list");
          return next.startScene === altScene && next.assets.includes("star.png") ? next : null;
        },
        (next) => next !== null,
      );
      const after = await json("list");
      expect(after.openInEditor).toBe(true);
      expect(after.startScene).toBe(altScene);
      expect(after.assets).toEqual(["star.png"]);

      // The restarted live session owns `media/` in ProjectDocuments too, so `asset.add` accepts `media/pending.png`.
      await Bun.write(join(project, ".takten/files/pending.png"), samplePng);
      const added = await call("edit", {
        commands: [
          {
            name: "asset.add",
            input: {
              files: [{ from: ".takten/files/pending.png", to: "media/pending.png" }],
            },
          },
        ],
      });
      expect(added.failed).toBe(false);
      expect(await Bun.file(join(project, "media/pending.png")).exists()).toBe(true);

      const fresh = await connectAgent(project);
      try {
        const freshList = await fresh.json("list");
        expect(freshList.startScene).toBe(after.startScene);
        expect(freshList.assets).toContain("star.png");
      } finally {
        await fresh.client.close();
      }

      // While unsaved edits hold back session restart, changing `assets` in takten.json must not leak the new folder.
      expect((await call("edit", { commands: [createLamp("hold")] })).failed).toBe(false);
      expect((await json("list")).unsaved).toContain(SCENE);
      const heldAt = page.length;
      await Bun.write(join(project, "extra/moon.png"), samplePng);
      await configure(project, { startScene: altScene, assets: "extra" });
      await eventually(
        async () => page.slice(heldAt).at(-1),
        (message) => errorOf(message) === null,
      );
      const heldList = await json("list");
      expect(heldList.assets).toContain("star.png");
      expect(heldList.assets).not.toContain("moon.png");
      // Editor HTTP asset reads and upload validation must also stay bound to the active session's `media/` folder.
      const editorOrigin = new URL(link).origin;
      const { token } = (await Bun.file(join(project, ".takten/session.json")).json()) as {
        readonly token: string;
      };
      const upload = (folder: string, name: string) =>
        fetch(
          `${editorOrigin}/_editor/upload?folder=${encodeURIComponent(folder)}&name=${encodeURIComponent(name)}`,
          {
            method: "POST",
            headers: { origin: editorOrigin, authorization: `Bearer ${token}` },
            body: samplePng,
          },
        );
      expect((await fetch(`${editorOrigin}/assets/star.png`)).status).toBe(200);
      expect((await fetch(`${editorOrigin}/assets/moon.png`)).status).toBe(404);
      expect((await upload("media", "held.png")).status).toBe(200);
      expect((await upload("extra", "too-early.png")).status).toBe(403);

      // Saving releases the restart and switches the live session, MCP list, and HTTP asset routes atomically to `extra/`.
      const reviewed = await json("list");
      expect(
        (
          await call("save", {
            files: [SCENE],
            expectedRevision: reviewed.revision,
            contributors: reviewed.contributors,
          })
        ).failed,
      ).toBe(false);
      await eventually(
        async () => {
          const next = await json("list");
          return next.assets.includes("moon.png") && !next.assets.includes("star.png")
            ? next
            : null;
        },
        (next) => next !== null,
      );
      expect((await fetch(`${editorOrigin}/assets/moon.png`)).status).toBe(200);
      expect((await fetch(`${editorOrigin}/assets/star.png`)).status).toBe(404);
      expect((await upload("extra", "after-save.png")).status).toBe(200);
      expect((await upload("media", "old-folder.png")).status).toBe(403);
    } finally {
      await client.close();
      for (const socket of sockets) socket.close();
      await stopAll(servers);
    }
  }, 120_000);

  test("what the game starts while it is checked does not go on in the server", async () => {
    const project = await newProject("mcp-check");
    let calls = 0;
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        calls++;
        return new Response();
      },
    });
    const main = join(project, "src/main.ts");
    const start = `if (import.meta.env.PLATFORM !== "headless") setInterval(() => void fetch("${server.url}"), 20);\n`;
    await Bun.write(main, start + (await Bun.file(main).text()));
    const { client, errors, call } = await connectAgent(project);
    try {
      for (let checks = 0; checks < 2; checks++) {
        const before = calls;
        expect((await call("check")).text).not.toContain("configure");
        expect(calls).toBeGreaterThan(before);
        const after = calls;
        await Bun.sleep(300);
        expect(calls).toBe(after);
      }
      expect(errors).toEqual([]);
    } finally {
      await client.close();
    }
  });

  test("an agent can fill a tile map by rules and ask why a cell has its tile", async () => {
    const project = await newProject("mcp-wfc");
    const authoring = join(project, "src/authoring.ts");
    await Bun.write(
      authoring,
      `import { generateTiles, wfcKind } from "@takten/procgen/authoring";
import { tilemapKind, tilesetKind } from "@takten/tilemap/authoring";
${await Bun.file(authoring).text()}
export const dataKinds = [tilemapKind, tilesetKind, wfcKind];
export const commands = [generateTiles];
`,
    );
    const tileset = "crypt.tileset.json";
    const layers = [{ name: "ground", tileset }];
    await Bun.write(join(project, "assets/crypt.tilemap.json"), JSON.stringify({ layers }));
    const rules = {
      tileset,
      model: "patterns",
      samples: [{ rows: ["5*1:0,0", ...Array(3).fill("1:0,0 3*1:1,0 1:0,0"), "5*1:0,0"] }],
      names: { wall: "1:0,0", floor: "1:1,0" },
      edges: ["wall"],
    };
    await Bun.write(join(project, "assets/crypt.wfc.json"), JSON.stringify(rules));
    const where = {
      file: "assets/crypt.tilemap.json",
      layer: "ground",
      rules: "assets/crypt.wfc.json",
      region: { x: 0, y: 0, width: 5, height: 5 },
    };
    const { client, call } = await connectAgent(project);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toContain("explain_tiles");
      const created = await call("edit", {
        commands: [
          {
            name: "wfc.createRules",
            input: {
              file: "assets/extra.wfc.json",
              tileset,
              samples: [{ rows: ["1:0,0 1:1,0 1:0,0", "1:1,0 1:1,0 1:1,0", "1:0,0 1:1,0 1:0,0"] }],
            },
          },
        ],
      });
      expect(created).toEqual({ text: "saved: assets/extra.wfc.json", failed: false });
      const bad = await call("edit", {
        commands: [
          {
            name: "wfc.createRules",
            input: {
              file: "assets/bad.wfc.json",
              tileset,
              samples: [{ rows: ["1:0,0 1:1,0 1:0,0", "1:1,0 bad 1:1,0", "1:0,0 1:1,0 1:0,0"] }],
            },
          },
        ],
      });
      expect(bad.failed).toBe(true);
      expect(bad.text).toContain("INVALID_DOCUMENT");
      expect(bad.text).toContain("/samples/0/rows/1");
      const filled = await call("edit", { commands: [{ name: "wfc.generate", input: where }] });
      expect(filled).toEqual({ text: "saved: assets/crypt.tilemap.json", failed: false });
      const why = await call("explain_tiles", { ...where, cell: { x: 0, y: 2 } });
      expect(why.text).toContain('at the edge of the map and can only be "wall"');
      const wrong = await call("explain_tiles", { ...where, layer: "grund" });
      expect(wrong).toEqual({
        text: 'assets/crypt.tilemap.json has no layer "grund"; it has ground',
        failed: true,
      });
    } finally {
      await client.close();
    }
  });

  test("an agent can try its own change: play, look, go back and play again", async () => {
    const project = await newProject("mcp-play");
    const main = join(project, "src/main.ts");
    const code = await Bun.file(main).text();
    const loud = code.replace(
      "transform.x += move.x * SPEED * dt;",
      `$&
          if (move.y > 0) throw new Error("no way down");
          if (move.x > 0 && transform.x > 200) console.warn("far right");`,
    );
    expect(loud).not.toBe(code);
    await Bun.write(main, loud);
    const { client, call, json } = await connectAgent(project);
    try {
      const { run, step } = await json("run_start", { seed: 7, width: 320, height: 180 });
      expect(step).toBe(0);
      const x = async () => {
        const { entities } = await json("run_entities", {
          run,
          components: ["Player", "Transform2D"],
        });
        return entities[0].components.Transform2D.x ?? 0;
      };
      const still = await json("run_frames", { run, frames: 30 });
      expect(still).toMatchObject({ step: 30, scene: SCENE, log: [] });
      const start = await call("run_picture", { run });

      const moved = await json("run_frames", { run, frames: 60, actions: { "move.right": true } });
      expect(moved.step).toBe(90);
      expect(moved.log[0]).toMatchObject({ level: "warn", text: "far right" });
      expect(await x()).toBeCloseTo(240, 0);
      const end = await call("run_picture", { run });
      expect(await sharp(end.image).metadata()).toMatchObject({ width: 320, height: 180 });
      expect(end.image?.equals(start.image as Buffer)).toBe(false);

      expect(await json("run_back", { run, step: 30 })).toMatchObject({
        step: 30,
        hash: still.hash,
      });
      expect(await x()).toBe(0);
      expect((await json("run_frames", { run, frames: 60 })).hash).toBe(moved.hash);

      const crash = await call("run_frames", { run, keys: { KeyS: true } });
      expect(crash.failed).toBe(true);
      expect(crash.text).toContain("no way down");
      const line = loud.split("\n").findIndex((text) => text.includes("no way down")) + 1;
      expect(crash.text).toContain(`src/main.ts:${line}:`);

      expect((await call("run_close", { run })).failed).toBe(false);
      const closed = await call("run_frames", { run });
      expect(closed.failed).toBe(true);
      expect(closed.text).toContain(`there is no ${run}`);
    } finally {
      await client.close();
    }
  });

  test("a recursive command schema keeps its own root references inside the MCP edit schema", async () => {
    const project = await newProject("mcp-recursive");
    const authoring = join(project, "src/authoring.ts");
    await Bun.write(
      authoring,
      `${await Bun.file(authoring).text()}
import { defineCommand } from "@takten/commands";
import { Cause, Effect, Exit, Fiber, Runtime, Schema, Scope, Stream } from "effect";
interface Tree {
  readonly file?: string;
  readonly id: string;
  readonly meta?: { readonly $ref: string };
  readonly children?: readonly Tree[];
}
const tree: Schema.Codec<Tree> = Schema.suspend((): Schema.Codec<Tree> =>
  Schema.Struct({
    file: Schema.optionalKey(Schema.String),
    id: Schema.String,
    meta: Schema.optionalKey(
      Schema.Struct({ $ref: Schema.String }).annotate({ default: { $ref: "#" } }),
    ),
    children: Schema.optionalKey(Schema.Array(tree)),
  }).annotate({ identifier: "Node" }),
);
const otherNode = Schema.Struct({
  entity: Schema.String,
  x: Schema.Int,
}).annotate({ identifier: "Node" });
export const commands = [
  defineCommand("tree.place", "Places a tree of entities.", tree, (draft, root) => {
    const file = root.file ?? "${SCENE}";
    const visit = (node: Tree, parent?: string) => {
      draft.set(file, ["entities", node.id], parent === undefined ? {} : { parent });
      for (const child of node.children ?? []) visit(child, node.id);
    };
    visit(root);
  }),
  defineCommand("node.move", "Moves an entity.", otherNode, (draft, { entity, x }) => {
    draft.set("${SCENE}", ["entities", entity, "Transform2D", "x"], x);
  }),
];
`,
    );
    const mcpClientEntry = Bun.resolveSync(
      "@modelcontextprotocol/sdk/client/index.js",
      import.meta.dir,
    );
    const { default: Ajv2020 } = (await import(
      Bun.resolveSync("ajv/dist/2020.js", mcpClientEntry)
    )) as {
      default: new (options: { strict: boolean }) => {
        compile(schema: object): (data: unknown) => boolean;
      };
    };
    const { client, call, json } = await connectAgent(project);
    try {
      const { tools } = await client.listTools();
      const inputSchema = tools.find(({ name }) => name === "edit")?.inputSchema as
        | { $defs?: Record<string, { properties?: Record<string, { default?: unknown }> }> }
        | undefined;
      expect(inputSchema).toBeDefined();
      expect(inputSchema?.$defs?.Node?.properties?.meta?.default).toEqual({ $ref: "#" });
      const validate = new Ajv2020({ strict: true }).compile(inputSchema!);
      const nested = {
        commands: [
          {
            name: "tree.place",
            input: {
              file: SCENE,
              id: "trunk",
              children: [{ id: "branch", children: [{ id: "leaf" }] }],
            },
          },
          { name: "node.move", input: { entity: "player", x: 12 } },
        ],
      };
      expect(validate(nested)).toBe(true);
      expect(
        validate({
          commands: [{ name: "tree.place", input: { id: "trunk", children: [{ wrong: 1 }] } }],
        }),
      ).toBe(false);
      expect(
        validate({
          commands: [{ name: "node.move", input: { id: "trunk" } }],
        }),
      ).toBe(false);

      expect(await call("edit", nested)).toMatchObject({ failed: false });
      const scene = await json("read", { file: SCENE });
      expect(scene.entities.trunk).toEqual({});
      expect(scene.entities.branch).toEqual({ parent: "trunk" });
      expect(scene.entities.leaf).toEqual({ parent: "branch" });
      expect(scene.entities.player.Transform2D.x).toBe(12);
    } finally {
      await client.close();
    }
  });

  test("a command whose input has an unrepresentable leaf keeps its enclosing JSON Schema, notes the leaf, and runs through MCP edit", async () => {
    const project = await newProject("mcp-date");
    const authoring = join(project, "src/authoring.ts");
    await Bun.write(
      authoring,
      `${await Bun.file(authoring).text()}
import { defineCommand } from "@takten/commands";
import { Schema, SchemaTransformation } from "effect";
const isoDateString = Schema.declare(
  (value): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value)),
  { expected: "an ISO date string" },
);
const isoDate = isoDateString.pipe(
  Schema.decodeTo(
    Schema.Date,
    SchemaTransformation.transform({
      decode: (value) => new Date(value),
      encode: (value) => value.toISOString(),
    }),
  ),
);
export const commands = [
  defineCommand(
    "test.stamp",
    "Moves an entity to the year of a date.",
    Schema.Struct({ entity: Schema.String, when: isoDate }),
    (draft, { entity, when }) => {
      draft.set("${SCENE}", ["entities", entity, "Transform2D", "x"], when.getUTCFullYear());
    },
  ),
  defineCommand(
    "test.year",
    "Moves player to the year of a bare date string.",
    isoDate,
    (draft, when) => {
      draft.set("${SCENE}", ["entities", "player", "Transform2D", "y"], when.getUTCFullYear());
    },
  ),
];
`,
    );
    const mcpClientEntry = Bun.resolveSync(
      "@modelcontextprotocol/sdk/client/index.js",
      import.meta.dir,
    );
    const { default: Ajv2020 } = (await import(
      Bun.resolveSync("ajv/dist/2020.js", mcpClientEntry)
    )) as {
      default: new (options: { strict: boolean }) => {
        compile(schema: object): (data: unknown) => boolean;
      };
    };
    const { client, call, json } = await connectAgent(project);
    try {
      const { tools } = await client.listTools();
      const inputSchema = tools.find(({ name }) => name === "edit")?.inputSchema as {
        properties?: {
          commands?: {
            items?: {
              oneOf?: {
                properties?: { name?: { const?: string }; input?: Record<string, unknown> };
              }[];
            };
          };
        };
      };
      const stampEntry = inputSchema.properties?.commands?.items?.oneOf?.find(
        (item) => item.properties?.name?.const === "test.stamp",
      );
      expect(stampEntry?.properties?.input).toEqual({
        type: "object",
        properties: {
          entity: { type: "string" },
          when: {
            description: expect.stringContaining(
              "an ISO date string cannot be represented in JSON Schema",
            ),
          },
        },
        required: ["entity", "when"],
        additionalProperties: false,
      });
      const yearEntry = inputSchema.properties?.commands?.items?.oneOf?.find(
        (item) => item.properties?.name?.const === "test.year",
      );
      expect(yearEntry?.properties?.input).toEqual({
        description: expect.stringContaining(
          "an ISO date string cannot be represented in JSON Schema",
        ),
      });

      const validate = new Ajv2020({ strict: true }).compile(inputSchema);
      expect(validate({ commands: [{ name: "component.set", input: {} }] })).toBe(false);
      expect(validate({ commands: [{ name: "test.stamp", input: {} }] })).toBe(false);
      const validCall = {
        commands: [
          { name: "test.stamp", input: { entity: "player", when: "2026-06-01T00:00:00.000Z" } },
          { name: "test.year", input: "2027-06-01T00:00:00.000Z" },
        ],
      };
      expect(validate(validCall)).toBe(true);

      expect(await call("edit", validCall)).toMatchObject({ failed: false });
      expect((await json("read", { file: SCENE })).entities.player.Transform2D).toEqual({
        x: 2026,
        y: 2027,
      });

      const badCall = {
        commands: [{ name: "test.stamp", input: { entity: "player", when: "not-a-date" } }],
      };
      expect(await call("edit", badCall)).toMatchObject({
        failed: true,
        text: expect.stringContaining("INVALID_INPUT"),
      });
    } finally {
      await client.close();
    }
  });

  test("a run that nobody uses closes by itself", async () => {
    let closed = 0;
    const runs = new ScopedRuns<{ readonly id: string }>(100);
    const run = { id: "demo" };
    await Effect.runPromise(
      Effect.gen(function* () {
        const name = yield* runs.start(
          Effect.acquireRelease(Effect.succeed(run), () =>
            Effect.sync(() => {
              closed++;
            }),
          ),
        );
        yield* TestClock.adjust("99 millis");
        expect(yield* runs.get(name)).toBe(run);
        yield* TestClock.adjust("99 millis");
        expect(closed).toBe(0);
        yield* TestClock.adjust("1 millis");
        expect(closed).toBe(1);
        expect((yield* Effect.flip(runs.get(name))).message).toContain(`there is no ${name}`);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });

  test("read returns standard CSV (LF line endings) for managed tables using the session's own schema generation, and JSON for scenes and custom .csv dataKinds", async () => {
    const project = await newProject("mcp-tables-csv");
    await configure(project, {
      tables: { schema: "src/tables.ts", dir: "tables" },
    });
    const tableSchema = (
      rarityMode: "none" | "optional" | "required",
    ) => `import { col, defineDatabase, defineTable } from "@takten/tables/schema";
const weapons = defineTable("weapons", {
  columns: {
    id: col.id(),
    title: col.string(),
    damage: col.int({ min: 1 }),
    tags: col.list(col.string()),${
      rarityMode === "optional"
        ? "\n    rarity: col.string({ optional: true }),"
        : rarityMode === "required"
          ? "\n    rarity: col.string(),"
          : ""
    }
  },
});
export default defineDatabase({ tables: { weapons } });
`;
    await Bun.write(join(project, "src/tables.ts"), tableSchema("none"));
    const authoring = join(project, "src/authoring.ts");
    await Bun.write(
      authoring,
      `${await Bun.file(authoring).text()}
import { defineCommand } from "@takten/commands";
import { Schema } from "effect";
export const dataKinds = [
  {
    suffix: ".demo.csv",
    commands: [defineCommand("demo.replace", "Replace both columns.",
      Schema.Struct({file:Schema.String, raw:Schema.String}),
      (draft,{file,raw})=>draft.replaceData(file,{raw}))],
    parse: (text: string) => ({ raw: text.trim() }),
    normalize: (raw: unknown) => raw as { readonly raw: string },
    serialize: (data: { readonly raw: string }) => \`\${data.raw}\\n\`,
  },
];
`,
    );
    const initialCsv = 'id,title,damage,tags\nfork,"Iron, Fork",12,melee|light\n';
    await Bun.write(join(project, "tables/weapons.csv"), initialCsv);
    await Bun.write(join(project, "data/sample.demo.csv"), "alpha,beta\n");

    const tools = await openTestTools(project);
    const live = await tools.serveLive({
      port: 0,
      authoring: await loadAuthoring(tools.project),
    });
    const { client, call, json } = await connectAgent(project);
    try {
      const before = await call("read", { file: "tables/weapons.csv" });
      expect(before.failed).toBe(false);
      expect(before.text).toBe(initialCsv);

      // A custom .demo.csv DataKind without format: "csv" keeps returning JSON.
      expect(await json("read", { file: "data/sample.demo.csv" })).toEqual({ raw: "alpha,beta" });
      const inventory = await json("list", { includeSources: true });
      expect(inventory.sources["data/sample.demo.csv"]).toMatchObject({
        kind: "asset",
        owner: "data/sample.demo.csv",
        edit: "command",
        commands: expect.arrayContaining(["demo.replace"]),
      });
      expect(inventory.sources["tables/weapons.csv"].kind).toBe("table");
      const denied = await call("edit", {
        dryRun: true,
        commands: [{ name: "demo.replace", input: { file: "data/sample.demo.csv" } }],
      });
      expect(denied.failed).toBeTrue();
      expect(denied.text).toContain("raw");
      expect(denied.text).toContain("data/sample.demo.csv");

      // Unsaved edit against the open live session appears in MCP read as CSV while disk stays unchanged.
      const inserted = await call("edit", {
        commands: [
          {
            name: "table.row.insert",
            input: {
              file: "tables/weapons.csv",
              id: "ladle",
              after: "fork",
              values: { title: "Soup, Ladle", damage: 25, tags: ["heavy", "soup"] },
            },
          },
        ],
      });
      expect(inserted.failed).toBe(false);
      expect(inserted.text).toContain("not saved yet");
      expect(await Bun.file(join(project, "tables/weapons.csv")).text()).toBe(initialCsv);
      expect((await json("list")).unsaved).toContain("tables/weapons.csv");

      const expectedUnsavedCsv =
        'id,title,damage,tags\nfork,"Iron, Fork",12,melee|light\nladle,"Soup, Ladle",25,heavy|soup\n';
      const after = await call("read", { file: "tables/weapons.csv" });
      expect(after.failed).toBe(false);
      expect(after.text).toBe(expectedUnsavedCsv);

      // Scenes still return JSON.
      const scene = await json("read", { file: SCENE });
      expect(Object.keys(scene.entities)).toEqual(["player"]);

      // Mid-edit two-phase disk change (adding a required column before updating disk CSV) breaks disk imports,
      // yet both existing and newly connected MCP clients must still run tools/list, list, and read against the live editor.
      await Bun.write(join(project, "src/tables.ts"), tableSchema("required"));
      const midEditCsv = await call("read", { file: "tables/weapons.csv" });
      expect(midEditCsv.failed).toBe(false);
      expect(midEditCsv.text).toBe(expectedUnsavedCsv);
      expect(Object.keys((await json("read", { file: SCENE })).entities)).toEqual(["player"]);

      const fresh = await connectAgent(project);
      try {
        const listed = await fresh.client.listTools();
        expect(listed.tools.map(({ name }) => name)).toContain("read");
        const liveList = await fresh.json("list");
        expect(liveList.openInEditor).toBe(true);
        expect(liveList.unsaved).toContain("tables/weapons.csv");
        expect(await fresh.call("read", { file: "tables/weapons.csv" })).toEqual({
          text: expectedUnsavedCsv,
          failed: false,
        });
        expect(Object.keys((await fresh.json("read", { file: SCENE })).entities)).toEqual([
          "player",
        ]);
      } finally {
        await fresh.client.close();
      }

      // Adding an optional column on disk must not leak into the live session's CSV read (which still runs the older schema).
      const upgradedDiskCsv =
        'id,title,damage,tags,rarity\nfork,"Iron, Fork",12,melee|light,common\n';
      await Bun.write(join(project, "src/tables.ts"), tableSchema("optional"));
      await Bun.write(join(project, "tables/weapons.csv"), upgradedDiskCsv);
      const stillLive = await call("read", { file: "tables/weapons.csv" });
      expect(stillLive.failed).toBe(false);
      expect(stillLive.text).toBe(expectedUnsavedCsv);

      // Once the live editor closes, offline read uses the new disk schema and returns the upgraded CSV.
      await live.stop();
      const offline = await call("read", { file: "tables/weapons.csv" });
      expect(offline.failed).toBe(false);
      expect(offline.text).toBe(upgradedDiskCsv);
    } finally {
      await client.close();
      await live.stop();
      await tools.dispose();
    }
  });

  test("describeCatalog and editInputOf preserve command $ref '#' scope across named roots, nested $id resources, spaced $defs keys, and '%' command names", async () => {
    const mcpClientEntry = Bun.resolveSync(
      "@modelcontextprotocol/sdk/client/index.js",
      import.meta.dir,
    );
    const { default: Ajv2020 } = (await import(
      Bun.resolveSync("ajv/dist/2020.js", mcpClientEntry)
    )) as {
      default: new (options: { strict: boolean }) => {
        compile(schema: object): (data: unknown) => boolean;
      };
    };

    const spacedTag = Schema.String.check(Schema.isMinLength(1)).annotate({ identifier: "a b" });
    const selfRef = Schema.Json.check(
      Schema.makeFilter(() => true, { toJsonSchema: () => ({ $ref: "#" }) }),
    );
    const nestedResource = Schema.Json.check(
      Schema.makeFilter(() => true, {
        toJsonSchema: () => ({
          $id: "https://example.test/tree",
          type: "object",
          properties: {
            label: { type: "string" },
            next: { $ref: "#" },
          },
          required: ["label"],
          additionalProperties: false,
        }),
      }),
    );
    const nestedLabelRef = Schema.Json.check(
      Schema.makeFilter(() => true, {
        toJsonSchema: () => ({ $ref: "#/properties/nested/properties/label" }),
      }),
    );
    const protoField = Schema.String.annotate({ identifier: "__proto__" });
    interface SharedTree {
      readonly id: string;
      readonly beforeLabel?: unknown;
      readonly child?: unknown;
      readonly children?: readonly SharedTree[];
      readonly tag?: string;
      readonly nested?: unknown;
      readonly afterLabel?: unknown;
      readonly meta?: { readonly $ref: string };
      readonly __proto__?: string;
    }
    const namedTree: Schema.Codec<SharedTree> = Schema.suspend((): Schema.Codec<SharedTree> =>
      Schema.Struct({
        id: Schema.String,
        beforeLabel: Schema.optionalKey(nestedLabelRef),
        child: Schema.optionalKey(selfRef),
        children: Schema.optionalKey(Schema.Array(namedTree)),
        tag: Schema.optionalKey(spacedTag),
        nested: Schema.optionalKey(nestedResource),
        afterLabel: Schema.optionalKey(nestedLabelRef),
        meta: Schema.optionalKey(
          Schema.Struct({ $ref: Schema.String }).annotate({ default: { $ref: "#" } }),
        ),
        ["__proto__"]: Schema.optionalKey(protoField),
      }).annotate({ identifier: "NamedTree" }),
    );

    const catalog = describeCatalog(new ComponentRegistry(), [
      defineCommand(
        "tree%name",
        "Named root with literal '#', nested $id, and spaced $defs.",
        namedTree,
        () => {},
      ),
      defineCommand(
        "tree.second",
        "Second command sharing the same named recursive root and nested $id resource.",
        namedTree,
        () => {},
      ),
      defineCommand("plain.cmd", "Plain command.", Schema.Struct({ ok: Schema.Boolean }), () => {}),
    ]);

    const schema = editInputOf(catalog) as {
      $defs?: Record<
        string,
        {
          $id?: string;
          properties?: Record<
            string,
            {
              $ref?: string;
              default?: unknown;
              $id?: string;
              properties?: Record<string, { $ref?: string }>;
            }
          >;
        }
      >;
    };

    const deref = (
      node:
        | {
            $ref?: string;
            $id?: string;
            properties?: Record<
              string,
              {
                $ref?: string;
                default?: unknown;
                $id?: string;
                properties?: Record<string, { $ref?: string }>;
              }
            >;
          }
        | undefined,
    ) => {
      if (!node?.$ref?.startsWith("#/$defs/")) return node;
      const key = decodeURIComponent(node.$ref.slice("#/$defs/".length));
      return schema.$defs?.[key];
    };
    const cmdDef = deref(schema.$defs?.["command:tree%name"]);
    const secondDef = deref(schema.$defs?.["command:tree.second"]);
    expect(cmdDef?.properties?.child?.$ref).toBe("#/$defs/command:tree%25name");
    expect(secondDef?.properties?.child?.$ref).toBe("#/$defs/command:tree.second");
    expect(cmdDef?.properties?.tag?.$ref).toBe("#/$defs/a%20b");
    expect(cmdDef?.properties?.nested?.$ref).toBe("#/$defs/resource");
    expect(secondDef?.properties?.nested?.$ref).toBe("#/$defs/resource");
    expect(cmdDef?.properties?.beforeLabel?.$ref).toBe("#/$defs/resource/properties/label");
    expect(cmdDef?.properties?.afterLabel?.$ref).toBe("#/$defs/resource/properties/label");
    expect(secondDef?.properties?.beforeLabel?.$ref).toBe("#/$defs/resource/properties/label");
    expect(secondDef?.properties?.afterLabel?.$ref).toBe("#/$defs/resource/properties/label");
    expect(schema.$defs?.resource?.$id).toBe("https://example.test/tree");
    expect(schema.$defs?.resource?.properties?.next?.$ref).toBe("#");
    expect(cmdDef?.properties?.meta?.default).toEqual({ $ref: "#" });
    expect(Object.hasOwn(cmdDef?.properties ?? {}, "__proto__")).toBe(true);
    expect(Object.hasOwn(schema.$defs ?? {}, "__proto__")).toBe(true);
    expect(schema.$defs?.["a b"]).toBeDefined();
    expect(schema.$defs?.NamedTree).toBeUndefined();

    const validate = new Ajv2020({ strict: true }).compile(schema);
    expect(
      validate({
        commands: [
          {
            name: "tree%name",
            input: {
              id: "root",
              beforeLabel: "before",
              tag: "hero",
              child: { id: "leaf", child: { id: "tip" } },
              children: [{ id: "branch" }],
              nested: { label: "a", next: { label: "b" } },
              afterLabel: "after",
            },
          },
          {
            name: "tree.second",
            input: {
              id: "root2",
              beforeLabel: "ok",
              child: { id: "leaf2" },
              nested: { label: "x", next: { label: "y" } },
              afterLabel: "ok2",
            },
          },
          { name: "plain.cmd", input: { ok: true } },
        ],
      }),
    ).toBe(true);
    expect(
      validate({
        commands: [{ name: "tree%name", input: { id: "root", beforeLabel: 123 } }],
      }),
    ).toBe(false);
    expect(
      validate({
        commands: [{ name: "tree.second", input: { id: "root", afterLabel: 456 } }],
      }),
    ).toBe(false);
    // '#' inside NamedTree must not match the outer edit schema.
    expect(
      validate({
        commands: [
          {
            name: "tree%name",
            input: {
              id: "root",
              child: { commands: [{ name: "plain.cmd", input: { ok: true } }] },
            },
          },
        ],
      }),
    ).toBe(false);
    // '#' inside the nested $id resource must validate against https://example.test/tree, not NamedTree.
    expect(
      validate({
        commands: [
          {
            name: "tree%name",
            input: { id: "root", nested: { label: "a", next: { id: "wrong-shape" } } },
          },
        ],
      }),
    ).toBe(false);
  });

  test("audit and check retain an incomplete native target beside the successful web report", async () => {
    const project = await newProject("broken-native");
    await configure(project, { targets: { native: {} } });
    const audit = await engine("audit", project, "--json");
    expect(audit.code).toBe(1);
    expect(JSON.parse(audit.stdout).result).toMatchObject({
      targets: ["web", "native"],
      reports: [{ target: "web" }],
      incomplete: [{ target: "native" }],
    });
    const { client, json } = await connectAgent(project);
    try {
      const check = await json("check", { targets: ["native", "native"], filesTarget: "native" });
      expect(check.result).toMatchObject({
        targets: ["native"],
        reports: [],
        incomplete: [{ target: "native" }],
      });
      expect(check.problems).toContainEqual(
        expect.objectContaining({ code: "native-forbidden-module", target: "native" }),
      );
    } finally {
      await client.close();
    }
  });

  test.skipIf(
    !existsSync(
      process.env[NATIVE_HOST_LIB_ENV] ??
        join(ENGINE_ROOT, "native-host/target/release", nativeHostLibraryName()),
    ),
  )(
    "CLI audit, check and MCP check stage and page native files from the same clean project",
    async () => {
      const project = await newProject("native-evidence");
      await configure(project, { targets: { native: {} } });
      await Bun.write(
        join(project, "src/main.ts"),
        `import { createApp, type AppOptions } from "@takten/core";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options: AppOptions) => Effect.succeed(createApp(options));`,
      );
      await Bun.write(join(project, SCENE), '{"entities":{}}');
      await rm(join(project, ".takten"), { recursive: true, force: true });
      const audit = await engine("audit", project, "--target", "native", "--json");
      expect(audit.code).toBe(0);
      expect(JSON.parse(audit.stdout).result).toMatchObject({
        targets: ["native"],
        reports: [{ target: "native" }],
        incomplete: [],
      });
      const check = await engine(
        "check",
        project,
        "--source",
        "disk",
        "--files-target",
        "native",
        "--limit",
        "1",
        "--json",
      );
      expect(check.code).toBe(0);
      const { revision, filesPage } = JSON.parse(check.stdout).result;
      expect(filesPage).toMatchObject({ target: "native", stale: false, offset: 0, limit: 1 });
      expect(filesPage.nextCursor).toBeString();
      const { client, json } = await connectAgent(project);
      try {
        const next = await json("check", {
          filesTarget: "native",
          cursor: filesPage.nextCursor,
          limit: 1,
        });
        expect(next.result).toMatchObject({
          revision,
          targets: ["web", "native"],
          filesPage: { target: "native", stale: false, offset: 1, limit: 1 },
        });
        expect(next.result.filesPage.files[0].path).not.toBe(filesPage.files[0].path);
      } finally {
        await client.close();
      }
      expect(existsSync(join(project, ".takten/tsconfig.json"))).toBe(false);
    },
  );

  test("CLI and MCP agree on script inputs and shared downloads when a local package fails", async () => {
    const project = await newProject("delivery-evidence");
    await configure(project, {
      targets: { wechat: { limits: { main: 1 } } },
      remoteUrl: "https://example.org/content/",
      subpackages: {
        sea: { assets: ["sea/**"], remote: true },
        lake: { assets: ["lake/**"], remote: true },
      },
    });
    const shared = new Uint8Array(4 * 1024 * 1024).fill(5);
    await Bun.write(join(project, "assets/sea/wave.bin"), shared);
    await Bun.write(join(project, "assets/lake/drop.bin"), shared);
    const cli = await engine(
      "check",
      project,
      "--source",
      "disk",
      "--target",
      "wechat",
      "--limit",
      "1",
      "--json",
    );
    expect(cli.code).not.toBe(0);
    const { reports, filesPage, revision } = JSON.parse(cli.stdout).result;
    expect(reports[0].remote).toEqual({
      coldBytes: shared.byteLength,
      totalFiles: 1,
      groups: [
        { package: "lake", coldBytes: shared.byteLength },
        { package: "sea", coldBytes: shared.byteLength },
      ],
    });
    expect(reports[0].issues).toContainEqual(
      expect.objectContaining({ code: "HostLimitExceeded", severity: "error", available: 1 }),
    );
    const script = reports[0].topFiles.find(
      (file: { path: string }) => file.path === "subpackages/runtime/game.js",
    );
    expect(script.script.stage).toBe("bun");
    expect(script.script.inputs).toHaveLength(5);
    expect(JSON.stringify(script.script)).not.toContain(project);
    expect(filesPage.files).toMatchObject([
      { remote: true, package: "lake", origin: "lake/drop.bin", bytes: shared.length },
    ]);
    const { client, call } = await connectAgent(project);
    try {
      const check = async (cursor?: string) =>
        JSON.parse(
          (
            await call("check", {
              source: "disk",
              targets: ["wechat"],
              filesTarget: "wechat",
              limit: 1,
              cursor,
            })
          ).text,
        );
      const first = await check();
      expect(first.ok).toBe(false);
      expect(first.result).toMatchObject({ revision, reports, filesPage });
      const next = await check(filesPage.nextCursor);
      expect(next.result.filesPage.files).toMatchObject([
        { remote: true, package: "sea", origin: "sea/wave.bin", path: filesPage.files[0].path },
      ]);
      await Bun.write(join(project, "assets/sea/wave.bin"), "new content");
      const stale = await check(filesPage.nextCursor);
      expect(stale.result.filesPage.stale).toBe(true);
    } finally {
      await client.close();
    }
  });

  test("MCP check propagates targets, pages file evidence, refuses stale cursors, and fails mini-game without masking web", async () => {
    const project = await newProject("mcp-check-targets");
    await Bun.write(
      join(project, "assets/bad_es3.glsl"),
      `#version 300 es\nout vec4 color;\nvoid main() { color = vec4(1.0); }\n`,
    );
    const { client, call } = await connectAgent(project);
    try {
      const multi = await call("check", {
        targets: ["web", "wechat"],
        filesTarget: "web",
        limit: 2,
      });
      const multiData = JSON.parse(multi.text) as {
        ok: boolean;
        problems: { code: string; target?: string; severity: string }[];
        result: {
          targets: string[];
          reports: { target: string }[];
          filesPage: { stale: boolean; nextCursor: string | null; files: unknown[] };
        };
      };
      expect(multiData.ok).toBe(false);
      expect(multiData.result.targets).toEqual(["web", "wechat"]);
      expect(multiData.result.reports.map((r) => r.target)).toEqual(["web", "wechat"]);
      expect(
        multiData.problems.some(
          (p) =>
            p.code === "mobile-fragment-precision" &&
            p.target === "wechat" &&
            p.severity === "error",
        ),
      ).toBe(true);
      expect(multiData.result.filesPage.stale).toBe(false);
      expect(multiData.result.filesPage.files.length).toBeLessThanOrEqual(2);
      const cursor = multiData.result.filesPage.nextCursor!;
      expect(cursor).toBeTruthy();

      // Edit project to invalidate revision -> stale cursor must return ok: false with stale-cursor error.
      await Bun.write(join(project, "assets/changed.txt"), "new-bytes");
      const stale = await call("check", {
        targets: ["web"],
        filesTarget: "web",
        cursor,
      });
      const staleData = JSON.parse(stale.text) as {
        ok: boolean;
        problems: { code: string; severity: string }[];
        result: { filesPage: { stale: boolean } };
      };
      expect(staleData.ok).toBe(false);
      expect(staleData.result.filesPage.stale).toBe(true);
      expect(
        staleData.problems.some((p) => p.code === "stale-cursor" && p.severity === "error"),
      ).toBe(true);
    } finally {
      await client.close();
    }
  });
});
