import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { realpathSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostEffect, ENGINE_ROOT, openWebView } from "@takten/tools-host";
import { Effect, Exit, Scope } from "effect";

import { bundleCode, gameEntry } from "./bundle";
import { buildDevPage } from "./devPage";
import { buildTools, startDevServer } from "./index";
import { steadyAddress } from "./steadyAddress";
import { bundleIncrementalSystemModules } from "./systemHmr";

setDefaultTimeout(60_000);

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-system-hmr-test-"));
});
afterAll(async () => {
  await rm(temp, { recursive: true, force: true });
});

async function makeLayeredProject(name: string, files: Record<string, string>): Promise<string> {
  const root = join(temp, name);
  await rm(root, { recursive: true, force: true });
  await cp(join(ENGINE_ROOT, "tools/cli/templates/blank"), root, { recursive: true });
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name }));
  await Bun.write(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { jsx: "react-jsx", jsxImportSource: "@takten/ui" } }),
  );
  for (const [path, text] of Object.entries(files)) {
    await Bun.write(join(root, path), text);
  }
  return root;
}

const COMPONENTS_V1 = `import { defineComponent, defineTag, f32 } from "@takten/ecs";

export const Player = defineTag("Player");
export const Mover = defineComponent("Mover", { x: f32(0) });
export const ExtraMarker = defineTag("ExtraMarker");
`;

const COMPONENTS_V2_RESIZED = `import { defineComponent, defineTag, f32 } from "@takten/ecs";

export const Player = defineTag("Player");
export const Mover = defineComponent("Mover", { x: f32(0), vy: f32(0) });
export const ExtraMarker = defineTag("ExtraMarker");
`;

const TUNING_V1 = `export const BONUS_RATE = 0;
`;

const TUNING_V2 = `export const BONUS_RATE = 20;
`;

const systemsSrc = (
  baseSpeed: number,
  extraComponent = false,
  brokenFactory = false,
  exportName = "moveSystem",
) => `import type { EntityId } from "@takten/ecs";
import type { Plugin, SystemFactory } from "@takten/core";
import { ${extraComponent ? "ExtraMarker, " : ""}Mover } from "./components";
import { BONUS_RATE } from "./tuning";

export const ${exportName}: SystemFactory = (app) => {
  ${brokenFactory ? 'throw new Error("broken system factory");' : ""}
  const q = app.world.query(Mover);
  const [mover] = q.cursors;
  return (_world, dt) => {
    for (let i = 0, n = q.count(); i < n; i++) {
      q.seek(i);
      mover.x += (${baseSpeed} + BONUS_RATE) * dt;
    }
  };
};

export const gameplayPlugin: Plugin = {
  name: "gameplay",
  build(b) {
    b.component(Mover${extraComponent ? ", ExtraMarker" : ""});
    b.system("update", "gameplay.move", ${exportName});
  },
};

export function readFirstMoverX(world: { query: typeof import("@takten/ecs").World.prototype.query }, eid: EntityId): number {
  return (world as unknown as { get: (id: EntityId, def: typeof Mover) => { x: number } }).get(eid, Mover).x;
}
`;

const hudSrc = (version: string) => `import { Column, Text, signal } from "@takten/ui";

export function Hud() {
  const clicks = signal(5);
  (globalThis as Record<string, unknown>).__hudTest = {
    inc: () => clicks.update((n) => n + 1),
    clicks: () => clicks(),
  };
  return (
    <Column width={220} height={100}>
      <Text>{\`HUD:${version}:\${clicks()}\`}</Text>
    </Column>
  );
}
`;

