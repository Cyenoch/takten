import { expect, test } from "bun:test";
import { Assets, assetsPlugin, type ModelDescriptor3D } from "@takten/assets";
import { buildApp, createApp, FRAME_ORDER } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { Read } from "@takten/ecs";
import { Billboard3D, graphics3D, Model3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import { headlessRender, Render } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { sampleTransform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { cameraPlugin } from "../../../camera/src/index";
import { VisualEffects, visualEffectsPlugin } from "./index";
import { rigidGeometry, spatialEffects } from "./spatial";
import type { SpatialPose } from "./types";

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
    accessors: [{ count: 4 }, { count: 6 }, { count: 4095 }],
  },
};

test("check the selected rigid scene and slot before allocating any copy", () => {
  const file = "bloom.vfx.json petals petal.glb";
  const source = { model: "petal.glb", slot: "Petal" };
  expect(rigidGeometry(file, model, source)).toEqual({ drawables: 2, triangles: 8192 });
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
          formatVersion: 1,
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
          formatVersion: 1,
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
      const preview = effects.preview(handle, { seed: 42 });
      preview.sample(0);
      expect(preview.costs[0]).toMatchObject({
        id: "sparks",
        requested: 36,
        admitted: 32,
        dropped: 4,
        triangles: 64,
      });
      expect(preview.costs[0]!.reason).toContain("low drawables");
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
          formatVersion: 1,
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
