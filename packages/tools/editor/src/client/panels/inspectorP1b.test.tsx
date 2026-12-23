import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { openWebView } from "@takten/tools-host";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { editorStyles } from "../../styles";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import type {
  activeComponentFilters as ActiveComponentFiltersType,
  clearComponentFilters as ClearComponentFiltersType,
  toggleComponentFilter as ToggleComponentFilterType,
} from "./entities";

setDefaultTimeout(30_000);

interface CompiledMods {
  readonly activeComponentFilters: typeof ActiveComponentFiltersType;
  readonly toggleComponentFilter: typeof ToggleComponentFilterType;
  readonly clearComponentFilters: typeof ClearComponentFiltersType;
}

let tempDir = "";
let browserDir = "";
let mods: CompiledMods;

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "takten-inspector-p1b-test-"));
  browserDir = join(tempDir, "browser");
  const clientDir = join(import.meta.dir, "..");

  ({ mods } = await compileEditorTestModule<CompiledMods>({
    resolveFrom: clientDir,
    code: `export { activeComponentFilters, toggleComponentFilter, clearComponentFilters } from ${JSON.stringify(join(clientDir, "panels", "entities.tsx"))};`,
  }));

  const browserEntry = join(tempDir, "browser-entry.tsx");
  await Bun.write(
    browserEntry,
    `
import React from "react";
import { createRoot } from "react-dom/client";
import { defineComponent, f32 } from "@takten/ecs";
import { EditSession } from "@takten/commands";
import { ComponentRegistry, defineAuthoring, parseDocument } from "@takten/scene";
import { authoring as spriteAuthoring } from "@takten/sprite/authoring";
import { authoring as physicsAuthoring } from "@takten/physics2d/authoring";
import { authoring as textAuthoring } from "@takten/text/authoring";
import { authoring as transformAuthoring } from "@takten/transform/authoring";
import { EditorService } from ${JSON.stringify(join(clientDir, "editor.ts"))};
import { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
import { EntitiesPanel } from ${JSON.stringify(join(clientDir, "panels", "entities.tsx"))};
import { ComponentsPanel } from ${JSON.stringify(join(clientDir, "panels", "components.tsx"))};
import { applyTheme, TooltipProvider } from ${JSON.stringify(join(clientDir, "..", "ui", "index.ts"))};

const FILE = "scenes/main.scene";
const SECOND_FILE = "scenes/second.scene";
const PREFAB_FILE = "prefabs/slime.prefab";
const HeroTag = defineComponent("HeroTag", { hp: f32(100) });
const BoundedScale = defineComponent("BoundedScale", { scaleX: f32(1), scaleY: f32(1) });

const registry = new ComponentRegistry({ names: { layer: ["world"], physics: ["world"] } }).use(
  transformAuthoring,
  physicsAuthoring,
  spriteAuthoring,
  textAuthoring,
  defineAuthoring({
    components: [
      [HeroTag, { title: { en: "Hero Tag" } }],
      [
        BoundedScale,
        {
          title: { en: "Bounded Scale" },
          fields: {
            scaleX: { min: 0, max: 10 },
            scaleY: { min: 0, max: 10 },
          },
        },
      ],
    ],
  }),
);

function makeDocs() {
  return new Map([
    [
      PREFAB_FILE,
      parseDocument(
        JSON.stringify({
          root: "body",
          entities: {
            body: { Transform2D: { x: 0, y: 0, scaleX: 1, scaleY: 1 }, HeroTag: { hp: 50 } },
          },
        }),
        PREFAB_FILE,
        registry,
      ),
    ],
    [
      FILE,
      parseDocument(
        JSON.stringify({
          entities: {
            hero: { Transform2D: { x: 15, y: 0, scaleX: 2, scaleY: 4 }, Sprite: { texture: "hero.png" }, HeroTag: { hp: 200 } },
            heroTwin: { Transform2D: { x: 10, y: 0, scaleX: 1, scaleY: 1 }, Sprite: { texture: "hero.png" }, HeroTag: { hp: 80 } },
            pairA: { Transform2D: { x: 0, y: 0, scaleX: 2, scaleY: 4 } },
            pairB: { Transform2D: { x: 0, y: 0, scaleX: 3, scaleY: 9 } },
            zeroX: { Transform2D: { x: 0, y: 0, scaleX: 0, scaleY: 4 } },
            zeroBoth: { Transform2D: { x: 0, y: 0, scaleX: 0, scaleY: 0 } },
            negFlip: { Transform2D: { x: 0, y: 0, scaleX: -2, scaleY: 4 } },
            hugeY: { Transform2D: { x: 0, y: 0, scaleX: 2, scaleY: 1e308 } },
            bounded: { BoundedScale: { scaleX: 1, scaleY: 5 } },
            floor: { Transform2D: {}, Collider2D: {} },
            ramp: { Transform2D: {}, Collider2D: { shape: "chain", vertices: { "slot-2": 9, "slot-4": 7, "slot-5": 3, "slot-7": 4 } } },
            box: { Transform2D: { x: 20, y: 0, scaleX: 1, scaleY: 1 } },
            group: { Transform2D: { x: 0, y: 0 } },
            caption: { parent: "group", Transform2D: { x: 30, y: 0 }, Text2D: { text: "Hello" } },
            slime: {
              prefab: "prefabs/slime",
              overrides: { body: { HeroTag: { hp: 90 } } },
            },
          },
        }),
        FILE,
        registry,
      ),
    ],
    [
      SECOND_FILE,
      parseDocument(
        JSON.stringify({
          entities: {
            pairA: { Transform2D: { x: 0, y: 0, scaleX: 2, scaleY: 4 } },
            pairB: { Transform2D: { x: 0, y: 0, scaleX: 3, scaleY: 9 } },
          },
        }),
        SECOND_FILE,
        registry,
      ),
    ],
  ]);
}

let session = new EditSession({ documents: makeDocs(), registry, assetsDir: "public/assets" });
const listeners = new Set();
const notify = () => {
  cachedState = buildState();
  for (const fn of listeners) fn();
};
const buildState = () => ({
  connection: "open",
  documents: session.documents,
  data: new Map(),
  assets: ["hero.png"],
  history: session.history,
  status: {
    conflicts: [],
    diskProblems: [],
    unsaved: [],
    canUndo: session.canUndo("user:test"),
    canRedo: session.canRedo("user:test"),
  },
  source: {},
  generatedFiles: [],
});
let cachedState = buildState();

const connection = {
  get state() { return cachedState; },
  subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  run: async (name, input) => {
    const tx = session.begin("user:test", name);
    tx.run(name, input);
    tx.commit();
    notify();
  },
  runAll: async (label, cmds) => {
    const tx = session.begin("user:test", label);
    for (const c of cmds) tx.run(c.name, c.input);
    tx.commit();
    notify();
  },
  drag: (label) => {
    const tx = session.begin("user:test", label);
    const mark = tx.mark();
    return {
      update: (cmds) => {
        tx.bailTo(mark);
        for (const c of cmds) tx.run(c.name, c.input);
      },
      commit: async () => { tx.commit(); notify(); },
      bail: async () => { tx.bail(); },
    };
  },
  request: async () => {},
  settled: async () => {},
  dispose: () => {},
};

const service = {
  get: async () => ({ tables: [], localeMessages: [] }),
  post: async (_path, body) => ({ component: body?.component ?? "", definition: null, fieldTypes: {} }),
  subscribe: () => () => {},
};

const project = {
  name: "p1b-test",
  root: "/tmp/p1b-test",
  assetsFolder: "public/assets/",
  startScene: FILE,
  registry,
  commands: new Set(["component.set", "component.add", "component.remove", "entity.create", "entity.rename"]),
  dataKinds: [],
  generatedFiles: [],
  game: {},
  codeHash: "hash",
  playedByCode: [],
  viewSize: { width: 800, height: 600 },
};

const editor = new EditorService({ connection, service, project, buildId: "test" });
editor.open(FILE);

window.__p1b = {
  select: (ids) => editor.select(ids),
  startRename: (id) => editor.ui.set({ renaming: id }),
  getSelection: () => editor.ui.state.selection,
  openFile: (file) => editor.open(file),
  getEntity: (id) =>
    editor.document.kind === "ok" ? editor.document.resolved.entities.get(id)?.components : undefined,
  getRaw: () => session.documents.get(FILE),
  historyCount: () => session.history.length,
  undo: () => {
    session.undo("user:test");
    notify();
  },
  reset: () => {
    session = new EditSession({ documents: makeDocs(), registry, assetsDir: "public/assets" });
    notify();
    editor.open(FILE);
    editor.select(["hero"]);
  },
};

applyTheme("dark", "compact");
createRoot(document.getElementById("root")).render(
  <EditorProvider value={editor}>
    <TooltipProvider>
      <div style={{ display: "grid", gridTemplateColumns: "240px 300px", height: "540px" }}>
        <div id="entities-wrap" style={{ minWidth: 0, height: "540px" }}>
          <EntitiesPanel />
        </div>
        <div id="inspector-wrap" style={{ minWidth: 0, height: "540px" }}>
          <ComponentsPanel />
        </div>
      </div>
    </TooltipProvider>
  </EditorProvider>,
);
`,
  );

  const browserResolve: import("bun").BunPlugin = {
    name: "resolve-p1b-browser-workspace",
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (args.path.startsWith("node:") || args.path.startsWith("bun:")) return undefined;
        try {
          return { path: Bun.resolveSync(args.path, clientDir) };
        } catch {
          return undefined;
        }
      });
    },
  };
  const styles = editorStyles();
  const browserBuilt = await Bun.build({
    entrypoints: [browserEntry],
    outdir: browserDir,
    naming: "[name].[ext]",
    target: "browser",
    format: "esm",
    plugins: [browserResolve, styles.plugin],
  });
  if (!browserBuilt.success) throw new Error(browserBuilt.logs.map((l) => l.message).join("\n"));
  const jsName = browserBuilt.outputs
    .find((o) => o.kind === "entry-point")
    ?.path.split("/")
    .pop();
  const cssTags = browserBuilt.outputs
    .filter((o) => o.path.endsWith(".css"))
    .map((o) => `<link rel="stylesheet" href="/${o.path.split("/").pop()}">`)
    .join("");
  await Bun.write(
    join(browserDir, "index.html"),
    `<!doctype html><html><head><meta charset="utf-8">${cssTags}</head><body><div id="root"></div><script type="module" src="/${jsName}"></script></body></html>`,
  );
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

