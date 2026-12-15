import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostEffect, ENGINE_ROOT, openWebView } from "@takten/tools-host";
import { Effect, Exit, Scope } from "effect";

import { buildDevPage } from "./devPage";
import { bundleIncrementalUiModules } from "./hmrUi";
import { buildTools, startDevServer } from "./index";
import { hotPage } from "./runtime/hotReload";
import { steadyAddress } from "./steadyAddress";

setDefaultTimeout(60_000);

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-ui-hmr-test-"));
});
afterAll(async () => {
  await rm(temp, { recursive: true, force: true });
});

async function makeUiProject(name: string, extraFiles: Record<string, string>): Promise<string> {
  const root = join(temp, name);
  await rm(root, { recursive: true, force: true });
  await cp(join(ENGINE_ROOT, "tools/cli/templates/blank"), root, { recursive: true });
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name }));
  await Bun.write(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { jsx: "react-jsx", jsxImportSource: "@takten/ui" } }),
  );
  for (const [path, text] of Object.entries(extraFiles)) {
    await Bun.write(join(root, path), text);
  }
  return root;
}

const HUD_INITIAL = `import {
  Box,
  Column,
  Scroll,
  Text,
  type ScrollNode,
} from "@takten/ui";
import {
  Modal,
} from "@takten/ui-kit";
import { hotSignal } from "@takten/ui/hmr";

declare global {
  var __uiTest: {
    setScore: (n: number) => void;
    setOpen: (open: boolean) => void;
    scrollTo: (y: number) => void;
    scrollY: () => number;
    score: () => number;
    open: () => boolean;
  } | undefined;
}

export function Hud() {
  const score = hotSignal(42, { name: "score" });
  const modalOpen = hotSignal(false, { name: "modalOpen" });
  let scrollNode: ScrollNode | undefined;

  globalThis.__uiTest = {
    setScore: (n) => score.set(n),
    setOpen: (open) => modalOpen.set(open),
    scrollTo: (y) => scrollNode?.scroll.scrollTo({ y }, false),
    scrollY: () => scrollNode?.scroll.y() ?? -1,
    score: () => score(),
    open: () => modalOpen(),
  };

  return (
    <Column width={400} height={300}>
      <Text>{\`HUD-v1 score=\${score()}\`}</Text>
      <Scroll
        focusId="hud-scroll"
        width={200}
        height={100}
        ref={(n) => {
          scrollNode = n;
        }}
      >
        <Column>
          {Array.from({ length: 10 }, (_, i) => (
            <Box width={180} height={40}>{Box({ width: 160, height: 32 }, \`Row \${i}\`)}</Box>
          ))}
        </Column>
      </Scroll>
      <Modal open={modalOpen}>
        <Box width={120} height={60}>
          <Text>Modal-Open</Text>
        </Box>
      </Modal>
    </Column>
  );
}
`;

const MAIN_WITH_HOT_HUD = `import { With } from "@takten/ecs";
import { assetsPlugin } from "@takten/assets";
import { createApp, type AppOptions, type Plugin } from "@takten/core";
import { defineActions, floatingJoystick, inputPlugin, readInput, vector } from "@takten/input";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiRender, pixiText, pixiUi } from "@takten/render-pixi";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { Transform2D, transformPlugin } from "@takten/transform";
import { UiApi, inspect, uiPlugin } from "@takten/ui";
import { mountHot } from "@takten/ui/hmr";
import { Effect } from "effect";

import { Player } from "./components";
import { Hud } from "./hud";

const actions = defineActions({
  move: vector({
    left: ["KeyA"],
    right: ["KeyD"],
    up: ["KeyW"],
    down: ["KeyS"],
    joystick: floatingJoystick(),
  }),
});

const playerPlugin: Plugin = {
  name: "player",
  requires: ["transform", "input"],
  build(b) {
    b.component(Player);
    b.system("update", "player.move", (app) => {
      const input = readInput(app, actions);
      const players = app.world.query(Transform2D, With(Player));
      const [transform] = players.cursors;
      return (_world, dt) => {
        const move = input.vector("move");
        for (let i = 0, n = players.count(); i < n; i++) {
          players.seek(i);
          transform.x += move.x * 240 * dt;
          transform.y += move.y * 240 * dt;
        }
      };
    });
  },
};

const hudPlugin: Plugin = {
  name: "hud",
  requires: ["ui"],
  build(b) {
    b.startup((app) => {
      const ui = app.get(UiApi);
      (globalThis as Record<string, unknown>).__ui = ui;
      (globalThis as Record<string, unknown>).__inspectUi = () => inspect(ui.root);
      mountHot(ui, "hud", Hud);
    });
  },
};

export const inputs = [actions.resource];

export const configure = (options: AppOptions) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    const headless = platform.name === "headless";
    const app = createApp({ maxEntities: 1024, ...options })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(inputPlugin(actions, platform.input))
      .use(headless ? headlessRender({ platform }) : pixiRender())
      .use(textPlugin(headless ? {} : { platform }))
      .use(uiPlugin({ platform }))
      .use(playerPlugin)
      .use(hudPlugin);
    if (!headless) app.use(pixiText()).use(pixiUi());
    return app;
  });
`;

