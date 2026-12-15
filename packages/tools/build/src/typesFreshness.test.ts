import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHostEffect } from "@takten/tools-host";
import { Effect } from "effect";

import { BuildServiceKey, buildTools, detectStaleTypes } from "./index";

setDefaultTimeout(30_000);

const LAMPWRIGHT = resolve(import.meta.dir, "../../../../examples/lampwright");
const tempDir = mkdtempSync(join(tmpdir(), "takten-types-freshness-"));

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

async function openLampwrightCopy(name: string) {
  const root = join(tempDir, name);
  cpSync(LAMPWRIGHT, root, {
    recursive: true,
    filter: (path) => !/\/(?:\.takten|dist)$/.test(path),
  });
  return root;
}

test("detectStaleTypes distinguishes missing, fresh, and stale inputs across CSV tables, schemas, messages, and scenes", async () => {
  const root = await openLampwrightCopy("freshness-cycle");

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        const project = yield* host.project.open(root);
        const build = yield* host.service(BuildServiceKey);

        // 1. Missing `.takten/` before first type generation
        const missing = detectStaleTypes(project);
        expect(missing.fresh).toBe(false);
        expect(missing.missing).toBe(true);
        expect(missing.reason).toContain("Generated types in .takten/ are missing");

        // 2. Generating types makes state fresh
        yield* build.ensureTypes();
        expect(detectStaleTypes(project)).toEqual({
          fresh: true,
          missing: false,
          staleInputs: [],
          staleOutputs: [],
          reason: undefined,
        });

        // 3. Modifying CSV table makes `.takten/` stale and names the changed CSV
        const csvPath = join(root, "tables/lamps.csv");
        const origCsv = yield* Effect.promise(() => Bun.file(csvPath).text());
        yield* Effect.promise(() =>
          Bun.write(csvPath, `${origCsv.trimEnd()}\nlantern,lamp.oil.name,200,1.4,Extra lamp\n`),
        );
        const staleCsv = detectStaleTypes(project);
        expect(staleCsv.fresh).toBe(false);
        expect(staleCsv.missing).toBe(false);
        expect(staleCsv.staleInputs).toContain("tables/lamps.csv");
        expect(staleCsv.reason).toContain("Generated types in .takten/ are out of date because");
        expect(staleCsv.reason).toContain("tables/lamps.csv");
        expect(staleCsv.reason).toContain("Run `takten types` to regenerate.");

        // 4. Regenerating restores fresh state
        yield* build.ensureTypes();
        expect(detectStaleTypes(project).fresh).toBe(true);

        // 5. Modifying messages catalog & tables schema makes `.takten/` stale with both inputs
        const enPath = join(root, "locales/en.messages");
        const enData = JSON.parse(yield* Effect.promise(() => Bun.file(enPath).text())) as Record<
          string,
          string
        >;
        enData["lamp.lantern.name"] = "Lantern";
        yield* Effect.promise(() => Bun.write(enPath, `${JSON.stringify(enData, null, 2)}\n`));

        const tablesSchemaPath = join(root, "src/tables.ts");
        const tablesSchemaText = yield* Effect.promise(() => Bun.file(tablesSchemaPath).text());
        yield* Effect.promise(() =>
          Bun.write(tablesSchemaPath, `${tablesSchemaText}\n// schema touched\n`),
        );

        const staleMulti = detectStaleTypes(project);
        expect(staleMulti.fresh).toBe(false);
        expect(staleMulti.staleInputs).toEqual(["locales/en.messages", "src/tables.ts"]);
        expect(staleMulti.reason).toContain("locales/en.messages, src/tables.ts");

        // 6. Regenerating via build.generate() restores fresh state
        yield* build.generate();
        expect(detectStaleTypes(project).fresh).toBe(true);

        // 7. Missing `.types-manifest.json` falls back to mtime comparison cleanly
        const fallbackRoot = yield* Effect.promise(() => openLampwrightCopy("freshness-fallback"));
        const fallbackProject = yield* host.project.open(fallbackRoot);
        yield* build.ensureTypes();
        rmSync(join(fallbackRoot, ".takten/.types-manifest.json"));
        expect(detectStaleTypes(fallbackProject).fresh).toBe(true);
        const future = new Date(Date.now() + 5_000);
        utimesSync(join(fallbackRoot, "tables/lamps.csv"), future, future);
        const fallbackStale = detectStaleTypes(fallbackProject);
        expect(fallbackStale.fresh).toBe(false);
        expect(fallbackStale.staleInputs).toContain("tables/lamps.csv");
      }),
    ),
  );
});
