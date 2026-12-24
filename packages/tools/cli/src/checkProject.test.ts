import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { buildTools } from "@takten/build";
import { createHostEffect, type Problem } from "@takten/tools-host";
import { Effect } from "effect";

import {
  checkProject,
  checkProjectReport,
  parseAuditTargets,
  summarizeTargetReports,
} from "./checkProject";

setDefaultTimeout(90_000);

const LAMPWRIGHT = resolve(import.meta.dir, "../../../../examples/lampwright");

let tempDir: string;
beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), "engine-check-scripts-"));
});
afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function runCheckProject(project: string): Promise<Problem[]> {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* host.project.open(project);
        return yield* checkProject(host);
      }),
    ).pipe(Effect.provide(BunServices.layer)),
  );
}

test("checkProject typechecks scripts/tsconfig.json when scripts has its own tsconfig", async () => {
  const project = join(tempDir, "lampwright-scripts-check");
  cpSync(LAMPWRIGHT, project, {
    recursive: true,
    filter: (path) => !/\/(?:\.takten|dist)$/.test(path),
  });
  await Bun.write(
    join(project, "scripts/tsconfig.json"),
    JSON.stringify({ extends: "../.takten/tsconfig.scripts.json" }, null, 2) + "\n",
  );
  await Bun.write(
    join(project, "scripts/brokenScript.ts"),
    `export const badScriptCount: number = "not-a-number";\n`,
  );

  const problems = await runCheckProject(project);
  expect(
    problems.some(
      (p) => p.code === "types" && p.severity === "error" && p.file === "scripts/brokenScript.ts",
    ),
  ).toBe(true);
});

