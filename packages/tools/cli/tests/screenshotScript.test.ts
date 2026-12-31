import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";

import { cliIn, configure, runProjectTests, typeErrors } from "./testbed";

setDefaultTimeout(60_000);

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "takten-cli-screenshot-script-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const { engine, succeed, newProject } = cliIn(() => temp);

async function centerRgb(pngPath: string): Promise<[number, number, number]> {
  const { data, info } = await sharp(pngPath)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const cx = Math.floor(info.width / 2);
  const cy = Math.floor(info.height / 2);
  const at = (cy * info.width + cx) * info.channels;
  return [data[at] ?? 0, data[at + 1] ?? 0, data[at + 2] ?? 0];
}

test("consuming project imports defineScreenshotScenario, PlayedGame, and openPlayHost via @takten/build/play with full types", async () => {
  const project = await newProject("play-export");
  await succeed("types", project);

  await Bun.write(
    join(project, "src/play.test.ts"),
    `import { expect, test } from "bun:test";
import {
  defineScreenshotScenario,
  openPlayHost,
  PlayedGame,
  type PlayInput,
  type PlayState,
} from "@takten/build/play";
import { Effect } from "effect";

const scenario = defineScreenshotScenario(async (game) => {
  await game.waitForScene("main");
  const input: PlayInput = { actions: { "move.right": true } };
  const moved: PlayState = await game.frames(input, 0);
  expect(moved.step).toBe(0);
  await game.waitUntil(
    async (g) => {
      const entities = await g.entities({ components: ["Transform2D"], limit: 10 });
      return (entities.entities[0]?.components.Transform2D as { x: number } | undefined)?.x! > 50;
    },
    { maxSteps: 60, label: "player moves right" },
  );
  await game.shot("play-export-shot.png");
});

test("PlayedGame drives input, waits conditionally, and captures PNG via @takten/build/play", async () => {
  const out = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* openPlayHost(import.meta.dir);
        const { game, state } = yield* PlayedGame.open(host, {
          width: 320,
          height: 180,
          outDir: import.meta.dir,
        });
        expect(state.step).toBe(0);
        yield* Effect.tryPromise(() => scenario(game));
        return yield* Effect.tryPromise(() => game.picture());
      }),
    ),
  );
  expect(out.byteLength).toBeGreaterThan(100);
});
`,
  );

  expect(await typeErrors(join(project, "tsconfig.json"))).toEqual([]);
  const result = await runProjectTests(project, "src/play.test.ts");
  expect(result.code, result.stderr).toBe(0);

  // Client shipping code must still reject importing @takten/build/play.
  await Bun.write(
    join(project, "src/leak.ts"),
    `import { PlayedGame } from "@takten/build/play";\nexport const leaked = PlayedGame;\n`,
  );
  await Bun.write(
    join(project, "src/main.ts"),
    `export * from "./leak";\n${await Bun.file(join(project, "src/main.ts")).text()}`,
  );
  const buildResult = await engine("build", project, "--target", "web");
  expect(buildResult.code).toBe(1);
  expect(buildResult.stderr + buildResult.stdout).toContain("@takten/build/play");
});

