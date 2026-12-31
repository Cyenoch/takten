import { describe, expect, mock, spyOn, test } from "bun:test";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { configureLogging, ringSink } from "@takten/log";
import { downloadError } from "@takten/platform";
import { Headless, headlessPlatform } from "@takten/platform/headless";
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Scope } from "effect";
import { TestClock } from "effect/testing";

import {
  AssetLoadError,
  Assets,
  assetsPlugin,
  createAssets,
  createDataAssets,
  memoryPlugin,
  NoLoaderError,
  parseTexturePath,
  regionPath,
  resolveFileAsset,
  validateTextureRegion,
  type AssetLoader,
  type AssetRegistry,
} from "./index";

/** A loader whose downloads finish when the test says so. */
function manualLoader() {
  const waiting = new Map<string, Deferred.Deferred<string, Error>>();
  const ensure = (path: string) => {
    let d = waiting.get(path);
    if (!d) {
      d = Deferred.makeUnsafe<string, Error>();
      waiting.set(path, d);
    }
    return d;
  };
  const unloaded: string[] = [];
  const loader: AssetLoader<string, Error> = {
    load(path) {
      return Effect.suspend(() => {
        const d = ensure(path);
        return Deferred.await(d).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (waiting.get(path) === d) waiting.delete(path);
            }),
          ),
        );
      });
    },
    unload: (value) => void unloaded.push(value),
  };
  return {
    loader,
    unloaded,
    finish: (path: string) => {
      Deferred.doneUnsafe(ensure(path), Effect.succeed(`image of ${path}`));
    },
    fail: (path: string) => {
      Deferred.doneUnsafe(ensure(path), Effect.fail(new Error("404")));
    },
  };
}

describe("handles", () => {
  test("the same path gives the same handle, whatever was registered before it", () =>
    runTest(
      Effect.gen(function* () {
        const a = yield* createAssets;
        const b = yield* createAssets;
        const first = a.texture("hero.png");
        b.texture("slime.png");
        b.asset("sound", "hero.png");
        expect(b.texture("hero.png")).toBe(first);
        expect(a.texture("hero.png")).toBe(first);
        expect(a.texture("slime.png")).not.toBe(first);
        expect(b.nameOf(first)).toBe("hero.png");
      }),
    ));

  test("assets that differ only in where the kind ends, or a sequence of the same name, stay apart", () =>
    runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        const walk = assets.defineSequence("walk", ["a.png"]);
        const handles = [
          walk,
          assets.asset("sequence", "walk"),
          assets.asset("a:b", "c"),
          assets.asset("a", "b:c"),
        ];
        expect(new Set(handles).size).toBe(4);
        for (const h of handles) {
          expect(h).toBeGreaterThanOrEqual(1);
          expect(h).toBeLessThanOrEqual(0x7fff_ffff);
        }
        // Regression: paths whose raw xxHash32 has bit 31 set (e.g. image464221.png#xywh=0,0,16,16 -> 0x8d726692)
        // stay strictly in the 0x0000_0001..0x7fff_ffff static partition.
        const highHashSlice = assets.texture("image464221.png#xywh=0,0,16,16");
        expect(highHashSlice).toBeGreaterThanOrEqual(1);
        expect(highHashSlice).toBeLessThanOrEqual(0x7fff_ffff);
      }),
    ));

  test("a malformed region is rejected with its path", () =>
    runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        assets.texture(regionPath("sheet.png", 32, 0, 16, 16));
        expect(() => assets.texture("sheet.png#xywh=1,2,3")).toThrow("sheet.png#xywh=1,2,3");
        expect(() => assets.texture(regionPath("sheet.png", 0, 0, 0, 16))).toThrow(
          "non-empty size",
        );

        const trimmedPath = regionPath("atlas.png", 4, 8, 20, 16, {
          trimX: 6,
          trimY: 4,
          origWidth: 32,
          origHeight: 32,
        });
        expect(trimmedPath).toBe("atlas.png#xywh=4,8,20,16&trim=6,4,32,32");
        expect(parseTexturePath(trimmedPath)).toEqual({
          url: "atlas.png",
          region: {
            x: 4,
            y: 8,
            width: 20,
            height: 16,
            trimX: 6,
            trimY: 4,
            origWidth: 32,
            origHeight: 32,
          },
        });
        expect(parseTexturePath(regionPath("atlas.png", 4, 8, 20, 16))).toEqual({
          url: "atlas.png",
          region: { x: 4, y: 8, width: 20, height: 16 },
        });

        expect(() => parseTexturePath("atlas.png#xywh=0,0,20,16&trim=13,0,32,32")).toThrow(
          /origWidth|exceed/,
        );
        expect(() => parseTexturePath("atlas.png#xywh=0,0,20,16&trim=0,17,32,32")).toThrow(
          /origHeight|exceed/,
        );
        expect(() => parseTexturePath("atlas.png#xywh=0,0,20,16&trim=-1,0,32,32")).toThrow(
          /atlas\.png/,
        );
        expect(() =>
          validateTextureRegion({ x: 0, y: 0, width: 10, height: 10, trimX: 1 }),
        ).toThrow(/incomplete/);
        expect(() =>
          validateTextureRegion({
            x: 0,
            y: 0,
            width: 10,
            height: 10,
            trimX: Number.NaN,
            trimY: 0,
            origWidth: 20,
            origHeight: 20,
          }),
        ).toThrow(/trimX/);
        expect(() =>
          validateTextureRegion({
            x: 0,
            y: 0,
            width: 10,
            height: 10,
            trimX: 11,
            trimY: 0,
            origWidth: 20,
            origHeight: 20,
          }),
        ).toThrow(/origWidth|exceed/);
      }),
    ));

  test("a sequence cannot change its frames under a handle already in use", () =>
    runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        const walk = assets.defineSequence("walk", ["a.png", "b.png"]);
        expect(assets.defineSequence("walk", ["a.png", "b.png"])).toBe(walk);
        expect(assets.sequence("walk")).toBe(walk);
        expect(resolveFileAsset(assets, "sequence", "walk", true)).toBe(walk);
        expect(assets.frames(walk)).toEqual([assets.texture("a.png"), assets.texture("b.png")]);
        expect(() => assets.defineSequence("walk", ["b.png"])).toThrow('"walk"');
        expect(() => assets.sequence("run")).toThrow('"run"');
      }),
    ));
});

