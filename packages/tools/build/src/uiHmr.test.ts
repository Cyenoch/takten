import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHostEffect,
  ENGINE_ROOT,
  openWebView,
  type EffectRouteHandler,
  type ServerServiceShape,
  type ToolHost,
} from "@takten/tools-host";
import { Effect, Exit, Scope } from "effect";

import { buildDevPage } from "./devPage";
import { bundleIncrementalUiModules } from "./hmrUi";
import {
  AssetsServiceKey,
  BuildServiceKey,
  buildTools,
  startDevServer,
  type DevServerServices,
} from "./index";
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

interface DevRouteHooks {
  readonly code?: (
    request: Request,
    name: string,
    handle: EffectRouteHandler,
  ) => Response | Promise<Response>;
  readonly events?: (
    request: Request,
    name: string,
    handle: EffectRouteHandler,
  ) => Response | Promise<Response>;
}

async function devServicesWithHooks(
  host: ToolHost,
  hooks: DevRouteHooks,
): Promise<DevServerServices> {
  const [assets, build] = await Promise.all([
    Effect.runPromise(host.service(AssetsServiceKey)),
    Effect.runPromise(host.service(BuildServiceKey)),
  ]);
  const server: ServerServiceShape = {
    route(path, handle, owner) {
      if (path === "/code/*" && hooks.code !== undefined) {
        const code = hooks.code;
        return host.server.route(path, (request, name) => code(request, name, handle), owner);
      }
      if (path === "/_engine/events" && hooks.events !== undefined) {
        const events = hooks.events;
        return host.server.route(path, (request, name) => events(request, name, handle), owner);
      }
      return host.server.route(path, handle, owner);
    },
    socket: host.server.socket,
    listen: host.server.listen,
  };
  return { project: host.project, assets, build, server };
}

function observeSseEvents(
  handle: EffectRouteHandler,
  onEvent: (change: Record<string, unknown>) => void,
): EffectRouteHandler {
  return async (request, name) => {
    const response = await handle(request, name);
    const body = response.body;
    if (body === null) return response;
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let buffered = "";
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        const raw: unknown = value;
        const bytes = typeof raw === "string" ? encoder.encode(raw) : (raw as Uint8Array);
        controller.enqueue(bytes);
        buffered += decoder.decode(bytes, { stream: true });
        for (let at = buffered.indexOf("\n\n"); at >= 0; at = buffered.indexOf("\n\n")) {
          const frame = buffered.slice(0, at);
          buffered = buffered.slice(at + 2);
          for (const line of frame.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            onEvent(JSON.parse(line.slice(6)) as Record<string, unknown>);
          }
        }
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
    return new Response(stream, { status: response.status, headers: response.headers });
  };
}

async function waitForHostCondition(
  condition: () => boolean,
  label: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(10);
  }
}

async function openUiHmrPage(
  root: string,
  options: {
    readonly hooks?: DevRouteHooks;
    readonly width?: number;
    readonly height?: number;
  } = {},
) {
  const hostScope = Scope.makeUnsafe();
  const host = await Effect.runPromise(
    Effect.gen(function* () {
      const created = yield* createHostEffect();
      yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
      yield* created.project.open(root);
      return created;
    }).pipe(Scope.provide(hostScope)),
  );
  const services =
    options.hooks === undefined ? host : await devServicesWithHooks(host, options.hooks);
  const address = await steadyAddress("localhost");
  const devScope = Scope.makeUnsafe();
  const server = await Effect.runPromise(
    startDevServer(services, {
      port: 0,
      hostname: "localhost",
      watchEngine: false,
      onError() {},
    }).pipe(Scope.provide(devScope)),
  );
  address.leadTo(Number(new URL(server.url).port));
  const view = await openWebView({
    width: options.width ?? 520,
    height: options.height ?? 360,
  });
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
  const close = async () => {
    view.close();
    await Effect.runPromise(Scope.close(devScope, Exit.void));
    await Effect.runPromise(Scope.close(hostScope, Exit.void));
  };
  try {
    await view.navigate(`http://localhost:${address.port}/?debug`);
    await until("globalThis.engine && globalThis.__uiTest && globalThis.__inspectUi");
    return { evaluate, until, close };
  } catch (error) {
    await close();
    throw error;
  }
}

