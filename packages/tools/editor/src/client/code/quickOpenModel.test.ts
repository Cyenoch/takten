import { describe, expect, test } from "bun:test";

import type { CodeTreeEntry } from "../../codeRoutes";
import {
  buildQuickOpenSections,
  classifyQuickOpenEntry,
  filterQuickOpenFiles,
  filterQuickOpenOpenFiles,
  isAssetOnlyQuickOpenPath,
  parseQuickOpenQuery,
  resolveQuickOpenDestination,
} from "./quickOpenModel";

const entry = (path: string, overrides: Partial<CodeTreeEntry> = {}): CodeTreeEntry => ({
  path,
  name: path.split("/").pop() ?? path,
  kind: "file",
  readOnly: false,
  muted: false,
  managed: false,
  ...overrides,
});

describe("quickOpenModel query parsing & file filtering", () => {
  test("parses file:line:col, :line, @docSymbol, and #workspaceSymbol queries", () => {
    expect(parseQuickOpenQuery("src/main.ts:42:7")).toEqual({
      kind: "file",
      pathQuery: "src/main.ts",
      line: 42,
      column: 7,
    });
    expect(parseQuickOpenQuery("main.ts:12")).toEqual({
      kind: "file",
      pathQuery: "main.ts",
      line: 12,
      column: 1,
    });
    expect(parseQuickOpenQuery(":99")).toEqual({
      kind: "file",
      pathQuery: "",
      line: 99,
      column: 1,
    });
    expect(parseQuickOpenQuery("@renderFrame")).toEqual({
      kind: "doc-symbol",
      query: "renderFrame",
    });
    expect(parseQuickOpenQuery("#Hero")).toEqual({
      kind: "workspace-symbol",
      query: "Hero",
    });
  });

  test("filters directories, prioritizes basename/prefix/fuzzy matches, rejects unsafe paths, and uses ASCII tie-breakers", () => {
    const entries: readonly CodeTreeEntry[] = [
      { ...entry("src"), kind: "dir" },
      entry("src/z/playerController.ts"),
      entry("src/player.ts"),
      entry("src/audio/playSound.ts"),
      entry("src/dist/helper.ts"),
      entry("scenes/main.scene", { managed: true }),
      entry(".DS_Store"),
      entry("src/.DS_Store"),
      entry("Thumbs.db"),
      entry(".archived/old/player.ts"),
      entry(".agents/plugins/wechat-devtools/mcp_config.json"),
      entry(".claude/settings.json"),
      entry(".codex/config.toml"),
      entry(".vscode/settings.json"),
      entry(".github/workflows/test.yml"),
      entry("dist/main.js", { readOnly: true, muted: true }),
      entry("tsconfig.engine-lsp.json"),
      entry("../outside.ts"),
      entry(".git/config"),
      entry(".takten/services.env"),
      entry(".takten/tables.data.ts"),
      entry(".takten/shaders.gen.ts", { readOnly: true, muted: true }),
      entry(".takten/takten.schema.json", { readOnly: true, muted: true }),
    ];

    // Empty query preserves stable ASCII order (never promotes activeFile or openTabs to index 0);
    // what the engine generated comes after the project's own files.
    const emptyRes = filterQuickOpenFiles(entries, "", {
      openTabs: ["scenes/main.scene"],
      activeFile: "src/z/playerController.ts",
    });
    expect(emptyRes.map((e) => e.path)).toEqual([
      "scenes/main.scene",
      "src/audio/playSound.ts",
      "src/dist/helper.ts",
      "src/player.ts",
      "src/z/playerController.ts",
      ".takten/shaders.gen.ts",
      ".takten/takten.schema.json",
    ]);

    expect(
      filterQuickOpenFiles([entry("a.ts"), entry("b.ts"), entry("c.ts")], "", {
        activeFile: "c.ts",
        openTabs: ["b.ts", "c.ts"],
      }).map((e) => e.path),
    ).toEqual(["a.ts", "b.ts", "c.ts"]);

    // Substring match ranks basename prefix higher than deeper match
    const subRes = filterQuickOpenFiles(entries, "play");
    expect(subRes.map((e) => e.path)).toEqual([
      "src/player.ts",
      "src/audio/playSound.ts",
      "src/z/playerController.ts",
    ]);

    // Ordered fuzzy subsequence match ("plc" -> playerController.ts, playSound.ts? no 'c' in playSound)
    const fuzzyRes = filterQuickOpenFiles(entries, "plc");
    expect(fuzzyRes.map((e) => e.path)).toEqual(["src/z/playerController.ts"]);

    // Hidden tool/noise paths never surface even when directly queried
    expect(filterQuickOpenFiles(entries, ".DS_Store")).toEqual([]);
    expect(filterQuickOpenFiles(entries, "settings")).toEqual([]);
    expect(filterQuickOpenFiles(entries, "mcp_config")).toEqual([]);
    expect(filterQuickOpenFiles(entries, "dist/main.js")).toEqual([]);
    expect(filterQuickOpenFiles(entries, "dist").some((e) => e.path.startsWith("dist/"))).toBe(
      false,
    );
    expect(filterQuickOpenFiles(entries, "helper").map((e) => e.path)).toEqual([
      "src/dist/helper.ts",
    ]);
  });

  test("filterQuickOpenOpenFiles keeps eligible open tabs even beyond the 80-file browse limit", () => {
    const entries: readonly CodeTreeEntry[] = [
      ...Array.from({ length: 81 }, (_, i) => entry(`src/${String(i).padStart(3, "0")}.ts`)),
      entry(".git/config"),
    ];

    const browse = filterQuickOpenFiles(entries, "", {
      openTabs: ["src/080.ts"],
      activeFile: "src/080.ts",
    });
    expect(browse).toHaveLength(80);
    expect(browse.some((e) => e.path === "src/080.ts")).toBe(false);

    const openFiles = filterQuickOpenOpenFiles(entries, ["src/080.ts", ".git/config"]);
    expect(openFiles.map((e) => e.path)).toEqual(["src/080.ts"]);
  });

  test("filterQuickOpenOpenFiles returns all 101 eligible open tabs including src/100.ts without truncating at 80", () => {
    const paths = Array.from({ length: 101 }, (_, i) => `src/${String(i).padStart(3, "0")}.ts`);
    const entries: readonly CodeTreeEntry[] = [...paths.map((p) => entry(p)), entry(".git/config")];

    const browse = filterQuickOpenFiles(entries, "", {
      openTabs: ["src/100.ts"],
      activeFile: "src/100.ts",
    });
    expect(browse).toHaveLength(80);
    expect(browse.some((e) => e.path === "src/100.ts")).toBe(false);
    expect(filterQuickOpenOpenFiles(entries, ["src/100.ts"]).map((e) => e.path)).toEqual([
      "src/100.ts",
    ]);

    const allOpen = filterQuickOpenOpenFiles(entries, [...paths, ".git/config"]);
    expect(allOpen).toHaveLength(101);
    expect(allOpen.at(-1)?.path).toBe("src/100.ts");
    expect(filterQuickOpenOpenFiles(entries, paths, 10)).toHaveLength(10);
  });

  test("groups files into Open, Scenes, Prefabs, Data, Source, Assets with semantic icons and preserves spatial order", () => {
    const entries: readonly CodeTreeEntry[] = [
      entry("src/z.ts"),
      entry("src/a.ts"),
      entry("scenes/boss.scene", { managed: true }),
      entry("scenes/intro.scene", { managed: true }),
      entry("prefabs/player.prefab", { managed: true }),
      entry("tables/weapons.csv", { managed: true }),
      entry("locales/en.messages", { managed: true }),
      entry("assets/hero.png"),
      entry("assets/bgm.ogg"),
      entry("assets/ease.curve.json"),
      entry("takten.json"),
    ];

    expect(classifyQuickOpenEntry(entry("scenes/boss.scene", { managed: true }))).toEqual({
      category: "Scenes",
      icon: "scene",
    });
    expect(classifyQuickOpenEntry(entry("prefabs/player.prefab", { managed: true }))).toEqual({
      category: "Prefabs",
      icon: "prefab",
    });
    expect(classifyQuickOpenEntry(entry("tables/weapons.csv", { managed: true }))).toEqual({
      category: "Data",
      icon: "components",
    });
    expect(classifyQuickOpenEntry(entry("src/a.ts"))).toEqual({
      category: "Source",
      icon: "code",
    });
    expect(classifyQuickOpenEntry(entry("assets/hero.png"))).toEqual({
      category: "Assets",
      icon: "sprite",
    });
    expect(classifyQuickOpenEntry(entry("assets/bgm.ogg"))).toEqual({
      category: "Assets",
      icon: "audioSource",
    });

    const canOpenVisual = (path: string) =>
      path.endsWith(".scene") || path.endsWith(".prefab") || path === "tables/weapons.csv";

    const browseSections = buildQuickOpenSections(entries, "", {
      openTabs: ["src/z.ts", "scenes/boss.scene"],
      canOpenVisual,
    });

    expect(browseSections.map((s) => s.title)).toEqual([
      "Open",
      "Scenes",
      "Prefabs",
      "Data",
      "Source",
      "Assets",
    ]);
    // Open section preserves ASCII spatial order (never hoists activeFile `src/z.ts` ahead of `scenes/boss.scene`).
    expect(browseSections[0]!.items.map((i) => i.entry.path)).toEqual([
      "scenes/boss.scene",
      "src/z.ts",
    ]);
    expect(browseSections[0]!.items[0]!.visualDefault).toBe(true);
    expect(browseSections[0]!.items[1]!.visualDefault).toBe(false);
    // Deduplicated from lower sections when already listed under Open.
    expect(browseSections[1]!.items.map((i) => i.entry.path)).toEqual(["scenes/intro.scene"]);
    expect(browseSections[4]!.items.map((i) => i.entry.path)).toEqual(["src/a.ts", "takten.json"]);
  });

  test("resolves visual vs source destination for Enter, Alt+Enter, and :line targets", () => {
    const canOpenVisual = (path: string) =>
      path.endsWith(".scene") || path.endsWith(".prefab") || path === "tables/weapons.csv";

    const scene = entry("scenes/main.scene", { managed: true });
    const prefab = entry("prefabs/hero.prefab", { managed: true });
    const csv = entry("tables/weapons.csv", { managed: true });
    const unmanagedCsv = entry("raw/export.csv", { managed: false });
    const tsFile = entry("src/main.ts", { managed: false });

    expect(resolveQuickOpenDestination(scene, { canOpenVisual })).toBe("visual");
    expect(resolveQuickOpenDestination(prefab, { canOpenVisual })).toBe("visual");
    expect(resolveQuickOpenDestination(csv, { canOpenVisual })).toBe("visual");
    expect(resolveQuickOpenDestination(unmanagedCsv, { canOpenVisual })).toBe("source");
    expect(resolveQuickOpenDestination(tsFile, { canOpenVisual })).toBe("source");

    // Alt+Enter or :line always opens directly in Code Workspace source.
    expect(resolveQuickOpenDestination(scene, { canOpenVisual, forceSource: true })).toBe("source");
    expect(resolveQuickOpenDestination(csv, { canOpenVisual, forceSource: true })).toBe("source");
    expect(resolveQuickOpenDestination(scene, { canOpenVisual, hasLineTarget: true })).toBe(
      "source",
    );
  });

  test("ranks and slices global top-N across categories first and keeps canonical ASCII ties independent of active tabs", () => {
    const manyScenes = Array.from({ length: 90 }, (_, i) =>
      entry(`scenes/foo-other-${String(i).padStart(2, "0")}.scene`, { managed: true }),
    );
    const entries: readonly CodeTreeEntry[] = [
      entry("scenes/foo.scene", { managed: true }),
      ...manyScenes,
      entry("long/path/foo.ts"),
    ];

    // With limit=80, `long/path/foo.ts` (#2 global match) MUST NOT be evicted by 90 weaker scene matches.
    const sections = buildQuickOpenSections(entries, "foo", { limit: 80 });
    const totalItems = sections.reduce((sum, sec) => sum + sec.items.length, 0);
    expect(totalItems).toBe(80);
    expect(sections.map((s) => s.title)).toEqual(["Scenes", "Source"]);
    expect(sections[1]!.items.map((i) => i.entry.path)).toEqual(["long/path/foo.ts"]);

    // Equal-ranked paths retain deterministic ASCII order regardless of active/open tabs.
    const tieEntries: readonly CodeTreeEntry[] = [entry("src/bbb/z.ts"), entry("src/aaa/z.ts")];
    const openBothA = buildQuickOpenSections(tieEntries, "z.ts", {
      openTabs: ["src/aaa/z.ts", "src/bbb/z.ts"],
    });
    const openOnlyB = buildQuickOpenSections(tieEntries, "z.ts", {
      openTabs: ["src/bbb/z.ts", "src/aaa/z.ts"],
    });
    expect(openBothA[0]!.items.map((i) => i.entry.path)).toEqual(["src/aaa/z.ts", "src/bbb/z.ts"]);
    expect(openOnlyB[0]!.items.map((i) => i.entry.path)).toEqual(["src/aaa/z.ts", "src/bbb/z.ts"]);
  });

  test("excludes media/screenshot assets in Code scope, categorizes .skinset.json as Assets, and boosts open stem matches", () => {
    const projectEntries: readonly CodeTreeEntry[] = [
      entry("public/assets/hero.webp"),
      entry("public/assets/bgm.ogg"),
      entry("public/fonts/ui.woff2"),
      entry("art/concept.png"),
      entry("docs/screenshots/frame.png"),
      entry("skins/hero.skinset.json", { managed: true }),
      entry("scenes/lobby.scene", { managed: true }),
      entry("shots/lobby.ts"),
      entry("takten.json"),
    ];

    expect(isAssetOnlyQuickOpenPath("public/assets/hero.webp")).toBe(true);
    expect(isAssetOnlyQuickOpenPath("docs/screenshots/frame.png")).toBe(true);
    expect(isAssetOnlyQuickOpenPath("scenes/lobby.scene")).toBe(false);

    const codeFiltered = filterQuickOpenFiles(projectEntries, "", { excludeAssets: true });
    expect(codeFiltered.map((e) => e.path)).toEqual([
      "scenes/lobby.scene",
      "shots/lobby.ts",
      "skins/hero.skinset.json",
      "takten.json",
    ]);

    expect(classifyQuickOpenEntry(entry("skins/hero.skinset.json", { managed: true }))).toEqual({
      category: "Assets",
      icon: "sprite",
    });

    const lobbyRanked = filterQuickOpenFiles(projectEntries, "lobby", {
      openTabs: ["scenes/lobby.scene"],
      excludeAssets: true,
    });
    expect(lobbyRanked.map((e) => e.path)).toEqual(["scenes/lobby.scene", "shots/lobby.ts"]);
  });
});
