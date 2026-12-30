import { expect, test } from "bun:test";
import { VisualEffects, visualEffectsPlugin, readVfx } from "@takten/animation/vfx";
import { assetsPlugin } from "@takten/assets";
import { createApp, buildApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { particlesPlugin, Particles, particleLook } from "@takten/particles";
import { headlessRender, Render, type QualityTier } from "@takten/render";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import source from "../assets/gate.vfx.json";
import { Flight, flight } from "../src/flight";
import { file, options } from "../src/gate";
import { particleEffects } from "../src/recipes";

test("a corrected pass leaves the same spark positions and trail as a clean replay across 100 cycles", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        createApp({ deterministic: true, rollback: true, seed: 1, maxEntities: 24 })
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(flight)
          .use(headlessRender())
          .use(particlesPlugin({ effects: particleEffects }))
          .use(visualEffectsPlugin()),
      );
      const skiff = app.world.spawn();
      app.world.add(skiff, Flight);
      app.world.flush();
      const render = app.get(Render);
      const effects = app.get(VisualEffects);
      const particles = app.get(Particles);
      const handle = yield* effects.prepare(readVfx(source, file), file);
      const start = app.world.snapshot();
      app.stepN(39);
      const confirmed = app.world.stateHash();
      function sample(tier: QualityTier, second: boolean, load = 1) {
        render.setQuality(tier);
        const parameters = { second, load };
        const play = effects.trace(handle, { seed: 1, ...options(parameters) }, { parameters });
        play.sample(0.65);
        app.frame(0);
        return play;
      }
      function picture() {
        return particles.views
          .filter((view) => view.visible)
          .map((view) => ({
            points: Array.from({ length: view.count }, (_, i) =>
              particleLook(
                { x: 0, y: 0, rotation: 0, scaleX: 0, scaleY: 0, color: 0, frame: 0 },
                view,
                i,
              ),
            ),
            ribbon: view.trails?.mesh(1, 0)?.positions.slice(),
          }));
      }
      const full = sample("high", true, 50);
      expect(full.costs.filter((c) => c.dropped)).toMatchObject([
        { id: "second-sparks", reason: "capacity" },
      ]);
      full.cancel();
      const clean = sample("low", false);
      const reference = picture();
      expect(reference.flatMap((v) => v.points)).toHaveLength(39);
      expect(reference.some((v) => v.ribbon?.length)).toBe(true);
      clean.cancel();
      for (let cycle = 0; cycle < 100; cycle++) {
        app.world.restore(start);
        app.stepN(39);
        const predicted = sample("high", true);
        expect(predicted.costs.map((c) => c.updates)).toEqual([27, 27, 9, 9]);
        predicted.cancel();
        const corrected = sample("low", false);
        expect(picture()).toEqual(reference);
        expect(corrected.costs.slice(2).map((c) => c.admitted)).toEqual([0, 0]);
        corrected.cancel();
        app.frame(0);
        expect(particles.views).toHaveLength(0);
        app.sampleBudgets((usage) => {
          if (usage.owner === "particles") expect(usage.used).toBe(0);
        });
        expect(app.world.stateHash()).toBe(confirmed);
      }
    }),
  ));
