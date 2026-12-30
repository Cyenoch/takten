import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { FileChangedError, problemsOf } from "@takten/tools-host";
import { AsepriteFile, createPixels, TilesetFlags } from "aseprite-io";
import sharp from "sharp";

import { unlinkConfinedSymlink } from "../src/importFiles";
import { testProjects } from "./project";

setDefaultTimeout(60_000);

const newProject = testProjects();

type Rgba = readonly [number, number, number, number];
const RED: Rgba = [255, 0, 0, 255];
const GREEN: Rgba = [0, 255, 0, 255];
const BLUE: Rgba = [0, 0, 255, 255];
const GREY: Rgba = [128, 128, 128, 255];
const CLEAR: Rgba = [0, 0, 0, 0];

const SIZE = 4;
const filled = (color: Rgba, size = SIZE) =>
  createPixels(Array.from({ length: size * size }, () => color).flat(), size, size, "rgba");

/** One layer, and one frame per colour. */
function drawing(
  frames: readonly (readonly [Rgba, number])[],
  tags: readonly Parameters<AsepriteFile["addTag"]>[] = [],
): Uint8Array {
  const file = new AsepriteFile(SIZE, SIZE, "rgba");
  const layer = file.addLayer("body");
  for (const [color, ms] of frames) file.setCel(layer, file.addFrame(ms), filled(color));
  for (const tag of tags) file.addTag(...tag);
  return file.write();
}

const AUTHORING = `import { ComponentRegistry } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";

export const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(transform, sprite);
`;

async function project(
  name: string,
  files: Readonly<Record<string, string | Uint8Array>>,
  config = {},
) {
  const { build, generate, root } = await newProject(
    name,
    { use: "@takten/media/aseprite", config },
    { "src/authoring.ts": AUTHORING, ...files },
  );
  const asset = (path: string) => join(root, "assets", path);
  return {
    root,
    asset,
    /** What `dev`, `build`, `run`, `types` and the tests of a project start with. */
    generate: () => generate(),
    ownerInfo: (path: string) => build.ownerInfo(path),
    ownerOf: (path: string) => build.ownerOf(path),
    clip: (path: string) => Bun.file(asset(path)).json(),
    /** Like `clip`, without what the import keeps for itself. */
    async shown(path: string) {
      const { imported: _, ...doc } = await Bun.file(asset(path)).json();
      return doc;
    },
    async corner(path: string) {
      return [...(await sharp(asset(path)).ensureAlpha().raw().toBuffer()).subarray(0, 4)];
    },
  };
}

describe("a drawing", () => {
  test("becomes a picture per frame and a clip per tag, with the duration of every frame", async () => {
    const hero = drawing(
      [
        [RED, 100],
        [GREEN, 200],
        [BLUE, 50],
        [GREY, 100],
      ],
      [
        ["run", 0, 2],
        ["hit", 1, 2, "reverse", 1],
        ["sway", 0, 2, "ping-pong"],
        ["nod", 0, 2, "ping-pong", 2],
      ],
    );
    const { generate, shown, corner } = await project("frames", {
      "art/units/hero.aseprite": hero,
    });
    const { animations } = await generate();
    const folder = "units/hero.aseprite";
    expect(await corner(`${folder}/run/1.png`)).toEqual([...GREEN]);
    // No tag has the last frame.
    expect(await corner(`${folder}/3.png`)).toEqual([...GREY]);
    const picture = (i: number) => `${folder}/run/${i}.png`;
    const shows = (keys: object) => ({ tracks: { "Sprite.texture": { keys } } });
    expect(await shown(`${folder}/run.clip.json`)).toEqual({
      length: 0.35,
      loop: "loop",
      ...shows({ 0: picture(0), 0.1: picture(1), 0.3: picture(2) }),
    });
    // Tags that share frames share their pictures.
    expect(await shown(`${folder}/hit.clip.json`)).toEqual({
      length: 0.25,
      ...shows({ 0: picture(2), 0.05: picture(1) }),
    });
    // Aseprite shows the frames at which it turns once.
    expect(await shown(`${folder}/sway.clip.json`)).toEqual({
      length: 0.55,
      loop: "loop",
      ...shows({ 0: picture(0), 0.1: picture(1), 0.3: picture(2), 0.35: picture(1) }),
    });
    expect(await shown(`${folder}/nod.clip.json`)).toEqual({
      length: 0.65,
      ...shows({
        0: picture(0),
        0.1: picture(1),
        0.3: picture(2),
        0.35: picture(1),
        0.55: picture(0),
      }),
    });
    // The engine accepts them.
    expect([...animations.keys()]).toContain(`${folder}/nod.clip.json`);
  });

  test("with separate layers has pictures and a track for each, in a group too", async () => {
    const file = new AsepriteFile(SIZE, SIZE, "rgba");
    const body = file.addLayer("body");
    const arm = file.addGroup("arm");
    const sleeve = file.addLayer("sleeve", { parent: arm });
    file.addLayer("notes", { visible: false });
    for (const color of [RED, GREEN]) {
      const frame = file.addFrame(100);
      file.setCel(body, frame, filled(color));
      file.setCel(sleeve, frame, filled(BLUE));
    }
    const { generate, clip, corner } = await project(
      "separate",
      { "art/hero.aseprite": file.write() },
      { separate: ["hero.*"] },
    );
    await generate();
    expect(await corner("hero.aseprite/body/1.png")).toEqual([...GREEN]);
    expect(await corner("hero.aseprite/arm/1.png")).toEqual([...BLUE]);
    // Without tags, the file is one animation.
    const { tracks } = await clip("hero.aseprite/hero.clip.json");
    expect(tracks).toEqual({
      "body:Sprite.texture": {
        keys: { 0: "hero.aseprite/body/0.png", 0.1: "hero.aseprite/body/1.png" },
      },
      "arm:Sprite.texture": {
        keys: { 0: "hero.aseprite/arm/0.png", 0.1: "hero.aseprite/arm/1.png" },
      },
    });
  });

  test("tells the game where its slices are", async () => {
    const file = AsepriteFile.read(
      drawing([
        [RED, 100],
        [GREEN, 100],
        [BLUE, 100],
      ]),
    );
    const key = { x: 1, y: 0, width: 3, height: 4 };
    const ninePatch = { centerX: 1, centerY: 1, centerWidth: 1, centerHeight: 2 };
    file.addSlice({
      name: "panel",
      hasNinePatch: true,
      hasPivot: true,
      keys: [{ ...key, frame: 0, ninePatch, pivot: { x: 1, y: 3 } }],
    });
    file.addSlice({
      name: "hitbox",
      hasNinePatch: false,
      hasPivot: false,
      keys: [
        { ...key, frame: 1 },
        { ...key, frame: 2, width: 0, height: 0 },
      ],
    });
    const { generate, root } = await project("slices", { "art/box.aseprite": file.write() });
    await generate();
    const { slices } = await import(join(root, ".takten/aseprite.ts"));
    expect(slices["box.aseprite"].panel["box.aseprite/2.png"]).toEqual({
      ...key,
      borders: { left: 1, top: 1, right: 1, bottom: 1 },
      pivot: { x: 2, y: 3 },
    });
    expect(slices["box.aseprite"].hitbox).toEqual({ "box.aseprite/1.png": key });
  });
});

