import { expect, test } from "bun:test";
import { Assets, DataReader, assetsPlugin } from "@takten/assets";
import { EditSession, parseData } from "@takten/commands";
import { ComponentRegistry } from "@takten/scene";
import { vfxKind, vfxLibraryKind } from "../authoring";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { Particles, particlesPlugin } from "@takten/particles";
import { transformPlugin } from "@takten/transform";
import { Deferred, Effect, Fiber } from "effect";
import {
  compileVfxGraphs,
  readVfx,
  readVfxLibrary,
  selectVfxProfile,
  visualEffectsPlugin,
  VisualEffects,
  type VfxDoc,
  type VfxLibrary,
} from "./index";

const file = "test.vfx.json";
const library = "heat.vfxlib.json";
const port = (node: string) => ({ node, port: "value" as const });
function heat(value: number, x = 0): VfxLibrary {
  return {
    formatVersion: 1,
    definitions: {
      heat: {
        kind: "behavior",
        inputs: { intensity: { type: "number", default: 1, min: 0, max: 4 } },
        nodes: {
          scale: { op: "input", input: "intensity" },
          color: { op: "constant", value: [value, 0, 0], layout: { x, y: 0 } },
          product: { op: "multiply", left: port("color"), right: port("scale") },
        },
        output: port("product"),
      },
    },
  };
}
const doc: VfxDoc = {
  formatVersion: 2,
  space: "planar",
  definitions: {
    fire: {
      kind: "emitter",
      capacity: 2,
      lifetime: 1,
      bursts: [{ at: 0, count: 1 }],
      inputs: { power: { type: "number", default: 1, min: 0, max: 4 } },
      spawn: [
        {
          id: "heat",
          write: "color",
          graph: { library, id: "heat", overrides: { intensity: { input: "power" } } },
        },
      ],
    },
  },
  layers: [
    { id: "first", source: { program: { id: "fire" } }, start: 0, duration: 1 },
    {
      id: "second",
      source: { program: { id: "fire", overrides: { power: 2 } } },
      start: 0,
      duration: 1,
    },
  ],
};
function compile(shared: unknown, raw: unknown = doc) {
  const parsed = readVfxLibrary(new DataReader(shared, library));
  return compileVfxGraphs(readVfx(raw, file), file, new Map([[library, parsed]]));
}

test("a shared input edit cannot invalidate a consumer, and a saved local edit keeps its owner and IDs", () => {
  const consumer = "art/" + file;
  const owner = "art/" + library;
  const initial = parseData(vfxKind, JSON.stringify(doc), consumer);
  const shared = parseData(vfxLibraryKind, JSON.stringify(heat(0.25)), owner);
  const session = new EditSession({
    registry: new ComponentRegistry(),
    assetsDir: "art",
    kinds: [vfxKind, vfxLibraryKind],
    documents: new Map(),
    data: new Map([
      [consumer, initial],
      ["art/other.vfx.json", initial],
      [owner, shared],
    ]),
  });
  const edit = {
    file: owner,
    path: ["definitions", "heat", "nodes", "color", "value"],
    value: [0.5, 0, 0],
  };
  const impact = session.dryRun("data.set", edit, "user:a").impact!;
  expect(impact.items).toEqual(
    ["art/other.vfx.json", consumer].map((file) => ({
      kind: "changed",
      file,
      dependency: owner,
      definitions: ["heat"],
      estimated: { capacity: 4, passVisitsPerTick: 0 },
    })),
  );
  expect(impact.totals.changed).toBe(2);
  const restored = session.dryRunBatch(
    [
      { name: "data.set", input: edit },
      { name: "data.set", input: { ...edit, value: [0.25, 0, 0] } },
    ],
    "user:a",
  );
  expect(restored.impact?.items).toEqual([]);
  const narrow = {
    file: owner,
    path: ["definitions", "heat", "inputs", "intensity", "max"],
    value: 1,
  };
  expect(() => session.run("data.set", narrow, "user:a")).toThrow(/second.*intensity/);
  expect(session.data.get(owner)).toEqual(shared);
  session.run(
    "data.set",
    { file: consumer, path: ["layers", "1", "source", "program", "overrides", "power"], value: 3 },
    "user:a",
  );
  const saved = vfxKind.serialize(session.data.get(consumer)!);
  expect(parseData(vfxKind, saved, consumer)).toMatchObject({
    layers: [
      doc.layers[0],
      { id: "second", source: { program: { id: "fire", overrides: { power: 3 } } } },
    ],
  });
  expect(session.data.get(owner)).toEqual(shared);
  session.undo("user:a");
  expect(session.data.get(consumer)).toEqual(initial);
});