const MAIN_SRC = `import { assetsPlugin } from "@takten/assets";
import { createApp, type AppOptions, type Plugin } from "@takten/core";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiRender, pixiText, pixiUi } from "@takten/render-pixi";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { UiApi, inspect, uiPlugin } from "@takten/ui";
import { Effect } from "effect";

import { Mover, Player } from "./components";
import { Hud } from "./hud";
import { gameplayPlugin } from "./systems";

const bootPlugin: Plugin = {
  name: "boot",
  requires: ["ui", "gameplay"],
  build(b) {
    b.component(Player);
    b.startup((app) => {
      const eid = app.world.spawn();
      app.world.addTag(eid, Player);
      app.world.add(eid, Mover, { x: 0 });
      (globalThis as Record<string, unknown>).__moverEid = eid;
      (globalThis as Record<string, unknown>).__readMoverX = () => app.world.get(eid, Mover).x;
      const ui = app.get(UiApi);
      (globalThis as Record<string, unknown>).__inspectUi = () => inspect(ui.root);
      ui.mount(Hud, { safeArea: false });
    });
  },
};

export const inputs = [];

export const configure = (options: AppOptions) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    const headless = platform.name === "headless";
    const app = createApp({ maxEntities: 128, ...options })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(headless ? headlessRender({ platform }) : pixiRender())
      .use(textPlugin(headless ? {} : { platform }))
      .use(uiPlugin({ platform }))
      .use(gameplayPlugin)
      .use(bootPlugin);
    if (!headless) app.use(pixiText()).use(pixiUi());
    return app;
  });
`;

test("buildDevSystemHmrPlan isolates system and helper modules, classifies schema modules, and falls back on mixed/entry edits", async () => {
  const root = await makeLayeredProject("system-hmr-plan", {
    "src/components.ts": COMPONENTS_V1,
    "src/tuning.ts": TUNING_V1,
    "src/systems.ts": systemsSrc(60),
    "src/hud.tsx": hudSrc("v1"),
    "src/main.ts": MAIN_SRC,
  });

  const hostScope = Scope.makeUnsafe();
  try {
    const { project, devBuild } = await Effect.runPromise(
      Effect.gen(function* () {
        const created = yield* createHostEffect();
        yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        const proj = yield* created.project.open(root);
        const page = yield* buildDevPage(created, "", undefined, { hotUi: true, hotSystems: true });
        return { project: proj, devBuild: page };
      }).pipe(Scope.provide(hostScope)),
    );

    expect(devBuild.systemHmr).toBeDefined();
    expect(devBuild.hmr).toBeDefined();
    const sysPlan = devBuild.systemHmr!;

    // System edit -> incremental system bundle targeting src/systems.ts.
    const sysEdit = await bundleIncrementalSystemModules(
      project,
      [join(root, "src/systems.ts")],
      sysPlan,
      1,
    );
    expect(sysEdit.needsFullReload).toBe(false);
    expect(sysEdit.modules.map((m) => m.path)).toEqual(["src/systems.ts"]);

    // Helper imported only by system module -> rebuilds root src/systems.ts.
    const helperEdit = await bundleIncrementalSystemModules(
      project,
      [join(root, "src/tuning.ts")],
      sysPlan,
      2,
    );
    expect(helperEdit.needsFullReload).toBe(false);
    expect(helperEdit.modules.map((m) => m.path)).toEqual(["src/systems.ts"]);

    // Schema module edit -> explicit layout-changed reload reason.
    const schemaEdit = await bundleIncrementalSystemModules(
      project,
      [join(root, "src/components.ts")],
      sysPlan,
      3,
    );
    expect(schemaEdit.needsFullReload).toBe(true);
    expect(schemaEdit.reloadReason).toBe("layout-changed");

    // Mixed system + entry edit -> full reload.
    const mixedEdit = await bundleIncrementalSystemModules(
      project,
      [join(root, "src/systems.ts"), join(root, "src/main.ts")],
      sysPlan,
      4,
    );
    expect(mixedEdit.needsFullReload).toBe(true);
  } finally {
    await Effect.runPromise(Scope.close(hostScope, Exit.void));
  }
});

