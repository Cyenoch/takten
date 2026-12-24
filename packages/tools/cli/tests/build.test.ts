import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { savedBuildInputs } from "@takten/build";
import { loadProject } from "@takten/tools-host";
import { transform } from "esbuild";

import { drawing } from "../../media/tests/refusedImport";
import { cliIn, configure, engineIn, finish, PIPES, typeErrors } from "./testbed";

setDefaultTimeout(60_000);

/** Outside the repository: nothing may depend on its node_modules. */
let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-cli-test-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const { engine, succeed, newProject } = cliIn(() => temp);

for (const command of ["build", "release"]) {
  test(`${command} includes first-time Aseprite imports in the saved input receipt`, async () => {
    const project = await newProject(`${command}-import`);
    await configure(project, { plugins: [{ use: "@takten/media/aseprite" }] });
    await Bun.write(join(project, "art/hero.aseprite"), drawing(50, 100));
    const saved = await loadProject(project);
    const { revision } = savedBuildInputs(saved).receipt;
    const { code, stdout, stderr } = await engine(
      command,
      project,
      "--target",
      "web",
      "--expected-revision",
      revision,
      "--json",
    );
    expect(code, stderr + stdout).toBe(0);
    const { result } = JSON.parse(stdout);
    const frames = await readdir(join(result.dir, "assets/hero.aseprite/run"));
    expect(frames).toContainEqual(expect.stringMatching(/^0\.[0-9a-f]+\.png$/));
    expect(result).toMatchObject(savedBuildInputs(saved).receipt);
  });
}

test("release rejects a source edit during imports before replacing the previous build", async () => {
  const project = await newProject("stale-import");
  await configure(project, {
    plugins: [{ use: "@takten/media/aseprite" }, { use: "./plugins/edit.ts" }],
  });
  await Bun.write(join(project, "art/hero.aseprite"), drawing(50, 100));
  await Bun.write(
    join(project, "plugins/edit.ts"),
    `import { BuildServiceKey } from "@takten/build";
import { definePlugin } from "@takten/tools-host";
import { Effect, Layer } from "effect";

export default definePlugin({
  name: "edit",
  requires: [BuildServiceKey],
  layer: () => Layer.effectDiscard(Effect.gen(function* () {
    const build = yield* BuildServiceKey;
    yield* build.before("edit", async ({ root }) => {
      await Bun.write(root + "/assets/note.txt", "edited");
    });
  })),
});
`,
  );
  await Bun.write(join(project, "assets/note.txt"), "original");
  const output = join(project, "dist/web/index.html");
  const previous = "<!-- Built with @takten/build for web -->previous";
  await Bun.write(output, previous);
  const { code, stdout } = await engine("release", project, "--target", "web", "--json");
  expect(code).toBe(1);
  expect(stdout).toContain("stale input: assets/note.txt");
  expect(await Bun.file(output).text()).toBe(previous);
});

test("takten docs describes the components of the project next to those of the engine", async () => {
  const project = await newProject("docs");
  const components = join(project, "src/components.ts");
  await Bun.write(
    components,
    `${await Bun.file(components).text()}
import { defineComponent } from "@takten/ecs";
/** Burns until it is out. */
export const Torch = defineComponent("Torch", {
  /** Of the flame. */
  color: u32(0xff8800),
});
`,
  );
  const authoring = join(project, "src/authoring.ts");
  const code = await Bun.file(authoring).text();
  await Bun.write(
    authoring,
    code
      .replace("import { Player }", "import { Player, Torch }")
      .replace("[[Player, {}]]", "[[Player], [Torch, { fields: { color: { color: true } } }]]"),
  );
  const index = (await succeed("docs", project)).trim();
  const text = await Bun.file(index).text();
  expect(text).toContain("## Components of docs\n\n- [Player](components/Player.md)\n- [Torch]");
  expect(text).toContain("## Components of @takten/sprite");
  const page = await Bun.file(join(index, "../components/Torch.md")).text();
  expect(page).toContain("Burns until it is out.");
  expect(page).toContain('- `color`: color as "#rrggbb". Default: `"#ff8800"`. Of the flame.');
});

