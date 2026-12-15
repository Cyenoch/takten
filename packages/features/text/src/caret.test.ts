import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";

import {
  Text,
  caretAt,
  characterBorder,
  moveCaret,
  positionAt,
  selectionRects,
  textPlugin,
  wordAt,
  type CaretMotion,
  type TextLayout,
  type TextOptions,
  type TextPosition,
} from "./index";

/** Ideographs are 10 wide and every letter 5, at font size 10, also in joined words. */
const app = buildTestApp(
  createApp()
    .use(assetsPlugin)
    .use(
      textPlugin({
        glyphs: {
          advance: (text) =>
            /[　-鿿]/.test(text) ? 1 : 0.5 * (text.match(/\P{M}/gu)?.length ?? 0),
          kerning: () => 0,
          metrics: () => ({ ascent: 0.8, descent: 0.2 }),
        },
      }),
    ),
);
const layout = (text: string, maxWidth?: number, options?: TextOptions) =>
  app.get(Text).layout(text, { font: 0, size: 10, lineHeight: 1 }, maxWidth, options);

/** Hebrew letters, which run right to left and do not join. */
const HEBREW = "אבג";
/** Three Arabic letters that join into one word. */
const ARABIC = "بتث";

/** The offsets the cursor visits from a position until it stops moving. */
const walk = (text: TextLayout, from: TextPosition, motion: CaretMotion) => {
  const visited: number[] = [];
  let at = from;
  for (let i = 0; i < 50; i++) {
    const next = moveCaret(text, at, motion);
    if (next.index === at.index && next.side === at.side) return visited;
    at = next;
    visited.push(at.index);
  }
  throw new Error("the cursor never stops");
};
const spans = (text: TextLayout, start: number, end: number) =>
  selectionRects(text, start, end).map((r) => [r.x, r.x + r.width]);

describe("selection", () => {
  test("gives one rectangle per line, in either direction, with a stub for a selected line break", () => {
    const text = layout("abcd\nef");
    const rects = [
      { x: 10, y: 0, width: 12.5, height: 10 },
      { x: 0, y: 10, width: 5, height: 10 },
    ];
    expect(selectionRects(text, 2, 6)).toEqual(rects);
    expect(selectionRects(text, 6, 2)).toEqual(rects);
    expect(selectionRects(text, 2, 2)).toEqual([]);
    expect(selectionRects(layout("a👨‍👩‍👧"), 3, 3)).toEqual([]);
    expect(spans(layout("a\n\nb"), 0, 4)).toEqual([
      [0, 7.5],
      [0, 2.5],
      [0, 5],
    ]);
  });

  test("a wrapped line is selected to its last character", () => {
    expect(spans(layout("甲乙丙丁", 20), 1, 3)).toEqual([
      [10, 20],
      [0, 10],
    ]);
  });

  test.each(["\u2028", "\u2029"])("highlights a selected Unicode line break (%j)", (separator) => {
    expect(selectionRects(layout(`a${separator}b`), 1, 2)).toEqual([
      { x: 5, y: 0, width: 2.5, height: 10 },
    ]);
  });

  test("splits where directions mix", () => {
    // Shown as "ab גבא cd".
    const text = layout(`ab ${HEBREW} cd`);
    expect(spans(text, 0, 4)).toEqual([
      [0, 15],
      [25, 30],
    ]);
    expect(spans(text, 3, 6)).toEqual([[15, 30]]);
  });

  test("reaches inside a joined word", () => {
    const text = layout(ARABIC);
    expect(text.glyphs).toHaveLength(1);
    expect(spans(text, 0, 1)).toEqual([[10, 15]]);
    expect(spans(text, 1, 3)).toEqual([[0, 10]]);
  });
});

describe("text cursor", () => {
  test("arrow keys stop once at every character, across lines", () => {
    const text = layout("甲乙丙\n\nab cd", 20);
    const all = Array.from({ length: text.text.length }, (_, i) => i + 1);
    expect(walk(text, { index: 0 }, "right")).toEqual(all);
    expect(walk(text, { index: text.text.length }, "left")).toEqual(
      all.map((i) => i - 1).reverse(),
    );
  });

  test("the right arrow moves right on screen through text of the other direction", () => {
    const text = layout(`ab${HEBREW}cd`);
    let at: TextPosition = { index: 0 };
    const places = [0];
    for (let i = 0; i < 7; i++) {
      at = moveCaret(text, at, "right");
      places.push(caretAt(text, at).x);
    }
    expect(places).toEqual([0, 5, 10, 15, 20, 25, 30, 35]);
    expect(at.index).toBe(7);
  });

  test("in a right-to-left paragraph the left arrow goes on to the next line", () => {
    const text = layout(`${HEBREW}\n${HEBREW}`);
    expect(walk(text, { index: 0 }, "left")).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(caretAt(text, 0).x).toBe(15);
  });

  test("up and down keep the column", () => {
    const text = layout("abcdef\nab\nabcdef");
    const down = moveCaret(text, { index: 5 }, "down");
    expect(down.index).toBe(9);
    expect(moveCaret(text, down, "down", 25).index).toBe(15);
    expect(moveCaret(text, { index: 3 }, "up").index).toBe(0);
    expect(moveCaret(text, { index: 12 }, "down").index).toBe(16);
  });

  test("Home and End stay on the line a wrapped offset is shown at", () => {
    const text = layout("甲乙丙丁", 20);
    const end = moveCaret(text, { index: 0 }, "lineEnd");
    expect(end).toEqual({ index: 2, side: "previous" });
    expect(caretAt(text, end).line).toBe(0);
    expect(caretAt(text, 2).line).toBe(1);
    expect(moveCaret(text, end, "lineStart").index).toBe(0);
  });

  test("a click finds the nearest place, also inside a joined word and in a table", () => {
    expect(positionAt(layout(ARABIC), 9, 5).index).toBe(1);
    const table = layout("[table=2 padding=0][cell]ab[cell]cd[cell]ef[cell]gh[/table]", 100, {
      markup: true,
    });
    expect(table.text).toBe("ab\tcd\nef\tgh\n");
    expect(positionAt(table, 11, 5).index).toBe(3);
    expect(positionAt(table, 11, 15).index).toBe(9);
  });

  test("Backspace takes a whole emoji, Korean syllable or Hindi cluster, and a letter of a joined word", () => {
    expect(characterBorder("a👨‍👩‍👧", 9, false)).toBe(1);
    expect(characterBorder("a👨‍👩‍👧", 1, true)).toBe(9);
    expect(characterBorder("\u1112\u1161\u11ab", 3, false)).toBe(0);
    expect(characterBorder("\u0915\u094d\u0937", 3, false)).toBe(0);
    expect(characterBorder(ARABIC, 2, false)).toBe(1);
    expect(characterBorder("a", 0, false)).toBe(0);
  });

  test("a double click selects the word", () => {
    expect(wordAt("one two, three", 5)).toEqual({ start: 4, end: 7 });
    expect(wordAt("one two", 7)).toEqual({ start: 4, end: 7 });
    expect(wordAt("", 0)).toEqual({ start: 0, end: 0 });
    expect(moveCaret(layout("one two, three"), { index: 4 }, "wordRight").index).toBe(7);
    expect(moveCaret(layout("one two, three"), { index: 9 }, "wordLeft").index).toBe(4);
  });
});