test("buildDevSystemHmrPlan stops rootDependencies at nested systemRoots", async () => {
  const root = await makeLayeredProject("system-hmr-nested-roots", {
    "src/components.ts": COMPONENTS_V1,
    "src/tuning.ts": TUNING_V1,
    "src/moveSystem.ts": `import type { SystemFactory } from "@takten/core";
import { Mover } from "./components";
import { BONUS_RATE } from "./tuning";

export const moveSystem: SystemFactory = (app) => {
  const q = app.world.query(Mover);
  const [mover] = q.cursors;
  return (_world, dt) => {
    for (let i = 0, n = q.count(); i < n; i++) {
      q.seek(i);
      mover.x += (60 + BONUS_RATE) * dt;
    }
  };
};
`,
    "src/systems.ts": `import type { Plugin } from "@takten/core";
import { Mover } from "./components";
import { moveSystem } from "./moveSystem";

export const gameplayPlugin: Plugin = {
  name: "gameplay",
  build(b) {
    b.component(Mover);
    b.system("update", "gameplay.move", moveSystem);
  },
};
`,
    "src/hud.tsx": hudSrc("v1"),
    "src/main.ts": MAIN_SRC,
  });

  const hostScope = Scope.makeUnsafe();
  try {
    const { project, devBuild } = await Effect.runPromise(
      Effect.gen(function* () {
        const created = yield* createHostEffect();
        yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        const proj = yield* created.project.open(root);
        const page = yield* buildDevPage(created, "", undefined, { hotUi: true, hotSystems: true });
        return { project: proj, devBuild: page };
      }).pipe(Scope.provide(hostScope)),
    );

    const sysPlan = devBuild.systemHmr!;
    const pluginPath = realpathSync(join(root, "src/systems.ts"));
    const nestedRootPath = realpathSync(join(root, "src/moveSystem.ts"));
    const nestedHelperPath = realpathSync(join(root, "src/tuning.ts"));
    expect(sysPlan.rootDependencies.get(pluginPath)?.has(nestedRootPath)).toBe(false);
    expect(sysPlan.rootDependencies.get(pluginPath)?.has(nestedHelperPath)).toBe(false);
    expect(sysPlan.rootDependencies.get(nestedRootPath)?.has(nestedHelperPath)).toBe(true);

    const helperEdit = await bundleIncrementalSystemModules(
      project,
      [nestedHelperPath],
      sysPlan,
      1,
    );
    expect(helperEdit.needsFullReload).toBe(false);
    expect(helperEdit.modules.map((m) => m.path)).toEqual(["src/moveSystem.ts"]);
  } finally {
    await Effect.runPromise(Scope.close(hostScope, Exit.void));
  }
});

