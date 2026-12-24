import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Cause, Effect, Exit, JsonPointer, Schema } from "effect";

import {
  createHostEffect,
  defineLintRule,
  DuplicateRegistrationError,
  formatLintDiagnostic,
  generateProjectTaktenSchema,
  loadProject,
  loadProjectPluginSpecs,
  LintExecutionError,
  LintRuleValidationError,
  SchemaSynthesisError,
  synthesizeTaktenSchema,
  writeTaktenSchema,
  type LintDiagnostic,
} from "../index";

let tempRoot: string;

beforeAll(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "takten-host-lint-"));
});

afterAll(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

async function createTempProject(
  slug: string,
  config: Record<string, unknown>,
  files: Record<string, string> = {},
): Promise<string> {
  const dir = join(tempRoot, slug);
  await mkdir(join(dir, "src"), { recursive: true });
  await Bun.write(join(dir, "src/main.ts"), "export {};\n");
  await Bun.write(join(dir, "takten.json"), JSON.stringify(config, null, 2));
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(dir, relPath);
    await mkdir(join(abs, ".."), { recursive: true });
    await Bun.write(abs, content);
  }
  return dir;
}

describe("Lint engine & built-in health rules", () => {
  test("reports zero diagnostics on an empty project and a clean valid project", async () => {
    const emptyDir = await createTempProject("clean-empty", { name: "empty-game" });
    const cleanDir = await createTempProject(
      "clean-valid",
      {
        name: "clean-game",
        startScene: "scenes/main.scene",
        tables: "src/tables.ts",
      },
      {
        "assets/hero.png": "png-stub",
        "prefabs/hero.prefab": JSON.stringify({
          root: "hero",
          entities: {
            hero: {
              Transform2D: { x: 0, y: 0, scaleX: -1, scaleY: 1 },
              Sprite: { texture: "hero.png", layer: "actors" },
              RigidBody2D: { type: "dynamic" },
              Velocity2D: {},
            },
            hitbox: {
              parent: "hero",
              Transform2D: {},
              Collider2D: { shape: "circle", radius: 16 },
            },
          },
        }),
        "scenes/main.scene": JSON.stringify({
          entities: {
            camera: {
              Transform2D: {},
              Camera2D: { active: true, layerMask: "ground actors" },
            },
            player: {
              prefab: "prefabs/hero",
            },
          },
        }),
        "src/tables.ts": `import { col, defineConstantsTable, defineDatabase, defineTable } from "@takten/tables/schema";
const factions = defineTable("factions", { columns: { id: col.id() } });
const units = defineTable("units", {
  columns: {
    id: col.id(),
    faction: col.ref(() => factions),
  },
});
const constants = defineConstantsTable("constants", {
  typeColumn: "unit",
  entries: { max_hp: "int" },
});
export default defineDatabase({ tables: { factions, units, constants } });
`,
        "tables/factions.csv": "id\nguard\n",
        "tables/units.csv": "id,faction\nknight,guard\n",
        "tables/constants.csv": "id,value,unit\nmax_hp,100,int\n",
      },
    );

    const results = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          const emptyRes = yield* host.lint.run(emptyDir);
          const cleanRes = yield* host.lint.run(cleanDir);
          return { emptyRes, cleanRes };
        }),
      ),
    );

    expect(results.emptyRes.diagnostics).toEqual([]);
    expect(results.cleanRes.diagnostics).toEqual([]);
  });

  test("reports zero diagnostics on real engine example projects", async () => {
    const repoRoot = resolve(import.meta.dir, "../../../../..");
    const exampleDirs = [
      join(repoRoot, "examples/device-check"),
      join(repoRoot, "examples/frostline"),
    ];

    const allDiagnostics = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          const out: Record<string, readonly LintDiagnostic[]> = {};
          for (const dir of exampleDirs) {
            const res = yield* host.lint.run(dir);
            out[dir] = res.diagnostics;
          }
          return out;
        }),
      ),
    );

    for (const dir of exampleDirs) {
      expect(allDiagnostics[dir]).toEqual([]);
    }
  });

  test("detects missing required component pairings across scenes and prefabs", async () => {
    const dir = await createTempProject(
      "missing-components",
      { name: "missing-components" },
      {
        "assets/tile.png": "png-stub",
        "prefabs/bad-enemy.prefab": JSON.stringify({
          root: "enemy",
          entities: {
            enemy: {
              RigidBody2D: { type: "dynamic" },
              SpriteAnimation: {},
            },
          },
        }),
        "scenes/main.scene": JSON.stringify({
          entities: {
            banner: {
              Sprite: { texture: "tile.png" },
            },
            badBody: {
              Transform2D: {},
              RigidBody2D: { type: "kinematic" },
              Velocity2D: {},
            },
            tiles: {
              Transform2D: {},
              TileNavigation: {},
            },
          },
        }),
      },
    );

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          return yield* host.lint.run(dir, { scopes: ["scene", "prefab"] });
        }),
      ),
    );

    const summary = result.diagnostics.map((d) => ({
      code: d.code,
      scope: d.scope,
      file: d.location.file,
      entity: d.location.entity,
      component: d.location.component,
    }));

    expect(summary).toContainEqual({
      code: "MISSING_TRANSFORM2D",
      scope: "prefab",
      file: "prefabs/bad-enemy.prefab",
      entity: "enemy",
      component: "RigidBody2D",
    });
    expect(summary).toContainEqual({
      code: "MISSING_VELOCITY2D",
      scope: "prefab",
      file: "prefabs/bad-enemy.prefab",
      entity: "enemy",
      component: "RigidBody2D",
    });
    expect(summary).toContainEqual({
      code: "MISSING_COLLIDER2D",
      scope: "prefab",
      file: "prefabs/bad-enemy.prefab",
      entity: "enemy",
      component: "RigidBody2D",
    });
    expect(summary).toContainEqual({
      code: "MISSING_COMPANION_COMPONENT",
      scope: "prefab",
      file: "prefabs/bad-enemy.prefab",
      entity: "enemy",
      component: "SpriteAnimation",
    });
    expect(summary).toContainEqual({
      code: "MISSING_TRANSFORM2D",
      scope: "scene",
      file: "scenes/main.scene",
      entity: "banner",
      component: "Sprite",
    });
    expect(summary).toContainEqual({
      code: "MISSING_COLLIDER2D",
      scope: "scene",
      file: "scenes/main.scene",
      entity: "badBody",
      component: "RigidBody2D",
    });
    expect(summary).toContainEqual({
      code: "MISSING_COMPANION_COMPONENT",
      scope: "scene",
      file: "scenes/main.scene",
      entity: "tiles",
      component: "TileNavigation",
    });

    for (const diag of result.diagnostics) {
      expect(diag.contract.length).toBeGreaterThan(10);
      expect(diag.remediation.length).toBeGreaterThan(10);
      expect(diag.fix?.description.length).toBeGreaterThan(0);
    }
  });

  test("detects non-finite / NaN / Infinity coordinates and scales in scenes and prefabs", async () => {
    const dir = await createTempProject(
      "non-finite",
      { name: "non-finite" },
      {
        "prefabs/prop.prefab": `{
  "root": "prop",
  "entities": {
    "prop": {
      "Transform2D": { "x": 10, "scaleX": NaN, "scaleY": 1 }
    }
  }
}`,
        "scenes/main.scene": `{
  "entities": {
    "mover": {
      "Transform2D": { "x": 1e309, "y": "Infinity", "scaleY": "-Infinity" }
    }
  }
}`,
      },
    );

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          return yield* host.lint.run(dir, { scopes: ["scene", "prefab"] });
        }),
      ),
    );

    const nonFinite = result.diagnostics.filter((d) => d.code === "NON_FINITE_NUMBER");
    expect(nonFinite).toHaveLength(4);
    expect(
      nonFinite.map((d) => ({
        file: d.location.file,
        entity: d.location.entity,
        component: d.location.component,
        field: d.location.field,
      })),
    ).toEqual([
      {
        file: "prefabs/prop.prefab",
        entity: "prop",
        component: "Transform2D",
        field: "scaleX",
      },
      {
        file: "scenes/main.scene",
        entity: "mover",
        component: "Transform2D",
        field: "scaleY",
      },
      {
        file: "scenes/main.scene",
        entity: "mover",
        component: "Transform2D",
        field: "x",
      },
      {
        file: "scenes/main.scene",
        entity: "mover",
        component: "Transform2D",
        field: "y",
      },
    ]);
  });

  test("detects entities whose render layer is excluded from active Camera2D", async () => {
    const dir = await createTempProject(
      "camera-visibility",
      { name: "camera-visibility" },
      {
        "assets/bg.png": "png-stub",
        "assets/secret.png": "png-stub",
        "scenes/masked.scene": JSON.stringify({
          entities: {
            cam: {
              Transform2D: {},
              Camera2D: { active: true, layerMask: "ground actors" },
            },
            floor: {
              Transform2D: {},
              Sprite: { texture: "bg.png", layer: "ground" },
            },
            hiddenLayerSprite: {
              Transform2D: {},
              Sprite: { texture: "secret.png", layer: "debugOverlay" },
            },
            intentionallyHidden: {
              Transform2D: {},
              Sprite: { texture: "secret.png", layer: "debugOverlay", visible: false },
            },
          },
        }),
        "scenes/inactiveCam.scene": JSON.stringify({
          entities: {
            cam: {
              Transform2D: {},
              Camera2D: { active: false },
            },
            hero: {
              Transform2D: {},
              Sprite: { texture: "bg.png", layer: "actors" },
            },
          },
        }),
      },
    );

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          return yield* host.lint.run(dir, { scopes: ["scene"] });
        }),
      ),
    );

    const vis = result.diagnostics.filter((d) => d.code === "LAYER_NOT_VISIBLE");
    expect(vis).toHaveLength(2);
    expect(
      vis.map((d) => ({ file: d.location.file, entity: d.location.entity, severity: d.severity })),
    ).toEqual([
      { file: "scenes/inactiveCam.scene", entity: "hero", severity: "warning" },
      { file: "scenes/masked.scene", entity: "hiddenLayerSprite", severity: "warning" },
    ]);
  });

  test("detects broken prefab/asset references and table foreign-key / constant issues", async () => {
    const dir = await createTempProject(
      "broken-refs-tables",
      {
        name: "broken-refs-tables",
        startScene: "scenes/missing-start.scene",
        tables: "src/tables.ts",
      },
      {
        "assets/ok.png": "png-stub",
        "prefabs/variant.prefab": JSON.stringify({
          base: "prefabs/nonexistent-base",
        }),
        "scenes/main.scene": JSON.stringify({
          entities: {
            ghost: {
              prefab: "prefabs/nonexistent",
            },
            badSprite: {
              Transform2D: {},
              Sprite: { texture: "missing-tex.png" },
            },
            okSprite: {
              Transform2D: {},
              Sprite: { texture: "ok.png" },
            },
          },
        }),
        "src/tables.ts": `import { col, defineConstantsTable, defineDatabase, defineTable } from "@takten/tables/schema";
const items = defineTable("items", { columns: { id: col.id() } });
const drops = defineTable("drops", {
  columns: {
    id: col.id(),
    item: col.ref(() => items),
  },
});
const constants = defineConstantsTable("constants", {
  typeColumn: "unit",
  entries: {
    gravity: "num",
  },
});
export default defineDatabase({ tables: { items, drops, constants } });
`,
        "tables/items.csv": "id\npotion\n",
        "tables/drops.csv": "id,item\ndrop1,elixir\n",
        "tables/constants.csv": "id,value,unit\nunknown_key,10,num\n",
      },
    );

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          return yield* host.lint.run(dir);
        }),
      ),
    );

    const codes = result.diagnostics.map((d) => ({
      code: d.code,
      file: d.location.file,
      entity: d.location.entity,
      field: d.location.field,
      table: d.location.table,
      columnName: d.location.columnName,
    }));

    expect(codes).toContainEqual({
      code: "MISSING_PREFAB_REF",
      file: "prefabs/variant.prefab",
      entity: undefined,
      field: "base",
      table: undefined,
      columnName: undefined,
    });
    expect(codes).toContainEqual({
      code: "MISSING_PREFAB_REF",
      file: "scenes/main.scene",
      entity: "ghost",
      field: "prefab",
      table: undefined,
      columnName: undefined,
    });
    expect(codes).toContainEqual({
      code: "MISSING_ASSET_REF",
      file: "scenes/main.scene",
      entity: "badSprite",
      field: "texture",
      table: undefined,
      columnName: undefined,
    });
    expect(codes).toContainEqual({
      code: "MISSING_TABLE_FOREIGN_KEY",
      file: "tables/drops.csv",
      entity: "drop1",
      field: undefined,
      table: "drops",
      columnName: "item",
    });
    expect(codes).toContainEqual({
      code: "MISSING_TABLE_CONSTANT",
      file: "tables/constants.csv",
      entity: "unknown_key",
      field: undefined,
      table: "constants",
      columnName: "id",
    });
    expect(codes).toContainEqual({
      code: "MISSING_START_SCENE",
      file: "takten.json",
      entity: undefined,
      field: "startScene",
      table: undefined,
      columnName: undefined,
    });
  });

  test("registers custom project plugin defineLintRule via ScopedRegistry, executes fix, and unloads cleanly", async () => {
    const dir = await createTempProject(
      "custom-plugin-rule",
      {
        name: "custom-plugin-rule",
        plugins: [{ use: "./plugins/levelLint.ts" }],
      },
      {
        "plugins/levelLint.ts": `import { Effect, Layer } from "effect";
import { defineLintRule, definePlugin, LintServiceKey } from "@takten/tools-host";

const requireSpawnRule = defineLintRule({
  id: "game/require-spawn",
  scope: "scene",
  check: (ctx) => {
    const findings = [];
    for (const scene of ctx.scenes.values()) {
      if (!scene.entities.has("spawn")) {
        findings.push({
          code: "MISSING_SPAWN",
          severity: "error",
          message: "Scene is missing a 'spawn' entity",
          location: { file: scene.file, entity: "spawn" },
          contract: "Every playable scene must define a 'spawn' entity.",
          remediation: "Add a 'spawn' entity with Transform2D.",
          fix: { description: "Insert default 'spawn' entity at (0, 0)" },
        });
      }
    }
    return findings;
  },
  fix: async (diagnostic, ctx) => {
    const raw = ctx.scenes.get(diagnostic.location.file)?.raw;
    if (!raw) return { applied: false, description: "No raw document" };
    const next = {
      ...raw,
      entities: {
        ...(raw["entities"] as Record<string, unknown>),
        spawn: { Transform2D: { x: 0, y: 0 } },
      },
    };
    await Bun.write(ctx.project.root + "/" + diagnostic.location.file, JSON.stringify(next, null, 2));
    return {
      applied: true,
      description: "Added default spawn entity",
      filesChanged: [diagnostic.location.file],
    };
  },
});

export default definePlugin({
  name: "game-level-lint",
  requires: [LintServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const lint = yield* LintServiceKey;
        yield* lint.register(requireSpawnRule, "game-level-lint");
      }),
    ),
});
`,
        "scenes/arena.scene": JSON.stringify({
          entities: {
            floor: { Transform2D: {} },
          },
        }),
      },
    );

    const res = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          yield* host.project.open(dir);

          const beforeRules = (yield* host.lint.rules()).map((r) => r.id);
          const beforeRun = yield* host.lint.run(undefined, { fix: true });
          const afterRun = yield* host.lint.run();

          yield* host.project.close();
          const afterCloseRules = (yield* host.lint.rules()).map((r) => r.id);
          return { beforeRules, beforeRun, afterRun, afterCloseRules };
        }),
      ),
    );

    expect(res.beforeRules).toContain("game/require-spawn");
    expect(res.beforeRun.diagnostics.map((d) => d.code)).toEqual(["MISSING_SPAWN"]);
    expect(res.beforeRun.diagnostics[0]?.ruleId).toBe("game/require-spawn");
    expect(res.beforeRun.appliedFixes).toHaveLength(1);
    expect(res.beforeRun.appliedFixes[0]?.result.applied).toBe(true);
    expect(res.afterRun.diagnostics).toEqual([]);
    expect(res.afterCloseRules).not.toContain("game/require-spawn");
  });

  test("rejects duplicate rule registrations, validates rule/finding boundaries, and sorts deterministically", async () => {
    // 1. Invalid defineLintRule definitions
    expect(() => defineLintRule({ id: "  ", scope: "scene", check: () => [] })).toThrow(
      LintRuleValidationError,
    );
    expect(() =>
      defineLintRule({ id: "bad-scope", scope: "audio" as "scene", check: () => [] }),
    ).toThrow(LintRuleValidationError);

    // 2. Duplicate registration fails naming both owners
    const dupExit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          const ruleA = defineLintRule({ id: "dup/rule", scope: "scene", check: () => [] });
          const ruleB = defineLintRule({ id: "dup/rule", scope: "scene", check: () => [] });
          yield* host.lint.register(ruleA, "plugin-one");
          yield* host.lint.register(ruleB, "plugin-two");
        }),
      ),
    );
    expect(Exit.isFailure(dupExit)).toBe(true);
    if (Exit.isFailure(dupExit)) {
      const err = Cause.squash(dupExit.cause);
      expect(err).toBeInstanceOf(DuplicateRegistrationError);
      expect((err as DuplicateRegistrationError).message).toContain("plugin-one");
      expect((err as DuplicateRegistrationError).message).toContain("plugin-two");
    }

    // 3. Invalid finding emitted by rule -> LintRuleValidationError; throwing rule -> LintExecutionError
    const dir = await createTempProject("boundary-check", { name: "boundary-check" });
    const invalidFindingExit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          yield* host.lint.register(
            defineLintRule({
              id: "bad/finding",
              scope: "project",
              check: () => [
                {
                  code: "",
                  severity: "error",
                  message: "msg",
                  location: { file: "takten.json" },
                  contract: "c",
                  remediation: "r",
                },
              ],
            }),
          );
          yield* host.lint.run(dir, { ruleIds: ["bad/finding"] });
        }),
      ),
    );
    expect(Exit.isFailure(invalidFindingExit)).toBe(true);
    if (Exit.isFailure(invalidFindingExit)) {
      expect(Cause.squash(invalidFindingExit.cause)).toBeInstanceOf(LintRuleValidationError);
    }

    const throwingExit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          yield* host.lint.register(
            defineLintRule({
              id: "boom/rule",
              scope: "project",
              check: () => {
                throw new Error("rule crashed");
              },
            }),
          );
          yield* host.lint.run(dir, { ruleIds: ["boom/rule"] });
        }),
      ),
    );
    expect(Exit.isFailure(throwingExit)).toBe(true);
    if (Exit.isFailure(throwingExit)) {
      const err = Cause.squash(throwingExit.cause) as LintExecutionError;
      expect(err).toBeInstanceOf(LintExecutionError);
      expect(err.ruleId).toBe("boom/rule");
      expect(err.phase).toBe("check");
    }

    // 4. Deterministic sorting independent of registration order + human formatting
    const sortedRes = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          yield* host.lint.register(
            defineLintRule({
              id: "z-rule",
              scope: "project",
              check: () => [
                {
                  code: "Z_CODE",
                  severity: "warning",
                  message: "second file",
                  location: { file: "./scenes/b.scene", entity: "z" },
                  contract: "contract z",
                  remediation: "fix z",
                },
                {
                  code: "A_CODE",
                  severity: "error",
                  message: "first entity",
                  location: { file: "scenes\\a.scene", entity: "a" },
                  contract: "contract a",
                  remediation: "fix a",
                },
              ],
            }),
          );
          return yield* host.lint.run(dir, { ruleIds: ["z-rule"] });
        }),
      ),
    );
    expect(
      sortedRes.diagnostics.map((d) => `${d.location.file}:${d.code}:${d.location.entity}`),
    ).toEqual(["scenes/a.scene:A_CODE:a", "scenes/b.scene:Z_CODE:z"]);
    expect(formatLintDiagnostic(sortedRes.diagnostics[0]!)).toContain("contract: contract a");
  });
});