test("takten screenshot <script.ts> drives UI, waits conditionally with waitForText/waitForFocus/waitForScene/waitUntil, and captures contained shots", async () => {
  const project = await newProject("screenshot-ts-driver");
  await configure(project, { targets: { web: { fit: "contain" } } });
  const mainPath = join(project, "src/main.ts");
  const origMain = await Bun.file(mainPath).text();

  // Add a second scene (`scenes/arena.scene`) and a blue title overlay whose button transitions after 2 frames
  // so conditional waits observe UI appearance, focus state, scene transition, and gameplay movement.
  await Bun.write(
    join(project, "scenes/arena.scene"),
    await Bun.file(join(project, "scenes/main.scene")).text(),
  );

  await Bun.write(
    join(project, "src/TitleOverlay.tsx"),
    `import { Box, Show, signal, Text } from "@takten/ui";

export const overlayReady = signal(false);
export const started = signal(false);
const release = signal("");

export function TitleOverlay() {
  return (
    <Show when={() => !started()}>
      <Box
        width="100%"
        height="100%"
        background="#1040c0"
        exit={false}
      >
        <Show when={() => overlayReady()}>
          <Box
            width={96}
            height={80}
            background="#1040c0"
            focusId="start-btn"
            autoFocus={true}
            role="button"
            label="Play"
            onPointerUp={({ x, y }) => release.set(x + "," + y)}
            onPress={() => {
              started.set(true);
            }}
          >
            <Text>Play</Text>
            <Text>{release}</Text>
          </Box>
        </Show>
      </Box>
    </Show>
  );
}
`,
  );

  await Bun.write(
    mainPath,
    origMain
      .replace(
        'import { pixiRender } from "@takten/render-pixi";',
        'import { pixiRender, pixiText, pixiUi } from "@takten/render-pixi";',
      )
      .replace(
        'import { Effect } from "effect";',
        'import { Effect } from "effect";\nimport { requestScene } from "@takten/scene/runtime";\nimport { textPlugin } from "@takten/text";\nimport { UiApi, uiPlugin } from "@takten/ui";\nimport { overlayReady, started, TitleOverlay } from "./TitleOverlay";',
      )
      .replace(
        "const platform = yield* Platform;\n    return createApp({ maxEntities: 1024, ...options })",
        `const platform = yield* Platform;
    const headless = platform.name === "headless";
    const ui = uiPlugin({ platform });
    const app = createApp({ maxEntities: 1024, ...options })`,
      )
      .replace(
        '.use(inputPlugin(actions, platform.input))\n      .use(platform.name === "headless" ? headlessRender({ platform }) : pixiRender())',
        `.use(headless ? headlessRender({ platform }) : pixiRender())
      .use(textPlugin(headless ? {} : { platform }))
      .use(ui)
      .use(inputPlugin(actions, ui.input))`,
      )
      .replace(
        ".use(playerPlugin);",
        `.use(playerPlugin)
      .use({
        name: "title-overlay",
        requires: ["ui"],
        build(b) {
          let enteredArena = false;
          b.startup((mountedApp) => {
            mountedApp.get(UiApi).mount(() => TitleOverlay());
          });
          b.system("update", "title-overlay.flow", (app) => () => {
            if (app.stepIndex >= 2 && !overlayReady()) {
              overlayReady.set(true);
            }
            if (started() && !enteredArena) {
              enteredArena = true;
              requestScene(app.world, "scenes/arena.scene");
            }
          });
        },
      });
    if (!headless) app.use(pixiText()).use(pixiUi());
    return app;`,
      ),
  );

  const shotDir = join(temp, "shots");
  await mkdir(shotDir, { recursive: true });
  const scriptPath = join(shotDir, "demo.ts");
  await Bun.write(
    scriptPath,
    `import { defineScreenshotScenario } from "@takten/build/play";

export default defineScreenshotScenario(async (game) => {
  await game.waitForText("Play", { maxSteps: 20, label: "Play button text" });
  await game.waitForFocus("start-btn", { maxSteps: 10, label: "Start button auto-focus" });
  await game.shot("title.png");

  // Play occupies the top-left 96x80 of the canvas. (40, 40) is in a bar in either window.
  await game.frames({ pointer: [{ type: "click", x: 40, y: 40 }] }, 2);
  await game.waitForText("Play", { maxSteps: 0 });
  if (game.size.width === 640) {
    // A drag into the top bar must still deliver the release to Play, without activating it.
    await game.frames({ pointer: [{ type: "down", x: 40, y: 100 }] }, 1);
    await game.frames({ pointer: [
      { type: "move", x: 40, y: 30, buttons: 1 },
      { type: "up", x: 40, y: 30 },
    ] }, 1);
    await game.waitForText("40,-30", { maxSteps: 0 });
    await game.uiClick({ focusId: "start-btn" });
  } else {
    await game.frames({ tap: { x: 115, y: 40 } }, 2);
  }
  await game.waitForScene("arena", { maxSteps: 20, label: "arena scene transition" });
  await game.shot("entered-arena.png");

  await game.frames({ keyEvents: [{ type: "keydown", code: "KeyD" }] }, 0);
  await game.waitUntil(
    async (g) => {
      const seen = await g.entities({ components: ["Transform2D"], limit: 5 });
      const x = (seen.entities[0]?.components.Transform2D as { x: number } | undefined)?.x;
      return x !== undefined && x >= 120;
    },
    { maxSteps: 180, stepFrames: 5, label: "player moves off center" },
  );
  await game.shot("nested/moved.png");
});
`,
  );

  // Run directly with positional script path: `takten screenshot ./shots/demo.ts --project <dir> --out-dir <shotDir>`
  const outText = await succeed(
    "screenshot",
    scriptPath,
    "--project",
    project,
    "--out-dir",
    shotDir,
    "--size",
    "640x480",
  );

  const titleShot = join(shotDir, "title.png");
  const arenaShot = join(shotDir, "entered-arena.png");
  const movedShot = join(shotDir, "nested/moved.png");
  expect(outText).toContain(titleShot);
  expect(outText).toContain(arenaShot);
  expect(outText).toContain(movedShot);

  // Title overlay is blue (low red, high blue).
  const [tR, tG, tB] = await centerRgb(titleShot);
  expect([tR < 60, tG < 100, tB > 150]).toEqual([true, true, true]);

  // After clicking Play & transitioning to arena: yellow player sprite at screen center.
  const [eR, eG, eB] = await centerRgb(arenaShot);
  expect([eR > 200, eG > 150, eB < 100]).toEqual([true, true, true]);

  // After holding KeyD until player x >= 120: player moved off center, leaving black center.
  expect(await centerRgb(movedShot)).toEqual([0, 0, 0]);

  // Also verify `--script <path>` + `--out <final.png>` captures both scenario shots and final PNG.
  const finalOut = join(shotDir, "final-with-script-flag.png");
  const flagOutText = await succeed(
    "screenshot",
    project,
    "--script",
    scriptPath,
    "--out",
    finalOut,
    "--size",
    "844x390",
  );
  expect(flagOutText).toContain(titleShot);
  expect(flagOutText).toContain(finalOut);
  expect(await centerRgb(finalOut)).toEqual([0, 0, 0]);
});

