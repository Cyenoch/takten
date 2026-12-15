import { describe, expect, test } from "bun:test";

import { createCommandDialogStore, reduceCommandDialogState, toCommandRankContext } from "../store";

describe("commandDialog store & reducer", () => {
  test("transitions cleanly between closed, command (Mod+K), and quickOpen (Mod+P)", () => {
    const store = createCommandDialogStore();
    let notifications = 0;
    const stop = store.subscribe(() => {
      notifications++;
    });

    expect(store.state).toEqual({ status: "closed" });
    expect(store.rankContext()).toBeNull();
    expect(toCommandRankContext(store.state)).toBeNull();

    store.open("command");
    expect(store.state).toEqual({
      status: "open",
      mode: "command",
      scope: "all",
      pages: [{ page: { kind: "root" }, query: "", scopeSource: "tab" }],
    });

    store.setQuery("console");
    store.setScope("commands");
    expect(store.state.status === "open" && store.state.scope).toBe("commands");
    expect(store.currentScopeSource()).toBe("tab");
    expect(store.currentQuery()).toBe("console");

    // Mod+P switches cleanly to quickOpen mode with code scope
    store.openQuickOpen("src/main.ts:10");
    expect(store.state).toEqual({
      status: "open",
      mode: "quickOpen",
      scope: "code",
      pages: [{ page: { kind: "root" }, query: "src/main.ts:10", scopeSource: "tab" }],
    });

    store.toggleQuickOpen();
    expect(store.state).toEqual({ status: "closed" });
    expect(store.rankContext()).toBeNull();
    expect(toCommandRankContext(store.state)).toBeNull();
    expect(notifications).toBe(5);
    stop();
  });

  test("tracks explicit scopeSource ('tab' vs 'prefix') for Quick Open and selected-tab prefix switching", () => {
    const store = createCommandDialogStore();
    store.open("quickOpen");

    store.applyInput(">save");
    expect(store.state).toEqual({
      status: "open",
      mode: "command",
      scope: "commands",
      pages: [{ page: { kind: "root" }, query: "save", scopeSource: "prefix" }],
    });

    // >#tag in quickOpen promotes to commands with scopeSource: "prefix" and keeps #tag literal
    store.open("quickOpen");
    store.applyInput(">#tag");
    expect(store.state).toEqual({
      status: "open",
      mode: "command",
      scope: "commands",
      pages: [{ page: { kind: "root" }, query: "#tag", scopeSource: "prefix" }],
    });

    // Subsequent input starting with # while scopeSource === "prefix" does NOT re-promote to assets
    store.applyInput("#other");
    expect(store.state).toEqual({
      status: "open",
      mode: "command",
      scope: "commands",
      pages: [{ page: { kind: "root" }, query: "#other", scopeSource: "prefix" }],
    });

    // Clicking/selecting a tab via setScope resets scopeSource back to "tab", enabling prefix shortcuts again
    store.setScope("commands");
    expect(store.currentScopeSource()).toBe("tab");
    store.setScope("entities");
    expect(store.currentScopeSource()).toBe("tab");
    store.applyInput("#hero.png");
    expect(store.state).toEqual({
      status: "open",
      mode: "command",
      scope: "assets",
      pages: [{ page: { kind: "root" }, query: "hero.png", scopeSource: "prefix" }],
    });

    // @symbol inside quickOpen stays in quickOpen mode without chip promotion
    store.open("quickOpen");
    store.applyInput("@renderFrame");
    expect(store.state).toEqual({
      status: "open",
      mode: "quickOpen",
      scope: "code",
      pages: [{ page: { kind: "root" }, query: "@renderFrame", scopeSource: "tab" }],
    });
  });

  test("enforces non-empty [RootFrame, ...SubFrame[]] stack, restores parent query on popPage, and makes setScope root-only", () => {
    const store = createCommandDialogStore();
    store.open("command");
    store.setQuery("add");

    store.pushPage({
      kind: "add-component",
      entityIds: ["e1"],
      sourceTab: "all",
    });
    expect(store.currentPage()).toEqual({
      kind: "add-component",
      entityIds: ["e1"],
      sourceTab: "all",
    });
    expect(store.currentPageKind()).toBe("sub");
    expect(store.currentQuery()).toBe("");
    expect(store.rankContext()).toEqual({
      query: "",
      mode: "command",
      scope: "all",
      scopeSource: "tab",
      pageKind: "sub",
    });

    // applyInput inside a sub-page never promotes leading prefixes
    store.applyInput("#hero.png");
    expect(store.currentQuery()).toBe("#hero.png");
    expect(store.state.status === "open" && store.state.scope).toBe("all");
    expect(store.currentPageKind()).toBe("sub");

    store.setQuery("Sprite");
    // setScope while inside a sub-page must NOT discard sub-pages or strand "Sprite" on root
    store.setScope("assets");
    expect(store.state.status === "open" && store.state.scope).toBe("all");
    expect(store.currentPage()).toEqual({
      kind: "add-component",
      entityIds: ["e1"],
      sourceTab: "all",
    });
    expect(store.currentQuery()).toBe("Sprite");

    store.pushPage({ kind: "panel-actions", panelId: "console" });
    expect(store.state.status === "open" && store.state.pages).toHaveLength(3);

    store.popPage();
    expect(store.currentPage()).toEqual({
      kind: "add-component",
      entityIds: ["e1"],
      sourceTab: "all",
    });
    expect(store.currentQuery()).toBe("Sprite");

    store.popPage();
    expect(store.currentPage()).toEqual({ kind: "root" });
    expect(store.currentQuery()).toBe("add");

    // Popping at root never empties the stack
    store.popPage();
    expect(store.state.status === "open" && store.state.pages).toEqual([
      { page: { kind: "root" }, query: "add", scopeSource: "tab" },
    ]);
  });

  test("ignores invalid transitions while closed", () => {
    const closed = { status: "closed" } as const;
    expect(reduceCommandDialogState(closed, { type: "setQuery", query: "x" })).toBe(closed);
    expect(reduceCommandDialogState(closed, { type: "applyInput", raw: ">x" })).toBe(closed);
    expect(reduceCommandDialogState(closed, { type: "setScope", scope: "assets" })).toBe(closed);
    expect(
      reduceCommandDialogState(closed, { type: "pushPage", page: { kind: "switch-layout" } }),
    ).toBe(closed);
    expect(reduceCommandDialogState(closed, { type: "popPage" })).toBe(closed);
    expect(reduceCommandDialogState(closed, { type: "close" })).toBe(closed);
  });
});
