import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, realpathSync, statSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildTools, bundleCode, gameEntry, startDevServer } from "@takten/build";
import { recordingFromBytes } from "@takten/replay";
import { reportToBytes } from "@takten/report";
import { createHostEffect, loadProject } from "@takten/tools-host";
import { Effect } from "effect";
import sharp from "sharp";

import { formatNextDevCommand, formatNextEditorCommand } from "../src/commands/new";
import { TEMPLATES } from "../src/newProject";
import {
  cliIn,
  configure,
  engineIn,
  finish,
  movePlayer,
  PIPES,
  SCENE,
  typeErrors,
} from "./testbed";

setDefaultTimeout(60_000);

/** Outside the repository: nothing may depend on its node_modules. */
let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-cli-test-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const { engine, succeed, newProject, newProjectByCommand } = cliIn(() => temp);

/** What `bun test` says in the folder of a project. */
async function bunTest(project: string, source?: string) {
  if (source !== undefined) await Bun.write(join(project, "src/main.test.ts"), source);
  const child = Bun.spawn([process.execPath, "test", "--timeout=30000"], {
    cwd: project,
    ...PIPES,
  });
  const { stderr, code } = await finish(child);
  return { output: stderr, code };
}

test.concurrent("bun test: the test of a new project passes and has types", async () => {
  const project = await newProjectByCommand("tested");
  expect(await bunTest(project)).toMatchObject({ code: 0 });
  expect(await typeErrors(join(project, "tsconfig.json"))).toEqual([]);
});

test.concurrent("takten new: .gitignore ignores generated .takten artifacts in git", async () => {
  const project = await newProjectByCommand("gitignore-takten");
  expect((await engine("types", project)).code).toBe(0);
  expect(await finish(Bun.spawn(["git", "init", "-q"], { cwd: project, ...PIPES }))).toMatchObject({
    code: 0,
  });
  expect(
    await finish(
      Bun.spawn(["git", "check-ignore", "-q", ".takten/tsconfig.json"], { cwd: project, ...PIPES }),
    ),
  ).toMatchObject({ code: 0 });
  expect(
    await finish(
      Bun.spawn(["git", "check-ignore", "-q", "takten.json"], { cwd: project, ...PIPES }),
    ),
  ).toMatchObject({ code: 1 });
});

test.concurrent(
  "takten check: what ships only uses what old phones have, and tests use all of Bun",
  async () => {
    const project = await newProject("old-phones");
    const code = (name: string) =>
      `export const ${name} = [new Uint8Array(1).toHex(), Bun.version];`;
    await Bun.write(join(project, "src/tool.ts"), code("tool"));
    await Bun.write(join(project, "src/share.headless.ts"), code("share"));
    await Bun.write(join(project, "types/host.d.ts"), `declare const host: { share(): void };`);
    const own = { extends: "./.takten/tsconfig.json", include: ["src", "types", ".takten/*.d.ts"] };
    await Bun.write(join(project, "tsconfig.json"), JSON.stringify(own));
    await Bun.write(join(project, "src/share.ts"), `export const share = () => host.share();`);
    // TypeScript that JavaScript imports ships as well.
    await rename(join(project, "src/main.ts"), join(project, "src/game.ts"));
    await Bun.write(
      join(project, "src/main.js"),
      `import { share } from "./share"; export * from "./game"; export * from "./last"; console.log(share);`,
    );
    await Bun.write(join(project, "src/last.ts"), `export const last = 1;`);
    await configure(project, { entry: "src/main.js" });
    expect((await engine("check", project)).code).toBe(0);
    await Bun.write(join(project, "src/last.ts"), `export const last = [1].findLast(Boolean);`);
    await Bun.write(join(project, "src/share.wechat.ts"), code("share"));
    const { code: exit, stdout } = await engine("check", project);
    expect(exit).toBe(1);
    const errors = stdout.split("\n").filter((line) => line.startsWith("error [types] src/"));
    expect(errors.sort()).toEqual([
      expect.stringContaining("src/last.ts:1:25: Property 'findLast' does not exist"),
      expect.stringContaining("src/share.wechat.ts:1:41: Property 'toHex' does not exist"),
      expect.stringContaining("src/share.wechat.ts:1:50: Cannot find name 'Bun'"),
    ]);
  },
);

test.concurrent(
  "createTestGame: a project with a scene in a subpackage can test that scene and the others",
  async () => {
    const project = await newProject("test-subpackage");
    const CAVE = "scenes/cave.scene";
    await configure(project, { subpackages: { cave: { scenes: [CAVE] } } });
    await Bun.write(
      join(project, CAVE),
      `{"entities":{"a":{"Transform2D":{}},"b":{"Transform2D":{}}}}`,
    );
    await succeed("check", project);
    const source = `import { expect, test } from "bun:test";
import { With } from "@takten/ecs";
import { createTestGame } from "@takten/build/testing";
import { Transform2D } from "@takten/transform";
test("both", async () => {
  for (const [options, count] of [[{}, 1], [{ scene: "${CAVE}" }, 2]] as const) {
    const game = await createTestGame(import.meta.dir, options);
    expect(game.entities(With(Transform2D))).toHaveLength(count);
    game.close();
  }
});
`;
    expect(await bunTest(project, source)).toMatchObject({ code: 0 });
  },
);

test.concurrent(
  "createTestGame: goes back to a step with what was changed between steps, and the recording replays",
  async () => {
    const project = await newProject("rewound");
    const recording = join(temp, "rewound.replay");
    const { output, code } = await bunTest(
      project,
      `import { expect, test } from "bun:test";
import { With } from "@takten/ecs";
import { createTestGame } from "@takten/build/testing";
import { Transform2D } from "@takten/transform";
import { Player } from "./components";

test("rewind", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 5 });
  const { world } = game.app;
  const [player] = game.entities(With(Player));
  const x = () => world.get(player!, Transform2D).x;
  game.hold("move.right");
  game.step(350);
  game.hold("move.right", false);
  game.step(10);
  const [at360, hash] = [x(), game.stateHash];
  game.step(40);
  world.setField(player!, Transform2D, "y", 7);
  game.step(50);
  game.goTo(410);
  expect([game.stepIndex, world.get(player!, Transform2D).y]).toEqual([410, 7]);
  game.goTo(360);
  expect([x(), game.stateHash]).toEqual([at360, hash]);
  // Another future than before.
  game.hold("move.right");
  game.step(60);
  expect(x()).toBeCloseTo(at360 + 240);
  await Bun.write(${JSON.stringify(recording)}, game.recording());
  expect(() => game.hold("right")).toThrow("there are: move.left, move.right");
  expect(() => game.goTo(1000)).toThrow("the run is at step 420");
  const later = world.snapshot();
  game.goTo(380);
  world.restore(later);
  game.step(10);
  expect(() => game.goTo(400)).toThrow("cannot go to step 400: something else than a step changed the World at step 380");
  game.goTo(425);
  expect(game.stepIndex).toBe(425);
  // Changes are kept, however many steps follow.
  world.setField(player!, Transform2D, "y", 9);
  game.step(7000);
  game.goTo(430);
  expect(world.get(player!, Transform2D).y).toBe(9);
  game.close();
});
`,
    );
    expect([code, output]).toEqual([0, expect.any(String)]);
    expect(await succeed("replay", recording, project)).toContain("no divergence in 420 of 420");
  },
);