test("project docs follow available data commands and give an applicable layout edit without explicit authoring", async () => {
  const project = await newProject("docs-minimal");
  const authoring = join(project, "src/authoring.ts");
  await Bun.write(
    authoring,
    `${await Bun.file(authoring).text()}
import { defineCommand } from "@takten/commands";
import { Schema } from "effect";
export const dataKinds = [{
  suffix: ".balance.json",
  normalize: (value: unknown) => value,
  serialize: JSON.stringify,
  commands: [defineCommand("balance.reset","Reset difficulty.",Schema.Struct({file:Schema.String}),
    (draft,{file})=>draft.replaceData(file,{difficulty:1}))],
}];`,
  );
  await Bun.write(join(project, "assets/room.balance.json"), '{"difficulty":2}');
  const index = (await succeed("docs", project)).trim();
  const full = await Bun.file(index).text();
  expect(full).toContain("assets/room.balance.json");
  expect(full).toContain("[balance.reset](commands/balance.reset.md)");
  expect(await Bun.file(join(index, "../commands/balance.reset.md")).text()).toContain("file");
  const edit = join(temp, "docs-edit.json");
  await Bun.write(
    edit,
    JSON.stringify({
      commands: [{ name: "balance.reset", input: { file: "assets/room.balance.json" } }],
    }),
  );
  await succeed("apply", edit, project, "--dry-run");
  await rm(authoring);
  await Bun.write(
    join(project, "src/main.ts"),
    `
import { defineComponent, i32 } from "@takten/ecs";
import { createApp } from "@takten/core";
import { Effect } from "effect";
export const Score = defineComponent("Score", { points:i32(0) });
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options).component(Score));`,
  );
  await rm(join(project, "prefabs"), { force: true, recursive: true });
  await configure(project, { startScene: "scenes/main.scene" });
  await Bun.write(join(project, "scenes/main.scene"), '{"entities":{"marker":{"Score":{}}}}');
  const minimal = await Bun.file((await succeed("docs", project)).trim()).text();
  expect(minimal).toContain("src/main.ts");
  expect(minimal).toContain("[Score]");
  expect(minimal).not.toContain("balance.reset");
  expect(minimal).not.toContain("table.patch");
  const example = minimal.split("```json\n")[1]!.split("\n```")[0]!;
  await Bun.write(edit, example);
  await succeed("apply", edit, project, "--dry-run");
  await succeed("run", project, "--steps", "1");
});

test("takten docs describes components that are written in .tsx files", async () => {
  const project = await newProject("docs-tsx");
  await Bun.write(
    join(project, "src/lamp.tsx"),
    `import { defineComponent, u32 } from "@takten/ecs";
/** Glows in the dark. */
export const Lamp = defineComponent("Lamp", { color: u32(0xffcc00) });
`,
  );
  const authoring = join(project, "src/authoring.ts");
  const code = await Bun.file(authoring).text();
  await Bun.write(
    authoring,
    `import { Lamp } from "./lamp";\n${code.replace("[[Player, {}]]", "[[Player], [Lamp, {}]]")}`,
  );
  const index = (await succeed("docs", project)).trim();
  const page = await Bun.file(join(index, "../components/Lamp.md")).text();
  expect(page).toContain("Glows in the dark.");
});

