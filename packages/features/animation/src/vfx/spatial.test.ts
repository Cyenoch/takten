import { expect, test } from "bun:test";
import { Assets, assetsPlugin, type ModelDescriptor3D } from "@takten/assets";
import { buildApp, createApp, FRAME_ORDER } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { Read } from "@takten/ecs";
import {
  Billboard3D,
  graphics3D,
  Model3D,
  Primitive3D,
  Surface3D,
  particleBindings3D,
} from "@takten/graphics3d";
import { Particles, particlesPlugin, type Effect3DRecipe } from "@takten/particles";
import { spatialParticles } from "@takten/particles/spatial";
import { headlessRender, Render } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { addTransform3D, Transform3D, sampleTransform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { cameraPlugin } from "../../../camera/src/index";
import { VisualEffects, visualEffectsPlugin } from "./index";
import { rigidGeometry, spatialEffects } from "./spatial";
import type { SpatialPose, VfxInstance } from "./types";

const pose: SpatialPose = {
  x: 1,
  y: 2,
  z: 3,
  pitch: -Math.PI / 2,
  yaw: 0,
  roll: 0,
  scale: 2,
  scaleX: 3,
  scaleY: 4,
  scaleZ: 5,
  visible: true,
  tint: 0x801234,
  opacity: 0.25,
  cutoff: 0.75,
};

function builder(presentationEntities: number) {
  return createApp({ maxEntities: 4, presentationEntities })
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(cameraPlugin)
    .use(graphics3D({ storage: "presentation" }));
}

test("preparing a program billboard identifies a disabled spatial renderer", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        createApp()
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(headlessRender())
          .use(particlesPlugin())
          .use(visualEffectsPlugin({ spatial: spatialEffects })),
      );
      const error = yield* Effect.flip(
        app.get(VisualEffects).prepare(
          {
            formatVersion: 2,
            space: "spatial",
            definitions: { spark: { kind: "emitter", capacity: 1, lifetime: 1 } },
            layers: [
              {
                id: "glow",
                start: 0,
                duration: 1,
                source: { program: { id: "spark" }, output: { size: 1, color: 0xffffff } },
              },
            ],
          },
          "cast.vfx.json",
        ),
      );
      expect(String(error)).toMatch(/cast.vfx.json.*glow.*source.output.*graphics3D/);
    }),
  ));

test("the portable profile resolves before loading, draws the selected rows and retires its bindings", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        builder(8)
          .use(headlessRender())
          .use(particlesPlugin())
          .use(visualEffectsPlugin({ spatial: spatialEffects })),
      );
      const fx = app.get(VisualEffects);
      const source = {
        execution: "compute",
        program: { library: "gpu.vfxlib.json", id: "plume" },
        output: { size: 0.25, color: 0x4488ff, opacity: 0.5 },
      } as const;
      const cast = {
        formatVersion: 2,
        space: "spatial",
        definitions: {
          portable: { kind: "emitter", capacity: 2, lifetime: 1, bursts: [{ at: 0, count: 2 }] },
          fade: {
            kind: "material",
            nodes: { gain: { op: "constant", value: 0.3 } },
            output: { node: "gain", port: "value" },
          },
        },
        layers: [{ id: "glow", start: 0, duration: 1, source }],
      } as const;
      expect(String(yield* Effect.flip(fx.prepare(cast, "cast.vfx.json")))).toMatch(
        /glow.*WebGPU.*fallback/,
      );
      const handle = yield* fx.prepare(
        {
          ...cast,
          layers: [
            {
              ...cast.layers[0],
              source: { ...source, fallback: { id: "portable" } },
              material: { id: "fade" },
            },
          ],
        },
        "cast.vfx.json",
      );
      const preview = fx.preview(handle, { seed: 7, x: 3, y: 4, z: 5 });
      preview.sample(0);
      app.frame(0);
      const [binding] = particleBindings3D(app);
      expect(binding).toMatchObject({ kind: "billboard", color: 0x4488ff, size: 0.25 });
      if (binding?.kind !== "billboard") throw new Error("expected a billboard");
      expect(binding.particles.worldPosition(0)).toEqual({ x: 3, y: 4, z: 5 });
      if (typeof binding.opacity !== "string")
        throw new Error("expected a particle opacity attribute");
      expect(binding.particles.value(binding.opacity, 0)).toBeCloseTo(0.15);
      expect(binding.particles.count).toBe(2);
      expect(preview.costs[0]).toMatchObject({
        execution: "cpu",
        particles: 2,
        reason: expect.stringContaining("WebGPU"),
      });
      preview.sample(0.2, new Set(["glow"]));
      app.frame(0);
      expect(binding.particles.count).toBe(0);
      expect(preview.costs[0]!.particles).toBe(2);
      preview.cancel();
      expect([...particleBindings3D(app)]).toHaveLength(0);
    }),
  ));