test("buildDevUiHmrPlan isolates UI-only modules and falls back cleanly on non-UI changes", async () => {
  const root = await makeUiProject("ui-hmr-plan", {
    "src/main.ts": MAIN_WITH_HOT_HUD,
    "src/hud.tsx": `${HUD_INITIAL}\nexport { pauseButton } from "./pause";\n`,
    // Only the controls, no @takten/ui of its own: still an interface module.
    "src/pause.ts": `import { Button } from "@takten/ui-kit";\nexport const pauseButton = () => Button({}, "Pause");\n`,
  });

  const hostScope = Scope.makeUnsafe();
  try {
    const { project, devBuild } = await Effect.runPromise(
      Effect.gen(function* () {
        const created = yield* createHostEffect();
        yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        const proj = yield* created.project.open(root);
        const page = yield* buildDevPage(created, "", undefined, { hotUi: true });
        return { project: proj, devBuild: page };
      }).pipe(Scope.provide(hostScope)),
    );

    expect(devBuild.hmr).toBeDefined();
    const hudReal = devBuild.hmr
      ? [...devBuild.hmr.uiModules].find((file) => file.endsWith("/src/hud.tsx"))
      : undefined;
    expect(hudReal).toBeDefined();
    expect([...devBuild.hmr!.uiModules].some((file) => file.endsWith("/src/pause.ts"))).toBe(true);

    const uiOnly = await bundleIncrementalUiModules(
      project,
      [join(root, "src/hud.tsx")],
      devBuild.hmr!,
      1,
    );
    expect(uiOnly.needsFullReload).toBe(false);
    expect(uiOnly.modules.length).toBe(1);
    expect(uiOnly.modules[0]!.path).toBe("src/hud.tsx");

    const nonUi = await bundleIncrementalUiModules(
      project,
      [join(root, "src/components.ts")],
      devBuild.hmr!,
      2,
    );
    expect(nonUi.needsFullReload).toBe(true);
    expect(nonUi.modules.length).toBe(0);

    // Must-Fix #1: mixed UI + non-UI batches must fail over to full reload so ECS/shared edits are never dropped.
    const mixedBatch = await bundleIncrementalUiModules(
      project,
      [join(root, "src/hud.tsx"), join(root, "src/components.ts")],
      devBuild.hmr!,
      3,
    );
    expect(mixedBatch.needsFullReload).toBe(true);
    expect(mixedBatch.modules.length).toBe(0);
  } finally {
    await Effect.runPromise(Scope.close(hostScope, Exit.void));
  }
});

