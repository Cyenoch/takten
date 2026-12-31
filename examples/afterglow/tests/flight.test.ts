import { expect, test } from "bun:test";
import { DISTORTION_SHADER } from "@project/shaders.gen";
import { Assets } from "@takten/assets";
import { Camera2D, Camera3D } from "@takten/camera";
import { buildApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { particleBindings3D, Primitive3D } from "@takten/graphics3d";
import { mat2d } from "@takten/math";
import { Particles, particleLook } from "@takten/particles";
import { Headless, headlessPlatform } from "@takten/platform/headless";
import {
  Material,
  project3D,
  readShaderParams,
  Render,
  requireView2D,
  targetTexture,
  uniformSlots,
} from "@takten/render";
import { Sprite } from "@takten/sprite";
import { Transform2D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { Flight } from "../src/flight";
import { layers } from "../src/gate";
import { configure } from "../src/main";

const platform = headlessPlatform({
  readFile: (path) => Bun.file(import.meta.dir + "/../assets/" + path).bytes(),
});
const launch = Effect.gen(function* () {
  const app = yield* buildApp(yield* configure({ seed: 1 }));
  const skiff = app.world.spawn();
  app.world.add(skiff, Flight, { period: 660 });
  app.world.flush();
  yield* app.get(Assets).whenLoaded();
  const render = app.get(Render);
  render.resize(1100, 640, 1);
  render.setQuality("high");
  return { app, render, world: app.presentation, particles: app.get(Particles) };
});

test("opposing views keep the wheel and both impacts on the projected hull in either camera order", () =>
  runTest(
    Effect.gen(function* () {
      const { app, render, world, particles } = yield* launch;
      const input = (yield* Headless).input;
      const assets = app.get(Assets);
      const sails = world.query(Sprite, Transform2D);
      const hull = world.query(Primitive3D, Transform3D);
      const lenses = world.query(Sprite, Material, Transform2D);
      const shader = DISTORTION_SHADER;
      if (shader.spatial) throw new Error("expected planar lens");
      const center = uniformSlots(shader.uniforms).find(({ name }) => {
        const binding = shader.bindings[name];
        return binding?.op === "parameter" && binding.name === "center";
      })!;
      for (const order of ["original", "reverse canvas", "reverse targets", "single"]) {
        if (order === "reverse canvas")
          world.query(Camera2D).each((_, eye) => {
            eye.order = 1 - eye.order;
          });
        if (order === "reverse targets")
          world.query(Camera3D, Transform3D).each((_, eye, at) => {
            eye.order = -3 - eye.order;
            eye.height = 8;
            at.x = 0.25;
          });
        if (order === "single") input.emit({ type: "keydown", code: "KeyV" });
        input.emit({ type: "keydown", code: "KeyR" });
        app.frame(0);
        let prior = 0;
        for (const tick of [12, 23, 30, 39]) {
          app.stepN(tick - prior);
          prior = tick;
          app.frame(0);
          expect(render.views).toHaveLength(order === "single" ? 1 : 2);
          expect(particles.views.reduce((sum, view) => sum + view.count, 0)).toBe(
            tick < 30 ? 39 : 78,
          );
          if (tick === 39) {
            const clocks = particles.views.flatMap((view) =>
              "program" in view ? [] : [Math.round(view.clock * 60)],
            );
            expect(clocks.sort((a, b) => a - b)).toEqual([9, 9, 27, 27]);
          }
          let core: { x: number; y: number; z: number } | undefined;
          hull.each((_, mesh, at) => {
            if (mesh.kind === "sphere") core = { x: at.x, y: at.y, z: at.z };
          });
          if (!core) throw new Error("missing skiff");
          for (const view of render.views) {
            const camera = requireView2D(view);
            const texture = targetTexture(assets, camera.viewport.x === 0 ? "east" : "west");
            const eye = render.targetViews.find((t) => t.texture === texture)?.view;
            if (eye?.kind !== "3d") throw new Error("missing spatial view");
            const projected = project3D(eye, core);
            if (projected.kind !== "visible") throw new Error("skiff clipped");
            const x =
              camera.viewport.x + camera.viewport.width / 2 + projected.x - eye.viewport.width / 2;
            const wheel: number[] = [];
            sails.each((_, sprite, at) => {
              if (sprite.layer === layers.index("sails"))
                wheel.push(render.worldToScreen(at.x, at.y, camera).x);
            });
            expect(wheel).toHaveLength(2);
            for (const center of wheel) expect(center).toBeCloseTo(x, 4);
            if (tick === 12 || tick === 30) {
              const lensCenters: number[] = [];
              lenses.each((id, sprite, _, at) => {
                if (!sprite.visible || sprite.texture !== texture) return;
                const u = readShaderParams(world, id, Material, shader)[center.offset]!;
                const point = at.x + (u - 0.5) * eye.viewport.width * at.scaleX;
                lensCenters.push(render.worldToScreen(point, at.y, camera).x);
              });
              expect(lensCenters).toHaveLength(tick === 12 ? 1 : 2);
              expect(lensCenters).toContainEqual(expect.closeTo(x, 3));
              const burst = particles.views.filter((v) => !("program" in v) && v.clock === 0);
              expect(burst).toHaveLength(2);
              for (const batch of burst) {
                const point = particleLook(
                  { x: 0, y: 0, rotation: 0, scaleX: 0, scaleY: 0, color: 0, frame: 0 },
                  batch,
                  0,
                );
                mat2d.transformPoint(point, batch.matrix, point.x, point.y);
                expect(render.worldToScreen(point.x, point.y, camera).x).toBeCloseTo(x, 4);
              }
            }
          }
        }
      }
    }),
    platform,
  ));

test("an eleven-second lap clears the trace through tick 601 and restarts at the next impact", () =>
  runTest(
    Effect.gen(function* () {
      const { app, particles } = yield* launch;
      for (const steps of [600, 1, 59, 12]) {
        app.stepN(steps);
        app.frame(0);
        expect(particles.views.reduce((sum, v) => sum + v.count, 0)).toBe(steps === 12 ? 39 : 0);
      }
    }),
    platform,
  ));

test("low-tier paired bursts release both tails before replay without touching flight state", () =>
  runTest(
    Effect.gen(function* () {
      const { app, render } = yield* launch;
      const input = (yield* Headless).input;
      render.setQuality("low");
      const start = app.world.snapshot();
      const rows = () =>
        [...particleBindings3D(app)].flatMap((binding) =>
          "particles" in binding && binding.particles.emitter === "embers"
            ? [binding.particles]
            : [],
        );
      for (let cycle = 0; cycle < 2; cycle++) {
        input.emit({ type: "keydown", code: "KeyB" });
        app.frame(0.25);
        expect(rows().map((row) => row.count)).toEqual([25, 25]);
        input.emit({ type: "keydown", code: "KeyR" });
        app.frame(0);
        expect(rows()).toEqual([]);
      }
      const hash = app.world.stateHash();
      const steps = app.stepIndex;
      app.world.restore(start);
      app.stepN(steps);
      expect(app.world.stateHash()).toBe(hash);
    }),
    platform,
  ));
