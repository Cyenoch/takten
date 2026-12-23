import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { particlesPlugin } from "@takten/particles";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { VisualEffects, visualEffectsPlugin, type VfxDoc, type VfxTrace } from "./index";

const doc: VfxDoc = {
  formatVersion: 2,
  space: "planar",
  lifetime: { kind: "sustained", tail: 1 },
  definitions: {
    heat: {
      kind: "behavior",
      nodes: { value: { op: "constant", value: 0.75 } },
      output: { node: "value", port: "value" },
    },
    spark: {
      kind: "emitter",
      capacity: 2,
      lifetime: 0.2,
      bursts: [
        { at: 0, count: 1 },
        { at: 0.1, count: 1 },
        { at: 0.2, count: 1 },
        { at: 0.3, count: 1 },
      ],
      spawn: [{ id: "warm", write: "temperature", graph: { id: "heat" } }],
    },
  },
  layers: [{ id: "sparks", source: { program: { id: "spark" } }, start: 0, duration: 1 }],
  events: { impact: { capacity: 2, duration: 1, fields: { strength: { type: "number" } } } },
};

test("a trace follows the same logical birth through compaction and replay, never a replacement row or cycle", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        createApp()
          .use(assetsPlugin)
          .use(transformPlugin)
          .use(particlesPlugin())
          .use(visualEffectsPlugin()),
      );
      const effects = app.get(VisualEffects);
      const handle = yield* effects.prepare(doc, "sparks.vfx.json");
      const preview = effects.trace(handle, { seed: 42 }, {});
      const identity = { layer: "sparks", id: 1, copy: 0, cycle: 0 };
      function seek(time: number) {
        preview.sample(time);
        app.frame(0);
        return preview.particle(identity);
      }
      expect(seek(0.05)).toBeUndefined();
      const before = seek(0.15);
      expect(before?.attributes.temperature).toBe(0.75);
      expect(before?.age).toBeCloseTo(0.05);
      expect(seek(0.25)?.age).toBeCloseTo(0.15);
      expect(seek(0.35)).toBeUndefined();
      expect(preview.particle({ ...identity, id: 3 })).toBeDefined();
      expect(seek(1.15)).toBeUndefined();
      expect(preview.particle({ ...identity, cycle: 1 })).toEqual(before);
      expect(seek(0.15)).toEqual(before);
      preview.cancel();
      expect(() => preview.sample(0)).toThrow(/retired/);
    }),
  ));

test("a trace reuses the sampled spline when rewinding within and across emission cycles", () =>
  runTest(
    Effect.gen(function* () {
      let current = "A";
      const revisions = new Map([
        ["A", 1],
        ["B", 9],
      ]);
      const app = yield* buildApp(
        createApp()
          .use(assetsPlugin)
          .use(transformPlugin)
          .use(particlesPlugin())
          .use(
            visualEffectsPlugin({
              sources: {
                line: {
                  kind: "path",
                  sample(_tick, revision = current) {
                    const x = revisions.get(revision);
                    return x === undefined
                      ? undefined
                      : { revision, value: () => ({ x, y: 0, z: 0 }) };
                  },
                },
              },
            }),
          ),
      );
      const effects = app.get(VisualEffects);
      const handle = yield* effects.prepare(
        {
          ...doc,
          layers: [
            { ...doc.layers[0]!, duration: 0.5 },
            { ...doc.layers[0]!, id: "echo", start: 0.5, duration: 0.5 },
          ],
          definitions: {
            spark: {
              kind: "emitter",
              capacity: 2,
              lifetime: 0.5,
              bursts: [{ at: 0, count: 1 }],
              shape: { kind: "spline", source: "line" },
            },
          },
        },
        "spline.vfx.json",
      );
      const preview = effects.trace(handle, { seed: 42 }, {});
      function seek(time: number) {
        preview.sample(time);
        app.frame(0);
        return preview.particle({ layer: "sparks", id: 0, copy: 0, cycle: Math.floor(time) })
          ?.position.x;
      }
      expect(seek(0.1)).toBe(1);
      current = "B";
      expect(seek(0.05)).toBe(1);
      expect(seek(0.1)).toBe(1);
      expect(seek(0.6)).toBeUndefined();
      expect(preview.particle({ layer: "echo", id: 0, copy: 0, cycle: 0 })?.position.x).toBe(9);
      expect(seek(0.1)).toBe(1);
      expect(seek(1.1)).toBe(9);
      expect(seek(0.1)).toBe(1);
      const recorded = structuredClone(preview.sourceRevisions);
      const again = effects.trace(handle, { seed: 42 }, { sourceRevisions: recorded });
      again.sample(0.1);
      app.frame(0);
      expect(again.particle({ layer: "sparks", id: 0, copy: 0, cycle: 0 })?.position.x).toBe(1);
      expect(again.sourceRevisions).toEqual([
        { origin: 0, layer: "sparks", copy: 0, names: ["line"], ticks: Array(7).fill(["A"]) },
      ]);
      again.cancel();
      current = "A";
      revisions.delete("B");
      expect(() => seek(1.1)).toThrow(/spline.vfx.json.*sparks.*shape.*line B.*tick 0/);
      preview.cancel();

      const live = effects.start(handle, { seed: 42 });
      app.frame(0);
      app.frame(0.1);
      expect(live.sourceRevisions).toEqual([
        { origin: 0, layer: "sparks", copy: 0, names: ["line"], ticks: Array(7).fill(["A"]) },
      ]);
      const replay = effects.preview(handle, live);
      revisions.set("B", 9);
      current = "B";
      revisions.delete("A");
      replay.sample(0.05);
      expect(() => app.frame(0)).toThrow(/spline.vfx.json.*sparks.*shape.*line A.*tick 0/);
      replay.cancel();
      live.cancel();
    }),
  ));

test("two contacts survive a rewind and retain the local position at each moving, rotated anchor", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        createApp()
          .use(assetsPlugin)
          .use(transformPlugin)
          .use(particlesPlugin())
          .use(visualEffectsPlugin()),
      );
      const effects = app.get(VisualEffects);
      const handle = yield* effects.prepare(doc, "sparks.vfx.json");
      const hit = { name: "impact", key: 2, step: 4, values: { strength: 1 } };
      const trace: VfxTrace = {
        anchors: [
          { time: 0, position: [0, 0, 0] },
          { time: 0.5, position: [1, 0, 0], rotation: [0, 1, 0, 0] },
        ],
        events: [
          { ...hit, time: 0, occurrence: 0, point: [1, 0, 0] },
          { ...hit, time: 0.5, occurrence: 1, point: [2, 0, 0] },
        ],
      };
      const preview = effects.trace(handle, { seed: 9 }, trace);
      const game = effects.start(handle, { seed: 9 });
      function seek(time: number) {
        preview.sample(time);
        app.frame(0);
        return preview.current.events;
      }
      const events = seek(0.75);
      expect(events.map((event) => event.age)).toEqual([0.75, 0.25]);
      expect(events.map((event) => event.localPoint?.[0])).toEqual([1, -1]);
      expect(seek(0.25)).toHaveLength(1);
      expect(seek(0.75)).toEqual(events);
      expect(game.sample.events).toBeEmpty();
      expect(game.age).toBe(0);
      preview.cancel();
      game.cancel();
    }),
  ));
