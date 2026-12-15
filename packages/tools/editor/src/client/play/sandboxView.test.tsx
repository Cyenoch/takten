import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { createSandboxStorage } from "@takten/platform";
import { Effect } from "effect";

import { Store } from "../../client/store";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import {
  cssRulesForClasses,
  installTestDom as installSharedTestDom,
  loadTestCreateRoot,
  type MiniDomNode,
} from "../../ui/testDomHarness";
import { createLiveDevGuard } from "./liveDevGuard";
import type { PlayRun } from "./run";
import { fakeServices } from "./sandboxDeps";
import { createSandboxDbBridge } from "./sandboxDevtools";
import type { SandboxDevtoolsPanel as SandboxDevtoolsPanelType } from "./sandboxPanel";

interface CompiledSandboxMods {
  readonly SandboxDevtoolsPanel: typeof SandboxDevtoolsPanelType;
  readonly css: string;
}

let mods: CompiledSandboxMods;
let createRoot: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  createRoot = await loadTestCreateRoot();
  const playDir = import.meta.dir;
  const { mods: imported, css } = await compileEditorTestModule<Omit<CompiledSandboxMods, "css">>({
    resolveFrom: playDir,
    code: `export { SandboxDevtoolsPanel } from ${JSON.stringify(join(playDir, "sandboxPanel.tsx"))};\n`,
  });
  mods = { ...imported, css };
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

type MiniNode = MiniDomNode;

function installTestDom() {
  return installSharedTestDom({
    clientWidth: () => 480,
    clientHeight: () => 140,
    scrollWidth: () => 480,
    scrollHeight: () => 420,
    offsetHeight: () => 26,
    clampScrollTop: true,
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      right: 480,
      bottom: 140,
      width: 480,
      height: 140,
    }),
    getComputedStyle: () => ({
      color: "#888",
      fontSize: "12px",
      fontFamily: "sans-serif",
      overflowX: "hidden",
      overflowY: "auto",
    }),
  });
}