describe("releasing", () => {
  /** Regions of one file share it, like textures of an atlas. */
  const setup = Effect.gen(function* () {
    const assets = yield* createAssets;
    const log: string[] = [];
    const held = new Set<string>();
    const binding = assets.setLoader<string>("texture", {
      load: (path) =>
        Effect.sync(() => {
          log.push(`load ${path}`);
          return path;
        }),
      unload: (path) => void log.push(`free ${path}`),
      inUse: (path) => held.has(path),
      shared: (path) => path.split("#")[0],
    });
    /** A frame that draws these. */
    const draw = (...handles: number[]) => {
      assets.advance(1 / 60);
      return handles.map((h) => binding.get(h));
    };
    const loaded = Effect.gen(function* () {
      yield* assets.whenLoaded();
      return log.splice(0);
    });
    return { assets, log, held, draw, loaded };
  });

  test("the assets of a scene that was left go, what is still drawn stays, and a handle loads again", () =>
    runTest(
      Effect.gen(function* () {
        const { assets, log, draw, loaded } = yield* setup;
        const [old, both, cave] = ["old.png", "both.png", "cave.png"].map(assets.texture) as [
          number,
          number,
          number,
        ];
        yield* loaded;
        draw(old, both);
        assets.release([old, both]);
        expect(assets.status(old).state).toBe("loaded");
        draw(both, cave);
        draw(both, cave);
        expect(log).toEqual(["free old.png"]);
        expect(assets.status(old).state).toBe("released");
        yield* assets.whenLoaded();

        expect(draw(old)).toEqual([undefined]);
        yield* loaded;
        expect(draw(old)).toEqual(["old.png"]);
      }),
    ));

  test("asking for the path of a released asset loads it ahead of its use", () =>
    runTest(
      Effect.gen(function* () {
        const { assets, draw, loaded } = yield* setup;
        const old = assets.texture("old.png");
        yield* loaded;
        assets.release([old]);
        for (let i = 0; i < 3; i++) draw();
        expect(assets.texture("old.png")).toBe(old);
        expect(yield* loaded).toEqual(["free old.png", "load old.png"]);
      }),
    ));

  test("an atlas goes once no region of it is used, and the frames of a sequence go together", () =>
    runTest(
      Effect.gen(function* () {
        const { assets, log, draw, loaded } = yield* setup;
        const a = assets.texture(regionPath("atlas.png", 0, 0, 8, 8));
        const b = assets.texture(regionPath("atlas.png", 8, 0, 8, 8));
        const walk = assets.frames(assets.defineSequence("walk", ["w1.png", "w2.png"])) as number[];
        yield* loaded;
        for (let i = 0; i < 90; i++) draw(a, walk[0] as number);
        assets.releaseUnused();
        expect(log).toEqual([]);
        for (let i = 0; i < 90; i++) draw(walk[1] as number);
        assets.releaseUnused();
        expect(log).toEqual(["free atlas.png#xywh=0,0,8,8", "free atlas.png#xywh=8,0,8,8"]);
        expect(assets.status(b).state).toBe("released");
      }),
    ));

  test("what is held stays, and so does what the last frame drew, however long it took", () =>
    runTest(
      Effect.gen(function* () {
        const { assets, log, held, draw, loaded } = yield* setup;
        const [drawn, playing] = [assets.texture("drawn.png"), assets.texture("playing.png")];
        yield* loaded;
        held.add("playing.png");
        draw(drawn, playing);
        assets.advance(5);
        assets.releaseUnused();
        expect(log).toEqual([]);
        assets.advance(5);
        assets.releaseUnused();
        held.clear();
        assets.releaseUnused(60);
        expect(log).toEqual(["free drawn.png"]);
      }),
    ));

  /** Maps that name one image, and images that load at once. */
  const mapsAndImages = Effect.gen(function* () {
    const assets: AssetRegistry = yield* createAssets;
    const unloaded: string[] = [];
    assets.setLoader<{ readonly file: string }>("texture", {
      load: (path) => Effect.succeed({ file: path.split("#")[0] as string }),
      unload: ({ file }) => void unloaded.push(file),
      inUse: () => false,
      shared: (image) => image.file,
    });
    const reads = new Map<string, Deferred.Deferred<void>>();
    const maps = createDataAssets<{ image: string }, number>(
      assets,
      "map",
      (r) => assets.byPath("texture", r.at("image").string()),
      {
        fetchText: (path) =>
          Effect.gen(function* () {
            const gate = reads.get(path);
            if (gate) yield* Deferred.await(gate);
            return JSON.stringify({ image: path.replace(/\d*\.json/, ".png") });
          }),
      },
    );
    const pass = () => {
      for (let i = 0; i < 4; i++) assets.advance(1);
    };
    const delay = (path: string) => {
      const read = Deferred.makeUnsafe<void>();
      reads.set(path, read);
      return () => void Deferred.doneUnsafe(read, Effect.void);
    };
    return { assets, unloaded, maps, pass, delay, state: (h: number) => assets.status(h).state };
  });

  test("leaving a map frees its image, but not one that a kept entity or the next map also needs", () =>
    runTest(
      Effect.gen(function* () {
        const { assets, maps, pass, state } = yield* mapsAndImages;
        const [cave, cave2, hall] = ["cave.json", "cave2.json", "hall.json"].map(maps.file) as [
          number,
          number,
          number,
        ];
        const [caveImage, hallImage] = [assets.texture("cave.png"), assets.texture("hall.png")];
        const part = assets.texture(regionPath("cave.png", 0, 0, 8, 8));
        yield* assets.whenLoaded();

        assets.release([cave], [part, hall]);
        pass();
        expect([caveImage, part, hallImage].map(state)).toEqual(["loaded", "loaded", "loaded"]);
        assets.release([cave], [cave2]);
        pass();
        expect(state(caveImage)).toBe("loaded");
        assets.release([cave], [hall]);
        pass();
        expect([caveImage, part, hallImage].map(state)).toEqual(["released", "released", "loaded"]);
      }),
    ));

  test("independent holds follow replaced dependencies and stop retaining a detached loader's images", () =>
    runTest(
      Effect.gen(function* () {
        const { assets, maps, pass, state } = yield* mapsAndImages;
        assets.setLoader("bundle", {
          load: (_, needs) => Effect.succeed(needs(() => maps.file("cave.json"))),
          unload() {},
          inUse: () => false,
        });
        const root = assets.asset("bundle", "level");
        const leave = assets.retain([root]);
        const close = assets.retain([root]);
        const old = assets.texture("cave.png");
        yield* assets.whenLoaded();
        leave();
        leave();
        pass();
        expect([root, old].map(state)).toEqual(["loaded", "loaded"]);

        const next = maps.replace("cave.json", () => assets.texture("night.png"));
        const night = maps.get(next)!;
        yield* assets.whenLoaded();
        pass();
        assets.releaseUnused(0);
        expect([old, night].map(state)).toEqual(["released", "loaded"]);
        maps.release();
        assets.releaseUnused(0);
        expect(state(night)).toBe("released");
        close();
        pass();
        expect(state(root)).toBe("released");
      }),
    ));

  test("a retained asset protects both generations until a reload publishes", () =>
    runTest(
      Effect.gen(function* () {
        const { assets, draw } = yield* setup;
        const discovered = yield* Deferred.make<number>();
        const finish = yield* Deferred.make<void>();
        const ready = yield* Deferred.make<void>();
        const maps = assets.setLoader("map", {
          load: (_, needs) =>
            Effect.gen(function* () {
              const texture = needs(() => assets.texture("night.png"));
              yield* Deferred.succeed(discovered, texture);
              yield* Deferred.await(finish);
              return texture;
            }),
          fileChanged() {},
          unload() {},
        });
        const map = maps.replace("level", () => assets.texture("day.png"));
        const day = maps.get(map)!;
        const leave = assets.retain([map]);
        yield* assets.whenLoaded();
        assets.reload("map", "level", {
          ready: () => Deferred.doneUnsafe(ready, Effect.void),
          commit: () => true,
          failed: (error) => Deferred.doneUnsafe(ready, Effect.die(error)),
        });
        const night = yield* Deferred.await(discovered);
        yield* assets.whenLoaded([night]);
        draw();
        draw();
        assets.releaseUnused(0);
        expect(maps.getReady(map)).toBe(day);
        expect(assets.status(night).state).toBe("loaded");
        yield* Deferred.succeed(finish, undefined);
        yield* Deferred.await(ready);
        draw();
        draw();
        assets.releaseUnused(0);
        expect(maps.getReady(map)).toBe(night);
        expect(assets.status(day).state).toBe("released");
        leave();
      }),
    ));

  test("content that an editor replaced counts with what it names, whatever still loads of the file", () =>
    runTest(
      Effect.gen(function* () {
        const { assets, unloaded, maps, pass, delay, state } = yield* mapsAndImages;
        const arrive = delay("cave.json");
        const replace = (image: string) =>
          maps.replace("cave.json", () => assets.byPath("texture", image));
        const map = maps.file("cave.json");
        expect(replace("new.png")).toBe(map);
        expect(assets.nameOf(maps.get(map) as number)).toBe("new.png");
        arrive();
        yield* assets.whenLoaded([map]);
        expect(assets.nameOf(maps.get(map) as number)).toBe("new.png");

        replace("newest.png");
        expect(() =>
          maps.replace("cave.json", () => {
            assets.byPath("texture", "bad.png");
            throw new Error("not a map");
          }),
        ).toThrow("not a map");
        expect(assets.nameOf(maps.get(map) as number)).toBe("newest.png");
        const newest = assets.texture("newest.png");
        yield* assets.whenLoaded([map]);
        expect(state(newest)).toBe("loaded");
        assets.release([newest, assets.texture("new.png")], [map]);
        pass();
        expect([state(newest), unloaded]).toEqual(["loaded", ["new.png"]]);
      }),
    ));

  test("what the next map needs stays although the map is still loading when the old one is left", () =>
    runTest(
      Effect.gen(function* () {
        const { assets, unloaded, maps, pass, delay } = yield* mapsAndImages;
        const arrive = delay("cave2.json");
        const cave = maps.file("cave.json");
        yield* assets.whenLoaded();
        const next = maps.file("cave2.json");
        assets.release([cave], [next]);
        pass();
        arrive();
        yield* assets.whenLoaded();
        pass();
        expect(unloaded).toEqual([]);
      }),
    ));

  test("releasing an unknown handle throws at once", () =>
    runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        expect(() => assets.release([7])).toThrow("unknown handle 7");
      }),
    ));

  test("kinds that the simulation reads are never released", () =>
    runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        const unload = mock();
        const maps = assets.setLoader("map", { load: (path) => Effect.succeed(path), unload });
        const cave = assets.asset("map", "cave.json");
        yield* assets.whenLoaded();
        assets.release([cave]);
        for (let i = 0; i < 5; i++) assets.advance(10);
        assets.releaseUnused();
        expect(maps.get(cave)).toBe("cave.json");
        expect(unload).not.toHaveBeenCalled();
      }),
    ));

  test("a memory warning frees what was not used, sooner if it is critical", () =>
    runTest(
      Effect.gen(function* () {
        let warn: (level: "low" | "critical") => void = () => {};
        const lifecycle = { onMemoryPressure: (f: typeof warn) => ((warn = f), () => {}) };
        const app = yield* buildApp(createApp().use(assetsPlugin).use(memoryPlugin(lifecycle)));
        const assets = app.get(Assets);
        const unloaded: string[] = [];
        assets.setLoader<string>("texture", {
          load: (path) => Effect.succeed(path),
          unload: (path) => void unloaded.push(path),
          inUse: () => false,
        });
        assets.texture("menu.png");
        yield* assets.whenLoaded();
        for (let i = 0; i < 3; i++) app.frame(0.1);
        warn("low");
        expect(unloaded).toEqual([]);
        warn("critical");
        expect(unloaded).toEqual(["menu.png"]);
      }),
    ));

  test("two callers awaiting the same asset both exit cleanly when it is released mid-flight, and load runs once", () =>
    runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        let loadStarts = 0;
        let interrupted = 0;
        assets.setLoader<string>("texture", {
          load: () =>
            Effect.sync(() => {
              loadStarts++;
            }).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  interrupted++;
                }),
              ),
            ),
          unload() {},
          inUse: () => false,
        });

        const hero = assets.texture("hero.png");
        const caller1 = yield* Effect.forkChild(assets.whenLoaded([hero]));
        const caller2 = yield* Effect.forkChild(assets.whenLoaded([hero]));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(loadStarts).toBe(1);

        assets.release([hero]);
        for (let i = 0; i < 3; i++) assets.advance(1);
        yield* Effect.yieldNow;

        yield* Fiber.join(caller1);
        yield* Fiber.join(caller2);
        expect(loadStarts).toBe(1);
        expect(interrupted).toBe(1);
        expect(assets.status(hero).state).toBe("released");
      }),
    ));
});

