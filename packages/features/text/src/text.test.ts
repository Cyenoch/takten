import { describe, expect, test } from "bun:test";
import { Assets, assetsPlugin, type AssetsApi } from "@takten/assets";
import { buildApp, createApp, type App } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { headlessPlatform } from "@takten/platform/headless";
import { ComponentRegistry, compileScene, parseDocument, spawnScene } from "@takten/scene";
import { transformPlugin } from "@takten/transform";
import { authoring as transform } from "@takten/transform/authoring";
import { Effect } from "effect";

import {
  Text,
  Text2D,
  Typewriter,
  TypewriterFinished,
  fixedGlyphs,
  fontPath,
  getText,
  internText,
  pinText,
  setText,
  textPlugin,
  textString,
  type TextApi,
  type TextPluginOptions,
} from "./index";
import { authoring } from "./authoring";

const create = (options?: TextPluginOptions) =>
  buildTestApp(
    createApp({ rollback: true, deterministic: true, maxEntities: 64 })
      .use(assetsPlugin)
      .use(textPlugin(options)),
  );

describe("Text2D strings", () => {
  test("survive snapshot and restore, also into a World that never saw them", () => {
    const { world } = create();
    const e = world.spawn();
    world.add(e, Text2D);
    setText(world, e, "蛋蛋 says “hi” 👋");
    const snapshot = world.snapshot();
    const hash = world.stateHash();
    setText(world, e, "changed");
    expect(world.stateHash()).not.toBe(hash);

    world.restore(snapshot);
    expect(getText(world, e)).toBe("蛋蛋 says “hi” 👋");
    const other = create().world;
    other.restore(snapshot);
    expect(getText(other, e)).toBe("蛋蛋 says “hi” 👋");
    expect(other.stateHash()).toBe(hash);
  });

  test("the same steps after a rollback give the same hash", () => {
    const app = create({ stringBytes: 512 });
    const { world } = app;
    const e = world.spawn();
    world.add(e, Text2D);
    const run = (from: number) => {
      for (let i = from; i < from + 60; i++) {
        setText(world, e, `score ${i}`);
        app.step();
      }
      return world.stateHash();
    };
    run(0);
    const snapshot = world.snapshot();
    const first = run(60);
    world.restore(snapshot);
    expect(run(60)).toBe(first);
  });

  test("a handle from a discarded future is unknown after a restore, as on every other machine", () => {
    const { world } = create();
    const snapshot = world.snapshot();
    const handle = internText(world, "future");
    expect(textString(world, handle)).toBe("future");
    world.restore(snapshot);
    expect(() => textString(world, handle)).toThrow("no string has the handle");
  });

  test("handles do not depend on the order strings were added in", () => {
    const a = create().world;
    const b = create().world;
    internText(b, "other");
    expect(internText(a, "hello")).toBe(internText(b, "hello"));
  });

  test("unused strings make room; used, pinned and this step's strings stay", () => {
    const app = create({ stringBytes: 512 });
    const { world } = app;
    const e = world.spawn();
    world.add(e, Text2D);
    setText(world, e, "label");
    const pinned = pinText(world, "from a prefab");
    for (let i = 0; i < 200; i++) {
      app.step();
      const pending = internText(world, `damage ${i}`);
      internText(world, `other ${i}`);
      expect(textString(world, pending)).toBe(`damage ${i}`);
    }
    expect(getText(world, e)).toBe("label");
    expect(textString(world, pinned)).toBe("from a prefab");
  });

  test("Text.pin pins strings across steps, sweeps, and snapshots for asset resolution", () => {
    const app = create({ stringBytes: 512 });
    const text = app.get(Text);
    const handle = text.pin?.("xiaoshuiguai.cn");
    expect(handle).toBeDefined();
    for (let i = 0; i < 120; i++) {
      internText(app.world, `transient-${i}`);
      app.step();
    }
    expect(textString(app.world, handle!)).toBe("xiaoshuiguai.cn");
    const restored = create({ stringBytes: 512 }).world;
    restored.restore(app.world.snapshot());
    expect(textString(restored, handle!)).toBe("xiaoshuiguai.cn");
  });

  test("a table full of strings in use says which option to raise", () => {
    const { world } = create({ stringBytes: 64 });
    pinText(world, "01234567890123456789");
    expect(() => pinText(world, "one more")).toThrow("stringBytes");
  });
});