interface SwapRecord {
  readonly paths: readonly string[];
  readonly urls: readonly string[];
  readonly duration?: number;
  readonly ok?: boolean;
  readonly error?: string;
}

const SWAP_RECORDER_SCRIPT = `(() => {
  globalThis.__swapRecords = [];
  globalThis.__swapWaiters = new Set();
  globalThis.__armSwapWait = (count) => new Promise((resolve, reject) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      const records = globalThis.__swapRecords;
      if (records.length >= count && records.slice(0, count).every((record) => typeof record.duration === "number")) {
        settled = true;
        clearTimeout(timer);
        globalThis.__swapWaiters.delete(finish);
        resolve(records.slice(0, count));
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      globalThis.__swapWaiters.delete(finish);
      reject(new Error("timed out waiting for " + count + " UI HMR swap(s): " + JSON.stringify(globalThis.__swapRecords)));
    }, 20000);
    globalThis.__swapWaiters.add(finish);
    finish();
  });
  const origSwap = engineHot.swapUiModules.bind(engineHot);
  engineHot.swapUiModules = async (mods) => {
    const record = {
      paths: mods.map((mod) => mod.path),
      urls: mods.map((mod) => mod.url),
      duration: undefined,
      ok: undefined,
      error: undefined,
    };
    globalThis.__swapRecords.push(record);
    const startedAt = performance.now();
    try {
      const ok = await origSwap(mods);
      record.ok = ok;
      return ok;
    } catch (error) {
      record.error = String(error);
      throw error;
    } finally {
      record.duration = performance.now() - startedAt;
      for (const waiter of [...globalThis.__swapWaiters]) waiter();
    }
  };
})()`;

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
          <Box focusId="hud-dialog-action" width={90} height={20} onPress={() => {}} />
        </Box>
      </Modal>
    </Column>
  );
}
`;

const HUD_WITH_SLOW_DEP = HUD_INITIAL.replace(
  'import { hotSignal } from "@takten/ui/hmr";',
  'import { hotSignal } from "@takten/ui/hmr";\nimport { SlowBadge } from "./hudSlow";',
).replace("<Scroll", "{SlowBadge()}\n      <Scroll");

const SLOW_DEP = `import { Box } from "@takten/ui";

const delayMs =
  (globalThis as { __hmrDependencyDelayMs?: number }).__hmrDependencyDelayMs ?? 0;
if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));

export const SlowBadge = () => Box({ width: 8, height: 8 });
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