test.concurrent(
  "createTestGame: a missing file fails by name, and WASM of the project's code loads",
  async () => {
    const project = await newProject("test-files");
    await Bun.write(
      join(project, "src/empty.wasm"),
      new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]),
    );
    const open = (extra: string) => `import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { Effect } from "effect";
import file from "./empty.wasm";
test("open", async () => {
  const game = await createTestGame(import.meta.dir);
  expect(await Effect.runPromise(game.platform.loadWasm(file, {}))).toBeDefined();
  game.close();${extra}
});
`;
    expect(await bunTest(project, open(""))).toMatchObject({ code: 0 });
    const scene = join(project, "scenes/main.scene");
    await Bun.write(scene, (await Bun.file(scene).text()).replace("player.png", "gone.png"));
    const { output, code } = await bunTest(project, open(""));
    expect(code).toBe(1);
    expect(output).toContain("gone.png");
  },
);

test.concurrent(
  "takten replay: an unchanged project ends as recorded, a moved entity is reported",
  async () => {
    const project = await newProject("replay");
    const recording = join(temp, "replay.replay");
    await succeed("run", project, "--steps", "30", "--seed", "7", "--record", recording);
    expect(await succeed("replay", recording, project)).toContain(
      "no divergence in 30 of 30 steps",
    );
    await movePlayer(project, 5);
    const { code, stdout } = await engine("replay", recording, project);
    expect(code).toBe(1);
    expect(stdout).toContain("diverged before the first step");
    expect(stdout).toContain("the content changed");
    expect(stdout).not.toContain("the code changed");
  },
);

test.concurrent(
  "a game begins in the scene it was asked for, also in startScene, and so does its replay",
  async () => {
    const project = await newProject("asked");
    const main = join(project, "src/main.ts");
    const code = await Bun.file(main).text();
    await Bun.write(
      main,
      code
        .replace("options: AppOptions)", "options: AppOptions, start: { readonly scene?: string })")
        .replace(
          "const platform = yield* Platform;",
          'console.error("scene", start.scene);\n    const platform = yield* Platform;',
        ),
    );
    const recording = join(temp, "asked.replay");
    const run = async (...args: string[]) => {
      const { stderr, code: exit } = await engine(...args);
      return [exit, Bun.stripANSI(stderr).trim()];
    };
    const record = ["run", project, "--steps", "5", "--record", recording];
    expect(await run(...record)).toEqual([0, "scene undefined"]);
    expect(await run("replay", recording, project)).toEqual([0, "scene undefined"]);
    expect(await run(...record, "--scene", SCENE)).toEqual([0, `scene ${SCENE}`]);
    expect(await run("replay", recording, project)).toEqual([0, `scene ${SCENE}`]);
    await movePlayer(project, 5);
    expect(await run("replay", recording, project)).toEqual([1, `scene ${SCENE}`]);
  },
);

/** Puts code at the start of the template's only system. */
async function changePlayerSystem(project: string, setup: string, perStep: string) {
  const file = join(project, "src/main.ts");
  const code = await Bun.file(file).text();
  const start = "return (_world, dt) => {";
  expect(code).toContain(start);
  await Bun.write(file, code.replace(start, `${setup}\n${start}\n${perStep}`));
}

test.concurrent(
  "takten replay: a problem report shows its error again, and fails once the error is gone",
  async () => {
    const project = await newProject("report");
    await changePlayerSystem(
      project,
      "",
      'if (app.stepIndex === 20) throw new Error("the 21st step");',
    );
    const recorded = join(temp, "report.replay");
    await succeed("run", project, "--steps", "20", "--record", recorded);
    const recording = recordingFromBytes(await Bun.file(recorded).bytes());
    const report = join(temp, "report.bin");
    const bytes = reportToBytes({
      buildId: "test",
      device: {},
      error: { name: "Error", message: "the 21st step", stack: "" },
      log: [],
      recording,
      failingInput: new Uint8Array(
        recording.inputs.reduce((sum, input) => sum + input.byteLength, 0),
      ),
    });
    await Bun.write(report, bytes);
    expect(await succeed("replay", report, project)).toContain("the error came back");

    const main = join(project, "src/main.ts");
    await Bun.write(main, (await Bun.file(main).text()).replace("=== 20", "=== 99"));
    const { code, stdout } = await engine("replay", report, project);
    expect(code).toBe(1);
    expect(stdout).toContain("no error in 21 steps");
  },
);

test.concurrent(
  "takten run --synctest: names the field that depends on state outside the World",
  async () => {
    const project = await newProject("synctest");
    const plain = ["run", project, "--steps", "60"];
    const args = [...plain, "--synctest", "4"];
    expect(await succeed(...args)).toBe(await succeed(...plain));
    await changePlayerSystem(
      project,
      "let calls = 0;",
      "players.count(); players.seek(0); transform.x = calls++;",
    );
    const { code, stdout } = await engine(...args);
    expect(code).toBe(1);
    expect(stdout).toContain("Transform2D.x");
    expect(stdout).toContain("computes something else when it runs again");
  },
);

test.concurrent(
  "takten run --synctest supplies scripted input through the game's resource definitions",
  async () => {
    const project = await newProject("sync-input");
    const main = join(project, "src/main.ts");
    await Bun.write(
      main,
      (await Bun.file(main).text()).replace("const actions =", "export const actions ="),
    );
    await Bun.write(
      join(project, "src/input.headless.ts"),
      `
    import { actions } from "./main";
    export default (app, step) => {
      const bytes = app.world.rawResource(actions.resource);
      new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setInt16(0, step >= 5 ? 32767 : 0, true);
    };
  `,
    );
    const args = ["run", project, "--steps", "12", "--synctest", "4", "--json"];
    const plain = JSON.parse(await succeed(...args));
    const scripted = JSON.parse(await succeed(...args, "--input-script", "src/input.headless.ts"));
    expect(scripted.problems).toEqual([]);
    expect(scripted.result.steps).toBe(12);
    expect(scripted.result.hash).not.toBe(plain.result.hash);
  },
);