afterAll(() => (tempDir ? rm(tempDir, { recursive: true, force: true }) : Promise.resolve()));

function startServer() {
  return Bun.serve({
    port: 0,
    fetch(req) {
      const urlPath = new URL(req.url).pathname;
      const target = join(browserDir, urlPath === "/" ? "index.html" : urlPath.slice(1));
      if (!existsSync(target)) return new Response("not found", { status: 404 });
      return new Response(Bun.file(target));
    },
  });
}

describe("Inspector multi-select notice, scale link, label reset, and Entities filter popover", () => {
  test("query-grammar filter helpers preserve mixed OR/AND, negation, and field comparisons", () => {
    const { activeComponentFilters, toggleComponentFilter, clearComponentFilters } = mods;
    const available = new Set(["Transform2D", "Sprite", "Text2D", "HeroTag"]);

    expect(toggleComponentFilter("", "Sprite")).toBe("Sprite");
    expect(toggleComponentFilter("Sprite", "Sprite")).toBe("");
    expect(toggleComponentFilter("Sprite", "HeroTag")).toBe("Sprite & HeroTag");
    expect(toggleComponentFilter("Sprite & HeroTag", "Sprite")).toBe("HeroTag");
    expect(toggleComponentFilter("hero & Sprite", "HeroTag")).toBe("hero & Sprite & HeroTag");

    // Mixed OR/AND: Sprite is inside a `|` branch, NOT active and NOT removed by Clear!
    const mixedOr = "Sprite & hero | Text2D";
    expect(activeComponentFilters(mixedOr, available)).toEqual([]);
    expect(clearComponentFilters(mixedOr, available)).toBe(mixedOr);

    // Adding an outer conjunct wraps the top-level disjunction cleanly
    const withOuter = toggleComponentFilter(mixedOr, "Transform2D");
    expect(withOuter).toBe("(Sprite & hero | Text2D) & Transform2D");
    expect(activeComponentFilters(withOuter, available)).toEqual(["Transform2D"]);

    // Toggling off or clearing unwraps redundant outer parentheses to restore original query
    expect(toggleComponentFilter(withOuter, "Transform2D")).toBe(mixedOr);
    expect(clearComponentFilters(withOuter, available)).toBe(mixedOr);

    // Negations, field comparisons, and quoted strings are never treated as active chip terms
    expect(activeComponentFilters("!Sprite & hero", available)).toEqual([]);
    expect(clearComponentFilters("!Sprite & hero", available)).toBe("!Sprite & hero");
    expect(activeComponentFilters("Sprite.layer = 1 & hero", available)).toEqual([]);
    expect(activeComponentFilters('"Sprite" & hero', available)).toEqual([]);
    expect(toggleComponentFilter("Sprite.layer = 1", "Transform2D")).toBe(
      "Sprite.layer = 1 & Transform2D",
    );

    expect(activeComponentFilters("hero & Sprite & HeroTag", available)).toEqual([
      "Sprite",
      "HeroTag",
    ]);
    expect(clearComponentFilters("hero & Sprite & HeroTag", available)).toBe("hero");
  });

  let sharedServer: ReturnType<typeof startServer> | undefined;
  let sharedView: Awaited<ReturnType<typeof openWebView>> | undefined;

  async function openFreshBrowserHarness() {
    sharedServer ??= startServer();
    sharedView ??= await openWebView({ width: 640, height: 600 });
    const view = sharedView;
    await view.navigate("about:blank");
    await view.navigate(`http://127.0.0.1:${sharedServer.port}/`);
    const waitFor = async (expr: string, label: string) => {
      const start = Date.now();
      while (Date.now() - start < 15_000) {
        if (await view.evaluate(`Boolean(${expr})`)) return;
        await Bun.sleep(20);
      }
      throw new Error(`Timed out waiting for ${label}`);
    };
    await waitFor(`Boolean(window.__p1b)`, "harness ready");
    await view.evaluate(`(() => {
      try {
        window.sessionStorage?.clear();
        window.localStorage?.clear();
      } catch {
        // Ignore storage errors if origin restricts access.
      }
      window.__p1b.reset();
    })()`);
    return { view, waitFor };
  }

  afterAll(() => {
    try {
      sharedView?.close();
    } finally {
      sharedView = undefined;
      try {
        sharedServer?.stop(true);
      } finally {
        sharedServer = undefined;
      }
    }
  });

  test("Browser: an open collider chain starts with four points and can only lose extra points", async () => {
    const { view, waitFor } = await openFreshBrowserHarness();
    await view.evaluate(`window.__p1b.select(["floor"])`);
    const shape = `document.querySelector('[data-field-row="Collider2D.shape"] [aria-label^="Shape:"]')`;
    await waitFor(shape, "collider shape");
    await view.evaluate(`${shape}.click()`);
    const option = `[...document.querySelectorAll('[role="option"]')].find(o => o.textContent.trim() === "Chain")`;
    await waitFor(option, "open chain option");
    await view.evaluate(`${option}.click()`);
    const row = `document.querySelector('[data-field-row="Collider2D.vertices"]')`;
    const remove = `${row}.querySelector('[aria-label^="Remove Item"]')`;
    await waitFor(`${row}?.querySelectorAll("input").length === 8`, "four chain vertices");
    expect(await view.evaluate(remove)).toBeNull();
    await view.evaluate(`${row}.querySelector('[aria-label="Add Item"]').click()`);
    await waitFor(remove, "removing an extra vertex");
    await view.evaluate(`${remove}.click()`);
    await waitFor(`!${remove}`, "minimum restored");
    expect(await view.evaluate(`window.__p1b.historyCount()`)).toBe(3);
  });

  test("Browser: switching chains to polygons replaces only invalid outlines in one edit", async () => {
    const { view, waitFor } = await openFreshBrowserHarness();
    const choose = async (label: string) => {
      const shape = `document.querySelector('[data-field-row="Collider2D.shape"] [aria-label^="Shape:"]')`;
      await waitFor(shape, "collider shape");
      await view.evaluate(`${shape}.click()`);
      const option = `[...document.querySelectorAll('[role="option"]')].find(o => o.textContent.trim() === "${label}")`;
      await waitFor(option, label);
      await view.evaluate(`${option}.click()`);
    };
    const floor = `window.__p1b.getEntity("floor").Collider2D`;
    const ramp = `window.__p1b.getEntity("ramp").Collider2D`;
    await view.evaluate(`window.__p1b.select(["floor"])`);
    await choose("Chain");
    await waitFor(`${floor}.shape === "chain"`, "chain");
    const original = await view.evaluate(floor);
    const valid = await view.evaluate(`${ramp}.vertices`);
    await view.evaluate(`window.__p1b.select(["floor", "ramp"])`);
    await choose("Polygon");
    await waitFor(`${ramp}.shape === "polygon"`, "polygon selection");
    expect(await view.evaluate(floor)).toMatchObject({
      shape: "polygon",
      vertices: { p0y: -32, p1x: 32, p1y: 32, p2x: -32, p2y: 32 },
    });
    expect(await view.evaluate(`${ramp}.vertices`)).toEqual(valid);
    await view.evaluate(`window.__p1b.undo()`);
    expect(await view.evaluate(floor)).toEqual(original);
    expect(await view.evaluate(`${ramp}.shape`)).toBe("chain");

    await view.evaluate('window.__p1b.select(["floor"])');
    await choose("Polygon");
    await waitFor(`${floor}.shape === "polygon"`, "default triangle");
    const triangle = await view.evaluate(floor);
    const row = `document.querySelector('[data-field-row="Collider2D.vertices"]')`;
    const add = `${row}.querySelector('[aria-label="Add Item"]')`;
    for (let count = 4; count <= 8; count++) {
      await view.evaluate(`${add}.click()`);
      await waitFor(`${row}.querySelectorAll("input").length === ${count * 2}`, "added vertex");
    }
    expect(await view.evaluate(add)).toBeNull();
    for (let i = 0; i < 5; i++) await view.evaluate("window.__p1b.undo()");
    expect(await view.evaluate(floor)).toEqual(triangle);
  });

  test("Browser: multi-select unshared notice, per-target proportional scale link, and real double-click label reset", async () => {
    const { view, waitFor } = await openFreshBrowserHarness();
    await waitFor(
      `Boolean(document.querySelector('#inspector-wrap [data-field-row="Transform2D.scaleX"]'))`,
      "Transform2D scale row",
    );

    const typeScaleAxis = async (rowField: string, index: 0 | 1, text: string) => {
      await view.evaluate(`(async () => {
          const inputs = document.querySelectorAll('#inspector-wrap [data-field-row=${JSON.stringify(rowField)}] input');
          const input = inputs[${index}];
          input.focus();
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
          setter.call(input, ${JSON.stringify(text)});
          input.dispatchEvent(new Event("input", { bubbles: true }));
          await new Promise((r) => setTimeout(r, 20));
          input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
          await new Promise((r) => setTimeout(r, 20));
        })()`);
    };

    // 1. Unshared notice: hidden on single / identical selection, singular on 1, plural on 2
    expect(
      await view.evaluate(
        `document.querySelector('#inspector-wrap [data-unshared-components-notice]')`,
      ),
    ).toBeNull();
    await view.evaluate(`window.__p1b.select(["hero", "heroTwin"])`);
    await new Promise((r) => setTimeout(r, 30));
    expect(
      await view.evaluate(
        `document.querySelector('#inspector-wrap [data-unshared-components-notice]')`,
      ),
    ).toBeNull();

    await view.evaluate(`window.__p1b.select(["box", "caption"])`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-unshared-components-notice]')?.textContent === "1 additional unshared component"`,
      "1 unshared notice",
    );
    await view.evaluate(`window.__p1b.select(["hero", "box"])`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-unshared-components-notice]')?.textContent === "2 additional unshared components"`,
      "2 unshared notice",
    );

    // 2. Multi-target linked scale preserves per-entity ratios (A=(2,4), B=(3,9)) in 1 undo step,
    //    and cache key stays independent of selection order & scoped by document.
    await view.evaluate(`window.__p1b.select(["pairA", "pairB"])`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link") === "false"`,
      "multi-select initially unlinked",
    );
    await view.evaluate(`document.querySelector('#inspector-wrap [data-scale-link]').click()`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link") === "true"`,
      "multi-select linked",
    );
    // Reversing selection order preserves the same doc+sorted-ids link preference
    await view.evaluate(`window.__p1b.select(["pairB", "pairA"])`);
    await new Promise((r) => setTimeout(r, 30));
    expect(
      await view.evaluate(
        `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link")`,
      ),
    ).toBe("true");

    // Switching documents does NOT leak link state
    await view.evaluate(`window.__p1b.openFile("scenes/second.scene")`);
    await view.evaluate(`window.__p1b.select(["pairA", "pairB"])`);
    await waitFor(
      `Boolean(document.querySelector('#inspector-wrap [data-scale-link]'))`,
      "second scene scale link",
    );
    expect(
      await view.evaluate(
        `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link")`,
      ),
    ).toBe("false");
    await view.evaluate(`window.__p1b.openFile("scenes/main.scene")`);
    await view.evaluate(`window.__p1b.select(["pairA", "pairB"])`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link") === "true"`,
      "main scene link state preserved",
    );

    const historyBeforeMulti = (await view.evaluate(`window.__p1b.historyCount()`)) as number;
    await typeScaleAxis("Transform2D.scaleX", 0, "6");
    expect(await view.evaluate(`window.__p1b.getEntity("pairA").Transform2D`)).toMatchObject({
      scaleX: 6,
      scaleY: 12,
    });
    expect(await view.evaluate(`window.__p1b.getEntity("pairB").Transform2D`)).toMatchObject({
      scaleX: 6,
      scaleY: 18,
    });
    expect((await view.evaluate(`window.__p1b.historyCount()`)) as number).toBe(
      historyBeforeMulti + 1,
    );

    // Single undo reverts BOTH entities together
    await view.evaluate(`window.__p1b.undo()`);
    expect(await view.evaluate(`window.__p1b.getEntity("pairA").Transform2D`)).toMatchObject({
      scaleX: 2,
      scaleY: 4,
    });
    expect(await view.evaluate(`window.__p1b.getEntity("pairB").Transform2D`)).toMatchObject({
      scaleX: 3,
      scaleY: 9,
    });

    // 3. Zero-axis preservation: (0, 4) linked -> X=2 keeps Y=4 (NOT 2)
    await view.evaluate(`window.__p1b.select(["zeroX"])`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link") === "false"`,
      "zeroX unlinked",
    );
    await view.evaluate(`document.querySelector('#inspector-wrap [data-scale-link]').click()`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link") === "true"`,
      "zeroX linked",
    );
    await typeScaleAxis("Transform2D.scaleX", 0, "2");
    expect(await view.evaluate(`window.__p1b.getEntity("zeroX").Transform2D`)).toMatchObject({
      scaleX: 2,
      scaleY: 4,
    });

    // Zero-both fallback: (0, 0) with no remembered ratio -> X=2 becomes (2, 2)
    await view.evaluate(`window.__p1b.select(["zeroBoth"])`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link") === "true"`,
      "zeroBoth linked",
    );
    await typeScaleAxis("Transform2D.scaleX", 0, "2");
    expect(await view.evaluate(`window.__p1b.getEntity("zeroBoth").Transform2D`)).toMatchObject({
      scaleX: 2,
      scaleY: 2,
    });

    // Passing through (0, 0) while linked preserves remembered non-zero ratio: (2, 4) -> X=0 -> X=3 -> (3, 6)
    await view.evaluate(`window.__p1b.select(["hero"])`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link") === "false"`,
      "hero unlinked",
    );
    await view.evaluate(`document.querySelector('#inspector-wrap [data-scale-link]').click()`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link") === "true"`,
      "hero linked",
    );
    await typeScaleAxis("Transform2D.scaleX", 0, "0");
    expect(await view.evaluate(`window.__p1b.getEntity("hero").Transform2D`)).toMatchObject({
      scaleX: 0,
      scaleY: 0,
    });
    await typeScaleAxis("Transform2D.scaleX", 0, "3");
    expect(await view.evaluate(`window.__p1b.getEntity("hero").Transform2D`)).toMatchObject({
      scaleX: 3,
      scaleY: 6,
    });

    // Signed scale ratio: (-2, 4) linked -> X=-3 -> (-3, 6) and X=3 -> (3, -6)
    await view.evaluate(`window.__p1b.select(["negFlip"])`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link") === "false"`,
      "negFlip unlinked",
    );
    await view.evaluate(`document.querySelector('#inspector-wrap [data-scale-link]').click()`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link") === "true"`,
      "negFlip linked",
    );
    await typeScaleAxis("Transform2D.scaleX", 0, "-3");
    expect(await view.evaluate(`window.__p1b.getEntity("negFlip").Transform2D`)).toMatchObject({
      scaleX: -3,
      scaleY: 6,
    });
    await typeScaleAxis("Transform2D.scaleX", 0, "3");
    expect(await view.evaluate(`window.__p1b.getEntity("negFlip").Transform2D`)).toMatchObject({
      scaleX: 3,
      scaleY: -6,
    });

    // Non-finite counterpart & out-of-bounds counterpart are rejected before issuing commands
    await view.evaluate(`window.__p1b.select(["hugeY"])`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link") === "false"`,
      "hugeY unlinked",
    );
    await view.evaluate(`document.querySelector('#inspector-wrap [data-scale-link]').click()`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link") === "true"`,
      "hugeY linked",
    );
    const historyBeforeOverflow = (await view.evaluate(`window.__p1b.historyCount()`)) as number;
    await typeScaleAxis("Transform2D.scaleX", 0, "4");
    expect(await view.evaluate(`window.__p1b.getEntity("hugeY").Transform2D`)).toMatchObject({
      scaleX: 2,
      scaleY: 1e308,
    });
    expect((await view.evaluate(`window.__p1b.historyCount()`)) as number).toBe(
      historyBeforeOverflow,
    );

    await view.evaluate(`window.__p1b.select(["bounded"])`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-field-row="BoundedScale.scaleX"]')`,
      "BoundedScale row",
    );
    await view.evaluate(`document.querySelector('#inspector-wrap [data-scale-link]').click()`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link") === "true"`,
      "bounded linked",
    );
    const historyBeforeBounds = (await view.evaluate(`window.__p1b.historyCount()`)) as number;
    await typeScaleAxis("BoundedScale.scaleX", 0, "3");
    const boundedAfter = (await view.evaluate(
      `window.__p1b.getEntity("bounded").BoundedScale`,
    )) as { scaleX?: number; scaleY?: number };
    expect(boundedAfter.scaleX).toBeUndefined();
    expect(boundedAfter.scaleY).toBe(5);
    expect((await view.evaluate(`window.__p1b.historyCount()`)) as number).toBe(
      historyBeforeBounds,
    );

    // 4. Real production double-click label reset on scalar, axis, and prefab-inherited fields
    await view.evaluate(`window.__p1b.select(["hero"])`);
    await waitFor(
      `Boolean(document.querySelector('#inspector-wrap [data-field-row="HeroTag.hp"]'))`,
      "HeroTag.hp row",
    );
    await view.evaluate(`(async () => {
        const hpLabel = document.querySelector('#inspector-wrap [data-field-row="HeroTag.hp"] span');
        hpLabel.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
        const xAxisLabel = document.querySelector('#inspector-wrap [data-field-row="Transform2D.x"] span[aria-hidden="true"]');
        xAxisLabel.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 30));
      })()`);
    expect(await view.evaluate(`window.__p1b.getEntity("hero").HeroTag.hp`)).toBeUndefined();
    expect(
      await view.evaluate(
        `document.querySelector('#inspector-wrap [data-field-row="HeroTag.hp"] input')?.value`,
      ),
    ).toBe("100");
    expect(await view.evaluate(`window.__p1b.getEntity("hero").Transform2D.x`)).toBeUndefined();
    expect(
      await view.evaluate(
        `document.querySelector('#inspector-wrap [data-field-row="Transform2D.x"] input')?.value`,
      ),
    ).toBe("0");

    // Prefab instance override resets to prefab inherited value (50, NOT schema 100) in 1 step
    await view.evaluate(`window.__p1b.select(["slime/body"])`);
    await waitFor(
      `Boolean(document.querySelector('#inspector-wrap [data-field-row="HeroTag.hp"]'))`,
      "slime/body HeroTag.hp row",
    );
    const historyBeforePrefabReset = (await view.evaluate(`window.__p1b.historyCount()`)) as number;
    await view.evaluate(`(async () => {
        const hpLabel = document.querySelector('#inspector-wrap [data-field-row="HeroTag.hp"] span');
        hpLabel.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 30));
      })()`);
    expect(await view.evaluate(`window.__p1b.getEntity("slime/body").HeroTag.hp`)).toBe(50);
    expect((await view.evaluate(`window.__p1b.historyCount()`)) as number).toBe(
      historyBeforePrefabReset + 1,
    );
    expect(await view.evaluate(`window.__p1b.getRaw().entities.slime?.overrides`)).toBeUndefined();

    // 5. Paired boolean checkboxes (Sprite.flipX / Sprite.flipY) flip cleanly with 1 history entry
    await view.evaluate(`window.__p1b.select(["hero"])`);
    await waitFor(
      `Boolean(document.querySelector('#inspector-wrap [data-field-row="Sprite.flipX"]'))`,
      "Sprite.flipX row",
    );
    const historyBeforeFlip = (await view.evaluate(`window.__p1b.historyCount()`)) as number;
    await view.evaluate(`(async () => {
        const flipRow = document.querySelector('#inspector-wrap [data-field-row="Sprite.flipX"]');
        const checkboxes = flipRow.querySelectorAll('[role="checkbox"], input[type="checkbox"], button');
        checkboxes[0].click();
        await new Promise((r) => setTimeout(r, 30));
      })()`);
    expect(await view.evaluate(`window.__p1b.getEntity("hero").Sprite.flipX`)).toBe(true);
    expect((await view.evaluate(`window.__p1b.historyCount()`)) as number).toBe(
      historyBeforeFlip + 1,
    );

    // 6. Atomic all-or-nothing multi-target validation: pairA=(2,4) + hugeY=(2,1e308), linked, X=4 or scrub rejects ENTIRE batch
    await view.evaluate(`window.__p1b.select(["pairA", "hugeY"])`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link") === "false"`,
      "pairA+hugeY unlinked",
    );
    await view.evaluate(`document.querySelector('#inspector-wrap [data-scale-link]').click()`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link") === "true"`,
      "pairA+hugeY linked",
    );
    const historyBeforeAtomic = (await view.evaluate(`window.__p1b.historyCount()`)) as number;
    await typeScaleAxis("Transform2D.scaleX", 0, "4");
    expect(await view.evaluate(`window.__p1b.getEntity("pairA").Transform2D`)).toMatchObject({
      scaleX: 2,
      scaleY: 4,
    });
    expect(await view.evaluate(`window.__p1b.getEntity("hugeY").Transform2D`)).toMatchObject({
      scaleX: 2,
      scaleY: 1e308,
    });
    expect((await view.evaluate(`window.__p1b.historyCount()`)) as number).toBe(
      historyBeforeAtomic,
    );
    // Also verify scrub drag preview rejects atomically without mutating pairA
    await view.evaluate(`(async () => {
        const axisSpan = document.querySelector('#inspector-wrap [data-field-row="Transform2D.scaleX"] span[aria-hidden="true"]');
        axisSpan.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 21, button: 0, clientX: 20, bubbles: true }));
        axisSpan.dispatchEvent(new PointerEvent("pointermove", { pointerId: 21, clientX: 60, bubbles: true }));
        axisSpan.dispatchEvent(new PointerEvent("pointerup", { pointerId: 21, clientX: 60, bubbles: true }));
        await new Promise((r) => setTimeout(r, 30));
      })()`);
    expect(await view.evaluate(`window.__p1b.getEntity("pairA").Transform2D`)).toMatchObject({
      scaleX: 2,
      scaleY: 4,
    });
    expect((await view.evaluate(`window.__p1b.historyCount()`)) as number).toBe(
      historyBeforeAtomic,
    );

    // 7. Selection-scoped ratio lifetime: unlinking {pairA, pairB} does NOT erase single pairA's link or remembered ratio
    await view.evaluate(`window.__p1b.reset()`);
    await waitFor(
      `Boolean(document.querySelector('#inspector-wrap [data-field-row="Transform2D.scaleX"]'))`,
      "reset ready",
    );
    await view.evaluate(`window.__p1b.select(["pairA"])`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link") === "false"`,
      "single pairA unlinked",
    );
    await view.evaluate(`document.querySelector('#inspector-wrap [data-scale-link]').click()`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link") === "true"`,
      "single pairA linked",
    );
    await typeScaleAxis("Transform2D.scaleX", 0, "0");
    expect(await view.evaluate(`window.__p1b.getEntity("pairA").Transform2D`)).toMatchObject({
      scaleX: 0,
      scaleY: 0,
    });
    // Select {pairA, negFlip}, link then unlink the group
    await view.evaluate(`window.__p1b.select(["pairA", "negFlip"])`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link") === "false"`,
      "group unlinked",
    );
    await view.evaluate(`document.querySelector('#inspector-wrap [data-scale-link]').click()`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link") === "true"`,
      "group linked",
    );
    await view.evaluate(`document.querySelector('#inspector-wrap [data-scale-link]').click()`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link") === "false"`,
      "group unlinked again",
    );
    // Reselect single pairA -> link is STILL on and ratio 1:2 writes (2, 4)
    await view.evaluate(`window.__p1b.select(["pairA"])`);
    await waitFor(
      `document.querySelector('#inspector-wrap [data-scale-link]')?.getAttribute("data-scale-link") === "true"`,
      "single pairA still linked",
    );
    await typeScaleAxis("Transform2D.scaleX", 0, "2");
    expect(await view.evaluate(`window.__p1b.getEntity("pairA").Transform2D`)).toMatchObject({
      scaleX: 2,
      scaleY: 4,
    });
  });

  test("Browser: right-clicking empty space in the Entities tree offers what can be made there, not the last row's actions", async () => {
    const { view, waitFor } = await openFreshBrowserHarness();
    const menuText = `[...document.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent).join("|")`;
    await waitFor(
      `Boolean(document.querySelector('#entities-wrap [data-entity-id="hero"]'))`,
      "hero row rendered",
    );

    await view.evaluate(`document.querySelector('#entities-wrap [data-entity-id="hero"]')
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 40 }))`);
    await waitFor(`document.querySelectorAll('[role="menuitem"]').length > 0`, "row menu");
    expect(await view.evaluate(menuText)).not.toContain("Create Entity ▸");
    await view.evaluate(
      `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
    );
    await waitFor(`document.querySelectorAll('[role="menuitem"]').length === 0`, "row menu closed");

    // Below the last row: the trigger element itself, not a row.
    await view.evaluate(`(() => {
        const rows = document.querySelector('#entities-wrap [role="tree"] > div');
        rows.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 500 }));
      })()`);
    await waitFor(`document.querySelectorAll('[role="menuitem"]').length > 0`, "empty menu");
    expect(await view.evaluate(menuText)).toContain("Create Entity ▸");
  });

  test("Browser: a name another entity has is said at the rename field, and Enter keeps the field open", async () => {
    const { view, waitFor } = await openFreshBrowserHarness();
    const field = `document.querySelector('#entities-wrap [role="tree"] input')`;
    const type = (text: string) =>
      view.evaluate(`(() => {
        const input = ${field};
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, ${JSON.stringify(text)});
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
    await view.evaluate(`window.__p1b.startRename("hero")`);
    await waitFor(`Boolean(${field})`, "rename field");
    const before = await view.evaluate(`window.__p1b.historyCount()`);

    await type("box");
    await waitFor(
      `[...document.querySelectorAll('[role="alert"]')].some((el) => el.textContent === "Name is already in use")`,
      "inline duplicate-name error",
    );
    expect(await view.evaluate(`${field}.getAttribute("aria-invalid")`)).toBe("true");
    await view.evaluate(
      `${field}.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`,
    );
    await Bun.sleep(100);
    expect(await view.evaluate(`Boolean(${field})`)).toBe(true);
    expect(await view.evaluate(`window.__p1b.historyCount()`)).toBe(before);

    await type("hero2");
    await waitFor(`!document.querySelector('[role="alert"]')`, "error gone for a free name");
  });

  test("Browser: Entities popover component filter preserves ancestor rows, handles Enter/ArrowDown traversal, and clears cleanly", async () => {
    const { view, waitFor } = await openFreshBrowserHarness();
    await waitFor(
      `Boolean(document.querySelector('#entities-wrap [data-component-filter-trigger]'))`,
      "filter trigger rendered",
    );

    // Idle state has no permanent chip rail polluting keyboard tab stops
    expect(
      await view.evaluate(`document.querySelector('#entities-wrap [data-entity-component-chips]')`),
    ).toBeNull();
    expect(
      await view.evaluate(`document.querySelector('#entities-wrap [data-component-chip]')`),
    ).toBeNull();

    // Open filter popover and toggle Text2D -> shows caption AND ancestor `group`, updates count badge + summary bar
    await view.evaluate(
      `document.querySelector('#entities-wrap [data-component-filter-trigger]').click()`,
    );
    await waitFor(
      `Boolean(document.querySelector('[data-component-filter-popover] [data-component-chip="Text2D"]'))`,
      "Text2D option in popover",
    );
    await view.evaluate(
      `document.querySelector('[data-component-filter-popover] [data-component-chip="Text2D"]').click()`,
    );
    await waitFor(
      `document.querySelector('#entities-wrap #entity-search')?.value === "Text2D"`,
      "search set to Text2D",
    );
    await waitFor(
      `document.querySelector('#entities-wrap [data-component-filter-count]')?.textContent === "1"`,
      "filter count badge 1",
    );
    await waitFor(
      `!document.querySelector('#entities-wrap [data-entity-id="box"]')`,
      "non-matching box filtered out",
    );
    expect(
      await view.evaluate(
        `Boolean(document.querySelector('#entities-wrap [data-entity-id="caption"]'))`,
      ),
    ).toBe(true);
    expect(
      await view.evaluate(
        `Boolean(document.querySelector('#entities-wrap [data-entity-id="group"]'))`,
      ),
    ).toBe(true);

    // Escape closes popover; Enter/ArrowDown in search selects matching leaf `caption` (skipping context ancestor `group`) and focuses tree
    await view.evaluate(`(() => {
        const pop = document.querySelector('[data-component-filter-popover]');
        (pop ?? document.activeElement ?? document.body).dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        );
      })()`);
    await waitFor(
      `!document.querySelector('[data-component-filter-popover]')`,
      "filter popover closed",
    );
    await view.evaluate(`(() => {
        const search = document.querySelector('#entities-wrap #entity-search');
        search.focus();
        search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      })()`);
    await waitFor(
      `JSON.stringify(window.__p1b.getSelection()) === JSON.stringify(["caption"])`,
      "ArrowDown selected matching descendant caption",
    );
    expect(
      await view.evaluate(
        `document.activeElement === document.querySelector('#entities-wrap [role="tree"]')`,
      ),
    ).toBe(true);

    // 1-click Clear in summary bar restores all entities
    await view.evaluate(
      `document.querySelector('#entities-wrap [data-entity-component-filter-summary] [data-component-chip-clear]').click()`,
    );
    await waitFor(
      `document.querySelector('#entities-wrap #entity-search')?.value === ""`,
      "search cleared",
    );
    await waitFor(
      `Boolean(document.querySelector('#entities-wrap [data-entity-id="box"]'))`,
      "all entities restored",
    );
    expect(
      await view.evaluate(
        `document.querySelector('#entities-wrap [data-entity-component-filter-summary]')`,
      ),
    ).toBeNull();
  });
});
