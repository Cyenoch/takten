import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { splitGlobPatterns } from "../src/answer";
import { cliIn, configure } from "./testbed";

setDefaultTimeout(60_000);

const REPO_ROOT = resolve(import.meta.dir, "../../../..");
const CLI_PKG_DIR = resolve(import.meta.dir, "..");

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "takten-cli-dx-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const { engine, succeed, newProject } = cliIn(() => temp);

test("workspace root node_modules/.bin/takten executes cleanly", async () => {
  const binPath = join(REPO_ROOT, "node_modules/.bin/takten");
  expect(existsSync(binPath)).toBe(true);
  const proc = Bun.spawn([binPath, "--version"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect([code, stderr]).toEqual([0, ""]);
  expect(stdout.trim()).toContain("takten");
});

test("consuming project linking @takten/cli gets working node_modules/.bin/takten", async () => {
  const consumer = join(temp, "linked-consumer");
  await Bun.write(
    join(consumer, "package.json"),
    JSON.stringify(
      {
        name: "linked-consumer",
        private: true,
        devDependencies: {
          "@takten/cli": `link:${CLI_PKG_DIR}`,
        },
      },
      null,
      2,
    ),
  );
  const install = Bun.spawn(["bun", "install"], {
    cwd: consumer,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await install.exited).toBe(0);

  const binPath = join(consumer, "node_modules/.bin/takten");
  expect(existsSync(binPath)).toBe(true);

  const runBin = async (...args: string[]) => {
    const proc = Bun.spawn([binPath, ...args], {
      cwd: consumer,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  };

  expect((await runBin("new", "game-app")).code).toBe(0);
  expect((await runBin("types", "game-app")).code).toBe(0);
  expect((await runBin("types", "game-app", "--check")).code).toBe(0);
  expect((await runBin("check", "game-app")).code).toBe(0);
});

test("takten types --check and takten check --frozen catch stale inputs before tsc", async () => {
  const project = await newProject("stale-cli-check");
  await succeed("types", project);

  const freshCheck = await engine("types", project, "--check", "--json");
  expect(freshCheck.code).toBe(0);
  expect(JSON.parse(freshCheck.stdout)).toMatchObject({
    ok: true,
    result: { fresh: true, staleInputs: [] },
  });

  // Edit a scene so `.takten/` goes stale
  await Bun.write(
    join(project, "scenes/main.scene"),
    JSON.stringify({ entities: { hero: { Transform2D: { x: 10 } } } }),
  );

  const staleTypesCheck = await engine("types", project, "--check");
  expect(staleTypesCheck.code).toBe(1);
  expect(staleTypesCheck.stdout).toContain("Generated types in .takten/ are out of date because");
  expect(staleTypesCheck.stdout).toContain("scenes/main.scene");
  expect(staleTypesCheck.stdout).toContain("Run `takten types` to regenerate.");

  const frozenCheck = await engine("check", project, "--frozen");
  expect(frozenCheck.code).toBe(1);
  expect(frozenCheck.stdout).toContain("Errors (");
  expect(frozenCheck.stdout).toContain("Generated types in .takten/ are out of date because");
  expect(frozenCheck.stdout).toContain("Summary:");

  // Default `takten check` refreshes `.takten/` and succeeds
  const autoCheck = await engine("check", project);
  expect(autoCheck.code).toBe(0);
  expect(autoCheck.stdout).toContain("Summary: 0 errors,");
});

test("takten check separates severities, prints summary counts, and honors @takten/build/audit and --ignore-unused-assets", async () => {
  const project = await newProject("check-severities-ignore");
  await Bun.write(join(project, "assets/scratch/ignored-by-config.png"), "x");
  await Bun.write(join(project, "assets/temp-ignored-by-flag.png"), "x");
  await Bun.write(join(project, "assets/still-unreferenced.png"), "x");
  await configure(project, {
    targets: { wechat: {} },
    plugins: [
      {
        use: "@takten/build/audit",
        config: {
          ignoreUnusedAssets: ["scratch/**"],
        },
      },
    ],
  });

  // Introduce a real type error to verify Errors section appears above Warnings and Info
  const mainPath = join(project, "src/main.ts");
  await Bun.write(
    mainPath,
    `${await Bun.file(mainPath).text()}\nexport const brokenType: number = "bad";\n`,
  );

  const res = await engine("check", project, "--ignore-unused-assets", "temp-*.png");
  expect(res.code).toBe(1);
  expect(res.stdout).toContain("Errors (1):");
  expect(res.stdout).toContain("Warnings (1):");
  expect(res.stdout).toContain("Info (");
  expect(res.stdout).toContain("Summary: 1 error, 1 warning,");
  const unrefLines = res.stdout
    .split("\n")
    .filter((line) => line.includes("[unreferenced-assets]"));
  expect(unrefLines).toHaveLength(1);
  expect(unrefLines[0]).toContain("still-unreferenced.png");
  expect(unrefLines[0]).not.toContain("ignored-by-config.png");
  expect(unrefLines[0]).not.toContain("temp-ignored-by-flag.png");
  expect(res.stdout).not.toContain("scenes were not checked");

  // Errors section precedes Warnings and Info sections
  const errIdx = res.stdout.indexOf("Errors (1):");
  const warnIdx = res.stdout.indexOf("Warnings (1):");
  const infoIdx = res.stdout.indexOf("Info (");
  expect(errIdx).toBeGreaterThanOrEqual(0);
  expect(warnIdx).toBeGreaterThan(errIdx);
  expect(infoIdx).toBeGreaterThan(warnIdx);
});

test("splitGlobPatterns preserves brace expansions and audit ignore rules normalize ./ and backslashes", async () => {
  expect(splitGlobPatterns(["*.{png,jpg},assets/{scratch,wip}/**,temp/*.{wav,ogg}"])).toEqual([
    "*.{png,jpg}",
    "assets/{scratch,wip}/**",
    "temp/*.{wav,ogg}",
  ]);
  expect(splitGlobPatterns(["a/{b,{c,d}}.png, e.png"])).toEqual(["a/{b,{c,d}}.png", "e.png"]);

  const project = await newProject("ignore-globs-edge");
  await Bun.write(join(project, "assets/scratch/a.png"), "x");
  await Bun.write(join(project, "assets/wip/b.jpg"), "x");
  await Bun.write(join(project, "assets/win/c.png"), "x");
  await Bun.write(join(project, "assets/keep.png"), "x");
  await configure(project, {
    plugins: [
      {
        use: "@takten/build/audit",
        config: {
          ignoreUnusedAssets: ["./scratch/**", "assets\\win\\**"],
        },
      },
    ],
  });

  const res = await engine(
    "check",
    project,
    "--ignore-unused-assets",
    "wip/*.{png,jpg},unused/*.wav",
  );
  expect(res.code).toBe(0);
  const unrefLines = res.stdout
    .split("\n")
    .filter((line) => line.includes("[unreferenced-assets]"));
  expect(unrefLines).toHaveLength(1);
  expect(unrefLines[0]).toContain("keep.png");
  expect(unrefLines[0]).not.toContain("scratch/a.png");
  expect(unrefLines[0]).not.toContain("wip/b.jpg");
  expect(unrefLines[0]).not.toContain("win/c.png");
});

test("takten check --frozen on missing .takten/ skips tsc cascade errors", async () => {
  const project = await newProject("frozen-missing-takten");
  await rm(join(project, ".takten"), { recursive: true, force: true });

  const res = await engine("check", project, "--frozen");
  expect(res.code).toBe(1);
  expect(res.stdout).toContain(
    "Generated types in .takten/ are missing. Run `takten types` to generate.",
  );
  expect(res.stdout).toContain("Typecheck skipped because generated .takten/ types are missing");
  expect(res.stdout).not.toMatch(/TS5058|TS6053|TS2307/);
});