test.concurrent("takten screenshot: shows the entities of the scene where they are", async () => {
  const project = await newProject("screenshot");
  const out = join(temp, "shot.png");
  /** The player is yellow and everything else is black. */
  const centre = async () => {
    await succeed("screenshot", project, "--out", out, "--step", "3", "--size", "640x360");
    const { data, info } = await sharp(out)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect([info.width, info.height]).toEqual([640, 360]);
    const at = (180 * 640 + 320) * info.channels;
    return [...data.subarray(at, at + 3)];
  };
  const [red = 0, green = 0, blue = 0] = await centre();
  expect([red > 200, green > 150, blue < 100]).toEqual([true, true, true]);
  await movePlayer(project, 100_000);
  expect(await centre()).toEqual([0, 0, 0]);

  await rm(join(project, "assets/player.png"));
  const { code, stderr } = await engine("screenshot", project, "--out", out);
  expect(code).toBe(1);
  expect(stderr).toContain("player.png");
});

describe("takten new templates and external single-instance consumption", () => {
  test("rejects unknown --template with exit code 2 and lists available templates", async () => {
    const target = join(temp, "bad-template");
    const { code, stderr } = await engine("new", target, "--template", "nonexistent");
    expect(code).toBe(2);
    expect(stderr).toContain('unknown template "nonexistent"');
    for (const id of TEMPLATES) expect(stderr).toContain(id);
    expect(existsSync(target)).toBe(false);
  });

  test("supports optional [dir] (current folder), --name override, and POSIX shell-escaped next command for special paths", async () => {
    const dir = join(temp, "named-in-cwd");
    await mkdir(dir, { recursive: true });
    const { code, stdout } = await engineIn(dir, "new", "--name", "custom-game-title");
    expect(code).toBe(0);
    expect(stdout).toContain("next: takten dev\n");
    expect(stdout).toContain("takten editor\n");
    const config = (await Bun.file(join(dir, "takten.json")).json()) as { name: string };
    expect(config.name).toBe("custom-game-title");

    expect(formatNextDevCommand("simple-dir")).toBe("takten dev simple-dir");
    expect(formatNextDevCommand("-dash-dir")).toBe("takten dev -- '-dash-dir'");
    expect(formatNextDevCommand("a 'b' $c")).toBe("takten dev 'a '\\''b'\\'' $c'");
    expect(formatNextEditorCommand("simple-dir")).toBe("takten editor simple-dir");
    expect(formatNextEditorCommand("-dash-dir")).toBe("takten editor -- '-dash-dir'");

    const specialRel = "my game (1) $HOME 'quoted'";
    const specialResult = await engineIn(temp, "new", specialRel, "--name", "special-dir-game");
    expect(specialResult.code).toBe(0);
    const nextLine = specialResult.stdout
      .split("\n")
      .find((line) => line.startsWith("next: takten dev "));
    expect(nextLine).toBeDefined();
    const shellArg = nextLine!.slice("next: takten dev ".length);
    const parsedBySh = await finish(
      Bun.spawn(["/bin/sh", "-c", `printf "%s" ${shellArg}`], {
        cwd: temp,
        env: { ...process.env, HOME: "/should-not-expand" },
        ...PIPES,
      }),
    );
    expect(parsedBySh.code).toBe(0);
    expect(realpathSync(parsedBySh.stdout)).toBe(join(realpathSync(temp), specialRel));
  });

  for (const template of TEMPLATES) {
    test.concurrent(
      `template "${template}": passes types, check, tests, and web/wechat builds outside repo`,
      async () => {
        const project = join(temp, `tpl-${template}`);
        await succeed("new", project, "--template", template, "--name", `demo-${template}`);
        await succeed("types", project);

        const check = await engine("check", project);
        expect([check.code, check.stdout, check.stderr]).toEqual([
          0,
          expect.any(String),
          expect.any(String),
        ]);
        const [errors, testRes] = await Promise.all([
          typeErrors(join(project, "tsconfig.json")),
          bunTest(project),
          succeed("build", project, "--target", "web"),
          succeed("build", project, "--target", "wechat"),
        ]);
        expect(errors).toEqual([]);
        expect(testRes).toMatchObject({ code: 0 });
        expect(existsSync(join(project, "dist/web/index.html"))).toBe(true);
        expect(existsSync(join(project, "dist/wechat/game.js"))).toBe(true);
      },
    );
  }

  test("fullstack-rpc client bundles (web and wechat) leak zero server code", async () => {
    const project = join(temp, "tpl-fullstack-no-leak");
    await succeed("new", project, "--template", "fullstack-rpc");
    await succeed("build", project, "--target", "web");
    await succeed("build", project, "--target", "wechat");

    const loaded = await loadProject(project);
    const serverDir = realpathSync(join(project, "src/server"));
    for (const target of ["web", "wechat"] as const) {
      const bundled = await bundleCode(
        loaded,
        target,
        gameEntry(loaded, target, { files: {}, regions: {} }),
      );
      const leakedInputs = [...bundled.inputs, ...bundled.modules].filter((file) => {
        const real = existsSync(file) ? realpathSync(file) : file;
        return (
          real.startsWith(`${serverDir}/`) ||
          real.includes("/packages/server/") ||
          real.includes("\\packages\\server\\")
        );
      });
      expect(leakedInputs).toEqual([]);

      const outDir = join(project, "dist", target);
      const jsFiles = (await readdir(outDir, { recursive: true })).filter((file) =>
        file.endsWith(".js"),
      );
      expect(jsFiles.length).toBeGreaterThan(0);
      for (const file of jsFiles) {
        const text = await Bun.file(join(outDir, file)).text();
        expect(text).not.toContain("takten-fullstack-rpc-server-runtime");
        expect(text).not.toContain("createBundledServer");
        expect(text).not.toContain("NoStoreMiddleware");
      }
    }
  });

  test("fullstack-rpc isolates client/root/server tsconfigs, fails without TICKET_SECRET, exits 0 on SIGINT/SIGTERM, and proxies /api in takten dev", async () => {
    const project = join(temp, "tpl-fullstack-e2e");
    await succeed("new", project, "--template", "fullstack-rpc");
    await succeed("types", project);

    // 1. `.env.example` exists with empty `TICKET_SECRET=`, `.env` is gitignored while `.env.example` is tracked,
    // and narrowed client `process` lives exclusively in `tsconfig.game.json` `files` outside `project.root`.
    const envExampleText = await Bun.file(join(project, ".env.example")).text();
    expect(envExampleText).toMatch(/^TICKET_SECRET=$/m);
    expect(existsSync(join(project, ".takten/game/env.d.ts"))).toBe(false);
    expect(existsSync(join(project, ".takten/types/game/env.d.ts"))).toBe(false);
    expect(existsSync(join(project, ".takten/types/server/env.d.ts"))).toBe(false);
    expect(existsSync(join(project, ".takten/tsconfig.server.json"))).toBe(true);
    expect(await Bun.file(join(project, ".takten/env.d.ts")).text()).not.toContain(
      "declare var process",
    );

    // Non-destructive exact file cleanup: legacy `.takten/game/env.d.ts` and `.takten/types/{game,server}/env.d.ts`
    // are unlinked individually without touching sibling user files.
    await mkdir(join(project, ".takten/game"), { recursive: true });
    await mkdir(join(project, ".takten/types/game"), { recursive: true });
    await mkdir(join(project, ".takten/types/server"), { recursive: true });
    await Bun.write(join(project, ".takten/game/env.d.ts"), "// legacy\n");
    await Bun.write(join(project, ".takten/types/game/env.d.ts"), "// legacy\n");
    await Bun.write(join(project, ".takten/types/server/env.d.ts"), "// legacy\n");
    await Bun.write(join(project, ".takten/game/user-keep.txt"), "keep-game-dir-file");
    await Bun.write(join(project, ".takten/types/game/user-keep.txt"), "keep-types-game-file");
    await Bun.write(join(project, ".takten/types/server/user-keep.txt"), "keep-types-server-file");
    await succeed("types", project);
    expect(existsSync(join(project, ".takten/game/env.d.ts"))).toBe(false);
    expect(existsSync(join(project, ".takten/types/game/env.d.ts"))).toBe(false);
    expect(existsSync(join(project, ".takten/types/server/env.d.ts"))).toBe(false);
    expect(await Bun.file(join(project, ".takten/game/user-keep.txt")).text()).toBe(
      "keep-game-dir-file",
    );
    expect(await Bun.file(join(project, ".takten/types/game/user-keep.txt")).text()).toBe(
      "keep-types-game-file",
    );
    expect(await Bun.file(join(project, ".takten/types/server/user-keep.txt")).text()).toBe(
      "keep-types-server-file",
    );

    const origTaktenJson = await Bun.file(join(project, "takten.json")).text();
    await Bun.write(
      join(project, "takten.json"),
      JSON.stringify({ name: "demo-no-server", entry: "src/client/main.ts" }, null, 2),
    );
    await succeed("types", project);
    expect(existsSync(join(project, ".takten/tsconfig.server.json"))).toBe(false);
    expect(await Bun.file(join(project, ".takten/types/server/user-keep.txt")).text()).toBe(
      "keep-types-server-file",
    );
    await Bun.write(join(project, "takten.json"), origTaktenJson);
    await succeed("types", project);

    expect(
      await finish(Bun.spawn(["git", "init", "-q"], { cwd: project, ...PIPES })),
    ).toMatchObject({
      code: 0,
    });
    expect(
      (await finish(Bun.spawn(["git", "check-ignore", "-q", ".env"], { cwd: project, ...PIPES })))
        .code,
    ).toBe(0);
    expect(
      (
        await finish(
          Bun.spawn(["git", "check-ignore", "-q", ".env.example"], { cwd: project, ...PIPES }),
        )
      ).code,
    ).toBe(1);

    // 2. Verify client/root/server tsconfig boundaries even when root tsconfig overrides `exclude: []` / custom `exclude`
    // and uses wide `include` (including `.takten/**/*.d.ts`) or `src/server/tsconfig.json` enables `DOM` lib.
    await Bun.write(
      join(project, "tsconfig.json"),
      JSON.stringify(
        {
          extends: "./.takten/tsconfig.json",
          compilerOptions: { lib: ["ES2023", "DOM", "DOM.Iterable", "ESNext.Disposable"] },
          include: ["src", "**/*.d.ts", ".takten/**/*.d.ts"],
          exclude: [],
        },
        null,
        2,
      ),
    );
    await Bun.write(
      join(project, "src/server/tsconfig.json"),
      JSON.stringify(
        {
          extends: "../../tsconfig.json",
          compilerOptions: { lib: ["ES2023", "DOM"] },
        },
        null,
        2,
      ),
    );
    await Bun.write(
      join(project, "src/server/boundaryCheck.ts"),
      `import process from "node:process";\nexport const pid: number = process.pid;\nexport const makeSrv = () => Bun.serve({ port: 0, fetch: () => new Response("ok") });\n`,
    );
    expect(
      await Promise.all([
        typeErrors(join(project, "tsconfig.json")),
        typeErrors(join(project, ".takten/tsconfig.server.json")),
        typeErrors(join(project, ".takten/tsconfig.game.json")),
      ]),
    ).toEqual([[], [], []]);

    // Server `.d.ts` (in `src/server/` or `*.server.d.ts`) is invisible to `tsconfig.game.json`,
    // and client `.d.ts` is invisible to `tsconfig.server.json`.
    await Bun.write(
      join(project, "src/server/serverAmbient.d.ts"),
      `declare const SERVER_SECRET_AMBIENT: number;\n`,
    );
    await Bun.write(
      join(project, "src/shared/rpc.server.d.ts"),
      `declare const SAME_DIR_SERVER_AMBIENT: number;\n`,
    );
    await Bun.write(
      join(project, "src/client/clientAmbient.d.ts"),
      `declare const CLIENT_UI_AMBIENT: number;\n`,
    );
    const origClientMain = await Bun.file(join(project, "src/client/main.ts")).text();
    await Bun.write(
      join(project, "src/client/main.ts"),
      `${origClientMain}\nexport const leakProbe = [SERVER_SECRET_AMBIENT, SAME_DIR_SERVER_AMBIENT];\n`,
    );
    const gameIsolationErrors = await typeErrors(join(project, ".takten/tsconfig.game.json"));
    expect(
      gameIsolationErrors.some((line) => line.includes("Cannot find name 'SERVER_SECRET_AMBIENT'")),
    ).toBe(true);
    expect(
      gameIsolationErrors.some((line) =>
        line.includes("Cannot find name 'SAME_DIR_SERVER_AMBIENT'"),
      ),
    ).toBe(true);
    await Bun.write(join(project, "src/client/main.ts"), origClientMain);

    await Bun.write(
      join(project, "src/server/clientLeakProbe.ts"),
      `export const bad = CLIENT_UI_AMBIENT;\n`,
    );
    const serverIsolationErrors = await typeErrors(join(project, ".takten/tsconfig.server.json"));
    expect(
      serverIsolationErrors.some((line) => line.includes("Cannot find name 'CLIENT_UI_AMBIENT'")),
    ).toBe(true);
    await rm(join(project, "src/server/clientLeakProbe.ts"));
    await rm(join(project, "src/server/serverAmbient.d.ts"));
    await rm(join(project, "src/shared/rpc.server.d.ts"));
    await rm(join(project, "src/client/clientAmbient.d.ts"));

    // Also verify same-directory layout (`src/main.ts` + `src/server.ts` + `src/server.d.ts`):
    // `src/server.d.ts` must never leak into `tsconfig.game.json`, and `src/main.d.ts` must never leak into `tsconfig.server.json`.
    const sameDirProj = join(temp, "tpl-samedir-dts-isolation");
    await succeed("new", sameDirProj, "--template", "blank");
    await Bun.write(
      join(sameDirProj, "takten.json"),
      JSON.stringify(
        {
          name: "samedir-dts",
          entry: "src/main.ts",
          server: { entry: "src/server.ts", apiPrefix: "/api", wsPrefix: "/rooms" },
        },
        null,
        2,
      ),
    );
    await Bun.write(
      join(sameDirProj, "src/server.ts"),
      `export const srvVal: number = SAME_FOLDER_SERVER_DTS;\n`,
    );
    await Bun.write(
      join(sameDirProj, "src/server.d.ts"),
      `declare const SAME_FOLDER_SERVER_DTS: number;\n`,
    );
    await Bun.write(
      join(sameDirProj, "src/main.d.ts"),
      `declare const SAME_FOLDER_GAME_DTS: number;\n`,
    );
    await succeed("types", sameDirProj);
    expect(
      await Promise.all([
        typeErrors(join(sameDirProj, ".takten/tsconfig.server.json")),
        typeErrors(join(sameDirProj, ".takten/tsconfig.game.json")),
      ]),
    ).toEqual([[], []]);

    const origSameMain = await Bun.file(join(sameDirProj, "src/main.ts")).text();
    await Bun.write(
      join(sameDirProj, "src/main.ts"),
      `${origSameMain}\nexport const leakedSrv = SAME_FOLDER_SERVER_DTS;\n`,
    );
    const sameGameErrs = await typeErrors(join(sameDirProj, ".takten/tsconfig.game.json"));
    expect(
      sameGameErrs.some((line) => line.includes("Cannot find name 'SAME_FOLDER_SERVER_DTS'")),
    ).toBe(true);
    await Bun.write(join(sameDirProj, "src/main.ts"), origSameMain);

    await Bun.write(
      join(sameDirProj, "src/server.ts"),
      `export const leakedGame = SAME_FOLDER_GAME_DTS;\n`,
    );
    const sameServerErrs = await typeErrors(join(sameDirProj, ".takten/tsconfig.server.json"));
    expect(
      sameServerErrs.some((line) => line.includes("Cannot find name 'SAME_FOLDER_GAME_DTS'")),
    ).toBe(true);

    // Server tsconfig and `takten check` STILL reject DOM globals (`document`, `window`) in `src/server/**`
    // even with `src/server/tsconfig.json` trying to enable `DOM`.
    await Bun.write(
      join(project, "src/server/domLeak.ts"),
      `export const leaked = [document.title, window.location.href];\n`,
    );
    const serverDomErrors = await typeErrors(join(project, ".takten/tsconfig.server.json"));
    expect(serverDomErrors.some((line) => line.includes("Cannot find name 'document'"))).toBe(true);
    expect(serverDomErrors.some((line) => line.includes("Cannot find name 'window'"))).toBe(true);
    const domCheckResult = await engine("check", project);
    expect(domCheckResult.code).toBe(1);
    expect(domCheckResult.stdout).toContain("src/server/domLeak.ts");
    await rm(join(project, "src/server/domLeak.ts"));
    await rm(join(project, "src/server/boundaryCheck.ts"));
    await rm(join(project, "src/server/tsconfig.json"));

    // Client `tsconfig.game.json` rejects Bun globals and full Node `process.pid` (both in entry and in `src/game/**`),
    // while `src/server/**` using `process.pid` still passes with custom `exclude: ["dist"]` or `exclude: []`.
    await Bun.write(
      join(project, "src/client/main.ts"),
      `${origClientMain}\nexport const badClient = [Bun.version, process.pid];\n`,
    );
    const clientLeakErrors = await typeErrors(join(project, ".takten/tsconfig.game.json"));
    expect(clientLeakErrors.some((line) => line.includes("Cannot find name 'Bun'"))).toBe(true);
    expect(clientLeakErrors.some((line) => line.includes("Property 'pid' does not exist"))).toBe(
      true,
    );
    await Bun.write(join(project, "src/client/main.ts"), origClientMain);

    const gameFolderProj = join(temp, "tpl-game-folder-exclude-override");
    await succeed("new", gameFolderProj, "--template", "fullstack-rpc");
    await mkdir(join(gameFolderProj, "src/game"), { recursive: true });
    await cp(join(gameFolderProj, "src/client"), join(gameFolderProj, "src/game"), {
      recursive: true,
    });
    await Bun.write(
      join(gameFolderProj, "takten.json"),
      JSON.stringify(
        {
          name: "game-folder-exclude-override",
          entry: "src/game/main.ts",
          server: { entry: "src/server/main.ts", apiPrefix: "/api", wsPrefix: "/rooms" },
        },
        null,
        2,
      ),
    );
    await Bun.write(
      join(gameFolderProj, "tsconfig.json"),
      JSON.stringify(
        {
          extends: "./.takten/tsconfig.json",
          exclude: ["dist"],
        },
        null,
        2,
      ),
    );
    await Bun.write(
      join(gameFolderProj, "src/server/pidOk.ts"),
      `export const serverPid: number = process.pid;\n`,
    );
    await succeed("types", gameFolderProj);
    expect(
      await Promise.all([
        typeErrors(join(gameFolderProj, "tsconfig.json")),
        typeErrors(join(gameFolderProj, ".takten/tsconfig.server.json")),
        typeErrors(join(gameFolderProj, ".takten/tsconfig.game.json")),
      ]),
    ).toEqual([[], [], []]);

    await Bun.write(
      join(gameFolderProj, "src/game/unimportedClientCheck.ts"),
      `export const leakedPid = process.pid;\n`,
    );
    const gameFolderErrors = await typeErrors(join(gameFolderProj, ".takten/tsconfig.game.json"));
    expect(gameFolderErrors.some((line) => line.includes("Property 'pid' does not exist"))).toBe(
      true,
    );

    // 3. Server process fails explicitly on missing, copied `.env.example`, short (< 32B), placeholder, or low-entropy secrets,
    // and exits 0 cleanly on SIGTERM & SIGINT with a valid high-entropy secret.
    const envWithoutSecret: Record<string, string | undefined> = { ...process.env, PORT: "0" };
    delete envWithoutSecret["TICKET_SECRET"];

    // Copy `.env.example` -> `.env` directly: must still fail with exit != 0!
    await cp(join(project, ".env.example"), join(project, ".env"));
    const copiedEnvExampleResult = await finish(
      Bun.spawn([process.execPath, "--no-install", join(project, "src/server/main.ts")], {
        cwd: project,
        env: envWithoutSecret,
        ...PIPES,
      }),
    );
    expect(copiedEnvExampleResult.code).not.toBe(0);
    expect(copiedEnvExampleResult.stderr).toContain("TICKET_SECRET");
    await rm(join(project, ".env"));

    await Promise.all(
      [
        "",
        "too-short-secret-12345",
        "replace-with-at-least-32-random-hex-chars",
        "change-me-change-me-change-me-change-me",
        "dev-secret-dev-secret-dev-secret-9999",
        "00000000000000000000000000000000",
        "abcdefgh".repeat(4),
        "12345678".repeat(4),
        "abcdefghijklmnopqrstuvwxyz012345",
      ].map(async (invalidSecret) => {
        const badProc = Bun.spawn(
          [process.execPath, "--no-install", join(project, "src/server/main.ts")],
          {
            cwd: project,
            env: { ...envWithoutSecret, TICKET_SECRET: invalidSecret },
            ...PIPES,
          },
        );
        const badRes = await finish(badProc);
        expect(badRes.code).not.toBe(0);
        expect(badRes.stderr).toContain("TICKET_SECRET");
      }),
    );

    const validHighEntropySecret =
      "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
    await Promise.all(
      (["SIGTERM", "SIGINT"] as const).map(async (signal) => {
        const serverProc = Bun.spawn(
          [process.execPath, "--no-install", join(project, "src/server/main.ts")],
          {
            cwd: project,
            env: {
              ...envWithoutSecret,
              TICKET_SECRET: validHighEntropySecret,
            },
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        try {
          const reader = serverProc.stdout.getReader();
          const decoder = new TextDecoder();
          let out = "";
          let serverUrl: string | undefined;
          while (!serverUrl) {
            const { done, value } = await reader.read();
            if (done) break;
            out += decoder.decode(value, { stream: true });
            const match = /(http:\/\/127\.0\.0\.1:\d+)/.exec(out);
            if (match?.[1]) serverUrl = match[1];
          }
          reader.releaseLock();
          expect(serverUrl).toBeDefined();
          const health = await fetch(`${serverUrl}/healthz`);
          expect(health.status).toBe(200);

          serverProc.kill(signal);
          const exitCode = await serverProc.exited;
          expect(exitCode).toBe(0);
        } finally {
          if (serverProc.exitCode === null) {
            serverProc.kill("SIGKILL");
            await serverProc.exited;
          }
        }
      }),
    );

    // 4. Cold-clone `.takten/` wipe + `@project/documents` imported in `src/server/api.ts`:
    // `startDevServer` (`takten dev`) materializes `@project/*` before starting `server.entry` and proxies `/api` end-to-end.
    const origServerApi = await Bun.file(join(project, "src/server/api.ts")).text();
    await Bun.write(
      join(project, "src/server/api.ts"),
      `import { documents } from "@project/documents";\nexport const COLD_CLONE_SCENES = Object.keys(documents);\n${origServerApi}`,
    );
    await rm(join(project, ".takten"), { recursive: true, force: true });

    const previousSecret = process.env["TICKET_SECRET"];
    delete process.env["TICKET_SECRET"];
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const host = yield* createHostEffect();
            yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
            yield* host.project.open(project);
            const dev = yield* startDevServer(host, {
              port: 0,
              hostname: "127.0.0.1",
              watchEngine: false,
              onError: (err) => {
                throw err;
              },
            });
            const pingRes = yield* Effect.promise(() => fetch(`${dev.url}/api/ping`));
            expect(pingRes.status).toBe(200);
            expect(pingRes.headers.get("cache-control")).toBe("no-store");
            expect(yield* Effect.promise(() => pingRes.json())).toEqual({
              ok: true,
              service: "fullstack-rpc",
            });

            const saveRes = yield* Effect.promise(() =>
              fetch(`${dev.url}/api/profiles`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ id: "dev-p1", name: "  Grace  ", score: 42 }),
              }),
            );
            expect(saveRes.status).toBe(200);
            expect(yield* Effect.promise(() => saveRes.json())).toEqual({
              id: "dev-p1",
              name: "Grace",
              score: 42,
            });

            const getRes = yield* Effect.promise(() => fetch(`${dev.url}/api/profiles/dev-p1`));
            expect(getRes.status).toBe(200);
            expect(yield* Effect.promise(() => getRes.json())).toEqual({
              id: "dev-p1",
              name: "Grace",
              score: 42,
            });
          }),
        ),
      );
    } finally {
      await Bun.write(join(project, "src/server/api.ts"), origServerApi);
      if (previousSecret !== undefined) process.env["TICKET_SECRET"] = previousSecret;
    }
  });

  test("external standalone repo with local node_modules/{effect,pixi.js} keeps single canonical instances across tsc, bun test, check, and builds", async () => {
    const project = join(temp, "external-standalone-singletons");
    await succeed("new", project, "--template", "blank");

    const canonicalEffect = realpathSync(Bun.resolveSync("effect", import.meta.dir));
    const canonicalEffectRequire = realpathSync(require.resolve("effect"));
    const canonicalEffectPkgJson = realpathSync(
      Bun.resolveSync("effect/package.json", import.meta.dir),
    );
    const canonicalPixi = realpathSync(Bun.resolveSync("pixi.js", import.meta.dir));
    const canonicalEffectDir = realpathSync(dirname(canonicalEffectPkgJson));
    const canonicalPixiDir = realpathSync(
      dirname(Bun.resolveSync("pixi.js/package.json", import.meta.dir)),
    );
    const canonicalEffectVersion = (
      (await Bun.file(canonicalEffectPkgJson).json()) as { readonly version: string }
    ).version;

    // Install independent local copies of `effect` and `pixi.js` inside the external repo,
    // stamping distinct local version strings so any accidental resolution to local `node_modules` is caught.
    await mkdir(join(project, "node_modules"), { recursive: true });
    await cp(canonicalEffectDir, join(project, "node_modules/effect"), { recursive: true });
    await cp(canonicalPixiDir, join(project, "node_modules/pixi.js"), { recursive: true });
    const localEffectManifest = (await Bun.file(
      join(project, "node_modules/effect/package.json"),
    ).json()) as Record<string, unknown>;
    // Strip `exports` on the local shadow `node_modules/effect` and add an unexported internal file
    // so any fallback to local `node_modules/effect` by `tsc` would otherwise succeed!
    const { exports: _droppedExports, ...permissiveLocalManifest } = localEffectManifest;
    await Bun.write(
      join(project, "node_modules/effect/package.json"),
      JSON.stringify({ ...permissiveLocalManifest, version: "0.0.0-local-shadow" }, null, 2),
    );
    await mkdir(join(project, "node_modules/effect/internal"), { recursive: true });
    await Bun.write(
      join(project, "node_modules/effect/internal/shadowPrivate.d.ts"),
      `export declare const shadowLeaked: number;\n`,
    );
    await Bun.write(
      join(project, "node_modules/effect/internal/shadowPrivate.js"),
      `export const shadowLeaked = 42;\n`,
    );
    await Bun.write(
      join(project, "package.json"),
      JSON.stringify({ name: "external-standalone-singletons", type: "module" }, null, 2),
    );

    // Exercise `pixi.js` in project `plugins/` as well (`tsconfig.plugins.json`), plus `effect/package.json`
    // and `effect` types-only ambient subpaths (`MarkdownContent` & `HtmlServerViteDocument`).
    await mkdir(join(project, "plugins"), { recursive: true });
    await Bun.write(
      join(project, "plugins/pixiPluginCheck.ts"),
      `import effectPkg from "effect/package.json";\nimport { Container } from "pixi.js";\nexport const check = [effectPkg.version, Container.name] as const;\n`,
    );
    await Bun.write(
      join(project, "src/effectTypesOnly.d.ts"),
      `import "effect/ui/html/MarkdownContent";\nimport "effect/ui/html/HtmlServerViteDocument";\n`,
    );
    await Bun.write(
      join(project, "src/effectSubpathsCheck.ts"),
      `import effectPkg from "effect/package.json";\nimport type * as DocMod from "virtual:effect/ui/document";\nexport const canonicalVersion: string = effectPkg.version;\nexport type RenderDocFn = typeof DocMod.document;\n`,
    );

    // Reference `pixi.js` from game code too so both `effect` and `pixi.js` are exercised in the bundle graph.
    const mainPath = join(project, "src/main.ts");
    await Bun.write(
      mainPath,
      `import { Container } from "pixi.js";\nexport const _pixiCheck = Container;\n${await Bun.file(mainPath).text()}`,
    );

    await succeed("types", project);
    expect(
      await Promise.all([
        typeErrors(join(project, "tsconfig.json")),
        typeErrors(join(project, ".takten/tsconfig.plugins.json")),
      ]),
    ).toEqual([[], []]);

    // Unexported `effect` internal / barrel index / local-shadow subpaths must be deterministically rejected by tsc
    // without falling back to the project's local `node_modules/effect`.
    await Bun.write(
      join(project, "src/badEffectInternal.ts"),
      `import { shadowLeaked } from "effect/internal/shadowPrivate";\nimport * as InternalCore from "effect/internal/core";\nimport * as BadRootIndex from "effect/index";\nimport * as BadHttpIndex from "effect/http/index";\nexport const bad = [shadowLeaked, InternalCore, BadRootIndex, BadHttpIndex];\n`,
    );
    const badEffectErrors = await typeErrors(join(project, "tsconfig.json"));
    expect(badEffectErrors.some((line) => line.includes("badEffectInternal.ts(1,"))).toBe(true);
    expect(badEffectErrors.some((line) => line.includes("badEffectInternal.ts(2,"))).toBe(true);
    expect(badEffectErrors.some((line) => line.includes("badEffectInternal.ts(3,"))).toBe(true);
    expect(badEffectErrors.some((line) => line.includes("badEffectInternal.ts(4,"))).toBe(true);
    await rm(join(project, "src/badEffectInternal.ts"));

    const singletonTest = `import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { Assets, assetsPlugin } from "@takten/assets";
import { AppBuildError, buildApp, createApp } from "@takten/core";
import { Platform } from "@takten/platform";
import { headlessPlatform } from "@takten/platform/headless";
import { DEFAULT_LAYERS, registerRenderComponents } from "@takten/render";
import { PixiRender, type PixiPlatform } from "@takten/render-pixi";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { Effect, Exit, Layer, Schema, Context } from "effect";
import effectPkg from "effect/package.json";
import { Container as esmContainer, DOMAdapter } from "pixi.js";

const cjsRequire = createRequire(import.meta.url);
const { Container: cjsContainer } = require("pixi.js") as typeof import("pixi.js");
const { Container: createReqContainer } = cjsRequire("pixi.js") as typeof import("pixi.js");

test("single canonical effect and pixi.js (strict === across ESM, CJS, and @takten/render-pixi)", async () => {
  expect(realpathSync(require.resolve("effect"))).toBe(${JSON.stringify(canonicalEffectRequire)});
  expect(realpathSync(Bun.resolveSync("effect", import.meta.dir))).toBe(${JSON.stringify(canonicalEffect)});
  expect(realpathSync(require.resolve("effect/package.json"))).toBe(${JSON.stringify(canonicalEffectPkgJson)});
  expect(effectPkg.version).toBe(${JSON.stringify(canonicalEffectVersion)});

  expect(realpathSync(require.resolve("pixi.js"))).toBe(${JSON.stringify(canonicalPixi)});
  expect(realpathSync(Bun.resolveSync("pixi.js", import.meta.dir))).toBe(${JSON.stringify(canonicalPixi)});
  expect(esmContainer).toBe(cjsContainer);
  expect(esmContainer).toBe(createReqContainer);

  // Verify strict reference identity against the Container class instantiated inside @takten/render-pixi.
  const prevAdapter = DOMAdapter.get();
  DOMAdapter.set({
    ...prevAdapter,
    createCanvas: () => ({ getContext: () => null }) as unknown as HTMLCanvasElement,
  });
  let renderPixiLayer: unknown;
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* Platform;
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use({ name: "render-comp", build(b) { registerRenderComponents(b); } }),
          );
          const pixiPlatform: PixiPlatform = Object.assign(Object.create(base) as PixiPlatform, {
            webGPU: {
              gpu: {} as GPU,
              createContext: () => ({}) as GPUCanvasContext,
              replaceCanvas() {},
            },
          });
          const render = yield* PixiRender.make(
            app,
            app.get(Assets),
            pixiPlatform,
            DEFAULT_LAYERS,
            { backend: "webgpu" },
            async () => ({
              renderer: {
                name: "webgpu",
                runners: { contextChange: { add() {} } },
                filter: {},
                resize() {},
                destroy() {},
              } as never,
              backend: "webgpu",
              readsAstc: false,
              compile: async () => {},
              device: { lost: new Promise(() => {}), destroy() {} } as unknown as GPUDevice,
            }),
          );
          render.addSync((ctx) => {
            renderPixiLayer = ctx.layers[0];
            return { update() {}, dispose() {} };
          });
        }).pipe(Effect.provide(headlessPlatform())),
      ),
    );
  } finally {
    DOMAdapter.set(prevAdapter);
  }
  expect(renderPixiLayer).toBeInstanceOf(esmContainer);
  expect(renderPixiLayer).toBeInstanceOf(cjsContainer);
  expect((renderPixiLayer as object).constructor).toBe(esmContainer);
  expect((renderPixiLayer as object).constructor).toBe(cjsContainer);

  // Schema.TaggedError instanceof across external test and @takten/core
  class DummyBackend extends Context.Service<DummyBackend, { readonly ok: true }>()(
    "@test/DummyBackend",
  ) {}
  const badBuilder = createApp({ rollback: true }).use({
    name: "non-rollback",
    build(b) {
      b.provide(DummyBackend, {
        backend: "dummy",
        capabilities: { deterministic: false, rollback: false },
        layer: Layer.succeed(DummyBackend, { ok: true }),
      });
    },
  });
  const exit = await Effect.runPromiseExit(
    Effect.scoped(buildApp(badBuilder)).pipe(Effect.provide(headlessPlatform())),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    const reason = exit.cause.reasons[0];
    expect(reason?._tag).toBe("Fail");
    if (reason?._tag === "Fail") {
      expect(reason.error).toBeInstanceOf(AppBuildError);
      expect(Schema.is(AppBuildError)(reason.error)).toBe(true);
    }
  }

  // Context.Service + Layer identity across external test and @takten/platform
  const platformName = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const platform = yield* Platform;
        return platform.name;
      }).pipe(Effect.provide(headlessPlatform())),
    ),
  );
  expect(platformName).toBe("headless");
});
`;
    await Bun.write(join(project, "src/main.test.ts"), singletonTest);
    const [testRes, checkRes] = await Promise.all([
      bunTest(project),
      engine("check", project),
      succeed("build", project, "--target", "web"),
      succeed("build", project, "--target", "wechat"),
    ]);
    expect(testRes).toMatchObject({ code: 0 });
    expect(checkRes.code).toBe(0);

    const loaded = await loadProject(project);
    for (const target of ["web", "wechat"] as const) {
      const bundled = await bundleCode(
        loaded,
        target,
        gameEntry(loaded, target, { files: {}, regions: {} }),
      );
      const effectEntries = bundled.inputs
        .filter((file) => /[/\\]effect[/\\]dist[/\\]index\.js$/.test(file))
        .map((file) => realpathSync(file));
      const pixiEntries = bundled.inputs
        .filter((file) => /[/\\]pixi\.js[/\\]lib[/\\]index\.m?js$/.test(file))
        .map((file) => realpathSync(file));
      expect([...new Set(effectEntries)]).toEqual([canonicalEffect]);
      expect([...new Set(pixiEntries)]).toEqual([canonicalPixi]);
    }
  });

  test("takten types and takten check generate .takten/takten.schema.json idempotently and update when plugins change", async () => {
    const project = await newProject("takten-schema-cli");
    await Bun.write(
      join(project, "plugins/custom.ts"),
      `import { Layer, Schema } from "effect";
import { definePlugin } from "@takten/tools-host";

export default definePlugin({
  name: "cli-custom",
  Config: Schema.Struct({
    retries: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
  layer: () => Layer.empty,
});
`,
    );
    await configure(project, {
      $schema: "./.takten/takten.schema.json",
      plugins: [{ use: "./plugins/custom.ts", config: { retries: 3 } }],
    });

    const schemaPath = join(project, ".takten/takten.schema.json");
    const sceneSchemaPath = join(project, ".takten/scene.schema.json");
    const prefabSchemaPath = join(project, ".takten/prefab.schema.json");
    await rm(schemaPath, { force: true });

    // 1. Cold start via `takten types` generates `.takten/takten.schema.json` + scene/prefab schemas.
    await succeed("types", project);
    expect(existsSync(schemaPath)).toBe(true);
    expect(existsSync(sceneSchemaPath)).toBe(true);
    expect(existsSync(prefabSchemaPath)).toBe(true);
    const schemaV1Text = await Bun.file(schemaPath).text();
    const schemaV1 = JSON.parse(schemaV1Text) as {
      readonly $schema?: string;
      readonly properties?: Record<string, Record<string, unknown>>;
    };
    expect(schemaV1.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    const oneOfV1 =
      (
        schemaV1.properties?.plugins?.items as
          { readonly oneOf?: readonly Record<string, unknown>[] } | undefined
      )?.oneOf ?? [];
    expect(
      oneOfV1.some(
        (b) =>
          (b.properties as Record<string, Record<string, unknown>>)?.use?.const ===
          "./plugins/custom.ts",
      ),
    ).toBe(true);

    // 2. Repeating `takten types` and running `takten check` preserves bytes and mtime when unchanged.
    const statAfterTypes1 = statSync(schemaPath, { bigint: true });
    await Bun.sleep(20);
    await succeed("types", project);
    expect(statSync(schemaPath, { bigint: true }).mtimeNs).toBe(statAfterTypes1.mtimeNs);

    await Bun.sleep(20);
    await succeed("check", project);
    expect(statSync(schemaPath, { bigint: true }).mtimeNs).toBe(statAfterTypes1.mtimeNs);
    expect(await Bun.file(schemaPath).text()).toBe(schemaV1Text);

    // 3. Removing `.takten` and running `takten check` on a clean checkout regenerates `.takten/takten.schema.json`.
    await rm(join(project, ".takten"), { recursive: true, force: true });
    await succeed("check", project);
    expect(existsSync(schemaPath)).toBe(true);
    expect(existsSync(sceneSchemaPath)).toBe(true);
    expect(existsSync(prefabSchemaPath)).toBe(true);
    expect(await Bun.file(schemaPath).text()).toBe(schemaV1Text);

    // 4. Updating plugin Config and takten.json refreshes `.takten/takten.schema.json` via `takten check`.
    await Bun.write(
      join(project, "plugins/custom.ts"),
      `import { Layer, Schema } from "effect";
import { definePlugin } from "@takten/tools-host";

export default definePlugin({
  name: "cli-custom",
  Config: Schema.Struct({
    retries: Schema.Int.check(Schema.isGreaterThan(0)),
    label: Schema.String,
  }),
  layer: () => Layer.empty,
});
`,
    );
    await configure(project, {
      $schema: "./.takten/takten.schema.json",
      plugins: [{ use: "./plugins/custom.ts", config: { retries: 3, label: "ok" } }],
    });
    await succeed("check", project);
    const schemaV2Text = await Bun.file(schemaPath).text();
    expect(schemaV2Text).not.toBe(schemaV1Text);
    const schemaV2 = JSON.parse(schemaV2Text) as {
      readonly properties?: Record<string, Record<string, unknown>>;
    };
    const oneOfV2 =
      (
        schemaV2.properties?.plugins?.items as
          { readonly oneOf?: readonly Record<string, unknown>[] } | undefined
      )?.oneOf ?? [];
    const customBranchV2 = oneOfV2.find(
      (b) =>
        (b.properties as Record<string, Record<string, unknown>>)?.use?.const ===
        "./plugins/custom.ts",
    );
    const customPropsV2 = (
      customBranchV2?.properties as Record<string, Record<string, Record<string, unknown>>>
    )?.config?.properties;
    expect(customPropsV2?.label).toBeDefined();
  });
});
