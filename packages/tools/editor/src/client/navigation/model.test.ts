import { describe, expect, test } from "bun:test";

import {
  describeNavigationLocation,
  NavigationHistory,
  type NavigationLocation,
  type NavigationPlaybackState,
} from "./model";

const codeLoc = (file: string, line = 1, column = 1): NavigationLocation => ({
  mode: "code",
  kind: "file",
  file,
  line,
  column,
});

const diffLoc = (
  file: string,
  diffMode: "working-vs-staged" | "working-vs-head" | "staged-vs-head" = "working-vs-staged",
): NavigationLocation => ({
  mode: "code",
  kind: "diff",
  file,
  diffMode,
});

const sceneLoc = (
  file: string,
  target: Extract<NavigationLocation, { readonly kind: "document" }>["target"] = { kind: "none" },
): NavigationLocation => ({
  mode: "visual",
  kind: "document",
  file,
  target,
});

const assetLoc = (file: string): NavigationLocation => ({
  mode: "visual",
  kind: "asset",
  file,
});

describe("NavigationHistory", () => {
  test("empty stack defaults, basic push/back/forward navigation, and forward branch truncation", () => {
    let clock = 1000;
    const history = new NavigationHistory({ now: () => clock });

    expect(history.state).toEqual({ entries: [], cursor: -1 });
    expect(history.canGoBack).toBe(false);
    expect(history.canGoForward).toBe(false);
    expect(history.current()).toBeNull();
    expect(history.peekBack()).toBeNull();
    expect(history.peekForward()).toBeNull();
    expect(history.back()).toBeNull();
    expect(history.forward()).toBeNull();

    const a = history.push(sceneLoc("scenes/a.scene"), "file-switch");
    clock += 500;
    const b = history.push(codeLoc("src/b.ts", 12, 4), "file-switch");
    clock += 500;
    const c = history.push(codeLoc("src/c.ts", 30, 1), "explicit-jump");

    expect(history.state.cursor).toBe(2);
    expect(history.current()?.id).toBe(c.id);
    expect(history.canGoBack).toBe(true);
    expect(history.canGoForward).toBe(false);
    expect(history.peekBack()?.id).toBe(b.id);
    expect(history.peekForward()).toBeNull();

    expect(history.back()?.id).toBe(b.id);
    expect(history.state.cursor).toBe(1);
    expect(history.canGoBack).toBe(true);
    expect(history.canGoForward).toBe(true);
    expect(history.peekBack()?.id).toBe(a.id);
    expect(history.peekForward()?.id).toBe(c.id);

    expect(history.back()?.id).toBe(a.id);
    expect(history.state.cursor).toBe(0);
    expect(history.canGoBack).toBe(false);
    expect(history.canGoForward).toBe(true);
    expect(history.back()).toBeNull();

    expect(history.forward()?.id).toBe(b.id);
    expect(history.forward()?.id).toBe(c.id);
    expect(history.forward()).toBeNull();

    // Stepping back to B and pushing D truncates the forward branch C.
    expect(history.back()?.id).toBe(b.id);
    clock += 500;
    const d = history.push(assetLoc("assets/hero.png"), "explicit-jump");
    expect(history.state.entries.map((e) => e.id)).toEqual([a.id, b.id, d.id]);
    expect(history.state.cursor).toBe(2);
    expect(history.canGoForward).toBe(false);
    expect(history.peekForward()).toBeNull();
  });

  test("bounded capacity drops oldest entries at 100 and keeps cursor aligned", () => {
    let clock = 0;
    const history = new NavigationHistory({ now: () => (clock += 500) });

    for (let i = 1; i <= 105; i++) {
      history.push(codeLoc(`src/file${i}.ts`, i, 1), "file-switch");
    }

    expect(history.state.entries).toHaveLength(100);
    expect(history.state.cursor).toBe(99);
    expect(history.state.entries[0]?.location).toEqual(codeLoc("src/file6.ts", 6, 1));
    expect(history.current()?.location).toEqual(codeLoc("src/file105.ts", 105, 1));

    // Also verifies custom smaller maxEntries when cursor shifts after eviction.
    const small = new NavigationHistory({ maxEntries: 3, now: () => (clock += 500) });
    small.push(codeLoc("a.ts", 1), "file-switch");
    small.push(codeLoc("b.ts", 2), "file-switch");
    small.push(codeLoc("c.ts", 3), "file-switch");
    small.push(codeLoc("d.ts", 4), "file-switch");
    expect(small.state.entries.map((e) => e.location.file)).toEqual(["b.ts", "c.ts", "d.ts"]);
    expect(small.state.cursor).toBe(2);
    expect(small.back()?.location.file).toBe("c.ts");
    expect(small.back()?.location.file).toBe("b.ts");
    expect(small.canGoBack).toBe(false);
  });

  test("exact-equivalence dedupe updates column and timestamp in place while preserving forward stack", () => {
    let clock = 100;
    const history = new NavigationHistory({ now: () => clock });

    const first = history.push(codeLoc("src/a.ts", 10, 2), "file-switch");
    clock = 700;
    const second = history.push(codeLoc("src/b.ts", 20, 1), "file-switch");
    expect(history.back()?.id).toBe(first.id);

    // Same file & line (different column) -> updates in place, keeps forward branch.
    clock = 900;
    const updated = history.push(codeLoc("src/a.ts", 10, 18), "explicit-jump");
    expect(updated.id).toBe(first.id);
    expect(history.state.entries).toHaveLength(2);
    expect(history.state.cursor).toBe(0);
    expect(history.current()?.location).toEqual(codeLoc("src/a.ts", 10, 18));
    expect(history.current()?.timestamp).toBe(900);
    expect(history.peekForward()?.id).toBe(second.id);

    // Deep-equal visual targets also dedupe in place.
    const vis = new NavigationHistory({ now: () => clock });
    const v1 = vis.push(
      sceneLoc("scenes/main.scene", {
        kind: "entities",
        entities: ["e1", "e2"],
        focus: { component: "Transform", field: "x" },
      }),
      "explicit-jump",
    );
    clock = 1500;
    const v2 = vis.push(sceneLoc("scenes/other.scene"), "file-switch");
    vis.back();
    clock = 1800;
    const v1Again = vis.push(
      sceneLoc("scenes/main.scene", {
        kind: "entities",
        entities: ["e1", "e2"],
        focus: { component: "Transform", field: "x" },
      }),
      "explicit-jump",
    );
    expect(v1Again.id).toBe(v1.id);
    expect(vis.state.entries).toHaveLength(2);
    expect(vis.peekForward()?.id).toBe(v2.id);
  });

  test("code cursor-leap coalescing: <10 lines updates in place preserving forward stack; <400ms replaces top; explicit-jump >=1 always pushes", () => {
    let clock = 1000;
    const history = new NavigationHistory({ now: () => clock });

    const start = history.push(codeLoc("src/player.ts", 10, 1), "file-switch");
    clock = 1500;
    const other = history.push(codeLoc("src/enemy.ts", 1, 1), "file-switch");
    expect(history.back()?.id).toBe(start.id);

    // Small cursor-leap (< 10 lines) while at index 0 updates in place and keeps forward stack.
    clock = 1600;
    const nudged = history.push(codeLoc("src/player.ts", 18, 5), "cursor-leap");
    expect(nudged.id).toBe(start.id);
    expect(history.state.entries).toHaveLength(2);
    expect(history.current()?.location).toEqual(codeLoc("src/player.ts", 18, 5));
    expect(history.peekForward()?.id).toBe(other.id);

    // Move back to tip and do a large cursor-leap (>= 10 lines) after file-switch: pushes new entry.
    history.forward();
    clock = 2100;
    history.push(codeLoc("src/enemy.ts", 50, 1), "cursor-leap");
    expect(history.state.entries).toHaveLength(3);
    expect(history.current()?.location).toEqual(codeLoc("src/enemy.ts", 50, 1));

    // Another cursor-leap within 400ms replaces top entry instead of spamming stack.
    clock = 2350;
    history.push(codeLoc("src/enemy.ts", 95, 3), "cursor-leap");
    expect(history.state.entries).toHaveLength(3);
    expect(history.current()?.location).toEqual(codeLoc("src/enemy.ts", 95, 3));

    // After >= 400ms, a large cursor-leap pushes a new entry.
    clock = 2750;
    history.push(codeLoc("src/enemy.ts", 140, 1), "cursor-leap");
    expect(history.state.entries).toHaveLength(4);
    expect(history.state.entries.map((e) => e.location)).toEqual([
      codeLoc("src/player.ts", 18, 5),
      codeLoc("src/enemy.ts", 1, 1),
      codeLoc("src/enemy.ts", 95, 3),
      codeLoc("src/enemy.ts", 140, 1),
    ]);

    // Explicit jump of just 1 line always pushes and truncates forward branch.
    history.back();
    clock = 2800;
    history.push(codeLoc("src/enemy.ts", 96, 1), "explicit-jump");
    expect(history.state.entries).toHaveLength(4);
    expect(history.current()?.location).toEqual(codeLoc("src/enemy.ts", 96, 1));
    expect(history.canGoForward).toBe(false);
  });

  test("updateCurrentInPlace seeds empty stack with reason 'seed' and refreshes same-file anchors without truncating forward stack", () => {
    let clock = 100;
    const history = new NavigationHistory({ now: () => clock });

    const seeded = history.updateCurrentInPlace(sceneLoc("scenes/boot.scene"));
    expect(seeded).not.toBeNull();
    expect(seeded?.reason).toBe("seed");
    expect(history.state.cursor).toBe(0);
    expect(history.canGoBack).toBe(false);

    // Refresh visual selection in place before jumping to code.
    clock = 200;
    const refreshedVisual = history.updateCurrentInPlace(
      sceneLoc("scenes/boot.scene", { kind: "entities", entities: ["hero"] }),
    );
    expect(refreshedVisual?.id).toBe(seeded?.id);
    expect(refreshedVisual?.reason).toBe("seed");

    clock = 300;
    const code = history.push(codeLoc("src/hero.ts", 10, 1), "file-switch");
    expect(history.state.entries).toHaveLength(2);
    expect(history.back()?.id).toBe(seeded?.id);
    expect(history.current()?.location).toEqual(
      sceneLoc("scenes/boot.scene", { kind: "entities", entities: ["hero"] }),
    );

    // Mismatched anchor is a no-op and does not overwrite current entry or truncate forward stack.
    expect(history.updateCurrentInPlace(codeLoc("src/other.ts", 5, 1))).toBeNull();
    expect(history.peekForward()?.id).toBe(code.id);

    // Move to code, go back? Wait: forward to code, push third, step back to code, refresh code line in place.
    history.forward();
    clock = 800;
    const third = history.push(codeLoc("src/weapon.ts", 80, 1), "explicit-jump");
    history.back();
    clock = 900;
    const refreshedCode = history.updateCurrentInPlace(codeLoc("src/hero.ts", 14, 7));
    expect(refreshedCode?.id).toBe(code.id);
    expect(history.current()?.location).toEqual(codeLoc("src/hero.ts", 14, 7));
    expect(history.peekForward()?.id).toBe(third.id);
  });

  test("visual instant upgrade upgrades same-file open(none) within <= 150ms and pushes separately after > 150ms", () => {
    let clock = 1000;
    const history = new NavigationHistory({ now: () => clock });

    const openEntry = history.push(sceneLoc("scenes/main.scene", { kind: "none" }), "file-switch");
    clock = 1150; // Exactly 150ms boundary.
    const upgraded = history.push(
      sceneLoc("scenes/main.scene", {
        kind: "entities",
        entities: ["boss"],
        focus: { component: "Health", field: "max" },
      }),
      "explicit-jump",
    );
    expect(upgraded.id).toBe(openEntry.id);
    expect(history.state.entries).toHaveLength(1);
    expect(history.current()?.location).toEqual(
      sceneLoc("scenes/main.scene", {
        kind: "entities",
        entities: ["boss"],
        focus: { component: "Health", field: "max" },
      }),
    );

    // Also works for table/i18n cell focus within window, and pushes separately beyond 150ms.
    clock = 2000;
    const tableOpen = history.push(sceneLoc("tables/units.csv", { kind: "none" }), "file-switch");
    clock = 2080;
    const tableCell = history.push(
      sceneLoc("tables/units.csv", { kind: "cell", rowId: "goblin", column: "hp" }),
      "explicit-jump",
    );
    expect(tableCell.id).toBe(tableOpen.id);
    expect(history.state.entries).toHaveLength(2);

    clock = 2500;
    history.push(sceneLoc("tables/units.csv", { kind: "none" }), "file-switch");
    clock = 2651; // 151ms > 150ms
    history.push(
      sceneLoc("tables/units.csv", { kind: "cell", rowId: "orc", column: "atk" }),
      "explicit-jump",
    );
    expect(history.state.entries).toHaveLength(4);
  });

  test("rewritePaths rewrites single files and directory prefixes across code & visual entries and collapses adjacent duplicates", () => {
    let clock = 0;
    const history = new NavigationHistory({ now: () => (clock += 500) });

    history.push(codeLoc("src/a/one.ts", 10, 2), "file-switch");
    history.push(codeLoc("src/ab/keep.ts", 5, 1), "file-switch");
    history.push(
      sceneLoc("src/a/level.scene", { kind: "entities", entities: ["e1"] }),
      "file-switch",
    );
    history.push(diffLoc("src/a/one.ts", "working-vs-head"), "file-switch");
    history.push(assetLoc("src/a/icon.png"), "file-switch");

    history.rewritePaths("src/a", "src/b");

    expect(history.state.entries.map((e) => e.location)).toEqual([
      codeLoc("src/b/one.ts", 10, 2),
      codeLoc("src/ab/keep.ts", 5, 1),
      sceneLoc("src/b/level.scene", { kind: "entities", entities: ["e1"] }),
      diffLoc("src/b/one.ts", "working-vs-head"),
      assetLoc("src/b/icon.png"),
    ]);

    // Exact file rename that creates adjacent duplicate collapses cleanly and keeps cursor valid.
    const dupHistory = new NavigationHistory({ now: () => (clock += 500) });
    dupHistory.push(codeLoc("src/old.ts", 12, 1), "file-switch");
    dupHistory.push(codeLoc("src/new.ts", 12, 4), "file-switch");
    dupHistory.push(codeLoc("src/other.ts", 3, 1), "file-switch");
    dupHistory.back(); // cursor at src/new.ts:12

    dupHistory.rewritePaths("src/old.ts", "src/new.ts");
    expect(dupHistory.state.entries.map((e) => e.location)).toEqual([
      codeLoc("src/new.ts", 12, 4),
      codeLoc("src/other.ts", 3, 1),
    ]);
    expect(dupHistory.state.cursor).toBe(0);
    expect(dupHistory.canGoBack).toBe(false);
    expect(dupHistory.canGoForward).toBe(true);

    // Trailing-slash normalization still rewrites directory children and keeps sibling prefixes untouched.
    const slashHistory = new NavigationHistory({ now: () => (clock += 500) });
    slashHistory.push(codeLoc("src/a/one.ts", 1), "file-switch");
    slashHistory.push(codeLoc("src/ab/keep.ts", 2), "file-switch");
    slashHistory.rewritePaths("src/a/", "src/b/");
    expect(slashHistory.state.entries.map((e) => e.location.file)).toEqual([
      "src/b/one.ts",
      "src/ab/keep.ts",
    ]);
  });

  test("removePaths adjusts cursor, removes directory prefixes, and collapses newly adjacent duplicates", () => {
    let clock = 0;
    const history = new NavigationHistory({ now: () => (clock += 500) });

    // [A, B, A] removing B -> [A]
    history.push(codeLoc("src/a.ts", 10, 1), "file-switch");
    history.push(codeLoc("src/deleted/b.ts", 20, 1), "file-switch");
    history.push(codeLoc("src/a.ts", 10, 5), "file-switch");
    expect(history.state.cursor).toBe(2);

    history.removePaths("src/deleted/");
    expect(history.state.entries).toHaveLength(1);
    expect(history.state.cursor).toBe(0);
    expect(history.current()?.location).toEqual(codeLoc("src/a.ts", 10, 5));

    // Strict prefix boundary: removing "src/a" keeps "src/ab/keep.ts".
    const prefixHistory = new NavigationHistory({ now: () => (clock += 500) });
    prefixHistory.push(codeLoc("src/a/one.ts", 1), "file-switch");
    prefixHistory.push(codeLoc("src/ab/keep.ts", 2), "file-switch");
    prefixHistory.removePaths("src/a");
    expect(prefixHistory.state.entries.map((e) => e.location.file)).toEqual(["src/ab/keep.ts"]);
    expect(prefixHistory.state.cursor).toBe(0);

    // Removing the current entry falls back to nearest predecessor; removing head falls forward to index 0.
    const h2 = new NavigationHistory({ now: () => (clock += 500) });
    h2.push(codeLoc("src/keep1.ts", 1), "file-switch");
    h2.push(codeLoc("src/gone.ts", 2), "file-switch");
    h2.push(codeLoc("src/keep2.ts", 3), "file-switch");
    h2.back(); // cursor at src/gone.ts
    h2.removePaths("src/gone.ts");
    expect(h2.state.entries.map((e) => e.location.file)).toEqual(["src/keep1.ts", "src/keep2.ts"]);
    expect(h2.state.cursor).toBe(0);
    expect(h2.current()?.location.file).toBe("src/keep1.ts");

    h2.removePaths("src/keep1.ts");
    expect(h2.state.entries.map((e) => e.location.file)).toEqual(["src/keep2.ts"]);
    expect(h2.state.cursor).toBe(0);

    h2.removePaths("src/keep2.ts");
    expect(h2.state).toEqual({ entries: [], cursor: -1 });
  });

  test("prune removes stale entries before, at, and after cursor and collapses newly adjacent duplicates", () => {
    let clock = 0;
    const history = new NavigationHistory({ now: () => (clock += 500) });

    const a = history.push(codeLoc("src/a.ts", 1), "file-switch");
    const b = history.push(codeLoc("src/missing.ts", 15), "file-switch");
    const c = history.push(codeLoc("src/c.ts", 30), "file-switch");

    expect(history.state.cursor).toBe(2);
    history.prune(b.id);
    expect(history.state.entries.map((e) => e.id)).toEqual([a.id, c.id]);
    expect(history.state.cursor).toBe(1);
    expect(history.peekBack()?.id).toBe(a.id);

    // Prune after cursor (forward branch) keeps cursor untouched.
    const d = history.push(codeLoc("src/d.ts", 40), "file-switch");
    history.back(); // cursor at c
    history.prune(d.id);
    expect(history.state.entries.map((e) => e.id)).toEqual([a.id, c.id]);
    expect(history.state.cursor).toBe(1);
    expect(history.canGoForward).toBe(false);

    // Prune at cursor falls back to nearest predecessor.
    history.prune(c.id);
    expect(history.state.entries.map((e) => e.id)).toEqual([a.id]);
    expect(history.state.cursor).toBe(0);

    // [A, B, A] pruning B collapses adjacent duplicates into [A].
    const dup = new NavigationHistory({ now: () => (clock += 500) });
    dup.push(codeLoc("src/same.ts", 10, 1), "file-switch");
    const mid = dup.push(codeLoc("src/dead.ts", 5, 1), "file-switch");
    const tail = dup.push(codeLoc("src/same.ts", 10, 8), "file-switch");
    dup.prune(mid.id);
    expect(dup.state.entries.map((e) => e.id)).toEqual([tail.id]);
    expect(dup.state.cursor).toBe(0);
    expect(dup.canGoBack).toBe(false);

    // Playback state type smoke check (discriminated union).
    const playback: NavigationPlaybackState = {
      phase: "restoring",
      token: 1,
      direction: "back",
      targetEntryId: a.id,
      abort: new AbortController(),
    };
    expect(playback.phase).toBe("restoring");
  });

  test("regression: in-place anchor nudges preserve timestamp and do not extend coalescing or visual-upgrade windows", () => {
    let clock = 1000;
    const history = new NavigationHistory({ now: () => clock });

    history.push(codeLoc("src/enemy.ts", 1, 1), "file-switch");
    clock = 2000;
    const settled = history.push(codeLoc("src/enemy.ts", 50, 1), "cursor-leap");

    // 3 minutes later, nudge 2 lines via small cursor-leap and updateCurrentInPlace.
    clock = 180_000;
    history.push(codeLoc("src/enemy.ts", 52, 3), "cursor-leap");
    history.updateCurrentInPlace(codeLoc("src/enemy.ts", 53, 6));
    expect(history.current()?.id).toBe(settled.id);
    expect(history.current()?.timestamp).toBe(2000);

    // An immediate large cursor-leap 150ms after the nudge must NOT coalesce over the settled anchor.
    clock = 180_150;
    history.push(codeLoc("src/enemy.ts", 200, 1), "cursor-leap");
    expect(history.state.entries.map((e) => e.location)).toEqual([
      codeLoc("src/enemy.ts", 1, 1),
      codeLoc("src/enemy.ts", 53, 6),
      codeLoc("src/enemy.ts", 200, 1),
    ]);

    // Same for visual documents: updateCurrentInPlace minutes later must not re-arm <= 150ms upgrade.
    const vis = new NavigationHistory({ now: () => clock });
    clock = 1000;
    vis.push(sceneLoc("scenes/a.scene", { kind: "none" }), "file-switch");
    clock = 300_000;
    vis.updateCurrentInPlace(sceneLoc("scenes/a.scene", { kind: "none" }));
    expect(vis.current()?.timestamp).toBe(1000);
    vis.push(sceneLoc("scenes/a.scene", { kind: "entities", entities: ["boss"] }), "explicit-jump");
    expect(vis.state.entries).toHaveLength(2);
    expect(vis.state.cursor).toBe(1);
  });

  test("regression: visual instant upgrade checks tip position and cross-file boundary", () => {
    let clock = 1000;
    const history = new NavigationHistory({ now: () => clock });

    // Cross-file visual push within <= 150ms must push, not upgrade.
    history.push(sceneLoc("scenes/a.scene", { kind: "none" }), "file-switch");
    clock = 1040;
    history.push(
      sceneLoc("scenes/b.scene", { kind: "entities", entities: ["boss"] }),
      "explicit-jump",
    );
    expect(history.state.entries.map((e) => e.location.file)).toEqual([
      "scenes/a.scene",
      "scenes/b.scene",
    ]);

    // Mid-stack visual jump within <= 150ms must push and truncate forward history instead of mutating history.
    const mid = new NavigationHistory({ now: () => clock });
    clock = 1000;
    mid.push(sceneLoc("scenes/a.scene", { kind: "none" }), "file-switch");
    clock = 1040;
    mid.push(codeLoc("src/b.ts", 10, 1), "file-switch");
    mid.back(); // cursor at index 0 (scenes/a.scene none)
    clock = 1120;
    mid.push(sceneLoc("scenes/a.scene", { kind: "entities", entities: ["boss"] }), "explicit-jump");
    expect(mid.state.entries).toEqual([
      expect.objectContaining({ location: sceneLoc("scenes/a.scene", { kind: "none" }) }),
      expect.objectContaining({
        location: sceneLoc("scenes/a.scene", { kind: "entities", entities: ["boss"] }),
      }),
    ]);
    expect(mid.state.cursor).toBe(1);
    expect(mid.canGoForward).toBe(false);
  });

  test("regression: rapid bounce-back coalescing and visual upgrade collapse [A, A] duplicates", () => {
    let clock = 1000;
    const codeBounce = new NavigationHistory({ now: () => clock });

    const start = codeBounce.push(codeLoc("src/enemy.ts", 1, 1), "file-switch");
    clock = 1500;
    codeBounce.push(codeLoc("src/enemy.ts", 50, 1), "cursor-leap");
    clock = 1700;
    const bounced = codeBounce.push(codeLoc("src/enemy.ts", 1, 4), "cursor-leap");

    expect(bounced.id).toBe(start.id);
    expect(codeBounce.state.entries).toHaveLength(1);
    expect(codeBounce.state.cursor).toBe(0);
    expect(codeBounce.canGoBack).toBe(false);
    expect(codeBounce.current()?.location).toEqual(codeLoc("src/enemy.ts", 1, 4));

    const visBounce = new NavigationHistory({ now: () => clock });
    clock = 1000;
    const hero = visBounce.push(
      sceneLoc("scenes/a.scene", { kind: "entities", entities: ["hero"] }),
      "explicit-jump",
    );
    clock = 1500;
    visBounce.push(sceneLoc("scenes/a.scene", { kind: "none" }), "file-switch");
    clock = 1600;
    const visBounced = visBounce.push(
      sceneLoc("scenes/a.scene", { kind: "entities", entities: ["hero"] }),
      "explicit-jump",
    );
    expect(visBounced.id).toBe(hero.id);
    expect(visBounce.state.entries).toHaveLength(1);
    expect(visBounce.state.cursor).toBe(0);
    expect(visBounce.canGoBack).toBe(false);
  });

  test("describeNavigationLocation formats concise labels for code, diff, document, and asset targets", () => {
    expect(describeNavigationLocation(codeLoc("src/player.ts", 42, 8))).toBe("src/player.ts:42");
    expect(describeNavigationLocation(diffLoc("src/player.ts", "working-vs-head"))).toBe(
      "src/player.ts · diff",
    );
    expect(describeNavigationLocation(sceneLoc("scenes/main.scene"))).toBe("scenes/main.scene");
    expect(
      describeNavigationLocation(
        sceneLoc("scenes/main.scene", { kind: "entities", entities: ["hero"] }),
      ),
    ).toBe("scenes/main.scene · hero");
    expect(
      describeNavigationLocation(
        sceneLoc("scenes/main.scene", { kind: "entities", entities: ["hero", "enemy1", "enemy2"] }),
      ),
    ).toBe("scenes/main.scene · hero +2");
    expect(
      describeNavigationLocation(sceneLoc("tables/units.csv", { kind: "cell", rowId: "goblin" })),
    ).toBe("tables/units.csv · goblin");
    expect(
      describeNavigationLocation(
        sceneLoc("tables/units.csv", { kind: "cell", rowId: "goblin", column: "hp" }),
      ),
    ).toBe("tables/units.csv · goblin (hp)");
    expect(describeNavigationLocation(assetLoc("assets/sprites/egg.png"))).toBe(
      "assets/sprites/egg.png · asset",
    );
  });
});