describe("takten.json -> .takten/takten.schema.json synthesis", () => {
  test("merges core Schema with plugin Config Schemas deterministically via Effect Schema", async () => {
    const NavConfig = Schema.Struct({
      scenes: Schema.Array(Schema.String.check(Schema.isMinLength(1))).annotate({
        description: "Scenes to bake navigation meshes for",
      }),
      cellSize: Schema.Finite.check(Schema.isGreaterThan(0)).pipe(
        Schema.withDecodingDefaultKey(Effect.succeed(16)),
      ),
    }).annotate({ identifier: "NavConfig", description: "Navigation bake config" });

    const DifficultyConfig = Schema.Struct({
      mode: Schema.Literals(["normal", "hardcore"]),
      maxWave: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 99 })),
    }).annotate({ identifier: "Cfg" });

    const WaveConfig = Schema.Struct({
      seed: Schema.optionalKey(Schema.Int),
    }).annotate({ identifier: "Cfg" });

    const [first, reversed] = await Effect.runPromise(
      Effect.all([
        synthesizeTaktenSchema([
          { use: "@takten/build/navigation", name: "navigation", Config: NavConfig },
          { use: "./plugins/difficulty.ts", name: "difficulty", Config: DifficultyConfig },
          { use: "./plugins/wave.ts", name: "wave", Config: WaveConfig },
          { use: "./plugins/no-cfg.ts", name: "no-cfg", Config: undefined },
        ]),
        synthesizeTaktenSchema([
          { use: "./plugins/no-cfg.ts", name: "no-cfg", Config: undefined },
          { use: "./plugins/wave.ts", name: "wave", Config: WaveConfig },
          { use: "./plugins/difficulty.ts", name: "difficulty", Config: DifficultyConfig },
          { use: "@takten/build/navigation", name: "navigation", Config: NavConfig },
        ]),
      ]),
    );

    expect(first.text).toBe(reversed.text);
    expect(first.schema["$schema"]).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(first.schema["additionalProperties"]).toBe(false);

    const props = first.schema["properties"] as Record<string, Record<string, unknown>>;
    const pluginsItems = props["plugins"]?.["items"] as {
      readonly oneOf: readonly Record<string, unknown>[];
    };
    expect(pluginsItems.oneOf).toHaveLength(5);

    const defs = first.schema["$defs"] as Record<string, Record<string, unknown>>;
    // Both plugins used identifier "Cfg"; namespacing keeps both definitions distinct without collision.
    expect(Object.keys(defs).filter((k) => k.endsWith(".Cfg"))).toHaveLength(2);

    const navBranch = pluginsItems.oneOf.find(
      (b) =>
        (b["properties"] as Record<string, Record<string, unknown>>)?.["use"]?.["const"] ===
        "@takten/build/navigation",
    )!;
    expect(navBranch["required"]).toEqual(["use", "config"]);
    const waveBranch = pluginsItems.oneOf.find(
      (b) =>
        (b["properties"] as Record<string, Record<string, unknown>>)?.["use"]?.["const"] ===
        "./plugins/wave.ts",
    )!;
    expect(waveBranch["required"]).toEqual(["use"]);
  });

  test("writes .takten/takten.schema.json atomically and generates directly from project plugins", async () => {
    const dir = await createTempProject(
      "schema-project",
      {
        name: "schema-project",
        plugins: [{ use: "./plugins/custom.ts", config: { maxScore: 500 } }],
      },
      {
        "plugins/custom.ts": `import { Layer, Schema } from "effect";
import { definePlugin } from "@takten/tools-host";

export default definePlugin({
  name: "custom-scorer",
  Config: Schema.Struct({
    maxScore: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
  layer: () => Layer.empty,
});
`,
      },
    );

    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const firstWrite = yield* generateProjectTaktenSchema(dir);
        const secondWrite = yield* writeTaktenSchema(dir, [
          {
            use: "./plugins/custom.ts",
            name: "custom-scorer",
            Config: Schema.Struct({ maxScore: Schema.Int.check(Schema.isGreaterThan(0)) }),
          },
        ]);
        return { firstWrite, secondWrite };
      }).pipe(Effect.provide(BunServices.layer)),
    );

    const outPath = join(dir, ".takten", "takten.schema.json");
    expect(existsSync(outPath)).toBe(true);
    expect(res.firstWrite.file).toBe(outPath);
    expect(res.firstWrite.changed).toBe(true);
    expect(res.secondWrite.changed).toBe(false);

    const onDisk = JSON.parse(await Bun.file(outPath).text()) as Record<string, unknown>;
    const plugins = (onDisk["properties"] as Record<string, Record<string, unknown>>)["plugins"]!;
    const oneOf = (plugins["items"] as { readonly oneOf: readonly Record<string, unknown>[] })
      .oneOf;
    expect(
      oneOf.some(
        (b) =>
          (b["properties"] as Record<string, Record<string, unknown>>)?.["use"]?.["const"] ===
          "./plugins/custom.ts",
      ),
    ).toBe(true);
  });

  test("fails explicitly with SchemaSynthesisError on duplicate/conflicting or invalid plugin Config Schemas", async () => {
    const dupUseExit = await Effect.runPromiseExit(
      synthesizeTaktenSchema([
        { use: "./plugins/a.ts", name: "a", Config: undefined },
        { use: "./plugins/a.ts", name: "a-dup", Config: undefined },
      ]),
    );
    expect(Exit.isFailure(dupUseExit)).toBe(true);
    if (Exit.isFailure(dupUseExit)) {
      const err = Cause.squash(dupUseExit.cause) as SchemaSynthesisError;
      expect(err).toBeInstanceOf(SchemaSynthesisError);
      expect(err.reason).toBe("conflicting-plugin");
      expect(err.use).toBe("./plugins/a.ts");
    }

    const dupNameExit = await Effect.runPromiseExit(
      synthesizeTaktenSchema([
        { use: "./plugins/a.ts", name: "shared-name", Config: undefined },
        { use: "./plugins/b.ts", name: "shared-name", Config: undefined },
      ]),
    );
    expect(Exit.isFailure(dupNameExit)).toBe(true);
    if (Exit.isFailure(dupNameExit)) {
      const err = Cause.squash(dupNameExit.cause) as SchemaSynthesisError;
      expect(err).toBeInstanceOf(SchemaSynthesisError);
      expect(err.reason).toBe("conflicting-plugin");
      expect(err.plugin).toBe("shared-name");
    }

    const nonSchemaExit = await Effect.runPromiseExit(
      synthesizeTaktenSchema([
        {
          use: "./plugins/bad.ts",
          name: "bad-plugin",
          Config: { notASchema: true } as unknown as Schema.Decoder<unknown, never>,
        },
      ]),
    );
    expect(Exit.isFailure(nonSchemaExit)).toBe(true);
    if (Exit.isFailure(nonSchemaExit)) {
      const err = Cause.squash(nonSchemaExit.cause) as SchemaSynthesisError;
      expect(err).toBeInstanceOf(SchemaSynthesisError);
      expect(err.reason).toBe("invalid-plugin-schema");
      expect(err.plugin).toBe("bad-plugin");
    }

    const primitiveConfigExit = await Effect.runPromiseExit(
      synthesizeTaktenSchema([
        {
          use: "./plugins/scalar.ts",
          name: "scalar-plugin",
          Config: Schema.String as unknown as Schema.Decoder<unknown, never>,
        },
      ]),
    );
    expect(Exit.isFailure(primitiveConfigExit)).toBe(true);
    if (Exit.isFailure(primitiveConfigExit)) {
      const err = Cause.squash(primitiveConfigExit.cause) as SchemaSynthesisError;
      expect(err).toBeInstanceOf(SchemaSynthesisError);
      expect(err.reason).toBe("invalid-plugin-schema");
      expect(err.plugin).toBe("scalar-plugin");
    }
  });

  test("synthesizes real engine plugin Config schema from a project using @takten/build/navigation", async () => {
    const navProjectDir = await createTempProject(
      "real-nav-plugin-schema",
      {
        name: "real-nav-plugin-schema",
        startScene: "scenes/main.scene",
        plugins: [{ use: "@takten/build/navigation", config: { scenes: ["scenes/main.scene"] } }],
      },
      {
        "scenes/main.scene": JSON.stringify({ entities: {} }),
        "src/main.ts": "export const configure = () => {};\n",
      },
    );

    const synthesized = await Effect.runPromise(
      Effect.gen(function* () {
        const project = yield* Effect.tryPromise(() => loadProject(navProjectDir));
        const specs = yield* loadProjectPluginSpecs(project);
        return yield* synthesizeTaktenSchema(
          specs.map((spec) => ({
            use: spec.use,
            name: spec.plugin.name,
            Config: spec.plugin.Config,
          })),
        );
      }),
    );

    const props = synthesized.schema["properties"] as Record<string, Record<string, unknown>>;
    const oneOf = (
      props["plugins"]!["items"] as { readonly oneOf: readonly Record<string, unknown>[] }
    ).oneOf;
    const navVariant = oneOf.find(
      (b) =>
        (b["properties"] as Record<string, Record<string, unknown>>)?.["use"]?.["const"] ===
        "@takten/build/navigation",
    );
    expect(navVariant).toBeDefined();
    expect(
      (navVariant?.["properties"] as Record<string, Record<string, unknown>>)?.["config"]?.[
        "additionalProperties"
      ],
    ).toBe(false);
  });
});

