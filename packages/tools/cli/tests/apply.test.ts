import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAuthoring } from "@takten/build";
import { EditSession } from "@takten/commands";
import { parseDocument, serializeDocument, type SourceDocument } from "@takten/scene";

import { refuseImport } from "../../media/tests/refusedImport";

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