test("devServer performs in-place system snapshot HMR and cold-restarts cleanly on layout change or swap failure", async () => {
  const root = await makeLayeredProject("system-hmr-browser", {
    "src/components.ts": COMPONENTS_V1,
    "src/tuning.ts": TUNING_V1,
    "src/systems.ts": systemsSrc(60),
    "src/hud.tsx": hudSrc("v1"),
    "src/main.ts": MAIN_SRC,
  });

  const hostScope = Scope.makeUnsafe();
  const host = await Effect.runPromise(
    Effect.gen(function* () {
      const created = yield* createHostEffect();
      yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
      yield* created.project.open(root);
      return created;
    }).pipe(Scope.provide(hostScope)),
  );
  const address = await steadyAddress("localhost");
  const devScope = Scope.makeUnsafe();
  const server = await Effect.runPromise(
    startDevServer(host, {
      port: 0,
      hostname: "localhost",
      watchEngine: false,
      onError() {},
    }).pipe(Scope.provide(devScope)),
  );
  address.leadTo(Number(new URL(server.url).port));
  const view = await openWebView({ width: 420, height: 320 });

  const evaluate = <T>(code: string) => view.evaluate(code) as Promise<T>;
  const until = async (code: string) => {
    const deadline = Date.now() + 20_000;
    while (!(await evaluate<boolean>(`Boolean(${code})`).catch(() => false))) {
      if (Date.now() < deadline) {
        await Bun.sleep(10);
        continue;
      }
      const shown = await evaluate(`document.getElementById("engine-error")?.textContent ?? ""`);
      throw new Error(`timeout waiting for ${code}: ${String(shown)}`);
    }
  };

  try {
    await view.navigate(`http://localhost:${address.port}/?debug`);
    await until("globalThis.engine && globalThis.__readMoverX && globalThis.__hudTest");

    await evaluate(`(() => {
      engine.app.time.hold(0);
      globalThis.__baseSteps = engine.app.stepIndex;
      engine.app.stepN(20);
      __hudTest.inc();
      globalThis.stayAlive = true;
      globalThis.__sysSwapLog = [];
      const origSys = engineHot.swapSystemModules.bind(engineHot);
      engineHot.swapSystemModules = async (mods) => {
        const res = await origSys(mods);
        globalThis.__sysSwapLog.push({
          ok: res.ok,
          reason: res.reason,
          swappedCount: res.swappedSystems?.length ?? 0,
          restoreCount: engine.app.world.restoreCount,
        });
        return res;
      };
    })()`);

    const baseSteps = await evaluate<number>("globalThis.__baseSteps");
    const stepBefore = await evaluate<number>("engine.app.stepIndex");
    const xBefore = await evaluate<number>("__readMoverX()");
    const layoutBefore = await evaluate<string>("engine.app.layoutHash");
    expect(stepBefore).toBe(baseSteps + 20);
    expect(xBefore).toBeCloseTo(stepBefore * 60 * (1 / 60), 4);

    // 1. Edit system logic in src/systems.ts (60 -> 300) -> snapshot -> swap -> restore ONCE in place (NO reload, NO double-swap!).
    await Bun.write(join(root, "src/systems.ts"), systemsSrc(300));
    await until("globalThis.__sysSwapLog?.length === 1");

    expect(await evaluate<boolean>("globalThis.stayAlive === true")).toBe(true);
    expect(await evaluate<number>("engine.app.stepIndex")).toBe(stepBefore);
    expect(await evaluate<number>("__readMoverX()")).toBeCloseTo(xBefore, 4);
    expect(await evaluate<number>("engine.app.world.restoreCount")).toBe(1);
    expect(await evaluate<number>("globalThis.__sysSwapLog[0].swappedCount")).toBe(1);

    await evaluate("engine.app.step()");
    const xAfterSys1 = await evaluate<number>("__readMoverX()");
    expect(xAfterSys1).toBeCloseTo(xBefore + 300 * (1 / 60), 4);

    // 1b. Rename exported system factory inside plugin module -> swaps cleanly in place without false cold restart!
    await Bun.sleep(100);
    await Bun.write(
      join(root, "src/systems.ts"),
      systemsSrc(360, false, false, "movePlayerSystem"),
    );
    await until("globalThis.__sysSwapLog?.length === 2");
    expect(await evaluate<boolean>("globalThis.stayAlive === true")).toBe(true);
    expect(await evaluate<number>("engine.app.world.restoreCount")).toBe(2);
    expect(await evaluate<number>("globalThis.__sysSwapLog[1].swappedCount")).toBe(1);
    await evaluate("engine.app.step()");
    const xAfterRename = await evaluate<number>("__readMoverX()");
    expect(xAfterRename).toBeCloseTo(xAfterSys1 + 360 * (1 / 60), 4);

    // 2. Edit pure system helper src/tuning.ts (BONUS_RATE 0 -> 20) -> propagates through root src/systems.ts in place.
    await Bun.sleep(100);
    await Bun.write(join(root, "src/tuning.ts"), TUNING_V2);
    await until("globalThis.__sysSwapLog?.length === 3");
    expect(await evaluate<boolean>("globalThis.stayAlive === true")).toBe(true);
    await evaluate("engine.app.step()");
    expect(await evaluate<number>("__readMoverX()")).toBeCloseTo(xAfterRename + 380 * (1 / 60), 4);

    // 3. Edit UI module src/hud.tsx on the same live page -> Fast Refresh preserves UI Signal AND simulation state.
    await Bun.sleep(100);
    await Bun.write(join(root, "src/hud.tsx"), hudSrc("v2"));
    await until(`JSON.stringify(__inspectUi()).includes("HUD:v2:6")`);
    expect(await evaluate<boolean>("globalThis.stayAlive === true")).toBe(true);

    // 4. Broken system factory -> fails cleanly, leaves live world uncorrupted before cold restart, and recovers on fix.
    await Bun.sleep(100);
    await Bun.write(join(root, "src/systems.ts"), systemsSrc(300, false, true));
    await until("globalThis.stayAlive !== true");
    await Bun.sleep(100);
    await Bun.write(join(root, "src/systems.ts"), systemsSrc(300, false, false));
    await until("globalThis.engine && globalThis.__readMoverX");

    // 5. Adding component in system plugin -> layout-changed cold restart.
    await evaluate("globalThis.stayAlive = true");
    await Bun.sleep(100);
    await Bun.write(join(root, "src/systems.ts"), systemsSrc(300, true, false));
    await until("globalThis.stayAlive !== true && globalThis.engine");
    const layoutAfterExtra = await evaluate<string>("engine.app.layoutHash");
    expect(layoutAfterExtra).not.toBe(layoutBefore);

    // 6. Resizing component field in src/components.ts -> schemaModules layout-changed cold restart.
    await evaluate("globalThis.stayAlive = true");
    await Bun.sleep(100);
    await Bun.write(join(root, "src/components.ts"), COMPONENTS_V2_RESIZED);
    await until("globalThis.stayAlive !== true && globalThis.engine");
    expect(await evaluate<string>("engine.app.layoutHash")).not.toBe(layoutAfterExtra);
  } finally {
    view.close();
    await Effect.runPromise(Scope.close(devScope, Exit.void));
    await Effect.runPromise(Scope.close(hostScope, Exit.void));
  }
});

