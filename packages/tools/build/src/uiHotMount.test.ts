import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHostEffect, ENGINE_ROOT, openWebView } from "@takten/tools-host";
import { Effect, Exit, Scope } from "effect";

import { bundleCode, bundleCodeEntries, gameEntry } from "./bundle";
import { buildDevPage } from "./devPage";
import { DOC_STUBS } from "./engineResolver";
import { bundleIncrementalUiModules } from "./hmrUi";
import { buildTools, startDevServer } from "./index";
import { hotPage } from "./runtime/hotReload";
import { steadyAddress } from "./steadyAddress";
import { transformUiHotMountSource } from "./uiHotMountTransform";

setDefaultTimeout(60_000);

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-ui-hot-mount-test-"));
});
afterAll(async () => {
  await rm(temp, { recursive: true, force: true });
});

async function makeProject(name: string, files: Record<string, string>) {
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
  const hostScope = Scope.makeUnsafe();
  const opened = await Effect.runPromise(
    Effect.gen(function* () {
      const host = yield* createHostEffect();
      yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
      const project = yield* host.project.open(root);
      return { host, project };
    }).pipe(Scope.provide(hostScope)),
  );
  return {
    root,
    ...opened,
    close: () => Effect.runPromise(Scope.close(hostScope, Exit.void)),
  };
}

test("dev transform derives modulePath and exportName for named, aliased, default, namespace, and local exported views", async () => {
  const ctx = await makeProject("dev-derive-meta", {
    "src/named.tsx": `import { Text } from "@takten/ui";\nexport function NamedView(props: { label: string }) { return <Text>{props.label}</Text>; }\n`,
    "src/aliased.tsx": `import { Text } from "@takten/ui";\nexport function Foo(props: { n: number }) { return <Text>{String(props.n)}</Text>; }\n`,
    "src/def.tsx": `import { Text } from "@takten/ui";\nexport default function DefaultPanel() { return <Text>Def</Text>; }\n`,
    "src/ns.tsx": `import { Text } from "@takten/ui";\nexport function MiniMap() { return <Text>Map</Text>; }\n`,
    "src/caller.ts": `
import { mountHot } from "@takten/ui";
import { mountHot as mh } from "@takten/ui/hmr";
import { NamedView } from "./named";
import { Foo as Bar } from "./aliased";
import DefaultPanel from "./def";
import * as NsViews from "./ns";

export function LocalView() { return null as never; }
function HiddenLocal() { return null as never; }
export { HiddenLocal as AliasedLocal };
function DefaultLocal() { return null as never; }
export default DefaultLocal;

export function mountAll(ui: any) {
  mountHot(ui, "named", NamedView, { label: "ok" });
  mh(ui, "aliased", Bar, { n: 2 }, { safeArea: false });
  mountHot(ui, "def", DefaultPanel);
  mountHot(ui, "ns", NsViews.MiniMap);
  mountHot(ui, "local", LocalView);
  mountHot(ui, "local-alias", HiddenLocal);
  mountHot(ui, "local-default", DefaultLocal);
}
`,
  });

  try {
    const callerPath = join(ctx.root, "src/caller.ts");
    const callerCode = await Bun.file(callerPath).text();
    const transformed = transformUiHotMountSource({
      project: ctx.project,
      filePath: callerPath,
      code: callerCode,
      mode: "dev",
    });

    expect(transformed.changed).toBe(true);
    expect(transformed.warnings).toEqual([]);
    expect(
      transformed.resolvedTargets.map((t) => ({
        id: t.id,
        modulePath: t.modulePath,
        exportName: t.exportName,
      })),
    ).toEqual([
      { id: "named", modulePath: "src/named.tsx", exportName: "NamedView" },
      { id: "aliased", modulePath: "src/aliased.tsx", exportName: "Foo" },
      { id: "def", modulePath: "src/def.tsx", exportName: "default" },
      { id: "ns", modulePath: "src/ns.tsx", exportName: "MiniMap" },
      { id: "local", modulePath: "src/caller.ts", exportName: "LocalView" },
      { id: "local-alias", modulePath: "src/caller.ts", exportName: "AliasedLocal" },
      { id: "local-default", modulePath: "src/caller.ts", exportName: "default" },
    ]);
    expect(transformed.code).toContain(
      'mountHot(ui, "named", NamedView, { label: "ok" }, undefined, {"modulePath":"src/named.tsx","exportName":"NamedView"})',
    );
    expect(transformed.code).toContain(
      'mh(ui, "aliased", Bar, { n: 2 }, { safeArea: false }, {"modulePath":"src/aliased.tsx","exportName":"Foo"})',
    );
    expect(transformed.code).toContain(
      'mountHot(ui, "def", DefaultPanel, undefined, undefined, {"modulePath":"src/def.tsx","exportName":"default"})',
    );
  } finally {
    await ctx.close();
  }
});