describe("loading", () => {
  test("retry loads a failed asset again and leaves every other one alone", () =>
    runTest(
      Effect.gen(function* () {
        const log = spyOn(console, "error").mockImplementation(() => {});
        try {
          const assets = yield* createAssets;
          const { loader, finish, fail, unloaded } = manualLoader();
          const load = spyOn(loader, "load");
          const binding = assets.setLoader("texture", loader);
          const [good, bad] = [assets.texture("good.png"), assets.texture("bad.png")];
          yield* Effect.yieldNow;
          finish("good.png");
          fail("bad.png");
          const err = yield* Effect.flip(assets.whenLoaded());
          expect(err).toBeInstanceOf(AssetLoadError);
          expect(err.message).toContain("bad.png");
          assets.retry(good);
          assets.retry(bad);
          expect(assets.status(bad).state).toBe("pending");
          yield* Effect.yieldNow;
          finish("bad.png");
          yield* assets.whenLoaded();
          expect(binding.get(bad)).toBe("image of bad.png");
          expect(load.mock.calls.map(([path]) => path)).toEqual(["good.png", "bad.png", "bad.png"]);
          expect(unloaded).toEqual([]);
        } finally {
          log.mockRestore();
        }
      }),
    ));

  test("a file the network lost is listed until it is there, and waiting for it goes on", () =>
    runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(1000);
        const logs = [spyOn(console, "error"), spyOn(console, "warn")];
        for (const log of logs) log.mockImplementation(() => {});
        try {
          const files: Record<string, Error | undefined> = {
            "lost.png": downloadError("network", "no answer"),
          };
          const platform = yield* Headless;
          const app = yield* buildApp(createApp().use(assetsPlugin));
          const assets = app.get(Assets);
          const loads: string[] = [];
          assets.setLoader("texture", {
            load: (path) =>
              Effect.suspend(() => {
                loads.push(path);
                if (path === "broken.png") return Effect.fail(new Error("no image"));
                const error = files[path];
                return error ? Effect.fail(error) : Effect.succeed(path);
              }),
            unload() {},
          });
          const pass = (seconds: number) =>
            Effect.gen(function* () {
              for (let i = 0; i <= seconds; i++) {
                if (i > 0) yield* TestClock.adjust(Duration.seconds(1));
                yield* Effect.yieldNow;
                yield* Effect.yieldNow;
              }
            });
          const shown = () =>
            assets.failures().map(({ path, since, state }) => [path, since, state]);
          const [lost, broken] = [assets.texture("lost.png"), assets.texture("broken.png")];
          yield* pass(0);
          expect(shown()).toEqual([
            ["lost.png", 1000, "retrying"],
            ["broken.png", 1000, "broken"],
          ]);
          expect([assets.status(lost).state, assets.status(broken).state]).toEqual([
            "pending",
            "failed",
          ]);
          const waits: string[] = [];
          const wait = () =>
            Effect.forkChild(
              assets.whenLoaded([lost]).pipe(
                Effect.tap(() => Effect.sync(() => void waits.push("loaded"))),
                Effect.catch((error) => Effect.sync(() => void waits.push(error.message))),
              ),
            );
          yield* wait();
          yield* pass(59);
          expect(waits).toEqual([]);
          yield* pass(1);
          expect(waits).toEqual([expect.stringContaining('"lost.png" failed to load: no answer')]);
          expect(shown()).toContainEqual(["lost.png", 1000, "stopped"]);
          const tries = loads.length;
          platform.goOnline();
          yield* pass(60);
          expect(loads).toHaveLength(tries);

          // The player presses "try again".
          yield* wait();
          yield* pass(0);
          expect(shown()).toContainEqual(["lost.png", 1000, "retrying"]);
          delete files["lost.png"];
          assets.retry(lost);
          yield* pass(0);
          expect(waits.at(-1)).toBe("loaded");
          expect(shown()).toEqual([["broken.png", 1000, "broken"]]);
          expect(loads.filter((path) => path === "broken.png")).toHaveLength(1);
        } finally {
          for (const log of logs) log.mockRestore();
        }
      }),
      headlessPlatform(),
    ));

  test("a file that is being tried again makes no further attempt once an editor has its content", () =>
    runTest(
      Effect.gen(function* () {
        const log = spyOn(console, "warn").mockImplementation(() => {});
        try {
          const assets = yield* createAssets;
          const load = mock(() => Effect.fail(downloadError("network", "no answer")));
          const binding = assets.setLoader<string>("map", { load, unload() {} });
          const handle = assets.asset("map", "cave.map");
          const loaded = yield* Effect.forkChild(assets.whenLoaded([handle]));
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          binding.replace("cave.map", () => "drawn");
          yield* Fiber.join(loaded);
          expect(assets.failures()).toEqual([]);
          yield* TestClock.adjust(Duration.seconds(120));
          yield* Effect.yieldNow;
          expect(load).toHaveBeenCalledTimes(1);
          expect(binding.get(handle)).toBe("drawn");
        } finally {
          log.mockRestore();
        }
      }),
    ));

  test("whenLoaded waits for assets registered before and after the loader, and while waiting", () =>
    runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        const { loader, finish } = manualLoader();
        const early = assets.texture("early.png");
        const binding = assets.setLoader("texture", loader);
        assets.texture("late.png");
        let done = false;
        const all = yield* Effect.forkChild(
          assets.whenLoaded().pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                done = true;
              }),
            ),
          ),
        );
        yield* Effect.yieldNow;
        const during = assets.texture("during.png");
        yield* Effect.yieldNow;
        finish("early.png");
        finish("late.png");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(done).toBe(false);
        expect(assets.status(early).state).toBe("loaded");
        expect(assets.status(during).state).toBe("pending");
        finish("during.png");
        yield* Fiber.join(all);
        expect(binding.get(early)).toBe("image of early.png");
      }),
    ));

  test("a failed load surfaces AssetLoadError with its path and does not block the others", () =>
    runTest(
      Effect.gen(function* () {
        const log = spyOn(console, "error").mockImplementation(() => {});
        try {
          const assets = yield* createAssets;
          const { loader, finish, fail } = manualLoader();
          assets.setLoader("texture", loader);
          const ok = assets.texture("ok.png");
          const bad = assets.texture("bad.png");
          yield* Effect.yieldNow;
          fail("bad.png");
          finish("ok.png");
          const error = yield* Effect.flip(assets.whenLoaded());
          expect(error).toBeInstanceOf(AssetLoadError);
          expect(error._tag).toBe("AssetLoadError");
          if (error._tag === "AssetLoadError") {
            expect(error.path).toBe("bad.png");
            expect(error.kind).toBe("texture");
          }
          expect(error.message).toContain('"bad.png" failed to load: 404');
          expect(assets.status(ok).state).toBe("loaded");
          expect(assets.status(bad).state).toBe("failed");
          expect(log).toHaveBeenCalledTimes(1);
        } finally {
          log.mockRestore();
        }
      }),
    ));

  test("a scene waits for its own assets and what they need, also if it was released, and for nothing else", () =>
    runTest(
      Effect.gen(function* () {
        const log = spyOn(console, "error").mockImplementation(() => {});
        try {
          const assets = yield* createAssets;
          const { loader, finish, fail } = manualLoader();
          assets.setLoader("texture", { ...loader, inUse: () => false });
          const maps = createDataAssets<{ image: string }, number>(
            assets,
            "map",
            (r) => assets.byPath("texture", r.at("image").string()),
            { fetchText: () => Effect.succeed('{"image":"cave.png"}') },
          );
          assets.texture("bad.png");
          assets.texture("elsewhere.png");
          const map = maps.file("cave.json");
          yield* Effect.yieldNow;
          fail("bad.png");
          yield* Effect.yieldNow;

          let firstDone = false;
          const first = yield* Effect.forkChild(
            assets.whenLoaded([map]).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  firstDone = true;
                }),
              ),
            ),
          );
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(firstDone).toBe(false);
          finish("cave.png");
          yield* Fiber.join(first);
          const image = maps.get(map) as number;
          expect(assets.status(image).state).toBe("loaded");

          for (let i = 0; i < 3; i++) assets.advance(1);
          assets.releaseUnused(0);
          expect(assets.status(image).state).toBe("released");

          let secondDone = false;
          const second = yield* Effect.forkChild(
            assets.whenLoaded([map]).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  secondDone = true;
                }),
              ),
            ),
          );
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(secondDone).toBe(false);
          finish("cave.png");
          yield* Fiber.join(second);
          expect(assets.status(image).state).toBe("loaded");
        } finally {
          log.mockRestore();
        }
      }),
    ));

  test("waiting again for a scene tries again what had failed, down to the files that others need", () =>
    runTest(
      Effect.gen(function* () {
        const log = spyOn(console, "error").mockImplementation(() => {});
        try {
          const assets = yield* createAssets;
          let isOnline = false;
          let loads = 0;
          const fetched = <T>(value: T) =>
            Effect.suspend(() => {
              loads++;
              return isOnline ? Effect.succeed(value) : Effect.fail(new Error("offline"));
            });
          assets.setLoader("texture", { load: (path) => fetched(path), unload() {} });
          const maps = createDataAssets<object, number>(
            assets,
            "map",
            () => assets.byPath("texture", "cave.png"),
            {
              fetchText: (path) => (path === "far.json" ? fetched("{}") : Effect.succeed("{}")),
            },
          );
          const near = maps.file("near.json");
          const far = maps.file("far.json");
          const err1 = yield* Effect.flip(assets.whenLoaded([near, far]));
          expect(err1.message).toContain("offline");
          expect(loads).toBe(2);
          const err2 = yield* Effect.flip(assets.whenLoaded([near, far]));
          expect(err2.message).toContain("offline");
          expect(loads).toBe(4);
          isOnline = true;
          yield* assets.whenLoaded([near, far]);
          expect(assets.status(maps.get(far) as number).state).toBe("loaded");
        } finally {
          log.mockRestore();
        }
      }),
    ));

  test("whenLoaded of some assets names only what failed among them and what they need", () =>
    runTest(
      Effect.gen(function* () {
        const log = spyOn(console, "error").mockImplementation(() => {});
        try {
          const assets = yield* createAssets;
          const { loader, fail } = manualLoader();
          assets.setLoader("texture", loader);
          const walk = assets.defineSequence("walk", ["walk1.png"]);
          assets.texture("other.png");
          fail("walk1.png");
          fail("other.png");
          const error = yield* Effect.flip(assets.whenLoaded([walk]));
          expect(error.message).toBe('[assets] texture "walk1.png" failed to load: 404');
        } finally {
          log.mockRestore();
        }
      }),
    ));

  test("before a step it can be told which of some files are missing, and which that they need for it", () =>
    runTest(
      Effect.gen(function* () {
        const log = spyOn(console, "error").mockImplementation(() => {});
        try {
          const assets = yield* createAssets;
          assets.setLoader("texture", manualLoader().loader);
          const pendingMap = Deferred.makeUnsafe<void>();
          const files = {
            fetchText: (path: string) =>
              Effect.gen(function* () {
                yield* Deferred.await(pendingMap);
                if (path === "gone.json") return yield* Effect.fail(new Error("404"));
                return JSON.stringify({ tiles: path.replace("map-", "") });
              }),
          };
          const tiles = createDataAssets<object, null>(assets, "tiles", () => null, files, {
            readInSteps: true,
          });
          const maps = createDataAssets<{ tiles: string }, number>(
            assets,
            "map",
            (r) => {
              assets.texture("cave.png");
              return tiles.file(r.at("tiles").string());
            },
            files,
          );
          const [good, bad] = [maps.file("map-cave.json"), maps.file("map-gone.json")];
          const own = maps.inline({ tiles: "cave.json" });
          const walk = assets.defineSequence("walk", ["walk.png"]);
          yield* Effect.yieldNow;

          // The map from code is there, its tiles are not.
          expect(assets.missingInSteps([good, own])).toEqual([
            { path: "map-cave.json", reason: "it is still loading" },
            { path: "cave.json", reason: "it is still loading" },
          ]);
          Deferred.doneUnsafe(pendingMap, Effect.void);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          // No image has arrived. Only who names one directly needs it.
          expect(assets.missingInSteps([good, own])).toEqual([]);
          expect(assets.missingInSteps([walk]).map(({ path }) => path)).toEqual(["walk.png"]);
          expect(assets.missingInSteps([bad])).toEqual([
            { path: "gone.json", reason: '[assets] tiles "gone.json" failed to load: 404' },
          ]);
        } finally {
          log.mockRestore();
        }
      }),
    ));

  test("an asset whose content comes from an editor needs no file", () =>
    runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        const maps = createDataAssets<object, string>(assets, "map", () => "file");
        const map = maps.replace("unsaved.json", () => "unsaved");
        yield* assets.whenLoaded([map]);
        expect(maps.get(map)).toBe("unsaved");
        expect(maps.file("unsaved.json")).toBe(map);
      }),
    ));

  test("whenLoaded fails with NoLoaderError instead of hanging when nothing can load the asset", () =>
    runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        assets.asset("sound", "jump.mp3");
        const error = yield* Effect.flip(assets.whenLoaded());
        expect(error).toBeInstanceOf(NoLoaderError);
        expect(error._tag).toBe("NoLoaderError");
        expect(error.message).toContain('"jump.mp3"');
      }),
    ));

  test("a changed file takes the place of the old one at the start of a frame, with all its regions", () =>
    runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        const { loader, unloaded, finish, fail } = manualLoader();
        let version = 1;
        const versioned: AssetLoader<string, Error> = {
          ...loader,
          load: (path, needs) =>
            loader.load(path, needs).pipe(Effect.map((img) => `${img} v${version}`)),
          fileChanged: () => void version++,
        };
        const region = regionPath("sheet.png", 0, 0, 8, 8);
        const [whole, part, other] = ["sheet.png", region, "hero.png"].map((p) =>
          assets.texture(p),
        );
        const images = assets.setLoader("texture", versioned);
        const settle = (paths: string[], how = finish) =>
          Effect.gen(function* () {
            yield* Effect.yieldNow;
            paths.forEach(how);
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
          });
        const shown = () => [whole, part, other].map((handle) => images.get(handle as number));
        yield* settle(["sheet.png", region, "hero.png"]);
        const first = shown();

        expect(assets.reload("texture", "sheet.png")).toBe(true);
        yield* settle(["sheet.png", region]);
        expect([shown(), unloaded]).toEqual([first, []]);
        expect(assets.status(whole as number).state).toBe("loaded");
        assets.advance(0);
        expect(shown()).toEqual(["image of sheet.png v2", `image of ${region} v2`, first[2]]);
        expect(unloaded).toEqual(first.slice(0, 2) as string[]);

        const errors = ringSink(4);
        configureLogging({ level: "error", sinks: [errors] });
        yield* Effect.addFinalizer(() => Effect.sync(() => configureLogging({ level: "warning" })));
        assets.reload("texture", "sheet.png");
        yield* settle(["sheet.png"]);
        yield* settle([region], fail);
        assets.advance(0);
        expect(shown()).toEqual(["image of sheet.png v2", `image of ${region} v2`, first[2]]);
        expect(unloaded).toContain("image of sheet.png v3");
        const reports = errors.records();
        expect(reports.map(({ properties }) => properties.path).toSorted()).toEqual([
          "sheet.png",
          region,
        ]);
        for (const { properties } of reports) {
          expect(properties.error).toMatchObject({ path: region, cause: new Error("404") });
        }
        assets.reload("texture", "sheet.png");
        yield* settle(["sheet.png", region]);
        assets.advance(0);
        expect(images.get(whole as number)).toBe("image of sheet.png v4");

        expect(assets.reload("texture", "new.png")).toBe(false);
      }),
    ));

  test("connected revisions publish after all validation and retire their old values together", () =>
    runTest(
      Effect.gen(function* () {
        configureLogging({ level: "error", sinks: [ringSink(5)] });
        yield* Effect.addFinalizer(() => Effect.sync(() => configureLogging({ level: "warning" })));
        const assets = yield* createAssets;
        const pending = new Map<string, Deferred.Deferred<string, Error>>();
        const released: string[] = [];
        const events: string[] = [];
        const reads: string[][] = [];
        let revision = 0;
        const load = (path: string) => {
          const key = path + revision;
          if (!revision) return Effect.succeed(key);
          const task = Deferred.makeUnsafe<string, Error>();
          pending.set(key, task);
          return Deferred.await(task);
        };
        const loader = {
          load,
          unload(value: string) {
            released.push(value);
            if (value.endsWith("0")) reads.push(visible());
          },
          fileChanged() {},
          validateReplacement(_handle: number, value: string) {
            if (value === "edge3") throw new Error("broken seam");
          },
        };
        const models = assets.setLoader("model3d", loader);
        const images = assets.setLoader("texture", loader);
        const walls = assets.asset("model3d", "wall");
        const edge = assets.asset("model3d", "edge");
        const paint = assets.texture("paint");
        const visible = () => [models.get(walls)!, images.get(paint)!, models.get(edge)!];
        const roots = [
          { asset: "model3d", path: "wall" },
          { asset: "texture", path: "paint" },
          { asset: "model3d", path: "edge" },
        ];
        yield* assets.whenLoaded();
        const old = visible();
        const scope = yield* Scope.make();
        const pinned = yield* assets
          .prefetch({ id: "gate", revision: "0", roots: [roots[1]!] })
          .pipe(Scope.provide(scope));
        const start = function* () {
          const name = String(++revision);
          expect(
            assets.reloadGroup(
              { id: "gate", revision: name, roots },
              {
                ready: () => events.push(name + " ready"),
                commit: () => {
                  events.push(name + " commit");
                  return true;
                },
                failed: (failure) => events.push(failure.message),
                cancelled: () => events.push(name + " cancelled"),
              },
            ),
          ).toBe(true);
          yield* Effect.yieldNow;
        };
        const finish = function* (...keys: string[]) {
          for (const key of keys) yield* Deferred.succeed(pending.get(key)!, key);
          yield* Effect.yieldNow;
        };
        yield* start();
        yield* finish("wall1", "edge1");
        assets.advance(0);
        expect(visible()).toEqual(old);
        expect(events).toEqual([]);
        yield* start();
        yield* finish("paint1", "wall2", "edge2");
        yield* Deferred.fail(pending.get("paint2")!, new Error("bad paint"));
        yield* Effect.yieldNow;
        assets.advance(0);
        expect(visible()).toEqual(old);
        expect(events).toEqual(["1 cancelled", expect.stringMatching(/gate.*2.*paint.*bad paint/)]);
        yield* start();
        yield* finish("wall3", "paint3", "edge3");
        assets.advance(0);
        expect(visible()).toEqual(old);
        expect(events.at(-1)).toMatch(/gate.*3.*edge.*broken seam/);
        expect(pinned.inspect().kind).toBe("ready");
        yield* start();
        yield* finish("wall4", "paint4", "edge4");
        expect(visible()).toEqual(old);
        assets.advance(0);
        expect(events.slice(-2)).toEqual(["4 ready", "4 commit"]);
        const next = ["wall4", "paint4", "edge4"];
        expect(visible()).toEqual(next);
        expect(reads).toEqual([next, next]);
        expect(pinned.inspect().kind).toBe("invalidated");
        expect(released.toSorted()).toEqual(
          [
            "wall0",
            "edge0",
            "wall1",
            "edge1",
            "paint1",
            "wall2",
            "edge2",
            "wall3",
            "edge3",
            "paint3",
          ].sort(),
        );
        yield* Scope.close(scope, Exit.void);
        expect(released.at(-1)).toBe("paint0");
      }),
    ));

  test("a commit that supersedes another ready group defers its replacement to the next frame", () =>
    runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        let version = 0;
        const model = assets.setLoader("model3d", {
          load: () => Effect.succeed(version),
          unload() {},
          fileChanged() {},
        });
        const house = assets.asset("model3d", "house");
        const tree = assets.asset("model3d", "tree");
        yield* assets.whenLoaded();
        const revisions = () => [model.get(house), model.get(tree)];
        const events: string[] = [];
        version = 1;
        assets.reload("model3d", "house", {
          ready: () => events.push("house"),
          failed: (error) => {
            throw error;
          },
          commit() {
            version = 2;
            return assets.reload("model3d", "tree");
          },
        });
        assets.reload("model3d", "tree", {
          ready: () => events.push("tree"),
          cancelled: () => events.push("cancelled"),
          failed: (error) => {
            throw error;
          },
          commit: () => true,
        });
        yield* Effect.yieldNow;
        expect(events).toEqual(["house", "tree"]);
        assets.advance(0);
        expect(events.at(-1)).toBe("cancelled");
        expect(revisions()).toEqual([1, 0]);
        yield* Effect.yieldNow;
        assets.advance(0);
        expect(revisions()).toEqual([1, 2]);
      }),
    ));

  test("a cancellation callback can supersede the incoming pair before it starts loading", () =>
    runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        const released: string[] = [];
        const events: string[] = [];
        let revision = 0;
        const models = assets.setLoader("model3d", {
          load: (path) => Effect.succeed(path + revision),
          fileChanged() {},
          unload: (value: string) => void released.push(value),
        });
        const roots = ["a", "b"].map((path) => ({ asset: "model3d", path }));
        const handles = roots.map(({ path }) => assets.asset("model3d", path));
        yield* assets.whenLoaded(handles);
        const reload = (version: number) => {
          revision = version;
          assets.reloadGroup(
            { id: "pair", revision: String(version), roots },
            {
              ready: () => events.push("ready " + version),
              cancelled() {
                events.push("cancelled " + version);
                if (version === 1) reload(3);
              },
              failed(error) {
                throw error;
              },
              commit() {
                events.push("commit " + version);
                return true;
              },
            },
          );
        };
        reload(1);
        yield* Effect.yieldNow;
        reload(2);
        yield* Effect.yieldNow;
        assets.advance(0);
        expect(events).toEqual(["ready 1", "cancelled 1", "cancelled 2", "ready 3", "commit 3"]);
        expect(handles.map(models.get)).toEqual(["a3", "b3"]);
        expect(released.toSorted()).toEqual(["a0", "a1", "b0", "b1"]);
      }),
    ));

  test("a synchronous failure stops the rest of a group and a throwing observer releases every candidate", () =>
    runTest(
      Effect.gen(function* () {
        configureLogging({ level: "error", sinks: [ringSink(4)] });
        yield* Effect.addFinalizer(() => Effect.sync(() => configureLogging({ level: "warning" })));
        const assets = yield* createAssets;
        const reads: string[] = [];
        const unloaded: string[] = [];
        const failures: string[] = [];
        let version = 0;
        const models = assets.setLoader("model3d", {
          load(path) {
            reads.push(path + version);
            if (path === "a" && version === 1) return Effect.fail(new Error("bad mesh"));
            return Effect.succeed(path + version);
          },
          fileChanged() {},
          unload: (model: string) => void unloaded.push(model),
        });
        const roots = ["a", "b"].map((path) => ({ asset: "model3d", path }));
        const handles = roots.map(({ path }) => assets.asset("model3d", path));
        yield* assets.whenLoaded();
        const replace = () =>
          assets.reloadGroup(
            { id: "pair", revision: String(++version), roots },
            {
              ready() {
                if (version === 2) throw new Error("stale editor");
              },
              commit() {
                if (version === 3) throw new Error("invalid seam");
                return true;
              },
              failed: (cause) => failures.push(cause.message),
            },
          );
        expect(replace()).toBe(true);
        yield* Effect.yieldNow;
        expect(reads).toEqual(["a0", "b0", "a1"]);
        expect(replace()).toBe(true);
        yield* Effect.yieldNow;
        assets.advance(0);
        expect(failures).toEqual([
          expect.stringMatching(/pair@1.*bad mesh/),
          "pair@2: stale editor",
        ]);
        expect(unloaded.toSorted()).toEqual(["a2", "b2"]);
        expect(handles.map(models.get)).toEqual(["a0", "b0"]);
        expect(replace()).toBe(true);
        yield* Effect.yieldNow;
        assets.advance(0);
        expect(failures.at(-1)).toBe("pair@3: invalid seam");
        expect(handles.map(models.get)).toEqual(["a0", "b0"]);
        expect(unloaded.toSorted()).toEqual(["a2", "a3", "b2", "b3"]);
        expect(replace()).toBe(true);
        yield* Effect.yieldNow;
        assets.advance(0);
        expect(handles.map(models.get)).toEqual(["a4", "b4"]);
      }),
    ));

  test("a changed external dependency cancels publication even when its successor is in the same frame", () =>
    runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        const events: string[] = [];
        let revision = 0;
        const models = assets.setLoader("model3d", {
          load(_path, needs) {
            needs(() => assets.texture("paint"));
            return Effect.succeed(revision);
          },
          unload: (value) => events.push("retired " + value),
          fileChanged() {},
        });
        const images = assets.setLoader("texture", {
          load: () => Effect.succeed(revision),
          unload() {},
          fileChanged() {},
        });
        const wall = assets.asset("model3d", "wall");
        const paint = assets.texture("paint");
        yield* assets.whenLoaded();
        revision = 1;
        const ready = yield* Deferred.make<void>();
        expect(
          assets.reloadGroup(
            { id: "house", revision: "1", roots: [{ asset: "model3d", path: "wall" }] },
            {
              ready: () => Deferred.doneUnsafe(ready, Effect.void),
              failed: (cause) => Deferred.doneUnsafe(ready, Effect.die(cause)),
              cancelled: () => events.push("cancelled"),
              commit: () => true,
            },
          ),
        ).toBe(true);
        yield* Deferred.await(ready);
        assets.reload("texture", "paint");
        yield* Effect.yieldNow;
        assets.advance(0);
        expect([models.get(wall), images.get(paint)]).toEqual([0, 1]);
        expect(events.toSorted()).toEqual(["cancelled", "retired 1"]);
      }),
    ));

  test("a replacement waiting on a shared dependency releases its candidate on supersession", () =>
    runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        const images = manualLoader();
        assets.setLoader("texture", images.loader);
        const retired: number[] = [];
        let revision = 0;
        const models = assets.setLoader("model3d", {
          load(_path, needs) {
            if (revision === 1) needs(() => assets.texture("slow"));
            return Effect.succeed(revision);
          },
          fileChanged() {},
          unload: (value) => void retired.push(value),
        });
        const wall = assets.asset("model3d", "wall");
        yield* assets.whenLoaded();
        const image = assets.texture("slow");
        const reload = () =>
          assets.reloadGroup({
            id: "gate",
            revision: String(++revision),
            roots: [{ asset: "model3d", path: "wall" }],
          });
        expect(reload()).toBe(true);
        yield* Effect.yieldNow;
        assets.advance(0);
        expect(models.get(wall)).toBe(0);
        expect(reload()).toBe(true);
        yield* Effect.yieldNow;
        assets.advance(0);
        expect(models.get(wall)).toBe(2);
        expect(retired.toSorted()).toEqual([0, 1]);
        expect(assets.status(image).state).toBe("pending");
        images.finish("slow");
        yield* assets.whenLoaded([image]);
        assets.advance(0);
        expect(retired.toSorted()).toEqual([0, 1]);
      }),
    ));

  test("a superseded upload retains its candidate until the device work finishes", () =>
    runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        const retired: number[] = [];
        let revision = 0;
        const upload = Promise.withResolvers<void>();
        const submitted = yield* Deferred.make<void>();
        const retiredOld = yield* Deferred.make<void>();
        const models = assets.setLoader("model3d", {
          load: () => Effect.succeed(revision),
          fileChanged() {},
          interruptibleReload: true,
          stageReplacement: () => ({
            current: () => true,
            prepare: async (value) => {
              if (value === 1) {
                Deferred.doneUnsafe(submitted, Effect.void);
                await upload.promise;
              }
            },
          }),
          unload(value) {
            retired.push(value);
            if (value === 1) Deferred.doneUnsafe(retiredOld, Effect.void);
          },
        });
        const wall = assets.asset("model3d", "wall");
        yield* assets.whenLoaded();
        const ready = yield* Deferred.make<void>();
        const events: string[] = [];
        const reload = () =>
          assets.reloadGroup(
            {
              id: "building",
              revision: String(++revision),
              roots: [{ asset: "model3d", path: "wall" }],
            },
            {
              cancelled: () => events.push("cancelled"),
              failed: (error) => Deferred.doneUnsafe(ready, Effect.die(error)),
              ready: () => Deferred.doneUnsafe(ready, Effect.void),
              commit: () => true,
            },
          );
        expect(reload()).toBe(true);
        yield* Deferred.await(submitted);
        expect(reload()).toBe(true);
        yield* Deferred.await(ready);
        assets.advance(0);
        expect(models.get(wall)).toBe(2);
        const during = retired.slice();
        upload.resolve();
        yield* Deferred.await(retiredOld);
        expect(during).toEqual([0]);
        expect(retired).toEqual([0, 1]);
        expect(events).toEqual(["cancelled"]);
        assets.advance(0);
        expect(models.get(wall)).toBe(2);
      }),
    ));

  test("a deferred first read frees the loader and keeps its waiters through a veto", () =>
    runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        const entered = yield* Deferred.make<void>();
        const stopped = yield* Deferred.make<void>();
        const published = yield* Deferred.make<void>();
        const ready = yield* Deferred.make<void>();
        let revision = "initial";
        const reads: string[] = [];
        const models = assets.setLoader("model3d", {
          load() {
            reads.push(revision);
            if (revision !== "initial") return Effect.succeed(revision);
            return Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
            );
          },
          fileChanged() {},
          unload() {},
        });
        const handle = assets.asset("model3d", "house");
        const reader = yield* Effect.forkScoped(
          Effect.map(assets.whenLoaded([handle]), () => models.get(handle)),
          { startImmediately: true },
        );
        yield* Deferred.await(entered);
        const clear = assets.deferLoad(handle, Deferred.await(published));
        yield* Deferred.await(stopped);
        expect(reader.pollUnsafe()).toBeUndefined();
        revision = "candidate";
        expect(
          assets.reloadGroup({
            id: "building",
            revision: "1",
            roots: [{ asset: "model3d", path: "house" }],
          }),
        ).toBe(false);
        expect(
          assets.reload("model3d", "house", {
            ready: () => Deferred.doneUnsafe(ready, Effect.void),
            commit: () => false,
            failed: (error) => Deferred.doneUnsafe(ready, Effect.die(error)),
          }),
        ).toBe(true);
        yield* Deferred.await(ready);
        expect(reader.pollUnsafe()).toBeUndefined();
        assets.advance(0);
        expect(assets.status(handle).state).toBe("pending");
        revision = "published";
        clear();
        yield* Deferred.succeed(published, undefined);
        expect(yield* Fiber.join(reader)).toBe("published");
        expect(reads).toEqual(["initial", "candidate", "published"]);
      }),
    ));

  test.each(["success", "failure", "reload", "install"])(
    "a vetoed first read observes synchronous %s in its cancellation callback",
    (outcome) =>
      runTest(
        Effect.gen(function* () {
          const assets = yield* createAssets;
          const published = yield* Deferred.make<void, Error>();
          const ready = yield* Deferred.make<void>();
          const reads: string[] = [];
          const unloaded: string[] = [];
          let revision = "candidate";
          const models = assets.setLoader("model3d", {
            load() {
              reads.push(revision);
              return Effect.succeed(revision);
            },
            fileChanged() {},
            unload: (value) => void unloaded.push(value),
          });
          const handle = assets.asset("model3d", "house");
          const clear = assets.deferLoad(handle, Deferred.await(published));
          const reader = yield* Effect.forkScoped(assets.whenLoaded([handle]), {
            startImmediately: true,
          });
          assets.reload("model3d", "house", {
            ready: () => Deferred.doneUnsafe(ready, Effect.void),
            commit: () => false,
            cancelled() {
              clear();
              revision = "published";
              if (outcome === "reload") assets.reload("model3d", "house");
              if (outcome === "install") models.replace("house", () => revision);
              Deferred.doneUnsafe(
                published,
                outcome === "success" ? Effect.void : Effect.fail(new Error("publication failed")),
              );
            },
            failed: (error) => Deferred.doneUnsafe(ready, Effect.die(error)),
          });
          yield* Deferred.await(ready);
          assets.advance(0);
          expect(unloaded).toEqual(["candidate"]);
          if (outcome === "failure") {
            const error = yield* Effect.flip(Fiber.join(reader));
            expect(error.message).toContain("publication failed");
            expect(assets.status(handle).state).toBe("failed");
            expect(reads).toEqual(["candidate"]);
            yield* assets.whenLoaded([handle]);
          } else yield* Fiber.join(reader);
          expect(assets.status(handle).state).toBe("loaded");
          expect(models.get(handle)).toBe("published");
          expect(reads).toEqual(outcome === "install" ? ["candidate"] : ["candidate", "published"]);
        }),
      ),
  );

  test.each(["ordinary", "deferred", "reentrant"])(
    "a throwing cancellation callback settles the vetoed first read (%s)",
    (mode) =>
      runTest(
        Effect.gen(function* () {
          const ring = ringSink(4);
          configureLogging({ level: "error", sinks: [ring] });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => configureLogging({ level: "warning" })),
          );
          const assets = yield* createAssets;
          const ready = yield* Deferred.make<void>();
          const unloaded: string[] = [];
          let revision = "initial";
          const models = assets.setLoader("model3d", {
            load: () => (revision === "initial" ? Effect.never : Effect.succeed(revision)),
            fileChanged() {},
            unload: (value) => void unloaded.push(value),
          });
          const handle = assets.declare("model3d", "house");
          const clear = mode === "ordinary" ? undefined : assets.deferLoad(handle, Effect.never);
          const reader = yield* Effect.forkScoped(assets.whenLoaded([handle]), {
            startImmediately: true,
          });
          revision = "candidate";
          assets.reload("model3d", "house", {
            ready: () => Deferred.doneUnsafe(ready, Effect.void),
            commit: () => false,
            cancelled() {
              clear?.();
              revision = "published";
              if (mode === "reentrant") assets.reload("model3d", "house");
              throw new Error("editor cleanup failed");
            },
            failed: (error) => Deferred.doneUnsafe(ready, Effect.die(error)),
          });
          yield* Deferred.await(ready);
          assets.advance(0);
          expect(unloaded).toEqual(["candidate"]);
          if (mode === "reentrant") yield* Fiber.join(reader);
          else {
            expect(assets.status(handle).state).toBe("failed");
            const error = yield* Effect.flip(Fiber.join(reader));
            expect(error.message).toContain(
              'model3d "house" failed to load: editor cleanup failed',
            );
            yield* assets.whenLoaded([handle]);
          }
          expect(models.get(handle)).toBe("published");
          expect(String(ring.records()[0]?.properties["error"])).toContain("editor cleanup failed");
        }),
      ),
  );

  test.each(["ordinary", "staged", "abandoned"])(
    "a superseding reload drops the previous editor's cancelled first read (%s)",
    (mode) =>
      runTest(
        Effect.gen(function* () {
          const assets = yield* createAssets;
          const published = yield* Deferred.make<void, Error>();
          const first = yield* Deferred.make<void>();
          const second = yield* Deferred.make<void>();
          const unloaded: string[] = [];
          let revision = "old";
          const models = assets.setLoader("model3d", {
            load: () => Effect.succeed(revision),
            fileChanged() {},
            unload: (value) => void unloaded.push(value),
          });
          const handle = assets.declare("model3d", "house");
          const clear = assets.deferLoad(handle, Deferred.await(published));
          const reader = yield* Effect.forkScoped(assets.whenLoaded([handle]), {
            startImmediately: true,
          });
          assets.reload("model3d", "house", {
            ready: () => Deferred.doneUnsafe(first, Effect.void),
            failed: (error) => Deferred.doneUnsafe(first, Effect.die(error)),
            commit: () => true,
            cancelled() {
              clear();
              if (mode !== "abandoned")
                Deferred.doneUnsafe(published, Effect.fail(new Error("old edit cancelled")));
            },
          });
          yield* Deferred.await(first);
          revision = "new";
          if (mode === "staged") {
            assets.reload("model3d", "house", {
              ready: () => Deferred.doneUnsafe(second, Effect.void),
              failed: (error) => Deferred.doneUnsafe(second, Effect.die(error)),
              commit: () => false,
            });
            yield* Deferred.await(second);
            assets.advance(0);
          } else assets.reload("model3d", "house");
          yield* Fiber.join(reader);
          expect(assets.status(handle).state).toBe(mode === "staged" ? "released" : "loaded");
          expect(models.get(handle)).toBe(mode === "staged" ? undefined : "new");
          expect(unloaded).toEqual(mode === "staged" ? ["old", "new"] : ["old"]);
        }),
      ),
  );

  test("a deferred first read stays cold until requested and can fail before loader admission", () =>
    runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        const published = yield* Deferred.make<void, Error>();
        const reads: string[] = [];
        const models = assets.setLoader("model3d", {
          load(path) {
            reads.push(path);
            return Effect.succeed(path);
          },
          unload() {},
        });
        const handle = assets.declare("model3d", "house");
        const ready = Deferred.await(published);
        const previous = assets.deferLoad(handle, ready);
        const clear = assets.deferLoad(handle, ready);
        previous();
        expect(assets.status(handle).state).toBe("released");
        const reader = yield* Effect.forkScoped(assets.whenLoaded([handle]), {
          startImmediately: true,
        });
        expect(assets.status(handle).state).toBe("pending");
        clear();
        yield* Deferred.fail(published, new Error("rejected edit"));
        const error = yield* Effect.flip(Fiber.join(reader));
        expect(error.message).toContain("rejected edit");
        expect(assets.status(handle).state).toBe("failed");
        expect(reads).toEqual([]);
        yield* assets.whenLoaded([handle]);
        expect(models.get(handle)).toBe("house");
        expect(reads).toEqual(["house"]);
      }),
    ));

  test("a staged reload during the first load waits for decoding and frame validation", () =>
    runTest(
      Effect.gen(function* () {
        configureLogging({ level: "error", sinks: [ringSink(2)] });
        yield* Effect.addFinalizer(() => Effect.sync(() => configureLogging({ level: "warning" })));
        const assets = yield* createAssets;
        const events: string[] = [];
        const unloaded: number[] = [];
        let version = 0;
        const binding = assets.setLoader("model3d", {
          load: () =>
            version === 1 ? Effect.fail(new Error("decode failed")) : Effect.succeed(version),
          unload: (value) => void unloaded.push(value),
          fileChanged: () => void version++,
          validateReplacement(_, value) {
            events.push("validate " + value);
            if (value === 2) throw new Error("incompatible");
          },
        });
        const path = "a.glb";
        const handle = assets.byPath("model3d", path);
        const reload = () => {
          const ready = Deferred.makeUnsafe<void>();
          assets.reload("model3d", path, {
            ready() {
              events.push("ready");
              Deferred.doneUnsafe(ready, Effect.void);
            },
            commit() {
              events.push("commit");
              return true;
            },
            failed(error) {
              events.push(error.message);
            },
            cancelled() {
              events.push("cancelled");
            },
          });
          return Deferred.await(ready);
        };
        reload();
        expect(yield* Effect.flip(assets.whenLoaded())).toBeInstanceOf(AssetLoadError);
        assets.advance(0);
        expect(events).toEqual([expect.stringContaining("decode failed")]);
        expect(assets.status(handle).state).toBe("failed");

        events.length = 0;
        yield* reload();
        expect(binding.get(handle)).toBeUndefined();
        assets.advance(0);
        expect(events).toEqual(["ready", "validate 2", expect.stringContaining("incompatible")]);
        expect(assets.status(handle).state).toBe("failed");
        expect(unloaded).toEqual([2]);

        events.length = 0;
        yield* reload();
        const waiter = yield* Effect.forkScoped(assets.whenLoaded([handle]));
        yield* Effect.yieldNow;
        expect(waiter.pollUnsafe()).toBeUndefined();
        yield* reload();
        expect(events).toEqual(["ready", "cancelled", "ready"]);
        expect(assets.status(handle).state).toBe("pending");
        assets.advance(0);
        yield* Fiber.join(waiter);
        expect(events).toEqual(["ready", "cancelled", "ready", "validate 4", "commit"]);
        expect(binding.get(handle)).toBe(4);
        expect(unloaded).toEqual([2, 3]);
        expect(assets.failures()).toEqual([]);
      }),
    ));

  test("releasing a staged first load cancels publication and frees the decoded value once", () =>
    runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        const events: string[] = [];
        const ready = yield* Deferred.make<void>();
        const loader = assets.setLoader("model3d", {
          load: () => Effect.succeed("model"),
          unload: (value) => void events.push("unload " + value),
          fileChanged() {},
          inUse: () => false,
        });
        const handle = assets.byPath("model3d", "a.glb");
        const staged = {
          ready: () => Deferred.doneUnsafe(ready, Effect.void),
          commit() {
            events.push("commit");
            return true;
          },
          failed: (error: Error) => events.push(error.message),
          cancelled: () => events.push("cancelled"),
        };
        assets.reload("model3d", "a.glb", staged);
        assets.advance(1);
        assets.advance(1);
        yield* Deferred.await(ready);
        const waiter = yield* Effect.forkScoped(assets.whenLoaded());
        yield* Effect.yieldNow;
        expect(waiter.pollUnsafe()).toBeUndefined();
        assets.releaseUnused();
        yield* Fiber.join(waiter);
        assets.advance(0);
        expect(assets.status(handle).state).toBe("released");
        expect(assets.reload("model3d", "a.glb", staged)).toBe(false);
        loader.release();
        expect(events).toEqual(["cancelled", "unload model"]);
      }),
    ));

  test("a file that changes while its scene is left frees the old and the new value", () =>
    runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        const { loader, unloaded, finish } = manualLoader();
        let version = 1;
        const images = assets.setLoader("texture", {
          ...loader,
          load: (path, needs) =>
            loader.load(path, needs).pipe(Effect.map((img) => `${img} v${version}`)),
          inUse: () => false,
          fileChanged: () => void version++,
        });
        const hero = assets.texture("hero.png");
        yield* Effect.yieldNow;
        finish("hero.png");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        assets.reload("texture", "hero.png");
        assets.release([hero]);
        for (let i = 0; i < 3; i++) assets.advance(1);
        yield* Effect.yieldNow;
        finish("hero.png");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assets.advance(1);
        expect(unloaded).toEqual(["image of hero.png v1", "image of hero.png v2"]);
        expect(assets.status(hero).state).toBe("released");

        images.get(hero);
        yield* Effect.yieldNow;
        finish("hero.png");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(images.get(hero)).toBe("image of hero.png v2");
      }),
    ));

  test("releasing a loader unloads loaded values and interrupts downloads still in flight", () =>
    runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        const { loader, finish, unloaded } = manualLoader();
        const interrupted: string[] = [];
        const binding = assets.setLoader<string>("texture", {
          load: (path, needs) =>
            loader
              .load(path, needs)
              .pipe(Effect.onInterrupt(() => Effect.sync(() => void interrupted.push(path)))),
          unload: loader.unload,
        });
        const a = assets.texture("a.png");
        assets.texture("b.png");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        finish("a.png");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        binding.release();
        finish("b.png");
        yield* Effect.yieldNow;
        expect(unloaded).toEqual(["image of a.png"]);
        expect(interrupted).toEqual(["b.png"]);
        expect(binding.get(a)).toBeUndefined();
        expect(assets.status(a).state).toBe("pending");
      }),
    ));

  test("closing the asset registry frees loaded resources and replacements waiting for a frame", () =>
    runTest(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const assets = yield* createAssets.pipe(Scope.provide(scope));
        const ready = yield* Deferred.make<void>();
        const resident = new Set<string>();
        let version = 1;
        const binding = assets.setLoader("texture", {
          load: () =>
            Effect.gen(function* () {
              const texture = `texture ${version}`;
              resident.add(texture);
              if (version === 2) yield* Deferred.succeed(ready, undefined);
              return texture;
            }),
          unload: (texture) => void resident.delete(texture),
          fileChanged: () => void version++,
        });
        const hero = assets.texture("hero.png");
        yield* assets.whenLoaded([hero]);
        expect(assets.reload("texture", "hero.png")).toBe(true);
        yield* Deferred.await(ready);

        yield* Scope.close(scope, Exit.void);
        expect(resident.size).toBe(0);
        expect(binding.get(hero)).toBeUndefined();
      }),
    ));

  test("waiters follow a replaced pending load and are interrupted when the registry scope closes", () =>
    runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        const { loader, finish } = manualLoader();
        let version = 1;
        const binding = assets.setLoader("texture", {
          ...loader,
          load: (path, needs) =>
            loader.load(path, needs).pipe(Effect.map((img) => `${img} v${version}`)),
          fileChanged: () => void version++,
        });
        const hero = assets.texture("hero.png");
        const r1 = yield* Effect.forkDetach(assets.whenLoaded([hero]));
        const r2 = yield* Effect.forkDetach(assets.whenLoaded([hero]));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        expect(assets.reload("texture", "hero.png")).toBe(true);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect([r1.pollUnsafe(), r2.pollUnsafe()]).toEqual([undefined, undefined]);

        finish("hero.png");
        yield* Fiber.join(r1);
        yield* Fiber.join(r2);
        expect(binding.get(hero)).toBe("image of hero.png v2");

        const scope = yield* Scope.make();
        const closingAssets = yield* createAssets.pipe(Scope.provide(scope));
        closingAssets.setLoader("texture", manualLoader().loader);
        const boss = closingAssets.texture("boss.png");
        const w1 = yield* Effect.forkDetach(closingAssets.whenLoaded([boss]));
        const w2 = yield* Effect.forkDetach(closingAssets.whenLoaded([boss]));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        yield* Scope.close(scope, Exit.void);
        const [exit1, exit2] = yield* Effect.all([Fiber.await(w1), Fiber.await(w2)]);
        expect(Exit.isFailure(exit1) && Cause.hasInterruptsOnly(exit1.cause)).toBe(true);
        expect(Exit.isFailure(exit2) && Cause.hasInterruptsOnly(exit2.cause)).toBe(true);
        expect(closingAssets.status(boss).state).toBe("pending");
      }),
    ));

  test("failed initial load and reload log structured records with readable error messages instead of undefined", () =>
    runTest(
      Effect.gen(function* () {
        const ring = ringSink(20);
        configureLogging({ level: "error", sinks: [ring], repeatsPerSecond: null });
        try {
          const assets = yield* createAssets;
          let shouldFail = false;
          assets.setLoader("texture", {
            load: (path) =>
              Effect.suspend(() =>
                path === "bad.png" || shouldFail
                  ? Effect.fail(new Error("missing file"))
                  : Effect.succeed(`loaded:${path}`),
              ),
            unload() {},
            fileChanged() {},
          });
          assets.texture("bad.png");
          const good = assets.texture("good.png");
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          shouldFail = true;
          expect(assets.reload("texture", "good.png")).toBe(true);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          expect(assets.status(good).state).toBe("loaded");
          const records = ring.records();
          expect(records).toHaveLength(2);
          for (const record of records) {
            expect(record.message.some((part) => part === undefined)).toBe(false);
            const error = record.properties["error"];
            expect(error).toBeInstanceOf(Error);
            expect(String(error)).toContain("failed to load: missing file");
          }
          expect(String(records[0]!.properties["error"])).toContain('"bad.png"');
          expect(String(records[1]!.properties["error"])).toContain('"good.png"');
        } finally {
          configureLogging({ level: "warning" });
        }
      }),
    ));
});

