import { describe, expect, test } from "bun:test";

import { parseCommandQuery, scopeForPrefix, tryPromotePrefixToScope } from "../query";
import { rankCommandItems } from "../rank";
import { createCommandDialogStore } from "../store";
import type { CommandItem } from "../types";

describe("commandDialog query parser", () => {
  test("parses Mod+K command prefixes into scopes and strips prefix characters", () => {
    expect(parseCommandQuery("> save", "command", "all")).toEqual({
      kind: "standard",
      raw: "> save",
      fuzzyQuery: "save",
      effectiveScope: "commands",
      prefixScope: "commands",
      prefixChar: ">",
    });

    expect(parseCommandQuery("/main", "command", "all")).toEqual({
      kind: "standard",
      raw: "/main",
      fuzzyQuery: "main",
      effectiveScope: "scenes",
      prefixScope: "scenes",
      prefixChar: "/",
    });

    expect(parseCommandQuery("@player", "command", "all")).toEqual({
      kind: "standard",
      raw: "@player",
      fuzzyQuery: "player",
      effectiveScope: "entities",
      prefixScope: "entities",
      prefixChar: "@",
    });

    expect(parseCommandQuery("#hero.png", "command", "all")).toEqual({
      kind: "standard",
      raw: "#hero.png",
      fuzzyQuery: "hero.png",
      effectiveScope: "assets",
      prefixScope: "assets",
      prefixChar: "#",
    });

    expect(parseCommandQuery("!error", "command", "all")).toEqual({
      kind: "standard",
      raw: "!error",
      fuzzyQuery: "error",
      effectiveScope: "data",
      prefixScope: "data",
      prefixChar: "!",
    });
  });

  test("consumes prefixes only when scopeSource === 'tab' (including non-'all' tabs) and stays literal when scopeSource === 'prefix'", () => {
    expect(parseCommandQuery("player", "command", "entities")).toEqual({
      kind: "standard",
      raw: "player",
      fuzzyQuery: "player",
      effectiveScope: "entities",
      prefixScope: null,
      prefixChar: null,
    });
    expect(parseCommandQuery("#hero.png", "command", "entities", { scopeSource: "tab" })).toEqual({
      kind: "standard",
      raw: "#hero.png",
      fuzzyQuery: "hero.png",
      effectiveScope: "assets",
      prefixScope: "assets",
      prefixChar: "#",
    });
    expect(parseCommandQuery("#tag", "command", "commands", { scopeSource: "prefix" })).toEqual({
      kind: "standard",
      raw: "#tag",
      fuzzyQuery: "#tag",
      effectiveScope: "commands",
      prefixScope: null,
      prefixChar: null,
    });
    expect(tryPromotePrefixToScope("#hero.png", "command", "entities", "tab")).toEqual({
      promoted: true,
      nextMode: "command",
      nextScope: "assets",
      nextScopeSource: "prefix",
      nextQuery: "hero.png",
    });
    expect(tryPromotePrefixToScope("#tag", "command", "commands", "prefix")).toEqual({
      promoted: false,
      nextMode: "command",
      nextScope: "commands",
      nextScopeSource: "prefix",
      nextQuery: "#tag",
    });
  });

  test("parses :line:col in both quickOpen and command modes", () => {
    expect(parseCommandQuery("src/main.ts:42:7", "quickOpen", "code")).toEqual({
      kind: "standard",
      raw: "src/main.ts:42:7",
      fuzzyQuery: "src/main.ts",
      effectiveScope: "code",
      prefixScope: null,
      prefixChar: null,
      line: 42,
      column: 7,
    });

    expect(parseCommandQuery(":99", "quickOpen", "code")).toEqual({
      kind: "standard",
      raw: ":99",
      fuzzyQuery: "",
      effectiveScope: "code",
      prefixScope: null,
      prefixChar: null,
      line: 99,
      column: 1,
    });

    expect(parseCommandQuery("main.ts:12", "command", "all")).toEqual({
      kind: "standard",
      raw: "main.ts:12",
      fuzzyQuery: "main.ts",
      effectiveScope: "all",
      prefixScope: null,
      prefixChar: null,
      line: 12,
      column: 1,
    });
  });

  test("keeps @ doc symbols and # workspace symbols intact in Mod+P quickOpen mode and promotes > to commands", () => {
    expect(parseCommandQuery("@renderFrame", "quickOpen", "code")).toEqual({
      kind: "doc-symbol",
      raw: "@renderFrame",
      fuzzyQuery: "renderFrame",
      effectiveScope: "code",
      prefixChar: "@",
    });

    expect(parseCommandQuery("#Hero", "quickOpen", "code")).toEqual({
      kind: "workspace-symbol",
      raw: "#Hero",
      fuzzyQuery: "Hero",
      effectiveScope: "code",
      prefixChar: "#",
    });

    expect(parseCommandQuery(">toggle", "quickOpen", "code")).toEqual({
      kind: "standard",
      raw: ">toggle",
      fuzzyQuery: "toggle",
      effectiveScope: "commands",
      prefixScope: "commands",
      prefixChar: ">",
    });

    // Sub-pages always parse queries strictly as literal text in both command and quickOpen modes
    expect(parseCommandQuery("#hero.png", "command", "all", { pageKind: "sub" })).toEqual({
      kind: "standard",
      raw: "#hero.png",
      fuzzyQuery: "#hero.png",
      effectiveScope: "all",
      prefixScope: null,
      prefixChar: null,
    });
    expect(parseCommandQuery("@tag", "quickOpen", "code", { pageKind: "sub" })).toEqual({
      kind: "standard",
      raw: "@tag",
      fuzzyQuery: "@tag",
      effectiveScope: "code",
      prefixScope: null,
      prefixChar: null,
    });
  });

  test("tryPromotePrefixToScope converts leading prefix atomically and promotes Quick Open >save through ranker", () => {
    expect(tryPromotePrefixToScope(">save", "command", "all")).toEqual({
      promoted: true,
      nextMode: "command",
      nextScope: "commands",
      nextScopeSource: "prefix",
      nextQuery: "save",
    });
    expect(tryPromotePrefixToScope("@render", "quickOpen", "code")).toEqual({
      promoted: false,
      nextMode: "quickOpen",
      nextScope: "code",
      nextScopeSource: "tab",
      nextQuery: "@render",
    });
    expect(tryPromotePrefixToScope(">save", "quickOpen", "code")).toEqual({
      promoted: true,
      nextMode: "command",
      nextScope: "commands",
      nextScopeSource: "prefix",
      nextQuery: "save",
    });
    expect(scopeForPrefix("!")).toBe("data");
    expect(scopeForPrefix("x")).toBeNull();

    // End-to-end promotion from Quick Open `>save` into rankCommandItems
    const store = createCommandDialogStore();
    store.open("quickOpen");
    store.applyInput(">save");
    expect(store.state.status === "open" && store.state.mode).toBe("command");
    expect(store.state.status === "open" && store.state.scope).toBe("commands");
    expect(store.currentScopeSource()).toBe("prefix");
    expect(store.currentQuery()).toBe("save");

    const items: readonly CommandItem[] = [
      { id: "save", domain: "command", title: "Save", section: "Documents & Play" },
      {
        id: "file:src/main.ts",
        domain: "codeFile",
        title: "main.ts",
        path: "src/main.ts",
        section: "Code",
      },
    ];
    if (store.state.status === "open") {
      const ranked = rankCommandItems(items, {
        query: store.currentQuery(),
        mode: store.state.mode,
        scope: store.state.scope,
        scopeSource: store.currentScopeSource(),
      });
      expect(ranked.effectiveScope).toBe("commands");
      expect(ranked.flatItems.map((r) => r.item.id)).toEqual(["save"]);
    }
  });
});
