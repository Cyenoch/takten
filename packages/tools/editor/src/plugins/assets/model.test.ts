import { describe, expect, test } from "bun:test";

import { clampThumbnailZoom, gridColumnCount } from "../../ui/pickerModel";
import {
  assetSearchTarget,
  duplicateAssetPath,
  gridLinesOf,
  gridSectionsOf,
  isAssetsDirectoryInScope,
  itemsOf,
  planBatchMove,
  planSafeDelete,
  selectAssetRange,
  stepFrom,
  treeRowsOf,
} from "./model";

const PROJECT_FILES = [
  "data/enemies.csv",
  "locales/zh-CN.messages",
  "prefabs/hero.prefab",
  "public/textures/rooms/f9-rim.webp",
  "public/textures/enemies/slime.png",
  "public/audio/ambient.wav",
  "scenes/levels/dungeon.scene",
  "scenes/main.scene",
];

describe("assets model pruning, tree auto-expand, and grid grouping", () => {
  test("assetSearchTarget resolves selection from active tree/grid layout and live search text", () => {
    const files = [
      "data/enemies.csv",
      "public/assets/tile.png",
      "public/assets/ambient.wav",
      "scenes/main.scene",
    ];
    const queryBase = {
      folder: "",
      text: "",
      matchesKind: () => true,
      isPicture: (file: string) => file.endsWith(".png"),
      expanded: new Set(["public", "public/assets"]),
    };

    // With public & public/assets expanded and public/assets/tile.png selected in tree mode,
    // empty-query Enter/ArrowDown keeps the visible nested selection instead of jumping to `data`.
    expect(
      assetSearchTarget(files, { ...queryBase, viewMode: "tree" }, "public/assets/tile.png"),
    ).toBe("public/assets/tile.png");

    // Live search selects the matching nested asset instead of a stale selection outside the filter.
    expect(
      assetSearchTarget(
        files,
        { ...queryBase, text: "tile", viewMode: "tree" },
        "public/assets/ambient.wav",
      ),
    ).toBe("public/assets/tile.png");

    // Kind-filtered grid mode returns matching leaf files across the project rather than unrendered folders.
    expect(
      assetSearchTarget(
        files,
        {
          folder: "public/assets",
          text: "",
          matchesKind: (file) => file.endsWith(".scene"),
          isPicture: () => false,
          viewMode: "grid",
          kindActive: true,
        },
        null,
      ),
    ).toBe("scenes/main.scene");
  });

  test("itemsOf prunes folders with zero matching descendants when kind filter is active", () => {
    const items = itemsOf(PROJECT_FILES, {
      folder: "",
      text: "",
      matchesKind: (file) => file.endsWith(".scene"),
      isPicture: () => false,
    });
    expect(items.map((item) => item.path)).toEqual(["scenes"]);
  });

  test("treeRowsOf recursively prunes empty folders and auto-expands matching branches under kind or search filter", () => {
    // Filtering by scenes hides data/, locales/, prefabs/, public/ completely and expands scenes/ + scenes/levels/.
    const sceneTree = treeRowsOf(PROJECT_FILES, {
      folder: "",
      text: "",
      matchesKind: (file) => file.endsWith(".scene"),
      isPicture: () => false,
      autoExpand: true,
    });
    expect(sceneTree.map((r) => `${r.kind}:${r.path}@${r.depth}`)).toEqual([
      "folder:scenes@0",
      "folder:scenes/levels@1",
      "file:scenes/levels/dungeon.scene@2",
      "file:scenes/main.scene@1",
    ]);
    expect(sceneTree[0]?.itemCount).toBe(2);
    expect(sceneTree[1]?.itemCount).toBe(1);

    // Without autoExpand, only manually expanded folders open.
    const manualTree = treeRowsOf(PROJECT_FILES, {
      folder: "",
      text: "",
      matchesKind: () => true,
      isPicture: (file) => /\.(png|webp)$/.test(file),
      autoExpand: false,
      expanded: new Set(["public"]),
    });
    expect(manualTree.map((r) => `${r.kind}:${r.path}`)).toEqual([
      "folder:data",
      "folder:locales",
      "folder:prefabs",
      "folder:public",
      "folder:public/audio",
      "folder:public/textures",
      "folder:scenes",
    ]);
  });

  test("gridSectionsOf groups filtered results under pruned folder headings and clamps zoom", () => {
    const sections = gridSectionsOf(
      PROJECT_FILES,
      {
        folder: "",
        text: "slime",
        matchesKind: () => true,
        isPicture: (file) => /\.(png|webp)$/.test(file),
      },
      { groupByFolder: true, rootLabel: "Project" },
    );
    expect(sections.map((s) => ({ title: s.title, files: s.items.map((i) => i.name) }))).toEqual([
      { title: "public/textures/enemies", files: ["slime.png"] },
    ]);

    expect(clampThumbnailZoom(12)).toBe(48);
    expect(clampThumbnailZoom(256)).toBe(144);
  });

  test("gridLinesOf + stepFrom match compact vs roomy content widths at a 266px column boundary", () => {
    const fourFiles = ["a.png", "b.png", "c.png", "d.png"];
    const sections = gridSectionsOf(
      fourFiles,
      { folder: "", text: "", matchesKind: () => true, isPicture: () => true },
      { groupByFolder: false, rootLabel: "Project" },
    );

    // At 266px client width and 80px zoom: compact (inset 8px -> 250px content) fits 3 columns.
    const compactCols = gridColumnCount(266 - 8 * 2, 80, 4);
    expect(compactCols).toBe(3);
    const compactLines = gridLinesOf(sections, compactCols);
    expect(stepFrom(compactLines, "a.png", "down")).toBe("d.png");
    expect(stepFrom(compactLines, "d.png", "up")).toBe("a.png");

    // In roomy density (inset 10px -> 246px content), CSS & keyboard fit 2 columns: Down from a.png goes to c.png, never d.png.
    const roomyCols = gridColumnCount(266 - 10 * 2, 80, 4);
    expect(roomyCols).toBe(2);
    const roomyLines = gridLinesOf(sections, roomyCols);
    expect(stepFrom(roomyLines, "a.png", "down")).toBe("c.png");
    expect(stepFrom(roomyLines, "c.png", "up")).toBe("a.png");
  });

  test("multi-select range, drag-to-move cycle guard, duplicate naming, and explicit empty folders", () => {
    const items = [
      { path: "public/a.png" },
      { path: "public/b.png" },
      { path: "public/c.png" },
      { path: "public/d.png" },
    ];
    expect(selectAssetRange(items, "public/b.png", "public/d.png")).toEqual([
      "public/b.png",
      "public/c.png",
      "public/d.png",
    ]);
    expect(selectAssetRange(items, "public/d.png", "public/a.png")).toEqual([
      "public/a.png",
      "public/b.png",
      "public/c.png",
      "public/d.png",
    ]);

    expect(
      duplicateAssetPath(
        "effects/sparks.particle.json",
        ["effects/sparks.particle.json", "effects/sparks-2.particle.json"],
        ".particle.json".length,
      ),
    ).toBe("effects/sparks-3.particle.json");

    // Explicit empty folders remain visible when unfiltered, and are pruned when filtered.
    const unfiltered = treeRowsOf(PROJECT_FILES, {
      folder: "",
      text: "",
      matchesKind: () => true,
      isPicture: () => false,
      folders: ["public/new-empty"],
    });
    expect(unfiltered.some((r) => r.path === "public/new-empty" && r.isFolder)).toBe(false);
    const expanded = treeRowsOf(PROJECT_FILES, {
      folder: "",
      text: "",
      matchesKind: () => true,
      isPicture: () => false,
      expanded: new Set(["public"]),
      folders: ["public/new-empty"],
    });
    expect(expanded.some((r) => r.path === "public/new-empty" && r.isFolder)).toBe(true);
    const filtered = treeRowsOf(PROJECT_FILES, {
      folder: "",
      text: "slime",
      matchesKind: () => true,
      isPicture: () => false,
      autoExpand: true,
      folders: ["public/new-empty"],
    });
    expect(filtered.some((r) => r.path === "public/new-empty")).toBe(false);
  });

  test("planBatchMove collapses descendants, strips no-ops, protects entry scene, and splits empty folders", () => {
    const allFiles = [
      "assets/chars/slime.png",
      "assets/chars/hero.png",
      "assets/target/coin.png",
      "scenes/main.scene",
    ];
    const emptyFolders = new Set(["assets/empty"]);
    const visiblePaths = new Set([
      "assets/chars",
      "assets/chars/slime.png",
      "assets/target/coin.png",
      "assets/empty",
    ]);

    // `assets/chars` + descendant `assets/chars/slime.png` collapses to `assets/chars`;
    // `assets/target/coin.png` is already in `assets/target` (no-op stripped);
    // `assets/empty` splits out into `emptyFolderMoves` while `assets/chars` uses `commandMoves`.
    const plan = planBatchMove(
      ["assets/chars", "assets/chars/slime.png", "assets/target/coin.png", "assets/empty"],
      "assets/target",
      {
        allFiles,
        emptyFolders,
        visiblePaths,
        protectedPaths: new Set(["scenes/main.scene", "takten.json"]),
      },
    );
    expect(plan).toEqual({
      targetFolder: "assets/target",
      moves: [
        {
          from: "assets/chars",
          to: "assets/target/chars",
          isFolder: true,
          isEmptyFolder: false,
        },
        {
          from: "assets/empty",
          to: "assets/target/empty",
          isFolder: true,
          isEmptyFolder: true,
        },
      ],
      commandMoves: [
        {
          from: "assets/chars",
          to: "assets/target/chars",
          isFolder: true,
          isEmptyFolder: false,
        },
      ],
      emptyFolderMoves: [
        {
          from: "assets/empty",
          to: "assets/target/empty",
          isFolder: true,
          isEmptyFolder: true,
        },
      ],
    });

    // Collapsed/non-visible raw path is excluded.
    expect(
      planBatchMove(["assets/chars/hero.png"], "assets/target", {
        allFiles,
        visiblePaths,
      }),
    ).toBeNull();

    // Moving the entry scene or folder containing it is blocked.
    expect(
      planBatchMove(["scenes"], "assets/target", {
        allFiles,
        protectedPaths: new Set(["scenes/main.scene"]),
      }),
    ).toBeNull();
  });

  test("planSafeDelete orders referring scenes/prefabs before dependencies and blocks intra-selection cycles", () => {
    const docs = new Set([
      "scenes/level.scene",
      "prefabs/enemy.prefab",
      "prefabs/cycleA.prefab",
      "prefabs/cycleB.prefab",
      "scenes/ext.scene",
    ]);

    // Reverse selection order: asset -> prefab -> scene; topological order MUST emit scene -> prefab -> asset.
    const chain = planSafeDelete(
      [
        { path: "assets/slime.png", places: [{ file: "prefabs/enemy.prefab" }], lines: [] },
        { path: "prefabs/enemy.prefab", places: [{ file: "scenes/level.scene" }], lines: [] },
        { path: "scenes/level.scene", places: [], lines: [] },
      ],
      docs,
    );
    expect(chain.blocked).toEqual([]);
    expect(chain.eligible.map((e) => e.path)).toEqual([
      "scenes/level.scene",
      "prefabs/enemy.prefab",
      "assets/slime.png",
    ]);

    // Unselected external referrer blocks target cleanly; intra-selection cycle blocks both cyclic nodes.
    const cyclicAndBlocked = planSafeDelete(
      [
        { path: "prefabs/cycleA.prefab", places: [{ file: "prefabs/cycleB.prefab" }], lines: [] },
        { path: "prefabs/cycleB.prefab", places: [{ file: "prefabs/cycleA.prefab" }], lines: [] },
        { path: "assets/used.png", places: [{ file: "scenes/ext.scene" }], lines: [] },
        { path: "assets/free.png", places: [], lines: [] },
      ],
      docs,
    );
    expect(cyclicAndBlocked.eligible.map((e) => e.path)).toEqual(["assets/free.png"]);
    expect(cyclicAndBlocked.blocked.map((e) => e.path)).toEqual([
      "prefabs/cycleA.prefab",
      "prefabs/cycleB.prefab",
      "assets/used.png",
    ]);
  });

  test("isAssetsDirectoryInScope matches writable non-code directories and rejects src/hidden/readOnly targets", () => {
    expect(isAssetsDirectoryInScope("public/assets/enemies")).toBe(true);
    expect(isAssetsDirectoryInScope("scenes/levels")).toBe(true);
    expect(isAssetsDirectoryInScope("prefabs/bosses")).toBe(true);
    expect(isAssetsDirectoryInScope("custom-dir")).toBe(true);

    expect(isAssetsDirectoryInScope("")).toBe(false);
    expect(isAssetsDirectoryInScope("src")).toBe(false);
    expect(isAssetsDirectoryInScope("src/helpers")).toBe(false);
    expect(isAssetsDirectoryInScope(".takten")).toBe(false);
    expect(isAssetsDirectoryInScope(".takten/sub")).toBe(false);
    expect(isAssetsDirectoryInScope(".git/hooks")).toBe(false);
    expect(isAssetsDirectoryInScope("node_modules/pkg")).toBe(false);
    expect(isAssetsDirectoryInScope("dist/bundle")).toBe(false);
    expect(isAssetsDirectoryInScope("releases/v1")).toBe(false);
    expect(isAssetsDirectoryInScope("scenes/../src")).toBe(false);
  });
});