test("a pending preparation cannot accept a different first load at the same handle", () =>
  runTest(
    Effect.gen(function* () {
      const assets = yield* createAssets;
      const started = yield* Deferred.make<void>();
      const binding = assets.setLoader("image", {
        load: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
        unload(_value: string) {},
      });
      const group = { id: "paint", revision: "1", roots: [{ asset: "image", path: "wall" }] };
      const first = yield* assets.prefetch(group).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const handle = binding.replace("wall", () => "replacement");
      const exit = yield* Fiber.await(first);
      expect(Exit.findErrorOption(exit)).toMatchObject({
        value: { reason: "invalidated", subject: "paint" },
      });
      const next = yield* assets.prefetch({ ...group, revision: "2" });
      expect(next.inspect()).toEqual({ kind: "ready", evidence: [handle] });
    }),
  ));

test("scoped prefetch shares work and terminally revokes replaced or closed evidence", () =>
  runTest(
    Effect.gen(function* () {
      const assets = yield* createAssets;
      const { loader, finish, unloaded } = manualLoader();
      const load = spyOn(loader, "load");
      const binding = assets.setLoader("image", loader);
      const handle = assets.declare("image", "dawn");
      const group = { id: "sky", revision: "1", roots: [{ asset: "image", path: "dawn" }] };
      expect(assets.status(handle).state).toBe("released");
      const a = yield* Scope.make();
      const first = yield* assets.prefetch(group).pipe(Scope.provide(a), Effect.forkChild);
      const b = yield* Scope.make();
      const second = yield* assets.prefetch(group).pipe(Scope.provide(b), Effect.forkChild);
      while (!load.mock.calls.length) yield* Effect.yieldNow;
      yield* Scope.close(a, Exit.void);
      expect(Exit.isFailure(yield* Fiber.await(first))).toBe(true);
      finish("dawn");
      const ready = yield* Fiber.join(second);
      expect(load).toHaveBeenCalledTimes(1);
      expect(ready.inspect()).toEqual({ kind: "ready", evidence: [handle] });
      binding.replace("dawn", () => "new image");
      expect(ready.inspect().kind).toBe("invalidated");
      expect(unloaded).toEqual([]);
      yield* Scope.close(b, Exit.void);
      expect(unloaded).toEqual(["image of dawn"]);
      const closed = yield* Effect.scoped(assets.prefetch(group));
      expect(closed.inspect().kind).toBe("invalidated");
    }),
  ));