// The scenes it compiles and the commands it lists have to be of the same code.
test("a command uses src/authoring.ts as it first reads it, also when the file changes meanwhile, and runs it once", async () => {
  const project = await newProject("authoring-once");
  const runs = join(temp, "authoring-once.txt");
  const authoring = join(project, "src/authoring.ts");
  const template = await Bun.file(authoring).text();
  /** Tells that it ran, and then runs `then`. */
  const version = (
    name: string,
    then = "",
  ) => `import { appendFileSync, writeFileSync } from "node:fs";
import { defineCommand, emptyInput } from "@takten/commands";
${template}
export const commands = [defineCommand("test.${name}", "Does nothing.", emptyInput, () => {})];
appendFileSync(${JSON.stringify(runs)}, "${name}\\n");
${then}`;
  // The first version is replaced the moment it runs.
  const replace = `writeFileSync(${JSON.stringify(authoring)}, ${JSON.stringify(version("b"))});`;
  await Bun.write(authoring, version("a", replace));
  const ran = async () => (await Bun.file(runs).text()).trim().split("\n");
  const listed = async () => {
    const docs = await Bun.file((await succeed("docs", project)).trim()).text();
    return ["a", "b"].filter((name) => docs.includes(`[test.${name}]`));
  };
  expect(await listed()).toEqual(["a"]);
  expect(await ran()).toEqual(["a"]);
  expect(await listed()).toEqual(["b"]);
  expect(await ran()).toEqual(["a", "b"]);

  const edit = join(project, "edit.json");
  await Bun.write(edit, JSON.stringify({ commands: [{ name: "test.b", input: {} }] }));
  await succeed("apply", edit, project);
  expect(await ran()).toEqual(["a", "b", "b"]);
});

