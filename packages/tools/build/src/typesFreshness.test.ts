import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHostEffect } from "@takten/tools-host";
import { Effect } from "effect";

import { BuildServiceKey, buildTools, detectStaleTypes } from "./index";

setDefaultTimeout(30_000);

const mediaFixtures = resolve(import.meta.dir, "../../media/tests/fixtures");
const tempDir = mkdtempSync(join(tmpdir(), "takten-types-freshness-"));

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

async function createTablesProject(name: string) {
  const root = join(tempDir, name);
  mkdirSync(root, { recursive: true });
  await Bun.write(
    join(root, "takten.json"),
    JSON.stringify({
      name: "tables-fixture",
      startScene: "scenes/main.scene",
      i18n: { dir: "locales", source: "en", locales: ["zh-CN"], module: "src/messages.ts" },
      tables: "src/tables.ts",
    }),
  );
  await Bun.write(
    join(root, "src/tables.ts"),
    `import { col, defineDatabase, defineTable } from "@takten/tables/schema";
const lamps = defineTable("lamps", {
  columns: {
    id: col.id(),
    nameKey: col.message(),
    lightRadius: col.num({ min: 1 }),
    energy: col.num({ min: 0 }),
    note: col.devNote(),
  },
});
export default defineDatabase({ tables: { lamps } });
`,
  );
  await Bun.write(
    join(root, "src/messages.ts"),
    `import { defineI18n } from "@takten/i18n";
import { localePaths, localeSubpackages, sourceCatalog, type MessageParamsMap } from "@project/messages";
export const Texts = defineI18n<MessageParamsMap>()({
  source: "en",
  catalog: sourceCatalog,
  locales: localePaths,
  subpackages: localeSubpackages,
});
`,
  );
  await Bun.write(join(root, "src/main.ts"), `export const configure = () => {};\n`);
  await Bun.write(
    join(root, "locales/en.messages"),
    `${JSON.stringify({ "lamp.oil.name": "Oil Lamp" }, null, 2)}\n`,
  );
  await Bun.write(
    join(root, "locales/zh-CN.messages"),
    `${JSON.stringify({ "lamp.oil.name": "油灯" }, null, 2)}\n`,
  );
  await Bun.write(
    join(root, "tables/lamps.csv"),
    `id,nameKey,lightRadius,energy,note\noil,lamp.oil.name,180,1.2,Starter lamp\n`,
  );
  await Bun.write(join(root, "scenes/main.scene"), JSON.stringify({ entities: {} }));
  return root;
}

async function createCollisionProject(name: string) {
  const root = join(tempDir, name);
  mkdirSync(root, { recursive: true });
  await Bun.write(
    join(root, "takten.json"),
    JSON.stringify({
      name: "collision-fixture",
      startScene: "scenes/main.scene",
      plugins: [{ use: "@takten/media/collision" }],
    }),
  );
  await Bun.write(join(root, "src/main.ts"), `export const configure = () => {};\n`);
  await Bun.write(join(root, "scenes/main.scene"), JSON.stringify({ entities: {} }));
  await Bun.write(
    join(root, "collision/gangway.collision.json"),
    Bun.file(join(mediaFixtures, "gangway.collision.json")),
  );
  await Bun.write(
    join(root, "collision/gangway.glb"),
    Bun.file(join(mediaFixtures, "gangway.glb")),
  );
  return root;
}

test("detectStaleTypes distinguishes missing, fresh, and stale inputs across CSV tables, schemas, messages, and scenes", async () => {
  const root = await createTablesProject("freshness-cycle");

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

        const manifest = ".takten/.types-manifest.json";
        const file = join(root, manifest);
        const original = JSON.parse(readFileSync(file, "utf8"));
        rmSync(file);
        expect(detectStaleTypes(project).staleOutputs).toEqual([manifest]);
        delete original.groups.wfc;
        writeFileSync(file, JSON.stringify(original));
        expect(detectStaleTypes(project).staleOutputs).toContain(manifest);
        writeFileSync(
          file,
          JSON.stringify({ version: original.version, groups: { documents: {} } }),
        );
        expect(detectStaleTypes(project).staleOutputs).toEqual([manifest]);
        yield* build.ensureTypes();
        expect(detectStaleTypes(project).fresh).toBe(true);
      }),
    ),
  );
});

test("freshness follows collision recipes, referenced files outside assets and the published catalog", async () => {
  const root = await createCollisionProject("collision");
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        const project = yield* host.project.open(root);
        const build = yield* host.service(BuildServiceKey);
        yield* build.ensureTypes();
        expect(detectStaleTypes(project).fresh).toBe(true);

        const recipe = "collision/gangway.collision.json";
        const source = "collision/gangway.glb";
        const original = readFileSync(join(root, recipe), "utf8");
        writeFileSync(join(root, "collision/decoration.glb"), "unused");
        expect(detectStaleTypes(project).fresh).toBe(true);
        writeFileSync(join(root, recipe), original.replace("Ramp", "Dock"));
        expect(detectStaleTypes(project).staleInputs).toContain(recipe);
        writeFileSync(join(root, recipe), original);
        const bytes = readFileSync(join(root, source));
        bytes[bytes.length - 1] = bytes.at(-1)! ^ 1;
        writeFileSync(join(root, source), bytes);
        expect(detectStaleTypes(project).staleInputs).toEqual([source]);
        rmSync(join(root, source));
        expect(detectStaleTypes(project).staleInputs).toEqual([source]);
        rmSync(join(root, ".takten/collision.ts"));
        expect(detectStaleTypes(project).staleOutputs).toContain(".takten/collision.ts");
      }),
    ),
  );
});