test("dev build emits clear warnings for unresolvable dynamic or unexported mountHot view expressions", async () => {
  const ctx = await makeProject("dev-warn-dynamic", {
    "src/hud.tsx": `import { Text } from "@takten/ui";\nexport function Hud() { return <Text>Hud</Text>; }\n`,
    "src/main.ts": `
import { createApp } from "@takten/core";
import { mountHot } from "@takten/ui";
import { Effect } from "effect";
import { Hud } from "./hud";

const PrivateView = () => Hud();

export function boot(ui: any, cond: boolean) {
  mountHot(ui, "inline", () => Hud());
  mountHot(ui, "cond", cond ? Hud : PrivateView);
  mountHot(ui, "priv", PrivateView);
}
export const configure = () => Effect.succeed(createApp());
`,
  });

  try {
    const bundle = await bundleCode(
      ctx.project,
      "web-dev",
      `import { boot } from ${JSON.stringify(join(ctx.root, "src/main.ts"))}; export { boot };`,
    );

    expect(bundle.warnings.length).toBe(3);
    for (const warning of bundle.warnings) {
      expect(warning.severity).toBe("warning");
      expect(warning.code).toBe("ui-hmr");
      expect(warning.file).toBe("src/main.ts");
      expect(warning.line).toBeGreaterThan(0);
    }
    expect(bundle.warnings[0]!.message).toContain("dynamic expression");
    expect(bundle.warnings[1]!.message).toContain("dynamic expression");
    expect(bundle.warnings[2]!.message).toContain('local binding "PrivateView" is not exported');

    const devPage = await Effect.runPromise(buildDevPage(ctx.host, "", undefined, { hotUi: true }));
    expect(devPage.warnings.length).toBeGreaterThanOrEqual(3);
    expect(devPage.warnings.some((w) => w.code === "ui-hmr")).toBe(true);
  } finally {
    await ctx.close();
  }
});

test("production builds strip mountHot to ui.mount and eliminate all hot-mount registry code from output", async () => {
  const ctx = await makeProject("prod-strip-hmr", {
    "src/hud.tsx": `
import { Text } from "@takten/ui";
import { hotSignal } from "@takten/ui/hmr";

export function Hud(props: { readonly title: string }) {
  const count = hotSignal(42, { name: "count" });
  return <Text>{\`\${props.title}:\${count()}\`}</Text>;
}
`,
    "src/main.ts": `
import { assetsPlugin } from "@takten/assets";
import { createApp, type AppOptions, type Plugin } from "@takten/core";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { Box, UiApi, mountHot, uiPlugin } from "@takten/ui";
import { mountHot as mountHotFromHmr } from "@takten/ui/hmr";
import { Effect } from "effect";
import { Hud } from "./hud";

const uiSetup: Plugin = {
  name: "ui-setup",
  requires: ["ui"],
  build(b) {
    b.startup((app) => {
      const ui = app.get(UiApi);
      mountHot(ui, "hud", Hud, { title: "ProdHud" });
      mountHotFromHmr(ui, "bg", () => Box({ width: 100, height: 100 }), undefined, { safeArea: false });
    });
  },
};

export const inputs = [];

export const configure = (options: AppOptions) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    return createApp({ maxEntities: 64, ...options })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform }))
      .use(uiSetup);
  });
`,
  });

  try {
    const prodModules = new Map(Object.entries(DOC_STUBS));
    const forbiddenArtifacts = [
      "createHotUiRegistry",
      "swapHotModule",
      "hotSwap",
      "unmountHot",
      "mountHot",
      "ui.hmr.scope",
      "[ui/hmr]",
      "HotScopeContext",
      "defaultRegistry",
    ];

    for (const minify of [false, true]) {
      const bundle = await bundleCode(
        ctx.project,
        "web",
        gameEntry(ctx.project, "web", { files: {}, regions: {} }),
        { minify, splitting: false, modules: prodModules },
      );

      expect(bundle.modules.some((p) => p.endsWith("/packages/features/ui/src/hmr.ts"))).toBe(
        false,
      );

      const text = await bundle.entry.text();
      for (const token of forbiddenArtifacts) {
        expect(text).not.toContain(token);
      }
      expect(text).toContain("ProdHud");
    }

    const wechatBundle = await bundleCode(
      ctx.project,
      "wechat",
      gameEntry(ctx.project, "wechat", { files: {}, regions: {} }),
      {
        modules: new Map([
          ...prodModules,
          ["__mini_game_start", `export const boot = { host: {}, start() {}, scope: undefined };`],
        ]),
        toolModules: new Set(["__mini_game_start"]),
      },
    );
    expect(wechatBundle.modules.some((p) => p.endsWith("/packages/features/ui/src/hmr.ts"))).toBe(
      false,
    );
    const wechatText = await wechatBundle.entry.text();
    for (const token of forbiddenArtifacts) {
      expect(wechatText).not.toContain(token);
    }

    // Exercise props and mount options in the stripped Web bundle.
    const prodCheckFile = join(ctx.root, "src/prodCheck.ts");
    await Bun.write(
      prodCheckFile,
      `
import { assetsPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { Box, UiApi, inspect, mountHot, uiPlugin } from "@takten/ui";
import { mountHot as mountHotFromHmr } from "@takten/ui/hmr";
import { Effect } from "effect";
import { Hud } from "./hud";

export function runProdCheck(platform: Parameters<typeof uiPlugin>[0]["platform"]) {
  return Effect.runSync(
    Effect.scoped(
      Effect.gen(function* () {
        const built = yield* buildApp(
          createApp({ maxEntities: 32 })
            .use(transformPlugin)
            .use(assetsPlugin)
            .use(headlessRender())
            .use(textPlugin())
            .use(uiPlugin({ platform })),
        );
        const ui = built.get(UiApi);
        const disposeHud = mountHot(ui, "hud", Hud, { title: "ProdHud" });
        const disposeBg = mountHotFromHmr(ui, "bg", () => Box({ width: 100, height: 100 }), undefined, { safeArea: false, exit: false });
        built.frame(1 / 60);
        const tree = inspect(ui.root);
        const content = ui.root.children[0]!;
        const hud = content.children[0];
        const topInsets = content.children.map((view) => ui.rectOf(view).y);
        disposeHud();
        disposeBg();
        const onlyHudFades = content.painted.length === 1 && content.painted[0] === hud;
        built.frame(1 / 60);
        const afterDispose = inspect(ui.root);
        return { tree, afterDispose, onlyHudFades, topInsets };
      }),
    ),
  );
}
`,
    );
    const prodEntryBundle = await bundleCode(
      ctx.project,
      "web",
      `export { runProdCheck } from ${JSON.stringify(prodCheckFile)};`,
      { minify: false, splitting: false },
    );
    const prodRunnerPath = join(ctx.root, "prod-runner.mjs");
    const prodRunnerText = await prodEntryBundle.entry.text();
    for (const token of forbiddenArtifacts) {
      expect(prodRunnerText).not.toContain(token);
    }
    await Bun.write(prodRunnerPath, prodRunnerText);
    const { headlessForTests } = await import("@takten/platform/testing");
    const prodMod = (await import(pathToFileURL(prodRunnerPath).href)) as {
      runProdCheck(p: ReturnType<typeof headlessForTests>): {
        tree: unknown;
        afterDispose: unknown;
        onlyHudFades: boolean;
        topInsets: number[];
      };
    };
    const res = prodMod.runProdCheck(
      headlessForTests({
        viewport: { width: 400, height: 300, safeArea: { top: 20, right: 0, bottom: 0, left: 0 } },
      }),
    );
    expect(JSON.stringify(res.tree)).toContain("ProdHud:42");
    expect(res.topInsets).toEqual([20, 0]);
    expect(res.onlyHudFades).toBe(true);
    expect(JSON.stringify(res.afterDispose)).not.toContain("ProdHud:42");
  } finally {
    await ctx.close();
  }
});

