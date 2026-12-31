import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { EditSession, parseData } from "@takten/commands";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { Read } from "@takten/ecs";
import { graphics3D, Model3D } from "@takten/graphics3d";
import { particleLook, Particles, particlesPlugin } from "@takten/particles";
import { headlessRender } from "@takten/render";
import { ComponentRegistry } from "@takten/scene";
import { spritePlugin } from "@takten/sprite";
import { Transform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { cameraPlugin } from "../../../camera/src/index";
import { vfxKind } from "../authoring";
import { readVfx, VisualEffects, visualEffectsPlugin } from "./index";
import { spatialEffects } from "./spatial";

// Reference samples captured with the finite v1 player, seed 42.
test("the dust ring and two delayed copies of one file keep their seeded positions", () =>
  runTest(
    Effect.gen(function* () {
      const puff = { max: 1, lifetime: 1, loop: false, bursts: [{ at: 0, count: 1 }], speed: 0 };
      const platform = { fetchText: () => Effect.succeed(JSON.stringify({ ...puff, speed: 30 })) };
      const app = yield* buildApp(
        createApp()
          .use(assetsPlugin)
          .use(transformPlugin)
          .use(particlesPlugin({ platform, effects: { "landing-dust": puff } }))
          .use(visualEffectsPlugin()),
      );
      const fx = app.get(VisualEffects);
      const source = { particle: "chips.particle.json" };
      const file = "assets/landing.vfx.json";
      const landing = {
        formatVersion: 2,
        space: "planar",
        layers: [
          {
            id: "dust",
            source: { recipe: "landing-dust" },
            start: 0,
            duration: 0.75,
            placement: {
              kind: "ring",
              count: 12,
              radii: [130, 75],
              phase: 0.15,
              jitter: 0.15,
              radial: true,
            },
          },
          { id: "chips", source, start: 0.1, duration: 0.5 },
          { id: "echo", source, start: 0.2, duration: 0.5 },
        ],
      } as const;
      const handle = yield* fx.prepare(landing, file);
      let preview = fx.preview(handle, { seed: 42 });
      const sample = (time: number) => {
        preview.sample(time);
        app.frame(0);
        return app
          .get(Particles)
          .views.filter((view) => view.visible)
          .flatMap((view) =>
            Array.from({ length: view.count }, (_, index) => {
              const { x, y } = particleLook(
                { x: 0, y: 0, rotation: 0, scaleX: 0, scaleY: 0, color: 0, frame: 0 },
                view,
                index,
              );
              return [x, y].map((value) => Number(value.toFixed(4)));
            }),
          );
      };
      expect(sample(0.5)).toEqual([
        [128.8972, 9.7484],
        [109.2728, 40.6289],
        [41.389, 71.0973],
        [-26.7683, 73.3928],
        [-83.726, 57.374],
        [-123.8883, 22.7259],
        [-128.9923, -9.3203],
        [-89.5099, -54.39],
        [-29.465, -73.0481],
        [13.7833, -74.5773],
        [91.71, -53.1561],
        [122.1755, -25.627],
        [12, 0],
        [9, 0],
      ]);
      expect(sample(0.65)).toHaveLength(13);
      expect(sample(0.75)).toEqual([]);
      preview.cancel();

      const session = new EditSession({
        registry: new ComponentRegistry(),
        documents: new Map(),
        kinds: [vfxKind],
        data: new Map([[file, parseData(vfxKind, JSON.stringify(landing), file)]]),
      });
      const [dust, chips, echo] = landing.layers;
      session.run(
        "data.set",
        { file, path: ["layers"], value: [echo, chips, dust] },
        "user:artist",
      );
      session.run("data.set", { file, path: ["layers", "0", "start"], value: 0.3 }, "user:artist");
      const saved = vfxKind.serialize(session.data.get(file)!);
      const reopened = readVfx(JSON.parse(saved), file);
      expect(reopened.layers).toEqual([{ ...echo, start: 0.3 }, chips, dust]);
      yield* Effect.promise(() =>
        app.get(Particles).replaceEffect(source.particle, { ...puff, speed: 60 }),
      );
      preview = fx.preview(yield* fx.prepare(reopened, file), { seed: 42 });
      expect(sample(0.5)).toEqual(
        expect.arrayContaining([
          [12, 0],
          [24, 0],
        ]),
      );
    }),
  ));

test("a rigid bloom keeps its stagger, placement and interpolated scale", () =>
  runTest(
    Effect.gen(function* () {
      const model = {
        version: 1,
        scenes: ["Main"],
        defaultScene: "Main",
        materials: [],
        clips: [],
        resources: [],
        bounds: null,
        nodeNames: ["Petal"],
        gltf: {
          asset: { version: "2.0" },
          scenes: [{ name: "Main", nodes: [0] }],
          nodes: [{ name: "Petal", mesh: 0 }],
          meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
          accessors: [{ count: 3, type: "VEC3", componentType: 5126 }],
        },
      };
      const app = yield* buildApp(
        createApp({ presentationEntities: 8 })
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(spritePlugin)
          .use(cameraPlugin)
          .use(graphics3D({ storage: "presentation" }))
          .use(
            headlessRender({
              platform: {
                fetchText: () => Effect.succeed(JSON.stringify(model)),
                fetchBytes: () => Effect.die("unexpected external resource"),
              },
            }),
          )
          .use(visualEffectsPlugin({ spatial: spatialEffects })),
      );
      const fx = app.get(VisualEffects);
      const handle = yield* fx.prepare(
        {
          formatVersion: 2,
          space: "spatial",
          layers: [
            {
              id: "ring0",
              start: 1.2,
              duration: 0.5,
              source: { model: "petal.glb" },
              placement: { kind: "ring", count: 6, radii: [0.7, 0.7], radial: true, stagger: 0.03 },
              keys: { y: { 0: -0.85 }, scale: { 0: 0.12, 0.5: 0.4 }, roll: { 0: 0, 0.5: 1 } },
            },
          ],
        },
        "bloom.vfx.json",
      );
      const preview = fx.preview(handle, { seed: 42 });
      const world = app.presentation;
      const models = world.query(Read(Model3D));
      const sample = (time: number) => {
        preview.sample(time);
        app.frame(0);
        return Array.from({ length: models.count() }, (_, i) => {
          const { x, y, z, scaleX, qz } = world.get(models.seek(i), Transform3D);
          return [x, y, z, scaleX, qz].map((value) => Number(value.toFixed(4)));
        });
      };
      expect(sample(1.26)).toEqual([
        [0.7, -0.85, 0, 0.1536, 0.06],
        [0.35, -0.85, 0.6062, 0.1368, 0.026],
        [-0.35, -0.85, 0.6062, 0.12, 0],
      ]);
      expect(sample(1.7)).toHaveLength(5);
      expect(sample(1.85)).toEqual([]);
    }),
  ));