test("checkProject succeeds on a clean checkout with no .takten directory and materializes .takten/takten.schema.json idempotently", async () => {
  const project = join(tempDir, "lampwright-clean-checkout");
  cpSync(LAMPWRIGHT, project, {
    recursive: true,
    filter: (path) => !/\/(?:\.takten|dist)$/.test(path),
  });

  const problems = await runCheckProject(project);
  expect(problems.filter((p) => p.severity === "error")).toEqual([]);

  const schemaPath = join(project, ".takten/takten.schema.json");
  expect(existsSync(schemaPath)).toBe(true);
  expect(existsSync(join(project, ".takten/scene.schema.json"))).toBe(true);
  expect(existsSync(join(project, ".takten/prefab.schema.json"))).toBe(true);
  const firstText = await Bun.file(schemaPath).text();
  const parsed = JSON.parse(firstText) as {
    readonly $schema?: string;
    readonly properties?: Record<string, Record<string, unknown>>;
  };
  expect(parsed.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
  const oneOf =
    (
      parsed.properties?.plugins?.items as
        { readonly oneOf?: readonly Record<string, unknown>[] } | undefined
    )?.oneOf ?? [];
  expect(
    oneOf.some(
      (b) =>
        (b.properties as Record<string, Record<string, unknown>>)?.use?.const ===
        "@takten/build/navigation",
    ),
  ).toBe(true);

  const stat1 = statSync(schemaPath, { bigint: true });
  await Bun.sleep(20);
  const secondProblems = await runCheckProject(project);
  expect(secondProblems.filter((p) => p.severity === "error")).toEqual([]);
  const stat2 = statSync(schemaPath, { bigint: true });
  expect(stat2.mtimeNs).toBe(stat1.mtimeNs);
  expect(await Bun.file(schemaPath).text()).toBe(firstText);
});

test("checkProject propagates unexpected EACCES error from ensureTypes instead of returning green", async () => {
  const project = join(tempDir, "lampwright-eacces-check");
  cpSync(LAMPWRIGHT, project, {
    recursive: true,
    filter: (path) => !/\/(?:\.takten|dist)$/.test(path),
  });
  const engineDir = join(project, ".takten");
  mkdirSync(engineDir);
  chmodSync(engineDir, 0o555);

  try {
    await expect(runCheckProject(project)).rejects.toThrow(/EACCES|permission denied/i);
  } finally {
    chmodSync(engineDir, 0o755);
  }
});

test("checkProject reports truthful scene validation status when bundle errors vs warnings occur", async () => {
  const project = join(tempDir, "lampwright-scene-reporting");
  cpSync(LAMPWRIGHT, project, {
    recursive: true,
    filter: (path) => !/\/(?:\.takten|dist)$/.test(path),
  });

  // 1. Clean build never emits bogus "scenes were not checked" message.
  const cleanProblems = await runCheckProject(project);
  expect(cleanProblems.some((p) => p.message.includes("scenes were not checked"))).toBe(false);

  // 2. Broken bundle in src/main.ts reports explicitly that scene schemas were validated while build-stage scene checks were skipped.
  const mainPath = join(project, "src/main.ts");
  const origMain = await Bun.file(mainPath).text();
  await Bun.write(
    mainPath,
    `${origMain}\nimport { missingThing } from "./does-not-exist";\nexport const _x = missingThing;\n`,
  );
  const mainBrokenProblems = await runCheckProject(project);
  expect(mainBrokenProblems.some((p) => p.severity === "error" && p.code === "bundle")).toBe(true);
  const skipNotice = mainBrokenProblems.find((p) => p.code === "document" && p.severity === "info");
  expect(skipNotice?.message).toContain("Scene schemas validated, but build-stage scene checks");
  expect(skipNotice?.message).toContain("takten check");
  expect(skipNotice?.message).not.toContain("scenes were not checked");

  // 3. Broken authoring dependency (e.g. src/components.ts imported by src/authoring.ts) reports scene validation skipped, never "Scene schemas validated".
  await Bun.write(mainPath, origMain);
  const authoringPath = join(project, "src/authoring.ts");
  const componentsPath = join(project, "src/components.ts");
  const origAuthoring = await Bun.file(authoringPath).text();
  const origComponents = await Bun.file(componentsPath).text();
  await Bun.write(
    componentsPath,
    `import { nope } from "./missing-components-dep";\nexport const extra = nope;\n`,
  );
  await Bun.write(
    authoringPath,
    `import { extra } from "./components";\nvoid extra;\n${origAuthoring}`,
  );
  const authoringBrokenProblems = await runCheckProject(project);
  const authoringNotice = authoringBrokenProblems.find(
    (p) => p.code === "document" && p.severity === "info",
  );
  expect(authoringNotice?.message).toContain(
    "Scene validation skipped: bundling project code failed",
  );
  expect(authoringNotice?.message).not.toContain("Scene schemas validated");
  expect(
    authoringBrokenProblems.some((p) => p.code === "types" && p.message.includes("; regenerated.")),
  ).toBe(false);

  // 4. Both broken scene AND broken src/main.ts surfaces the document error and reports scene schemas failed, never "validated".
  await Bun.write(authoringPath, origAuthoring);
  await Bun.write(componentsPath, origComponents);
  await Bun.write(
    mainPath,
    `${origMain}\nimport { missingThing } from "./does-not-exist";\nexport const _x = missingThing;\n`,
  );
  const scenePath = join(project, "scenes/cellar.scene");
  const origScene = await Bun.file(scenePath).text();
  await Bun.write(scenePath, JSON.stringify({ entities: { bad: { Playr: {} } } }));
  const bothBrokenProblems = await runCheckProject(project);
  expect(bothBrokenProblems.some((p) => p.code === "document" && p.severity === "error")).toBe(
    true,
  );
  const bothNotice = bothBrokenProblems.find((p) => p.code === "document" && p.severity === "info");
  expect(bothNotice?.message).toContain("Scene schemas failed validation");
  expect(bothNotice?.message).not.toContain("Scene schemas validated");
  await Bun.write(scenePath, origScene);
  await Bun.write(mainPath, origMain);
});

test("checkProject formats staleOutputs cleanly without empty 'because  changed' and skips tsc in frozen mode when .takten/ is missing", async () => {
  const project = join(tempDir, "lampwright-stale-outputs-missing-frozen");
  cpSync(LAMPWRIGHT, project, {
    recursive: true,
    filter: (path) => !/\/(?:\.takten|dist)$/.test(path),
  });

  // 1. Frozen check on missing `.takten/` skips tsc so no TS5058/TS6053/TS2307 cascade errors appear.
  const frozenMissing = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* host.project.open(project);
        return yield* checkProject(host, { frozenTypes: true });
      }),
    ).pipe(Effect.provide(BunServices.layer)),
  );
  expect(frozenMissing.some((p) => p.code === "types" && p.severity === "error")).toBe(true);
  expect(
    frozenMissing.some(
      (p) =>
        p.code === "types" &&
        p.severity === "info" &&
        p.message.includes("Typecheck skipped because generated .takten/ types are missing"),
    ),
  ).toBe(true);
  expect(frozenMissing.some((p) => /\(TS(?:5058|6053|2307)\)/.test(p.message))).toBe(false);

  // 2. Deleting only a generated output `.takten/assets.d.ts` triggers clean staleOutputs wording without empty hole.
  await runCheckProject(project);
  await rm(join(project, ".takten/assets.d.ts"));
  const regeneratedProblems = await runCheckProject(project);
  const regenNotice = regeneratedProblems.find(
    (p) => p.code === "types" && p.severity === "info" && p.message.includes("regenerated"),
  );
  expect(regenNotice?.message).toContain(
    ".takten/assets.d.ts changed or was missing; regenerated.",
  );
  expect(regenNotice?.message).not.toContain("because  changed");
});

