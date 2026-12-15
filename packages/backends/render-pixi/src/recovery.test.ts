import { expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { buildApp, createApp, type Plugin } from "@takten/core";
import { DEFAULT_LAYERS, registerRenderComponents, targetTexture, view2D } from "@takten/render";
import { AfterImage2D, Sprite, spritePlugin } from "@takten/sprite";
import { addTransform, transformPlugin } from "@takten/transform";
import { Effect, Exit, Fiber, Scope } from "effect";

import { PixiRender } from "./backend";
import type { OpenRenderer } from "./device";
import {
  createMockOpenWebGPU,
  createMockWebGPUPlatform,
  makePixiRenderPlugin,
  withHeadlessDomAdapter,
} from "./renderTestHarness";

const renderComponentsPlugin: Plugin = {
  name: "render-components",
  build(b) {
    registerRenderComponents(b);
  },
};

test("late WebGPU renderer completing after recovery interruption is explicitly destroyed", async () => {
  await withHeadlessDomAdapter(async () => {
    const { platform, getReplacedCanvas } = createMockWebGPUPlatform();
    const first = createMockOpenWebGPU();
    const second = createMockOpenWebGPU();
    const secondStarted = Promise.withResolvers<void>();
    const secondPending = Promise.withResolvers<OpenRenderer>();
    let openCalls = 0;

    const openWebGPU = async (): Promise<OpenRenderer> => {
      openCalls++;
      if (openCalls === 1) return first.opened;
      secondStarted.resolve();
      return secondPending.promise;
    };

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(renderComponentsPlugin)
              .use(assetsPlugin)
              .use(spritePlugin),
          );
          const renderScope = yield* Scope.make();
          yield* PixiRender.make(
            app,
            app.get(Assets),
            platform,
            DEFAULT_LAYERS,
            { backend: "webgpu", fallback: "webgl2" },
            openWebGPU,
          ).pipe(Scope.provide(renderScope));

          expect(openCalls).toBe(1);

          // Trigger WebGPU device loss -> starts recovery fiber calling openWebGPU() a second time.
          first.lost.resolve({ reason: "destroyed", message: "lost" } as GPUDeviceLostInfo);
          yield* Effect.promise(() => secondStarted.promise);
          expect(first.destroyed.renderer).toBe(1);

          // Dispose renderer & interrupt recovery while the 2nd WebGPU init is still in flight.
          yield* Scope.close(renderScope, Exit.void);

          // Now the late 2nd WebGPU initialization finishes after disposal/interruption.
          secondPending.resolve(second.opened);
          // Allow microtasks from late Promise resolution cleanup to settle.
          yield* Effect.promise(() => new Promise((r) => setTimeout(r, 10)));

          expect(second.destroyed.renderer).toBe(1);
          expect(second.destroyed.bindGroup).toBe(1);
          expect(second.destroyed.device).toBe(1);
          expect(getReplacedCanvas()).toBeGreaterThanOrEqual(1);
        }),
      ),
    );
  });
});

test("late WebGPU renderer completing after initial open interruption is destroyed without leaking", async () => {
  const { platform, getReplacedCanvas } = createMockWebGPUPlatform();
  const late = createMockOpenWebGPU();
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<OpenRenderer>();

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* buildApp(
          createApp()
            .use(transformPlugin)
            .use(renderComponentsPlugin)
            .use(assetsPlugin)
            .use(spritePlugin),
        );
        const fiber = yield* Effect.forkChild(
          Effect.scoped(
            PixiRender.make(
              app,
              app.get(Assets),
              platform,
              DEFAULT_LAYERS,
              { backend: "webgpu" },
              () => {
                started.resolve();
                return pending.promise;
              },
            ),
          ),
        );

        yield* Effect.promise(() => started.promise);
        yield* Fiber.interrupt(fiber);
        const exit = yield* Fiber.await(fiber);
        expect(Exit.isFailure(exit)).toBe(true);

        // Late Promise resolves AFTER the opening fiber was interrupted.
        pending.resolve(late.opened);
        yield* Effect.promise(() => new Promise((r) => setTimeout(r, 10)));

        expect(late.destroyed.renderer).toBe(1);
        expect(late.destroyed.bindGroup).toBe(1);
        expect(late.destroyed.device).toBe(1);
        expect(getReplacedCanvas()).toBeGreaterThanOrEqual(1);
      }),
    ),
  );
});

