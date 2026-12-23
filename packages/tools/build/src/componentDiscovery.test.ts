import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineComponent, f32 } from "@takten/ecs";
import { ComponentRegistry, defineAuthoring, normalizeDocument } from "@takten/scene";
import { createHostEffect, ProblemError } from "@takten/tools-host";
import { Effect, Exit, Scope } from "effect";

import {
  BuildServiceKey,
  buildTools,
  detectStaleTypes,
  discoverComponentFiles,
  loadAuthoring,
  parseComponentExports,
  registerDiscoveredComponents,
} from "./index";
import { createTestGame } from "./testing";

setDefaultTimeout(30_000);

let tempDir: string;
const scopes: Scope.Closeable[] = [];

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "takten-comp-discovery-"));
  // createTestGame imports the game entry with Bun's own module resolver.
  await symlink(join(import.meta.dir, "../node_modules"), join(tempDir, "node_modules"));
});

afterEach(async () => {
  for (const scope of scopes.splice(0).reverse()) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});

afterAll(() => rm(tempDir, { recursive: true, force: true }));

const MINIMAL_GAME = `import { createApp } from "@takten/core";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options: Parameters<typeof createApp>[0]) => Effect.succeed(createApp(options));
`;

async function createTempProject(
  name: string,
  files: Readonly<Record<string, string>>,
  config: object = {},
) {
  const root = join(tempDir, name);
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name, plugins: [], ...config }));
  await Bun.write(
    join(root, "tsconfig.json"),
    JSON.stringify({ extends: "./.takten/tsconfig.json" }),
  );
  await Bun.write(join(root, "src/main.ts"), MINIMAL_GAME);
  await Bun.write(join(root, "scenes/main.scene"), JSON.stringify({ entities: {} }));
  for (const [relPath, text] of Object.entries(files)) {
    await Bun.write(join(root, relPath), text);
  }
  const scope = Scope.makeUnsafe();
  scopes.push(scope);
  return Effect.runPromise(
    Effect.gen(function* () {
      const host = yield* createHostEffect();
      yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
      const project = yield* host.project.open(root);
      const build = yield* host.service(BuildServiceKey);
      return { host, project, build, root };
    }).pipe(Scope.provide(scope)),
  );
}

describe("parseComponentExports", () => {
  test("detects named, aliased, namespace, and default exports while ignoring non-exported locals and re-exports", () => {
    const source = `
import { defineComponent as defComp, defineTag, f32 } from "@takten/ecs";
import * as ecs from "@takten/ecs";

const PrivateOnly = defComp("PrivateOnly", { x: f32(0) });
const AliasedLocal = ecs.defineComponent("Aliased", { x: f32(0) });
const DefaultLocal = defineTag("DefaultTag");

export const Direct = defComp("Direct", { hp: f32(10) });
export const Typed = ecs.defineComponent("Typed", { mp: f32(5) }) as ReturnType<typeof ecs.defineComponent>;
export { AliasedLocal as ExportedAlias };
export { Reexported } from "./other";
export default DefaultLocal;
`;
    expect(parseComponentExports(source, "src/sample.ts")).toEqual([
      { exportName: "Direct", componentName: "Direct" },
      { exportName: "Typed", componentName: "Typed" },
      { exportName: "ExportedAlias", componentName: "Aliased" },
      { exportName: "default", componentName: "DefaultTag" },
    ]);
  });

  test("ignores files that define a local helper named defineComponent without importing @takten/ecs", () => {
    const source = `
function defineComponent(name: string) { return { name }; }
export const Fake = defineComponent("Fake");
`;
    expect(parseComponentExports(source, "src/fake.ts")).toEqual([]);
  });

  test("resolves forward-declared named exports and type-wrapped or parenthesized default exports", () => {
    const forwardSource = `
import { defineComponent, f32 } from "@takten/ecs";
export { Forwarded, Forwarded as ForwardedAlias };
const Forwarded = defineComponent("Forwarded", { x: f32(0) });
`;
    expect(parseComponentExports(forwardSource, "src/forward.ts")).toEqual([
      { exportName: "Forwarded", componentName: "Forwarded" },
      { exportName: "ForwardedAlias", componentName: "Forwarded" },
    ]);

    const wrappedDefaultIdent = `
import { defineComponent, f32, type AnyComponentDef } from "@takten/ecs";
const Health = defineComponent("Health", { hp: f32(10) });
export default (Health) satisfies AnyComponentDef;
`;
    expect(parseComponentExports(wrappedDefaultIdent, "src/default-satisfies.ts")).toEqual([
      { exportName: "default", componentName: "Health" },
    ]);

    const parenDefaultIdent = `
import { defineTag } from "@takten/ecs";
const Ready = defineTag("Ready");
export default (Ready);
`;
    expect(parseComponentExports(parenDefaultIdent, "src/default-paren.ts")).toEqual([
      { exportName: "default", componentName: "Ready" },
    ]);

    const wrappedDefaultCall = `
import { defineTag, type TagDef } from "@takten/ecs";
export default (defineTag("WrappedCall")) as TagDef;
`;
    expect(parseComponentExports(wrappedDefaultCall, "src/default-call.ts")).toEqual([
      { exportName: "default", componentName: "WrappedCall" },
    ]);
  });
});