test("checkProject supports frozenTypes staleness check and ignoreUnusedAssets rules", async () => {
  const project = join(tempDir, "lampwright-frozen-ignore");
  cpSync(LAMPWRIGHT, project, {
    recursive: true,
    filter: (path) => !/\/(?:\.takten|dist)$/.test(path),
  });
  await Bun.write(join(project, "assets/scratch-unused.png"), "unused-bytes");
  await Bun.write(join(project, "assets/keep-me.png"), "unused-bytes-2");

  // Initial check materializes `.takten/` and emits unreferenced-assets as info by default.
  const initial = await runCheckProject(project);
  expect(initial.filter((p) => p.severity === "error")).toEqual([]);
  const unrefInitial = initial.filter((p) => p.code === "unreferenced-assets");
  expect(unrefInitial.every((p) => p.severity === "info")).toBe(true);
  expect(unrefInitial.some((p) => p.file === "assets/scratch-unused.png")).toBe(true);
  expect(unrefInitial.some((p) => p.file === "assets/keep-me.png")).toBe(true);

  // Ignoring via options filters matching asset globs cleanly.
  const filtered = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* host.project.open(project);
        return yield* checkProject(host, {
          frozenTypes: true,
          ignoreUnusedAssets: ["scratch-*.png"],
        });
      }),
    ).pipe(Effect.provide(BunServices.layer)),
  );
  expect(filtered.some((p) => p.file === "assets/scratch-unused.png")).toBe(false);
  expect(filtered.some((p) => p.file === "assets/keep-me.png")).toBe(true);

  // Edit CSV without regenerating types: frozenTypes catches staleness with actionable error.
  const csvPath = join(project, "tables/lamps.csv");
  await Bun.write(
    csvPath,
    `${(await Bun.file(csvPath).text()).trimEnd()}\noil_2,lamp.oil.name,190,1.1,Extra\n`,
  );
  const frozenProblems = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* host.project.open(project);
        return yield* checkProject(host, { frozenTypes: true });
      }),
    ).pipe(Effect.provide(BunServices.layer)),
  );
  expect(frozenProblems[0]).toMatchObject({
    severity: "error",
    code: "types",
    file: "tables/lamps.csv",
  });
  expect(frozenProblems[0]?.message).toContain(
    "Generated types in .takten/ are out of date because",
  );
  expect(frozenProblems[0]?.message).toContain("tables/lamps.csv");
  expect(frozenProblems[0]?.message).toContain("Run `takten types` to regenerate.");
});

test("parseAuditTargets, checkProjectReport, and summarizeTargetReports propagate targets and bounded paging", async () => {
  expect(parseAuditTargets(["web,wechat", "douyin", "web"])).toEqual(["web", "wechat", "douyin"]);
  expect(() => parseAuditTargets(["invalid"])).toThrow(/Invalid audit target/);

  const project = join(tempDir, "lampwright-multi-target-report");
  cpSync(LAMPWRIGHT, project, {
    recursive: true,
    filter: (path) => !/\/(?:\.takten|dist)$/.test(path),
  });

  const report = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* host.project.open(project);
        return yield* checkProjectReport(host, {
          targets: ["web", "wechat"],
          revision: "pinned-rev-1",
        });
      }),
    ).pipe(Effect.provide(BunServices.layer)),
  );

  expect(report.revision).toBe("pinned-rev-1");
  expect(report.targets).toEqual(["web", "wechat"]);
  expect(report.reports.some((r) => r.target === "web")).toBe(true);
  expect(report.reports.some((r) => r.target === "wechat")).toBe(true);

  const summary = summarizeTargetReports(report, { filesTarget: "web", limit: 2 });
  expect(summary.filesPage?.stale).toBe(false);
  if (summary.filesPage && !summary.filesPage.stale) {
    expect(summary.filesPage.files.length).toBeLessThanOrEqual(2);
    expect(summary.filesPage.revision).toBe("pinned-rev-1");
  }

  const staleSummary = summarizeTargetReports(report, {
    filesTarget: "web",
    expectedRevision: "old-rev-0",
  });
  expect(staleSummary.filesPage?.stale).toBe(true);
});