test("spatial programs follow a local anchor or retain the world pose of each birth through stop and rewind", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        builder(8)
          .use(headlessRender())
          .use(particlesPlugin())
          .use(visualEffectsPlugin({ spatial: spatialEffects })),
      );
      const fx = app.get(VisualEffects);
      const emitter = {
        kind: "emitter",
        capacity: 3,
        lifetime: 1,
        bursts: [
          { at: 0, count: 1 },
          { at: 0.05, count: 1 },
          { at: 0.15, count: 1 },
        ],
      } as const;
      const handle = yield* fx.prepare(
        {
          formatVersion: 2,
          space: "spatial",
          lifetime: { kind: "sustained", tail: 1 },
          definitions: {
            local: { ...emitter, space: "local" },
            world: { ...emitter, space: "world" },
          },
          layers: ["local", "world"].map((id) => ({
            id,
            start: 0,
            duration: 1,
            source: { program: { id }, output: { size: 1, color: 0xffffff } },
          })),
        },
        "moving.vfx.json",
      );
      function positions() {
        return Array.from(particleBindings3D(app), (binding) => {
          if (binding.kind !== "billboard") throw new Error("expected a billboard");
          const rows = binding.particles;
          return Array.from({ length: rows.count }, (_, i) => rows.worldPosition(i).x);
        });
      }
      const trace = fx.trace(
        handle,
        { seed: 42, x: 1 },
        {
          anchors: [
            { time: 0, position: [10, 0, 0] },
            { time: 0.1, position: [15, 0, 0] },
          ],
        },
      );
      const moved = [
        [16, 16],
        [11, 13.5],
      ];
      for (const time of [0.1, 0.01, 0, 0.1]) {
        trace.sample(time);
        app.frame(0);
        const expected = time === 0.1 ? moved : [[11 + time * 50], [11]];
        expect(positions()).toEqual(expected);
        for (const [index, layer] of ["local", "world"].entries()) {
          const inspected = expected[index]!.map(
            (_, id) => trace.particle({ layer, id, copy: 0, cycle: 0 })?.position.x,
          );
          expect(inspected).toEqual(expected[index]!);
        }
      }
      trace.cancel();
      const rotated = fx.trace(
        handle,
        { seed: 42, x: 1 },
        {
          anchors: [{ time: 0, position: [10, 0, 0], rotation: [0, 0, 1, 0] }],
        },
      );
      rotated.sample(0);
      app.frame(0);
      expect(positions()).toEqual([[9], [9]]);
      rotated.cancel();
      const world = app.presentation;
      const entity = world.spawn();
      addTransform3D(world, entity, { x: 10 });
      const play = fx.start(handle, { seed: 42, x: 1, anchor: { world, entity } });
      app.frame(0);
      expect(positions()).toEqual([[11], [11]]);
      world.set(entity, Transform3D, { x: 15 });
      app.frame(0.1);
      expect(positions()).toEqual(moved);
      play.stop();
      world.set(entity, Transform3D, { x: 20 });
      app.frame(0.1);
      expect(positions()).toEqual(moved);
      const replay = fx.preview(handle, play);
      for (const time of [0.2, 0, 0.2]) {
        replay.sample(time);
        app.frame(0);
        expect(positions()).toEqual([...moved, ...(time ? moved : [[11], [11]])]);
      }
      replay.cancel();
      play.cancel();
    }),
  ));

test("world bursts between display frames use the recorded birth pose at every refresh rate", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        builder(8)
          .use(headlessRender())
          .use(particlesPlugin())
          .use(visualEffectsPlugin({ spatial: spatialEffects })),
      );
      const fx = app.get(VisualEffects);
      const handle = yield* fx.prepare(
        {
          formatVersion: 2,
          space: "spatial",
          definitions: {
            sparks: {
              kind: "emitter",
              space: "world",
              lifetime: 1,
              capacity: 3,
              bursts: [0.005, 0.02, 0.05].map((at) => ({ at, count: 1 })),
            },
          },
          layers: [
            {
              id: "spark",
              start: 0,
              duration: 1,
              source: { program: { id: "sparks" }, output: { size: 1, color: 0xffffff } },
            },
          ],
        },
        "burst.vfx.json",
      );
      const world = app.presentation;
      const entity = world.spawn();
      addTransform3D(world, entity, { x: 0 });
      for (const hz of [30, 60, 120]) {
        world.set(entity, Transform3D, { x: 0 });
        const live = fx.start(handle, { seed: 42, anchor: { world, entity } });
        app.frame(0);
        for (let i = 1; i <= hz / 10; i++) {
          world.set(entity, Transform3D, { x: (60 * i) / hz });
          app.frame(1 / hz);
        }
        const replay = fx.preview(handle, live);
        replay.sample(0.1);
        app.frame(0);
        const bindings = Array.from(particleBindings3D(app));
        expect(bindings).toHaveLength(2);
        for (const binding of bindings) {
          if (binding.kind !== "billboard") throw new Error("expected billboard");
          const rows = binding.particles;
          expect(rows.count).toBe(3);
          for (const [i, x] of [0.3, 1.2, 3].entries())
            expect(rows.worldPosition(i).x).toBeCloseTo(x, 6);
        }
        replay.cancel();
        live.cancel();
      }
    }),
  ));

