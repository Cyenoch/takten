import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Problem } from "@takten/tools-host";
import { Schema } from "effect";

import { answerSchema } from "../src/answer";

import { cliIn, configure, connectAgent, SCENE } from "./testbed";

setDefaultTimeout(60_000);

/** Outside the repository: nothing may depend on its node_modules. */
let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-cli-test-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const { engine, succeed, newProject } = cliIn(() => temp);

describe("--json", () => {
  const json = async (...args: string[]) => {
    const { stdout, code } = await engine(...args, "--json");
    return { code, ...Schema.decodeUnknownSync(answerSchema)(JSON.parse(stdout)) };
  };
  const errors = ({ problems }: { problems: readonly Problem[] }) =>
    problems.filter(({ severity }) => severity === "error");
  const replaceIn = async (file: string, from: string, to: string) => {
    const text = await Bun.file(file).text();
    expect(text).toContain(from);
    await Bun.write(file, text.replace(from, to));
  };

  test("check accepts a clean project", async () => {
    const good = await json("check", await newProject("clean"));
    expect(errors(good)).toEqual([]);
    expect(good).toMatchObject({ ok: true, code: 0 });
  });

  test("check reports wrong types, scenes and sizes in one run, each with its place", async () => {
    const project = await newProject("check");
    const scene = join(project, SCENE);
    const main = join(project, "src/main.ts");
    await replaceIn(
      main,
      "const SPEED = 240;",
      "const SPEED = 240;\nexport const wrong: string = SPEED;",
    );
    const line =
      (await Bun.file(main).text()).split("\n").findIndex((l) => l.includes("wrong")) + 1;
    await replaceIn(scene, "player.png", "nope.png");
    await Bun.write(
      join(project, "assets/big.bin"),
      crypto.getRandomValues(new Uint8Array(60_000)),
    );
    await configure(project, { targets: { wechat: { appid: "wx1", limits: { main: 50_000 } } } });
    // As in a fresh clone.
    await rm(join(project, ".takten"), { recursive: true });
    const size = { code: "sizes", target: "wechat", file: "assets/big.bin" };
    const type = { code: "types", file: "src/main.ts", line, column: 14 };
    const bad = await json("check", project);
    expect(bad).toMatchObject({ ok: false, code: 1 });
    expect(errors(bad)).toMatchObject([
      { code: "scene-assets", target: "web", file: SCENE, entity: "player" },
      { code: "scene-assets", target: "wechat", file: SCENE, entity: "player" },
      size,
      type,
    ]);

    // One that cannot even be compiled does not hide the others.
    await replaceIn(scene, `"Player"`, `"Playr"`);
    await rm(join(project, ".takten"), { recursive: true });
    expect(errors(await json("check", project))).toMatchObject([
      { code: "document", file: SCENE, path: "/entities/player/Playr", entity: "player" },
      size,
      type,
    ]);
  });

  test("check refuses a command whose format the project does not list, as the editor and agents do", async () => {
    const project = await newProject("check-commands");
    const authoring = join(project, "src/authoring.ts");
    await replaceIn(
      authoring,
      ".use(scene, transform, sprite, game)",
      ".use(scene, transform, sprite, tilemap, game)",
    );
    await Bun.write(
      authoring,
      `import { authoring as tilemap, createMapCommand } from "@takten/tilemap/authoring";
${await Bun.file(authoring).text()}
export const commands = [createMapCommand];
`,
    );
    const result = await json("check", project);
    expect(result).toMatchObject({ ok: false, code: 1 });
    expect(errors(result)).toContainEqual(
      expect.objectContaining({
        file: "src/authoring.ts",
        message:
          'tilemap.createMap needs the formats ".tilemap.json" in `dataKinds`; missing: ".tilemap.json"',
      }),
    );
  });

  test("check plays the recordings of the project", async () => {
    const project = await newProject("check-recordings");
    const recording = join(project, "recordings/still.rec");
    const run = await json("run", project, "--steps", "20", "--seed", "3", "--record", recording);
    expect(run).toMatchObject({ ok: true, code: 0, result: { steps: 20 } });
    expect((await json("check", project)).ok).toBe(true);
    expect(await json("replay", recording, project)).toMatchObject({
      ok: true,
      result: { diverged: false },
    });

    await replaceIn(join(project, "src/main.ts"), "transform.x += ", "transform.x += 1 + ");
    const found = { code: "recording", file: "recordings/still.rec" };
    expect(errors(await json("check", project))).toMatchObject([found]);
    expect(await json("replay", recording, project)).toMatchObject({
      ok: false,
      code: 1,
      problems: [{ code: "recording" }],
      result: { diverged: true },
    });
  });

  test("build says what it wrote, or what is wrong, and a wrong command line is told apart", async () => {
    const project = await newProject("json-build");
    const built = await json("build", project, "--target", "wechat");
    expect(built).toMatchObject({
      ok: true,
      code: 0,
      problems: [
        { severity: "warning", code: "appid", file: "takten.json", fix: expect.any(String) },
      ],
      result: { target: "wechat", dir: join(project, "dist/wechat") },
    });

    await replaceIn(join(project, "src/main.ts"), "const SPEED = 240;", "const SPEED = ;");
    expect(await json("build", project, "--target", "web")).toMatchObject({
      ok: false,
      code: 1,
      problems: [{ code: "bundle", file: "src/main.ts", line: expect.any(Number) }],
    });
    await Bun.write(join(project, "takten.json"), `{"name":"x","orientation":"up"}`);
    expect(await json("run", project, "--steps", "1")).toMatchObject({
      code: 1,
      problems: [{ code: "project", file: "takten.json", path: "/orientation" }],
    });
    expect(await json("run", project)).toMatchObject({ code: 2, problems: [{ code: "usage" }] });
  });
});