const MAIN_WITH_HOT_HUD_HEADLESS = MAIN_WITH_HOT_HUD.replace(
  'const headless = platform.name === "headless";',
  "const headless = true;",
);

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
  // Timing covers real browser ESM loading and commit; headless rendering avoids unrelated software-WebGL contention.
  const root = await makeUiProject("ui-hmr-browser", {
    "src/main.ts": MAIN_WITH_HOT_HUD_HEADLESS,
    "src/hud.tsx": HUD_INITIAL,
  });
  const page = await openUiHmrPage(root);
  try {
    // Step simulation and mutate signal + open Modal + Scroll offset before swapping.
    await page.evaluate(`(() => {
      engine.app.stepN(24);
      __uiTest.setScore(99);
      __uiTest.setOpen(true);
      __uiTest.scrollTo(120);
      const action = __ui.focus.byId("hud-dialog-action");
      __ui.focus.restoreFocus(action, true);
      engine.app.stepN(2);
      globalThis.isMarked = true;
      ${SWAP_RECORDER_SCRIPT}
    })()`);

    const stepBefore = await page.evaluate<number>("engine.app.stepIndex");
    expect(stepBefore).toBeGreaterThanOrEqual(26);
    expect(await page.evaluate<number>("__uiTest.scrollY()")).toBe(120);
    expect(await page.evaluate<string | undefined>("__ui.focus.focused?.focusId")).toBe(
      "hud-dialog-action",
    );
    expect(await page.evaluate<boolean>("__ui.focus.visible")).toBe(true);

    const assertRestored = async (version: string, records: number) => {
      await page.evaluate("engine.app.frame(0)");
      await page.until(`JSON.stringify(__inspectUi()).includes("${version} score=99")`);
      expect(await page.evaluate<boolean>("globalThis.isMarked === true")).toBe(true);
      expect(await page.evaluate<number>("__uiTest.score()")).toBe(99);
      expect(await page.evaluate<boolean>("__uiTest.open()")).toBe(true);
      expect(await page.evaluate<number>("__uiTest.scrollY()")).toBe(120);
      expect(await page.evaluate<string | undefined>("__ui.focus.focused?.focusId")).toBe(
        "hud-dialog-action",
      );
      expect(await page.evaluate<boolean>("__ui.focus.visible")).toBe(true);
      expect(await page.evaluate<number>("engine.app.stepIndex")).toBeGreaterThanOrEqual(
        stepBefore,
      );
      expect(await page.evaluate<number>("globalThis.__swapRecords.length")).toBe(records);
    };

    // 1. First complete update, recording module loading, dependency execution, and commit.
    const firstWait = page.evaluate<SwapRecord[]>("globalThis.__armSwapWait(1)");
    await Bun.write(join(root, "src/hud.tsx"), HUD_INITIAL.replace("HUD-v1", "HUD-v2"));
    const firstRecords = await firstWait;
    expect(firstRecords[0]?.ok).toBe(true);
    expect(firstRecords[0]?.urls[0]).toContain("/code/_hmr/1-");
    expect(firstRecords[0]?.duration).toBeLessThan(150);
    await assertRestored("HUD-v2", 1);

    // 2. Second complete update, independently recorded and measured.
    const secondWait = page.evaluate<SwapRecord[]>("globalThis.__armSwapWait(2)");
    await Bun.write(join(root, "src/hud.tsx"), HUD_INITIAL.replace("HUD-v1", "HUD-v3"));
    const records = await secondWait;
    const measured = records[1];
    expect(measured?.paths).toEqual(["src/hud.tsx"]);
    expect(measured?.urls[0]).toContain("/code/_hmr/2-");
    expect(measured?.ok).toBe(true);
    expect(measured?.duration).toBeLessThan(150);
    await assertRestored("HUD-v3", 2);

    // 3. Non-UI change falls back deterministically to full page reload.
    await Bun.sleep(100);
    await Bun.write(
      join(root, "src/main.ts"),
      `${MAIN_WITH_HOT_HUD_HEADLESS}\n// trigger full reload\n`,
    );
    await page.until(`globalThis.isMarked !== true && globalThis.engine && globalThis.__inspectUi`);
  } finally {
    await page.close();
  }
});

test("UI HMR timing includes module loading and dependency execution delays", async () => {
  const root = await makeUiProject("ui-hmr-delay-probes", {
    "src/main.ts": MAIN_WITH_HOT_HUD_HEADLESS,
    "src/hud.tsx": HUD_WITH_SLOW_DEP,
    "src/hudSlow.ts": SLOW_DEP,
  });
  let delayedFirstLoad = false;
  const page = await openUiHmrPage(root, {
    hooks: {
      code: async (request, name, handle) => {
        if (!delayedFirstLoad && name.includes("_hmr/1-")) {
          delayedFirstLoad = true;
          await Bun.sleep(300);
        }
        return handle(request, name);
      },
    },
  });
  try {
    await page.evaluate(`(() => {
      globalThis.isMarked = true;
      ${SWAP_RECORDER_SCRIPT}
    })()`);

    const loadWait = page.evaluate<SwapRecord[]>("globalThis.__armSwapWait(1)");
    await Bun.write(join(root, "src/hud.tsx"), HUD_WITH_SLOW_DEP.replace("HUD-v1", "HUD-v2"));
    const loadRecords = await loadWait;
    expect(loadRecords[0]?.ok).toBe(true);
    expect(loadRecords[0]?.urls[0]).toContain("/code/_hmr/1-");
    expect(loadRecords[0]?.duration).toBeGreaterThanOrEqual(290);
    expect(loadRecords[0]?.duration).toBeGreaterThan(150);
    await page.evaluate("engine.app.frame(0)");
    expect(await page.evaluate<boolean>(`JSON.stringify(__inspectUi()).includes("HUD-v2")`)).toBe(
      true,
    );

    await page.evaluate("globalThis.__hmrDependencyDelayMs = 300");
    const depWait = page.evaluate<SwapRecord[]>("globalThis.__armSwapWait(2)");
    await Bun.write(join(root, "src/hud.tsx"), HUD_WITH_SLOW_DEP.replace("HUD-v1", "HUD-v3"));
    const depRecords = await depWait;
    expect(depRecords[1]?.ok).toBe(true);
    expect(depRecords[1]?.urls[0]).toContain("/code/_hmr/2-");
    expect(depRecords[1]?.duration).toBeGreaterThanOrEqual(290);
    expect(depRecords[1]?.duration).toBeGreaterThan(150);
    await page.evaluate("engine.app.frame(0)");
    expect(await page.evaluate<boolean>(`JSON.stringify(__inspectUi()).includes("HUD-v3")`)).toBe(
      true,
    );
    expect(await page.evaluate<boolean>("globalThis.isMarked === true")).toBe(true);
  } finally {
    await page.close();
  }
});