describe("build-time component auto-discovery", () => {
  test("enriches inline fields in either registration order and in explicit-only projects", () => {
    const Hero = defineComponent("Hero", {
      speed: f32(10, {
        authoring: { label: "Pace", min: 1, max: 50, step: 2, description: "Movement" },
      }),
    });
    const entry = defineAuthoring({
      components: [
        [Hero, { fields: { speed: { min: 1, title: { "zh-CN": "速度" }, unit: "px/s" } } }],
      ],
    });
    const discover = (registry: ComponentRegistry) =>
      registerDiscoveredComponents(registry, [
        { relPath: "src/hero.ts", exportName: "Hero", def: Hero },
      ]);
    for (const order of ["discovered-first", "explicit-first", "explicit-only"]) {
      const registry = new ComponentRegistry();
      if (order === "discovered-first") discover(registry);
      registry.use(entry);
      if (order === "explicit-first") discover(registry);
      const type = registry.get("Hero")!;
      expect(type.fields.get("speed")).toMatchObject({ default: 10, min: 1, max: 50, step: 2 });
      expect(type.labels.get("speed")).toMatchObject({
        title: { en: "Pace", "zh-CN": "速度" },
        unit: { en: "px/s" },
        description: "Movement",
      });
      expect(() =>
        normalizeDocument({ entities: { hero: { Hero: { speed: 51 } } } }, "a.scene", registry),
      ).toThrow(/Hero\/speed.*between 1 and 50/);
    }
  });

  test("names both files and limits before generating with conflicting metadata", async () => {
    const { project, root } = await createTempProject("conflicting-bounds", {
      "src/hero.ts": `import { defineComponent, f32 } from "@takten/ecs";
        export const Hero = defineComponent("Hero", { speed: f32(10, {authoring: {min: 1}}) });`,
      "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
        import { Hero } from "./hero";
        export const registry = new ComponentRegistry().register(Hero, {fields:{speed:{min: 2}}});`,
    });
    await expect(loadAuthoring(project)).rejects.toThrow(
      /src\/hero.ts.*src\/authoring.ts.*Hero\.speed.*1.*2/,
    );
    expect(existsSync(join(root, ".takten/scene.schema.json"))).toBe(false);
  });

  test("discovers multi-file defineComponent exports with inline metadata in a project without src/authoring.ts", async () => {
    const { project, build, root } = await createTempProject("no-authoring-multi", {
      "src/components/vitals.ts": `
import { bool, defineComponent, defineTag, f32, u32 } from "@takten/ecs";

export const Health = defineComponent(
  "Health",
  {
    hp: f32(100, {
      authoring: {
        label: "Hit Points",
        min: 0,
        max: 100,
        step: 1,
        unit: "hp",
        group: "combat",
      },
    }),
    tint: u32(0xffffff, { authoring: { label: "Tint", color: true } }),
    invulnerable: bool(false, { authoring: { hidden: true } }),
  },
  {
    authoring: {
      label: "Vitality",
      description: "Health and damage state",
      group: "gameplay",
      color: "#33cc77",
      icon: "heart",
    },
  },
);

export const HiddenRuntime = defineComponent(
  "HiddenRuntime",
  { tick: u32(0) },
  { authoring: { hidden: true } },
);

export const PlayerTag = defineTag("PlayerTag", { authoring: { label: "Player" } });
`,
      "src/gameplay/status.tsx": `
import { defineComponent, enumField, shortString } from "@takten/ecs";

const Status = defineComponent(
  "Status",
  {
    stance: enumField(["idle", "alert"], "idle", { authoring: { label: "Stance" } }),
    badge: shortString(16, "none", { authoring: { label: "Badge" } }),
  },
  { authoring: { label: "Status Effect" } },
);

export { Status };
export const StatusPreview = () => <div>status</div>;
`,
      "src/components/ignored.test.ts": `
import { defineComponent, f32 } from "@takten/ecs";
export const TestOnly = defineComponent("TestOnly", { x: f32(0) });
`,
      "src/main.ts": `
import { createApp } from "@takten/core";
import { defineComponent, f32 } from "@takten/ecs";
import { documents } from "@project/documents";
import { Effect } from "effect";
import { Health, PlayerTag } from "./components/vitals";
import { Status } from "./gameplay/status";

export const EntryMarker = defineComponent("EntryMarker", { weight: f32(1) });
export const inputs = [];
export const configure = (options: Parameters<typeof createApp>[0]) => {
  void documents;
  return Effect.succeed(
    createApp(options).use({
      name: "game",
      build(b) {
        b.component(Health);
        b.component(Status);
        b.component(PlayerTag);
        b.component(EntryMarker);
      },
    }),
  );
};
`,
      "scenes/main.scene": JSON.stringify({
        entities: {
          hero: {
            Health: { hp: 80, tint: "#ff8800" },
            Status: { stance: "alert", badge: "captain" },
            PlayerTag: {},
            EntryMarker: { weight: 2 },
          },
        },
      }),
    });

    expect(existsSync(join(root, "src/authoring.ts"))).toBe(false);

    const discovered = discoverComponentFiles(project);
    expect(discovered.map((d) => d.relPath)).toEqual([
      "src/components/vitals.ts",
      "src/gameplay/status.tsx",
      "src/main.ts",
    ]);

    await Effect.runPromise(build.ensureTypes());
    expect(existsSync(join(root, ".takten/documents.ts"))).toBe(true);
    expect(existsSync(join(root, ".takten/prefabs.ts"))).toBe(true);
    expect(existsSync(join(root, ".takten/scene.schema.json"))).toBe(true);
    expect(existsSync(join(root, ".takten/prefab.schema.json"))).toBe(true);

    const authoring = await loadAuthoring(project);
    expect(authoring.registry.get("HiddenRuntime")).toBeUndefined();
    const health = authoring.registry.get("Health")!;
    expect(health.title.en).toBe("Vitality");
    expect(health.fields.get("hp")).toMatchObject({
      kind: "number",
      default: 100,
      min: 0,
      max: 100,
      step: 1,
    });
    expect(health.labels.get("hp")?.title.en).toBe("Hit Points");
    expect(health.labels.get("hp")?.unit?.en).toBe("hp");
    expect(health.labels.get("hp")?.group).toBe("combat");
    expect(health.labels.get("invulnerable")).toMatchObject({ role: "authored", hidden: true });
    expect(health.fields.get("tint")?.kind).toBe("color");
    expect(authoring.registry.get("PlayerTag")?.title.en).toBe("Player");
    expect(authoring.registry.get("Status")?.title.en).toBe("Status Effect");
    expect(authoring.registry.get("EntryMarker")).toBeDefined();

    const schemaJson = JSON.parse(
      await Bun.file(join(root, ".takten/scene.schema.json")).text(),
    ) as {
      $defs: Record<string, { properties: Record<string, { minimum?: number; maximum?: number }> }>;
    };
    expect(schemaJson.$defs["full.Health"]?.properties["hp"]?.minimum).toBe(0);
    expect(schemaJson.$defs["full.Health"]?.properties["hp"]?.maximum).toBe(100);
    expect(schemaJson.$defs["full.HiddenRuntime"]).toBeUndefined();

    // Full stage & web build succeeds without src/authoring.ts.
    const staged = await Effect.runPromise(build.stage("web", join(tempDir, "no-auth-out")));
    expect(staged.problems).toEqual([]);
    expect(staged.scenes["scenes/main.scene"]?.entities.length).toBe(1);

    // createTestGame / openTestGame also works without src/authoring.ts.
    const game = await createTestGame(root, {});
    await game.close();

    // Out-of-range scene field fails validation against inline min/max metadata.
    await Bun.write(
      join(root, "scenes/main.scene"),
      JSON.stringify({ entities: { hero: { Health: { hp: 150 } } } }),
    );
    await expect(Effect.runPromise(build.generate())).rejects.toThrow(
      /scenes\/main\.scene#\/entities\/hero\/Health\/hp/,
    );
  });

  test("rejects conflicting component names across different definitions with file context", async () => {
    const { project, build } = await createTempProject("conflict-two-files", {
      "src/a.ts": `
import { defineComponent, f32 } from "@takten/ecs";
export const AlphaHealth = defineComponent("Health", { hp: f32(10) });
`,
      "src/b.ts": `
import { defineComponent, f32 } from "@takten/ecs";
export const BetaHealth = defineComponent("Health", { hp: f32(20) });
`,
    });

    let caught: unknown;
    try {
      await loadAuthoring(project);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProblemError);
    expect((caught as ProblemError).message).toContain('Conflicting component "Health"');
    expect((caught as ProblemError).message).toContain("src/a.ts");
    expect((caught as ProblemError).message).toContain("src/b.ts");

    const docProblems: unknown[] = [];
    await Effect.runPromise(
      build.ensureTypes(undefined, undefined, undefined, (problems) => {
        docProblems.push(...problems);
      }),
    );
    expect(docProblems).toHaveLength(1);
    expect(docProblems[0]).toMatchObject({
      severity: "error",
      code: "authoring",
      file: "src/b.ts",
    });
    await expect(Effect.runPromise(build.generate())).rejects.toThrow(
      /Conflicting component "Health"/,
    );
  });

  test("coexists cleanly with legacy src/authoring.ts without duplicate errors while still detecting real conflicts", async () => {
    const { project, root } = await createTempProject("legacy-coexist", {
      "src/components.ts": `
import { defineComponent, f32 } from "@takten/ecs";
export const Hero = defineComponent("Hero", { speed: f32(10) });
`,
      "src/extra.ts": `
import { defineComponent, f32 } from "@takten/ecs";
export const Shield = defineComponent(
  "Shield",
  { capacity: f32(50, { authoring: { min: 0, max: 100 } }) },
  { authoring: { label: "Energy Shield" } },
);
`,
      "src/authoring.ts": `
import { ComponentRegistry, defineAuthoring } from "@takten/scene";
import { Hero } from "./components";

const game = defineAuthoring({
  components: [[Hero, { fields: { speed: { min: 1, max: 50, unit: "px/s" } } }]],
});

export const registry = new ComponentRegistry().use(game);
`,
      "scenes/main.scene": JSON.stringify({
        entities: {
          player: {
            Hero: { speed: 12 },
            Shield: { capacity: 75 },
          },
        },
      }),
    });

    const authoring = await loadAuthoring(project);
    // Legacy src/authoring.ts definition for Hero is honored without duplicate collision.
    expect(authoring.registry.get("Hero")?.fields.get("speed")).toMatchObject({
      min: 1,
      max: 50,
    });
    expect(authoring.registry.get("Hero")?.labels.get("speed")?.unit?.en).toBe("px/s");
    // Auto-discovered component not listed in src/authoring.ts is merged cleanly.
    expect(authoring.registry.get("Shield")?.title.en).toBe("Energy Shield");
    expect(authoring.registry.get("Shield")?.fields.get("capacity")).toMatchObject({
      min: 0,
      max: 100,
    });

    // Adding a conflicting distinct definition for Hero fails explicitly.
    await Bun.write(
      join(root, "src/conflict.ts"),
      `import { defineComponent, f32 } from "@takten/ecs";
export const OtherHero = defineComponent("Hero", { speed: f32(99) });
`,
    );
    await expect(loadAuthoring(project)).rejects.toThrow(/Conflicting component "Hero"/);
  });

  test("an imported permission alone invalidates the registry and both schemas", async () => {
    const { project, build, root } = await createTempProject("imported-permissions", {
      "src/permissions.ts": 'export const role = "authored";',
      "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { defineComponent, bool } from "@takten/ecs";
import { role } from "./permissions";
const Lamp = defineComponent("Lamp", {lit:bool(false)});
export const registry = new ComponentRegistry().register(Lamp, { fields: { lit: { role } } });`,
    });
    await Effect.runPromise(build.ensureTypes());
    expect(detectStaleTypes(project).fresh).toBe(true);
    await Bun.write(join(root, "src/permissions.ts"), 'export const role = "state";');
    expect(detectStaleTypes(project).staleInputs).toEqual(["src/permissions.ts"]);
    await Effect.runPromise(build.ensureTypes());
    expect(detectStaleTypes(project).fresh).toBe(true);
    for (const kind of ["scene", "prefab"]) {
      const schema = await Bun.file(join(root, `.takten/${kind}.schema.json`)).json();
      expect(schema.$defs["full.Lamp"].properties).toEqual({});
    }
  });

  test("marks generated types stale when discovered component metadata changes or a component file is added", async () => {
    const { project, build, root } = await createTempProject("freshness-discovered", {
      "src/components/stats.ts": `
import { defineComponent, f32 } from "@takten/ecs";
export const Stats = defineComponent("Stats", {
  hp: f32(10, { authoring: { min: 0, max: 20 } }),
});
`,
    });

    await Effect.runPromise(build.ensureTypes());
    expect(detectStaleTypes(project)).toEqual({
      fresh: true,
      missing: false,
      staleInputs: [],
      staleOutputs: [],
      reason: undefined,
    });

    // Editing inline authoring metadata triggers staleness on the component file.
    await Bun.write(
      join(root, "src/components/stats.ts"),
      `import { defineComponent, f32 } from "@takten/ecs";
export const Stats = defineComponent("Stats", {
  hp: f32(10, { authoring: { min: 0, max: 50, label: "Health" } }),
});
`,
    );
    const afterEdit = detectStaleTypes(project);
    expect(afterEdit.fresh).toBe(false);
    expect(afterEdit.staleInputs).toContain("src/components/stats.ts");
    expect(afterEdit.reason).toContain("src/components/stats.ts");

    await Effect.runPromise(build.ensureTypes());
    expect(detectStaleTypes(project).fresh).toBe(true);

    // Adding a new discovered component file also invalidates freshness.
    await Bun.write(
      join(root, "src/components/mana.ts"),
      `import { defineComponent, f32 } from "@takten/ecs";
export const Mana = defineComponent("Mana", { mp: f32(30) });
`,
    );
    const afterAdd = detectStaleTypes(project);
    expect(afterAdd.fresh).toBe(false);
    expect(afterAdd.staleInputs).toContain("src/components/mana.ts");

    await Effect.runPromise(build.ensureTypes());
    expect(detectStaleTypes(project).fresh).toBe(true);
  });

  test("keeps authoring.codeHash stable across scene edits and ignores corrupt on-disk .takten/documents.ts", async () => {
    const { project, build, root } = await createTempProject("stable-code-hash", {
      "src/main.ts": `
import { createApp } from "@takten/core";
import { defineComponent, f32 } from "@takten/ecs";
import { documents } from "@project/documents";
import { prefabFiles } from "@project/prefabs";
import { Effect } from "effect";

export const Marker = defineComponent("Marker", { value: f32(1) });
export const inputs = [];
export const configure = (options: Parameters<typeof createApp>[0]) => {
  void documents;
  void prefabFiles;
  return Effect.succeed(createApp(options));
};
`,
      "scenes/main.scene": JSON.stringify({
        entities: { a: { Marker: { value: 1 } } },
      }),
    });

    await Effect.runPromise(build.generate());
    const initial = await loadAuthoring(project);

    // Editing a scene regenerates .takten/documents.ts on disk, but authoring.codeHash must not churn.
    await Bun.write(
      join(root, "scenes/main.scene"),
      JSON.stringify({
        entities: { a: { Marker: { value: 42 } }, b: { Marker: { value: 99 } } },
      }),
    );
    await Effect.runPromise(build.generate());
    const afterSceneEdit = await loadAuthoring(project);
    expect(afterSceneEdit.codeHash).toBe(initial.codeHash);

    // Corrupt or stale .takten/documents.ts and .takten/prefabs.ts on disk must not break loadAuthoring.
    await Bun.write(join(root, ".takten/documents.ts"), "export const broken = ;;;\n");
    await Bun.write(join(root, ".takten/prefabs.ts"), "export const broken = ;;;\n");
    const withCorruptDiskDocs = await loadAuthoring(project);
    expect(withCorruptDiskDocs.codeHash).toBe(initial.codeHash);
    expect(withCorruptDiskDocs.registry.get("Marker")).toBeDefined();
  });
});
