import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Debug } from "@takten/debug";

import { editorStyles } from "../../styles";
import { withBootTestDom } from "../../ui/testDomHarness";
import type { EditorService } from "../editor";
import type { EditorProvider as EditorProviderType } from "../hooks";
import { arrange, complete } from "../layout/model";
import { PRESETS } from "../layout/presets";
import { Store } from "../store";
import type {
  DisplayMenu as DisplayMenuType,
  displayMenuLeft as DisplayMenuLeftType,
  displayMenuRight as DisplayMenuRightType,
} from "./displayMenu";
import type { PlayRun } from "./run";

let tempDir = "";
let DisplayMenu: typeof DisplayMenuType;
let displayMenuLeft: typeof DisplayMenuLeftType;
let displayMenuRight: typeof DisplayMenuRightType;
let EditorProvider: typeof EditorProviderType;

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "takten-display-menu-test-"));
  const playDir = import.meta.dir;
  const clientDir = dirname(playDir);
  const entry = join(tempDir, "entry.ts");
  await Bun.write(
    entry,
    `export { DisplayMenu, displayMenuLeft, displayMenuRight } from ${JSON.stringify(join(playDir, "displayMenu.tsx"))};\nexport { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};\n`,
  );
  const styles = editorStyles();
  const ssrStoreSupport: import("bun").BunPlugin = {
    name: "ssr-store-snapshot",
    setup(build) {
      build.onLoad({ filter: /[\\/]client[\\/]store\.ts$/ }, async ({ path }) => {
        const text = await Bun.file(path).text();
        return {
          contents: text.replace(
            "useSyncExternalStore(store.subscribe, () => select(store.state))",
            "useSyncExternalStore(store.subscribe, () => select(store.state), () => select(store.state))",
          ),
          loader: "ts",
        };
      });
    },
  };
  const resolveExternal: import("bun").BunPlugin = {
    name: "resolve-display-menu-externals",
    setup(build) {
      build.onResolve(
        {
          filter:
            /^(?:effect(?:\/.*)?|@takten\/.*|react(?:-dom)?(?:\/.*)?|@base-ui\/react(?:\/.*)?|@tanstack\/.*)$/,
        },
        (args) => ({
          path: Bun.resolveSync(args.path, playDir),
          external: true,
        }),
      );
    },
  };
  const built = await Bun.build({
    entrypoints: [entry],
    outdir: tempDir,
    naming: "bundle.mjs",
    target: "bun",
    plugins: [ssrStoreSupport, resolveExternal, styles.plugin],
  });
  if (!built.success) throw new Error(built.logs.map((l) => l.message).join("\n"));
  const outFile = built.outputs.find((o) => o.kind === "entry-point")?.path;
  if (!outFile) throw new Error("missing compiled displayMenu entry");
  ({ DisplayMenu, displayMenuLeft, displayMenuRight, EditorProvider } = (await withBootTestDom(
    () => import(outFile),
  )) as {
    readonly DisplayMenu: typeof DisplayMenuType;
    readonly displayMenuLeft: typeof DisplayMenuLeftType;
    readonly displayMenuRight: typeof DisplayMenuRightType;
    readonly EditorProvider: typeof EditorProviderType;
  });
});

afterAll(() => (tempDir ? rm(tempDir, { recursive: true, force: true }) : Promise.resolve()));

const PANELS = [
  { id: "entities", area: "left", isTool: false },
  { id: "files", area: "left", isTool: false },
  { id: "components", area: "right", isTool: true },
  { id: "problems", area: "bottom", isTool: false },
] as const;

function makeRun(): PlayRun {
  const debugStub = {
    layers: [{ name: "colliders", enabled: false, parts: { draw: () => {} } }],
  };
  return {
    app: {
      tryGet: (key: unknown) => (key === Debug ? debugStub : undefined),
    },
  } as unknown as PlayRun;
}

describe("DisplayMenu viewport overlay clearance", () => {
  test("clears scaled left and right floats at 1280px and wide viewports (>1920px) without overlap or negative insets", () => {
    const layout = complete(PRESETS.default, PANELS);
    expect(layout.regions.left.size).toBe(256);

    const regions1280 = arrange(layout, {
      panels: PANELS,
      relevant: new Set(),
      empty: new Set(["entities"]),
      away: new Set(),
      choices: [],
      width: 1280,
      height: 800,
    });
    expect(regions1280.left.size).toBe(256);
    expect(displayMenuLeft({ floats: {}, regions: regions1280 })).toBe(8);
    expect(displayMenuRight({ floats: {}, regions: regions1280 })).toBe(8);

    const left1280 = displayMenuLeft({ floats: { left: "files" }, regions: regions1280 });
    const right1280 = displayMenuRight({ floats: { right: "components" }, regions: regions1280 });
    expect(left1280).toBe(264);
    expect(right1280).toBe(regions1280.right.size + 8);
    expect(1280 - (left1280 + right1280)).toBeGreaterThan(0);

    // At 2221px width, arrange() scales left region from 256 to 296px (+40px).
    const regions2221 = arrange(layout, {
      panels: PANELS,
      relevant: new Set(),
      empty: new Set(["entities"]),
      away: new Set(),
      choices: [],
      width: 2221,
      height: 1100,
    });
    expect(regions2221.left.size).toBe(296);

    const left2221 = displayMenuLeft({ floats: { left: "files" }, regions: regions2221 });
    const right2221 = displayMenuRight({ floats: { right: "components" }, regions: regions2221 });
    expect(left2221).toBe(304);
    expect(left2221).toBeGreaterThan(regions2221.left.size);
    expect(right2221).toBe(regions2221.right.size + 8);
    expect(2221 - (left2221 + right2221)).toBeGreaterThan(0);

    // Guards against malformed negative region sizes.
    const negativeRegions = {
      ...regions1280,
      left: { ...regions1280.left, size: -40 },
      right: { ...regions1280.right, size: -20 },
    };
    expect(displayMenuLeft({ floats: { left: "files" }, regions: negativeRegions })).toBe(8);
    expect(displayMenuRight({ floats: { right: "components" }, regions: negativeRegions })).toBe(8);
  });

  test("renders DisplayMenu toolbar with scaled insetInlineStart and maxWidth clearances", () => {
    const layout = complete(PRESETS.default, PANELS);
    const regions2221 = arrange(layout, {
      panels: PANELS,
      relevant: new Set(),
      empty: new Set(["entities"]),
      away: new Set(),
      choices: [],
      width: 2221,
      height: 1100,
    });
    const workspace = new Store({
      current: "default",
      layouts: {},
      layout,
      regions: regions2221,
      floats: { left: "files", right: "components" },
      choices: [],
      away: new Map(),
      sizing: null,
      drag: null,
      earlier: [],
    });
    const editorStub = { workspace } as unknown as EditorService;

    const html = renderToStaticMarkup(
      createElement(
        EditorProvider,
        { value: editorStub },
        createElement(DisplayMenu, {
          run: makeRun(),
          play: {
            viewportFit: new Store<{ mode: "fit-16-9" | "fill" }>({ mode: "fit-16-9" }),
            setViewportFit: () => {},
          },
        }),
      ),
    );
    expect(html).toContain('role="toolbar"');
    expect(html).toContain("304px");
    expect(html).toContain(`calc(100% - ${304 + regions2221.right.size + 8}px)`);
    expect(html).not.toContain("264px");
  });
});