test("applyHotUiModules rejects partial swaps truthfully when one of multiple module views disappears", async () => {
  const dir = join(temp, "partial-swap-runtime");
  await rm(dir, { recursive: true, force: true });
  await cp(join(ENGINE_ROOT, "tools/cli/templates/blank"), dir, { recursive: true });

  const registryPath = join(dir, "registryBridge.mjs");
  await Bun.write(
    registryPath,
    `
const active = new Map([
  ["hud", { modulePath: "src/views.tsx", exportName: "Hud", props: { label: "P1" } }],
  ["pause", { modulePath: "src/views.tsx", exportName: "PausePanel", props: undefined }],
]);
export const swapLog = [];
export function hotMountIds() { return [...active.keys()]; }
export function hasHotMount(id) { return active.has(id); }
export function hotSwap() {}
export function swapHotModule(modulePath, nextExports) {
  const matching = [...active.entries()].filter(([, v]) => v.modulePath === modulePath);
  if (matching.length === 0) {
    return { modulePath, status: "unmatched", ok: false, swappedIds: [], unmatchedIds: [], failed: [] };
  }
  const swappedIds = [];
  const unmatchedIds = [];
  const failed = [];
  for (const [id, entry] of matching) {
    const fn = nextExports[entry.exportName];
    if (typeof fn !== "function") {
      unmatchedIds.push(id);
      failed.push({ id, exportName: entry.exportName, reason: entry.exportName in nextExports ? "not-a-function" : "missing-export" });
      continue;
    }
    try {
      swapLog.push({ id, out: fn(entry.props) });
      swappedIds.push(id);
    } catch (error) {
      failed.push({ id, exportName: entry.exportName, reason: "throw", error });
    }
  }
  const status = failed.length === 0 && swappedIds.length > 0 ? "swapped" : swappedIds.length > 0 ? "partial" : failed.some((f) => f.reason === "throw") ? "error" : "unmatched";
  return { modulePath, status, ok: status === "swapped", swappedIds, unmatchedIds, failed };
}
`,
  );

  const fullMod = join(dir, "viewsFull.mjs");
  await Bun.write(
    fullMod,
    `
export function Hud(props) { return "Hud:" + props.label; }
export function PausePanel() { return "Pause:ok"; }
`,
  );

  const partialMod = join(dir, "viewsPartial.mjs");
  await Bun.write(
    partialMod,
    `
export function Hud(props) { return "Hud-v2:" + props.label; }
`,
  );

  const throwingMod = join(dir, "viewsThrow.mjs");
  await Bun.write(
    throwingMod,
    `
export function Hud() { throw new Error("hud exploded"); }
export function PausePanel() { return "Pause:ok"; }
`,
  );

  const hmrMod = (await import(pathToFileURL(registryPath).href)) as {
    readonly swapLog: Array<{ readonly id: string; readonly out: unknown }>;
  };
  const page = hotPage(
    { tryGet: () => undefined } as unknown as Parameters<typeof hotPage>[0],
    { steps: () => 0 } as unknown as Parameters<typeof hotPage>[1],
  );

  const fullOk = await page.swapUiModules!([
    {
      path: "src/views.tsx",
      url: pathToFileURL(fullMod).href,
      hmrUrl: pathToFileURL(registryPath).href,
    },
  ]);
  expect(fullOk).toBe(true);
  expect(hmrMod.swapLog).toEqual([
    { id: "hud", out: "Hud:P1" },
    { id: "pause", out: "Pause:ok" },
  ]);

  // Partial swap: Hud matches, PausePanel is missing -> MUST return false (never false success).
  const partialOk = await page.swapUiModules!([
    {
      path: "src/views.tsx",
      url: pathToFileURL(partialMod).href,
      hmrUrl: pathToFileURL(registryPath).href,
    },
  ]);
  expect(partialOk).toBe(false);

  // Throwing factory surfaces error so devServer shows overlay without reload.
  await expect(
    page.swapUiModules!([
      {
        path: "src/views.tsx",
        url: pathToFileURL(throwingMod).href,
        hmrUrl: pathToFileURL(registryPath).href,
      },
    ]),
  ).rejects.toThrow("hud exploded");
});