test.each(["whenLoaded", "whenLoaded all", "retain", "byPath", "get", "getReady"])(
  "%s takes ownership of an in-flight speculative transfer",
  (reader) =>
    runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        const { loader, finish, unloaded } = manualLoader();
        const load = spyOn(loader, "load");
        const started = yield* Deferred.make<void>();
        const binding = assets.setLoader("image", {
          ...loader,
          load: (path, needs) =>
            Deferred.succeed(started, undefined).pipe(Effect.andThen(loader.load(path, needs))),
        });
        const handle = assets.declare("image", "sky");
        const scope = yield* Scope.make();
        const prefetch = yield* assets
          .prefetch({ id: "day", revision: "1", roots: [{ asset: "image", path: "sky" }] })
          .pipe(Scope.provide(scope), Effect.forkChild);
        yield* Deferred.await(started);
        const release = reader === "retain" ? assets.retain([handle]) : undefined;
        if (reader === "get" || reader === "getReady")
          expect(binding[reader](handle)).toBeUndefined();
        if (reader === "byPath") expect(assets.byPath("image", "sky")).toBe(handle);
        const waiter =
          reader === "whenLoaded" || reader === "whenLoaded all"
            ? yield* Effect.forkChild(
                assets.whenLoaded(reader === "whenLoaded" ? [handle] : undefined),
                { startImmediately: true },
              )
            : undefined;
        yield* Scope.close(scope, Exit.void);
        expect(Exit.isFailure(yield* Fiber.await(prefetch))).toBe(true);
        release?.();
        expect(assets.status(handle).state).toBe("pending");
        expect(waiter?.pollUnsafe()).toBeUndefined();
        finish("sky");
        if (waiter) yield* Fiber.join(waiter);
        else yield* assets.whenLoaded([handle]);
        expect(assets.status(handle).state).toBe("loaded");
        expect(binding.get(handle)).toBe("image of sky");
        expect(load).toHaveBeenCalledTimes(1);
        binding.release();
        expect(unloaded).toEqual(["image of sky"]);
      }),
    ),
);