test("an attached shield replays contact poses, rejects missing history and detaches on generation loss", async () => {
  let live: VfxInstance | undefined;
  await runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        builder(8)
          .use(headlessRender())
          .use(visualEffectsPlugin({ spatial: spatialEffects })),
      );
      const fx = app.get(VisualEffects);
      const handle = yield* fx.prepare(
        {
          formatVersion: 2,
          space: "spatial",
          lifetime: { kind: "sustained", tail: 0.3 },
          onAnchorLoss: "drain",
          layers: [
            {
              id: "shell",
              source: { plane: "spark.png" },
              start: 0,
              duration: 1,
              keys: { scale: { 0: 0, 0.2: 1 } },
            },
          ],
          events: {
            hit: { duration: 10, capacity: 2, fields: { strength: { type: "number", min: 0 } } },
          },
          parameters: { radius: { type: "number", default: 1 } },
        },
        "shell.vfx.json",
      );
      const world = app.presentation;
      const entity = world.spawn();
      addTransform3D(world, entity, { x: 2 });
      const anchor = { world, entity };
      const play = fx.start(handle, { seed: 42, anchor });
      app.frame(0);
      const plane = world.query(Read(Primitive3D)).first();
      expect(world.get(plane, Transform3D)).toMatchObject({ x: 2, scaleX: 0 });
      world.set(entity, Transform3D, { x: 4, scaleX: 2, scaleY: 2, scaleZ: 2 });
      app.frame(0.2);
      expect(world.get(plane, Transform3D)).toMatchObject({ x: 4, scaleX: 2 });
      world.set(entity, Transform3D, { x: 6, qy: 1, qw: 0 });
      app.frame(0.25);
      const hit = {
        name: "hit",
        key: 7,
        step: 0,
        occurrence: 1,
        values: { strength: 1 },
        point: [6, 0, 0],
      } as const;
      expect(play.send({ ...hit, time: 0.2 })).toBe("accepted");
      expect(play.send({ ...hit, step: 27, point: [8, 0, 0] })).toBe("accepted");
      play.setParameters({ radius: 2 });
      expect(play.inspect(0.1).events).toEqual([]);
      expect(play.inspect(0.2)).toMatchObject({
        anchor: { m03: 4 },
        parameters: { radius: 1 },
        events: [{ age: 0, localPoint: [1, 0, 0] }],
      });
      expect(play.sample).toMatchObject({
        anchor: { m03: 6 },
        parameters: { radius: 2 },
        events: [
          { age: 0.25, localPoint: [1, 0, 0] },
          { age: 0, localPoint: [-1, 0, 0] },
        ],
      });
      app.frame(8.5);
      expect(play.send({ ...hit, step: 33, time: 0.1 })).toBe("unavailable");
      expect(() => play.inspect(0.1)).toThrow(/unavailable/);
      app.frame(2);
      expect(play.send({ ...hit, step: 34, time: 0.1 })).toBe("expired");
      expect(play.sample.events).toEqual([]);
      world.set(entity, Transform3D, { x: 16 });
      app.time.freeze({ seconds: 0.03 });
      app.frame(0.1);
      expect(play.inspect(10.98).anchor.m03).toBeCloseTo(9);
      world.destroyImmediate(entity);
      const replacement = world.spawn();
      addTransform3D(world, replacement, { x: 99 });
      app.frame(0.01);
      expect(play.state).toBe("draining");
      expect(play.sample.anchor.m03).toBe(16);
      expect(() => fx.start(handle, { seed: 7, anchor })).toThrow(/unavailable/);
      app.frame(0.3);
      expect(play.state).toBe("retired");
      expect(world.query(Read(Primitive3D)).count()).toBe(0);
      live = fx.start(handle, { seed: 8, anchor: { world, entity: replacement } });
      app.frame(0);
      expect(live.sample.anchor.m03).toBe(99);
    }),
  );
  expect(live!.state).toBe("retired");
});

test("a flipbook selects exact atlas regions on a half-open timeline through rewind and mute", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        builder(2)
          .use(headlessRender())
          .use(visualEffectsPlugin({ spatial: spatialEffects })),
      );
      const fx = app.get(VisualEffects);
      const assets = app.get(Assets);
      const frames = Array.from({ length: 24 }, (_, i) => `page.png#xywh=${i * 8},0,8,8`);
      const handle = yield* fx.prepare(
        {
          formatVersion: 2,
          space: "spatial",
          layers: [{ id: "smoke", source: { billboard: { frames } }, start: 0.5, duration: 1 }],
        },
        "burst.vfx.json",
      );
      const play = fx.preview(handle, { seed: 42, x: 4, y: 2, z: 1 });
      const world = app.presentation;
      const boards = world.query(Read(Billboard3D));
      for (const i of [0, 1, 22, 23, 2]) {
        play.sample(0.5 + i / 24, i === 22 ? new Set(["smoke"]) : undefined);
        app.frame(0);
        const board = boards.first();
        expect(world.get(board, Billboard3D)).toMatchObject({
          texture: assets.texture(frames[i]!),
          width: 1,
          height: 1,
          visible: i !== 22,
        });
        expect(world.get(board, Transform3D)).toMatchObject({ x: 4, y: 2, z: 1 });
      }
      play.sample(1.5);
      app.frame(0);
      expect(boards.count()).toBe(0);
      play.cancel();
    }),
  ));

test("a compiled flipbook scales its world span around the anchored pivot", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(builder(2).use(headlessRender()));
      const assets = app.get(Assets);
      const output = spatialEffects(app);
      const source = { billboard: { frames: ["glow.png"], worldSize: 2.5 } };
      yield* assets.whenLoaded([assets.texture("glow.png")]);
      output.validate(source, "glow.vfx.json");
      const world = app.presentation;
      const parent = world.spawn();
      addTransform3D(world, parent, { x: 4, scaleX: 2, scaleY: 0.5 });
      const board = output.create(source, 0)!;
      board.update(pose, sampleTransform3D(world, parent, 1));
      const entity = world.query(Read(Billboard3D)).first();
      expect(world.get(entity, Transform3D)).toMatchObject({ x: 6, y: 1, z: 3 });
      expect(world.get(entity, Billboard3D)).toMatchObject({ width: 30, height: 10 });
      board.release();
    }),
  ));