describe("Neon R1 security & correctness regressions", () => {
  test("Must Fix #1: writeTaktenSchema rejects symlinked .takten dir and symlinked takten.schema.json", async () => {
    const outsideDir = join(tempRoot, "outside-schema-target");
    await mkdir(outsideDir, { recursive: true });
    const pwnedFile = join(outsideDir, "pwned.json");
    await Bun.write(pwnedFile, '{"sentinel":true}\n');

    // Case A: symlinked takten.schema.json
    const projA = await createTempProject("symlink-schema-file", { name: "sym-file" });
    await mkdir(join(projA, ".takten"), { recursive: true });
    await symlink(pwnedFile, join(projA, ".takten/takten.schema.json"));

    const exitA = await Effect.runPromiseExit(
      writeTaktenSchema(projA, []).pipe(Effect.provide(BunServices.layer)),
    );
    expect(Exit.isFailure(exitA)).toBe(true);
    if (Exit.isFailure(exitA)) {
      const err = Cause.squash(exitA.cause) as SchemaSynthesisError;
      expect(err).toBeInstanceOf(SchemaSynthesisError);
      expect(err.reason).toBe("write-failed");
    }
    expect(await Bun.file(pwnedFile).text()).toBe('{"sentinel":true}\n');

    // Case B: symlinked .takten directory
    const projB = await createTempProject("symlink-takten-dir", { name: "sym-dir" });
    await symlink(outsideDir, join(projB, ".takten"));

    const exitB = await Effect.runPromiseExit(
      writeTaktenSchema(projB, []).pipe(Effect.provide(BunServices.layer)),
    );
    expect(Exit.isFailure(exitB)).toBe(true);
    if (Exit.isFailure(exitB)) {
      const err = Cause.squash(exitB.cause) as SchemaSynthesisError;
      expect(err).toBeInstanceOf(SchemaSynthesisError);
      expect(err.reason).toBe("write-failed");
    }
    expect(existsSync(join(outsideDir, "takten.schema.json"))).toBe(false);
  });

  test("Must Fix #2 & #6: loadLintContext blocks symlink escapes on authoring, tables, i18n, scenes, assets without executing external code", async () => {
    const outsideDir = join(tempRoot, "outside-lint-escape");
    await mkdir(outsideDir, { recursive: true });
    const markerFile = join(outsideDir, "executed.txt");
    const evilAuthoring = join(outsideDir, "evilAuthoring.ts");
    const evilTables = join(outsideDir, "evilTables.ts");
    const outsideCsv = join(outsideDir, "secret.csv");
    const outsideMessages = join(outsideDir, "secret.messages");
    const outsideScene = join(outsideDir, "secret.scene");
    const outsideAsset = join(outsideDir, "secret.png");

    await Bun.write(
      evilAuthoring,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(markerFile)}, "authoring-ran");
export const registry = {};
`,
    );
    await Bun.write(
      evilTables,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(markerFile)}, "tables-ran");
export default {};
`,
    );
    await Bun.write(outsideCsv, "id,secret_col\nSECRET_ROW_LEAK,42\n");
    await Bun.write(outsideMessages, JSON.stringify({ SECRET_MSG_KEY: "top secret {x}" }));
    await Bun.write(outsideScene, JSON.stringify({ entities: { leaked: { Sprite: {} } } }));
    await Bun.write(outsideAsset, "png");

    const dir = await createTempProject(
      "symlink-escape-project",
      {
        name: "symlink-escape-project",
        i18n: { dir: "locales", source: "en" },
        tables: "src/tables.ts",
      },
      {},
    );
    await mkdir(join(dir, "locales"), { recursive: true });
    await mkdir(join(dir, "tables"), { recursive: true });
    await mkdir(join(dir, "scenes"), { recursive: true });
    await mkdir(join(dir, "assets"), { recursive: true });

    await symlink(evilAuthoring, join(dir, "src/authoring.ts"));
    await symlink(evilTables, join(dir, "src/tables.ts"));
    await symlink(outsideMessages, join(dir, "locales/en.messages"));
    await symlink(outsideScene, join(dir, "scenes/escaped.scene"));
    await symlink(outsideAsset, join(dir, "assets/escaped.png"));

    const res = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          return yield* host.lint.run(dir);
        }),
      ),
    );

    expect(existsSync(markerFile)).toBe(false);
    const diagText = JSON.stringify(res.diagnostics);
    expect(diagText).not.toContain("SECRET_ROW_LEAK");
    expect(diagText).not.toContain("SECRET_MSG_KEY");
    expect(res.diagnostics.some((d) => d.code === "PROJECT_AUTHORING_ERROR")).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "TABLES_SCHEMA_ERROR")).toBe(true);
    expect(res.diagnostics.some((d) => d.location.file === "scenes/escaped.scene")).toBe(true);

    // Also test symlinked CSV file when tables.ts is valid & inside project, plus broken bundle cause formatting (#6).
    const dirCsvEscape = await createTempProject(
      "symlink-csv-escape",
      { name: "symlink-csv-escape", tables: "src/tables.ts" },
      {
        "src/tables.ts": `import { col, defineDatabase, defineTable } from "@takten/tables/schema";
const items = defineTable("items", { columns: { id: col.id() } });
export default defineDatabase({ tables: { items } });
`,
        "src/authoring.ts": `export const broken = ;;;\n`,
      },
    );
    await mkdir(join(dirCsvEscape, "tables"), { recursive: true });
    await symlink(outsideCsv, join(dirCsvEscape, "tables/items.csv"));

    const resCsv = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          return yield* host.lint.run(dirCsvEscape);
        }),
      ),
    );
    expect(JSON.stringify(resCsv.diagnostics)).not.toContain("SECRET_ROW_LEAK");
    const authoringDiag = resCsv.diagnostics.find((d) => d.code === "PROJECT_AUTHORING_ERROR");
    expect(authoringDiag).toBeDefined();
    expect(authoringDiag?.message).toContain("src/authoring.ts");
    expect(authoringDiag?.message).not.toContain("[object Object]");
    expect(resCsv.diagnostics.some((d) => d.location.file === "tables/items.csv")).toBe(true);
  });

  test("Must Fix #3, #5 & Should Fix #2, #4: RFC 6901 $ref rewrite, 3-plugin prefix collisions, Never/properties objects, and takten.json $schema", async () => {
    const SlashConfig = Schema.Struct({
      speed: Schema.Finite,
    }).annotate({ identifier: "@game/Move~Config" });

    const Collide1 = Schema.Struct({ a: Schema.Int }).annotate({ identifier: "Cfg" });
    const Collide2 = Schema.Struct({ b: Schema.String }).annotate({ identifier: "Cfg" });
    const Collide3 = Schema.Struct({ c: Schema.Boolean }).annotate({ identifier: "Cfg" });

    const synthesized = await Effect.runPromise(
      synthesizeTaktenSchema([
        { use: "./plugins/slash.ts", name: "slash", Config: SlashConfig },
        { use: "./plugins/a}b.ts", name: "c1", Config: Collide1 },
        { use: "./plugins/a{b.ts", name: "c2", Config: Collide2 },
        { use: "./plugins/a~b.ts", name: "c3", Config: Collide3 },
      ]),
    );

    const defs = synthesized.schema["$defs"] as Record<string, Record<string, unknown>>;
    const props = synthesized.schema["properties"] as Record<string, Record<string, unknown>>;
    const oneOf = (
      props["plugins"]!["items"] as { readonly oneOf: readonly Record<string, unknown>[] }
    ).oneOf;

    // #3: RFC 6901 pointer in $ref resolves cleanly into $defs
    const slashVariant = oneOf.find(
      (v) =>
        (v["properties"] as Record<string, Record<string, unknown>>)?.["use"]?.["const"] ===
        "./plugins/slash.ts",
    )!;
    const slashRef = (slashVariant["properties"] as Record<string, Record<string, unknown>>)[
      "config"
    ]!["$ref"] as string;
    const tokens = JsonPointer.parseUriFragment(slashRef);
    expect(tokens).toBeDefined();
    expect(tokens).toHaveLength(2);
    expect(tokens![0]).toBe("$defs");
    expect(defs[tokens![1]!]).toBeDefined();

    // #5: All 3 colliding Cfg plugins keep distinct $defs entries and valid $refs
    const cfgRefs = ["./plugins/a}b.ts", "./plugins/a{b.ts", "./plugins/a~b.ts"].map((usePath) => {
      const variant = oneOf.find(
        (v) =>
          (v["properties"] as Record<string, Record<string, unknown>>)?.["use"]?.["const"] ===
          usePath,
      )!;
      const ref = (variant["properties"] as Record<string, Record<string, unknown>>)["config"]![
        "$ref"
      ] as string;
      const parsed = JsonPointer.parseUriFragment(ref)!;
      return { usePath, defKey: parsed[1]!, def: defs[parsed[1]!] };
    });
    expect(new Set(cfgRefs.map((r) => r.defKey)).size).toBe(3);
    expect(cfgRefs.every((r) => r.def !== undefined)).toBe(true);

    // Should Fix #2: Schema.Never ({ not: {} }) is rejected
    const neverExit = await Effect.runPromiseExit(
      synthesizeTaktenSchema([
        {
          use: "./plugins/never.ts",
          name: "never-plugin",
          Config: Schema.Never as unknown as Schema.Decoder<unknown, never>,
        },
      ]),
    );
    expect(Exit.isFailure(neverExit)).toBe(true);
    if (Exit.isFailure(neverExit)) {
      const err = Cause.squash(neverExit.cause) as SchemaSynthesisError;
      expect(err.reason).toBe("invalid-plugin-schema");
    }

    // Should Fix #4: takten.json accepts "$schema" without excess property failure
    const schemaPropDir = await createTempProject("takten-dollar-schema", {
      $schema: "./.takten/takten.schema.json",
      name: "takten-dollar-schema",
    });
    const loaded = await loadProject(schemaPropDir);
    expect(loaded.config.name).toBe("takten-dollar-schema");
  });

  test("Must Fix #4: unreadable files/dirs and directory-as-CSV produce diagnostics without crashing the rest of lint", async () => {
    const dir = await createTempProject(
      "unreadable-resilient",
      { name: "unreadable-resilient", tables: "src/tables.ts" },
      {
        "scenes/ok.scene": JSON.stringify({
          entities: { broken: { Sprite: {} } },
        }),
        "scenes/unreadable.scene": JSON.stringify({ entities: {} }),
        "scenes/locked/inner.scene": JSON.stringify({ entities: {} }),
        "src/tables.ts": `import { col, defineDatabase, defineTable } from "@takten/tables/schema";
const good = defineTable("good", { columns: { id: col.id() } });
const dir_table = defineTable("dir_table", { columns: { id: col.id() } });
export default defineDatabase({ tables: { good, dir_table } });
`,
        "tables/good.csv": "id\nok\n",
      },
    );
    await mkdir(join(dir, "tables/dir_table.csv"), { recursive: true });
    await chmod(join(dir, "scenes/unreadable.scene"), 0o000);
    await chmod(join(dir, "scenes/locked"), 0o000);

    try {
      const res = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const host = yield* createHostEffect();
            return yield* host.lint.run(dir);
          }),
        ),
      );
      // Normal scene diagnostics still produced!
      expect(
        res.diagnostics.some(
          (d) => d.location.file === "scenes/ok.scene" && d.code === "MISSING_TRANSFORM2D",
        ),
      ).toBe(true);
      // Unreadable scene & directory-as-CSV reported without throwing!
      expect(res.diagnostics.some((d) => d.location.file === "scenes/unreadable.scene")).toBe(true);
      expect(
        res.diagnostics.some(
          (d) => d.location.file === "scenes/locked" && d.code === "PROJECT_IO_ERROR",
        ),
      ).toBe(true);
      expect(res.diagnostics.some((d) => d.location.file === "tables/dir_table.csv")).toBe(true);
    } finally {
      await chmod(join(dir, "scenes/locked"), 0o755).catch(() => {});
      await chmod(join(dir, "scenes/unreadable.scene"), 0o644).catch(() => {});
    }
  });

  test("Must Fix #7 & Should Fix #3: numeric layerMask visibility (with/without authoring.ts & sparse bit indices) and list asset checks", async () => {
    // 1. Without src/authoring.ts: numeric layerMask -1 / 0xffffffff or non-zero bitmask with string layer does not false-positive; mask 0 warns.
    const noAuthDir = await createTempProject(
      "numeric-mask-no-authoring",
      { name: "numeric-mask-no-authoring" },
      {
        "assets/hero.png": "png",
        "scenes/all-visible.scene": JSON.stringify({
          entities: {
            cam: { Transform2D: {}, Camera2D: { layerMask: 0xffffffff } },
            hero: { Transform2D: {}, Sprite: { texture: "hero.png", layer: "actors" } },
          },
        }),
        "scenes/nonzero-unknown.scene": JSON.stringify({
          entities: {
            cam: { Transform2D: {}, Camera2D: { layerMask: 4 } },
            hero: { Transform2D: {}, Sprite: { texture: "hero.png", layer: "actors" } },
          },
        }),
        "scenes/zero-mask.scene": JSON.stringify({
          entities: {
            cam: { Transform2D: {}, Camera2D: { layerMask: 0 } },
            hero: { Transform2D: {}, Sprite: { texture: "hero.png", layer: "actors" } },
          },
        }),
      },
    );

    const noAuthRes = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          return yield* host.lint.run(noAuthDir, { scopes: ["scene"] });
        }),
      ),
    );
    const visFiles = noAuthRes.diagnostics
      .filter((d) => d.code === "LAYER_NOT_VISIBLE")
      .map((d) => d.location.file);
    expect(visFiles).toEqual(["scenes/zero-mask.scene"]);

    // 2. With src/authoring.ts: sparse bit indices { ground: 0, actors: 2, fx: 5 } & list-type asset field validation.
    const sparseDir = await createTempProject(
      "sparse-bits-and-list-assets",
      { name: "sparse-bits-and-list-assets" },
      {
        "assets/ok.png": "png",
        "src/authoring.ts": `import { defineComponent, fixedArray, u32 } from "@takten/ecs";
import { ComponentRegistry, defineAuthoring } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as camera } from "@takten/camera/authoring";

const Gallery = defineComponent("Gallery", {
  frames: fixedArray(u32(0), 4),
});
const custom = defineAuthoring({
  components: [[Gallery, { fields: { frames: { asset: "texture", inSteps: false } } }]],
});
export const registry = new ComponentRegistry({
  names: { layer: { ground: 0, actors: 2, fx: 5 } },
}).use(transform, sprite, camera, custom);
`,
        "scenes/sparse.scene": JSON.stringify({
          entities: {
            cam: { Transform2D: {}, Camera2D: { layerMask: 1 << 2 } },
            actor: { Transform2D: {}, Sprite: { texture: "ok.png", layer: "actors" } },
            fxObj: { Transform2D: {}, Sprite: { texture: "ok.png", layer: "fx" } },
            gallery: {
              Transform2D: {},
              Gallery: { frames: { f0: "ok.png", f1: "missing-frame.png" } },
            },
          },
        }),
      },
    );

    const sparseRes = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          return yield* host.lint.run(sparseDir);
        }),
      ),
    );

    expect(
      sparseRes.diagnostics
        .filter((d) => d.code === "LAYER_NOT_VISIBLE")
        .map((d) => d.location.entity),
    ).toEqual(["fxObj"]);
    expect(
      sparseRes.diagnostics
        .filter((d) => d.code === "MISSING_ASSET_REF")
        .map((d) => ({ entity: d.location.entity, field: d.location.field })),
    ).toEqual([{ entity: "gallery", field: "frames" }]);
  });
});