test("takten audit: reports only the assets nothing refers to", async () => {
  const project = await newProject("audit");
  await Bun.write(join(project, "assets/ui/icon.png"), "x");
  await Bun.write(join(project, "assets/unused.png"), "x");
  await Bun.write(join(project, "assets/menu.json"), JSON.stringify({ icon: "ui/icon.png" }));
  await Bun.write(join(project, "src/menu.ts"), `export const menu = "menu.json";`);
  const findings = await succeed("audit", project);
  const unreferenced = findings
    .split("\n")
    .filter((line) => line.includes("[unreferenced-assets]"));
  expect(unreferenced).toHaveLength(1);
  expect(unreferenced[0]).toContain("assets/unused.png");
});

test("CLI and MCP check agree on hot reads and DOM overlays before and after a canvas edit", async () => {
  const project = await newProject("hot-paths");
  await configure(project, { startScreen: { use: "./src/loading" } });
  await Bun.write(
    join(project, "src/loading.ts"),
    `import type { StartScreen } from "@takten/platform";
export const startScreen: StartScreen = () => {
  const panel = document.body.appendChild(document.createElement("div"));
  return (state) => { panel.textContent = state.status; };
};`,
  );
  const file = join(project, "src/main.ts");
  const hud = join(project, "src/hud.tsx");
  await Bun.write(
    hud,
    `export function Hud() {
  const button = document.createElement("button");
  button.textContent = "Play";
  document.body.appendChild(button);
}`,
  );
  const template = await Bun.file(file).text();
  const source = [
    'import {createApp as configureProbe} from "@takten/core";',
    'import {Transform2D as Position} from "@takten/transform";',
    'import type {World as GameWorld, EntityId as Id} from "@takten/ecs";',
    "function xOf(w:GameWorld,id:Id) {return w.get(id, Position).x;}",
    "export const inspect=(w:GameWorld,id:Id)=>{const held=w.get(id,Position);return ()=>held.x;};",
    'export const probe=()=>configureProbe().system("update","probe",({world})=>()=>{xOf(world,world.spawn());}).frame("paint",({world})=>()=>{world.get(world.spawn(),Position).y;});',
    'export { Hud } from "./hud";',
    template,
  ].join("\n");
  await Bun.write(file, source);
  const reports = (result: { ok: boolean; problems: Problem[] }) => {
    expect(result.ok).toBeTrue();
    return result.problems.filter(
      (problem) => problem.code === "allocating-world-get" || problem.code === "dom-game-ui",
    );
  };
  const cli = async () => reports(JSON.parse(await succeed("check", project, "--json")));
  const before = await cli();
  expect(
    before
      .filter((p) => p.code === "allocating-world-get")
      .map((p) => p.line)
      .sort(),
  ).toEqual([4, 6]);
  const overlays = before.filter((p) => p.code === "dom-game-ui");
  expect(overlays).toMatchObject([
    { severity: "warning", file: "src/hud.tsx", line: 4, column: 3 },
  ]);
  expect(overlays[0]!.message).toContain("Mini Games");
  expect(overlays[0]!.fix).toContain("Box from @takten/ui");
  expect(overlays[0]!.fix).toContain("Button from @takten/ui-kit");
  expect(overlays[0]!.fix).toContain("ui.guide");
  expect(overlays[0]!.fix).toContain("takten docs");
  expect(overlays[0]!.fix).toContain(".takten/docs/game-ui.md");
  const { client, json } = await connectAgent(project);
  try {
    expect(reports(await json("check"))).toEqual(before);
    await Bun.write(
      hud,
      `import { Box } from "@takten/ui";
import { Button } from "@takten/ui-kit";
export const Hud = () => <Box><Button>Play</Button></Box>;`,
    );
    await Bun.write(
      file,
      source
        .replace("w.get(id, Position).x", 'w.getField(id,Position,"x")')
        .replace(
          "world.get(world.spawn(),Position).y",
          'world.getField(world.spawn(),Position,"y")',
        ),
    );
    expect(await cli()).toEqual([]);
    expect(reports(await json("check"))).toEqual([]);
  } finally {
    await client.close();
  }
});