test("spatial copies sample in the presentation World, keep muted slots and release once", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(builder(3).use(headlessRender()));
      const assets = app.get(Assets);
      const output = spatialEffects(app);
      const plane = { plane: "ring.png" };
      const spark = { billboard: "ring.png" };
      const world = app.presentation;
      const unrelated = world.spawn();
      const hash = app.world.stateHash();
      const image = assets.texture(plane.plane);
      yield* assets.whenLoaded([image]);
      output.validate(plane, "bloom.vfx.json floor");
      output.validate(spark, "bloom.vfx.json sparks");
      const ground = output.create(plane, 0)!;
      const board = output.create(spark, 0)!;
      ground.update(pose);
      board.update({ ...pose, visible: false, opacity: 0.5 });
      app.frame(0);
      const actor = world.query(Read(Primitive3D)).first();
      const light = world.query(Read(Billboard3D)).first();
      const matrix = sampleTransform3D(world, actor, 0);
      expect([matrix.m03, matrix.m13, matrix.m23]).toEqual([1, 2, 3]);
      expect(matrix.m00).toBeCloseTo(6);
      expect(matrix.m21).toBeCloseTo(-8);
      expect(matrix.m12).toBeCloseTo(10);
      expect(world.get(actor, Surface3D)).toMatchObject({
        texture: image,
        color: pose.tint,
        opacity: 0.25,
        alphaMode: "blend",
      });
      expect(world.get(light, Billboard3D)).toMatchObject({
        texture: image,
        width: 6,
        height: 8,
        visible: false,
      });
      expect(world.get(light, Surface3D).opacity).toBe(0.5);
      expect(output.create(plane, 0)).toBeUndefined();
      expect(output.rejection).toContain("presentationEntities");
      ground.release();
      const replacement = output.create(plane, 0)!;
      expect(output.rejection).toBeUndefined();
      ground.release();
      board.update(pose);
      expect(world.get(light, Billboard3D).visible).toBe(true);
      expect(world.aliveCount).toBe(3);
      replacement.release();
      board.release();
      expect(world.isAlive(unrelated)).toBe(true);
      expect(world.aliveCount).toBe(1);
      expect(app.world.stateHash()).toBe(hash);
    }),
  ));

const model: ModelDescriptor3D = {
  version: 1,
  bufferBytes: 0,
  decodedBufferBytes: 60,
  scenes: ["Main", "Morph", "Skin"],
  defaultScene: "Main",
  materials: ["Petal", "Other"],
  clips: [],
  resources: [],
  bounds: null,
  nodeNames: ["Root", "Array", "Morph", "Skin"],
  gltf: {
    asset: { version: "2.0" },
    scenes: [
      { name: "Main", nodes: [0] },
      { name: "Morph", nodes: [2] },
      { name: "Skin", nodes: [3] },
    ],
    nodes: [
      { name: "Root", mesh: 0, children: [1] },
      {
        name: "Array",
        mesh: 0,
        extensions: { EXT_mesh_gpu_instancing: { attributes: { SCALE: 2 } } },
      },
      { name: "Morph", mesh: 1 },
      { name: "Skin", mesh: 0, skin: 0 },
    ],
    meshes: [
      { primitives: [{ material: 0, attributes: { POSITION: 0 }, indices: 1 }] },
      { primitives: [{ material: 1, attributes: { POSITION: 0 }, targets: [{ POSITION: 0 }] }] },
    ],
    materials: [{ name: "Petal" }, { name: "Other" }],
    accessors: [
      { count: 4, type: "VEC3", componentType: 5126 },
      { count: 6, type: "SCALAR", componentType: 5123 },
      { count: 4095, type: "VEC3", componentType: 5126 },
    ],
  },
};

test("check the selected rigid scene and slot before allocating any copy", () => {
  const file = "bloom.vfx.json petals petal.glb";
  const source = { model: "petal.glb", slot: "Petal" };
  expect(rigidGeometry(file, model, source)).toEqual({ batches: 2, triangles: 8192 });
  expect(() => rigidGeometry(file, model, { ...source, slot: "Other" })).toThrow(
    /bloom.*petals.*slot.*Other.*Main/,
  );
  expect(() => rigidGeometry(file, model, { ...source, alphaMode: "blend" })).toThrow(
    /instanced.*cannot use blending/,
  );
  expect(() => rigidGeometry(file, model, { ...source, texture: "mask.png" })).toThrow(
    /Petal.*TEXCOORD_0.*mask.png/,
  );
  for (const scene of ["Morph", "Skin"])
    expect(() => rigidGeometry(file, model, { model: source.model, scene })).toThrow(
      /petals.*rigid/,
    );
});

