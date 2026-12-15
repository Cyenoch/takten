import { describe, expect, test } from "bun:test";

import { scoreQuickOpenPath } from "../client/code/quickOpenModel";
import {
  MAX_QUERY_TOKENS,
  prepareFuzzyCandidate,
  scoreFuzzyText,
  scorePathQuery,
  scorePreparedFuzzyText,
} from "./fuzzyMatch";

describe("scoreFuzzyText & scorePathQuery", () => {
  test("returns 0 for empty or whitespace-only queries", () => {
    expect(scoreFuzzyText("Toggle Grid", "")).toBe(0);
    expect(scoreFuzzyText("Toggle Grid", "   \u3000  ")).toBe(0);
    expect(scoreFuzzyText("src/main.ts", "", { pathMode: true })).toBe(0);
    expect(scorePathQuery("src/main.ts", "")).toBe(0);
  });

  test("preserves strict scoring hierarchy even on 140+ character inputs without tier inversion", () => {
    const exact = scoreFuzzyText("grid", "grid")!;
    const prefix = scoreFuzzyText("gridSnap", "grid")!;
    const wordStart = scoreFuzzyText("Toggle Grid", "grid")!;
    const camelStart = scoreFuzzyText("toggleGrid", "grid")!;
    const midWord = scoreFuzzyText("subgridMode", "grid")!;
    const subseq = scoreFuzzyText("g_r_i_d", "grid")!;

    expect(exact).toBeGreaterThan(prefix);
    expect(prefix).toBeGreaterThan(wordStart);
    expect(wordStart).toBeGreaterThan(midWord);
    expect(camelStart).toBeGreaterThan(midWord);
    expect(midWord).toBeGreaterThan(subseq);

    // 140-char scattered subsequence must NEVER outscore a contiguous mid-word substring
    const longToken = "a".repeat(140);
    const scatteredCandidate = "a ".repeat(140).trimEnd();
    const midWordLong = scoreFuzzyText(`z${longToken}z`, longToken)!;
    const scatteredLong = scoreFuzzyText(scatteredCandidate, longToken)!;
    expect(midWordLong).toBeGreaterThan(scatteredLong);
    expect(scatteredLong).toBeLessThan(5_600);
  });

  test("handles Unicode whitespace delimiters, whole-string case folding, and pathMode Unicode basename tier", () => {
    // Multiple U+3000 ideographic spaces & NBSP tokenize cleanly
    expect(scoreFuzzyText("打开控制台 console", "console\u3000\u3000控制台")).not.toBeNull();
    expect(scoreFuzzyText("打开控制台 console", "console \u00a0\u3000控制台")).not.toBeNull();

    // Context-sensitive Unicode casing (Greek final sigma: ΟΣ -> ος)
    expect(scoreFuzzyText("ΟΣ", "ΟΣ")).toBeCloseTo(9_999.98, 4);

    // Command Dialog pathMode preserves exact-basename tier across Turkish İ expansion
    const exactBasename = scoreFuzzyText("src/İ/project.ts", "project.ts", { pathMode: true })!;
    const pathSubstring = scoreFuzzyText("src/İ/project/main.ts", "project", { pathMode: true })!;
    expect(exactBasename).toBeGreaterThan(8_500);
    expect(exactBasename).toBeGreaterThan(pathSubstring);
  });

  test("ranks word-boundary subsequence (acronym) higher than arbitrary mid-word subsequence and penalizes gaps", () => {
    const acronym = scoreFuzzyText("playerController", "pc")!;
    const midSubseq = scoreFuzzyText("optics", "pc")!;
    const tighterGap = scoreFuzzyText("a_b_c", "ac")!;
    const widerGap = scoreFuzzyText("a________c", "ac")!;

    expect(acronym).toBeGreaterThan(midSubseq);
    expect(tighterGap).toBeGreaterThan(widerGap);
  });

  test("handles multi-token queries in linear time (KMP + deduplication) and rejects queries exceeding 32 unique tokens", () => {
    expect(scoreFuzzyText("打开「控制台」面板 console", "panel")).toBeNull();
    expect(scoreFuzzyText("打开「控制台」面板 console panel", "console panel")).not.toBeNull();
    expect(scoreFuzzyText("打开「控制台」面板 console", "console 控制台")).not.toBeNull();
    expect(scoreFuzzyText("打开「控制台」面板 console", "console missing")).toBeNull();

    // Repeated token + dense overlapping camelCase boundary scan must stay strictly linear
    const repeatedStart = performance.now();
    expect(scoreFuzzyText(`${"a".repeat(8_000)}z`, "z ".repeat(4_000))).not.toBeNull();
    expect(performance.now() - repeatedStart).toBeLessThan(150);

    const overlapCandidate = `x${"aB".repeat(2_000)}`;
    const overlapQuery = "ab".repeat(1_000);
    const overlapStart = performance.now();
    const overlapScore = scoreFuzzyText(overlapCandidate, overlapQuery);
    expect(overlapScore).not.toBeNull();
    expect(performance.now() - overlapStart).toBeLessThan(150);

    // 32 matching terms pass, while adding a 33rd ("missing") must reject with null (never truncate silently)
    const words32 = Array.from({ length: MAX_QUERY_TOKENS }, (_, i) => `word${i}`);
    const fullCandidate = words32.join(" ");
    expect(scoreFuzzyText(fullCandidate, words32.join(" "))).not.toBeNull();
    expect(scoreFuzzyText(fullCandidate, `${words32.join(" ")} missing`)).toBeNull();
  });

  test("matches Chinese text directly by substring and subsequence", () => {
    const exact = scoreFuzzyText("控制台", "控制台")!;
    const prefix = scoreFuzzyText("控制台面板", "控制台")!;
    const sub = scoreFuzzyText("打开「控制台」面板", "控制台")!;
    const subseq = scoreFuzzyText("打开「控制台」面板", "开台")!;

    expect(exact).toBeGreaterThan(prefix);
    expect(prefix).toBeGreaterThan(sub);
    expect(sub).toBeGreaterThan(subseq);
  });

  test("scorePathQuery preserves 1:1 parity with legacy scoreQuickOpenPath across spaces, Unicode, and long paths", () => {
    const longPath = `src/${"a_".repeat(110)}b.ts`;
    const longQuery = "a".repeat(100);
    const cases: readonly [string, string][] = [
      ["src/player.ts", "src/player.ts"],
      ["src/player.ts", "player.ts"],
      ["src/player.ts", "play"],
      ["src/audio/playSound.ts", "play"],
      ["src/z/playerController.ts", "play"],
      ["src/z/playerController.ts", "plc"],
      ["src/z/playerController.ts", "z/player"],
      ["src/my player.ts", "mpl"],
      ["src/My Player.ts", "my player"],
      ["src/Player My.ts", "my player"],
      ["src/İ/project.ts", "project.ts"],
      [longPath, longQuery],
      ["src/main.ts", "missing"],
      ["src/main.ts", ""],
    ];

    for (const [path, query] of cases) {
      expect(scorePathQuery(path, query)).toBe(scoreQuickOpenPath(path, query));
    }

    expect(scorePathQuery("src/my player.ts", "mpl")).toBe(2117.2);
    expect(scorePathQuery("src/My Player.ts", "my player")).not.toBeNull();
    expect(scorePathQuery("src/Player My.ts", "my player")).toBeNull();

    // Exact basename > exact stem > basename prefix for pathMode matching.
    const exactBase = scoreFuzzyText("scenes/lobby.scene", "lobby.scene", { pathMode: true })!;
    const exactStem = scoreFuzzyText("scenes/lobby.scene", "lobby", { pathMode: true })!;
    const prefixBase = scoreFuzzyText("scenes/lobby_banner.scene", "lobby", { pathMode: true })!;
    expect(exactBase).toBeGreaterThan(exactStem);
    expect(exactStem).toBeGreaterThan(prefixBase);
  });

  test("prepared candidates produce identical scores to raw scoreFuzzyText", () => {
    const candidates = ["src/z/playerController.ts", "打开「控制台」面板", "toggleGrid", "ΟΣ"];
    for (const c of candidates) {
      const prepared = prepareFuzzyCandidate(c);
      for (const q of ["plc", "控制台", "grid", "src plc", "ος"]) {
        expect(scorePreparedFuzzyText(prepared, q)).toBe(scoreFuzzyText(c, q));
        expect(scorePreparedFuzzyText(prepared, q, { pathMode: true })).toBe(
          scoreFuzzyText(c, q, { pathMode: true }),
        );
      }
    }
  });
});
