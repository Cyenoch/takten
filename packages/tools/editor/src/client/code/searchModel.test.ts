import { describe, expect, test } from "bun:test";

import { compareAscii, mergeDirtyBufferSearchResults, searchTextLines } from "./searchModel";

describe("searchModel pure literal matching & dirty merge", () => {
  test("matches literal regex metacharacters without compiling RegExp and reports exact 1-based line/column", () => {
    const text = [
      "const pattern = 'a.*+?[]()^${}|b';",
      "const second = 'A.*+?[]()^${}|B and .*+?';",
      "const third = '(a+)+$';",
    ].join("\n");

    const metaHit = searchTextLines("src/re.ts", text, {
      query: ".*+?[]()^${}|",
      caseSensitive: true,
      wholeWord: false,
    });
    expect(metaHit.matches).toEqual([
      {
        file: "src/re.ts",
        line: 1,
        column: 19,
        lineText: "const pattern = 'a.*+?[]()^${}|b';",
        matchLength: 13,
      },
      {
        file: "src/re.ts",
        line: 2,
        column: 18,
        lineText: "const second = 'A.*+?[]()^${}|B and .*+?';",
        matchLength: 13,
      },
    ]);

    const catastrophicLiteral = searchTextLines("src/re.ts", text, {
      query: "(a+)+$",
      caseSensitive: true,
      wholeWord: false,
    });
    expect(catastrophicLiteral.matches).toHaveLength(1);
    expect(catastrophicLiteral.matches[0]?.line).toBe(3);
    expect(catastrophicLiteral.matches[0]?.column).toBe(16);
  });

  test("supports case-insensitive and wholeWord literal matching", () => {
    const text = "Hero heroName hero hero_2 HERO";
    const insensitive = searchTextLines("src/a.ts", text, {
      query: "hero",
      caseSensitive: false,
      wholeWord: true,
    });
    expect(insensitive.matches.map((m) => m.column)).toEqual([1, 15, 27]);

    const sensitive = searchTextLines("src/a.ts", text, {
      query: "hero",
      caseSensitive: true,
      wholeWord: true,
    });
    expect(sensitive.matches.map((m) => m.column)).toEqual([15]);
  });

  test("compareAscii uses strict code-unit order and mergeDirtyBufferSearchResults replaces dirty files deterministically", () => {
    const unsorted = ["src/z.ts", "src/A.ts", "src/a.ts", "src/B.ts"];
    expect([...unsorted].sort(compareAscii)).toEqual([
      "src/A.ts",
      "src/B.ts",
      "src/a.ts",
      "src/z.ts",
    ]);

    const merged = mergeDirtyBufferSearchResults(
      {
        query: "needle",
        results: [
          { file: "src/b.ts", line: 1, column: 1, lineText: "needle", matchLength: 6 },
          { file: "src/a.ts", line: 1, column: 1, lineText: "needle old", matchLength: 6 },
        ],
        fileCount: 2,
        totalMatches: 2,
        truncated: false,
      },
      [
        {
          file: "src/a.ts",
          text: "clean line\nnew needle here",
        },
        {
          file: "src/A.ts",
          text: "upper needle",
        },
      ],
      {
        query: "needle",
        caseSensitive: true,
        wholeWord: false,
        maxResults: 500,
        maxFiles: 100,
      },
    );

    expect(merged.results.map((r) => `${r.file}:${r.line}:${r.column}`)).toEqual([
      "src/A.ts:1:7",
      "src/a.ts:2:5",
      "src/b.ts:1:1",
    ]);
    expect(merged.fileCount).toBe(3);
    expect(merged.totalMatches).toBe(3);
    expect(merged.truncated).toBe(false);
  });
});