test("program layers route births inside one composition across offsets, expiry and rewind", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        createApp()
          .use(assetsPlugin)
          .use(transformPlugin)
          .use(particlesPlugin())
          .use(visualEffectsPlugin()),
      );
      const fx = app.get(VisualEffects);
      const emitter = { kind: "emitter", capacity: 4, lifetime: 1, channels: { heat: 4 } } as const;
      const routed: VfxDoc = {
        formatVersion: 2,
        space: "planar",
        definitions: {
          fire: { ...emitter, publish: { birth: "heat" }, bursts: [{ at: 0, count: 1 }] },
          smoke: { ...emitter, listen: ["heat"] },
        },
        layers: [
          { id: "smoke", source: { program: { id: "smoke" } }, start: 0, duration: 1 },
          { id: "fire", source: { program: { id: "fire" } }, start: 0.25, duration: 0.25 },
        ],
      };
      const handle = yield* fx.prepare(routed, file);
      const previews = [fx.preview(handle, { seed: 1 }), fx.preview(handle, { seed: 2 })];
      function sample(time: number) {
        for (const preview of previews) preview.sample(time);
        app.frame(0);
        return previews.map((p) => p.costs.map((c) => c.particles));
      }
      expect(sample(0.25)).toEqual([
        [0, 1],
        [0, 1],
      ]);
      expect(sample(0.25 + 1 / 60)).toEqual([
        [1, 1],
        [1, 1],
      ]);
      expect(sample(0.5)).toEqual([
        [1, 0],
        [1, 0],
      ]);
      expect(sample(0)).toEqual([
        [0, 0],
        [0, 0],
      ]);
      expect(sample(0.6)).toEqual([
        [1, 0],
        [1, 0],
      ]);
      for (const preview of previews) preview.cancel();
      const flash = yield* fx.prepare(
        {
          ...routed,
          layers: [routed.layers[0]!, { ...routed.layers[1]!, start: 0, duration: 1 / 60 }],
        },
        file,
      );
      const play = fx.start(flash, { seed: 1 });
      app.frame(0);
      expect(play.sample.costs.map((c) => c.particles)).toEqual([0, 1]);
      app.frame(1 / 60);
      expect(play.sample.costs.map((c) => c.particles)).toEqual([1, 0]);
      app.frame(1 / 60);
      expect(play.sample.costs.map((c) => c.particles)).toEqual([1, 0]);
      play.cancel();
      const cycle = {
        ...routed,
        definitions: {
          fire: {
            ...emitter,
            channels: { heat: 4, ash: 4 },
            listen: ["ash"],
            publish: { birth: "heat" },
          },
          smoke: {
            ...emitter,
            channels: { heat: 4, ash: 4 },
            listen: ["heat"],
            publish: { birth: "ash" },
          },
        },
      } as const;
      expect(String(yield* Effect.flip(fx.prepare(cycle, file)))).toContain("routing cycle");
    }),
  ));

test("a shared graph changes both samples, preserving local overrides and ignoring node positions", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        createApp().use(assetsPlugin).use(transformPlugin).use(particlesPlugin()),
      );
      const sample = (shared: VfxLibrary) => {
        const scene = app.get(Particles).programScene();
        const plays = [...compile(shared).programs].map(([id, program]) => scene.play(id, program));
        scene.sample(0);
        app.frame(0);
        const colors = plays.map((play) => play.view("fire").value("color", 0));
        scene.cancel();
        return colors;
      };
      expect(sample(heat(0.25))).toEqual([
        { x: 0.25, y: 0, z: 0 },
        { x: 0.5, y: 0, z: 0 },
      ]);
      expect(sample(heat(0.5))).toEqual([
        { x: 0.5, y: 0, z: 0 },
        { x: 1, y: 0, z: 0 },
      ]);
      expect(sample(heat(0.5, 320))).toEqual(sample(heat(0.5)));
    }),
  ));