test("rapid UI edits with a delayed first response settle on the latest version", async () => {
  const root = await makeUiProject("ui-hmr-rapid-edits", {
    "src/main.ts": MAIN_WITH_HOT_HUD_HEADLESS,
    "src/hud.tsx": HUD_INITIAL,
  });
  let firstRequestSeenResolve!: () => void;
  const firstRequestSeen = new Promise<void>((resolve) => {
    firstRequestSeenResolve = resolve;
  });
  let releaseFirstResolve!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirstResolve = resolve;
  });
  let firstReleased = false;
  const releaseFirst = () => {
    if (firstReleased) return;
    firstReleased = true;
    releaseFirstResolve();
  };
  let secondUiMessageSent = false;
  const page = await openUiHmrPage(root, {
    hooks: {
      code: async (request, name, handle) => {
        if (name.includes("_hmr/1-")) {
          firstRequestSeenResolve();
          await firstGate;
        }
        return handle(request, name);
      },
      events: (request, name, handle) =>
        observeSseEvents(handle, (change) => {
          const uiModules = change.uiModules;
          if (
            Array.isArray(uiModules) &&
            uiModules.some((module) => {
              if (module === null || typeof module !== "object") return false;
              const url = (module as { readonly url?: unknown }).url;
              return typeof url === "string" && url.includes("_hmr/2-");
            })
          ) {
            secondUiMessageSent = true;
          }
        })(request, name),
    },
  });
  try {
    await page.evaluate(`(() => {
      engine.app.stepN(24);
      __uiTest.setScore(99);
      __uiTest.setOpen(true);
      __uiTest.scrollTo(120);
      const action = __ui.focus.byId("hud-dialog-action");
      __ui.focus.restoreFocus(action, true);
      engine.app.stepN(2);
      globalThis.isMarked = true;
      ${SWAP_RECORDER_SCRIPT}
    })()`);
    const stepBefore = await page.evaluate<number>("engine.app.stepIndex");

    await Bun.write(join(root, "src/hud.tsx"), HUD_INITIAL.replace("HUD-v1", "HUD-v2"));
    await firstRequestSeen;
    await Bun.write(join(root, "src/hud.tsx"), HUD_INITIAL.replace("HUD-v1", "HUD-v3"));
    await waitForHostCondition(() => secondUiMessageSent, "second UI HMR message");
    await page.until("globalThis.__swapRecords.length >= 2");
    const settleDeadline = Date.now() + 1_500;
    while (
      Date.now() < settleDeadline &&
      !(await page.evaluate<boolean>("globalThis.__swapRecords[1]?.duration !== undefined"))
    ) {
      await Bun.sleep(10);
    }
    releaseFirst();

    const records = await page.evaluate<SwapRecord[]>("globalThis.__armSwapWait(2)");
    expect(records.map((record) => record.urls[0])).toEqual([
      expect.stringContaining("/code/_hmr/1-"),
      expect.stringContaining("/code/_hmr/2-"),
    ]);
    expect(records.map((record) => record.ok)).toEqual([true, true]);
    await page.evaluate("engine.app.frame(0)");
    await page.until(`JSON.stringify(__inspectUi()).includes("HUD-v3 score=99")`);
    expect(await page.evaluate<boolean>("globalThis.isMarked === true")).toBe(true);
    expect(await page.evaluate<number>("__uiTest.score()")).toBe(99);
    expect(await page.evaluate<boolean>("__uiTest.open()")).toBe(true);
    expect(await page.evaluate<number>("__uiTest.scrollY()")).toBe(120);
    expect(await page.evaluate<string | undefined>("__ui.focus.focused?.focusId")).toBe(
      "hud-dialog-action",
    );
    expect(await page.evaluate<boolean>("__ui.focus.visible")).toBe(true);
    expect(await page.evaluate<number>("engine.app.stepIndex")).toBeGreaterThanOrEqual(stepBefore);
  } finally {
    releaseFirst();
    await page.close();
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

test("swapUiModules serializes rapid multi-module updates and recovers after async failures", async () => {
  const { pathToFileURL } = await import("node:url");
  const dir = join(temp, "serialized-swap-queue");
  await rm(dir, { recursive: true, force: true });
  await cp(join(ENGINE_ROOT, "tools/cli/templates/blank"), dir, { recursive: true });

  const registryPath = join(dir, "mockQueueRegistry.mjs");
  await Bun.write(
    registryPath,
    `export const calls = [];
export function hotMountIds() { return ["hud", "aside"]; }
export function hasHotMount(id) { return id === "hud" || id === "aside"; }
export function hotMountFactoryName(id) {
  if (id === "hud") return "Hud";
  if (id === "aside") return "Aside";
  return undefined;
}
export function hotSwap(id, factory) { calls.push({ id, out: factory() }); }
`,
  );
  const writeModule = async (name: string, source: string) => {
    const path = join(dir, name);
    await Bun.write(path, source);
    return pathToFileURL(path).href;
  };
  const slowHud = await writeModule(
    "slowHud.mjs",
    `await new Promise((resolve) => setTimeout(resolve, 200));\nexport function Hud() { return "v2-hud"; }\n`,
  );
  const slowAside = await writeModule(
    "slowAside.mjs",
    `await new Promise((resolve) => setTimeout(resolve, 150));\nexport function Aside() { return "v2-aside"; }\n`,
  );
  const fastHud = await writeModule("fastHud.mjs", `export function Hud() { return "v3-hud"; }\n`);
  const fastAside = await writeModule(
    "fastAside.mjs",
    `export function Aside() { return "v3-aside"; }\n`,
  );
  const broken = await writeModule("broken.mjs", `throw new Error("async module failure");\n`);

  const hmrMod = (await import(pathToFileURL(registryPath).href)) as {
    readonly calls: Array<{ readonly id: string; readonly out: unknown }>;
  };
  const page = hotPage(
    { tryGet: () => undefined } as unknown as Parameters<typeof hotPage>[0],
    { steps: () => 0 } as unknown as Parameters<typeof hotPage>[1],
  );
  const hmrUrl = pathToFileURL(registryPath).href;
  const first = page.swapUiModules!([
    { path: "src/hud.tsx", url: slowHud, hmrUrl },
    { path: "src/aside.tsx", url: slowAside, hmrUrl },
  ]);
  const second = page.swapUiModules!([
    { path: "src/hud.tsx", url: fastHud, hmrUrl },
    { path: "src/aside.tsx", url: fastAside, hmrUrl },
  ]);
  expect(await first).toBe(true);
  expect(await second).toBe(true);
  expect(hmrMod.calls).toEqual([
    { id: "hud", out: "v2-hud" },
    { id: "aside", out: "v2-aside" },
    { id: "hud", out: "v3-hud" },
    { id: "aside", out: "v3-aside" },
  ]);

  const failed = page.swapUiModules!([{ path: "src/hud.tsx", url: broken, hmrUrl }]);
  const recovered = page.swapUiModules!([{ path: "src/hud.tsx", url: fastHud, hmrUrl }]);
  await expect(failed).rejects.toThrow("async module failure");
  expect(await recovered).toBe(true);
  expect(hmrMod.calls.at(-1)).toEqual({ id: "hud", out: "v3-hud" });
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