test("quality admission uses expanded geometry and returns capacity when the owner ends", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        builder(150).use(
          headlessRender({
            platform: {
              fetchText: () => Effect.succeed(JSON.stringify(model)),
              fetchBytes: () => Effect.die("unexpected external resource"),
            },
          }),
        ),
      );
      const assets = app.get(Assets);
      const output = spatialEffects(app);
      const source = { model: "petal.glb", slot: "Petal" };
      yield* assets.whenLoaded([assets.byPath("model3d", source.model)]);
      output.validate(source, "bloom.vfx.json petals");
      app.get(Render).setQuality("low");
      const a = output.create(source, 0)!;
      const b = output.create(source, 0)!;
      expect(output.create(source, 0)).toBeUndefined();
      expect(output.rejection).toContain("low triangles");
      expect(a.triangles + b.triangles).toBe(16384);
      b.update(pose);
      a.release();
      a.release();
      const c = output.create(source, 0)!;
      expect(output.create(source, 0)).toBeUndefined();
      app.get(Render).setQuality("medium");
      const d = output.create(source, 0)!;
      expect(app.presentation.query(Read(Model3D)).count()).toBe(3);
      for (const copy of [b, c, d]) copy.release();
      expect(app.presentation.aliveCount).toBe(0);
    }),
  ));

test("model replacement retires both manual and clocked copies before the next draw", () =>
  runTest(
    Effect.gen(function* () {
      let generation = 0;
      let published = 0;
      const drawn: number[] = [];
      const app = yield* buildApp(
        builder(8)
          .use(
            headlessRender({
              platform: {
                fetchText: () => Effect.succeed(JSON.stringify(model)),
                fetchBytes: () => Effect.die("unexpected external resource"),
              },
            }),
          )
          .use(
            visualEffectsPlugin({
              spatial(app) {
                const output = spatialEffects(app);
                output.captureModels = () => {
                  const version = published;
                  return () => version === published;
                };
                return output;
              },
            }),
          )
          .presentationFrame("publishModel", () => () => {
            published = generation;
          })
          .presentationFrame(
            "countDrawn",
            (app) => () => {
              drawn.push(app.presentation.query(Read(Model3D)).count());
            },
            FRAME_ORDER.draw,
          ),
      );
      const fx = app.get(VisualEffects);
      const handle = yield* fx.prepare(
        {
          formatVersion: 2,
          space: "spatial",
          layers: [{ id: "shell", start: 0, duration: 1, source: { model: "petal.glb" } }],
        },
        "petals.vfx.json",
      );
      const preview = fx.preview(handle, { seed: 1 });
      preview.sample(0);
      fx.play(handle, { seed: 2 });
      app.frame(0);
      generation++;
      app.frame(0.1);
      preview.sample(0);
      fx.play(handle, { seed: 3 });
      app.frame(0);
      expect(drawn).toEqual([2, 0, 1]);
    }),
  ));

test("program births use each play's parameter history through nested graph inputs", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        builder(8)
          .use(headlessRender())
          .use(particlesPlugin())
          .use(visualEffectsPlugin({ spatial: spatialEffects })),
      );
      const effects = app.get(VisualEffects);
      const power = { type: "number", default: 1, max: 4 } as const;
      const handle = yield* effects.prepare(
        {
          formatVersion: 2,
          space: "spatial",
          parameters: { power, tint: { type: "color", default: "#ffffff" } },
          uniforms: { gain: { id: "gain", overrides: { value: { input: "power" } } } },
          definitions: {
            gain: {
              kind: "material",
              inputs: { value: power },
              nodes: { value: { op: "input", input: "value" } },
              output: { node: "value", port: "value" },
            },
            heat: {
              kind: "behavior",
              inputs: { intensity: { ...power, max: 2 } },
              nodes: { value: { op: "input", input: "intensity" } },
              output: { node: "value", port: "value" },
            },
            spark: {
              kind: "emitter",
              inputs: { strength: power },
              capacity: 2,
              lifetime: 1,
              bursts: [
                { at: 0, count: 1 },
                { at: 0.1, count: 1 },
              ],
              spawn: [
                {
                  id: "warm",
                  write: "temperature",
                  graph: { id: "heat", overrides: { intensity: { input: "strength" } } },
                },
              ],
            },
          },
          layers: [
            {
              id: "sparks",
              start: 0,
              duration: 10,
              source: {
                program: { id: "spark", overrides: { strength: { input: "power" } } },
                output: { size: 1, color: 0xffffff },
              },
            },
          ],
        },
        "heat.vfx.json",
      );
      expect(() => effects.start(handle, { seed: 42, parameters: { power: 3 } })).toThrow(
        /sparks.*power.*heat.*intensity/,
      );
      const play = effects.start(handle, { seed: 42 });
      const other = effects.start(handle, { seed: 42, parameters: { power: 0.5 } });
      const temperatures = () =>
        Array.from(particleBindings3D(app), (binding) => {
          if (binding.kind !== "billboard") throw new Error("expected a billboard");
          const rows = binding.particles;
          return Array.from({ length: rows.count }, (_, row) => rows.value("temperature", row));
        });
      app.frame(0);
      expect(temperatures()).toEqual([[1], [0.5]]);
      other.hold();
      const held = other.sample;
      other.setParameters({ power: 1.5 });
      expect(() => other.setParameters({ tint: "#ff0000", power: 3 })).toThrow(/intensity/);
      play.setParameters({ power: 2 });
      expect(play.sample.uniforms.gain).toBe(2);
      app.frame(0.1);
      expect(temperatures()).toEqual([[1, 2], [0.5]]);
      expect(other.sample).toEqual(held);
      other.resume();
      expect(other.sample.parameters).toEqual({ power: 1.5, tint: "#ffffff" });
      const before = play.sample;
      expect(() => play.setParameters({ tint: "#ff0000", power: 3 })).toThrow(/intensity/);
      expect(play.sample).toEqual(before);
      play.setParameters({ power: 0.25 });
      app.frame(0.1);
      expect(temperatures()).toEqual([
        [1, 2],
        [0.5, 1.5],
      ]);
      other.cancel();
      expect(play.inspect(0.05).uniforms.gain).toBe(2);
      expect(play.sample.uniforms.gain).toBe(0.25);
      const preview = effects.preview(handle, play);
      for (const time of [0.15, 0, 0.1]) {
        preview.sample(time);
        app.frame(0);
        expect(temperatures()).toEqual([[1, 2], time === 0 ? [1] : [1, 2]]);
      }
      app.frame(8.1);
      expect(() => preview.sample(play.age)).toThrow(/parameter history unavailable/);
      preview.cancel();
      play.cancel();
      const trace = effects.trace(handle, { seed: 42 }, { parameters: { power: 1.5 } });
      trace.sample(0.1);
      app.frame(0);
      expect(temperatures()).toEqual([[1.5, 1.5]]);
      trace.cancel();
    }),
  ));