describe("the picture of a frame", () => {
  const cornerOf = async (name: string, file: AsepriteFile) => {
    const { generate, corner } = await project(name, { "art/a.aseprite": file.write() });
    await generate();
    return corner("a.aseprite/0.png");
  };

  test("has the visible layers with their opacity, blend mode and order", async () => {
    const file = new AsepriteFile(SIZE, SIZE, "rgba");
    const below = file.addLayer("below");
    const shade = file.addLayer("shade", { blendMode: "multiply" });
    const top = file.addLayer("top", { opacity: 128 });
    const raised = file.addLayer("raised");
    const hidden = file.addGroup("hidden", { visible: false });
    const inside = file.addLayer("inside", { parent: hidden });
    const frame = file.addFrame();
    file.setCel(below, frame, filled([200, 100, 50, 255]));
    file.setCel(shade, frame, filled(GREY));
    file.setCel(top, frame, filled(BLUE));
    // Lies under everything in this frame, although its layer is above.
    file.setCel(raised, frame, filled(GREEN), { zIndex: -4 });
    file.setCel(inside, frame, filled(RED));
    // 200, 100, 50 times 128/255 is 100, 50, 25; then half of blue.
    expect(await cornerOf("blend", file)).toEqual([50, 25, 140, 255]);
  });

  test("of an indexed file has the colours of the palette, and its transparent colour", async () => {
    const file = new AsepriteFile(2, 1, "indexed");
    file.setPalette([RED, GREEN].map(([r, g, b, a]) => ({ r, g, b, a })));
    file.setTransparentIndex(0);
    const layer = file.addLayer("body");
    const frame = file.addFrame();
    file.setCel(layer, frame, createPixels([0, 1], 2, 1, "indexed"));
    const { generate, asset } = await project("indexed", { "art/a.aseprite": file.write() });
    await generate();
    const pixels = await sharp(asset("a.aseprite/0.png")).ensureAlpha().raw().toBuffer();
    expect([...pixels]).toEqual([...CLEAR, ...GREEN]);
  });

  test("has linked cels, and tiles with their flips", async () => {
    const file = new AsepriteFile(2, 2, "rgba");
    file.addTileset({
      id: 0,
      flags: TilesetFlags.EmbeddedTiles | TilesetFlags.EmptyTileIsZero,
      name: "tiles",
      tileCount: 2,
      tileWidth: 2,
      tileHeight: 2,
      baseIndex: 1,
      data: {
        type: "embedded",
        pixels: new Uint8Array([CLEAR, CLEAR, CLEAR, CLEAR, RED, GREEN, BLUE, GREY].flat()),
      },
      tileUserData: [undefined, undefined],
    });
    const ground = file.addTilemapLayer("ground", 0);
    const [plain, flipped, turned] = [file.addFrame(), file.addFrame(), file.addFrame()];
    file.setTilemapCel(ground, plain, [1], 1, 1);
    file.setTilemapCel(ground, flipped, [(1 | 0x20000000) >>> 0], 1, 1);
    file.setTilemapCel(ground, turned, [(1 | 0x80000000) >>> 0], 1, 1);
    const link = file.addFrame();
    file.setLinkedCel(ground, link, flipped);
    const { generate, asset } = await project("tiles", { "art/a.aseprite": file.write() });
    await generate();
    const pixels = async (i: number) => [
      ...(await sharp(asset(`a.aseprite/${i}.png`))
        .ensureAlpha()
        .raw()
        .toBuffer()),
    ];
    expect(await pixels(plain)).toEqual([RED, GREEN, BLUE, GREY].flat());
    expect(await pixels(flipped)).toEqual([GREEN, RED, GREY, BLUE].flat());
    expect(await pixels(turned)).toEqual([RED, BLUE, GREEN, GREY].flat());
    expect(await pixels(link)).toEqual(await pixels(flipped));
  });

  test("is refused if a blend mode is missing, with the file and the layer", async () => {
    const file = new AsepriteFile(SIZE, SIZE, "rgba");
    file.setCel(file.addLayer("base"), file.addFrame(), filled(RED));
    file.setCel(file.addLayer("tint", { blendMode: "luminosity" }), 0, filled(RED));
    const { generate, asset } = await project("no-blend", { "art/a.aseprite": file.write() });
    await expect(generate()).rejects.toThrow(/art\/a\.aseprite: layer "tint".*"luminosity"/);
    expect(existsSync(asset("a.aseprite"))).toBe(false);
  });
});

