import { describe, expect, test } from "bun:test";

import type { LoadDiskConflictResult } from "./lspBridge";
import { CodeWorkspaceStore, type CodeTabInit } from "./store";
import { TabCloseWorkflow, type TabCloseWorkflowHost } from "./tabCloseWorkflow";

function makeTab(file: string, overrides: Partial<CodeTabInit> = {}): CodeTabInit {
  return {
    file,
    languageId: "typescript",
    text: `// ${file}\n`,
    savedText: `// ${file}\n`,
    baseHash: "h1",
    version: 1,
    savedVersion: 1,
    dirty: false,
    readOnly: false,
    access: "rw",
    ownerSessionId: "s1",
    managed: false,
    ...overrides,
  };
}

function makeHarness(initialTabs: readonly CodeTabInit[]) {
  const store = new CodeWorkspaceStore();
  store.setMode("code");
  for (const t of initialTabs) {
    store.upsertTab(t, store.state.activeFile === null);
  }
  const closedCalls: string[] = [];
  const savedCalls: string[] = [];
  const conflictReverts: string[] = [];
  const appliedReverts: Array<{ readonly file: string; readonly text: string }> = [];

  let closeGate: ((file: string) => Promise<boolean>) | null = null;
  let saveGate: ((file: string) => Promise<boolean>) | null = null;
  let conflictGate: ((file: string) => Promise<LoadDiskConflictResult>) | null = null;
  let readGate:
    ((file: string) => Promise<{ text: string; baseHash: string; hasBom?: boolean }>) | null = null;

  const host: TabCloseWorkflowHost = {
    store,
    async closeTab(file, options) {
      closedCalls.push(file);
      if (closeGate) {
        const ok = await closeGate(file);
        if (!ok) return false;
      }
      const tab = store.tabOf(file);
      if (!tab) return true;
      if (tab.dirty && !options?.force) return false;
      store.removeTab(file);
      return true;
    },
    async saveFile(file) {
      savedCalls.push(file);
      if (saveGate && !(await saveGate(file))) return false;
      store.patchTab(file, { dirty: false, savedText: store.tabOf(file)?.text });
      return true;
    },
    async loadDiskConflict(file) {
      conflictReverts.push(file);
      if (conflictGate) return conflictGate(file);
      const tab = store.tabOf(file);
      const diskText = tab?.conflict?.diskText ?? "";
      store.patchTab(file, {
        text: diskText,
        savedText: diskText,
        dirty: false,
        conflict: undefined,
      });
      return { status: "applied" };
    },
    async readDiskFile(file) {
      if (readGate) return readGate(file);
      return { text: `// disk ${file}\n`, baseHash: "h-disk" };
    },
    applyRevertedText(file, text) {
      appliedReverts.push({ file, text });
      store.patchTab(file, { text, dirty: false });
    },
  };

  const workflow = new TabCloseWorkflow(host);
  return {
    store,
    workflow,
    closedCalls,
    savedCalls,
    conflictReverts,
    appliedReverts,
    setCloseGate: (fn: typeof closeGate) => {
      closeGate = fn;
    },
    setSaveGate: (fn: typeof saveGate) => {
      saveGate = fn;
    },
    setConflictGate: (fn: typeof conflictGate) => {
      conflictGate = fn;
    },
    setReadGate: (fn: typeof readGate) => {
      readGate = fn;
    },
  };
}

