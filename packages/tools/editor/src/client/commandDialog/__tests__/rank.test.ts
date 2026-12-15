import { describe, expect, test } from "bun:test";

import { lookupBuiltinAliases } from "../aliases";
import { createFrecencyStore, createMemoryFrecencyStorage } from "../frecency";
import {
  canActivateCommandItem,
  MAX_RECENT_ITEMS,
  MAX_TOTAL_VISIBLE_ROWS,
  rankCommandDialogState,
  rankCommandItems,
  RECENT_SECTION_ID,
} from "../rank";
import { createCommandDialogStore } from "../store";
import type { CommandItem } from "../types";

const cmd = (id: string, title: string, overrides: Partial<CommandItem> = {}): CommandItem => ({
  id,
  domain: "command",
  title,
  section: "Common Commands",
  ...overrides,
});

describe("commandDialog ranker", () => {
  test("files rank by match; among equal matches generated files come last, then by recent use and path", () => {
    const file = (path: string, overrides: Partial<CommandItem> = {}): CommandItem =>
      cmd(`codefile:${path}`, path.slice(path.lastIndexOf("/") + 1), {
        domain: "codeFile",
        section: "Code Files",
        path,
        ...overrides,
      });
    const items: readonly CommandItem[] = [
      file(".takten/player.ts", { generated: true }),
      file("src/a/player.ts"),
      file("src/b/player.ts"),
      file("src/playerInput.ts"),
    ];
    const frecency = createFrecencyStore({
      storage: createMemoryFrecencyStorage(),
      now: () => 1_000,
    });
    const order = () =>
      rankCommandItems(items, {
        query: "player.ts",
        mode: "quickOpen",
        scope: "code",
        frecency,
      }).flatItems.map((r) => r.item.path);

    // The generated `player.ts` matches as well as the authored ones, so it follows them, and before a weaker match.
    expect(order()).toEqual([
      "src/a/player.ts",
      "src/b/player.ts",
      ".takten/player.ts",
      "src/playerInput.ts",
    ]);

    frecency.recordUse("codefile:src/b/player.ts");
    expect(order()).toEqual([
      "src/b/player.ts",
      "src/a/player.ts",
      ".takten/player.ts",
      "src/playerInput.ts",
    ]);
  });

  test("a generated file that matches better is listed before a weaker authored match", () => {
    const items: readonly CommandItem[] = [
      cmd("codefile:.takten/hero.ts", "hero.ts", {
        domain: "codeFile",
        section: "Code Files",
        path: ".takten/hero.ts",
        generated: true,
      }),
      cmd("codefile:assets/hero_run.png", "hero_run.png", {
        domain: "codeFile",
        section: "Other Assets",
        path: "assets/hero_run.png",
      }),
    ];
    const ranked = rankCommandItems(items, { query: "hero", mode: "quickOpen", scope: "code" });
    expect(ranked.flatItems.map((r) => r.item.path)).toEqual([
      ".takten/hero.ts",
      "assets/hero_run.png",
    ]);
  });

  test("enforces spatial stability across empty and non-empty queries: zero category hoisting", () => {
    const items: readonly CommandItem[] = [
      cmd("panel.entities", "Open Entities Panel", { domain: "panel", section: "Panels & Views" }),
      cmd("panel.assets", "Open Assets Panel", { domain: "panel", section: "Panels & Views" }),
      cmd("panel.console", "Open Console Panel", { domain: "panel", section: "Panels & Views" }),
      cmd("panel.problems", "Open Problems Panel", { domain: "panel", section: "Panels & Views" }),
    ];

    const frecency = createFrecencyStore({
      storage: createMemoryFrecencyStorage(),
      now: () => 1_000,
    });

    const beforeNonEmpty = rankCommandItems(items, {
      query: "panel",
      mode: "command",
      scope: "all",
      frecency,
    });

    for (let i = 0; i < 10; i++) frecency.recordUse("panel.console");

    // Empty query in "all": recent section appears on top while "Panels & Views" preserves fixed order
    const emptyAll = rankCommandItems(items, {
      query: "",
      mode: "command",
      scope: "all",
      frecency,
    });
    expect(emptyAll.sections.map((s) => s.id)).toEqual([RECENT_SECTION_ID, "Panels & Views"]);
    expect(emptyAll.sections[0]!.items.map((r) => r.item.id)).toEqual(["panel.console"]);
    expect(emptyAll.sections[1]!.items.map((r) => r.item.id)).toEqual([
      "panel.entities",
      "panel.assets",
      "panel.console",
      "panel.problems",
    ]);

    // Empty query in "commands" scope: no recent section, fixed category order
    const emptyCommands = rankCommandItems(items, {
      query: "",
      mode: "command",
      scope: "commands",
      frecency,
    });
    expect(emptyCommands.sections.map((s) => s.id)).toEqual(["Panels & Views"]);
    expect(emptyCommands.sections[0]!.items.map((r) => r.item.id)).toEqual([
      "panel.entities",
      "panel.assets",
      "panel.console",
      "panel.problems",
    ]);

    // Non-empty query: category IDs and row order remain identical before & after recordUse
    const afterNonEmpty = rankCommandItems(items, {
      query: "panel",
      mode: "command",
      scope: "all",
      frecency,
    });
    expect(afterNonEmpty.sections.some((s) => s.id === RECENT_SECTION_ID)).toBe(false);
    expect(afterNonEmpty.sections.map((s) => s.id)).toEqual(
      beforeNonEmpty.sections.map((s) => s.id),
    );
    expect(afterNonEmpty.flatItems.map((r) => r.item.id)).toEqual(
      beforeNonEmpty.flatItems.map((r) => r.item.id),
    );
  });

  test("recalls built-in panels and commands via English aliases and avoids prototype lookup leaks", () => {
    expect(lookupBuiltinAliases("constructor")).toBe("");
    expect(lookupBuiltinAliases("__proto__")).toBe("");
    expect(lookupBuiltinAliases("save", "toString")).toBe(lookupBuiltinAliases("save"));

    const items: readonly CommandItem[] = [
      cmd("panel.console", "Open Console Panel", { domain: "panel", section: "Panels & Views" }),
      cmd("panel.components", "Open Components Panel", {
        domain: "panel",
        section: "Panels & Views",
      }),
      cmd("play.toggle", "Play Scene", { section: "Documents & Play" }),
      cmd("appearance.toggleTheme", "Toggle Dark / Light Theme", {
        section: "Appearance & Desktop",
      }),
      cmd("save", "Save", { aliasKey: "toString", section: "Documents & Play" }),
    ];

    expect(
      rankCommandItems(items, { query: "console", mode: "command", scope: "all" }).flatItems[0]
        ?.item.id,
    ).toBe("panel.console");
    expect(
      rankCommandItems(items, { query: "inspector", mode: "command", scope: "all" }).flatItems[0]
        ?.item.id,
    ).toBe("panel.components");
    expect(
      rankCommandItems(items, { query: "preview", mode: "command", scope: "all" }).flatItems[0]
        ?.item.id,
    ).toBe("play.toggle");
    expect(
      rankCommandItems(items, { query: "dark theme", mode: "command", scope: "all" }).flatItems[0]
        ?.item.id,
    ).toBe("appearance.toggleTheme");
    expect(
      rankCommandItems(items, { query: "write", mode: "command", scope: "all" }).flatItems[0]?.item
        .id,
    ).toBe("save");
  });

  test("protects destructive items with stateless needs guard preserving sticky (y) and stripping global (g) flags", () => {
    const globalDeleting = /del|remove/gi;
    const stickyDeleting = /del/iy;
    const globalStickyDeleting = /del/giy;
    const items: readonly CommandItem[] = [
      cmd("delete", "Delete Entity", { needs: globalDeleting, section: "Entity Actions" }),
      cmd("duplicate", "Duplicate Entity", { section: "Entity Actions" }),
    ];

    const generic = rankCommandItems(items, {
      query: "entity",
      mode: "command",
      scope: "all",
    });
    expect(generic.flatItems.map((r) => r.item.id)).toEqual(["duplicate", "delete"]);
    expect(generic.flatItems[1]!.risky).toBe(true);
    expect(generic.autoHighlightSafe).toBe(true);
    expect(canActivateCommandItem(items[0]!, "entity", false)).toBe(false);
    expect(canActivateCommandItem(items[0]!, "entity", true)).toBe(true);

    // Repeated calls with stateful `/g` regex MUST give consistent results across rank and activation
    for (let i = 0; i < 4; i++) {
      const explicitDelete = rankCommandItems([items[0]!], {
        query: "delete",
        mode: "command",
        scope: "all",
      });
      expect(explicitDelete.flatItems[0]!.risky).toBe(false);
      expect(explicitDelete.autoHighlightSafe).toBe(true);
      expect(canActivateCommandItem(items[0]!, "delete", false)).toBe(true);
    }

    // Sticky `y` (and `giy`) must anchor at index 0: "model" fails (risky), "delete" succeeds (safe)
    for (const pattern of [stickyDeleting, globalStickyDeleting]) {
      const stickyItem = cmd("delete.model", "delete model", {
        needs: pattern,
        section: "Entity Actions",
      });
      const nonAnchored = rankCommandItems([stickyItem], {
        query: "model",
        mode: "command",
        scope: "all",
      });
      expect(nonAnchored.flatItems[0]!.risky).toBe(true);
      expect(nonAnchored.autoHighlightSafe).toBe(false);
      expect(canActivateCommandItem(stickyItem, "model", false)).toBe(false);

      for (let i = 0; i < 3; i++) {
        const anchored = rankCommandItems([stickyItem], {
          query: "delete",
          mode: "command",
          scope: "all",
        });
        expect(anchored.flatItems[0]!.risky).toBe(false);
        expect(anchored.autoHighlightSafe).toBe(true);
        expect(canActivateCommandItem(stickyItem, "delete", false)).toBe(true);
      }
    }
  });

  test("enforces documented ceilings (<=80 rows, <=5 recent) and order-independent mixed-section caps", () => {
    const assets: CommandItem[] = [];
    for (let i = 0; i < 100; i++) {
      assets.push(
        cmd(`asset:${i}`, `sprite_${i}.png`, {
          domain: "asset",
          path: `textures/sprite_${i}.png`,
          section: "Assets",
        }),
      );
    }

    // Even if caller passes maxTotalRows: 100, documented ceiling 80 is enforced
    const overCap = rankCommandItems(assets, {
      query: "sprite",
      mode: "command",
      scope: "assets",
      maxTotalRows: 100,
    });
    expect(MAX_TOTAL_VISIBLE_ROWS).toBe(80);
    expect(overCap.flatItems.length).toBe(80);

    // Mixed section cap (commands cap 8 + assets cap 10) must not flip when identical membership reorders
    const mixedAssetsTop: CommandItem[] = [];
    const mixedCmdsTop: CommandItem[] = [];
    for (let i = 0; i < 10; i++) {
      mixedAssetsTop.push(
        cmd(`cmd:${i}`, `shared_${i}`, { domain: "command", section: "Mixed" }),
        cmd(`ast:${i}`, `shared_${i}`, { domain: "asset", section: "Mixed", contextual: true }),
      );
      mixedCmdsTop.push(
        cmd(`cmd:${i}`, `shared_${i}`, { domain: "command", section: "Mixed", contextual: true }),
        cmd(`ast:${i}`, `shared_${i}`, { domain: "asset", section: "Mixed" }),
      );
    }
    const assetFirst = rankCommandItems(mixedAssetsTop, {
      query: "shared",
      mode: "command",
      scope: "all",
    });
    const cmdFirst = rankCommandItems(mixedCmdsTop, {
      query: "shared",
      mode: "command",
      scope: "all",
    });
    expect(assetFirst.sections[0]!.items[0]!.item.domain).toBe("asset");
    expect(cmdFirst.sections[0]!.items[0]!.item.domain).toBe("command");
    expect(assetFirst.sections[0]!.items.length).toBe(8);
    expect(cmdFirst.sections[0]!.items.length).toBe(8);

    // Caller maxRecentItems: 10 is clamped to MAX_RECENT_ITEMS (5)
    const frecency = createFrecencyStore({
      storage: createMemoryFrecencyStorage(),
      now: () => 1_000,
    });
    for (let i = 0; i < 10; i++) frecency.recordUse(`asset:${i}`);
    const recentRes = rankCommandItems(assets, {
      query: "",
      mode: "command",
      scope: "all",
      frecency,
      maxRecentItems: 10,
    });
    expect(MAX_RECENT_ITEMS).toBe(5);
    expect(recentRes.sections[0]!.items.length).toBe(5);
  });

  test("filters full bounded history before applying 5-item recent cap so stale IDs never hide valid recents", () => {
    let now = 1_000;
    const frecency = createFrecencyStore({
      storage: createMemoryFrecencyStorage(),
      maxEntries: 50,
      now: () => now,
    });

    // Record 1 valid command earlier, then 15 stale/removed IDs more recently
    frecency.recordUse("save", now);
    for (let i = 0; i < 15; i++) {
      now += 10;
      frecency.recordUse(`removed:${i}`, now);
    }

    const items: readonly CommandItem[] = [cmd("save", "Save", { section: "Documents & Play" })];
    const res = rankCommandItems(items, {
      query: "",
      mode: "command",
      scope: "all",
      frecency,
    });
    expect(res.sections[0]!.id).toBe(RECENT_SECTION_ID);
    expect(res.sections[0]!.items.map((r) => r.item.id)).toEqual(["save"]);
  });

  test("isolates @ document symbols & # workspace symbols and separates tabular files from gated entries", () => {
    const items: readonly CommandItem[] = [
      cmd("file:player", "player.ts", {
        domain: "codeFile",
        path: "src/player.ts",
        section: "Code Files",
      }),
      cmd("doc:player", "renderPlayer", {
        domain: "codeSymbol",
        symbolKind: "document",
        section: "Document Symbols",
      }),
      cmd("ws:player", "PlayerService", {
        domain: "codeSymbol",
        symbolKind: "workspace",
        section: "Workspace Symbols",
      }),
      cmd("table:file:weapons", "Table: weapons", {
        domain: "table",
        tabularKind: "file",
        section: "Tables",
      }),
      cmd("table:weapons:sword", "weapons#sword", {
        domain: "table",
        tabularKind: "entry",
        section: "Tables",
      }),
      cmd("i18n:ui.start", "ui.start", {
        domain: "i18n",
        tabularKind: "entry",
        section: "I18n Catalogs",
      }),
    ];

    // `@player` in quickOpen shows ONLY document symbols
    const docSymRes = rankCommandItems(items, {
      query: "@player",
      mode: "quickOpen",
      scope: "code",
    });
    expect(docSymRes.queryKind).toBe("doc-symbol");
    expect(docSymRes.flatItems.map((r) => r.item.id)).toEqual(["doc:player"]);

    // `#player` in quickOpen shows ONLY workspace symbols
    const wsSymRes = rankCommandItems(items, {
      query: "#player",
      mode: "quickOpen",
      scope: "code",
    });
    expect(wsSymRes.queryKind).toBe("workspace-symbol");
    expect(wsSymRes.flatItems.map((r) => r.item.id)).toEqual(["ws:player"]);

    // Standard `player` in quickOpen shows code file (and excludes doc symbols)
    const fileRes = rankCommandItems(items, {
      query: "player",
      mode: "quickOpen",
      scope: "code",
    });
    expect(fileRes.queryKind).toBe("standard");
    expect(fileRes.flatItems.map((r) => r.item.id)).toEqual(["file:player", "ws:player"]);

    // Short query "b" in all scope still finds table FILE, while gated entries wait for length >= 2 or data scope
    expect(
      rankCommandItems(items, { query: "b", mode: "command", scope: "all" }).flatItems.map(
        (r) => r.item.id,
      ),
    ).toEqual(["table:file:weapons"]);
    const shortAllIds = rankCommandItems(items, {
      query: "s",
      mode: "command",
      scope: "all",
    }).flatItems.map((r) => r.item.id);
    expect(shortAllIds).not.toContain("table:weapons:sword");
    expect(shortAllIds).not.toContain("i18n:ui.start");
    expect(
      rankCommandItems(items, { query: "sw", mode: "command", scope: "all" }).flatItems.map(
        (r) => r.item.id,
      ),
    ).toEqual(["table:weapons:sword"]);
    const shortDataIds = rankCommandItems(items, {
      query: "s",
      mode: "command",
      scope: "data",
    }).flatItems.map((r) => r.item.id);
    expect(shortDataIds).toContain("table:weapons:sword");
    expect(shortDataIds).toContain("i18n:ui.start");
  });

  test("treats stored command queries literally across setScope and keeps sub-page queries literal in both modes", () => {
    const items: readonly CommandItem[] = [
      cmd("cmd:tag", "Add #tag marker", { section: "Common Commands" }),
      cmd("cmd:layout-hero", "Layout #hero.png", { section: "Views & Layouts" }),
      cmd("asset:hero", "hero.png", {
        domain: "asset",
        path: "textures/hero.png",
        section: "Assets",
      }),
      cmd("asset:tag", "tag.png", {
        domain: "asset",
        path: "textures/tag.png",
        section: "Assets",
      }),
      cmd("entity:hero", "HeroPlayer", {
        domain: "entity",
        section: "Entities",
      }),
      cmd("doc:player", "Player", {
        domain: "codeSymbol",
        symbolKind: "document",
        section: "Document Symbols",
      }),
      cmd("doc:tag", "tag", {
        domain: "codeSymbol",
        symbolKind: "document",
        section: "Document Symbols",
      }),
      cmd("file:at-tag", "Config @tag", {
        domain: "codeFile",
        path: "src/config-tag.ts",
        section: "Code Files",
      }),
    ];

    // 1) open("quickOpen") -> applyInput(">#tag") -> setScope("commands"):
    //    Immediate rank MUST keep #tag literal in commands (NOT re-parse # into assets/tag.png);
    //    subsequent applyInput("#hero.png") then consumes # once and switches to assets.
    const store = createCommandDialogStore();
    store.open("quickOpen");
    store.applyInput(">#tag");
    expect(store.state.status === "open" && store.state.mode).toBe("command");
    expect(store.state.status === "open" && store.state.scope).toBe("commands");
    expect(store.currentScopeSource()).toBe("prefix");
    expect(store.currentQuery()).toBe("#tag");

    store.setScope("commands");
    expect(store.currentScopeSource()).toBe("tab");
    expect(store.currentQuery()).toBe("#tag");

    const ctxAfterTabClick = store.rankContext();
    expect(ctxAfterTabClick).not.toBeNull();
    if (ctxAfterTabClick) {
      const rankedByCtx = rankCommandItems(items, ctxAfterTabClick);
      expect(rankedByCtx.effectiveScope).toBe("commands");
      expect(rankedByCtx.fuzzyQuery).toBe("#tag");
      expect(rankedByCtx.flatItems.map((r) => r.item.id)).toEqual(["cmd:tag"]);
    }
    const rankedByState = rankCommandDialogState(items, store.state);
    expect(rankedByState.effectiveScope).toBe("commands");
    expect(rankedByState.fuzzyQuery).toBe("#tag");
    expect(rankedByState.flatItems.map((r) => r.item.id)).toEqual(["cmd:tag"]);

    store.applyInput("#hero.png");
    expect(store.state.status === "open" && store.state.scope).toBe("assets");
    expect(store.currentScopeSource()).toBe("prefix");
    expect(store.currentQuery()).toBe("hero.png");
    const rankedAsset = rankCommandDialogState(items, store.state);
    expect(rankedAsset.effectiveScope).toBe("assets");
    expect(rankedAsset.flatItems.map((r) => r.item.id)).toEqual(["asset:hero"]);

    // 2) open("command") -> pushPage(subPage) -> applyInput("#hero.png"):
    //    Sub-page search stays literal (does NOT switch scope or match Assets hero.png).
    store.open("command");
    store.pushPage({ kind: "switch-layout" });
    store.applyInput("#hero.png");
    const cmdSubRank = rankCommandItems(items, store.rankContext()!);
    expect(cmdSubRank.effectiveScope).toBe("all");
    expect(cmdSubRank.fuzzyQuery).toBe("#hero.png");
    expect(cmdSubRank.flatItems.map((r) => r.item.id)).toEqual(["cmd:layout-hero"]);

    // 3) open("quickOpen") -> pushPage(subPage) -> applyInput("@tag"):
    //    Quick Open sub-page search stays literal (does NOT enter @ doc-symbol mode).
    store.open("quickOpen");
    store.pushPage({ kind: "switch-layout" });
    store.applyInput("@tag");
    const quickSubRank = rankCommandDialogState(items, store.state);
    expect(quickSubRank.queryKind).toBe("standard");
    expect(quickSubRank.fuzzyQuery).toBe("@tag");
    expect(quickSubRank.flatItems.map((r) => r.item.id)).toEqual(["file:at-tag"]);

    // 4) Root open("quickOpen") -> applyInput("@Player") still parses document symbols.
    store.open("quickOpen");
    store.applyInput("@Player");
    const quickRootRank = rankCommandDialogState(items, store.state);
    expect(quickRootRank.queryKind).toBe("doc-symbol");
    expect(quickRootRank.fuzzyQuery).toBe("Player");
    expect(quickRootRank.flatItems.map((r) => r.item.id)).toEqual(["doc:player"]);

    // 5) Closed state: rankContext() is null and rankCommandDialogState returns empty rows.
    store.close();
    expect(store.rankContext()).toBeNull();
    const closedRank = rankCommandDialogState(items, store.state);
    expect(closedRank.totalMatched).toBe(0);
    expect(closedRank.flatItems).toEqual([]);

    // 6) Over-32-token query rejected cleanly.
    const over32 = Array.from({ length: 33 }, (_, i) => `t${i}`).join(" ");
    const rejected = rankCommandItems(items, {
      query: over32,
      mode: "command",
      scope: "all",
    });
    expect(rejected.totalMatched).toBe(0);
    expect(rejected.flatItems).toEqual([]);
  });

  test("handles 5,000-entry cold and cached broad queries deterministically within cap", () => {
    const buildItems = (): CommandItem[] => {
      const list: CommandItem[] = [];
      for (let i = 0; i < 5_000; i++) {
        const mod = i % 5;
        if (mod === 0) {
          list.push(
            cmd(`file:${i}`, `playerController_${i}.ts`, {
              domain: "codeFile",
              path: `src/gameplay/entities/playerController_${i}.ts`,
              section: "Code Files",
            }),
          );
        } else if (mod === 1) {
          list.push(
            cmd(`asset:${i}`, `rim_glow_${i}.webp`, {
              domain: "asset",
              path: `public/rooms/rim_glow_${i}.webp`,
              section: "Assets",
            }),
          );
        } else if (mod === 2) {
          list.push(
            cmd(`entity:${i}`, `boss_spawn_${i}`, {
              domain: "entity",
              keywords: "Sprite Transform2D RigidBody2D",
              section: "Entities",
            }),
          );
        } else if (mod === 3) {
          list.push(
            cmd(`table:${i}`, `weapons#item_${i}`, {
              domain: "table",
              keywords: "damage speed",
              section: "Tables",
            }),
          );
        } else {
          list.push(
            cmd(`i18n:${i}`, `dialog.chapter_${i}`, {
              domain: "i18n",
              keywords: "Welcome to the game world",
              section: "I18n Catalogs",
            }),
          );
        }
      }
      return list;
    };

    // Cold pass on broad `"e _"` query: all 5,000 entries match, capped cleanly to 42 visible rows (<= 80)
    const items = buildItems();
    const coldStart = performance.now();
    const broadColdRes = rankCommandItems(items, {
      query: "e _",
      mode: "command",
      scope: "all",
    });
    const coldMs = performance.now() - coldStart;

    expect(broadColdRes.totalMatched).toBe(5_000);
    expect(broadColdRes.flatItems.length).toBe(42);
    expect(broadColdRes.flatItems.length).toBeLessThanOrEqual(80);
    expect(coldMs).toBeLessThan(1_000);

    // Cached repeat pass returns bit-for-bit identical output
    const cachedStart = performance.now();
    const cachedRes = rankCommandItems(items, {
      query: "e _",
      mode: "command",
      scope: "all",
    });
    const cachedMs = performance.now() - cachedStart;

    expect(cachedRes.totalMatched).toBe(5_000);
    expect(cachedRes.flatItems.map((r) => r.item.id)).toEqual(
      broadColdRes.flatItems.map((r) => r.item.id),
    );
    expect(cachedMs).toBeLessThan(1_000);
  });

  test("unified All scope ranks Commands above engine codeSymbols, and Quick Open boosts already-open tabs", () => {
    const allItems: readonly CommandItem[] = [
      cmd("wsym:src/shortcuts.ts:1:1", "shortcut", {
        domain: "codeSymbol",
        symbolKind: "workspace",
        section: "Workspace Symbols",
      }),
      cmd("cmd:help.shortcuts", "Keyboard Shortcuts", {
        domain: "command",
        section: "Commands",
        shortcut: "Mod+/",
      }),
      cmd("wsym:src/export.ts:5:1", "exportData", {
        domain: "codeSymbol",
        symbolKind: "workspace",
        section: "Workspace Symbols",
      }),
      cmd("cmd:repro.export", "Export .takten-repro", {
        domain: "command",
        section: "Commands",
      }),
    ];

    const shortcutRes = rankCommandItems(allItems, {
      query: "shortcut",
      mode: "command",
      scope: "all",
    });
    expect(shortcutRes.flatItems[0]?.item.id).toBe("cmd:help.shortcuts");

    const exportRes = rankCommandItems(allItems, {
      query: "export",
      mode: "command",
      scope: "all",
    });
    expect(exportRes.flatItems[0]?.item.id).toBe("cmd:repro.export");

    // Exact Scene/Entity/File matches must outrank weak Command substring/keyword matches in All scope.
    const precisionItems: readonly CommandItem[] = [
      cmd("cmd:lobby-helper", "Open Stage Overlay", {
        domain: "command",
        section: "Commands",
        keywords: "lobby",
      }),
      cmd("cmd:lobby-mid", "Preload Lobby Subsystems", {
        domain: "command",
        section: "Commands",
      }),
      cmd("scene:lobby", "lobby.scene", {
        domain: "scene",
        path: "scenes/lobby.scene",
        section: "Scenes",
      }),
    ];
    const precisionRes = rankCommandItems(precisionItems, {
      query: "lobby",
      mode: "command",
      scope: "all",
    });
    expect(precisionRes.flatItems[0]?.item.id).toBe("scene:lobby");

    // Exact stem boost works in live Quick Open even without openTab, and openTab prioritizes open scene over .ts.
    const stemItems: readonly CommandItem[] = [
      cmd("codefile:shots/lobby_banner.ts", "lobby_banner.ts", {
        domain: "codeFile",
        path: "shots/lobby_banner.ts",
        section: "Source",
      }),
      cmd("codefile:scenes/lobby.scene", "lobby.scene", {
        domain: "codeFile",
        path: "scenes/lobby.scene",
        section: "Scenes",
      }),
    ];
    const stemRes = rankCommandItems(stemItems, {
      query: "lobby",
      mode: "quickOpen",
      scope: "code",
    });
    expect(stemRes.flatItems.map((r) => r.item.path)).toEqual([
      "scenes/lobby.scene",
      "shots/lobby_banner.ts",
    ]);

    const quickOpenItems: readonly CommandItem[] = [
      cmd("codefile:shots/lobby.ts", "lobby.ts", {
        domain: "codeFile",
        path: "shots/lobby.ts",
        section: "Source",
      }),
      cmd("codefile:scenes/lobby.scene", "lobby.scene", {
        domain: "codeFile",
        path: "scenes/lobby.scene",
        section: "Open Tabs",
        openTab: true,
      }),
    ];
    const lobbyRes = rankCommandItems(quickOpenItems, {
      query: "lobby",
      mode: "quickOpen",
      scope: "code",
    });
    expect(lobbyRes.flatItems.map((r) => r.item.path)).toEqual([
      "scenes/lobby.scene",
      "shots/lobby.ts",
    ]);
  });
});