test("spatial programs settle the slow part of a frame before normal speed resumes", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        builder(8)
          .use(headlessRender())
          .use(particlesPlugin({ budget: { high: 1 } }))
          .use(visualEffectsPlugin({ spatial: spatialEffects })),
      );
      const fx = app.get(VisualEffects);
      const burst = (tick: number) =>
        fx.prepare(
          {
            formatVersion: 2,
            space: "spatial",
            definitions: {
              spark: {
                kind: "emitter",
                capacity: 1,
                lifetime: 1,
                priority: "impact",
                bursts: [{ at: tick / 60, count: 1 }],
              },
            },
            layers: [{ id: "spark", start: 0, duration: 1, source: { program: { id: "spark" } } }],
          },
          "spark.vfx.json",
        );
      const real = fx.start(yield* burst(3), { seed: 1 });
      const scaled = fx.start(yield* burst(1), { seed: 2, clock: "scaled" });
      app.get(Render).setQuality("high");
      app.frame(0);
      app.time.slow({ scale: 0.5, seconds: 0.09 });
      app.frame(0.1);
      expect([real, scaled].map((p) => p.sample.costs[0]?.particles)).toEqual([0, 1]);
    }),
  ));

test("a tier cut keeps live program births while restricting new ones and reducing spatial copies", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        builder(40)
          .use(headlessRender())
          .use(particlesPlugin({ budget: { low: 1, high: 8 } }))
          .use(visualEffectsPlugin({ spatial: spatialEffects })),
      );
      const effects = app.get(VisualEffects);
      const handle = yield* effects.prepare(
        {
          formatVersion: 2,
          space: "spatial",
          definitions: {
            spark: {
              kind: "emitter",
              priority: "impact",
              capacity: 8,
              lifetime: 1,
              bursts: [
                { at: 0, count: 4 },
                { at: 0.1, count: 2 },
              ],
            },
          },
          layers: [
            { id: "spark", start: 0, duration: 1, source: { program: { id: "spark" } } },
            {
              id: "ring",
              start: 0,
              duration: 1,
              source: { billboard: "spark.png" },
              placement: { kind: "ring", count: 36, radii: [2, 3] },
            },
          ],
        },
        "mixed.vfx.json",
      );
      yield* app.get(Assets).whenLoaded([handle]);
      app.get(Render).setQuality("high");
      const play = effects.start(handle, { seed: 7 });
      app.frame(0);
      expect(play.inspect(0).costs[0]!.particles).toBe(4);
      app.get(Render).setQuality("low");
      app.frame(0.1);
      const [spark, ring] = play.inspect(0.1).costs;
      expect(spark).toMatchObject({
        execution: "cpu",
        requested: 6,
        admitted: 4,
        particles: 4,
        dropped: 2,
        reason: "particles",
      });
      expect(spark!.allocatedBytes).toBeGreaterThan(0);
      expect(ring).toMatchObject({ admitted: 36, dropped: 0 });
    }),
  ));