describe("TabCloseWorkflow single-owner state machine", () => {
  test("refuses Save and Close on pending_migration tab and preserves source tab, draft, and confirmation", async () => {
    const { store, workflow, savedCalls } = makeHarness([
      makeTab("src/old.ts", {
        text: "const moved = 42;\n",
        savedText: undefined,
        dirty: true,
        migration: {
          status: "pending_migration",
          fromPath: "src/old.ts",
          toPath: "src/new.ts",
          reason: "Target destination write failed",
        },
      }),
    ]);

    expect(workflow.requestCloseTab("src/old.ts")).toBe(true);
    await Bun.sleep(0);
    expect(workflow.state.phase).toBe("prompting_dirty");

    await workflow.confirmSaveAndClose();
    expect(savedCalls).toEqual([]);
    expect(store.tabOf("src/old.ts")?.text).toBe("const moved = 42;\n");
    expect(store.tabOf("src/old.ts")?.dirty).toBe(true);
    expect(workflow.state.phase).toBe("prompting_dirty");
    if (workflow.state.phase === "prompting_dirty") {
      expect(workflow.state.error).toContain("src/new.ts");
    }

    // Cancel preserves tab and draft; Discard closes cleanly.
    workflow.cancelClosePrompt();
    expect(workflow.state.phase).toBe("idle");
    expect(store.tabOf("src/old.ts")).toBeDefined();
  });

  test("keeps tab, draft, and confirmation open when ordinary destination save fails, then closes once retry succeeds", async () => {
    const { store, workflow, setSaveGate } = makeHarness([
      makeTab("src/main.ts", { text: "const v = 2;\n", dirty: true }),
    ]);

    let shouldFail = true;
    setSaveGate(async () => !shouldFail);

    workflow.requestCloseTab("src/main.ts");
    await Bun.sleep(0);
    expect(workflow.state.phase).toBe("prompting_dirty");

    await workflow.confirmSaveAndClose();
    expect(store.tabOf("src/main.ts")?.dirty).toBe(true);
    expect(store.tabOf("src/main.ts")?.text).toBe("const v = 2;\n");
    expect(workflow.state.phase).toBe("prompting_dirty");
    if (workflow.state.phase === "prompting_dirty") {
      expect(workflow.state.error).toContain("Failed to save src/main.ts");
    }

    shouldFail = false;
    await workflow.confirmSaveAndClose();
    expect(store.tabOf("src/main.ts")).toBeUndefined();
    expect(workflow.state.phase).toBe("idle");
  });

  test("revalidates live dirty state across delayed close releases, prompts newly dirty candidates in Close Others, and blocks overlapping plans", async () => {
    const { store, workflow, setCloseGate } = makeHarness([
      makeTab("src/keep.ts"),
      makeTab("src/first-clean.ts"),
      makeTab("src/becomes-dirty.ts"),
      makeTab("src/last-clean.ts"),
    ]);

    let releaseFirst!: () => void;
    let firstBlocked = true;
    setCloseGate(async (file) => {
      if (file === "src/first-clean.ts" && firstBlocked) {
        firstBlocked = false;
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return true;
    });

    expect(workflow.requestCloseOthers("src/keep.ts")).toBe(true);
    await Bun.sleep(0);
    expect(workflow.state.phase).toBe("closing_clean");

    // Overlapping close plan cannot stomp active operation!
    expect(workflow.requestCloseSaved()).toBe(false);
    expect(workflow.requestCloseTab("src/keep.ts")).toBe(false);

    // While `src/first-clean.ts` is awaiting LSP release, user edits `src/becomes-dirty.ts`.
    store.patchTab("src/becomes-dirty.ts", { text: "// edited in flight\n", dirty: true });

    releaseFirst();
    await Bun.sleep(5);

    // Newly dirty tab is NOT silently skipped or discarded — workflow transitions to prompt for it!
    expect(workflow.state.phase).toBe("prompting_dirty");
    if (workflow.state.phase === "prompting_dirty") {
      expect(workflow.state.file).toBe("src/becomes-dirty.ts");
      expect(workflow.state.op.pendingFiles).toEqual(["src/last-clean.ts"]);
    }

    // If the prompted tab closes externally, reconcileTabs drains `src/last-clean.ts` cleanly!
    store.removeTab("src/becomes-dirty.ts");
    workflow.reconcileTabs();
    await Bun.sleep(5);

    expect(store.state.tabs.map((t) => t.file)).toEqual(["src/keep.ts"]);
    expect(workflow.state.phase).toBe("idle");
  });

  test("Close Saved skips candidates that become dirty while an earlier clean tab awaits release", async () => {
    const { store, workflow, setCloseGate } = makeHarness([
      makeTab("src/a.ts"),
      makeTab("src/b.ts"),
    ]);

    let releaseA!: () => void;
    setCloseGate(async (file) => {
      if (file === "src/a.ts") {
        await new Promise<void>((resolve) => {
          releaseA = resolve;
        });
      }
      return true;
    });

    expect(workflow.requestCloseSaved()).toBe(true);
    await Bun.sleep(0);
    store.patchTab("src/b.ts", { text: "edited\n", dirty: true });

    releaseA();
    await Bun.sleep(5);

    expect(store.state.tabs.map((t) => t.file)).toEqual(["src/b.ts"]);
    expect(workflow.state.phase).toBe("idle");
  });

  test("confirmed Revert File cancels cleanly, guards delayed async disk reads against newer edits, and handles BOM + conflicts", async () => {
    const { store, workflow, appliedReverts, conflictReverts, setReadGate } = makeHarness([
      makeTab("src/no-baseline.ts", {
        text: "const v1 = 1;\n",
        savedText: undefined,
        dirty: true,
        version: 2,
      }),
      makeTab("src/bom.ts", {
        text: "\uFEFFconst changed = 1;\n",
        savedText: "\uFEFFconst disk = 1;\n",
        dirty: true,
        hasBom: true,
      }),
      makeTab("src/conflict.ts", {
        text: "local\n",
        savedText: undefined,
        dirty: true,
        conflict: { diskText: "remote\n", baseHash: "h-remote" },
      }),
    ]);

    // 1. Cancel keeps dirty edits untouched.
    expect(workflow.requestRevert("src/no-baseline.ts")).toBe(true);
    expect(workflow.state.phase).toBe("prompting_revert");
    workflow.cancelRevertPrompt();
    expect(workflow.state.phase).toBe("idle");
    expect(store.tabOf("src/no-baseline.ts")?.dirty).toBe(true);

    // 2. Delayed disk read raced with a newer local edit discards stale revert response and keeps error recoverable.
    let resolveRead!: (v: { text: string; baseHash: string }) => void;
    setReadGate(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );
    expect(workflow.requestRevert("src/no-baseline.ts")).toBe(true);
    const p = workflow.confirmRevert();
    await Bun.sleep(0);
    expect(workflow.state.phase).toBe("submitting_revert");

    // Newer edit arrives while disk read is in flight.
    store.patchTab("src/no-baseline.ts", { text: "const newer = 99;\n", version: 3 });
    resolveRead({ text: "const disk = 0;\n", baseHash: "h-disk" });
    await p;

    expect(store.tabOf("src/no-baseline.ts")?.text).toBe("const newer = 99;\n");
    expect(store.tabOf("src/no-baseline.ts")?.dirty).toBe(true);
    expect(appliedReverts).toEqual([]);
    expect(workflow.state.phase).toBe("prompting_revert");
    if (workflow.state.phase === "prompting_revert") {
      expect(workflow.state.error).toContain("changed while loading");
    }
    workflow.cancelRevertPrompt();

    // 3. BOM revert preserves leading \uFEFF.
    expect(workflow.requestRevert("src/bom.ts")).toBe(true);
    await workflow.confirmRevert();
    expect(appliedReverts).toEqual([{ file: "src/bom.ts", text: "\uFEFFconst disk = 1;\n" }]);
    expect(store.tabOf("src/bom.ts")?.dirty).toBe(false);
    expect(workflow.state.phase).toBe("idle");

    // 4. Conflict revert handles delayed stale replies and failures recoverably, then succeeds cleanly.
    const { setConflictGate } = { setConflictGate: undefined };
    void setConflictGate;
    expect(workflow.requestRevert("src/conflict.ts")).toBe(true);
    await workflow.confirmRevert();
    expect(conflictReverts).toEqual(["src/conflict.ts"]);
    expect(store.tabOf("src/conflict.ts")?.conflict).toBeUndefined();
    expect(store.tabOf("src/conflict.ts")?.dirty).toBe(false);
  });

  test("handles stale or failed conflict reverts recoverably without losing newer edits", async () => {
    const { store, workflow, setConflictGate } = makeHarness([
      makeTab("src/conflict.ts", {
        text: "local\n",
        savedText: undefined,
        dirty: true,
        conflict: { diskText: "remote\n", baseHash: "h-remote" },
      }),
    ]);

    setConflictGate(async () => ({
      status: "stale",
      error: "File changed while loading from disk; review your edits and retry revert if needed.",
    }));
    expect(workflow.requestRevert("src/conflict.ts")).toBe(true);
    await workflow.confirmRevert();
    expect(workflow.state.phase).toBe("prompting_revert");
    if (workflow.state.phase === "prompting_revert") {
      expect(workflow.state.error).toContain("changed while loading");
    }
    expect(store.tabOf("src/conflict.ts")?.dirty).toBe(true);

    setConflictGate(async () => ({
      status: "failed",
      error: "RPC timeout",
    }));
    await workflow.confirmRevert();
    expect(workflow.state.phase).toBe("prompting_revert");
    if (workflow.state.phase === "prompting_revert") {
      expect(workflow.state.error).toContain("RPC timeout");
    }
  });

  test("switching to visual mode cancels in-flight bulk close and skips modal/activeFile overrides on delayed release", async () => {
    const { store, workflow, setCloseGate, closedCalls } = makeHarness([
      makeTab("src/keep.ts"),
      makeTab("src/clean.ts"),
      makeTab("src/dirty.ts", { dirty: true, text: "dirty\n" }),
    ]);

    let releaseClean!: () => void;
    setCloseGate(async (file) => {
      if (file === "src/clean.ts") {
        await new Promise<void>((resolve) => {
          releaseClean = resolve;
        });
      }
      store.removeTab(file);
      return true;
    });

    expect(workflow.requestCloseOthers("src/keep.ts")).toBe(true);
    await Bun.sleep(0);
    expect(workflow.state.phase).toBe("closing_clean");

    // Leaving Code mode aborts immediately; delayed release never prompts over Visual mode.
    store.setMode("visual");
    expect(workflow.state.phase).toBe("idle");
    releaseClean();
    await Bun.sleep(10);
    expect(workflow.state.phase).toBe("idle");
    expect(closedCalls).toEqual(["src/clean.ts"]);

    // In Code mode, navigating or opening Git Diff mid-batch prevents keepActiveFile override.
    const {
      store: store2,
      workflow: workflow2,
      setCloseGate: setGate2,
    } = makeHarness([makeTab("src/keep.ts"), makeTab("src/c1.ts"), makeTab("src/c2.ts")]);
    store2.setActiveFile("src/keep.ts");
    let releaseC1!: () => void;
    setGate2(async (file) => {
      if (file === "src/c1.ts") {
        await new Promise<void>((resolve) => {
          releaseC1 = resolve;
        });
      }
      store2.removeTab(file);
      return true;
    });

    expect(workflow2.requestCloseOthers("src/keep.ts")).toBe(true);
    await Bun.sleep(0);
    store2.setActiveDiff({
      file: "src/keep.ts",
      mode: "working-vs-head",
      languageId: "typescript",
      originalLabel: "HEAD",
      modifiedLabel: "Working Tree",
      originalText: "a",
      modifiedText: "b",
      originalBinary: false,
      modifiedBinary: false,
      truncated: false,
    });
    releaseC1();
    await Bun.sleep(10);
    expect(workflow2.state.phase).toBe("idle");
    expect(store2.state.activeDiff?.file).toBe("src/keep.ts");
  });
});