test("CLI check enforces --files-target, --limit bounds, failing mini game beside passing web, and exit 1 on stale cursor", async () => {
  const project = join(tempDir, "lampwright-cli-parity");
  cpSync(LAMPWRIGHT, project, {
    recursive: true,
    filter: (path) => !/\/(?:\.takten|dist)$/.test(path),
  });
  await Bun.write(
    join(project, "assets/bad_mobile.glsl"),
    `#version 300 es\nout vec4 color;\nvoid main() { color = vec4(1.0); }\n`,
  );

  const cliMain = resolve(import.meta.dir, "main.ts");
  const runCli = async (args: string[]) => {
    const proc = Bun.spawn([process.execPath, cliMain, ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  };

  // 1. Failing mini game (wechat) alongside passing web build fails check without masking web report.
  const multi = await runCli(["check", project, "--target", "web,wechat", "--json"]);
  expect(multi.exitCode).toBe(1);
  const multiJson = JSON.parse(multi.stdout) as {
    ok: boolean;
    problems: { code: string; target?: string; severity: string }[];
    result: { targets: string[]; reports: { target: string; sizes: unknown[] }[] };
  };
  expect(multiJson.ok).toBe(false);
  expect(multiJson.result.targets).toEqual(["web", "wechat"]);
  expect(multiJson.result.reports.map((r) => r.target)).toEqual(["web", "wechat"]);
  expect(
    multiJson.problems.some(
      (p) =>
        p.code === "mobile-fragment-precision" && p.target === "wechat" && p.severity === "error",
    ),
  ).toBe(true);
  expect(
    multiJson.problems.some((p) => p.code === "mobile-fragment-precision" && p.target === "web"),
  ).toBe(false);

  // 2. --limit out of bounds and --cursor without single target fail explicitly.
  const badLimit = await runCli(["check", project, "--target", "web", "--limit", "0", "--json"]);
  expect(badLimit.exitCode).not.toBe(0);
  const badPaging = await runCli([
    "check",
    project,
    "--target",
    "web,wechat",
    "--limit",
    "2",
    "--json",
  ]);
  expect(badPaging.exitCode).not.toBe(0);

  // 3. Valid page 1 -> edit file -> stale cursor returns exit 1, ok: false, stale-cursor error.
  const page1 = await runCli([
    "check",
    project,
    "--target",
    "web",
    "--files-target",
    "web",
    "--limit",
    "2",
    "--json",
  ]);
  const page1Json = JSON.parse(page1.stdout) as {
    result: { filesPage: { stale: boolean; nextCursor: string | null } };
  };
  expect(page1Json.result.filesPage.stale).toBe(false);
  const cursor = page1Json.result.filesPage.nextCursor!;
  expect(cursor).toBeTruthy();

  await Bun.write(join(project, "assets/extra.txt"), "edited");
  const staleRes = await runCli([
    "check",
    project,
    "--target",
    "web",
    "--files-target",
    "web",
    "--cursor",
    cursor,
    "--json",
  ]);
  expect(staleRes.exitCode).toBe(1);
  const staleJson = JSON.parse(staleRes.stdout) as {
    ok: boolean;
    problems: { code: string; severity: string }[];
    result: { filesPage: { stale: boolean } };
  };
  expect(staleJson.ok).toBe(false);
  expect(staleJson.result.filesPage.stale).toBe(true);
  expect(staleJson.problems.some((p) => p.code === "stale-cursor" && p.severity === "error")).toBe(
    true,
  );
});