test("a full ring reports tier pressure, rejects screen layers and frees its budget on cancellation", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        builder(40)
          .use(headlessRender())
          .use(visualEffectsPlugin({ spatial: spatialEffects })),
      );
      const effects = app.get(VisualEffects);
      const handle = yield* effects.prepare(
        {
          formatVersion: 2,
          space: "spatial",
          layers: [
            {
              id: "sparks",
              start: 0,
              duration: 1,
              source: { billboard: "spark.png" },
              placement: { kind: "ring", count: 36, radii: [2, 3] },
            },
          ],
        },
        "ring.vfx.json",
      );
      yield* app.get(Assets).whenLoaded([handle]);
      for (const layer of [1, 256, -1]) {
        expect(() => effects.play(handle, { layer, seed: 42 })).toThrow(
          /ring.vfx.json.*play.layer.*world/,
        );
      }
      app.get(Render).setQuality("low");
      const usage = app.get(Render).effectUsage;
      usage.instances = 224;
      const preview = effects.preview(handle, { seed: 42 });
      preview.sample(0);
      expect(usage.batches).toBe(1);
      expect(preview.costs[0]).toMatchObject({
        id: "sparks",
        requested: 36,
        admitted: 32,
        dropped: 4,
        triangles: 64,
      });
      expect(preview.costs[0]!.reason).toContain("low instances");
      app.frame(0);
      const boards = app.presentation.query(Read(Billboard3D));
      const occupied = new Set<number>();
      for (let i = 0; i < boards.count(); i++) {
        const pose = sampleTransform3D(app.presentation, boards.seek(i), 0);
        const angle = Math.atan2(pose.m23 / 3, pose.m03 / 2);
        occupied.add((36 + Math.round((angle * 18) / Math.PI)) % 36);
      }
      expect(occupied).toEqual(
        new Set(Array.from({ length: 32 }, (_, i) => Math.floor((i * 36) / 32))),
      );
      app.get(Render).setQuality("high");
      preview.sample(0.2);
      app.frame(0);
      expect(preview.costs[0]!.admitted).toBe(36);
      preview.cancel();
      const cancel = effects.play(handle, { seed: 42 });
      app.frame(0);
      expect(app.presentation.aliveCount).toBe(36);
      app.get(Render).setQuality("low");
      app.frame(0.25);
      expect(app.presentation.aliveCount).toBe(32);
      app.get(Render).setQuality("high");
      app.frame(0.25);
      expect(app.presentation.aliveCount).toBe(36);
      cancel();
      expect(app.presentation.aliveCount).toBe(0);

      const overlap = yield* effects.prepare(
        {
          formatVersion: 2,
          space: "spatial",
          layers: [
            {
              id: "first",
              source: { plane: "spark.png" },
              start: 0,
              duration: 0.2,
              placement: { kind: "ring", count: 32, radii: [1, 1] },
            },
            { id: "second", source: { plane: "spark.png" }, start: 0.1, duration: 1 },
          ],
        },
        "overlap.vfx.json",
      );
      app.get(Render).setQuality("low");
      const second = effects.preview(overlap, { seed: 1 });
      for (const time of [0.3, 0, 0.15, 0.3, 0.2]) {
        second.sample(time);
        app.frame(0);
        expect(app.presentation.aliveCount).toBe(time < 0.2 ? 32 : 0);
        if (time >= 0.1) expect(second.costs[1]!.dropped).toBe(1);
      }
      second.cancel();
    }),
  ));

const recipe: Effect3DRecipe = {
  space: "spatial",
  seed: 8,
  maximum: 8,
  spawn: { kind: "burst", count: 4 },
  shape: { kind: "point" },
  lifetime: [1, 1],
  speed: [1, 1],
  gravity: { x: 0, y: 0, z: 0 },
  drag: 0,
  ground: { kind: "none" },
  size: [[0, 0.2]],
  opacity: [[0, 1]],
  tint: 0xffffff,
  outputs: [
    { kind: "billboard", texture: "spark.png" },
    { kind: "plane", texture: "spark.png" },
  ],
  priority: "secondary",
};

test("spatial overrides follow the selected recipe through play, inspection and admission", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        builder(16)
          .use(headlessRender())
          .use(particlesPlugin())
          .use(visualEffectsPlugin({ spatial: spatialEffects })),
      );
      const fx = app.get(VisualEffects);
      const handle = yield* fx.prepare(
        {
          formatVersion: 2,
          space: "spatial",
          definitions: {
            dust: { kind: "emitter", recipe },
            spray: {
              kind: "emitter",
              recipe: { ...recipe, spawn: { kind: "rate", perSecond: 60 } },
            },
            gpu: { kind: "emitter", capacity: 4, lifetime: 1 },
          },
          layers: [
            {
              id: "plume",
              source: { program: { id: "gpu" }, execution: "compute", fallback: { id: "dust" } },
              start: 0,
              duration: 1,
            },
            { id: "mist", source: { program: { id: "spray" } }, start: 0, duration: 1 },
            { id: "plate", source: { plane: "spark.png" }, start: 0, duration: 1 },
          ],
        },
        "dust.vfx.json",
      );
      const options = {
        seed: 3,
        overrides: {
          plume: { countScale: 0.625, sizeScale: 2, speedScale: 0, tint: 0xff0000 },
          mist: { countScale: 0.5 },
        },
      };
      const verify = () => {
        const binding = Array.from(particleBindings3D(app)).find(
          (item) => item.kind === "billboard" && item.particles.emitter === "plume",
        );
        if (binding?.kind !== "billboard") throw new Error("missing plume billboard");
        expect(binding.particles.count).toBe(3);
        expect(binding.particles.value("color", 0)).toBe(0xff0000);
        expect(binding.particles.value("size", 0)).toBeCloseTo(0.4);
        expect(binding.particles.worldVelocity?.(0)).toEqual({ x: 0, y: 0, z: 0 });
      };
      const play = fx.start(handle, options);
      app.frame(0);
      verify();
      play.cancel();
      const cancel = fx.play(handle, options);
      app.frame(0);
      verify();
      cancel();
      for (const preview of [fx.preview(handle, options), fx.trace(handle, options, {})]) {
        preview.sample(0.1);
        app.frame(0);
        verify();
        expect(preview.costs[1]?.particles).toBe(3);
        preview.cancel();
      }
      const silent = fx.preview(handle, {
        seed: 3,
        overrides: { plume: { countScale: 0 }, mist: { countScale: 0 } },
      });
      silent.sample(0.1);
      app.frame(0);
      expect(silent.costs.map((cost) => cost.particles)).toEqual([0, 0, 0]);
      silent.cancel();
      expect(() => fx.play(handle, { seed: 3, overrides: { plate: { tint: 1 } } })).toThrow(
        /plate/,
      );
      expect(() =>
        fx.start(handle, { seed: 3, overrides: { mist: { countScale: 1093 } } }),
      ).toThrow(/mist.*expanded emission/);
      expect(() =>
        fx.preview(handle, { seed: 3, overrides: { plume: { countScale: 16385 } } }),
      ).toThrow(/plume.*expanded burst/);
      expect([...particleBindings3D(app)]).toHaveLength(0);
    }),
  ));