test("graph diagnostics locate the port, definition, override, space and recursive use", () => {
  const graph = heat(1).definitions.heat!;
  const shared = (change: object) => ({
    formatVersion: 1,
    definitions: { heat: { ...graph, ...change } },
  });
  expect(() => compile(shared({ output: { node: "product", port: "missing" } }))).toThrow(
    /heat.vfxlib.json.*heat.output.port/,
  );
  expect(() => compile(shared({ output: port("lost") }))).toThrow(/heat.output.node.*lost/);
  expect(() => compile(shared({ space: "local" }))).toThrow(/first.*heat.vfxlib.json.*heat.*space/);
  expect(() => compile(shared({ inputs: {} }))).toThrow(/heat.nodes.scale.input.*intensity/);
  expect(() =>
    compile(shared({ inputs: { intensity: { type: "number", default: 1, max: 1 } } })),
  ).toThrow(/second.*heat.vfxlib.json.*intensity.*got 2/);
  expect(() =>
    compile(
      shared({ nodes: { self: { op: "call", graph: { id: "heat" } } }, output: port("self") }),
    ),
  ).toThrow(/recursive reference.*heat.vfxlib.json.*heat/);
  const branch = (node: string) => ({ op: "add", left: port(node), right: port(node) });
  const nodes = Object.fromEntries(
    Array.from({ length: 14 }, (_, i) => [
      i,
      i ? branch(String(i - 1)) : { op: "constant", value: 1 },
    ]),
  );
  expect(() => compile(shared({ nodes, output: port("13") }))).toThrow(/heat.nodes.*4096/);
});

test("layer materials require a drawable CPU program and scalar opacity", () => {
  const layer = {
    id: "sparks",
    start: 0,
    duration: 1,
    material: { id: "glow" },
  };
  const program = { id: "flame" };
  const source = { program, output: { size: 8, color: 0xffffff } };
  const base: VfxDoc = {
    formatVersion: 2,
    space: "planar",
    definitions: {
      flame: { kind: "emitter", capacity: 1, lifetime: 1 },
      glow: {
        kind: "material",
        nodes: { tint: { op: "constant", value: [1, 0, 0] } },
        output: port("tint"),
      },
    },
    layers: [{ ...layer, source }],
  };
  for (const invalid of [{ recipe: "flame" }, { program }])
    expect(() => readVfx({ ...base, layers: [{ ...layer, source: invalid }] }, file)).toThrow(
      /layers\[0\].material.*sparks.*source.output/,
    );
  expect(() => compileVfxGraphs(readVfx(base, file), file, new Map())).toThrow(
    /layers\[0\].material.*sparks.*glow.*scalar opacity/,
  );
  const gpu: VfxDoc = {
    ...base,
    space: "spatial",
    layers: [{ ...layer, source: { ...source, execution: "compute" } }],
  };
  expect(() => selectVfxProfile(gpu, file, "high", true)).toThrow(
    /layers\[0\].material.*sparks.*glow.*CPU/,
  );
});

