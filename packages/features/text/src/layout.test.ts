import { describe, expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";

import {
  BUILTIN_EFFECTS,
  DEFAULT_REVEAL_DURATION,
  Text,
  applyTypewriterReveal,
  caretAt,
  escapeMarkup,
  hintAt,
  indexAt,
  linkAt,
  parseMarkup,
  sampleGradientColor,
  textPlugin,
  type GlyphPose,
  type GlyphSource,
  type TextLayout,
  type TextOptions,
  type TypewriterRevealEffect,
} from "./index";

/** Ideographs are 10 wide, everything else 5, at font size 10. */
const glyphs: GlyphSource = {
  advance: (char) => (/[　-鿿＀-￯]/.test(char) ? 1 : 0.5),
  kerning: (left, right) => (left + right === "AV" ? -0.1 : 0),
  metrics: () => ({ ascent: 0.8, descent: 0.2 }),
};

const app = buildTestApp(createApp().use(assetsPlugin).use(textPlugin({ glyphs })));
const api = app.get(Text);
const style = { font: 0, size: 10, lineHeight: 1.5 };

const linesOf = (layout: TextLayout) => layout.lines.map((l) => layout.text.slice(l.start, l.end));
const wrap = (text: string, maxWidth: number, options?: TextOptions) =>
  linesOf(api.layout(text, style, maxWidth, options));
/** What is drawn, the ellipsis included. */
const drawn = (layout: TextLayout) =>
  layout.lines.map((l) =>
    layout.glyphs
      .slice(l.firstGlyph, l.endGlyph)
      .map((g) => g.text)
      .join(""),
  );

describe("line breaking", () => {
  test("ideographs break anywhere, but closing punctuation never starts a line", () => {
    expect(wrap("甲乙丙丁", 20)).toEqual(["甲乙", "丙丁"]);
    expect(wrap("甲乙，丙", 20)).toEqual(["甲", "乙，", "丙"]);
    for (const mark of "。，、！？）」』…") {
      expect(wrap(`甲乙${mark}丙`, 20)).toEqual(["甲", `乙${mark}`, "丙"]);
    }
  });

  test("opening punctuation never ends a line", () => {
    for (const mark of "（「『《")
      expect(wrap(`甲${mark}乙丙`, 20)).toEqual(["甲", `${mark}乙`, "丙"]);
  });

  test("a chain of punctuation wider than the line is split and loses nothing", () => {
    expect(wrap("甲！！！！", 20).join("")).toBe("甲！！！！");
  });

  test("words stay whole, and the space a line breaks at takes no room", () => {
    const layout = api.layout("one two  three", style, 35);
    expect(linesOf(layout)).toEqual(["one two", "three"]);
    expect(layout.lines.map((l) => l.width)).toEqual([35, 25]);
    expect(wrap("约30个怪物", 25)).toEqual(["约", "30个", "怪物"]);
  });

  test("a paragraph keeps numbers with their units and ends with more than one ideograph", () => {
    const text =
      "守夜人说，只要灯还亮着，山下的东西就不会上来。你拿起提灯，顺着石阶往下走，每一步都能听见自己的回声。\n" +
      "拾取：生命上限 +20，移动速度 +8%。受到伤害后 3 秒内，攻击速度提高 15%，最多叠加 4 层。";
    // Spaces as narrow as in most fonts, so that "4" still fits on the line before "层。".
    const narrow: GlyphSource = {
      ...glyphs,
      advance: (char, ...rest) => (char === " " ? 0.25 : glyphs.advance(char, ...rest)),
    };
    const own = buildTestApp(
      createApp()
        .use(assetsPlugin)
        .use(textPlugin({ glyphs: narrow })),
    ).get(Text);
    for (const size of [16, 24]) {
      expect(linesOf(own.layout(text, { font: 0, size, lineHeight: 1.45 }, 20 * size))).toEqual([
        "守夜人说，只要灯还亮着，山下的东西就不会",
        "上来。你拿起提灯，顺着石阶往下走，每一步",
        "都能听见自己的回声。",
        "拾取：生命上限 +20，移动速度 +8%。受到伤",
        "害后 3 秒内，攻击速度提高 15%，最多叠加",
        "4 层。",
      ]);
    }
  });

  test("a number stays with the character after it, also through a sign, a space and markup", () => {
    expect(wrap("甲乙丙4层楼", 35)).toEqual(["甲乙丙", "4层楼"]);
    expect(wrap("甲乙 4 层楼", 35)).toEqual(["甲乙", "4 层楼"]);
    expect(wrap("甲+20%的乙", 30)).toEqual(["甲", "+20%的", "乙"]);
    expect(wrap("甲乙 [b]4[/b] 层楼", 35, { markup: true })).toEqual(["甲乙", "4 层楼"]);
    // Wider than the line together, they are split like a long word.
    expect(wrap("甲+1000%的乙", 35)).toEqual(["甲", "+1000%", "的乙"]);
    // A unit that is written with letters may be any word.
    expect(wrap("ab 4 cd", 20)).toEqual(["ab 4", "cd"]);
  });

  test("a last line of one ideograph gets the piece before it, if there is room and one is left above", () => {
    expect(wrap("甲乙丙丁戊。", 50)).toEqual(["甲乙丙", "丁戊。"]);
    expect(wrap("甲乙丙，丁。", 40)).toEqual(["甲乙", "丙，丁。"]);
    expect(wrap("甲乙丙丁\n戊己庚辛", 30)).toEqual(["甲乙", "丙丁", "戊己", "庚辛"]);
    expect(wrap("甲乙丙", 20)).toEqual(["甲乙", "丙"]);
    expect(wrap("甲乙 abc丁", 30)).toEqual(["甲乙", "abc丁"]);
    expect(wrap("甲乙丙，丁。", 30)).toEqual(["甲乙", "丙，", "丁。"]);
  });

  test("text that is typed and text that is cut off fill their lines", () => {
    expect(wrap("甲乙丙丁戊", 40, { wrap: "stable" })).toEqual(["甲乙丙丁", "戊"]);
    expect(wrap("甲乙丙丁戊", 40, { maxLines: 1 })).toEqual(["甲乙丙丁"]);
  });

  test("a word wider than the line starts on its own line and is split", () => {
    expect(wrap("a abcdefgh", 20)).toEqual(["a", "abcd", "efgh"]);
  });

  test("no-break spaces hold, hyphens between words break", () => {
    expect(wrap("ab 10\u00a0kg", 25)).toEqual(["ab", "10\u00a0kg"]);
    expect(wrap("well-known", 30)).toEqual(["well-", "known"]);
  });

  test("paths break after a slash, numbers and signs that belong together do not", () => {
    expect(wrap("start/stop", 40)).toEqual(["start/", "stop"]);
    expect(wrap("第3/5关", 20)).toEqual(["第", "3/5", "关"]);
    expect(wrap("甲乙C++", 30)).toEqual(["甲乙", "C++"]);
    expect(wrap("甲100～200", 25)).toEqual(["甲", "100～", "200"]);
  });

  test("the rules also hold where the style changes", () => {
    const layout = api.layout("甲乙[b]，丙[/b]", style, 20, { markup: true });
    expect(linesOf(layout)).toEqual(["甲", "乙，", "丙"]);
  });

  test("newlines of every kind make lines, also empty and trailing ones", () => {
    const layout = api.layout("a\n\r\nb\n", style);
    expect(linesOf(layout)).toEqual(["a", "", "b", ""]);
    expect(layout.height).toBe(60);
  });

  test("accents, flags and joined emoji are never split", () => {
    const text = "é👨‍👩‍👧🇨🇳👍🏽";
    expect(api.layout(text, style).glyphs.map((g) => g.text)).toEqual(["é", "👨‍👩‍👧", "🇨🇳", "👍🏽"]);
  });

  test("text laid out in exactly the width it asked for keeps its lines", () => {
    const odd = { font: 0, size: 13.7, letterSpacing: 0.3 };
    const free = api.layout("甲乙，丙 hello", odd);
    expect(free.lines.length).toBe(1);
    expect(api.layout("甲乙，丙 hello", odd, free.width).lines.length).toBe(1);
  });
});

describe("overflow", () => {
  test("the ellipsis fits inside the width and follows the last kept character", () => {
    const layout = api.layout("甲乙丙丁戊己", style, 30, { maxLines: 1, overflow: "ellipsis" });
    expect(drawn(layout)).toEqual(["甲乙…"]);
    expect(layout.width).toBeLessThanOrEqual(30);
    expect(layout.truncated).toBe(true);
    expect(linesOf(layout)).toEqual(["甲乙"]);
  });

  test("only the last allowed line gets one, and only when text was dropped", () => {
    const options = { maxLines: 2, overflow: "ellipsis" } as const;
    expect(drawn(api.layout("甲乙丙丁戊", style, 20, options))).toEqual(["甲乙", "丙…"]);
    const fits = api.layout("甲乙丙丁", style, 20, options);
    expect(drawn(fits)).toEqual(["甲乙", "丙丁"]);
    expect(fits.truncated).toBe(false);
  });

  test("without wrapping a long line is trimmed", () => {
    const layout = (overflow: "clip" | "ellipsis" | "visible") =>
      drawn(api.layout("甲乙丙丁", style, 25, { wrap: "none", overflow }));
    expect(layout("ellipsis")).toEqual(["甲乙…"]);
    expect(layout("clip")).toEqual(["甲乙"]);
    expect(layout("visible")).toEqual(["甲乙丙丁"]);
  });
});

describe("overflow in tight boxes", () => {
  test("nothing is drawn outside the width, not even the ellipsis", () => {
    for (const overflow of ["clip", "ellipsis"] as const) {
      for (const wrap of ["none", "word"] as const) {
        for (const maxWidth of [0, 3, 7, 12]) {
          const layout = api.layout("甲乙丙\n丁戊己\n庚", style, maxWidth, {
            overflow,
            wrap,
            maxLines: 2,
          });
          expect(layout.width).toBeLessThanOrEqual(maxWidth);
          expect(layout.truncated).toBe(true);
        }
      }
    }
  });
});

describe("placement", () => {
  const starts = (align: TextOptions["align"]) =>
    api.layout("甲乙丙", style, 25, { align }).lines.map((l) => l.x);

  test("lines are aligned in the given width", () => {
    expect(starts("left")).toEqual([0, 0]);
    expect(starts("center")).toEqual([2.5, 7.5]);
    expect(starts("right")).toEqual([5, 15]);
  });

  test("justify fills every line but the last of a paragraph", () => {
    const layout = api.layout("甲乙丙丁戊\n己", style, 35, { align: "justify" });
    expect(layout.lines.map((l) => l.width)).toEqual([35, 20, 10]);
    expect(layout.glyphs.slice(0, 3).map((g) => g.x)).toEqual([0, 12.5, 25]);
    const words = api.layout("ab cd ef gh", style, 30, { align: "justify" });
    expect(words.glyphs.find((g) => g.start === 3)?.x).toBe(20);
  });

  test("letter spacing goes between characters only, and pairs are kerned", () => {
    expect(api.layout("甲乙丙", { ...style, letterSpacing: 2 }).width).toBe(34);
    expect(api.layout("AV", style).width).toBe(9);
  });

  test("a line is as tall as its largest text, on one baseline", () => {
    const layout = api.layout("a[size=20]b[/size]", style, undefined, { markup: true });
    expect(layout.height).toBe(30);
    expect(new Set(layout.glyphs.map((g) => g.y)).size).toBe(1);
  });

  test("clicking where the caret stands gives the same offset back", () => {
    const layout = api.layout("甲乙丙ab\n\ncd ", style, 30);
    for (let i = 0; i <= layout.text.length; i++) {
      const caret = caretAt(layout, i);
      // The end of a wrapped line is also the start of the next one; the caret stands at the latter.
      expect(indexAt(layout, caret.x, caret.y + 1)).toBe(i);
    }
  });
});

describe("markup", () => {
  test("tags nest, overlap and close at the end", () => {
    expect(parseMarkup("a[b]b[color=#f80]c[/b]d")).toEqual([
      { text: "a" },
      { text: "b", bold: true },
      { text: "c", bold: true, color: 0xff8800 },
      { text: "d", color: 0xff8800 },
    ]);
  });

  test("anything that is not a valid tag is shown as written", () => {
    for (const text of [
      "[x]",
      "[/b]",
      "[color=nope]a",
      "[size=-1]a",
      "[",
      "a[b",
      "[wave amp=x]",
      "[3]",
    ]) {
      expect(parseMarkup(text, new Set(["wave"]))).toEqual([{ text }]);
    }
  });

  test("an escaped name cannot inject tags", () => {
    expect(parseMarkup(`[b]${escapeMarkup("[/b][img=x.png]")}[/b]`)).toEqual([
      { text: "[/b][img=x.png]", bold: true },
    ]);
  });

  test("effects keep their numbers and stack", () => {
    const [span] = parseMarkup("[wave amp=0.5][shake]a", new Set(["wave", "shake"]));
    expect(span?.effects).toEqual([
      { name: "wave", args: { amp: 0.5 } },
      { name: "shake", args: {} },
    ]);
  });

  test("an image takes one character, its region's shape and the size asked for", () => {
    const layout = api.layout(
      "a[img=ui.png#xywh=0,0,32,16]b[img=c.png width=7]",
      style,
      undefined,
      {
        markup: true,
      },
    );
    expect(layout.glyphs.map((g) => g.advance)).toEqual([5, 20, 5, 7]);
    expect(layout.text.length).toBe(4);
    const image = layout.glyphs[1]?.run.image;
    expect(app.get(Assets).nameOf(image?.texture ?? 0)).toBe("ui.png#xywh=0,0,32,16");
  });

  test("links are found by position", () => {
    const layout = api.layout("ab[link=shop]cd[/link]", style, undefined, { markup: true });
    expect(linkAt(layout, 12, 5)).toBe("shop");
    expect(linkAt(layout, 2, 5)).toBeUndefined();
    expect(linkAt(layout, 12, 500)).toBeUndefined();
  });
});

/** The characters of every line as they stand on screen. */
const shown = (layout: TextLayout) =>
  layout.lines.map((l) =>
    layout.glyphs
      .slice(l.firstGlyph, l.endGlyph)
      .toSorted((a, b) => a.x - b.x)
      .map((g) => g.text)
      .join(""),
  );

describe("mixed directions", () => {
  const starts = (text: string, options?: TextOptions) =>
    api.layout(text, style, 100, options).lines.map((l) => l.x);

  test("Hebrew runs right to left inside an English line, with numbers and brackets the right way round", () => {
    expect(shown(api.layout("ab (אבג) 12 cd", style))).toEqual(["ab (גבא) 12 cd"]);
    expect(shown(api.layout("אב (12) ab", style))).toEqual(["ab (12) בא"]);
  });

  test("lines wrap in reading order", () => {
    expect(shown(api.layout("אבג דהו זחט", style, 35))).toEqual(["והד גבא", "טחז"]);
  });

  test("start and end follow each paragraph, left and right do not", () => {
    expect(starts("ab\nאב")).toEqual([0, 90]);
    expect(starts("ab\nאב", { align: "end" })).toEqual([90, 0]);
    expect(starts("ab\nאב", { align: "left" })).toEqual([0, 0]);
    expect(starts("ab", { direction: "rtl" })).toEqual([90]);
  });

  test("the letters of an Arabic word are drawn together, also when it is stretched", () => {
    const text = "\u0645\u0640\u0640\u062f \u0645\u062f";
    expect(api.layout(text, style).glyphs.map((g) => g.text)).toEqual(text.split(/( )/));
  });

  test("the ellipsis stands at the end in reading order", () => {
    const layout = api.layout("אבגדהו", style, 20, { maxLines: 1, overflow: "ellipsis" });
    expect(shown(layout)).toEqual(["…גבא"]);
  });
});

describe("scripts without spaces", () => {
  const THAI = "ภาษาไทยง่ายนิดเดียว";
  const breaks = (text: string) => {
    const lines = wrap(text, 5 * 6);
    expect(lines.join("")).toBe(text);
    return lines;
  };

  test("Thai breaks between words where the host has a dictionary", () => {
    const words = Array.from(
      new Intl.Segmenter("th", { granularity: "word" }).segment(THAI),
      (w) => w.index,
    );
    let at = 0;
    for (const line of breaks(THAI)) {
      expect(words).toContain(at);
      at += line.length;
    }
  });

  test("without one it breaks between syllables, never after a leading vowel or before a sign", () => {
    const { Segmenter } = Intl;
    try {
      delete (Intl as { Segmenter?: unknown }).Segmenter;
      const plain = buildTestApp(createApp().use(assetsPlugin).use(textPlugin({ glyphs }))).get(
        Text,
      );
      const lines = linesOf(plain.layout(THAI, style, 30));
      expect(lines.join("")).toBe(THAI);
      expect(lines.length).toBeGreaterThan(1);
      for (const line of lines) {
        expect(line).not.toMatch(/[เ-ไ]$/);
        expect(line).not.toMatch(/^[ะ-ฺๅ-๎]/);
      }
    } finally {
      Object.assign(Intl, { Segmenter });
    }
  });
});

describe("lists and tables", () => {
  const markup = (text: string, maxWidth?: number, options?: TextOptions) =>
    api.layout(text, style, maxWidth, { markup: true, ...options });

  test("items of a list are numbered and wrap below their own text", () => {
    const layout = markup("[ol]\naa bb\ncc\n[/ol]\nend", 30);
    expect(shown(layout)).toEqual(["1.aa", "bb", "2.cc", "end"]);
    const [first, second, third, end] = layout.lines;
    expect(first?.x).toBeGreaterThan(0);
    expect([second?.x, third?.x, end?.x]).toEqual([first?.x, first?.x, 0] as number[]);
    expect(layout.text).toBe("aa bb\ncc\nend");
  });

  test("nested lists count for themselves, with letters, roman numbers and bullets of your choice", () => {
    const text = "[ol type=A]a\n[ol type=i start=4]b\nc[/ol]\nd[/ol][ul bullet=*]e[/ul]";
    expect(shown(markup(text))).toEqual(["A.a", "iv.b", "v.c", "B.d", "*e"]);
    expect(shown(markup("[ol type=I start=3999]a\nb[/ol]"))).toEqual(["MMMCMXCIX.a", "4000.b"]);
    expect(shown(markup("[ol type=i start=100000000000000000000]a[/ol]"))).toHaveLength(1);
  });

  test("a right-to-left list has its bullets on the right", () => {
    expect(shown(markup("[ul]אב[/ul]", 100))).toEqual(["בא•"]);
  });

  test("table columns are as wide as their widest cell, and rows as tall as their tallest", () => {
    const layout = markup("[table=2 padding=1][cell]a[cell]b\nb[cell]ccc[cell]d[/table]x");
    expect(layout.lines.map((l) => [l.x, l.y])).toEqual([
      [1, 1],
      [18, 1],
      [18, 16],
      [1, 33],
      [18, 33],
      [0, 49],
    ]);
  });

  test("a table that is too wide wraps its cells, and expand shares the room that is left", () => {
    const narrow = markup("[table=2 padding=0][cell]aa aa aa[cell]b[/table]", 30);
    expect(narrow.lines.map((l) => narrow.text.slice(l.start, l.end))).toEqual([
      "aa aa",
      "aa",
      "b",
    ]);
    expect(narrow.width).toBeLessThanOrEqual(30);
    const wide = markup("[table=2 padding=0][cell expand=1 bgcolor=#123456]a[cell]b[/table]", 100);
    expect(wide.boxes).toEqual([
      { x: 0, y: 0, width: 95, height: 15, depth: 0, background: 0x123456 },
    ]);
    expect(wide.lines[1]?.x).toBe(95);
  });

  test("copied text keeps rows and columns", () => {
    expect(
      markup("a[table=2]\n[cell]b[/cell]\n[cell]c[/cell]\n[cell]d[/cell]\n[/table]\ne").text,
    ).toBe("a\nb\tc\nd\ne");
  });

  test("the narrowest width that keeps words whole counts markers and cells", () => {
    const text = "[ul]aa bbbb[/ul][table=2 padding=1][cell]cc c[cell]ddd ddd[/table]";
    const { minWidth } = markup(text);
    const layout = markup(text, minWidth);
    const words = layout.lines
      .map((l) => layout.text.slice(l.start, l.end))
      .join(" ")
      .split(" ");
    expect(words).toEqual(["aa", "bbbb", "cc", "c", "ddd", "ddd"]);
    expect(layout.width).toBeLessThanOrEqual(minWidth + 0.01);
  });
});

describe("whole words and digits", () => {
  test("the ellipsis can stand behind a whole word, and cuts a word only if no other fits", () => {
    const cut = (text: string) =>
      drawn(api.layout(text, style, 40, { maxLines: 1, overflow: "ellipsis-word" }));
    expect(cut("one two three")).toEqual(["one two…"]);
    expect(cut("one threefour")).toEqual(["one…"]);
    expect(cut("incomprehensible")).toEqual(["incompr…"]);
  });

  test("tabular numbers keep the width of a counter, whatever the font", () => {
    const uneven: GlyphSource = { ...glyphs, advance: (c) => (c === "1" ? 0.2 : 0.5) };
    const text = buildTestApp(
      createApp()
        .use(assetsPlugin)
        .use(textPlugin({ glyphs: uneven })),
    ).get(Text);
    const tabular = { ...style, tabularNumbers: true };
    expect(text.layout("11", style).width).toBe(4);
    expect(text.layout("11", tabular).width).toBe(text.layout("88", tabular).width);
    expect(text.layout("1", tabular).glyphs[0]?.shift).toBe(1.5);
  });

  test("hints are found by position", () => {
    const layout = api.layout('ab[hint="two words"]cd[/hint]', style, undefined, { markup: true });
    expect(hintAt(layout, 12, 5)).toBe("two words");
    expect(hintAt(layout, 2, 5)).toBeUndefined();
  });
});

describe("rich inline markup and reveal effects", () => {
  test("parses [icon] with optional size and color without colliding with [img]", () => {
    expect(parseMarkup("a[icon=sword]b[icon=shield size=20 color=#ff0]c")).toEqual([
      { text: "a" },
      { text: "\ufffc", icon: { name: "sword" } },
      { text: "b" },
      { text: "\ufffc", icon: { name: "shield", size: 20, color: 0xffff00 } },
      { text: "c" },
    ]);
    // Image tag remains separate from icon tag.
    const [imgSpan] = parseMarkup("[img=ui.png]");
    expect(imgSpan?.image?.path).toBe("ui.png");
    expect(imgSpan?.icon).toBeUndefined();

    // Malformed icon tags fall back to literal text safely.
    for (const invalid of [
      "[icon]",
      "[icon=]",
      "[icon=sword size=-4]",
      "[icon=sword color=invalid]",
      "[/icon]",
    ]) {
      expect(parseMarkup(invalid)).toEqual([{ text: invalid }]);
    }
  });

  test("lays out [icon] as inked atomic glyph participating in wrap, minWidth, alignment, and RTL", () => {
    const layout = api.layout("ab [icon=coin size=20] cd", style, 25, {
      markup: true,
      align: "center",
    });
    expect(linesOf(layout)).toEqual(["ab", "\ufffc", "cd"]);
    const iconGlyph = layout.glyphs.find((g) => g.run.icon !== undefined);
    expect(iconGlyph).toBeDefined();
    expect(iconGlyph?.inked).toBe(true);
    expect(iconGlyph?.advance).toBe(20);
    expect(iconGlyph?.run.icon).toEqual({ name: "coin", size: 20 });
    expect(layout.minWidth).toBe(20);
    // Line 2 has width 20 inside boxWidth 25, centered at x = 2.5.
    expect(layout.lines[1]?.x).toBe(2.5);
    // Default icon size matches run.size.
    const defaultIcon = api.layout("[icon=star]", style, undefined, { markup: true });
    expect(defaultIcon.width).toBe(10);
    expect(defaultIcon.glyphs[0]?.advance).toBe(10);
    // RTL ordering keeps the inline icon inside the Hebrew run.
    const rtl = api.layout("אב [icon=gem] ג", style, undefined, { markup: true });
    expect(shown(rtl)).toEqual(["ג \ufffc בא"]);
    expect(rtl.glyphs.find((g) => g.run.icon)?.rtl).toBe(true);
  });

  test("parses [key] and resolves prompts dynamically or falls back deterministically", () => {
    expect(parseMarkup("Press [key=jump fallback=Space]")).toEqual([
      { text: "Press " },
      { text: "Space", keyHint: { action: "jump", fallback: "Space" } },
    ]);
    expect(parseMarkup("[key=][key][/key]")).toEqual([{ text: "[key=][key][/key]" }]);

    // Without resolveKey, falls back to fallback ?? action.
    const noResolver = api.layout("[key=jump fallback=Space] or [key=dash]", style, undefined, {
      markup: true,
    });
    expect(noResolver.text).toBe("Space or dash");
    expect(noResolver.glyphs[0]?.run.keyHint).toEqual({
      action: "jump",
      fallback: "Space",
      label: "Space",
    });
    expect(noResolver.glyphs.at(-1)?.run.keyHint).toEqual({
      action: "dash",
      label: "dash",
    });

    // Dynamic resolver switching from keyboard text label to gamepad icon prompt.
    let device: "keyboard" | "gamepad" = "keyboard";
    const resolveKey: NonNullable<TextOptions["resolveKey"]> = (action) => {
      if (device === "keyboard") return action === "jump" ? "E" : "Shift";
      return { icon: "pad_a", width: 22, height: 18 };
    };

    const kbLayout = api.layout("Press [key=jump fallback=Space]", style, undefined, {
      markup: true,
      resolveKey,
    });
    expect(kbLayout.text).toBe("Press E");
    expect(kbLayout.width).toBe(35);
    expect(kbLayout.glyphs.at(-1)?.run.keyHint).toEqual({
      action: "jump",
      fallback: "Space",
      label: "E",
    });

    device = "gamepad";
    const padLayout = api.layout("Press [key=jump fallback=Space]", style, undefined, {
      markup: true,
      resolveKey,
    });
    expect(padLayout.text).toBe("Press \ufffc");
    expect(padLayout.width).toBe(52);
    const padGlyph = padLayout.glyphs.at(-1);
    expect(padGlyph?.advance).toBe(22);
    expect(padGlyph?.inked).toBe(true);
    expect(padGlyph?.run.keyHint).toEqual({
      action: "jump",
      fallback: "Space",
      icon: "pad_a",
      width: 22,
      height: 18,
    });
  });

  test("parses [gradient] stacks safely and samples gradient colors", () => {
    expect(
      parseMarkup(
        "[gradient=#ff0000,#0000ff]a[gradient=#00ff00,#ffffff dir=h]b[/gradient]c[/gradient]",
      ),
    ).toEqual([
      { text: "a", gradient: { from: 0xff0000, to: 0x0000ff, direction: "vertical" } },
      { text: "b", gradient: { from: 0x00ff00, to: 0xffffff, direction: "horizontal" } },
      { text: "c", gradient: { from: 0xff0000, to: 0x0000ff, direction: "vertical" } },
    ]);
    expect(parseMarkup("[gradient=red,blue direction=horizontal]x")).toEqual([
      { text: "x", gradient: { from: 0xff0000, to: 0x0000ff, direction: "horizontal" } },
    ]);
    // Malformed gradient inputs render as literal text without throwing.
    for (const invalid of [
      "[gradient=#f00]x",
      "[gradient=#nope,#00f]x",
      "[gradient=#f00,#00f,#0f0]x",
      "[gradient=#f00,#00f dir=diag]x",
    ]) {
      expect(parseMarkup(invalid)).toEqual([{ text: invalid }]);
    }

    const grad = { from: 0x000000, to: 0xff8040, direction: "horizontal" as const };
    expect(sampleGradientColor(grad, -0.5)).toBe(0x000000);
    expect(sampleGradientColor(grad, 0)).toBe(0x000000);
    expect(sampleGradientColor(grad, 0.5)).toBe(0x804020);
    expect(sampleGradientColor(grad, 1)).toBe(0xff8040);
    expect(sampleGradientColor(grad, 2)).toBe(0xff8040);

    const layout = api.layout("[gradient=#102030,#405060 dir=h]hi", style, undefined, {
      markup: true,
    });
    expect(layout.glyphs[0]?.run.gradient).toEqual({
      from: 0x102030,
      to: 0x405060,
      direction: "horizontal",
    });
  });

  test("per-glyph typewriter reveal supports none, fade, pop, and drop with exact rest pose", () => {
    const reset = (pose: GlyphPose) => {
      pose.x = 0;
      pose.y = 0;
      pose.rotation = 0;
      pose.scale = 1;
      pose.color = 0xffffff;
      pose.alpha = 1;
    };
    const pose: GlyphPose = { x: 0, y: 0, rotation: 0, scale: 1, color: 0xffffff, alpha: 1 };
    const evalPose = (effect: TypewriterRevealEffect, progress: number) => {
      reset(pose);
      applyTypewriterReveal(pose, progress, effect, 20);
      return { ...pose };
    };

    // "none": instant appear at progress >= 1.
    expect(evalPose("none", 0).alpha).toBe(0);
    expect(evalPose("none", 0.5).alpha).toBe(0);
    expect(evalPose("none", 1)).toMatchObject({ alpha: 1, scale: 1, y: 0 });

    // "fade": smooth alpha ramp 0 -> 1.
    expect(evalPose("fade", 0).alpha).toBe(0);
    expect(evalPose("fade", 0.5).alpha).toBeCloseTo(0.5, 5);
    expect(evalPose("fade", 1)).toMatchObject({ alpha: 1, scale: 1, y: 0 });

    // "pop": alpha fade + overshoot scale pulse settling to 1.0.
    const popStart = evalPose("pop", 0);
    const popMid = evalPose("pop", 0.5);
    const popEnd = evalPose("pop", 1.2);
    expect(popStart.alpha).toBe(0);
    expect(popStart.scale).toBeLessThan(1);
    expect(popMid.alpha).toBeGreaterThan(0);
    expect(popMid.alpha).toBeLessThan(1);
    expect(popMid.scale).toBeGreaterThan(1);
    expect(popEnd).toMatchObject({ alpha: 1, scale: 1, y: 0 });

    // "drop": alpha fade + negative Y offset easing to 0.
    const dropStart = evalPose("drop", 0);
    const dropMid = evalPose("drop", 0.5);
    const dropEnd = evalPose("drop", 1);
    expect(dropStart.alpha).toBe(0);
    expect(dropStart.y).toBeLessThan(0);
    expect(dropMid.alpha).toBeGreaterThan(0);
    expect(dropMid.alpha).toBeLessThan(1);
    expect(dropMid.y).toBeLessThan(0);
    expect(dropMid.y).toBeGreaterThan(dropStart.y);
    expect(dropEnd).toMatchObject({ alpha: 1, scale: 1, y: 0 });

    // Built-in BUILTIN_EFFECTS.reveal uses DEFAULT_REVEAL_DURATION (0.12s).
    expect(DEFAULT_REVEAL_DURATION).toBe(0.12);
    for (const [mode, expectedMidScaleSign, expectedMidYSign] of [
      [0, 0, 0],
      [1, 0, 0],
      [2, 1, 0],
      [3, 0, -1],
    ] as const) {
      reset(pose);
      BUILTIN_EFFECTS.reveal!(pose, { index: 0, size: 20, time: 0 }, { mode });
      expect(pose.alpha).toBe(0);

      reset(pose);
      BUILTIN_EFFECTS.reveal!(pose, { index: 0, size: 20, time: 0.06 }, { mode });
      expect(pose.alpha).toBe(mode === 0 ? 0 : 0.5);
      if (expectedMidScaleSign > 0) expect(pose.scale).toBeGreaterThan(1);
      if (expectedMidYSign < 0) expect(pose.y).toBeLessThan(0);

      reset(pose);
      BUILTIN_EFFECTS.reveal!(pose, { index: 0, size: 20, time: 0.12 }, { mode });
      expect(pose).toMatchObject({ alpha: 1, scale: 1, y: 0 });
    }

    // [reveal] markup tag attaches the built-in reveal effect.
    const revealLayout = api.layout("[reveal mode=2 revealDuration=0.2]hi", style, undefined, {
      markup: true,
    });
    expect(revealLayout.glyphs[0]?.run.effects).toHaveLength(1);
    reset(pose);
    revealLayout.glyphs[0]?.run.effects[0]?.apply(
      pose,
      { index: 0, size: 10, time: 0.1 },
      revealLayout.glyphs[0].run.effects[0].args,
    );
    expect(pose.alpha).toBeCloseTo(0.5, 5);
    expect(pose.scale).toBeGreaterThan(1);
  });

  test("rejects 7-digit hex colors, validates resolveKey geometry/empty icon, handles +Infinity reveal, and strips keyHint on mark glyphs", () => {
    // M4: 7-digit hex colors must fall back to literal text instead of throwing.
    for (const invalid of [
      "[gradient=#1234567,#0000ff]hi[/gradient]",
      "[icon=sword color=#1234567]",
      "[color=#1234567]hi[/color]",
    ]) {
      expect(parseMarkup(invalid)).toEqual([{ text: invalid }]);
    }

    // M5: empty icon falls back to label ?? fallback ?? action; invalid sizes throw with context.
    const emptyIcon = api.layout("[key=jump fallback=Space]", style, undefined, {
      markup: true,
      resolveKey: () => ({ icon: "" }),
    });
    expect(emptyIcon.text).toBe("Space");
    expect(emptyIcon.glyphs[0]?.run.keyHint).toEqual({
      action: "jump",
      fallback: "Space",
      label: "Space",
    });

    for (const bad of [
      { icon: "pad_a", width: 0 },
      { icon: "pad_a", width: -4 },
      { icon: "pad_a", width: Number.NaN },
      { icon: "pad_a", height: Number.POSITIVE_INFINITY },
    ]) {
      expect(() =>
        api.layout("[key=jump]", style, undefined, {
          markup: true,
          resolveKey: () => bad,
        }),
      ).toThrow(/\[text\] resolveKey\("jump"\)/);
    }

    // S1: +Infinity progress settles to exact rest pose.
    const pose: GlyphPose = { x: 0, y: 0, rotation: 0, scale: 1, color: 0xffffff, alpha: 1 };
    applyTypewriterReveal(pose, Number.POSITIVE_INFINITY, "fade", 20);
    expect(pose).toMatchObject({ alpha: 1, scale: 1, y: 0 });

    // S3: synthetic ellipsis and list bullet marks must not inherit run.keyHint.
    const ellipsized = api.layout("[key=jump fallback=SpaceBar]", style, 25, {
      markup: true,
      maxLines: 1,
      overflow: "ellipsis",
    });
    const ellipsisGlyph = ellipsized.glyphs.find((g) => g.mark);
    expect(ellipsisGlyph?.text).toBe("…");
    expect(ellipsisGlyph?.run.keyHint).toBeUndefined();

    const bulleted = api.layout("[ul][key=jump fallback=Space] to jump[/ul]", style, undefined, {
      markup: true,
    });
    const bulletGlyph = bulleted.glyphs.find((g) => g.mark);
    expect(bulletGlyph?.text).toBe("•");
    expect(bulletGlyph?.run.keyHint).toBeUndefined();
  });
});