describe("SandboxDevtoolsPanel Neutral Carbon Craft UI", () => {
  let root: Root | null = null;
  let cleanupDom: (() => void) | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    cleanupDom?.();
    cleanupDom = null;
  });

  test("switches real tabs via SandboxDevtoolsPanel, scrolls wrapping rules and call log together in a non-shrinking pane body, and marks primary payloads selectable", async () => {
    const { SandboxDevtoolsPanel, css } = mods;
    const dom = installTestDom();
    cleanupDom = dom.cleanup;

    const storage = createSandboxStorage();
    await Effect.runPromise(storage.set("settings", '{"volume":0.8}'));

    const guard = createLiveDevGuard({
      initialState: { mode: "sandbox", rpcBackend: "inproc-fullstack" },
      currentStep: () => 5,
      currentEpoch: () => 0,
    });
    guard.recordCall({
      stepIndex: 5,
      channel: "Unary",
      tag: "BuyItem",
      payload: { id: "potion" },
      ok: false,
      dryRun: false,
      durationMs: 2.5,
      errorTag: "Denied",
      errorMessage: '{"error":"insufficient_gold"}',
    });

    const dbBridge = createSandboxDbBridge({
      postControl: async (cmd) => {
        if (cmd._tag === "CaptureCheckpoint") {
          return {
            _tag: "CaptureCheckpoint",
            dbCheckpointId: 1,
            step: cmd.step,
            epoch: cmd.epoch,
            deduplicated: false,
            serializeCount: 1,
          };
        }
        return {
          _tag: "InspectStep",
          dbCheckpointId: 1,
          step: 5,
          sqlite: { tables: [], diffs: [], truncated: false },
          cache: {
            kv: [{ key: "k1", value: "v1", remainingTtlMs: 1000 }],
            locks: [],
            leaderboards: [],
          },
          objectStore: {
            entries: [],
            uniqueBlobCount: 0,
            totalLogicalBytes: 0,
            totalDeduplicatedBytes: 0,
            diff: { added: [], removed: [], modified: [] },
          },
        };
      },
    });
    await dbBridge.captureStep(5, 0);
    await dbBridge.inspectStep(5);

    const manyRules = Array.from({ length: 14 }, (_, i) => ({
      tag: `RuleLongEndpoint${String(i).padStart(2, "0")}`,
      mode: "error" as const,
      delayMs: 15,
      errorTag: "Denied",
    }));

    const app = buildTestApp(createApp().use(fakeServices()));
    const run = {
      app,
      state: new Store({
        step: 5,
        revision: 1,
        runEnv: { mode: "sandbox", rpcBackend: "inproc-fullstack" },
        twoPlayer: null,
      }),
      sandboxStorage: storage,
      liveDevGuard: guard,
      dbBridge,
      fakeServices: null,
      getServicePresets: () => ({}),
      getNetworkRules: () => manyRules,
      clearStorageFaultsAndReset: () => {},
      bumpRevision: () => {},
      removeNetworkRule: () => {},
      upsertNetworkRule: () => {},
      requestSeek: () => {},
      captureDbCheckpoint: async () => {},
      refreshDbInspect: async () => {},
    } as unknown as PlayRun;

    const container = (dom.doc as unknown as { createElement(t: string): MiniNode }).createElement(
      "div",
    );
    (dom.doc.body as MiniNode & { appendChild(c: MiniNode): void }).appendChild(container);
    root = createRoot(container as unknown as Element);

    await act(async () => {
      root!.render(createElement(SandboxDevtoolsPanel, { run, onRestart: () => {} }));
    });

    const tabs = container.querySelectorAll('[role="tab"]');
    expect(tabs).toHaveLength(4);

    // 1. Storage tab (default): primary key & preview are selectable, "kv" badge is not.
    expect(container.querySelector('[data-panel="storage"]')).not.toBeNull();
    const selectableStorage = container
      .querySelectorAll('[data-selectable="true"]')
      .map((n) => ({ text: n.textContent, css: cssRulesForClasses(css, n.className) }));
    const settingsLeaf = selectableStorage.find((s) => s.text === "settings");
    expect(settingsLeaf).toBeDefined();
    expect(settingsLeaf!.css).toContain("user-select:text");
    const kvBadge = container.querySelectorAll("span").find((s) => s.textContent === "kv");
    expect(kvBadge).toBeDefined();
    expect(kvBadge!.getAttribute("data-selectable")).toBeNull();
    expect(cssRulesForClasses(css, kvBadge!.className)).not.toContain("user-select:text");

    // The panel shows the step where the game rests: not what the scrubber passes on its way there.
    await Effect.runPromise(storage.set("passed", "1"));
    await act(async () => {
      (run.state as unknown as Store<{ step: number; revision: number }>).set({ step: 3 });
    });
    expect(container.textContent).not.toContain("passed");
    await act(async () => {
      (run.state as unknown as Store<{ step: number; revision: number }>).set({ revision: 2 });
    });
    expect(container.textContent).toContain("passed");

    // 2. Switch to Network tab via real tab click: verify single bounded pane scroller & flex-shrink:0 body.
    await act(async () => {
      tabs[1]!.click();
    });
    const networkPanel = container.querySelector('[data-panel="network"]');
    expect(networkPanel).not.toBeNull();
    expect(cssRulesForClasses(css, networkPanel!.className)).toContain("overflow:hidden");

    const pane = networkPanel!.children[0]!;
    const paneCss = cssRulesForClasses(css, pane.className);
    expect(paneCss).toContain("overflow:auto");
    expect(paneCss).toContain("height:100%");
    expect(paneCss).toContain("min-height:0");
    expect(paneCss).toContain("flex-direction:column");

    const [toolbar, rulesBar, paneBody] = pane.children;
    expect(toolbar!.getAttribute("role")).toBe("group");
    expect(cssRulesForClasses(css, toolbar!.className)).toContain("min-height:36px");
    expect(cssRulesForClasses(css, rulesBar!.className)).toContain("flex-shrink:0");
    const bodyCss = cssRulesForClasses(css, paneBody!.className);
    expect(bodyCss).toContain("flex:1 0 auto");
    expect(bodyCss).not.toContain("overflow:auto");

    const ruleButton = container
      .querySelectorAll("button")
      .find((b) => b.textContent.includes("RuleLongEndpoint00:error (15ms)"));
    expect(ruleButton).toBeDefined();
    expect(ruleButton!.querySelector("svg")).not.toBeNull();
    expect(ruleButton!.textContent).not.toContain("×");
    expect(cssRulesForClasses(css, ruleButton!.className)).not.toContain("cursor:pointer");
    expect(container.textContent).toContain("RuleLongEndpoint13:error (15ms)");

    const errLeaf = paneBody!
      .querySelectorAll('[data-selectable="true"]')
      .find((n) => n.textContent.includes("insufficient_gold"));
    expect(errLeaf).toBeDefined();
    expect(cssRulesForClasses(css, errLeaf!.className)).toContain("user-select:text");

    // 3. Switch to Database tab via real tab click: sticky headers + selectable KV entries.
    await act(async () => {
      tabs[2]!.click();
    });
    const dbPanel = container.querySelector('[data-panel="database"]');
    expect(dbPanel).not.toBeNull();
    const kvLeaf = dbPanel!
      .querySelectorAll('[data-selectable="true"]')
      .find((n) => n.textContent.includes("k1") && n.textContent.includes("v1"));
    expect(kvLeaf).toBeDefined();
    expect(cssRulesForClasses(css, kvLeaf!.className)).toContain("user-select:text");

    const dbSectionTitle = dbPanel!
      .querySelectorAll("div")
      .find((d) => d.textContent.includes("SQLite") && d.children.length === 0);
    expect(dbSectionTitle).toBeDefined();
    const stickyCss = cssRulesForClasses(css, dbSectionTitle!.className);
    expect(stickyCss).toContain("position:sticky");
    expect(stickyCss).toContain("background-color:var(");
    expect(stickyCss).not.toContain("user-select:text");

    // 4. Switch to Platform tab via real tab click.
    await act(async () => {
      tabs[3]!.click();
    });
    expect(container.querySelector('[data-panel="platform"]')).not.toBeNull();
    expect(container.textContent).toContain("FakeServices unavailable");
  });

  test("C-12 & C-18: Network tab labels call count with unit, leaves Delay (ms) placeholder visible, and QuotaFull includes injected reason", async () => {
    const dom = installTestDom();
    let root: Root | null = null;
    try {
      const guard = createLiveDevGuard({
        initialState: { mode: "sandbox", rpcBackend: "schema-mock" },
        currentStep: () => 1,
        currentEpoch: () => 0,
      });
      const storage = createSandboxStorage();
      const fake = fakeServices();
      const app = buildTestApp(createApp().use(fake));
      const store = new Store({
        mode: "paused" as const,
        lifecycle: { kind: "paused" as const },
        runEnv: guard.getState(),
        remoteRoom: null,
        twoPlayer: null,
        scope: "retroactive-initial" as const,
        fault: null,
        divergedAt: null,
        sandboxError: null,
        overrideSteps: [] as number[],
        step: 1,
        first: 0,
        end: 1,
        overlapCount: 0,
        revision: 0,
      });
      const run = {
        app,
        state: store,
        liveDevGuard: guard,
        sandboxStorage: storage,
        sandboxFileStore: { snapshot: () => ({ entries: [] }) },
        getNetworkRules: () => [],
        upsertNetworkRule: () => {},
        removeNetworkRule: () => {},
        getServicePresets: () => ({}),
        setServicePreset: () => {},
        bumpRevision: () => {},
      } as unknown as PlayRun;

      const container = (
        dom.doc as unknown as { createElement(t: string): MiniNode }
      ).createElement("div");
      (dom.doc.body as MiniNode & { appendChild(c: MiniNode): void }).appendChild(container);
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(createElement(mods.SandboxDevtoolsPanel, { run, onRestart: () => {} }));
      });
      const tabs = container.querySelectorAll('[role="tab"]');
      await act(async () => {
        tabs[1]!.click();
      });
      expect(container.textContent).toContain("0 calls");
      const delayInput = container.querySelector('input[placeholder="Delay (ms)"]') as unknown as {
        readonly value: string;
      } | null;
      expect(delayInput).not.toBeNull();
      expect(delayInput!.value).toBe("");

      // Verify C-18 QuotaFull error message clearly names injected QuotaFull fault.
      storage.injectQuotaFull(true);
      await expect(
        Effect.runPromise(storage.set("save", JSON.stringify({ level: 1 }))),
      ).rejects.toThrow(/injected QuotaFull fault/);
    } finally {
      if (root) {
        await act(async () => root!.unmount());
      }
      dom.cleanup();
    }
  });
});