test("the text of a scene file is on its entity, also after a snapshot without the file", () => {
  const registry = new ComponentRegistry({ names: { layer: ["world", "ui"] } });
  registry.use(transform, authoring);
  const file = "sign.scene";
  const source = JSON.stringify({
    entities: {
      sign: {
        Transform2D: {},
        Text2D: { text: "小心 [b]boss[/b]", markup: true, align: "center", layer: "ui" },
      },
    },
  });
  const documents = new Map([[file, parseDocument(source, file, registry)]]);
  const build = () =>
    buildTestApp(
      createApp({ rollback: true, maxEntities: 64 })
        .use(assetsPlugin)
        .use(transformPlugin)
        .use(textPlugin()),
    );
  const { world } = build();
  const resolveAsset = (kind: string, path: string) =>
    kind === "string" ? pinText(world, path) : 0;
  const scene = compileScene(file, { documents, registry, resolveAsset });
  const sign = spawnScene(world, scene).entities.get("sign");
  if (sign === undefined) throw new Error("the sign was not spawned");
  const other = build().world;
  other.restore(world.snapshot());
  for (const w of [world, other]) {
    expect(getText(w, sign)).toBe("小心 [b]boss[/b]");
    expect(w.getField(sign, Text2D, "layer")).toBe(1);
  }
});

describe("Typewriter", () => {
  test("reveals at its speed, ignores markup, then reports once and shows everything", () => {
    const app = create();
    const { world } = app;
    const e = world.spawn();
    world.add(e, Text2D, { markup: true, visibleCharacters: 0 });
    world.add(e, Typewriter, { speed: 30 });
    setText(world, e, "[b]abc[/b][wave]d[/wave]");
    let finished = 0;
    app.onStepEvent(TypewriterFinished, (ev) => {
      expect(ev.entity).toBe(e);
      finished++;
    });
    app.stepN(6);
    expect(world.getField(e, Text2D, "visibleCharacters")).toBeCloseTo(3, 3);
    expect(finished).toBe(0);
    app.stepN(10);
    expect(finished).toBe(1);
    expect(world.getField(e, Text2D, "visibleCharacters")).toBe(-1);
    expect(world.getField(e, Typewriter, "playing")).toBe(false);
  });
});

const FNT = `info face="Pixel" size=10 bold=0
common lineHeight=12 base=9 scaleW=64 scaleH=64 pages=1 packed=0
page id=0 file="pixel_0.png"
chars count=2
char id=65 x=0 y=0 width=6 height=8 xoffset=0 yoffset=1 xadvance=7 page=0 chnl=15
char id=34 x=8 y=0 width=6 height=8 xoffset=0 yoffset=1 xadvance=4 page=0 chnl=15 letter="""
kernings count=1
kerning first=65 second=65 amount=-1
`;
const FNT_XML = `<?xml version="1.0"?>
<font>
  <info face="Pixel" size="-10"/>
  <common lineHeight="12" base="9" scaleW="64" scaleH="64" pages="1" packed="0"/>
  <pages>
    <page id="0" file="pixel_0.png"/>
  </pages>
  <chars count="1">
    <char id="65" x="0" y="0" width="6" height="8" xoffset="0" yoffset="1" xadvance="7" page="0" chnl="15"/>
  </chars>
  <kernings count="1">
    <kerning first="65" second="65" amount="-1"/>
  </kernings>
</font>`;

const FNT_JSON = JSON.stringify({
  info: { face: "Pixel", size: 10 },
  common: { lineHeight: 12, base: 9, scaleW: 64, scaleH: 64, pages: 2, packed: 0 },
  pages: ["pixel_0.png", "pixel_1.png"],
  chars: [
    { id: 65, x: 0, y: 0, width: 6, height: 8, xoffset: 0, yoffset: 1, xadvance: 7, page: 0 },
    { id: 66, x: 4, y: 2, width: 6, height: 8, xoffset: 0, yoffset: 1, xadvance: 8, page: 1 },
  ],
  kernings: [{ first: 65, second: 65, amount: -1 }],
  distanceField: { fieldType: "none", distanceRange: 0 },
});