describe("a new import", () => {
  const RUN = "hero.aseprite/run.clip.json";
  const FRAMES = [
    [RED, 100],
    [GREEN, 100],
    [BLUE, 100],
  ] as const;

  /** A project with the clip `run`, to which somebody added a sound on the second frame and one at the end. */
  async function edited(name: string) {
    const made = await project(name, { "art/hero.aseprite": drawing(FRAMES, [["run", 0, 2]]) });
    await made.generate();
    const sounds = { step: { keys: { 0.1: "step.mp3", 0.12: "cloth.mp3", 0.3: "end.mp3" } } };
    const doc = { ...(await made.clip(RUN)), sounds, fadeFrom: { idle: 0.2 } };
    await Bun.write(made.asset(RUN), JSON.stringify(doc));
    const redraw = (bytes: Uint8Array) => Bun.write(join(made.root, "art/hero.aseprite"), bytes);
    return { ...made, redraw, sounds: async () => (await made.clip(RUN)).sounds.step.keys };
  }

  test("keeps what was added on the same drawing when frames are inserted and durations change", async () => {
    const { generate, redraw, clip, sounds } = await edited("keep");
    await redraw(
      drawing(
        [
          [RED, 200],
          [GREY, 50],
          [GREEN, 100],
          [BLUE, 100],
        ],
        [["run", 0, 3]],
      ),
    );
    await generate();
    const doc = await clip(RUN);
    expect([doc.length, doc.fadeFrom]).toEqual([0.45, { idle: 0.2 }]);
    expect(Object.keys(doc.tracks["Sprite.texture"].keys)).toEqual(["0", "0.2", "0.25", "0.35"]);
    expect(await sounds()).toEqual({ 0.25: "step.mp3", 0.27: "cloth.mp3", 0.45: "end.mp3" });
  });

  test("a tagged slice bound to an event follows frame timing across layer reorder and blocks deletion", async () => {
    const source = "art/hero.aseprite";
    const art = (order: string[], duration: number, removed = false) => {
      const file = new AsepriteFile(SIZE, SIZE, "rgba");
      file.addFrame(duration);
      file.addFrame(100);
      for (const name of order) {
        const layer = file.addLayer(name);
        file.setCel(layer, 0, filled(name === "hat" ? RED : GREEN));
        file.setCel(layer, 1, filled(BLUE));
      }
      file.addTag("run", 0, 1);
      if (!removed)
        file.addSlice({
          name: "hand",
          hasNinePatch: false,
          hasPivot: true,
          keys: [{ frame: 0, x: 1, y: 1, width: 2, height: 2, pivot: { x: 1, y: 1 } }],
        });
      return file.write();
    };
    const game = await project(
      "slice-event",
      { [source]: art(["hat", "body"], 100) },
      { separate: ["*"] },
    );
    await game.generate();
    const ref = "hero.aseprite/body/run/1.png#slice=hand";
    const doc = await game.clip(RUN);
    await Bun.write(
      game.asset(RUN),
      JSON.stringify({ ...doc, markers: { contact: { keys: { "0.1": ref } } } }),
    );
    await Bun.write(join(game.root, source), art(["body", "hat"], 220));
    await game.generate();
    const before = await Bun.file(game.asset(RUN)).text();
    expect(JSON.parse(before)).toMatchObject({
      length: 0.32,
      markers: { contact: { keys: { "0.22": ref } } },
    });
    const { slices } = await import(join(game.root, ".takten/aseprite.ts"));
    expect(slices["hero.aseprite"].hand["hero.aseprite/body/run/1.png"].pivot).toEqual({
      x: 2,
      y: 2,
    });
    await Bun.write(join(game.root, source), art(["body", "hat"], 240, true));
    await expect(game.generate()).rejects.toThrow(/contact.*slice=hand/);
    expect(await Bun.file(game.asset(RUN)).text()).toBe(before);
  });

  test("inserted frame moves both slice path and event time and a deleted target fails before writing", async () => {
    const art = (insert: boolean, drop = false) => {
      const file = new AsepriteFile(SIZE, SIZE, "rgba"),
        layer = file.addLayer("body");
      for (const color of insert ? [RED, GREEN, BLUE] : [RED, BLUE])
        file.setCel(layer, file.addFrame(100), filled(color));
      file.addTag("run", 0, insert ? 2 : 1);
      file.addSlice({
        name: "hand",
        hasNinePatch: false,
        hasPivot: false,
        keys: [
          { frame: 0, x: 0, y: 0, width: 2, height: 2 },
          ...(drop ? [{ frame: 2, x: 0, y: 0, width: 0, height: 0 }] : []),
        ],
      });
      return file.write();
    };
    const source = "art/hero.aseprite";
    const game = await project("slice-insertion", { [source]: art(false) });
    await game.generate();
    const before = {
      ...(await game.clip(RUN)),
      markers: { contact: { keys: { 0.1: "hero.aseprite/run/1.png#slice=hand" } } },
    };
    await Bun.write(game.asset(RUN), JSON.stringify(before));
    await Bun.write(join(game.root, source), art(true, true));
    await expect(game.generate()).rejects.toThrow(/contact.*2.png#slice=hand/);
    expect(await game.clip(RUN)).toEqual(before);
    await Bun.write(join(game.root, source), art(true));
    await game.generate();
    expect((await game.clip(RUN)).markers.contact.keys).toEqual({
      0.2: "hero.aseprite/run/2.png#slice=hand",
    });
  });

  test.each(["forward", "ping-pong"] as const)(
    "slice keys follow each source frame and pass of a repeated %s tag",
    async (direction) => {
      const source = "art/hero.aseprite";
      const art = (colors: readonly Rgba[], repeat = 2) => {
        const file = new AsepriteFile(SIZE, SIZE, "rgba");
        const layer = file.addLayer("body");
        for (const color of colors) file.setCel(layer, file.addFrame(100), filled(color));
        file.addTag("run", 0, colors.length - 1, direction, repeat);
        file.addSlice({
          name: "hand",
          hasNinePatch: false,
          hasPivot: false,
          keys: [{ frame: 0, x: 0, y: 0, width: 2, height: 2 }],
        });
        return file.write();
      };
      const game = await project("passes-" + direction, { [source]: art([RED, BLUE]) });
      await game.generate();
      const ref = (n: number) => "hero.aseprite/run/" + n + ".png#slice=hand";
      const keys =
        direction === "forward" ? { 0.1: ref(1), 0.3: ref(1) } : { 0.1: ref(1), 0.2: ref(0) };
      await Bun.write(
        game.asset(RUN),
        JSON.stringify({ ...(await game.clip(RUN)), markers: { contact: { keys } } }),
      );
      await Bun.write(join(game.root, source), art([RED, GREEN, BLUE]));
      await game.generate();
      expect((await game.clip(RUN)).markers.contact.keys).toEqual(
        direction === "forward" ? { 0.2: ref(2), 0.5: ref(2) } : { 0.2: ref(2), 0.4: ref(0) },
      );
      const before = await Bun.file(game.asset(RUN)).text();
      await Bun.write(join(game.root, source), art([RED, GREEN, BLUE], 1));
      await expect(game.generate()).rejects.toThrow(/contact.*pass/);
      expect(await Bun.file(game.asset(RUN)).text()).toBe(before);
      await Bun.write(join(game.root, source), art([RED, GREEN, BLUE, BLUE]));
      await expect(game.generate()).rejects.toThrow(/contact.*ambiguous/);
      expect(await Bun.file(game.asset(RUN)).text()).toBe(before);
    },
  );

  test("keeps tracks that somebody added, also with pictures of the same drawing", async () => {
    const { generate, redraw, clip, asset } = await edited("ghost");
    const doc = await clip(RUN);
    const ghost = { keys: { 0.1: "hero.aseprite/run/0.png", 0.2: "hero.aseprite/run/1.png" } };
    const tracks = {
      ...doc.tracks,
      "Ghost:Sprite.texture": ghost,
      // Called like the tag, so it looks like the track of a layer.
      "run:Sprite.texture": ghost,
    };
    await Bun.write(asset(RUN), JSON.stringify({ ...doc, tracks }));
    await redraw(drawing([[GREY, 50], ...FRAMES], [["run", 0, 3]]));
    await generate();
    const next = (await clip(RUN)).tracks;
    expect(Object.keys(next["Sprite.texture"].keys)).toHaveLength(4);
    // On the frames that they were on.
    const moved = { 0.15: ghost.keys[0.1], 0.25: ghost.keys[0.2] };
    expect(next["Ghost:Sprite.texture"].keys).toEqual(moved);
    expect(next["run:Sprite.texture"].keys).toEqual(moved);

    // Not a valid clip, but somebody is working on it.
    const unfinished = { ...next, "Later:Sprite.texture": { keys: {} } };
    await Bun.write(asset(RUN), JSON.stringify({ ...doc, tracks: unfinished }));
    await expect(generate()).rejects.toThrow("Later:Sprite.texture");
    expect((await clip(RUN)).tracks["Later:Sprite.texture"]).toEqual({ keys: {} });
  });

  /** Layers that are red and then green. */
  const layered = (...names: readonly string[]) => {
    const file = new AsepriteFile(SIZE, SIZE, "rgba");
    file.addFrame(100);
    file.addFrame(100);
    for (const name of names) {
      const layer = file.addLayer(name);
      file.setCel(layer, 0, filled(RED));
      file.setCel(layer, 1, filled(GREEN));
    }
    return file.write();
  };
  const files = (dir: string) =>
    Object.fromEntries(
      readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .map((file) => [file, readFileSync(file, "base64")]),
    );

  test.each<[string, boolean, string, object, readonly string[], boolean, string]>([
    ["a layer gets its name", true, "hat:Sprite.texture", { 0.15: "cap.png" }, ["hat"], true, ""],
    ["layers become separate", false, "body:Sprite.texture", { 0.15: "cap.png" }, [], true, ""],
    ["layers become one picture", true, "Sprite.texture", { 0.05: "cap.png" }, [], false, ""],
    [
      "its picture is gone",
      false,
      "a:Sprite.texture",
      { 0.1: "a.aseprite/0.png" },
      [],
      true,
      "a.aseprite/0.png",
    ],
  ])(
    "is refused, and changes nothing, if a track was added and %s",
    async (name, before, track, keys, more, after, reason) => {
      const config = (separate: boolean) => (separate ? { separate: ["*"] } : {});
      const source = { "art/a.aseprite": layered("body") };
      const made = await project(name.replaceAll(" ", "-"), source, config(before));
      await made.generate();
      const file = made.asset("a.aseprite/a.clip.json");
      const doc = await Bun.file(file).json();
      await Bun.write(
        file,
        JSON.stringify({ ...doc, tracks: { ...doc.tracks, [track]: { keys } } }),
      );
      const all = files(made.asset(""));
      const next = await project(
        name.replaceAll(" ", "-"),
        { "art/a.aseprite": layered("body", ...more) },
        config(after),
      );
      await expect(next.generate()).rejects.toThrow(track);
      await expect(next.generate()).rejects.toThrow(reason);
      expect(files(made.asset(""))).toEqual(all);
    },
  );

  test.each<[string, (track: { keys: object }) => object | undefined]>([
    ["shows another picture", ({ keys }) => ({ keys: { ...keys, 0.1: "other.png" } })],
    ["is empty", () => ({ keys: {} })],
    ["is gone", () => undefined],
  ])("keeps additions on their frames if the imported track %s", async (name, change) => {
    const { generate, redraw, clip, asset, sounds } = await edited(name.replaceAll(" ", "-"));
    const doc = await clip(RUN);
    const tracks = {
      "Sprite.texture": change(doc.tracks["Sprite.texture"]),
      // Looks like the track of a layer, with pictures in a folder like that of the layer.
      "run:Sprite.texture": { keys: { 0.1: "hero.aseprite/run/0.png" } },
    };
    await Bun.write(asset(RUN), JSON.stringify({ ...doc, tracks }));
    await redraw(drawing([[GREY, 50], ...FRAMES], [["run", 0, 3]]));
    await generate();
    const next = (await clip(RUN)).tracks;
    expect(next["run:Sprite.texture"].keys).toEqual({ 0.15: "hero.aseprite/run/0.png" });
    expect(Object.keys(next["Sprite.texture"].keys)).toEqual(["0", "0.05", "0.15", "0.25"]);
    expect(Object.keys(await sounds())).toEqual(["0.15", "0.17", "0.35"]);
  });

  test("finds the frames of an older clip, and without its pictures", async () => {
    const { generate, redraw, asset, sounds } = await edited("older");
    const older = readFileSync(asset(RUN), "utf8");
    await redraw(drawing([[GREY, 50], ...FRAMES], [["run", 0, 3]]));
    const expected = { 0.15: "step.mp3", 0.17: "cloth.mp3", 0.35: "end.mp3" };
    // A checkout: the pictures are not in the repository, and a colleague has changed the drawing.
    await rm(asset("hero.aseprite/run"), { recursive: true });
    await generate();
    expect(await sounds()).toEqual(expected);
    // An editor that still had the clip of before the import saves it.
    await Bun.write(asset(RUN), older);
    await generate();
    expect(await sounds()).toEqual(expected);
  });

  test("is refused if a drawing with additions has another name, until they go with it", async () => {
    const { generate, root, asset, sounds } = await edited("moved");
    const all = files(asset(""));
    renameSync(join(root, "art/hero.aseprite"), join(root, "art/knight.aseprite"));
    await expect(generate()).rejects.toThrow(/run\.clip\.json: there is no drawing hero\.aseprite/);
    expect(files(asset(""))).toEqual(all);
    renameSync(asset("hero.aseprite"), asset("knight.aseprite"));
    await generate();
    renameSync(asset("knight.aseprite"), asset("hero.aseprite"));
    expect(Object.values(await sounds())).toEqual(["step.mp3", "cloth.mp3", "end.mp3"]);
  });

  test("is refused if an addition still shows a picture under the old name of the drawing", async () => {
    const { generate, root, asset, clip } = await edited("old-name");
    const doc = await clip(RUN);
    const show = (path: string, drawing: string) => {
      const ghost = { keys: { 0.1: `${drawing}/run/0.png` } };
      const tracks = { ...doc.tracks, "Ghost:Sprite.texture": ghost };
      return Bun.write(asset(path), JSON.stringify({ ...doc, tracks }));
    };
    await show(RUN, "hero.aseprite");
    renameSync(join(root, "art/hero.aseprite"), join(root, "art/knight.aseprite"));
    renameSync(asset("hero.aseprite"), asset("knight.aseprite"));
    const all = files(asset(""));
    const error = await generate().then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(problemsOf(error)).toEqual([
      expect.objectContaining({
        file: "assets/knight.aseprite/run.clip.json",
        path: "/tracks/Ghost:Sprite.texture/keys/0.1",
        message: expect.stringContaining("hero.aseprite/run/0.png"),
      }),
    ]);
    expect(files(asset(""))).toEqual(all);
    await show("knight.aseprite/run.clip.json", "knight.aseprite");
    await generate();
  });

  test("leaves a track to the person who added it, also if a new layer makes an equal one", async () => {
    const make = (...names: readonly string[]) =>
      project("equal", { "art/a.aseprite": layered(...names) }, { separate: ["*"] });
    const path = "a.aseprite/a.clip.json";
    const { generate, clip, asset } = await make("body");
    await generate();
    const doc = await clip(path);
    const hat = { keys: { 0: "a.aseprite/hat/0.png", 0.1: "a.aseprite/hat/1.png" } };
    await Bun.write(
      asset(path),
      JSON.stringify({ ...doc, tracks: { ...doc.tracks, "hat:Sprite.texture": hat } }),
    );
    await (await make("body", "hat")).generate();
    expect(Object.keys((await clip(path)).imported.tracks)).toEqual(["body:Sprite.texture"]);
    // The layer goes, but nobody takes the track along without a word.
    await expect((await make("body")).generate()).rejects.toThrow("a.aseprite/hat/0.png");
    expect((await clip(path)).tracks["hat:Sprite.texture"]).toEqual(hat);
  });

  test("a stopped publication restores clip bindings and binary frames before the next preview", async () => {
    const { root, asset, generate, redraw } = await edited("aborted-publication");
    const frame = "hero.aseprite/run/0.png";
    const before = [RUN, frame].map((path) => readFileSync(asset(path)));
    const script = join(import.meta.dir, "../src/publish.ts");
    const interrupted = Bun.spawnSync([
      process.execPath,
      "-e",
      [
        "import {publishImport} from " + JSON.stringify(script) + ";",
        "const root=" + JSON.stringify(root) + ";",
        "const outputs=await Promise.all(" +
          JSON.stringify([RUN, frame]) +
          '.map(async name=>({path:"assets/"+name,before:await Bun.file(root+"/assets/"+name).bytes(),after:"interrupted"})));',
        'await publishImport({root,journal:"aseprite-recovery.json",accepts:()=>true},outputs,()=>{if(Bun.file(root+"/"+outputs[0].path).size===11)process.exit(42)});',
      ].join("\n"),
    ]);
    expect(interrupted.exitCode).toBe(42);
    expect(readFileSync(asset(frame), "utf8")).toBe("interrupted");
    await redraw(Uint8Array.of(0));
    await expect(generate()).rejects.toThrow(/hero.aseprite/);
    expect([RUN, frame].map((path) => readFileSync(asset(path)))).toEqual(before);
    expect(existsSync(join(root, ".takten/aseprite-recovery.json"))).toBeFalse();
    await redraw(drawing(FRAMES, [["other", 0, 2]]));
    await expect(generate()).rejects.toThrow(/no tag.*run/);
    expect([RUN, frame].map((path) => readFileSync(asset(path)))).toEqual(before);
  });

  test("writes nothing if one of its pictures is read-only", async () => {
    const { generate, redraw, asset } = await edited("read-only");
    await generate();
    chmodSync(asset("hero.aseprite/run/0.png"), 0o444);
    // One that is right already is no problem.
    await generate();
    const all = files(asset(""));
    await redraw(drawing([[GREY, 50], ...FRAMES], [["run", 0, 3]]));
    await expect(generate()).rejects.toThrow("run/0.png is read-only");
    expect(files(asset(""))).toEqual(all);
  });

  test("removes a clip that is a link when its tag is gone, and leaves what it leads to", async () => {
    const { generate, redraw, asset, root } = await edited("link");
    const shared = join(root, "run.json");
    const { sounds: _, fadeFrom: _fade, ...doc } = await Bun.file(asset(RUN)).json();
    const sharedText = JSON.stringify(doc);
    await rm(asset(RUN));
    await Bun.write(shared, sharedText);
    symlinkSync(shared, asset(RUN));
    await redraw(drawing(FRAMES, [["walk", 0, 2]]));
    await generate();
    expect(lstatSync(asset(RUN), { throwIfNoEntry: false })).toBeUndefined();
    expect(existsSync(shared)).toBe(true);
    expect(readFileSync(shared, "utf8")).toBe(sharedText);
  });

  test("keeps a clip that is a link when it has additions, and rejects unlinking outside assets", async () => {
    const { generate, redraw, asset, root } = await edited("link-additions");
    const shared = join(root, "run-with-additions.json");
    const sharedText = readFileSync(asset(RUN), "utf8");
    await rm(asset(RUN));
    await Bun.write(shared, sharedText);
    symlinkSync(shared, asset(RUN));
    await redraw(drawing(FRAMES, [["walk", 0, 2]]));
    await expect(generate()).rejects.toThrow(
      /run\.clip\.json: art\/hero\.aseprite has no tag "run"/,
    );
    expect(lstatSync(asset(RUN)).isSymbolicLink()).toBe(true);
    expect(readFileSync(shared, "utf8")).toBe(sharedText);

    const outsideLink = join(root, "outside.clip.json");
    symlinkSync(shared, outsideLink);
    expect(() => unlinkConfinedSymlink(asset(""), outsideLink, shared)).toThrow(/outside/);
    expect(lstatSync(outsideLink).isSymbolicLink()).toBe(true);

    const outsideDir = join(root, "outside-dir");
    const nestedTarget = join(outsideDir, "escaped.clip.json");
    await Bun.write(nestedTarget, sharedText);
    const parentLink = asset("escape-dir");
    symlinkSync(outsideDir, parentLink);
    const viaParentLink = join(parentLink, "link.clip.json");
    symlinkSync(shared, viaParentLink);
    expect(() => unlinkConfinedSymlink(asset(""), viaParentLink, shared)).toThrow(
      /symlinked or non-directory ancestor/,
    );
    expect(lstatSync(viaParentLink).isSymbolicLink()).toBe(true);

    const regular = asset("hero.aseprite/regular.clip.json");
    await Bun.write(regular, sharedText);
    expect(() => unlinkConfinedSymlink(asset(""), regular, shared)).toThrow(FileChangedError);
    expect(readFileSync(regular, "utf8")).toBe(sharedText);

    expect(() => unlinkConfinedSymlink(asset(""), asset(RUN), `${shared}.other`)).toThrow(
      FileChangedError,
    );
    expect(lstatSync(asset(RUN)).isSymbolicLink()).toBe(true);

    // Dangling symlink inside assets is unlinked directly without following target.
    const dangling = asset("hero.aseprite/dangling.clip.json");
    const missingTarget = join(root, "does-not-exist.json");
    symlinkSync(missingTarget, dangling);
    unlinkConfinedSymlink(asset(""), dangling, missingTarget);
    expect(lstatSync(dangling, { throwIfNoEntry: false })).toBeUndefined();

    // Symlink pointing to an outside directory unlinks only the leaf symlink; directory & files stay intact.
    const externalDir = join(root, "external-dir");
    const keepFile = join(externalDir, "keep.txt");
    await Bun.write(keepFile, "precious");
    const dirSymlink = asset("hero.aseprite/dir-link.clip.json");
    symlinkSync(externalDir, dirSymlink);
    unlinkConfinedSymlink(asset(""), dirSymlink, externalDir);
    expect(lstatSync(dirSymlink, { throwIfNoEntry: false })).toBeUndefined();
    expect(readFileSync(keepFile, "utf8")).toBe("precious");

    // Subdirectory passed as file throws FileChangedError and leaves the directory untouched.
    const subdir = asset("hero.aseprite/sub-dir");
    mkdirSync(subdir, { recursive: true });
    expect(() => unlinkConfinedSymlink(asset(""), subdir, shared)).toThrow(FileChangedError);
    expect(lstatSync(subdir).isDirectory()).toBe(true);

    // Missing leaf and missing parent directory under rootDir both throw FileChangedError.
    expect(() =>
      unlinkConfinedSymlink(asset(""), asset("hero.aseprite/missing.clip.json"), shared),
    ).toThrow(FileChangedError);
    expect(() =>
      unlinkConfinedSymlink(asset(""), asset("missing-parent/missing.clip.json"), shared),
    ).toThrow(FileChangedError);

    // Bounce-back intermediate symlink ancestor (assets/escape-dir -> outside-dir -> assets/sub) is rejected.
    const sub = asset("sub");
    mkdirSync(sub, { recursive: true });
    const bounceTarget = join(sub, "real.clip.json");
    const bounceRealLink = join(sub, "bounced.clip.json");
    await Bun.write(bounceTarget, sharedText);
    symlinkSync(bounceTarget, bounceRealLink);
    symlinkSync(sub, join(outsideDir, "back"));
    expect(() =>
      unlinkConfinedSymlink(asset(""), join(parentLink, "back", "bounced.clip.json"), bounceTarget),
    ).toThrow(/symlink|ancestor|outside/);
    expect(lstatSync(bounceRealLink).isSymbolicLink()).toBe(true);

    // Lexical traversal, file === rootDir, and NUL byte path are all rejected.
    expect(() =>
      unlinkConfinedSymlink(asset(""), join(asset(""), "../outside.clip.json"), shared),
    ).toThrow(/outside/);
    expect(() => unlinkConfinedSymlink(asset(""), asset(""), shared)).toThrow(/outside/);
    expect(() => unlinkConfinedSymlink(asset(""), `${asset(RUN)}\0bad`, shared)).toThrow(/NUL/);
  });

  test("takes the track of a layer along when the layer is gone, and no other", async () => {
    const source = { "art/a.aseprite": layered("body", "arm") };
    const { generate, clip, asset, root } = await project("layers", source, { separate: ["*"] });
    await generate();
    const path = "a.aseprite/a.clip.json";
    const doc = await clip(path);
    const shadow = { keys: { 0: "a.aseprite/body/0.png" } };
    const tracks = { ...doc.tracks, "Shadow:Sprite.texture": shadow, "Sprite.texture": shadow };
    await Bun.write(asset(path), JSON.stringify({ ...doc, tracks }));
    await Bun.write(join(root, "art/a.aseprite"), layered("body"));
    await generate();
    const next = (await clip(path)).tracks;
    expect(Object.keys(next).sort()).toEqual([
      "Shadow:Sprite.texture",
      "Sprite.texture",
      "body:Sprite.texture",
    ]);
  });

  test("does not overwrite what somebody saves meanwhile", async () => {
    const { generate, redraw, clip, asset } = await edited("meanwhile");
    const file = asset(RUN);
    const added: string[] = [];
    for (let round = 0; round < 12; round++) {
      await redraw(drawing([...FRAMES, [GREY, 50 + round]], [["run", 0, 3]]));
      const importing = generate();
      // Like the editor: read, change, and put in place in one go.
      await Bun.sleep(round);
      const doc = JSON.parse(readFileSync(file, "utf8"));
      const name = `round-${round}`;
      writeFileSync(
        `${file}.part`,
        JSON.stringify({ ...doc, fadeFrom: { ...doc.fadeFrom, [name]: 1 } }),
      );
      renameSync(`${file}.part`, file);
      added.push(name);
      await importing;
      expect(Object.keys((await clip(RUN)).fadeFrom)).toEqual(expect.arrayContaining(added));
    }
  });

  test("leaves the spelling alone if it is refused", async () => {
    const { generate, redraw, asset } = await edited("case-refused");
    await redraw(
      drawing(FRAMES, [
        ["Run", 0, 1],
        ["hit", 2, 2],
      ]),
    );
    // Where `run` and `Run` are two files, the first one is refused itself.
    const hit = { tracks: { "Sprite.texture": { keys: { 0: "own.png" } } } };
    await Bun.write(asset("hero.aseprite/hit.clip.json"), JSON.stringify(hit));
    const all = files(asset(""));
    await expect(generate()).rejects.toThrow();
    expect(files(asset(""))).toEqual(all);
  });

  test("follows a tag that only changes its case, and then leaves the files alone", async () => {
    const { generate, redraw, asset, clip } = await edited("case");
    // Where `run` and `Run` are two files, the additions would have to be moved by hand.
    const isOneFile = existsSync(asset(RUN.toUpperCase()));
    if (!isOneFile) {
      await rm(asset(RUN));
      await rm(asset("hero.aseprite/run"), { recursive: true, force: true });
    }
    await redraw(drawing(FRAMES, [["Run", 0, 2]]));
    const look = () => {
      const dir = dirname(asset(RUN));
      return [readdirSync(dir).sort(), readdirSync(join(dir, "Run")).sort()];
    };
    for (let i = 0; i < 3; i++) {
      await generate();
      expect(look()).toEqual([
        ["Run", "Run.clip.json"],
        ["0.png", "1.png", "2.png"],
      ]);
    }
    const doc = await clip("hero.aseprite/Run.clip.json");
    expect(doc.tracks["Sprite.texture"].keys["0"]).toBe("hero.aseprite/Run/0.png");
    if (isOneFile) expect(doc.fadeFrom).toEqual({ idle: 0.2 });
  });

  test("loses none of it when its frames are gone", async () => {
    const { generate, redraw, sounds } = await edited("fewer");
    await redraw(drawing([[RED, 100]], [["run", 0, 0]]));
    await generate();
    expect(Object.values(await sounds())).toEqual(["step.mp3", "cloth.mp3", "end.mp3"]);
  });

  test("would bring back old names, so its files are not free to rename", async () => {
    const { generate, ownerInfo, ownerOf } = await edited("owned");
    await generate();
    for (const path of [`assets/${RUN}`, "assets/hero.aseprite/run/0.png"]) {
      expect(ownerInfo(path)).toEqual({
        kind: "generated-from",
        source: "art/hero.aseprite",
        tool: "aseprite",
      });
      expect(ownerOf(path)).toContain("made from art/hero.aseprite");
    }
    expect(ownerInfo("art/hero.aseprite")).toEqual({
      kind: "source-of-generated",
      tool: "aseprite",
    });
    expect(ownerOf("art/hero.aseprite")).toContain("made from it");
    expect(ownerInfo("assets/hero.aseprite/portrait.png")).toBeUndefined();
    expect(ownerOf("assets/hero.aseprite/portrait.png")).toBeUndefined();
  });

  test("leaves files alone that are right, so that nobody sees a change", async () => {
    const { generate, asset } = await edited("same");
    await generate();
    const files = [RUN, "hero.aseprite/run/0.png"].map(asset);
    const times = () => Promise.all(files.map(async (f) => (await Bun.file(f).stat()).mtimeMs));
    const before = await times();
    await generate();
    expect(await times()).toEqual(before);
  });

  test("removes what the drawing no longer has, but no file of somebody else", async () => {
    const { generate, redraw, asset, root } = await edited("gone");
    const own = asset("hero.aseprite/portrait.png");
    await Bun.write(
      own,
      await sharp(filled(RED).data, { raw: { width: 4, height: 4, channels: 4 } })
        .png()
        .toBuffer(),
    );
    await redraw(drawing([FRAMES[0]], [["walk", 0, 0]]));
    // Its additions would be lost.
    await expect(generate()).rejects.toThrow(
      /run\.clip\.json: art\/hero\.aseprite has no tag "run"/,
    );
    expect(existsSync(asset("hero.aseprite/walk.clip.json"))).toBe(false);
    await rm(asset(RUN));
    await generate();
    expect(existsSync(asset("hero.aseprite/run/0.png"))).toBe(false);
    expect(existsSync(asset("hero.aseprite/walk/0.png"))).toBe(true);
    expect(existsSync(own)).toBe(true);
    // Without additions, a clip goes with its tag.
    await Bun.write(join(root, "art/hero.aseprite"), drawing([FRAMES[0]], [["idle", 0, 0]]));
    await generate();
    expect(existsSync(asset("hero.aseprite/walk.clip.json"))).toBe(false);
  });
});

describe("a damaged or made-up drawing", () => {
  /** Changes numbers of a good file: position, value, and bytes. */
  const changed = (...numbers: readonly (readonly [number, number, 2 | 4])[]): Uint8Array => {
    const bytes = drawing([[RED, 100]], [["run", 0, 0, "forward", 1]]);
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    for (const [at, value, size] of numbers) {
      if (size === 2) view.setUint16(at, value, true);
      else view.setUint32(at, value, true);
    }
    return bytes;
  };
  /** Where the content of the first chunk of this type starts. */
  const chunk = (type: number): number => {
    const bytes = changed();
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    let at = 128 + 16;
    while (view.getUint16(at + 4, true) !== type) at += view.getUint32(at, true);
    return at + 6;
  };
  /** One frame with a palette as old versions wrote it. Every packet skips 255 colours and has one. */
  const oldPalette = (type: number): Uint8Array => {
    const packets = 65_535;
    const bytes = new Uint8Array(128 + 16 + 6 + 2 + packets * 5);
    bytes.set(changed().subarray(0, 128 + 16));
    const view = new DataView(bytes.buffer);
    view.setUint32(0, bytes.length, true);
    view.setUint32(128, bytes.length - 128, true);
    view.setUint16(128 + 6, 1, true);
    view.setUint32(128 + 12, 1, true);
    view.setUint32(144, bytes.length - 144, true);
    view.setUint16(148, type, true);
    view.setUint16(150, packets, true);
    for (let at = 152; at < bytes.length; at += 5) bytes.set([255, 1], at);
    return bytes;
  };
  const cel = chunk(0x2005);
  const tags = chunk(0x2018);

  test.each<[string, Uint8Array, RegExp]>([
    ["no Aseprite file", new Uint8Array(200), /not an Aseprite file/],
    ["cut off", changed().subarray(0, cel + 10), /cut off or damaged/],
    ["a huge canvas", changed([8, 65_535, 2], [10, 65_535, 2]), /the canvas needs \d+ MB/],
    ["a huge cel", changed([cel + 16, 65_535, 2], [cel + 18, 65_535, 2]), /unpacking it needs/],
    ["a cel without size", changed([cel + 16, 0, 2]), /without size/],
    ["fewer pixels than it says", changed([cel + 16, SIZE + 1, 2]), /too few/],
    ["an old palette that skips far", oldPalette(0x0004), /more than 65536 colours/],
    ["an older one", oldPalette(0x0011), /more than 65536 colours/],
    ["a tag past the end", changed([tags + 12, 9, 2]), /"run" goes from frame 1 to 10/],
  ])("with %s is refused with its name", async (_name, bytes, reason) => {
    const { generate, asset } = await project("damaged", { "art/a.aseprite": bytes });
    const failure = await generate().then(
      () => "no failure",
      (error: Error) => error.message,
    );
    expect(failure).toMatch(/^\[aseprite\] .*art\/a\.aseprite: /);
    expect(failure).toMatch(reason);
    expect(existsSync(asset("a.aseprite"))).toBe(false);
  });
});