test("R-9: timeline seek clears AfterImages history and forces RenderTarget2D full clear redraw", async () => {
  await withHeadlessDomAdapter(async () => {
    const { platform } = createMockWebGPUPlatform();
    const renders: {
      readonly target?: unknown;
      readonly clear?: boolean;
      readonly clearColor?: readonly number[];
    }[] = [];
    const fake = createMockOpenWebGPU({
      uid: 1,
      render: (opts) => renders.push(opts),
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let render!: PixiRender;
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(
                makePixiRenderPlugin({
                  platform,
                  requires: ["transform", "assets", "sprite"],
                  open: async () => fake.opened,
                  onCreated: (built) => {
                    render = built;
                  },
                }),
              ),
          );
          const assets = app.get(Assets);

          // Register a mock texture handle via targetTexture and another render target with clearAlpha < 1 & everyFrames: 0
          const spriteTex = targetTexture(assets, "sprite_src");
          const persistTarget = targetTexture(assets, "persist_rt");
          yield* assets.whenLoaded();

          const hero = app.world.spawn();
          addTransform(app.world, hero, { x: 10, y: 20 });
          app.world.add(hero, Sprite, { texture: spriteTex });
          app.world.add(hero, AfterImage2D, { seconds: 1, count: 4, alpha: 0.6 });

          const camView = view2D({
            x: 0,
            y: 0,
            zoom: 1,
            rotation: 0,
            viewport: { x: 0, y: 0, width: 64, height: 64 },
            clearColor: 0x112233,
          });
          render.setViews(
            [camView],
            [
              {
                texture: persistTarget,
                view: camView,
                clearAlpha: 0.1,
                everyFrames: 0,
              },
            ],
          );

          let syncSeekDeltas: number[] = [];
          let defaultLayer!: { readonly children: readonly unknown[] };
          render.addSync((ctx) => {
            defaultLayer = ctx.layers[0]!;
            return {
              update() {},
              onTimelineSeek(d) {
                syncSeekDeltas.push(d);
              },
              dispose() {},
            };
          });

          // Advance 10 steps so AfterImage2D spawns trail clones and persistTarget renders once with clearAlpha 0.1.
          app.stepN(10);
          render.frame(1, 1 / 60);
          const firstTargetDraw = renders.find(
            (r) => r.clearColor?.[3] !== undefined && r.clearColor[3] < 0.5,
          );
          expect(firstTargetDraw).toBeDefined();
          const rtTex = firstTargetDraw!.target;
          expect(firstTargetDraw?.clearColor?.[3]).toBeCloseTo(0.1, 5);

          // Because everyFrames === 0, normal subsequent frame does NOT redraw persistTarget, while AfterImage2D stays in world layer.
          renders.length = 0;
          app.stepN(10);
          render.frame(1, 1 / 60);
          expect(renders.filter((r) => r.target === rtTex)).toHaveLength(0);
          expect(defaultLayer.children.length).toBeGreaterThan(1); // hero sprite + after-image clone(s)

          // Now notify a timeline jump (-15 steps) and hide hero sprite so no new after-image is emitted this frame:
          // 1) custom PixiSync receives deltaSteps
          // 2) AfterImages clears stale clones immediately
          // 3) RenderTarget2D invalidates targetAges and redraws with full clearAlpha === 1!
          app.world.setField(hero, Sprite, "visible", false);
          app.notifyTimelineSeek(-15);
          expect(syncSeekDeltas).toEqual([-15]);

          renders.length = 0;
          render.frame(1, 0);
          expect(defaultLayer.children).toHaveLength(0);
          const seekTargetDraws = renders.filter((r) => r.target === rtTex);
          expect(seekTargetDraws).toHaveLength(1);
          expect(seekTargetDraws[0]?.clearColor?.[3]).toBe(1);
        }),
      ),
    );
  });
});