test("ordinary and composed spatial births share remaining slots by priority and release once", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        builder(16)
          .use(headlessRender())
          .use(
            particlesPlugin({
              spatial: spatialParticles({
                ambient: { ...recipe, priority: "ambient" },
                impact: { ...recipe, priority: "impact" },
              }),
            }),
          )
          .use(visualEffectsPlugin({ spatial: spatialEffects })),
      );
      const fx = app.get(VisualEffects),
        api = app.get(Particles),
        render = app.get(Render);
      for (const output of [
        { kind: "beam", width: 1, endAttribute: "missing" },
        { kind: "ribbon", width: 1, length: 4, edgeAttribute: "velocity" },
      ] as const) {
        const invalid = yield* Effect.flip(
          fx.prepare(
            {
              formatVersion: 2,
              space: "spatial",
              definitions: { dust: { kind: "emitter", recipe: { ...recipe, outputs: [output] } } },
              layers: [{ id: "plume", source: { program: { id: "dust" } }, start: 0, duration: 1 }],
            },
            "dust.vfx.json",
          ),
        );
        expect(String(invalid)).toMatch(
          /dust.vfx.json.*definitions.dust.recipe.outputs\[0\]\.(end|edge)Attribute.*full program/,
        );
      }
      const handle = yield* fx.prepare(
        {
          formatVersion: 2,
          space: "spatial",
          definitions: { dust: { kind: "emitter", recipe } },
          layers: [{ id: "plume", source: { program: { id: "dust" } }, start: 0, duration: 1 }],
        },
        "dust.vfx.json",
      );
      render.setQuality("low");
      render.effectUsage.instances = 250;
      const point = { x: 0, y: 0, z: 0 };
      const ambient = api.burst3D(api.effect3D("ambient"), point, 1);
      const play = fx.start(handle, { seed: 7 });
      const impact = api.burst3D(api.effect3D("impact"), point, 1);
      app.frame(0);
      expect(impact.cost.admitted).toBe(4);
      expect(ambient.cost).toMatchObject({ admitted: 0, dropped: 4, reason: "instances" });
      expect(play.sample.estimatedHistoryBytes).toBeGreaterThan(0);
      expect(play.sample.costs[0]).toMatchObject({
        id: "plume",
        admitted: 2,
        dropped: 2,
        reason: "instances",
      });
      expect(render.effectUsage.instances).toBe(256);
      expect(
        [...particleBindings3D(app)].filter(
          (b) => "particles" in b && b.particles.emitter === "plume",
        ),
      ).toHaveLength(2);
      impact.cancel();
      impact.cancel();
      play.cancel();
      ambient.cancel();
      expect(render.effectUsage.instances).toBe(250);
    }),
  ));

test("a direct recipe and a VFX program compete at the same real instants across slow motion and layer boundaries", () =>
  runTest(
    Effect.gen(function* () {
      const pulse: Effect3DRecipe = {
        ...recipe,
        spawn: { kind: "rate", perSecond: 60 },
        priority: "impact",
      };
      const app = yield* buildApp(
        builder(16)
          .use(headlessRender())
          .use(particlesPlugin({ budget: { high: 1 }, spatial: spatialParticles({ pulse }) }))
          .use(visualEffectsPlugin({ spatial: spatialEffects })),
      );
      app.get(Render).setQuality("high");
      const fx = app.get(VisualEffects),
        api = app.get(Particles);
      for (const [start, tick, expected] of [
        [0, 3, 1],
        [0, 1, 0],
        [1 / 60, 2, 1],
        [1 / 60, 0, 0],
      ] as const) {
        const handle = yield* fx.prepare(
          {
            formatVersion: 2,
            space: "spatial",
            definitions: {
              dust: {
                kind: "emitter",
                capacity: 1,
                lifetime: 1,
                priority: "impact",
                bursts: [{ at: tick / 60, count: 1 }],
              },
            },
            layers: [{ id: "fire", source: { program: { id: "dust" } }, start, duration: 1 }],
          },
          "fire.vfx.json",
        );
        const direct = api.burst3D(api.effect3D("pulse"), { x: 0, y: 0, z: 0 }, 2, {
          clock: "scaled",
        });
        const play = fx.start(handle, { seed: 1, clock: "real" });
        app.frame(0);
        app.time.slow({ scale: 0.5, seconds: 0.09 });
        app.frame(0.1);
        expect([direct.rows.count, play.sample.costs[0]!.particles]).toEqual([
          expected,
          1 - expected,
        ]);
        direct.cancel();
        play.cancel();
      }
    }),
  ));