test("reloading a prefetched asset adopts a dependency shared with the old revision", () =>
  runTest(
    Effect.gen(function* () {
      const assets = yield* createAssets;
      const { loader, finish } = manualLoader();
      const load = spyOn(loader, "load");
      const images = assets.setLoader("image", { ...loader, inUse: () => false });
      const maps = assets.setLoader("map", {
        load: (_, needs) => Effect.sync(() => needs(() => assets.asset("image", "clouds"))),
        fileChanged() {},
        unload() {},
      });
      const map = assets.declare("map", "ridge");
      const image = assets.declare("image", "clouds");
      finish("clouds");
      yield* Effect.scoped(
        assets.prefetch({ id: "ridge", revision: "1", roots: [{ asset: "map", path: "ridge" }] }),
      );
      assets.advance(1);
      assets.advance(1);
      expect(assets.status(map).state).toBe("loaded");
      expect(assets.status(image).state).toBe("released");
      const ready = yield* Deferred.make<void>();
      assets.reload("map", "ridge", {
        ready: () => Deferred.doneUnsafe(ready, Effect.void),
        commit: () => true,
        failed: (error) => Deferred.doneUnsafe(ready, Effect.die(error)),
      });
      yield* Deferred.await(ready);
      assets.advance(0);
      expect(assets.status(image).state).toBe("pending");
      finish("clouds");
      yield* assets.whenLoaded([map]);
      expect(maps.getReady(map)).toBe(image);
      expect(images.get(image)).toBe("image of clouds");
      expect(load).toHaveBeenCalledTimes(2);
    }),
  ));