test("runtime loads the same reachable graph resources that a build ships", () =>
  runTest(
    Effect.gen(function* () {
      const glow: VfxLibrary = {
        formatVersion: 1,
        definitions: {
          light: {
            kind: "material",
            nodes: {
              age: { op: "constant", value: 0.5 },
              tint: { op: "curve", curve: "heat.curve.json", at: port("age") },
              scratch: { op: "call", graph: { library: "unused.vfxlib.json", id: "test" } },
            },
            output: port("tint"),
          },
        },
      };
      const source: VfxDoc = {
        formatVersion: 2,
        space: "planar",
        definitions: {
          fire: {
            kind: "emitter",
            capacity: 4,
            lifetime: 1,
            bursts: [{ at: 0, count: 1 }],
            spawn: [
              {
                id: "disabled",
                enabled: false,
                include: { library: "inactive.vfxlib.json", id: "stack" },
              },
              {
                id: "unused-write",
                enabled: false,
                write: "spark",
                graph: { library: "unused-write.vfxlib.json", id: "gain" },
              },
            ],
          },
        },
        layers: [
          {
            id: "fire",
            start: 0,
            duration: 1,
            source: { program: { id: "fire" }, output: { size: 10, color: 0xff0000 } },
            material: { library, id: "light" },
          },
        ],
      };
      const files = new Map([
        [library, JSON.stringify(glow)],
        ["heat.curve.json", JSON.stringify([{ t: 0, v: 1 }])],
      ]);
      const fetched = new Set<string>();
      const platform = {
        fetchText: (path: string) => {
          fetched.add(path);
          const text = files.get(path);
          return text ? Effect.succeed(text) : Effect.fail(new Error("missing " + path));
        },
      };
      const app = yield* buildApp(
        createApp()
          .use(assetsPlugin)
          .use(transformPlugin)
          .use(particlesPlugin())
          .use(visualEffectsPlugin({ platform })),
      );
      const fx = app.get(VisualEffects);
      const handle = yield* fx.prepare(source, file);
      const preview = fx.preview(handle, { seed: 1 });
      preview.sample(0);
      app.frame(0);
      expect(preview.costs[0]!.particles).toBe(1);
      expect(app.get(Particles).views).toMatchObject([{ count: 1, visible: true }]);
      expect(fetched).toEqual(compile(glow, source).dependencies);
      expect(fetched).toEqual(new Set(files.keys()));
      preview.sample(0.1, new Set(["fire"]));
      app.frame(0);
      expect(app.get(Particles).views).toHaveLength(0);
      expect(preview.costs[0]!.particles).toBe(1);
      preview.sample(0);
      app.frame(0);
      expect(app.get(Particles).views).toHaveLength(1);
      preview.cancel();
      app.frame(0);
      expect(app.get(Particles).views).toHaveLength(0);
    }),
  ));

test("a delayed graph cannot publish after a rejected edit, and a complete program replays after a seek", () =>
  runTest(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const late = yield* Deferred.make<string>();
      const platform = {
        fetchText: (path: string) => {
          if (path === file) return Effect.succeed(JSON.stringify(doc));
          if (path === library) return Effect.succeed(JSON.stringify(heat(0.3)));
          return Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(late)));
        },
      };
      const app = yield* buildApp(
        createApp()
          .use(assetsPlugin)
          .use(transformPlugin)
          .use(particlesPlugin())
          .use(visualEffectsPlugin({ platform })),
      );
      const fx = app.get(VisualEffects);
      const assets = app.get(Assets);
      const loaded = assets.asset("vfx", file);
      yield* assets.whenLoaded([loaded]);
      const preview = fx.preview(loaded, { seed: 1 });
      for (const age of [0.5, 1, 0.25]) {
        preview.sample(age);
        app.frame(0);
        expect(preview.costs.map((c) => c.particles)).toEqual(age === 1 ? [0, 0] : [1, 1]);
      }
      preview.cancel();
      const accepted = yield* fx.prepare(doc, file);
      const pending = yield* fx
        .prepare(
          {
            ...doc,
            layers: [
              {
                ...doc.layers[0]!,
                source: { program: { library: "late.vfxlib.json", id: "later" } },
              },
            ],
          },
          file,
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      const bad = {
        ...doc,
        layers: [
          { ...doc.layers[0]!, source: { program: { id: "fire", overrides: { power: 5 } } } },
        ],
      };
      expect(String(yield* Effect.flip(fx.prepare(bad, file)))).toContain("power");
      yield* Deferred.succeed(
        late,
        JSON.stringify({
          formatVersion: 1,
          definitions: { later: { kind: "emitter", capacity: 1, lifetime: 1 } },
        }),
      );
      expect(String(yield* Effect.flip(Fiber.join(pending)))).toContain("superseded");
      const last = fx.preview(accepted, { seed: 1 });
      last.sample(0);
      app.frame(0);
      expect(last.costs.map((c) => c.particles)).toEqual([1, 1]);
      last.cancel();
    }),
  ));
