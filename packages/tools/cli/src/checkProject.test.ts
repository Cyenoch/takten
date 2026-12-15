import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { buildTools } from "@takten/build";
import { createHostEffect, type Problem } from "@takten/tools-host";
import { Effect } from "effect";

import { checkProject } from "./checkProject";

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

test.concurrent(
  "checkProject typechecks scripts/tsconfig.json when scripts has its own tsconfig",
  async () => {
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
  },
);

test.concurrent(
  "checkProject succeeds on a clean checkout with no .takten directory and materializes .takten/takten.schema.json idempotently",
  async () => {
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
  },
);

test.concurrent(
  "checkProject propagates unexpected EACCES error from ensureTypes instead of returning green",
  async () => {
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
  },
);

test.concurrent(
  "checkProject reports truthful scene validation status when bundle errors vs warnings occur",
  async () => {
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
    expect(mainBrokenProblems.some((p) => p.severity === "error" && p.code === "bundle")).toBe(
      true,
    );
    const skipNotice = mainBrokenProblems.find(
      (p) => p.code === "document" && p.severity === "info",
    );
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
      authoringBrokenProblems.some(
        (p) => p.code === "types" && p.message.includes("; regenerated."),
      ),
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
    const bothNotice = bothBrokenProblems.find(
      (p) => p.code === "document" && p.severity === "info",
    );
    expect(bothNotice?.message).toContain("Scene schemas failed validation");
    expect(bothNotice?.message).not.toContain("Scene schemas validated");
    await Bun.write(scenePath, origScene);
    await Bun.write(mainPath, origMain);
  },
);

test.concurrent(
  "checkProject formats staleOutputs cleanly without empty 'because  changed' and skips tsc in frozen mode when .takten/ is missing",
  async () => {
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
  },
);

test.concurrent(
  "checkProject supports frozenTypes staleness check and ignoreUnusedAssets rules",
  async () => {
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
  },
);
