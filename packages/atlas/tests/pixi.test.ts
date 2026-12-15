import { describe, expect, spyOn, test } from "bun:test";
import { Assets, ImageSource, Texture } from "pixi.js";

import { createPixiAtlas, drawTextureFrame } from "../pixi/index";
import { type AtlasManifest, type AtlasSourceFallback, EMPTY_ATLAS_MANIFEST } from "../src/index";

interface TestSchema {
  readonly explosion: { readonly kind: "sequence"; readonly indices: 0 | 1; readonly length: 2 };
  readonly hitStar: { readonly kind: "sequence"; readonly indices: 0; readonly length: 1 };
  readonly hud: { readonly kind: "named"; readonly keys: "base" | "knob" };
}

function makeFakePageTexture(width: number, height: number, resolution = 1): Texture {
  const source = new ImageSource({
    resource: { width: width * resolution, height: height * resolution } as HTMLImageElement,
    resolution,
    autoGenerateMipmaps: false,
  });
  return new Texture({ source });
}

describe("createPixiAtlas", () => {
  const manifest: AtlasManifest = {
    pages: {
      "fx-0": {
        id: "fx-0",
        group: "fx",
        url: "/assets/_atlases/fx-0.abc.webp",
        width: 256,
        height: 128,
      },
      "hud-0": {
        id: "hud-0",
        group: "hud",
        url: "/assets/_atlases/hud-0.def.webp",
        width: 128,
        height: 128,
      },
    },
    entries: {
      explosion: {
        key: "explosion",
        kind: "sequence",
        group: "fx",
        resolution: 2,
        pageIds: ["fx-0"],
        order: ["0", "1"],
        frames: {
          "0": {
            page: "fx-0",
            x: 2,
            y: 4,
            width: 40,
            height: 36,
            sourceWidth: 64,
            sourceHeight: 64,
            trimX: 12,
            trimY: 14,
            trimmed: true,
          },
          "1": {
            page: "fx-0",
            x: 48,
            y: 4,
            width: 64,
            height: 64,
            sourceWidth: 64,
            sourceHeight: 64,
            trimX: 0,
            trimY: 0,
            trimmed: false,
          },
        },
      },
      hitStar: {
        key: "hitStar",
        kind: "sequence",
        group: "fx",
        resolution: 2,
        pageIds: ["fx-0"],
        order: ["0"],
        frames: {
          "0": {
            page: "fx-0",
            x: 120,
            y: 4,
            width: 32,
            height: 32,
            sourceWidth: 32,
            sourceHeight: 32,
            trimX: 0,
            trimY: 0,
            trimmed: false,
          },
        },
      },
      hud: {
        key: "hud",
        kind: "named",
        group: "hud",
        resolution: 1,
        pageIds: ["hud-0"],
        order: ["base", "knob"],
        frames: {
          base: {
            page: "hud-0",
            x: 1,
            y: 1,
            width: 60,
            height: 60,
            sourceWidth: 60,
            sourceHeight: 60,
            trimX: 0,
            trimY: 0,
            trimmed: false,
          },
          knob: {
            page: "hud-0",
            x: 65,
            y: 1,
            width: 32,
            height: 32,
            sourceWidth: 32,
            sourceHeight: 32,
            trimX: 0,
            trimY: 0,
            trimmed: false,
          },
        },
      },
    },
  };

  test("deduplicates concurrent shared-page loads, slices accurate frame/orig/trim, and ref-counts unload", async () => {
    const loads: { url: string; resolution: number }[] = [];
    const unloads: string[] = [];
    const atlas = createPixiAtlas<TestSchema>(manifest, {
      async loadPage(url, resolution) {
        loads.push({ url, resolution });
        await Promise.resolve();
        return makeFakePageTexture(256, 128, resolution);
      },
      async unloadPage(url) {
        unloads.push(url);
      },
    });

    await Promise.all([atlas.load("explosion"), atlas.load("hitStar")]);
    expect(loads).toEqual([{ url: "/assets/_atlases/fx-0.abc.webp", resolution: 2 }]);
    expect(atlas.isLoaded("explosion")).toBe(true);
    expect(atlas.isLoaded("hitStar")).toBe(true);

    const f0 = atlas.texture("explosion#0");
    const f1 = atlas.get("explosion", 1);
    const star = atlas.texture("hitStar#0");
    expect(f0.source).toBe(f1.source);
    expect(f0.source).toBe(star.source);
    expect([f0.frame.x, f0.frame.y, f0.frame.width, f0.frame.height]).toEqual([1, 2, 20, 18]);
    expect([f0.orig.width, f0.orig.height]).toEqual([32, 32]);
    expect([f0.trim!.x, f0.trim!.y, f0.trim!.width, f0.trim!.height]).toEqual([6, 7, 20, 18]);
    expect(f1.trim).toBeUndefined();
    expect(atlas.frames("explosion")).toEqual([f0, f1]);

    await atlas.unload("explosion");
    expect(atlas.isLoaded("explosion")).toBe(false);
    expect(unloads).toEqual([]);
    expect(atlas.texture("hitStar#0")).toBe(star);

    await atlas.unload("hitStar");
    expect(unloads).toEqual(["/assets/_atlases/fx-0.abc.webp"]);
  });

  test("aligns loaded page source.resolution even when Assets.load returns a 1x texture (Web CDN alias regression)", async () => {
    const tex1x = makeFakePageTexture(256, 128, 1);
    const loadSpy = spyOn(Assets, "load").mockResolvedValue(tex1x as never);
    try {
      const atlas = createPixiAtlas<TestSchema>(manifest);
      await atlas.load("explosion");
      expect(tex1x.source.resolution).toBe(2);
      const f0 = atlas.texture("explosion#0");
      expect(f0.source.resolution).toBe(2);
      expect([f0.frame.x, f0.frame.y, f0.frame.width, f0.frame.height]).toEqual([1, 2, 20, 18]);
    } finally {
      loadSpy.mockRestore();
    }
  });

  test("handles concurrent unload(A) during load(B) on shared page, unload during inflight load, and reload barrier", async () => {
    const events: string[] = [];
    let loadStarted = Promise.withResolvers<void>();
    let unloadStarted = Promise.withResolvers<void>();
    let releaseLoad = () => {};
    let releaseUnload = () => {};

    const atlas = createPixiAtlas<TestSchema>(manifest, {
      loadPage(url, resolution) {
        events.push(`load:start:${url}`);
        const d = Promise.withResolvers<Texture>();
        releaseLoad = () => {
          events.push(`load:done:${url}`);
          d.resolve(makeFakePageTexture(256, 128, resolution));
        };
        loadStarted.resolve();
        return d.promise;
      },
      unloadPage(url) {
        events.push(`unload:start:${url}`);
        const d = Promise.withResolvers<void>();
        releaseUnload = () => {
          events.push(`unload:done:${url}`);
          d.resolve();
        };
        unloadStarted.resolve();
        return d.promise;
      },
    });

    // 1) Unload while load is still in-flight: cancels installation & unloads once page finishes
    const pCancel = atlas.load("explosion");
    await loadStarted.promise;
    const pUnload = atlas.unload("explosion");
    releaseLoad();
    await unloadStarted.promise;
    releaseUnload();
    await Promise.all([pCancel, pUnload]);
    expect(atlas.isLoaded("explosion")).toBe(false);
    expect(events).toEqual([
      "load:start:/assets/_atlases/fx-0.abc.webp",
      "load:done:/assets/_atlases/fx-0.abc.webp",
      "unload:start:/assets/_atlases/fx-0.abc.webp",
      "unload:done:/assets/_atlases/fx-0.abc.webp",
    ]);

    // 2) Load A, then start load(B) sharing fx-0 AND immediately unload(A): fx-0 must NOT be unloaded!
    events.length = 0;
    loadStarted = Promise.withResolvers<void>();
    const loadA = atlas.load("explosion");
    await loadStarted.promise;
    releaseLoad();
    await loadA;
    const loadB = atlas.load("hitStar");
    const unloadA = atlas.unload("explosion");
    await Promise.all([loadB, unloadA]);
    expect(atlas.isLoaded("explosion")).toBe(false);
    expect(atlas.isLoaded("hitStar")).toBe(true);
    expect(atlas.texture("hitStar#0").label).toBe("hitStar#0");
    expect(events.some((e) => e.startsWith("unload:"))).toBe(false);

    // 3) Unload B (async pending) -> immediately reload B: load must wait for unload:done first!
    events.length = 0;
    loadStarted = Promise.withResolvers<void>();
    unloadStarted = Promise.withResolvers<void>();
    const unloadB = atlas.unload("hitStar");
    await unloadStarted.promise;
    const reloadB = atlas.load("hitStar");
    await Promise.resolve();
    expect(events).toEqual(["unload:start:/assets/_atlases/fx-0.abc.webp"]);
    releaseUnload();
    await loadStarted.promise;
    releaseLoad();
    await Promise.all([unloadB, reloadB]);
    expect(events).toEqual([
      "unload:start:/assets/_atlases/fx-0.abc.webp",
      "unload:done:/assets/_atlases/fx-0.abc.webp",
      "load:start:/assets/_atlases/fx-0.abc.webp",
      "load:done:/assets/_atlases/fx-0.abc.webp",
    ]);
    expect(atlas.isLoaded("hitStar")).toBe(true);
  });

  test("cleans up already-loaded pages on multi-page partial failure", async () => {
    const multiManifest: AtlasManifest = {
      pages: {
        "m-0": { id: "m-0", group: "m", url: "/m-0.webp", width: 64, height: 64 },
        "m-1": { id: "m-1", group: "m", url: "/m-1.webp", width: 64, height: 64 },
      },
      entries: {
        multi: {
          key: "multi",
          kind: "sequence",
          group: "m",
          resolution: 1,
          pageIds: ["m-0", "m-1"],
          order: ["0", "1"],
          frames: {
            "0": {
              page: "m-0",
              x: 0,
              y: 0,
              width: 32,
              height: 32,
              sourceWidth: 32,
              sourceHeight: 32,
              trimX: 0,
              trimY: 0,
              trimmed: false,
            },
            "1": {
              page: "m-1",
              x: 0,
              y: 0,
              width: 32,
              height: 32,
              sourceWidth: 32,
              sourceHeight: 32,
              trimX: 0,
              trimY: 0,
              trimmed: false,
            },
          },
        },
      },
    };
    const unloaded: string[] = [];
    const atlas = createPixiAtlas(multiManifest, {
      async loadPage(url) {
        if (url === "/m-1.webp") throw new Error("network failure");
        return makeFakePageTexture(64, 64, 1);
      },
      async unloadPage(url) {
        unloaded.push(url);
      },
    });

    await expect(atlas.load("multi")).rejects.toThrow(/network failure/);
    expect(atlas.isLoaded("multi")).toBe(false);
    expect(unloaded).toEqual(["/m-0.webp"]);
  });

  test("supports fallback mode with loadAll, custom loadPage, and ref-counted unload", async () => {
    const fallback: AtlasSourceFallback = {
      entries: {
        a: {
          kind: "named",
          order: ["shared", "onlyA"],
          urls: { shared: "/s.webp", onlyA: "/a.webp" },
        },
        b: { kind: "named", order: ["shared"], urls: { shared: "/s.webp" } },
      },
    };
    const loaded: string[] = [];
    const unloaded: string[] = [];
    const atlas = createPixiAtlas(EMPTY_ATLAS_MANIFEST, {
      fallback,
      async loadPage(url) {
        loaded.push(url);
        return makeFakePageTexture(32, 32, 1);
      },
      async unloadPage(url) {
        unloaded.push(url);
      },
    });

    await atlas.loadAll();
    expect(atlas.isLoaded("a")).toBe(true);
    expect(atlas.isLoaded("b")).toBe(true);
    // Idempotent second load does not refetch
    const prevCount = loaded.length;
    await atlas.load("a");
    expect(loaded.length).toBe(prevCount);

    // Unloading "a" keeps "/s.webp" because "b" still uses it
    await atlas.unload("a");
    expect(unloaded).toEqual(["/a.webp"]);
    await atlas.unload("b");
    expect(unloaded).toEqual(["/a.webp", "/s.webp"]);
  });

  test("drawTextureFrame forwards source frame rect, scales trim offset, and guards zero-sized frames", async () => {
    const atlas = createPixiAtlas<TestSchema>(manifest, {
      loadPage: async (_url, res) => makeFakePageTexture(256, 128, res),
    });
    await atlas.load("explosion");
    const f0 = atlas.texture("explosion#0");
    const calls: unknown[][] = [];
    const fakeCtx = {
      drawImage: (...args: unknown[]) => calls.push(args),
    } as unknown as CanvasRenderingContext2D;

    drawTextureFrame(fakeCtx, f0, 10, 20);
    expect(calls[0]!.slice(1)).toEqual([2, 4, 40, 36, 16, 27, 20, 18]);

    // Scaled draw: orig is 32x32, target is 64x64 -> 2x scale on trim offset & drawn size
    drawTextureFrame(fakeCtx, f0, 0, 0, 64, 64);
    expect(calls[1]!.slice(1)).toEqual([2, 4, 40, 36, 12, 14, 40, 36]);

    // Zero-sized / empty texture safely no-ops
    drawTextureFrame(fakeCtx, Texture.EMPTY, 0, 0);
    expect(calls.length).toBe(2);
  });
});