test("takten screenshot rejects missing and non-module scripts as usage errors", async () => {
  const project = await newProject("screenshot-invalid");
  const out = join(project, "invalid.png");

  // Missing scenario script exits with usage code 2.
  const missing = await engine(
    "screenshot",
    join(temp, "does-not-exist.ts"),
    "--project",
    project,
    "--out",
    out,
  );
  expect(missing.code).toBe(2);

  // Legacy JSON input file is rejected as non-module scenario (exit 2).
  const legacyJson = join(temp, "legacy.json");
  await Bun.write(legacyJson, JSON.stringify({ steps: [{ type: "wait", frames: 1 }] }));
  const jsonRun = await engine("screenshot", project, "--script", legacyJson, "--out", out);
  expect(jsonRun.code).toBe(2);
  expect(existsSync(out)).toBe(false);
});

for (const [label, shotPath] of [
  ["parent-escape", () => "../outside-shots/pwn.png"],
  ["abs-escape", (outsideDir: string) => join(outsideDir, "pwn.png")],
  ["nul-byte", () => "bad\0.png"],
  ["symlink-escape", () => "escape-link/pwn.png"],
] as const) {
  test(`takten screenshot rejects ${label} in game.shot()`, async () => {
    const project = await newProject(label);
    const containedDir = join(project, "contained-shots");
    const outsideDir = join(project, "outside-shots");
    await mkdir(containedDir);
    await mkdir(outsideDir);
    if (label === "symlink-escape") await symlink(outsideDir, join(containedDir, "escape-link"));
    const out = join(containedDir, "never-written.png");
    const scriptFile = join(temp, `${label}.ts`);
    await Bun.write(
      scriptFile,
      `import { defineScreenshotScenario } from "@takten/build/play";
export default defineScreenshotScenario(async (game) => {
  await game.shot(${JSON.stringify(shotPath(outsideDir))});
});
`,
    );
    const res = await engine("screenshot", project, "--script", scriptFile, "--out", out);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("screenshot.out");
    expect(existsSync(out)).toBe(false);
    expect(existsSync(join(outsideDir, "pwn.png"))).toBe(false);
  });
}

test("takten screenshot reports the label and step budget on a missed wait", async () => {
  const project = await newProject("screenshot-timeout");
  const out = join(project, "timeout.png");
  const timeoutScript = join(temp, "timeout-scenario.ts");
  await Bun.write(
    timeoutScript,
    `import { defineScreenshotScenario } from "@takten/build/play";
export default defineScreenshotScenario(async (game) => {
  await game.waitForText("NeverAppears", { maxSteps: 4, label: "missing victory banner" });
});
`,
  );
  const timedOut = await engine("screenshot", project, "--script", timeoutScript, "--out", out);
  expect(timedOut.code).toBe(1);
  expect(timedOut.stderr).toContain("missing victory banner");
  expect(timedOut.stderr).toContain("maxSteps=4");
  expect(existsSync(out)).toBe(false);
});

test("takten screenshot rejects --step before the end of the scenario", async () => {
  const project = await newProject("screenshot-step");
  const out = join(project, "step.png");
  const stepScript = join(temp, "step-scenario.ts");
  await Bun.write(
    stepScript,
    `export async function run(game: { frames(input: object, n: number): Promise<unknown> }) {
  await game.frames({}, 10);
}
`,
  );
  const badStep = await engine(
    "screenshot",
    project,
    "--script",
    stepScript,
    "--step",
    "5",
    "--out",
    out,
  );
  expect(badStep.code).toBe(2);
  expect(badStep.stderr).toContain("--step (5) is earlier than step 10");
  expect(existsSync(out)).toBe(false);
});