test("getReady adopts every pending dependency even when the first one is missing", () =>
  runTest(
    Effect.gen(function* () {
      const assets = yield* createAssets;
      const { loader, finish, unloaded } = manualLoader();
      const load = spyOn(loader, "load");
      const images = assets.setLoader("image", { ...loader, inUse: () => false });
      const paths = ["albedo", "normal"];
      const handles = paths.map((path) => assets.declare("image", path));
      const pages = assets.setLoader("page", loader);
      const page = pages.replace("page", () => "images", handles);
      const maps = assets.setLoader("map", loader);
      const map = maps.replace("valley", () => "ready", [page]);
      const scope = yield* Scope.make();
      const request = yield* assets
        .prefetch({ id: "level", revision: "1", roots: [{ asset: "map", path: "valley" }] })
        .pipe(Scope.provide(scope), Effect.forkChild);
      while (load.mock.calls.length < paths.length) yield* Effect.yieldNow;
      expect(maps.getReady(map)).toBeUndefined();
      yield* Scope.close(scope, Exit.void);
      expect(Exit.isFailure(yield* Fiber.await(request))).toBe(true);
      expect(handles.map((id) => assets.status(id).state)).toEqual(["pending", "pending"]);
      paths.forEach(finish);
      yield* assets.whenLoaded([map]);
      expect(maps.getReady(map)).toBe("ready");
      expect(load).toHaveBeenCalledTimes(2);
      images.release();
      expect(unloaded.toSorted()).toEqual(["image of albedo", "image of normal"]);
    }),
  ));