describe("fonts", () => {
  const runWithFiles = <A, E>(
    files: Record<string, string>,
    body: (ctx: {
      readonly app: App;
      readonly assets: AssetsApi;
      readonly registered: Record<string, unknown>[];
      readonly text: TextApi;
    }) => Effect.Effect<A, E>,
  ) =>
    runTest(
      Effect.gen(function* () {
        const registered: Record<string, unknown>[] = [];
        const app = yield* buildApp(
          createApp({ rollback: true, deterministic: true, maxEntities: 64 })
            .layer(
              headlessPlatform({
                readFile: async (path) => {
                  const file = files[path];
                  if (file === undefined) throw new Error(`no file ${path}`);
                  return new TextEncoder().encode(file);
                },
                registerFont: async (_bytes, _family, path, descriptors) => {
                  registered.push({ path, ...descriptors });
                  return path === "a.ttf" ? "Host Name" : path;
                },
              }),
            )
            .use(assetsPlugin)
            .use(textPlugin({ glyphs: fixedGlyphs })),
        );
        const assets = app.get(Assets);
        assets.setLoader("texture", { load: (path) => Effect.succeed(path), unload: () => {} });
        return yield* body({ app, assets, registered, text: app.get(Text) });
      }),
    );

  for (const [form, source] of [
    ["text", FNT],
    ["XML", FNT_XML],
    ["JSON", FNT_JSON],
  ] as const) {
    test(`a bitmap font in ${form} form brings its sizes, kerning and pages`, async () => {
      await runWithFiles({ "fonts/pixel.fnt": source }, ({ assets, text }) =>
        Effect.gen(function* () {
          const style = { font: assets.asset("font", "fonts/pixel.fnt"), size: 20 };
          const before = text.version;
          // Laid out with the fallback while loading.
          expect(text.layout("AA", style).width).toBe(20);
          expect(text.layout("AA", style).glyphs[0]?.face.fallback).toBe("font-unavailable");
          yield* assets.whenLoaded();
          expect(text.version).toBeGreaterThan(before);
          const layout = text.layout("AA国", style);
          expect(layout.glyphs.map((g) => g.x)).toEqual([0, 12, 26]);
          // Characters it does not have come from the default font.
          expect(layout.glyphs.map((g) => g.face.kind)).toEqual(["bitmap", "bitmap", "outline"]);
          expect(layout.glyphs.map((g) => g.face.fallback)).toEqual([
            undefined,
            undefined,
            "missing-glyph",
          ]);
          const face = layout.glyphs[0]?.face;
          const page = face?.kind === "bitmap" ? face.font.pages[0] : undefined;
          expect(assets.nameOf(page ?? 0)).toBe("fonts/pixel_0.png");
        }),
      );
    });
  }

  test("a .json descriptor is a bitmap font, and its characters come from their own page", async () => {
    await runWithFiles({ "fonts/pixel.json": FNT_JSON }, ({ assets, text }) =>
      Effect.gen(function* () {
        const style = { font: assets.asset("font", "fonts/pixel.json"), size: 10 };
        yield* assets.whenLoaded();
        const face = text.layout("B", style).glyphs[0]?.face;
        if (face?.kind !== "bitmap") throw new Error("not drawn with the bitmap font");
        const glyph = face.font.glyphs.get("B");
        expect(glyph).toMatchObject({ x: 4, y: 2, advance: 8 });
        expect(assets.nameOf(face.font.pages[glyph?.page ?? 0] ?? 0)).toBe("fonts/pixel_1.png");
      }),
    );
  });

  test("a font file is used under the name the platform gave it", async () => {
    await runWithFiles({ "a.ttf": "" }, ({ assets, text }) =>
      Effect.gen(function* () {
        const style = { font: assets.asset("font", "a.ttf"), size: 20 };
        yield* assets.whenLoaded();
        const face = text.layout("a", style).glyphs[0]?.face;
        expect(face?.kind === "outline" && face.family).toStartWith('"Host Name", ');
      }),
    );
  });

  test("bold and italic text uses the files of its family, and imitates only what they lack", async () => {
    await runWithFiles(
      { "r.ttf": "", "b&w.ttf": "", "i.ttf": "" },
      ({ assets, text, registered }) =>
        Effect.gen(function* () {
          const font = assets.asset(
            "font",
            fontPath("r.ttf", { bold: "b&w.ttf", italic: "i.ttf" }),
          );
          const faceOf = (weight: "normal" | "bold", italic: boolean) => {
            const face = text.layout("a", { font, size: 20, weight, italic }).glyphs[0]?.face;
            if (face?.kind !== "outline") throw new Error("not a scalable font");
            return [face.family.split(", ")[0], face.bold, face.italic];
          };
          expect(faceOf("bold", false)[0]).toBe("system-ui");
          yield* assets.whenLoaded();
          expect(registered.sort((a, b) => String(a.path).localeCompare(String(b.path)))).toEqual([
            { path: "b&w.ttf", weight: "bold" },
            { path: "i.ttf", style: "italic" },
            { path: "r.ttf" },
          ]);
          expect(faceOf("normal", false)).toEqual(['"r.ttf"', false, false]);
          expect(faceOf("bold", false)).toEqual(['"b&w.ttf"', true, false]);
          expect(faceOf("normal", true)).toEqual(['"i.ttf"', false, true]);
          // The bold file, slanted by the browser.
          expect(faceOf("bold", true)).toEqual(['"b&w.ttf"', true, true]);
        }),
    );
  });

  test("a bitmap font can have bold characters of its own; the others stay regular", async () => {
    await runWithFiles({ "r.fnt": FNT, "b.json": FNT_JSON }, ({ assets, text }) =>
      Effect.gen(function* () {
        const style = {
          font: assets.asset("font", fontPath("r.fnt", { bold: "b.json" })),
          size: 10,
        };
        yield* assets.whenLoaded();
        const { glyphs } = text.layout('B"', { ...style, weight: "bold" });
        expect(glyphs.map((g) => g.advance)).toEqual([8, 4]);
      }),
    );
  });

  test("axes and features of a font file reach the host", async () => {
    await runWithFiles({ "v.ttf": "" }, ({ assets, registered }) =>
      Effect.gen(function* () {
        const options = { axes: { wght: 650, slnt: -7.5 }, features: { smcp: 1 } };
        assets.asset("font", fontPath("v.ttf", options));
        yield* assets.whenLoaded();
        expect(registered).toEqual([
          {
            path: "v.ttf",
            variationSettings: '"wght" 650, "slnt" -7.5',
            featureSettings: '"smcp" 1',
          },
        ]);
      }),
    );
  });

  test("pixel fonts are scaled without smoothing: by their file, or by the path", async () => {
    const filterOf = (source: string, filter?: "linear" | "nearest") =>
      runWithFiles({ "p.fnt": source }, ({ assets, text }) =>
        Effect.gen(function* () {
          const font = assets.asset("font", fontPath("p.fnt", filter ? { filter } : {}));
          yield* assets.whenLoaded();
          const face = text.layout("A", { font, size: 10 }).glyphs[0]?.face;
          return face?.kind === "bitmap" ? face.font.filter : "not a bitmap font";
        }),
      );
    const pixel = FNT.replace("bold=0", "smooth=0");
    expect(await filterOf(FNT)).toBeUndefined();
    expect(await filterOf(FNT, "nearest")).toBe("nearest");
    expect(await filterOf(pixel)).toBe("nearest");
    expect(await filterOf(pixel, "linear")).toBe("linear");
  });

  test("an option the font cannot have fails loading with its reason", async () => {
    const { error } = console;
    console.error = () => {};
    try {
      for (const [path, reason] of [
        ["r.ttf#weigth=bold", 'weigth=bold" is not a font option'],
        ["r.ttf#axes=wght:x", 'axes=wght:x" is not a font option'],
        [fontPath("r.fnt", { axes: { wght: 1 } }), "only font files have axes"],
        [fontPath("r.ttf", { filter: "nearest" }), "only bitmap fonts have a filter"],
        ["psdf.json", '"psdf" is not supported'],
      ] as const) {
        const psdf = FNT_JSON.replace('"none"', '"psdf"').replace(
          '"distanceRange":0',
          '"distanceRange":4',
        );
        await runWithFiles({ "r.ttf": "", "r.fnt": FNT, "psdf.json": psdf }, ({ assets }) =>
          Effect.gen(function* () {
            assets.asset("font", path);
            const failed = yield* Effect.flip(assets.whenLoaded());
            expect(failed.message).toContain(reason);
          }),
        );
      }
    } finally {
      console.error = error;
    }
  });

  test("a broken font fails loading with its path", async () => {
    const { error } = console;
    console.error = () => {};
    try {
      await runWithFiles({ "bad.fnt": "BMF\u0003" }, ({ assets }) =>
        Effect.gen(function* () {
          assets.asset("font", "bad.fnt");
          const failed = yield* Effect.flip(assets.whenLoaded());
          expect(failed.message).toContain("bad.fnt");
        }),
      );
    } finally {
      console.error = error;
    }
  });

  for (const [form, source] of [
    ["text", `${FNT}distanceField fieldType="mtsdf" distanceRange=6\n`],
    [
      "XML",
      FNT_XML.replace("</font>", '  <distanceField fieldType="mtsdf" distanceRange="6"/>\n</font>'),
    ],
    [
      "JSON",
      FNT_JSON.replace('"none"', '"mtsdf"').replace('"distanceRange":0', '"distanceRange":6'),
    ],
  ] as const) {
    test(`parses mtsdf distanceField metadata in ${form} BMFont form`, async () => {
      const file = form === "JSON" ? "fonts/ui.json" : "fonts/ui.fnt";
      await runWithFiles({ [file]: source }, ({ assets, text }) =>
        Effect.gen(function* () {
          const font = assets.asset("font", file);
          yield* assets.whenLoaded();
          const face = text.layout("A", { font, size: 20 }).glyphs[0]?.face;
          expect(face?.kind).toBe("bitmap");
          if (face?.kind !== "bitmap") throw new Error("expected bitmap face");
          expect(face.font.field).toEqual({ type: "mtsdf", range: 6 });
        }),
      );
    });
  }

  test("rejects malformed distanceField or distanceRange with file, field, and value context", async () => {
    const { error } = console;
    console.error = () => {};
    try {
      const badCases = [
        {
          file: "fonts/bad-empty.fnt",
          content: `${FNT}distanceField fieldType="mtsdf" distanceRange=""\n`,
          expectedField: "distanceField.distanceRange",
        },
        {
          file: "fonts/bad-zero.fnt",
          content: `${FNT}distanceField fieldType="mtsdf" distanceRange=0\n`,
          expectedField: "distanceField.distanceRange",
        },
        {
          file: "fonts/bad-neg.xml.fnt",
          content: FNT_XML.replace(
            "</font>",
            '  <distanceField fieldType="mtsdf" distanceRange="-4"/>\n</font>',
          ),
          expectedField: "distanceField.distanceRange",
        },
        {
          file: "fonts/bad-bool.json",
          content: FNT_JSON.replace('"none"', '"mtsdf"').replace(
            '"distanceRange":0',
            '"distanceRange":true',
          ),
          expectedField: "distanceField.distanceRange",
        },
        {
          file: "fonts/bad-missing.json",
          content: FNT_JSON.replace('"none"', '"mtsdf"').replace(',"distanceRange":0', ""),
          expectedField: "distanceField.distanceRange",
        },
        {
          file: "fonts/bad-shape.json",
          content: JSON.stringify({
            ...JSON.parse(FNT_JSON),
            distanceField: "mtsdf",
          }),
          expectedField: "distanceField",
        },
      ] as const;

      for (const { file, content, expectedField } of badCases) {
        await runWithFiles({ [file]: content }, ({ assets }) =>
          Effect.gen(function* () {
            assets.asset("font", file);
            const failed = yield* Effect.flip(assets.whenLoaded());
            expect(failed.message).toContain(file);
            expect(failed.message).toContain(expectedField);
          }),
        );
      }
    } finally {
      console.error = error;
    }
  });
});