test("production web and mini-game builds contain zero system-HMR or UI-HMR runtime code", async () => {
  const root = await makeLayeredProject("system-hmr-prod-strip", {
    "src/components.ts": COMPONENTS_V1,
    "src/tuning.ts": TUNING_V1,
    "src/systems.ts": systemsSrc(60),
    "src/hud.tsx": hudSrc("v1"),
    "src/main.ts": MAIN_SRC,
  });

  const hostScope = Scope.makeUnsafe();
  try {
    const project = await Effect.runPromise(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        return yield* host.project.open(root);
      }).pipe(Scope.provide(hostScope)),
    );

    const prodModules = new Map([
      [
        "documents",
        "export const documents = {}; export const names = {}; export const playedByCode = []; export const prefabFiles = {};",
      ],
      ["prefabs", "export const prefabFiles = {};"],
    ]);
    const forbiddenTokens = [
      "swapSystemModules",
      "applyHotSystemModules",
      "hotPage",
      "createHotUiRegistry",
      "mountAutoHot",
      "hotModuleSignal",
      "swapHotModule",
      "ui.hmr.scope",
    ];

    const webBundle = await bundleCode(
      project,
      "web",
      gameEntry(project, "web", { files: {}, regions: {} }),
      { minify: false, splitting: false, modules: prodModules },
    );
    expect(webBundle.modules.some((m) => m.endsWith("/runtime/hotReload.ts"))).toBe(false);
    expect(webBundle.modules.some((m) => m.endsWith("/features/ui/src/hmr.ts"))).toBe(false);
    const webText = await webBundle.entry.text();
    for (const token of forbiddenTokens) {
      expect(webText).not.toContain(token);
    }

    const wechatBundle = await bundleCode(
      project,
      "wechat",
      gameEntry(project, "wechat", { files: {}, regions: {} }),
      {
        minify: false,
        modules: new Map([
          ...prodModules,
          ["__mini_game_start", `export const boot = { host: {}, start() {}, scope: undefined };`],
        ]),
        toolModules: new Set(["__mini_game_start"]),
      },
    );
    expect(wechatBundle.modules.some((m) => m.endsWith("/runtime/hotReload.ts"))).toBe(false);
    expect(wechatBundle.modules.some((m) => m.endsWith("/features/ui/src/hmr.ts"))).toBe(false);
    const wechatText = await wechatBundle.entry.text();
    for (const token of forbiddenTokens) {
      expect(wechatText).not.toContain(token);
    }
  } finally {
    await Effect.runPromise(Scope.close(hostScope, Exit.void));
  }
});