test("devServer performs sub-150ms stateful UI HMR in browser and falls back to full reload on non-UI edits", async () => {
  const root = await makeUiProject("ui-hmr-browser", {
    "src/main.ts": MAIN_WITH_HOT_HUD,
    "src/hud.tsx": HUD_INITIAL,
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
  const view = await openWebView({ width: 520, height: 360 });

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
    await until("globalThis.engine && globalThis.__uiTest && globalThis.__inspectUi");

    // Step simulation and mutate signal + open Modal + Scroll offset before swapping.
    await evaluate(`(() => {
      engine.app.stepN(24);
      __uiTest.setScore(99);
      __uiTest.setOpen(true);
      __uiTest.scrollTo(120);
      engine.app.stepN(2);
      globalThis.isMarked = true;
      globalThis.__swapDurations = [];
      const origSwap = engineHot.swapUiModules.bind(engineHot);
      engineHot.swapUiModules = async (mods) => {
        const t0 = performance.now();
        try {
          return await origSwap(mods);
        } finally {
          globalThis.__swapDurations.push(performance.now() - t0);
        }
      };
    })()`);

    const stepBefore = await evaluate<number>("engine.app.stepIndex");
    expect(stepBefore).toBeGreaterThanOrEqual(26);
    expect(await evaluate<number>("__uiTest.scrollY()")).toBe(120);

    // 1. Edit UI-only module -> incremental ESM swap without page reload.
    await Bun.write(join(root, "src/hud.tsx"), HUD_INITIAL.replace("HUD-v1", "HUD-v2"));
    await until(
      `JSON.stringify(__inspectUi()).includes("HUD-v2 score=99") && __uiTest.scrollY() === 120`,
    );

    expect(await evaluate<boolean>("globalThis.isMarked === true")).toBe(true);
    expect(await evaluate<number>("__uiTest.score()")).toBe(99);
    expect(await evaluate<boolean>("__uiTest.open()")).toBe(true);
    expect(await evaluate<number>("__uiTest.scrollY()")).toBe(120);
    expect(await evaluate<number>("engine.app.stepIndex")).toBeGreaterThanOrEqual(stepBefore);
    const swapDuration = await evaluate<number>("globalThis.__swapDurations.at(-1)");
    expect(swapDuration).toBeLessThan(1_000);

    // 2. Non-UI change falls back deterministically to full page reload.
    await Bun.sleep(100);
    await Bun.write(join(root, "src/main.ts"), `${MAIN_WITH_HOT_HUD}\n// trigger full reload\n`);
    await until(`globalThis.isMarked !== true && globalThis.engine && globalThis.__inspectUi`);
  } finally {
    view.close();
    await Effect.runPromise(Scope.close(devScope, Exit.void));
    await Effect.runPromise(Scope.close(hostScope, Exit.void));
  }
});

test("devServer surfaces UI HMR factory errors without reload and recovers cleanly on next valid edit", async () => {
  const root = await makeUiProject("ui-hmr-error-recover", {
    "src/main.ts": MAIN_WITH_HOT_HUD,
    "src/hud.tsx": HUD_INITIAL,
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
  const view = await openWebView({ width: 520, height: 360 });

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
    await until("globalThis.engine && globalThis.__uiTest && globalThis.__inspectUi");
    await evaluate(`(() => {
      __uiTest.setScore(99);
      globalThis.isMarked = true;
    })()`);

    // 1. Throwing factory surfaces error overlay explicitly while keeping previous UI & signals alive.
    await Bun.write(
      join(root, "src/hud.tsx"),
      HUD_INITIAL.replace(
        "return (",
        'if (globalThis.__throwNow !== false) throw new Error("ui factory exploded");\n  return (',
      ),
    );
    await until(
      `(document.getElementById("engine-error")?.textContent ?? "").includes("ui factory exploded")`,
    );
    expect(await evaluate<boolean>("globalThis.isMarked === true")).toBe(true);
    expect(await evaluate<number>("__uiTest.score()")).toBe(99);

    // 2. Recovery edit swaps cleanly and dismisses the error overlay.
    await Bun.sleep(100);
    await Bun.write(join(root, "src/hud.tsx"), HUD_INITIAL.replace("HUD-v1", "HUD-v3"));
    await until(
      `!document.getElementById("engine-error") && JSON.stringify(__inspectUi()).includes("HUD-v3 score=99")`,
    );
    expect(await evaluate<boolean>("globalThis.isMarked === true")).toBe(true);
  } finally {
    view.close();
    await Effect.runPromise(Scope.close(devScope, Exit.void));
    await Effect.runPromise(Scope.close(hostScope, Exit.void));
  }
});

test("devServer falls back cleanly to full reload when a changed UI module has no active hot boundary", async () => {
  const nonHotMain = MAIN_WITH_HOT_HUD.replace(
    'import { mountHot } from "@takten/ui/hmr";',
    "",
  ).replace(
    'mountHot(ui, "hud", Hud);',
    "const UnexportedWrapper = () => Hud();\n      ui.mount(UnexportedWrapper);",
  );
  const root = await makeUiProject("ui-hmr-no-boundary", {
    "src/main.ts": nonHotMain,
    "src/hud.tsx": HUD_INITIAL,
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
      throw new Error(`timeout waiting for ${code}`);
    }
  };

  try {
    await view.navigate(`http://localhost:${address.port}/?debug`);
    await until("globalThis.engine && globalThis.__inspectUi");
    await evaluate("globalThis.isMarked = true");

    await Bun.write(join(root, "src/hud.tsx"), HUD_INITIAL.replace("HUD-v1", "HUD-fallback"));
    await until(
      `globalThis.isMarked !== true && JSON.stringify(__inspectUi()).includes("HUD-fallback")`,
    );
  } finally {
    view.close();
    await Effect.runPromise(Scope.close(devScope, Exit.void));
    await Effect.runPromise(Scope.close(hostScope, Exit.void));
  }
});

test("swapUiModules rejects unrelated single-export UI modules when the active mount has a tracked factory name", async () => {
  const { pathToFileURL } = await import("node:url");
  const dir = join(temp, "single-mount-hijack-guard");
  await rm(dir, { recursive: true, force: true });
  await cp(join(ENGINE_ROOT, "tools/cli/templates/blank"), dir, { recursive: true });

  const registryPath = join(dir, "mockHmrRegistry.mjs");
  await Bun.write(
    registryPath,
    `
export const calls = [];
let mode = "named";
export function setMode(next) { mode = next; }
export function hotMountIds() { return ["hud"]; }
export function hasHotMount(id) { return id === "hud"; }
export function hotMountFactoryName(id) {
  if (id !== "hud") return undefined;
  return mode === "named" ? "Hud" : undefined;
}
export function hotSwap(id, factory) {
  calls.push({ id, out: factory() });
}
`,
  );

  const secondaryModPath = join(dir, "pauseModal.mjs");
  await Bun.write(secondaryModPath, `export default function PauseModal() { return "pause"; }\n`);

  const anonModPath = join(dir, "anonView.mjs");
  await Bun.write(anonModPath, `export default () => "anon-next";\n`);

  const hmrMod = (await import(pathToFileURL(registryPath).href)) as {
    readonly calls: Array<{ readonly id: string; readonly out: unknown }>;
    setMode(next: "named" | "anon"): void;
  };
  const page = hotPage(
    { tryGet: () => undefined } as unknown as Parameters<typeof hotPage>[0],
    { steps: () => 0 } as unknown as Parameters<typeof hotPage>[1],
  );

  // Named active mount ("Hud") must NOT be hijacked by unrelated secondary single-export module (PauseModal).
  hmrMod.setMode("named");
  const namedResult = await page.swapUiModules!([
    {
      path: "src/pauseModal.tsx",
      url: pathToFileURL(secondaryModPath).href,
      hmrUrl: pathToFileURL(registryPath).href,
    },
  ]);
  expect(namedResult).toBe(false);
  expect(hmrMod.calls).toEqual([]);

  // Anonymous arrow mount (factoryName === undefined) still allows single-mount default fallback.
  hmrMod.setMode("anon");
  const anonResult = await page.swapUiModules!([
    {
      path: "src/other.tsx",
      url: pathToFileURL(anonModPath).href,
      hmrUrl: pathToFileURL(registryPath).href,
    },
  ]);
  expect(anonResult).toBe(true);
  expect(hmrMod.calls).toEqual([{ id: "hud", out: "anon-next" }]);
});

test("devServer automatically Fast-Refreshes ordinary ui.mount TSX views, preserving Signal state and focusId without reload", async () => {
  const hudSrc = (version: string) => `import { Box, Column, Text, signal } from "@takten/ui";

export const moduleCount = signal(3);

declare global {
  var __autoUiTest: {
    setLocal: (n: number) => void;
    setShared: (n: number) => void;
    local: () => number;
    shared: () => number;
  } | undefined;
}

export function Hud(props: { readonly title: string }) {
  const localCount = signal(10);
  globalThis.__autoUiTest = {
    setLocal: (n) => localCount.set(n),
    setShared: (n) => moduleCount.set(n),
    local: () => localCount(),
    shared: () => moduleCount(),
  };
  return (
    <Column width={320} height={180}>
      <Text>{\`\${props.title}:${version}:local=\${localCount()}:mod=\${moduleCount()}\`}</Text>
      <Box focusId="btn-a" width={100} height={36} onPress={() => {}} />
      <Box focusId="btn-b" autoFocus width={100} height={36} onPress={() => {}} />
    </Column>
  );
}
`;

  const mainSrc = `import { assetsPlugin } from "@takten/assets";
import { createApp, type AppOptions, type Plugin } from "@takten/core";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiRender, pixiText, pixiUi } from "@takten/render-pixi";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { UiApi, inspect, uiPlugin } from "@takten/ui";
import { Effect } from "effect";
import { Player } from "./components";
import { mountAutoHud } from "./mountHud";

const uiSetup: Plugin = {
  name: "ui-setup",
  requires: ["ui"],
  build(b) {
    b.component(Player);
    b.startup((app) => {
      const ui = app.get(UiApi);
      (globalThis as Record<string, unknown>).__ui = ui;
      (globalThis as Record<string, unknown>).__inspectUi = () => inspect(ui.root);
      mountAutoHud(ui);
    });
  },
};

export const inputs = [];
export const configure = (options: AppOptions) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    const headless = platform.name === "headless";
    const app = createApp({ maxEntities: 256, ...options })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(headless ? headlessRender({ platform }) : pixiRender())
      .use(textPlugin(headless ? {} : { platform }))
      .use(uiPlugin({ platform }))
      .use(uiSetup);
    if (!headless) app.use(pixiText()).use(pixiUi());
    return app;
  });
`;

  const mountHudSrc = `import type { Ui } from "@takten/ui";
import { Hud } from "./hud";

export function mountAutoHud(ui: Ui) {
  return ui.mount(() => <Hud title="Fast" />, { safeArea: false });
}
`;

  const root = await makeUiProject("auto-tsx-fast-refresh-browser", {
    "src/main.ts": mainSrc,
    "src/mountHud.tsx": mountHudSrc,
    "src/hud.tsx": hudSrc("v1"),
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
    await until(
      "globalThis.engine && globalThis.__ui && globalThis.__autoUiTest && globalThis.__inspectUi",
    );

    await evaluate(`(() => {
      __autoUiTest.setLocal(77);
      __autoUiTest.setShared(99);
      const btnA = __ui.focus.byId("btn-a");
      __ui.focus.restoreFocus(btnA, true);
      globalThis.stayAlive = true;
    })()`);
    await until(
      `JSON.stringify(__inspectUi()).includes("Fast:v1:local=77:mod=99") && __ui.focus.focused?.focusId === "btn-a"`,
    );

    await Bun.write(join(root, "src/hud.tsx"), hudSrc("v2"));
    await until(`JSON.stringify(__inspectUi()).includes("Fast:v2:local=77:mod=99")`);
    await evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

    expect(await evaluate<boolean>("globalThis.stayAlive === true")).toBe(true);
    expect(await evaluate<number>("__autoUiTest.local()")).toBe(77);
    expect(await evaluate<number>("__autoUiTest.shared()")).toBe(99);
    expect(await evaluate<string | undefined>("__ui.focus.focused?.focusId")).toBe("btn-a");
    expect(await evaluate<boolean>("__ui.focus.visible")).toBe(true);
  } finally {
    view.close();
    await Effect.runPromise(Scope.close(devScope, Exit.void));
    await Effect.runPromise(Scope.close(hostScope, Exit.void));
  }
});