describe("takten build", () => {
  test("web: the page loads code and assets that exist under the names the game looks up", async () => {
    const project = await newProject("web");
    await succeed("build", project, "--target", "web");
    const out = join(project, "dist/web");
    const script = /<script type="module" src="\.\/(.+?)"/.exec(
      await Bun.file(join(out, "index.html")).text(),
    )?.[1];
    const code = await Bun.file(join(out, script ?? "missing")).text();
    const asset = /assets\/player\.[0-9a-f]+\.png/.exec(code)?.[0];
    expect(await Bun.file(join(out, asset ?? "missing")).bytes()).toEqual(
      await Bun.file(join(project, "assets/player.png")).bytes(),
    );
  });

  test("wechat: bootstrap and runtime use ES2018 without dynamic code", async () => {
    const project = await newProject("wechat");
    await succeed("build", project, "--target", "wechat");
    const out = join(project, "dist/wechat");
    for (const script of ["game.js", "subpackages/runtime/game.js"]) {
      const code = await Bun.file(join(out, script)).text();
      // Lowering to ES2018 has nothing left to do exactly when there is no newer syntax.
      const print = async (target: string) =>
        (await transform(code, { target, charset: "utf8" })).code;
      expect((await print("es2018")) === (await print("esnext"))).toBe(true);
      expect(code).not.toMatch(/\beval\s*\(|\bFunction\s*\(/);
    }
    expect(await Bun.file(join(out, "game.json")).json()).toMatchObject({
      deviceOrientation: "landscape",
    });
    expect(await Bun.file(join(out, "assets/player.png")).exists()).toBe(true);
  });

  test("wechat: rebuilding keeps the appid set in the developer tools", async () => {
    const project = await newProject("appid");
    await succeed("build", project, "--target", "wechat");
    const file = join(project, "dist/wechat/project.config.json");
    await Bun.write(file, JSON.stringify({ ...(await Bun.file(file).json()), appid: "wx123" }));
    await succeed("build", project, "--target", "wechat");
    expect((await Bun.file(file).json()).appid).toBe("wx123");
  });

  test("a package the host does not accept names its largest file and leaves the last build alone", async () => {
    const project = await newProject("limit");
    await succeed("build", project, "--target", "wechat");
    const files = async () =>
      (await readdir(join(project, "dist/wechat"), { recursive: true })).sort();
    const before = await files();
    await Bun.write(join(project, "assets/huge.bin"), new Uint8Array(4_200_000));
    const { code, stderr } = await engine("build", project, "--target", "wechat");
    expect(code).toBe(1);
    expect(stderr).toMatch(/wechat limit 4,194,304 B, [\d,]+ B over/);
    expect(stderr).toMatch(/\n\s+4,200,000 B {2}assets\/huge\.bin/);
    expect(await files()).toEqual(before);
  });

  test("assets the host would not upload, or would run unchecked, fail the build", async () => {
    const project = await newProject("rejected");
    await Bun.write(join(project, "assets/hero.webp"), "x");
    await Bun.write(join(project, "assets/plugin.js"), "eval('1')");
    const { code, stderr } = await engine("build", project, "--target", "douyin");
    expect(code).toBe(1);
    expect(stderr).toContain(join(project, "assets/hero.webp"));
    expect(stderr).toContain(join(project, "assets/plugin.js"));
  });

  test("douyin: WASM ships brotli-compressed, the only form the host loads", async () => {
    const project = await newProject("wasm");
    const module = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
    await Bun.write(join(project, "assets/physics.wasm"), module);
    await succeed("build", project, "--target", "douyin");
    const assets = join(project, "dist/douyin/assets");
    expect((await readdir(assets)).sort()).toEqual(["physics.wasm.br", "player.png"]);
    const shipped = await Bun.file(join(assets, "physics.wasm.br")).bytes();
    expect(new Uint8Array(brotliDecompressSync(shipped))).toEqual(module);
  });

  test("a build contains the files and branches of its own platform only", async () => {
    const project = await newProject("platforms");
    const main = join(project, "src/main.ts");
    await Bun.write(join(project, "src/share.ts"), `export const share = "share-common";`);
    await Bun.write(join(project, "src/share.wechat.ts"), `export const share = "share-wechat";`);
    await Bun.write(
      main,
      `import { share } from "./share";
console.log(share, import.meta.env.PLATFORM === "douyin" ? "branch-douyin" : "branch-other");
${await Bun.file(main).text()}`,
    );
    const markers = async (target: string) => {
      await succeed("build", project, "--target", target);
      const code = await Bun.file(
        join(project, "dist", target, "subpackages/runtime/game.js"),
      ).text();
      return code.match(/(?:share|branch)-(?:common|wechat|douyin|other)/g)?.sort();
    };
    expect(await markers("wechat")).toEqual(["branch-other", "share-wechat"]);
    expect(await markers("douyin")).toEqual(["branch-douyin", "share-common"]);
  });

  test("--out never replaces a folder the build did not write", async () => {
    const project = await newProject("out");
    const { code, stderr } = await engine("build", project, "--target", "web", "--out", project);
    expect(code).toBe(1);
    expect(stderr).toContain(`refusing to replace ${project}`);
    expect(await Bun.file(join(project, "src/main.ts")).exists()).toBe(true);
  });
});

test("a project plugin adds commands, importers and checks, with types", async () => {
  const project = await newProject("plugin");
  await Bun.write(
    join(project, "plugins/levels.ts"),
    `import { AssetsServiceKey, BuildServiceKey } from "@takten/build";
import { CliRegistryService, definePlugin } from "@takten/tools-host";
import { Effect, Layer, Schema } from "effect";
import { Command } from "effect/cli";

const Config = Schema.Struct({
  maxBytes: Schema.Int.check(Schema.isGreaterThan(0)),
});

export default definePlugin({
  name: "levels",
  requires: [CliRegistryService, AssetsServiceKey, BuildServiceKey],
  Config,
  layer: (config) =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const assets = yield* AssetsServiceKey;
        const build = yield* BuildServiceKey;
        const cli = yield* CliRegistryService;
        yield* assets.importer("levels", {
          kind: "level",
          extensions: ["level"],
          async convert({ path, content }) {
            const rows = (await content.text()).trim().split("\\n");
            return { name: path + ".json", content: new Blob([JSON.stringify(rows)]) };
          },
        });
        yield* build.check("level-size", ({ files }) =>
          files
            .filter((file) => file.asset?.endsWith(".level") && file.bytes > config.maxBytes)
            .map((file) => file.asset + " is too big"),
        );
        yield* cli.register(
          Command.make("levels", {}, () => Effect.sync(() => console.log("levels!"))).pipe(
            Command.withDescription("list the levels"),
          ),
          "levels",
        );
      }),
    ),
});
`,
  );
  await Bun.write(
    join(project, "plugins/tsconfig.json"),
    `{"extends":"../.takten/tsconfig.plugins.json"}`,
  );
  await Bun.write(join(project, "assets/1.level"), "##\n#.\n");
  const use = (maxBytes: number) =>
    configure(project, { plugins: [{ use: "./plugins/levels.ts", config: { maxBytes } }] });

  await use(100);
  expect((await engineIn(project, "help")).stdout).toContain("list the levels");
  expect(await engineIn(project, "levels")).toMatchObject({ stdout: "levels!\n", code: 0 });
  expect(await engineIn(project, "levels", "x")).toMatchObject({ code: 2 });
  expect(await typeErrors(join(project, "plugins/tsconfig.json"))).toEqual([]);

  await succeed("build", project, "--target", "wechat");
  expect(await Bun.file(join(project, "dist/wechat/assets/1.level.json")).json()).toEqual([
    "##",
    "#.",
  ]);
  await use(5);
  const { code, stderr } = await engine("build", project, "--target", "wechat");
  expect(code).toBe(1);
  expect(stderr).toContain("[level-size] wechat: 1.level is too big");
}, 90_000);

test("the generated types list every asset path per kind", async () => {
  const project = await newProject("types");
  await Bun.write(join(project, "assets/sfx/jump.mp3"), "x");
  await Bun.write(join(project, "assets/glow.shader.json"), "{}");
  await Bun.write(join(project, "assets/fonts/body.ttf"), "x");
  await succeed("types", project);
  await Bun.write(
    join(project, "src/paths.ts"),
    `import type { AssetPathMap } from "@takten/assets";
export const texture: AssetPathMap["texture"] = "player.png";
export const sound: AssetPathMap["sound"] = "sfx/jump.mp3";
export const shader: AssetPathMap["shader"] = "glow.shader.json";
export const system: AssetPathMap["font"] = "system:Arial";
export const font: AssetPathMap["font"] = "fonts/body.ttf#bold=fonts/body.ttf";
export const typo: AssetPathMap["texture"] = "plaier.png";
export const wrongKind: AssetPathMap["texture"] = "sfx/jump.mp3";
export const wrongFont: AssetPathMap["font"] = "fonts/bady.ttf#bold=fonts/body.ttf";
`,
  );
  const errors = await typeErrors(join(project, "tsconfig.json"));
  expect(errors.filter((line) => line.includes("paths.ts"))).toEqual([
    expect.stringContaining("paths.ts(7,14)"),
    expect.stringContaining("paths.ts(8,14)"),
    expect.stringContaining("paths.ts(9,14)"),
  ]);
});

test("a game sets the parameters that are in the file of its state machine", async () => {
  const project = await newProject("machines");
  await Bun.write(
    join(project, "assets/hero.machine.json"),
    JSON.stringify({
      parameters: { speed: 0, grounded: true, jump: "trigger" },
      start: "idle",
      states: { idle: { clip: "idle.clip.json" } },
    }),
  );
  await Bun.write(
    join(project, "assets/idle.clip.json"),
    `{"tracks":{"Transform2D.x":{"keys":{"0":5}}}}`,
  );
  await succeed("types", project);
  await Bun.write(
    join(project, "src/hero.ts"),
    `import type { EntityId } from "@takten/ecs";
import { Animations, machineParameters } from "@takten/animation";
import type { App } from "@takten/core";
export function drive(app: App, e: EntityId) {
  const hero = machineParameters(app, app.get(Animations).machine("hero.machine.json"));
  hero.set(e, "speed", 2);
  hero.set(e, "grounded", false);
  hero.trigger(e, "jump");
  hero.set(e, "sped", 2);
  hero.set(e, "grounded", 1);
  hero.trigger(e, "speed");
}
`,
  );
  const errors = await typeErrors(join(project, "tsconfig.json"));
  expect(errors).toEqual([
    expect.stringContaining("hero.ts(9,"),
    expect.stringContaining("hero.ts(10,"),
    expect.stringContaining("hero.ts(11,"),
  ]);
});

test("a game names the tiles that are in its wfc file, and needs no types for them without one", async () => {
  const project = await newProject("wfc");
  const rules = join(project, "assets/level/ground.wfc.json");
  const types = join(project, ".takten/wfc.d.ts");
  await Bun.write(rules, JSON.stringify({ names: { road: "0:0,0" } }));
  await succeed("types", project);
  await Bun.write(
    join(project, "src/ground.ts"),
    `import type { App } from "@takten/core";
import { WfcFiles } from "@takten/procgen/tilemap";
export const tiles = (app: App) => {
  const rules = app.get(WfcFiles).rules("level/ground.wfc.json");
  return [rules?.tiles("road"), rules?.tiles("raod")];
};
`,
  );
  const errors = await typeErrors(join(project, "tsconfig.json"));
  expect(errors).toEqual([expect.stringContaining("ground.ts(5,")]);

  await rm(rules);
  await succeed("types", project);
  expect(await Bun.file(types).exists()).toBe(false);
});

test("a game spawns prefabs by name, with the types of their files", async () => {
  const project = await newProject("prefabs");
  await Bun.write(join(project, "assets/slime.png"), Bun.file(join(project, "assets/player.png")));
  await Bun.write(
    join(project, "prefabs/slime.prefab"),
    `{"root":"body","entities":{"body":{"Sprite":{"texture":"slime.png"},"Transform2D":{"x":3}}}}`,
  );
  const fixture = join(project, "src/prefabs.test.ts");
  const spawn = (entity: string) => `
import { expect, test } from "bun:test";
import { Assets, resolveFileAsset } from "@takten/assets";
import { createTestGame } from "@takten/build/testing";
import { loadPrefabs, prepareSceneAssets, spawnPrefab } from "@takten/scene/runtime";
import { Transform2D } from "@takten/transform";
import { Effect } from "effect";
test("spawn a typed prefab", async () => {
  const game = await createTestGame(import.meta.dir);
  try {
    const { documents, names, prefabFiles } = await import("@project/documents");
    const { app } = game;
    const assets = app.get(Assets);
    const resolveAsset = (kind: string, path: string) => resolveFileAsset(assets, kind, path);
    await Effect.runPromise(prepareSceneAssets(app, [documents["prefabs/slime.prefab"]], resolveAsset));
    const prefabs = loadPrefabs(prefabFiles, documents, { components: app.components, relations: app.relations, names, resolveAsset });
    const { root } = spawnPrefab(app, prefabs.slime, { ${entity}: { Transform2D: { x: 7 } } });
    app.world.flush();
    expect(app.world.getField(root, Transform2D, "x")).toBe(7);
  } finally {
    await game.close();
  }
});
`;
  await Bun.write(fixture, spawn("body"));
  expect(
    await finish(
      Bun.spawn([process.execPath, "test", "--timeout=30000", "src/prefabs.test.ts"], {
        cwd: project,
        ...PIPES,
      }),
    ),
  ).toMatchObject({ code: 0 });
  const inMain = async () =>
    (await typeErrors(join(project, "tsconfig.json"))).filter((line) =>
      line.includes("src/prefabs.test.ts"),
    );
  expect(await inMain()).toEqual([]);
  await Bun.write(fixture, spawn("bodi"));
  expect(await inMain()).toHaveLength(1);
});

test("takten build --target server emits server.js and server.json without writing .takten/migrations.gen.ts", async () => {
  const project = await newProject("cli-server-build");
  const configPath = join(project, "takten.json");
  const config = JSON.parse(await Bun.file(configPath).text());
  config.server = {
    entry: "src/server/main.ts",
    migrationsDir: "db/migrations",
  };
  await Bun.write(configPath, JSON.stringify(config, null, 2));
  await Bun.write(
    join(project, "db/migrations/0001_users.sql"),
    "CREATE TABLE users (id INTEGER PRIMARY KEY);\n",
  );
  await Bun.write(
    join(project, "src/server/main.ts"),
    `import { migrations } from "@project/migrations.gen";
console.log(JSON.stringify({ migrations: migrations.map((m) => m.name) }));
`,
  );
  await rm(join(project, ".takten/migrations.gen.ts"), { force: true });

  const out = await succeed("build", project, "--target", "server", "--json");
  const json = JSON.parse(out);
  expect(json.result.target).toBe("server");
  expect(json.result.migrations).toBe(1);
  expect(await Bun.file(join(project, ".takten/migrations.gen.ts")).exists()).toBe(false);

  const serverJson = JSON.parse(await Bun.file(join(project, "dist/server/server.json")).text());
  expect(serverJson.target).toBe("server");
  expect(serverJson.script).toBe("server.js");
  expect(serverJson.migrations).toHaveLength(1);
  expect(serverJson.migrations[0].name).toBe("users");

  const proc = Bun.spawnSync(["bun", "run", join(project, "dist/server/server.js")]);
  expect(proc.exitCode).toBe(0);
  expect(JSON.parse(proc.stdout.toString().trim())).toEqual({ migrations: ["users"] });
});

test("takten build --aot emits standalone server/api/game-server executables, maps failures, and rejects non-server targets", async () => {
  const project = await newProject("cli-server-aot");
  const configPath = join(project, "takten.json");
  const config = JSON.parse(await Bun.file(configPath).text());
  config.server = {
    entry: "src/server/main.ts",
    apiEntry: "src/server/main.ts",
    gameEntry: "src/server/main.ts",
    migrationsDir: "db/migrations",
  };
  await Bun.write(configPath, JSON.stringify(config, null, 2));
  await Bun.write(
    join(project, "db/migrations/0001_users.sql"),
    "CREATE TABLE users (id INTEGER PRIMARY KEY);\n",
  );
  await Bun.write(join(project, ".env"), "TAKTEN_CLI_AOT_DOTENV=loaded\n");
  await Bun.write(
    join(project, "src/server/main.ts"),
    `import { migrations } from "@project/migrations.gen";
console.log(JSON.stringify({
  standalone: Bun.isStandaloneExecutable,
  dotenv: process.env.TAKTEN_CLI_AOT_DOTENV ?? null,
  names: migrations.map((m) => m.name),
}));
`,
  );
  await rm(join(project, ".takten/migrations.gen.ts"), { force: true });

  const executable = process.platform === "win32" ? "server.exe" : "server";
  for (const target of ["server", "api", "game-server"] as const) {
    const out = await succeed("build", project, "--target", target, "--aot", "--json");
    const json = JSON.parse(out);
    expect(json.result).toMatchObject({ target, migrations: 1, aot: true });
    expect(await Bun.file(join(project, ".takten/migrations.gen.ts")).exists()).toBe(false);

    expect((await readdir(join(project, "dist", target))).sort()).toEqual(
      [executable, "server.json"].sort(),
    );
    const serverJson = JSON.parse(
      await Bun.file(join(project, "dist", target, "server.json")).text(),
    );
    expect(serverJson).toMatchObject({
      target,
      script: executable,
      aot: true,
      platform: `${process.platform}-${process.arch}`,
    });
    expect(serverJson.migrations.map((migration: { name: string }) => migration.name)).toEqual([
      "users",
    ]);

    const proc = Bun.spawnSync([join(project, "dist", target, executable)], {
      cwd: project,
      env: {},
    });
    expect(proc.exitCode).toBe(0);
    expect(JSON.parse(proc.stdout.toString().trim())).toEqual({
      standalone: true,
      dotenv: "loaded",
      names: ["users"],
    });
  }

  await Bun.write(
    join(project, "src/server/main.ts"),
    `const before = 1;
Array.prototype.push = function () { return 0; };
console.log(before);
`,
  );
  const failureOut = join(project, "dist/aot-failure");
  const failure = await engine(
    "build",
    project,
    "--target",
    "server",
    "--aot",
    "--out",
    failureOut,
    "--json",
  );
  expect(failure.code).toBe(1);
  const failureJson = JSON.parse(failure.stdout) as {
    readonly ok?: boolean;
    readonly problems?: ReadonlyArray<{
      readonly severity?: string;
      readonly code?: string;
      readonly file?: string;
      readonly line?: number;
      readonly column?: number;
      readonly message?: string;
    }>;
  };
  expect(failureJson.ok).toBe(false);
  expect(failureJson.problems).toEqual([
    expect.objectContaining({
      severity: "error",
      code: "aot",
      file: "src/server/main.ts",
      line: 2,
    }),
  ]);
  expect(failureJson.problems?.[0]?.column).toBeGreaterThan(0);
  expect(failureJson.problems?.[0]?.message).toContain("built-in objects are read-only");
  expect(failure.stdout).not.toContain(".takten-aot-server.js");
  expect(failure.stderr).not.toContain(".takten-aot-server.js");
  expect(await Bun.file(join(failureOut, executable)).exists()).toBe(false);

  const badTarget = await engine("build", project, "--target", "web", "--aot");
  expect(badTarget.code).toBe(2);
  expect(badTarget.stderr).toContain(
    "--aot is only valid for server, api, game-server, or native targets",
  );
});

test("takten build and check respect CLI > env > takten.json overrides for --appid and --remote-url", async () => {
  const project = await newProject("cli-overrides");
  await Bun.write(join(project, "assets/extra.bin"), "remote-bytes");
  const configPath = join(project, "takten.json");
  const config = JSON.parse(await Bun.file(configPath).text());
  config.subpackages = {
    extra: { assets: ["extra.bin"], remote: true },
  };
  await Bun.write(configPath, JSON.stringify(config, null, 2));

  // Without remoteUrl in config/env/CLI, check fails naming TAKTEN_REMOTE_URL and --remote-url.
  const noUrl = await engine("check", project);
  expect(noUrl.code).toBe(1);
  expect(noUrl.stderr).toMatch(/TAKTEN_REMOTE_URL.*--remote-url/);

  // Passing --remote-url lets check succeed without modifying takten.json.
  await succeed("check", project, "--remote-url", "https://cdn.cli.invalid/game");

  // --appid on web target is rejected with usage error (exit code 2).
  const badTarget = await engine(
    "build",
    project,
    "--target",
    "web",
    "--appid",
    "wx-bad",
    "--remote-url",
    "https://cdn.cli.invalid/game",
  );
  expect(badTarget.code).toBe(2);
  expect(badTarget.stderr).toContain("--appid is only valid for wechat or douyin targets");

  const runWithEnv = (args: readonly string[], extraEnv: Record<string, string>) =>
    finish(
      Bun.spawn([join(import.meta.dir, "../src/main.ts"), ...args], {
        cwd: temp,
        env: { ...process.env, ...extraEnv },
        ...PIPES,
      }),
    );

  // CLI --appid and --remote-url override env and write into project.config.json and bundle.
  const built = await runWithEnv(
    [
      "build",
      project,
      "--target",
      "wechat",
      "--appid",
      "wx-cli-override",
      "--remote-url",
      "https://cdn.cli.invalid/v2",
    ],
    {
      TAKTEN_WECHAT_APPID: "wx-env-ignored",
      TAKTEN_REMOTE_URL: "https://cdn.env.invalid/v1",
    },
  );
  expect(built.code).toBe(0);
  const projectCfg = await Bun.file(join(project, "dist/wechat/project.config.json")).json();
  expect(projectCfg.appid).toBe("wx-cli-override");
  const gameJs = await Bun.file(join(project, "dist/wechat/subpackages/runtime/game.js")).text();
  expect(gameJs).toContain("https://cdn.cli.invalid/v2/");

  // Env vars alone override takten.json when CLI flags are omitted.
  const builtFromEnv = await runWithEnv(["build", project, "--target", "wechat"], {
    TAKTEN_WECHAT_APPID: "wx-env-override",
    TAKTEN_REMOTE_URL: "https://cdn.env.invalid/v1",
  });
  expect(builtFromEnv.code).toBe(0);
  const envCfg = await Bun.file(join(project, "dist/wechat/project.config.json")).json();
  expect(envCfg.appid).toBe("wx-env-override");
  const envGameJs = await Bun.file(join(project, "dist/wechat/subpackages/runtime/game.js")).text();
  expect(envGameJs).toContain("https://cdn.env.invalid/v1/");
}, 90_000);