test("devServer derives aliased View metadata with props automatically and falls back to full reload on partial swap", async () => {
  const hudSrc = (version: string, includeSecondary = true) => `
import { Column, Text } from "@takten/ui";
import { hotSignal } from "@takten/ui/hmr";

declare global {
  var __hotPropsTest: {
    setCount: (n: number) => void;
    count: () => number;
  } | undefined;
}

export function Hud(props: { readonly prefix: string }) {
  const count = hotSignal(7, { name: "count" });
  globalThis.__hotPropsTest = {
    setCount: (n) => count.set(n),
    count: () => count(),
  };
  return (
    <Column width={300} height={120}>
      <Text>{() => \`\${props.prefix}:${version}:\${count()}\`}</Text>
    </Column>
  );
}

${includeSecondary ? `export function SecondaryBanner() { return <Text>Secondary:${version}</Text>; }` : ""}
`;

  const mainSrc = `
import { assetsPlugin } from "@takten/assets";
import { createApp, type AppOptions, type Plugin } from "@takten/core";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiRender, pixiText, pixiUi } from "@takten/render-pixi";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { UiApi, inspect, mountHot, uiPlugin } from "@takten/ui";
import { Effect } from "effect";
import { Player } from "./components";
import { Hud as AliasedHud, SecondaryBanner } from "./hud";

const uiMountPlugin: Plugin = {
  name: "ui-mount",
  requires: ["ui"],
  build(b) {
    b.component(Player);
    b.startup((app) => {
      const ui = app.get(UiApi);
      (globalThis as Record<string, unknown>).__inspectUi = () => inspect(ui.root);
      mountHot(ui, "primary", AliasedHud, { prefix: "Score" });
      mountHot(ui, "secondary", SecondaryBanner);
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
      .use(uiMountPlugin);
    if (!headless) app.use(pixiText()).use(pixiUi());
    return app;
  });
`;

  const ctx = await makeProject("devserver-aliased-props", {
    "src/main.ts": mainSrc,
    "src/hud.tsx": hudSrc("v1", true),
  });

  const devScope = Scope.makeUnsafe();
  const address = await steadyAddress("localhost");
  const server = await Effect.runPromise(
    startDevServer(ctx.host, {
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
    await until("globalThis.engine && globalThis.__hotPropsTest && globalThis.__inspectUi");

    await evaluate(`(() => {
      __hotPropsTest.setCount(88);
      globalThis.stayAlive = true;
    })()`);

    await until(`JSON.stringify(__inspectUi()).includes("Score:v1:88")`);
    expect(await evaluate<string>("JSON.stringify(__inspectUi())")).toContain("Secondary:v1");

    // 1. Edit src/hud.tsx keeping both exports -> full incremental swap without page reload, preserving props & hotSignal.
    await Bun.write(join(ctx.root, "src/hud.tsx"), hudSrc("v2", true));
    await until(
      `JSON.stringify(__inspectUi()).includes("Score:v2:88") && JSON.stringify(__inspectUi()).includes("Secondary:v2")`,
    );
    expect(await evaluate<boolean>("globalThis.stayAlive === true")).toBe(true);
    expect(await evaluate<number>("__hotPropsTest.count()")).toBe(88);

    // 2. Edit src/hud.tsx removing SecondaryBanner -> partial swap MUST NOT falsely succeed; triggers full reload / error recovery.
    await Bun.sleep(100);
    await Bun.write(join(ctx.root, "src/hud.tsx"), hudSrc("v3", false));
    await until(`globalThis.stayAlive !== true`);
  } finally {
    view.close();
    await Effect.runPromise(Scope.close(devScope, Exit.void));
    await ctx.close();
  }
});

test("regression: production transform composes nested hotSignal/mountHot and removes 2+ trailing named specifiers without overlap", async () => {
  const ctx = await makeProject("prod-nested-and-imports", {
    "src/nested.ts": `
import { hotMountIds, mountHot, hotSignal } from "@takten/ui/hmr";
import { Text, mountHot as mh1, mountHot as mh2 } from "@takten/ui";

export function mountNested(ui: any) {
  void hotMountIds;
  return mountHot(ui, "outer", () => {
    const a = hotSignal(1, { name: "a" });
    const innerDispose = mh1(ui, "inner", () => {
      const b = hotSignal(2, { name: "b" });
      return Text(() => String(a() + b()));
    });
    void mh2;
    return innerDispose;
  });
}
`,
  });

  try {
    const filePath = join(ctx.root, "src/nested.ts");
    const code = await Bun.file(filePath).text();
    const res = transformUiHotMountSource({
      project: ctx.project,
      filePath,
      code,
      mode: "production",
    });

    expect(res.changed).toBe(true);
    expect(res.code).toContain(`import { hotMountIds } from "@takten/ui/hmr";`);
    expect(res.code).toContain(`import { Text, mountHot as mh2 } from "@takten/ui";`);
    expect(res.code).not.toContain("mh1(");
    expect(res.code).not.toContain("hotSignal(");
    expect(res.code).toContain("__takten_signal(1");
    expect(res.code).toContain("__takten_signal(2");
  } finally {
    await ctx.close();
  }
});

test("Web bundles preserve semicolon-free mountHot statements, branches and disposer calls", async () => {
  const ctx = await makeProject("mount-statements", {
    "src/panel.ts": `
import { assetsPlugin } from "@takten/assets"
import { createApp } from "@takten/core"
import { buildTestApp } from "@takten/core/testing"
import { headlessRender } from "@takten/render"
import { textPlugin } from "@takten/text"
import { transformPlugin } from "@takten/transform"
import { mountHot, Text, type Ui, UiApi, uiPlugin } from "@takten/ui"

export function Panel({ label = "ready" } = {}) {
  return Text(label)
}

export function run(platform: Parameters<typeof uiPlugin>[0]["platform"]) {
  const app = buildTestApp(
    createApp({ maxEntities: 32 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform })),
  )
  const ui = app.get(UiApi)
  mountHot(ui, "base", Panel, undefined, { safeArea: false, exit: false })
  mountHot(ui as Ui, "plain", Panel)
  for (const enabled of [true, false])
    if (enabled) mountHot(ui, "on", Panel, { label: "on" })
    else mountHot(ui, "off", Panel, { label: "off" })

  const order: string[] = []
  const arg = <T>(name: string, value: T) => {
    order.push(name)
    return value
  }
  const content = ui.root.children[0]!
  mountHot(ui, "temporary", Panel, undefined, { exit: false })()
  const open = () => mountHot(
    arg("ui", ui),
    arg("id", "nested"),
    arg("view", Panel),
    arg("props", { label: "nested" }),
    arg("options", { exit: false } as const),
  )
  const close = open()
  app.frame(1 / 60)
  const top = ui.rectOf(content.children[0]!).y
  const labels = content.painted.map(view => view.children[0]!.text!.value)
  close()
  return { order, top, labels, remaining: content.painted.length }
}
`,
  });
  try {
    const entry = `export { run } from ${JSON.stringify(join(ctx.root, "src/panel.ts"))};`;
    const { headlessForTests } = await import("@takten/platform/testing");
    for (const [target, minify] of [
      ["web-dev", false],
      ["web", false],
      ["web", true],
    ] as const) {
      const bundle = await bundleCode(ctx.project, target, entry, { minify, splitting: false });
      const runner = join(ctx.root, `${target}-${minify}.mjs`);
      await Bun.write(runner, await bundle.entry.text());
      const { run } = await import(pathToFileURL(runner).href);
      const platform = headlessForTests({
        viewport: { width: 400, height: 300, safeArea: { top: 20, right: 0, bottom: 0, left: 0 } },
      });
      expect(run(platform)).toEqual({
        order: ["ui", "id", "view", "props", "options"],
        top: 0,
        labels: ["ready", "ready", "on", "off", "nested"],
        remaining: 4,
      });
    }
  } finally {
    await ctx.close();
  }
});

test("regression: production lowering preserves uiExpr precedence, left-to-right eval order, eager props, and mount options", async () => {
  const ctx = await makeProject("prod-lowering-semantics", {
    "src/semantics.ts": `
import { mountHot } from "@takten/ui";

export function verifySemantics(uiA: any, uiB: any, cond: boolean) {
  const order: string[] = [];
  const getUi = () => { order.push("ui"); return uiA; };
  const getId = () => { order.push("id"); return "dyn"; };
  const getView = () => { order.push("view"); return () => "ok"; };
  const r1 = mountHot(cond ? uiA : uiB, "cond-ui", () => "cond");
  const r1Cast = mountHot(uiA as typeof uiA, "cast-ui", () => "cast");
  const r2 = mountHot(getUi(), getId(), getView());

  let count = 10;
  let propsCalls = 0;
  const makeProps = () => { propsCalls++; return { val: count }; };
  const observed: number[] = [];
  const PropView = (p: { val: number }) => { observed.push(p.val); return null as never; };
  mountHot(uiA, "eager", PropView, makeProps());
  count = 999;

  const receivedProps: unknown[] = [];
  const DefaultedView = (p: unknown = {}) => { receivedProps.push(p); return null; };
  mountHot(uiA, "rect-sa", DefaultedView, { safeArea: { x: 1 } });
  mountHot(uiA, "literal", () => null, undefined, { exit: false });
  mountHot(uiA, "combined", () => null, undefined, { safeArea: true, exit: false });
  const options = { exit: false } as const;
  mountHot(uiA, "dynamic", () => null, undefined, options);
  mountHot(uiA, "exit-prop", (p: typeof options) => { receivedProps.push(p); return null; }, options);
  mountHot(uiA, "default-prop", DefaultedView, { exit: false });
  mountHot(uiA, "undefined-options", DefaultedView, (order.push("props"), options), (order.push("options"), undefined));
  mountHot(uiA, "inset-prop", DefaultedView, { safeArea: false });

  return { r1, r1Cast, r2, order, propsCalls, observed, receivedProps };
}
`,
  });

  try {
    const filePath = join(ctx.root, "src/semantics.ts");
    const code = await Bun.file(filePath).text();
    const res = transformUiHotMountSource({
      project: ctx.project,
      filePath,
      code,
      mode: "production",
    });

    expect(res.changed).toBe(true);
    expect(res.code).toContain("(uiA as typeof uiA).mount(");
    expect(res.code).not.toContain("@takten/ui");
    const js = new Bun.Transpiler({ loader: "ts" }).transformSync(res.code);
    const runnerPath = join(ctx.root, "semantics-out.mjs");
    await Bun.write(runnerPath, js);
    const mod = (await import(pathToFileURL(runnerPath).href)) as {
      verifySemantics(
        uiA: unknown,
        uiB: unknown,
        cond: boolean,
      ): {
        r1: unknown;
        r1Cast: unknown;
        r2: unknown;
        order: string[];
        propsCalls: number;
        observed: number[];
        receivedProps: unknown[];
      };
    };

    const mountCalls: Array<{ fn: () => unknown; opts: unknown }> = [];
    const fakeUi = {
      mount(fn: () => unknown, opts?: unknown) {
        mountCalls.push({ fn, opts });
        fn();
        return "disposer";
      },
    };
    const out = mod.verifySemantics(fakeUi, { mount: () => "wrong" }, true);
    expect(out.r1).toBe("disposer");
    expect(out.r1Cast).toBe("disposer");
    expect(out.r2).toBe("disposer");
    expect(out.order).toEqual(["ui", "id", "view", "props", "options"]);
    expect(out.propsCalls).toBe(1);
    expect(out.observed).toEqual([10]);
    mountCalls[3]!.fn();
    expect(out.propsCalls).toBe(1);
    expect(out.observed).toEqual([10, 10]);
    expect(out.receivedProps).toEqual([
      { safeArea: { x: 1 } },
      { exit: false },
      { exit: false },
      { exit: false },
      { safeArea: false },
    ]);
    expect(mountCalls.slice(4).map((call) => call.opts)).toEqual([
      undefined,
      { exit: false },
      { safeArea: true, exit: false },
      { exit: false },
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  } finally {
    await ctx.close();
  }
});

test("regression: dev transform preserves multi-line line numbers and ignores shadowed mountHot bindings", async () => {
  const ctx = await makeProject("dev-multiline-and-shadow", {
    "src/hud.tsx": `import { Text } from "@takten/ui";\nexport function Hud(props: { label: string }) { return <Text>{props.label}</Text>; }\n`,
    "src/main.ts": [
      `import { mountHot } from "@takten/ui";`,
      `import { Hud } from "./hud";`,
      `export function boot(ui: any) {`,
      `  mountHot(`,
      `    ui,`,
      `    "hud",`,
      `    Hud,`,
      `    { label: "line-check" },`,
      `    (undefined),`,
      `  );`,
      `  const markerLine = 10;`,
      `  return markerLine;`,
      `}`,
      `export function shadowed(mountHot: (...args: unknown[]) => void) {`,
      `  mountHot("not", "real", () => null);`,
      `}`,
    ].join("\n"),
  });

  try {
    const filePath = join(ctx.root, "src/main.ts");
    const code = await Bun.file(filePath).text();
    const res = transformUiHotMountSource({
      project: ctx.project,
      filePath,
      code,
      mode: "dev",
    });

    expect(res.changed).toBe(true);
    expect(res.warnings).toEqual([]);
    const beforeLine = code.split("\n").findIndex((l) => l.includes("const markerLine = 10;"));
    const afterLine = res.code.split("\n").findIndex((l) => l.includes("const markerLine = 10;"));
    expect(afterLine).toBe(beforeLine);
    expect(() => new Bun.Transpiler({ loader: "ts" }).transformSync(res.code)).not.toThrow();
    expect(res.code).toContain(`mountHot("not", "real", () => null);`);
  } finally {
    await ctx.close();
  }
});

test("regression: helper UI module calling mountHot isolates target Hud as sole affected root on edit", async () => {
  const ctx = await makeProject("helper-mount-root", {
    "src/pause.ts": `import { Text } from "@takten/ui";\nexport function PauseLabel() { return Text("Pause-v1"); }\n`,
    "src/hud.tsx": `import { Column } from "@takten/ui";\nimport { PauseLabel } from "./pause";\nexport function Hud() { return <Column>{PauseLabel()}</Column>; }\n`,
    "src/uiMount.ts": `import { mountHot, type Ui } from "@takten/ui";\nimport { Hud } from "./hud";\nexport function attachUi(ui: Ui) { return mountHot(ui, "hud", Hud); }\n`,
    "src/main.ts": `
import { assetsPlugin } from "@takten/assets";
import { createApp, type AppOptions, type Plugin } from "@takten/core";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { UiApi, uiPlugin } from "@takten/ui";
import { Effect } from "effect";
import { Player } from "./components";
import { attachUi } from "./uiMount";

const uiSetup: Plugin = {
  name: "ui-setup",
  requires: ["ui"],
  build(b) {
    b.component(Player);
    b.startup((app) => {
      attachUi(app.get(UiApi));
    });
  },
};

export const inputs = [];
export const configure = (options: AppOptions) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    return createApp({ maxEntities: 64, ...options })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform }))
      .use(uiSetup);
  });
`,
  });

  try {
    const devBuild = await Effect.runPromise(
      buildDevPage(ctx.host, "", undefined, { hotUi: true }),
    );
    expect(devBuild.hmr).toBeDefined();

    const hudChange = await bundleIncrementalUiModules(
      ctx.project,
      [join(ctx.root, "src/hud.tsx")],
      devBuild.hmr!,
      1,
    );
    expect(hudChange.needsFullReload).toBe(false);
    expect(hudChange.modules.map((m) => m.path)).toEqual(["src/hud.tsx"]);

    const pauseChange = await bundleIncrementalUiModules(
      ctx.project,
      [join(ctx.root, "src/pause.ts")],
      devBuild.hmr!,
      2,
    );
    expect(pauseChange.needsFullReload).toBe(false);
    expect(pauseChange.modules.map((m) => m.path)).toEqual(["src/hud.tsx"]);
  } finally {
    await ctx.close();
  }
});

test("automatic TSX Fast Refresh transforms ordinary ui.mount and TSX signals in dev while emitting zero HMR code in production", async () => {
  const ctx = await makeProject("auto-tsx-fast-refresh", {
    "src/hud.tsx": [
      `import { Box, Column, Text, signal } from "@takten/ui";`,
      `export const modBanner = signal("Live");`,
      `export function Hud(props: { readonly label: string }) {`,
      `  const count = signal(10);`,
      `  return (`,
      `    <Column width={240} height={120}>`,
      `      <Text>{\`\${props.label}:\${modBanner()}:\${count()}\`}</Text>`,
      `      <Box focusId="btn-ok" width={80} height={32} onPress={() => count.update((n) => n + 1)} />`,
      `    </Column>`,
      `  );`,
      `}`,
    ].join("\n"),
    "src/mountScreen.tsx": [
      `import type { Ui } from "@takten/ui";`,
      `import { Hud } from "./hud";`,
      `export function mountAll(ui: Ui) {`,
      `  ui.mount(() => <Hud label="Auto" />, { safeArea: false });`,
      `  ui.mount(Hud);`,
      `  const markerLine = 6;`,
      `  return markerLine;`,
      `}`,
    ].join("\n"),
    "src/main.ts": `
import { assetsPlugin } from "@takten/assets";
import { createApp, type AppOptions, type Plugin } from "@takten/core";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { UiApi, uiPlugin } from "@takten/ui";
import { Effect } from "effect";
import { mountAll } from "./mountScreen";

const uiSetup: Plugin = {
  name: "ui-setup",
  requires: ["ui"],
  build(b) {
    b.startup((app) => {
      mountAll(app.get(UiApi));
    });
  },
};

export const inputs = [];
export const configure = (options: AppOptions) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    return createApp({ maxEntities: 64, ...options })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform }))
      .use(uiSetup);
  });
`,
  });

  try {
    const hudPath = join(ctx.root, "src/hud.tsx");
    const hudCode = await Bun.file(hudPath).text();
    const hudDev = transformUiHotMountSource({
      project: ctx.project,
      filePath: hudPath,
      code: hudCode,
      mode: "dev",
    });
    expect(hudDev.changed).toBe(true);
    expect(hudDev.code).toContain("hotModuleSignal");
    expect(hudDev.code).toContain("hotSignal");
    // Line numbers stay 1:1 with original .tsx source.
    expect(hudDev.code.split("\n").length).toBe(hudCode.split("\n").length);

    const mountPath = join(ctx.root, "src/mountScreen.tsx");
    const mountCode = await Bun.file(mountPath).text();
    const mountDev = transformUiHotMountSource({
      project: ctx.project,
      filePath: mountPath,
      code: mountCode,
      mode: "dev",
    });
    expect(mountDev.changed).toBe(true);
    expect(mountDev.resolvedTargets.length).toBe(2);
    expect(
      mountDev.resolvedTargets.every(
        (t) => t.modulePath === "src/hud.tsx" && t.exportName === "Hud",
      ),
    ).toBe(true);
    expect(mountDev.code.split("\n").findIndex((l) => l.includes("const markerLine = 6;"))).toBe(
      mountCode.split("\n").findIndex((l) => l.includes("const markerLine = 6;")),
    );

    // Production mode leaves ordinary ui.mount and signal untouched and strips all HMR code.
    expect(
      transformUiHotMountSource({
        project: ctx.project,
        filePath: hudPath,
        code: hudCode,
        mode: "production",
      }).changed,
    ).toBe(false);
    expect(
      transformUiHotMountSource({
        project: ctx.project,
        filePath: mountPath,
        code: mountCode,
        mode: "production",
      }).changed,
    ).toBe(false);

    const prodModules = new Map(Object.entries(DOC_STUBS));
    const prodBundle = await bundleCode(
      ctx.project,
      "web",
      gameEntry(ctx.project, "web", { files: {}, regions: {} }),
      { minify: false, splitting: false, modules: prodModules },
    );
    expect(prodBundle.modules.some((p) => p.endsWith("/packages/features/ui/src/hmr.ts"))).toBe(
      false,
    );
    const prodText = await prodBundle.entry.text();
    for (const token of [
      "createHotUiRegistry",
      "mountAutoHot",
      "hotModuleSignal",
      "swapHotModule",
      "ui.hmr.scope",
      "[ui/hmr]",
    ]) {
      expect(prodText).not.toContain(token);
    }
  } finally {
    await ctx.close();
  }
});

test("dev ui.mount transform preserves exact internal JSX line numbers in place and tolerates non-Ui .mount hosts", async () => {
  const hudSrc = `export function Hud(props: { readonly label: string }) {
  return props.label;
}
`;
  const mountSource = [
    'import type { Ui } from "@takten/ui";', // line 1
    'import { Hud } from "./hud";', // line 2
    "", // line 3
    "export function mountScreen(ui: Ui) {", // line 4
    "  ui.mount(", // line 5
    "    () => (", // line 6
    "      <Hud", // line 7
    '        label="hi"', // line 8
    "      />", // line 9
    "    ),", // line 10
    "    {", // line 11
    "      safeArea: false,", // line 12
    "    },", // line 13
    "  );", // line 14
    "  return ui.mount(", // line 15
    "    Hud,", // line 16
    "    {", // line 17
    "      safeArea: true,", // line 18
    "    },", // line 19
    "  );", // line 20
    "}", // line 21
  ].join("\n");
  const customHostSrc = `import { Hud } from "./hud";

export function testCustomMount() {
  const seen: unknown[] = [];
  const store = {
    mount(view: typeof Hud) {
      seen.push(view({ label: "custom" }));
      return () => "custom-dispose";
    },
  };
  const dispose = store.mount(Hud);
  return { seen, disposed: dispose() };
}
`;
  const ctx = await makeProject("ui-multiline-nonui", {
    "src/hud.tsx": hudSrc,
    "src/multiMount.tsx": mountSource,
    "src/customHost.tsx": customHostSrc,
  });
  try {
    const mountPath = join(ctx.root, "src/multiMount.tsx");
    const transformed = transformUiHotMountSource({
      project: ctx.project,
      filePath: mountPath,
      code: mountSource,
      mode: "dev",
    });
    expect(transformed.changed).toBe(true);

    const outLines = transformed.code.split("\n");
    const origLines = mountSource.split("\n");
    const lineOf = (lines: readonly string[], needle: string) =>
      lines.findIndex((line) => line.includes(needle)) + 1;

    expect(lineOf(outLines, 'label="hi"')).toBe(lineOf(origLines, 'label="hi"'));
    expect(lineOf(outLines, "safeArea: false")).toBe(lineOf(origLines, "safeArea: false"));
    expect(lineOf(outLines, "return _")).toBe(lineOf(origLines, "return ui.mount("));
    expect(lineOf(outLines, "safeArea: true")).toBe(lineOf(origLines, "safeArea: true"));
    expect(outLines.length).toBe(origLines.length);

    // Non-Ui custom host exposing .mount(View) must execute cleanly at runtime when rewritten in dev.
    const customHostPath = join(ctx.root, "src/customHost.tsx");
    const bundled = await bundleCodeEntries(
      ctx.project,
      "web-dev",
      [{ key: "custom", path: customHostPath, source: customHostSrc }],
      { splitting: false },
    );
    const outPath = join(ctx.root, "custom-host-dev.mjs");
    await Bun.write(outPath, await bundled.entries.get("custom")!.text());
    const mod = (await import(`${pathToFileURL(outPath).href}?t=${Date.now()}`)) as {
      testCustomMount: () => { readonly seen: readonly unknown[]; readonly disposed: unknown };
    };
    expect(mod.testCustomMount()).toEqual({ seen: ["custom"], disposed: "custom-dispose" });
  } finally {
    await ctx.close();
  }
});

test("dev ui.mount transform handles parenthesized args, generic calls, and parens in comments", async () => {
  const hudSrc = `export function Hud(props?: { readonly label?: string }) {
  return props?.label ?? "hud";
}
`;
  const edgeSrc = `import { Hud } from "./hud";

export function runEdgeMounts() {
  const recorded: unknown[] = [];
  const host = {
    mount<T>(fn: () => T, opts?: { readonly safeArea?: boolean }) {
      recorded.push({ value: fn(), opts: opts ?? null });
      return () => {};
    },
  };
  host.mount((() => <Hud label="p1" />), { safeArea: false });
  host.mount(/* comment with ( inside */ (() => <Hud label="c1" />));
  host.mount /* callee gap ( */ (/* before arg0 ( */ (() => <Hud label="c2" />));
  host.mount(Hud, ({ safeArea: false }));
  host.mount<unknown>(Hud, (({ safeArea: true })), );
  return recorded;
}
`;
  const ctx = await makeProject("ui-paren-comments", {
    "src/hud.tsx": hudSrc,
    "src/edgeMounts.tsx": edgeSrc,
  });
  try {
    const edgePath = join(ctx.root, "src/edgeMounts.tsx");
    const transformed = transformUiHotMountSource({
      project: ctx.project,
      filePath: edgePath,
      code: edgeSrc,
      mode: "dev",
    });
    expect(transformed.changed).toBe(true);
    expect(transformed.resolvedTargets.length).toBe(5);
    expect(transformed.code.split("\n").length).toBe(edgeSrc.split("\n").length);

    const entryPath = join(ctx.root, "edge-entry.ts");
    const bundled = await bundleCodeEntries(
      ctx.project,
      "web-dev",
      [
        {
          key: "edge",
          path: entryPath,
          source: `export { runEdgeMounts } from "./src/edgeMounts";\n`,
        },
      ],
      { splitting: false },
    );
    const outPath = join(ctx.root, "edge-mounts-dev.mjs");
    await Bun.write(outPath, await bundled.entries.get("edge")!.text());
    const mod = (await import(`${pathToFileURL(outPath).href}?t=${Date.now()}`)) as {
      runEdgeMounts: () => readonly { readonly value: unknown; readonly opts: unknown }[];
    };
    const results = mod.runEdgeMounts();
    expect(results.length).toBe(5);
    expect(results.map((r) => r.opts)).toEqual([
      { safeArea: false },
      null,
      null,
      { safeArea: false },
      { safeArea: true },
    ]);
  } finally {
    await ctx.close();
  }
});
