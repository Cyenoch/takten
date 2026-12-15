import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Problem } from "@takten/tools-host";
import { Schema } from "effect";

import { answerSchema } from "../src/answer";

import { cliIn, configure, SCENE } from "./testbed";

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

  test.concurrent(
    "check reports wrong types, scenes and sizes in one run, each with its place",
    async () => {
      const project = await newProject("check");
      const scene = join(project, SCENE);
      const main = join(project, "src/main.ts");
      const good = await json("check", project);
      expect(errors(good)).toEqual([]);
      expect(good).toMatchObject({ ok: true, code: 0 });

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
    },
  );

  test.concurrent(
    "check refuses a command whose format the project does not list, as the editor and agents do",
    async () => {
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
    },
  );

  test.concurrent("check plays the recordings of the project", async () => {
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

  test.concurrent(
    "build says what it wrote, or what is wrong, and a wrong command line is told apart",
    async () => {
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
    },
  );
});

test.concurrent("takten audit: reports only the assets nothing refers to", async () => {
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
