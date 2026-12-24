import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAuthoring } from "@takten/build";
import { EditSession } from "@takten/commands";
import { parseDocument, serializeDocument, type SourceDocument } from "@takten/scene";

import { drawing, refuseImport } from "../../media/tests/refusedImport";

import { cliIn, configure, connectAgent, createLamp, openTestTools, SCENE } from "./testbed";

setDefaultTimeout(60_000);

/** Outside the repository: nothing may depend on its node_modules. */
let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-cli-test-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const { engine, succeed, newProject } = cliIn(() => temp);

describe("takten apply", () => {
  const apply = async (project: string, commands: object[]) => {
    const file = join(project, "edit.json");
    await Bun.write(file, JSON.stringify({ label: "Lamps", commands }));
    return engine("apply", file, project);
  };
  const entities = async (project: string) =>
    Object.keys((await Bun.file(join(project, SCENE)).json()).entities);

  test("two at once on one project both write their change", async () => {
    const project = await newProject("apply-parallel");
    const names: string[] = [];
    for (let round = 0; round < 5; round++) {
      const pair = [`left${round}`, `right${round}`];
      const files = pair.map((name) => join(project, `${name}.json`));
      for (const [i, name] of pair.entries()) {
        const edit = { label: "Lamp", commands: [createLamp(name)] };
        await Bun.write(files[i] as string, JSON.stringify(edit));
      }
      const done = await Promise.all(files.map((file) => engine("apply", file, project)));
      expect(done.map(({ stderr, code }) => ({ stderr, code }))).toEqual(
        pair.map(() => ({ stderr: "", code: 0 })),
      );
      names.push(...pair);
    }
    expect(await entities(project)).toEqual([...names, "player"].sort());
  });

  test("writes all changes, or none if one command is refused", async () => {
    const project = await newProject("apply");
    expect((await apply(project, [createLamp("a"), createLamp("b")])).code).toBe(0);
    expect(await entities(project)).toEqual(["a", "b", "player"]);
    const { code, stderr } = await apply(project, [createLamp("c"), createLamp("a")]);
    expect(code).toBe(1);
    expect(stderr).toContain(`already has an entity "a"`);
    expect(await entities(project)).toEqual(["a", "b", "player"]);
  });

  test("deduplicates commands shared between dataKinds and explicit commands, and preserves typed errors", async () => {
    const project = await newProject("apply-dedupe");
    const authoring = join(project, "src/authoring.ts");
    await Bun.write(
      authoring,
      `import { createWfcRules, wfcKind } from "@takten/procgen/authoring";
${await Bun.file(authoring).text()}
export const dataKinds = [wfcKind];
export const commands = [createWfcRules];
`,
    );
    const docsIndex = (await succeed("docs", project)).trim();
    const docsText = await Bun.file(docsIndex).text();
    expect(docsText.match(/\[wfc\.createRules\]/g)).toHaveLength(1);

    const validSample = [{ rows: ["1:0,0 1:1,0 1:0,0", "1:1,0 1:1,0 1:1,0", "1:0,0 1:1,0 1:0,0"] }];
    const ok = await apply(project, [
      {
        name: "wfc.createRules",
        input: {
          file: "assets/cave.wfc.json",
          tileset: "cave.tileset.json",
          samples: validSample,
        },
      },
    ]);
    expect(ok.code).toBe(0);
    expect(await Bun.file(join(project, "assets/cave.wfc.json")).exists()).toBe(true);

    const dup = await apply(project, [
      {
        name: "wfc.createRules",
        input: {
          file: "assets/cave.wfc.json",
          tileset: "cave.tileset.json",
          samples: validSample,
        },
      },
    ]);
    expect(dup.code).toBe(1);
    expect(dup.stderr).toContain("TARGET_EXISTS");

    const bad = await apply(project, [
      {
        name: "wfc.createRules",
        input: {
          file: "assets/bad.wfc.json",
          tileset: "cave.tileset.json",
          samples: [{ rows: ["1:0,0 1:1,0 1:0,0", "1:1,0 nope 1:1,0", "1:0,0 1:1,0 1:0,0"] }],
        },
      },
    ]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("INVALID_DOCUMENT");
  });

  test("VFX discovery, bad units and one conditional undo agree between CLI and MCP", async () => {
    const project = await newProject("apply-vfx");
    const authoring = join(project, "src/authoring.ts");
    await Bun.write(
      authoring,
      `import { vfxKind, vfxLibraryKind } from "@takten/animation/authoring";
import { curveKind } from "@takten/tween/authoring";
${await Bun.file(authoring).text()}
export const dataKinds = [vfxKind, vfxLibraryKind, curveKind];`,
    );
    const file = "assets/jet.vfx.json";
    const curve = "assets/heat.curve.json";
    await Bun.write(join(project, curve), JSON.stringify([{ t: 0, v: 1 }]));
    const commands = (unit: string) => [
      {
        name: "vfx.edit",
        input: {
          file,
          create: "spatial",
          changes: [
            { kind: "emitter", id: "jet", settings: { rate: 30, capacity: 64, lifetime: 2 } },
            {
              kind: "graph",
              id: "speed",
              graph: "behavior",
              nodes: { launch: { op: "constant", value: [0, 2, 0] } },
              output: { node: "launch", port: "value" },
            },
            {
              kind: "stack",
              id: "jet",
              stage: "spawn",
              modules: [{ id: "rise", write: "velocity", unit, graph: { id: "speed" } }],
            },
            {
              kind: "graph",
              id: "display",
              graph: "material",
              nodes: { speed: { op: "attribute", attribute: "velocity" } },
              output: { node: "speed", port: "value" },
            },
            {
              kind: "stack",
              id: "jet",
              stage: "render",
              modules: [{ id: "trail", write: "direction", graph: { id: "display" } }],
            },
            {
              kind: "graph",
              id: "heat",
              graph: "behavior",
              nodes: {
                age: { op: "attribute", attribute: "age" },
                sample: {
                  op: "curve",
                  curve: "heat.curve.json",
                  at: { node: "age", port: "value" },
                },
              },
              output: { node: "sample", port: "value" },
            },
            {
              kind: "stack",
              id: "jet",
              stage: "update",
              modules: [{ id: "glow", write: "heat", graph: { id: "heat" } }],
            },
            { kind: "layer", id: "flame", program: { id: "jet" } },
            { kind: "renderer", id: "flame", output: { size: 0.15, color: 0xff6633 } },
          ],
        },
      },
    ];
    const index = (await succeed("docs", project)).trim();
    expect(await Bun.file(index).text()).toContain("[vfx.edit]");
    const tools = await openTestTools(project);
    const live = await tools.serveLive({ port: 0, authoring: await loadAuthoring(tools.project) });
    const { client, json } = await connectAgent(project);
    try {
      const catalog = (await client.listTools()).tools.find((t) => t.name === "edit");
      expect(JSON.stringify(catalog?.inputSchema)).toContain("vfx.edit");
      const editFile = join(project, "jet.json");
      const cli = async (unit: string) => {
        await Bun.write(editFile, JSON.stringify({ commands: commands(unit) }));
        return engine("apply", editFile, project, "--source", "session", "--dry-run", "--json");
      };
      const refused = await cli("px");
      const error = await client.callTool({
        name: "edit",
        arguments: { commands: commands("px"), dryRun: true },
      });
      expect(refused.code).toBe(1);
      expect(error.isError).toBeTrue();
      const [problem] = JSON.parse(refused.stdout).problems;
      expect(problem.message).toMatch(/flame.*spawn\.rise\.value.*expected m\/s, got px/);
      expect(error.content).toMatchObject([
        { type: "text", text: expect.stringContaining(problem.message) },
      ]);
      const session = live.documents.session;
      expect(session.history).toHaveLength(0);
      expect(session.data.has(file)).toBeFalse();
      const valid = await cli("m/s");
      expect(valid.code).toBe(0);
      const plan = await json("edit", { commands: commands("m/s"), dryRun: true });
      expect(JSON.parse(valid.stdout).result).toMatchObject({
        revision: plan.revision,
        operation: plan.operation,
      });
      const receipt = await client.callTool({
        name: "edit",
        arguments: { commands: commands("m/s"), expectedRevision: plan.revision },
      });
      expect(receipt.isError).not.toBeTrue();
      expect(receipt.structuredContent).toMatchObject({
        operation: plan.operation,
        source: "session",
      });
      expect(session.history).toHaveLength(1);
      expect(session.data.get(file)).toMatchObject({
        layers: [{ id: "flame", source: { program: { id: "jet" } } }],
      });
      const change = [
        {
          name: "vfx.edit",
          input: {
            file,
            changes: [
              { kind: "node", id: "heat", node: "age", value: { op: "constant", value: 0.5 } },
            ],
          },
        },
      ];
      const reviewed = await json("edit", { commands: change, dryRun: true });
      await live.documents.run(
        "data.set",
        { file: curve, path: ["0", "v"], value: 2 },
        "user:editor",
      );
      const conflict = await client.callTool({
        name: "edit",
        arguments: { commands: change, expectedRevision: reviewed.revision },
      });
      expect(conflict.isError).toBeTrue();
      expect(JSON.stringify(conflict.content)).toContain("CONFLICT");
      expect(session.history).toHaveLength(2);
      expect(session.data.get(file)).toMatchObject({
        definitions: { heat: { nodes: { age: { op: "attribute" } } } },
      });
      await live.documents.undo(session.history[0]!.source);
      expect(session.data.has(file)).toBeFalse();
      expect(session.data.get(curve)).toEqual([{ t: 0, v: 2 }]);
    } finally {
      await client.close();
      await live.stop();
      await tools.dispose();
    }
  });

  test("duplicates and extracts prefabs exactly like an edit session", async () => {
    const project = await newProject("apply-branch");
    const files = new Map<string, string>([[SCENE, await Bun.file(join(project, SCENE)).text()]]);
    const commands = [
      { name: "entity.duplicate", input: { file: SCENE, entities: ["player"] } },
      { name: "prefab.extract", input: { file: SCENE, entity: "player", prefab: "prefabs/hero" } },
    ];
    const tools = await openTestTools(project);
    const { registry } = await loadAuthoring(tools.project);
    await tools.dispose();
    const documents = new Map(
      [...files].map(([file, text]) => [file, parseDocument(text, file, registry)]),
    );
    const session = new EditSession({ registry, documents });
    const text = (file: string) =>
      serializeDocument(session.documents.get(file) as SourceDocument, file, registry);
    // The first save in the editor must not reformat the template.
    expect(text(SCENE)).toBe(files.get(SCENE) as string);
    for (const { name, input } of commands) session.run(name, input, "agent:test");

    expect((await apply(project, commands)).code).toBe(0);
    for (const file of [SCENE, "prefabs/hero.prefab"]) {
      expect(await Bun.file(join(project, file)).text()).toBe(text(file));
    }
  });

  test("a file that is broken on disk is not reported as saved", async () => {
    const project = await newProject("apply-conflict");
    const broken = `{"entities":{"a":{"Nope":{}}}}`;
    const file = "scenes/b.scene";
    await Bun.write(join(project, file), broken);
    const write = { name: "document.write", input: { file, document: { entities: {} } } };
    const { code, stdout, stderr } = await apply(project, [write]);
    expect([code, stdout]).toEqual([1, ""]);
    expect(stderr).toContain(file);
    expect(await Bun.file(join(project, file)).text()).toBe(broken);
  });

  test.each([
    ["CLI", "art"],
    ["MCP", "art"],
    ["CLI", ".art"],
    ["MCP", ".art"],
  ] as const)(
    "offline %s dry run preserves imported clips and pictures from %s",
    async (channel, from) => {
      const project = await newProject(`preview-${channel.toLowerCase()}-${from}`);
      const config = from === "art" ? undefined : { from };
      await configure(project, { plugins: [{ use: "@takten/media/aseprite", config }] });
      const source = join(project, from, "hero.aseprite");
      await Bun.write(source, drawing(50, 100));
      await succeed("types", project);
      const folder = join(project, "assets/hero.aseprite");
      const clip = Bun.file(join(folder, "run.clip.json"));
      const picture = join(folder, "run/1.png");
      const before = await clip.text();
      const bytes = await Bun.file(picture).bytes();
      await Bun.write(source, drawing(150));
      const commands = [createLamp("preview")];
      if (channel === "CLI") {
        const file = join(temp, "preview.json");
        await Bun.write(file, JSON.stringify({ commands }));
        await succeed("apply", file, project, "--dry-run");
      } else {
        const { client, call } = await connectAgent(project);
        try {
          const result = await call("edit", { commands, dryRun: true });
          expect(result.failed, result.text).toBeFalse();
        } finally {
          await client.close();
        }
      }
      expect(await clip.text()).toBe(before);
      expect(await Bun.file(picture).bytes()).toEqual(bytes);
      expect(await entities(project)).toEqual(["player"]);
      await succeed("types", project);
      expect(await clip.text()).not.toBe(before);
      expect(await Bun.file(picture).exists()).toBeFalse();
    },
  );

  test("offline edits distinguish an empty source folder from a missing one", async () => {
    const project = await newProject("preview-empty");
    const from = ".sources/art";
    await configure(project, { plugins: [{ use: "@takten/media/aseprite", config: { from } }] });
    // On case-insensitive volumes the second mkdir leaves the original spelling in place.
    await mkdir(join(project, ".Sources/Art"), { recursive: true });
    await mkdir(join(project, from), { recursive: true });
    const { client, call } = await connectAgent(project);
    try {
      const edit = () => call("edit", { commands: [createLamp("preview")], dryRun: true });
      const empty = await edit();
      expect(empty.failed, empty.text).toBeFalse();
      await Bun.write(join(project, from, "dist/broken.aseprite"), "invalid");
      const broken = await edit();
      expect(broken.failed).toBeTrue();
      expect(broken.text).toContain("dist/broken.aseprite");
      await rm(join(project, from), { recursive: true });
      const missing = await edit();
      expect(missing.failed).toBeTrue();
      expect(missing.text).toContain(".sources/art does not exist");
    } finally {
      await client.close();
    }
  });

  test("planar inspection measures a saved mask even when the next import removes its frame", async () => {
    const project = await newProject("preview-mask");
    await configure(project, {
      plugins: [{ use: "@takten/media/aseprite" }, { use: "@takten/media/collision" }],
    });
    const art = join(project, "art/hero.aseprite");
    await Bun.write(art, drawing(50, 100));
    await succeed("types", project);
    const source = "assets/hero.aseprite/run/1.png";
    const file = "frame.collision.json";
    await Bun.write(
      join(project, file),
      JSON.stringify({
        name: "frame",
        kind: "mask",
        source,
        threshold: 0,
        pivot: [2, 2],
        unitsPerPixel: 1,
        limits: { vertices: 3 },
      }),
    );
    await Bun.write(art, drawing(50));
    const { client, json } = await connectAgent(project);
    try {
      expect(await json("collision.inspect", { file })).toMatchObject({
        asset: source,
        area: 16,
        totals: { vertices: 4 },
        issues: [file + ": frame vertices: 4 exceeds limit 3"],
      });
      expect(await Bun.file(join(project, source)).exists()).toBeTrue();
    } finally {
      await client.close();
    }
  });

  test("offline CLI and MCP report all over-budget parts while publication rejects the bake", async () => {
    const project = await newProject("preview-budget");
    await configure(project, { plugins: [{ use: "@takten/media/collision" }] });
    const file = "head.collision.json";
    const source = "head.voxel";
    await Bun.write(
      join(project, source),
      Bun.file(new URL("../../../../examples/spatial/assets/head.voxel", import.meta.url)),
    );
    const recipe = { source, name: "head", kind: "decompose", requestedParts: 4 };
    await Bun.write(join(project, file), JSON.stringify({ source, name: "head", kind: "hull" }));
    await succeed("types", project);
    const published = Bun.file(join(project, ".takten/collision.ts"));
    const before = await published.text();
    const cache = join(project, ".takten/cache/media");
    const cached = await readdir(cache);
    await Bun.write(join(project, file), JSON.stringify({ ...recipe, limits: { parts: 4 } }));
    const request = join(temp, "budget.json");
    await Bun.write(request, JSON.stringify({ file }));
    const preview = await engine("collision", "preview", request, project, "--json");
    expect(preview.code, preview.stdout + preview.stderr).toBe(0);
    const { result } = JSON.parse(preview.stdout);
    const issue = file + ": head parts: 7 exceeds limit 4";
    expect(result).toMatchObject({
      totals: { parts: 7 },
      limits: { parts: 4 },
      issues: [issue],
      changes: 0,
    });
    expect(result.items).toHaveLength(7);
    const { client, json, call } = await connectAgent(project);
    try {
      expect(await json("collision.inspect", { file })).toEqual(result);
      const accept = await call("collision.accept", {
        file,
        expectedRevision: result.revision,
        expectedCandidateHash: result.candidateHash,
      });
      expect(accept.failed).toBeTrue();
      expect(accept.text).toContain(issue);
    } finally {
      await client.close();
    }
    expect(await readdir(cache)).toEqual(cached);
    const types = await engine("types", project);
    expect(types.code).toBe(1);
    expect(types.stderr).toContain(issue);
    expect(await published.text()).toBe(before);
  });

  test("offline CLI and MCP edits resolve collision imports before a project has a published catalog", async () => {
    const project = await newProject("apply-collision");
    await rm(join(project, ".takten"), { recursive: true });
    await configure(project, { plugins: [{ use: "@takten/media/collision" }] });
    const file = join(project, "src/authoring.ts");
    await Bun.write(
      file,
      `import { baked } from "@project/collision";
if (baked.length) throw new Error("unexpected geometry");
${await Bun.file(file).text()}`,
    );
    const result = await apply(project, [createLamp("fromCli")]);
    expect(result.code, result.stderr).toBe(0);
    const { client, call } = await connectAgent(project);
    try {
      const edit = await call("edit", { commands: [createLamp("fromMcp")] });
      expect(edit.failed, edit.text).toBeFalse();
      expect(await entities(project)).toEqual(["fromCli", "fromMcp", "player"]);
      expect(await Bun.file(join(project, ".takten/collision.ts")).exists()).toBeFalse();
    } finally {
      await client.close();
    }
  });

  test("takes the project's own commands, whose schemas need no install", async () => {
    const project = await newProject("apply-own");
    // Its tsconfig would lead to effect as well.
    await rm(join(project, ".takten"), { recursive: true });
    const authoring = join(project, "src/authoring.ts");
    await Bun.write(
      authoring,
      `${await Bun.file(authoring).text()}
import { defineCommand } from "@takten/commands";
import { Cause, Effect, Exit, Fiber, Runtime, Schema, Scope, Stream } from "effect";
export const commands = [
  defineCommand("test.clear", "Removes an entity.", Schema.Struct({ entity: Schema.String }), (draft, { entity }) =>
    draft.set("${SCENE}", ["entities", entity], undefined)),
];
`,
    );
    const { code, stderr } = await apply(project, [
      { name: "test.clear", input: { entity: "player" } },
    ]);
    expect([code, stderr]).toEqual([0, ""]);
    expect(await entities(project)).toEqual([]);
  });

  test("a rename moves the file and saves what names it, also while the editor is open; what moves files is the only command", async () => {
    const project = await newProject("apply-rename");
    const [picture, sound] = [crypto.getRandomValues(new Uint8Array(64)), "a sound"];
    await Bun.write(join(project, "assets/lid.png"), picture);
    await Bun.write(join(project, "assets/unused.mp3"), sound);
    const lamp = {
      name: "entity.create",
      input: { file: SCENE, entity: "lid", components: { Sprite: { texture: "lid.png" } } },
    };
    expect((await apply(project, [lamp])).stderr).toBe("");
    const renaming = (from: string, to: string) => ({ name: "asset.rename", input: { from, to } });
    const there = (file: string) => Bun.file(join(project, file)).exists();

    const mixed = await apply(project, [
      createLamp("a"),
      renaming("assets/lid.png", "assets/b.png"),
    ]);
    expect([mixed.code, mixed.stderr]).toEqual([
      1,
      expect.stringContaining("so it has to be the only command of an edit: asset.rename, "),
    ]);
    expect([await there("assets/lid.png"), await entities(project)]).toEqual([
      true,
      ["lid", "player"],
    ]);

    // No document names it.
    const alone = await apply(project, [renaming("assets/unused.mp3", "assets/sounds/hop.mp3")]);
    expect(alone.stdout.trim()).toBe("moved assets/unused.mp3 to assets/sounds/hop.mp3");
    expect(await there("assets/unused.mp3")).toBe(false);
    expect(await Bun.file(join(project, "assets/sounds/hop.mp3")).text()).toBe(sound);

    const waiting = ".takten/files/1/hop.mp3";
    const hop = "assets/sounds/hop.mp3";
    const removed = await apply(project, [
      { name: "asset.delete", input: { file: hop, to: waiting } },
    ]);
    expect([removed.stderr, await there(hop)]).toEqual(["", false]);
    const files = [{ from: waiting, to: hop }];
    expect((await apply(project, [{ name: "asset.add", input: { files } }])).stderr).toBe("");
    expect(await Bun.file(join(project, hop)).text()).toBe(sound);

    await chmod(join(project, SCENE), 0o444);
    const stuck = await apply(project, [renaming("assets/lid.png", "assets/cap.png")]);
    expect([stuck.code, stuck.stderr]).toEqual([
      1,
      expect.stringContaining(`${SCENE} is read-only`),
    ]);
    expect([await there("assets/lid.png"), await there("assets/cap.png")]).toEqual([true, false]);
    await chmod(join(project, SCENE), 0o644);

    const tools = await openTestTools(project);
    const { registry } = await loadAuthoring(tools.project);
    const live = await tools.serveLive({ port: 0, authoring: { registry } });
    try {
      const { stdout } = await apply(project, [renaming("assets/lid.png", "assets/art/lid.png")]);
      expect(stdout.trim()).toBe(`moved assets/lid.png to assets/art/lid.png\nsaved: ${SCENE}`);
      expect(await there("assets/lid.png")).toBe(false);
      expect(await Bun.file(join(project, "assets/art/lid.png")).bytes()).toEqual(picture);
      expect(await Bun.file(join(project, SCENE)).text()).toContain(`"art/lid.png"`);
    } finally {
      await live.stop();
      await tools.dispose();
    }
  });

  test("a missing file or a folder is an ordinary message", async () => {
    const project = await newProject("apply-missing");
    for (const [path, message] of [
      [join(temp, "none.json"), "does not exist"],
      [temp, "is a folder"],
    ] as const) {
      const { code, stderr } = await engine("apply", path, project);
      expect(code).toBe(2);
      expect(stderr).toContain(`${path} ${message}`);
    }
  });

  test("the open editor decides which commands there are, also after the code on disk got others", async () => {
    const project = await newProject("apply-live-commands");
    const authoring = join(project, "src/authoring.ts");
    const template = await Bun.file(authoring).text();
    const withCommand = (name: string) => `${template}
import { defineCommand } from "@takten/commands";
import { Cause, Effect, Exit, Fiber, Runtime, Schema, Scope, Stream } from "effect";
export const commands = [
  defineCommand("${name}", "Removes an entity.", Schema.Struct({ entity: Schema.String }), (draft, { entity }) =>
    draft.set("${SCENE}", ["entities", entity], undefined)),
];
`;
    await Bun.write(authoring, withCommand("test.clear"));
    const tools = await openTestTools(project);
    const live = await tools.serveLive({
      port: 0,
      authoring: await loadAuthoring(tools.project),
    });
    try {
      // Nobody has loaded this into the editor: it may be waiting for a save, or be half written.
      await Bun.write(authoring, withCommand("test.remove"));
      const known = await apply(project, [{ name: "test.clear", input: { entity: "player" } }]);
      expect([known.code, known.stderr]).toEqual([0, ""]);
      expect(live.documents.state.unsaved).toEqual([SCENE]);
      const unknown = await apply(project, [{ name: "test.remove", input: { entity: "player" } }]);
      expect(unknown.code).toBe(1);
      expect(unknown.stderr).toContain('UNKNOWN_COMMAND: there is no command "test.remove"');
    } finally {
      await live.stop();
      await tools.dispose();
    }
  });

  test("goes into the open editor as an agent's undo step, and leaves saving to the people there", async () => {
    const project = await newProject("apply-live");
    const tools = await openTestTools(project);
    const { registry } = await loadAuthoring(tools.project);
    const live = await tools.serveLive({ port: 0, authoring: { registry } });
    try {
      const { code, stdout } = await apply(project, [createLamp("a")]);
      expect(code).toBe(0);
      expect(stdout).toContain("not saved yet");
      const { session, state } = live.documents;
      expect(session.history).toMatchObject([
        { source: expect.stringMatching(/^agent:/), label: "Lamps" },
      ]);
      expect(state.unsaved).toEqual([SCENE]);
      expect(await entities(project)).toEqual(["player"]);
    } finally {
      await live.stop();
      await tools.dispose();
    }
  });
});

describe("an import that is refused until somebody changes a clip", () => {
  async function refusedProject(name: string) {
    const project = await newProject(name);
    await configure(project, { plugins: [{ use: "@takten/media/aseprite" }] });
    return { project, ...(await refuseImport(project, () => succeed("types", project))) };
  }

  test("stops a build, but neither `types` nor the `apply` that repairs it", async () => {
    const { project, file, path, clip, show } = await refusedProject("refused");
    const before = await clip();
    const place = `error [aseprite] ${file}#${path}: `;
    const build = await engine("build", project, "--target", "web");
    expect([build.code, build.stderr]).toEqual([1, expect.stringContaining(place)]);
    expect(await clip()).toEqual(before);
    const types = await engine("types", project);
    expect([types.code, types.stderr]).toEqual([0, expect.stringContaining(place)]);

    const edit = join(temp, "repair.json");
    const apply = async (picture: number) => {
      await Bun.write(edit, JSON.stringify({ commands: [show(picture)] }));
      return succeed("apply", edit, project);
    };
    expect(await apply(7)).toContain(`still refused:\n${place}`);
    expect(await apply(1)).toContain("is done now");
    expect(Object.keys((await clip()).tracks["Sprite.texture"].keys)).toEqual(["0", "0.1"]);
    await succeed("build", project, "--target", "web");
  });

  test("is a problem that an agent finds with `check` and repairs with `edit`", async () => {
    const { project, file, path, clip, show } = await refusedProject("refused-mcp");
    const { client, call, json } = await connectAgent(project);
    try {
      const { problems } = await json("check");
      expect(problems).toContainEqual(expect.objectContaining({ code: "aseprite", file, path }));
      const { text } = await call("edit", { commands: [show(1)] });
      expect(text).toContain("is done now");
      expect(Object.keys((await clip()).tracks["Sprite.texture"].keys)).toEqual(["0", "0.1"]);
    } finally {
      await client.close();
    }
  });
});

test("CLI and MCP share one revision for nested visual edits, rejection and extraction undo", async () => {
  const project = await newProject("mixed-domain");
  const file = join(project, "src/authoring.ts");
  await Bun.write(
    file,
    [
      'import {defineComponent,u32,eid} from "@takten/ecs";',
      'import {Transform3D} from "@takten/transform";',
      'import {ComponentRegistry} from "@takten/scene";',
      'export const registry=new ComponentRegistry().register(Transform3D).register(defineComponent("Glow",{color:u32(),target:eid()}));',
    ].join("\n"),
  );
  await Bun.write(
    join(project, "prefabs/lamp.prefab"),
    JSON.stringify({
      root: "base",
      entities: {
        base: {
          Transform3D: {},
          Glow: { color: 2 },
          presentation: { components: { Glow: { color: 5 } } },
        },
        light: {
          parent: "base",
          domain: "presentation",
          Transform3D: { y: 2 },
          Glow: { color: 8 },
        },
      },
    }),
  );
  await Bun.write(
    join(project, SCENE),
    JSON.stringify({
      entities: { pole: { Transform3D: {} }, lamp: { parent: "pole", prefab: "prefabs/lamp" } },
    }),
  );
  const tools = await openTestTools(project);
  const authoring = await loadAuthoring(tools.project);
  const live = await tools.serveLive({ port: 0, authoring });
  const { client, json } = await connectAgent(project);
  try {
    const session = live.documents.session;
    const bytes = () => serializeDocument(session.documents.get(SCENE)!, SCENE, authoring.registry);
    const original = bytes();
    const target = { file: SCENE, entity: "lamp/base", component: "Glow", domain: "presentation" };
    const set = { name: "component.set", input: { ...target, fields: { color: 11 } } };
    const launch = async (command: object) => {
      const input = join(project, "ops.json");
      await Bun.write(input, JSON.stringify({ commands: [command] }));
      return engine("apply", input, project, "--source", "session", "--dry-run", "--json");
    };
    const preview = await launch(set);
    expect([preview.code, preview.stderr]).toEqual([0, ""]);
    const plan = await json("edit", { commands: [set], dryRun: true });
    expect(JSON.parse(preview.stdout).result).toMatchObject({
      operation: plan.operation,
      revision: plan.revision,
    });
    const commit = async (command: object, expectedRevision?: string) => {
      const result = await client.callTool({
        name: "edit",
        arguments: { commands: [command], expectedRevision },
      });
      expect(result.isError).not.toBeTrue();
    };
    await commit(set, plan.revision);
    expect(bytes()).toContain('"color": 11');
    const forbidden = {
      name: "component.set",
      input: { ...target, domain: "game", fields: { target: "lamp/light" } },
    };
    const refused = await launch(forbidden);
    const rejected = await client.callTool({ name: "edit", arguments: { commands: [forbidden] } });
    expect(refused.code).toBe(1);
    expect(rejected.isError).toBeTrue();
    expect(JSON.stringify(rejected.content)).toContain("lamp/light");
    expect(refused.stdout).toContain("lamp/light");
    expect(session.history).toHaveLength(1);
    await commit({ name: "override.revert", input: { ...target, field: "color" } });
    expect(bytes()).toBe(original);
    const extract = {
      name: "prefab.extract",
      input: { file: SCENE, entity: "pole", prefab: "prefabs/placed" },
    };
    const checked = await launch(extract);
    expect(checked.code).toBe(0);
    await commit(extract, JSON.parse(checked.stdout).result.revision);
    expect(session.documents.has("prefabs/placed.prefab")).toBeTrue();
    await live.documents.undo(session.history.at(-1)!.source);
    expect(bytes()).toBe(original);
    expect(session.documents.has("prefabs/placed.prefab")).toBeFalse();
  } finally {
    await client.close();
    await live.stop();
    await tools.dispose();
  }
});