/** Both a loader and its newly discovered dependency are still downloading. */
const loadingMap = Effect.gen(function* () {
  const assets = yield* createAssets;
  const { loader, finish } = manualLoader();
  const started = yield* Deferred.make<void>();
  const interrupted = yield* Deferred.make<void>();
  assets.setLoader("image", {
    ...loader,
    inUse: () => false,
    load: (path, needs) =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(loader.load(path, needs)),
        Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
      ),
  });
  const maps = assets.setLoader("map", {
    ...loader,
    inUse: () => false,
    load: (path, needs) => {
      needs(() => assets.asset("image", "clouds"));
      return loader.load(path, needs);
    },
  });
  const map = assets.declare("map", "ridge");
  const image = assets.declare("image", "clouds");
  const scope = yield* Scope.make();
  const request = yield* assets
    .prefetch({ id: "level", revision: "1", roots: [{ asset: "map", path: "ridge" }] })
    .pipe(Scope.provide(scope), Effect.forkChild);
  yield* Deferred.await(started);
  const close = Scope.close(scope, Exit.void).pipe(Effect.andThen(Fiber.await(request)));
  return { assets, map, image, maps, interrupted, close, finish };
});

test.each(["get", "getReady", "whenLoaded"])(
  "%s takes over the dependencies of an in-flight speculative parent",
  (reader) =>
    runTest(
      Effect.gen(function* () {
        const { assets, maps, map, image, close, finish, interrupted } = yield* loadingMap;
        if (reader === "get" || reader === "getReady") expect(maps[reader](map)).toBeUndefined();
        const waiter =
          reader === "whenLoaded"
            ? yield* Effect.forkChild(assets.whenLoaded([map]), { startImmediately: true })
            : undefined;
        expect(Exit.isFailure(yield* close)).toBe(true);
        expect(assets.status(map).state).toBe("pending");
        if (reader === "getReady") {
          for (let i = 0; i < 3; i++) {
            assets.advance(1);
            expect(maps.getReady(map)).toBeUndefined();
            assets.releaseUnused(0);
          }
        }
        expect(assets.status(image).state).toBe("pending");
        finish("clouds");
        finish("ridge");
        if (waiter) yield* Fiber.join(waiter);
        else yield* assets.whenLoaded([map]);
        expect(maps.getReady(map)).toBe("image of ridge");
        expect(Deferred.isDoneUnsafe(interrupted)).toBe(false);
      }),
    ),
);

test.each(["cancel", "release", "replace", "share"])(
  "%s interrupts a discovered transfer only after it loses its last owner",
  (action) =>
    runTest(
      Effect.gen(function* () {
        const { assets, maps, image, close, interrupted } = yield* loadingMap;
        const drop =
          action === "share" ? assets.retain([image], { priority: "speculative" }) : undefined;
        if (action === "release") maps.release();
        if (action === "replace") maps.replace("ridge", () => "clear");
        yield* close;
        if (drop) {
          expect(assets.status(image).state).toBe("pending");
          drop();
        }
        expect(assets.status(image).state).toBe("released");
        yield* Deferred.await(interrupted);
      }),
    ),
);

test("a replacement can reuse its predecessor's in-flight dependency", () =>
  runTest(
    Effect.gen(function* () {
      const { assets, maps, map, image, close, finish } = yield* loadingMap;
      maps.replace("ridge", () => "rain", [image]);
      yield* close;
      expect(assets.status(image).state).toBe("pending");
      finish("clouds");
      yield* assets.whenLoaded([map]);
      expect(maps.getReady(map)).toBe("rain");
    }),
  ));

test("closing the last prefetch scope interrupts transfer and permits a fresh request", () =>
  runTest(
    Effect.gen(function* () {
      const assets = yield* createAssets;
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const binding = assets.setLoader("image", {
        load: () =>
          Deferred.isDoneUnsafe(interrupted)
            ? Effect.succeed("fresh")
            : Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
              ),
        unload() {},
      });
      const handle = assets.declare("image", "sky");
      const group = { id: "day", revision: "1", roots: [{ asset: "image", path: "sky" }] };
      const scope = yield* Scope.make();
      const request = yield* assets.prefetch(group).pipe(Scope.provide(scope), Effect.forkChild);
      yield* Deferred.await(started);
      expect(assets.status(handle).state).toBe("pending");
      expect(assets.declare("image", "sky")).toBe(handle);
      expect(assets.byPath("image", "sky", true)).toBe(handle);
      expect(assets.missingInSteps([handle])).toHaveLength(1);
      yield* Scope.close(scope, Exit.void);
      expect(Exit.isFailure(yield* Fiber.await(request))).toBe(true);
      expect(assets.status(handle).state).toBe("released");
      yield* Deferred.await(interrupted);
      yield* assets.prefetch(group);
      expect(binding.get(handle)).toBe("fresh");
    }),
  ));
