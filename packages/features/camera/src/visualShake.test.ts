import { expect, test } from "bun:test";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { Platform, type DisplayMetrics } from "@takten/platform";
import { headlessPlatform } from "@takten/platform/headless";
import { headlessRender, requireView2D, Render, type View } from "@takten/render";
import { addTransform, transformPlugin } from "@takten/transform";
import { Effect } from "effect";

import { Camera2D, CameraShake, LocalCamera, cameraPlugin } from "./index";

const display: DisplayMetrics = {
  width: 1920,
  height: 1080,
  devicePixelRatio: 2,
  physicalDpi: 100,
  deviceClass: "desktop",
};

const build = buildApp(
  createApp()
    .use(transformPlugin)
    .use(headlessRender({ size: { width: 800, height: 600, pixelRatio: 1 } }))
    .use(cameraPlugin),
);

const offsetX = (view: View): number => {
  const { viewport, matrix } = requireView2D(view);
  return viewport.x + viewport.width / 2 - matrix.tx;
};

const withDisplay = <A, E, R>(metrics: () => DisplayMetrics, body: Effect.Effect<A, E, R>) =>
  body.pipe(
    Effect.provideServiceEffect(
      Platform,
      Effect.map(Platform, (platform) => ({ ...platform, getDisplay: metrics })),
    ),
  );

test("a visual-degree kick uses live physical density and the player intensity", async () => {
  let current = display;
  await runTest(
    withDisplay(
      () => current,
      Effect.gen(function* () {
        const app = yield* build;
        const camera = app.world.spawn();
        addTransform(app.world, camera);
        app.world.add(camera, Camera2D, { viewHeight: 100 });
        app.world.add(camera, CameraShake);
        const local = app.get(LocalCamera);
        const render = app.get(Render);
        local.visualShake = { offsetDegrees: 1, rollDegrees: 0, viewingDistanceCm: 100 };
        local.kickDegrees(2, 0);
        app.frame(0.025);
        // A one-degree cap at one metre is about 17.46 mm, or 34.36 CSS pixels at 50 CSS ppi.
        expect(offsetX(render.views[0]!)).toBeCloseTo(34.36, 2);
        current = { ...current, physicalDpi: 200 };
        render.resize(1600, 1200, 1);
        app.frame(0);
        expect(offsetX(render.views[0]!)).toBeCloseTo(68.72, 2);
        local.strength = 0.5;
        app.frame(0);
        expect(offsetX(render.views[0]!)).toBeCloseTo(34.36, 2);
        local.strength = 0;
        app.frame(0);
        expect(offsetX(render.views[0]!)).toBe(0);
        local.strength = 1;
        current = { ...current, reducedMotion: true };
        app.frame(0);
        expect(offsetX(render.views[0]!)).toBe(0);
      }),
    ),
    headlessPlatform(),
  );
});

test("physical DPI calibration keeps the same shake at render caps 1 and 2", async () => {
  const check = Effect.gen(function* () {
    const app = yield* build;
    const camera = app.world.spawn();
    addTransform(app.world, camera);
    app.world.add(camera, Camera2D, { viewHeight: 100 });
    app.world.add(camera, CameraShake);
    const local = app.get(LocalCamera);
    const render = app.get(Render);
    render.resize(800, 600, 2);
    render.setMaxPixelRatio(2);
    local.visualShake = {
      offsetDegrees: 1,
      rollDegrees: 0,
      viewingDistanceCm: 100,
      physicalDpi: 100,
    };
    local.kickDegrees(2, 0);
    app.frame(0.025);
    const atFullResolution = offsetX(render.views[0]!);
    expect(atFullResolution).toBeCloseTo(34.36, 2);

    render.setMaxPixelRatio(1);
    app.frame(0);
    expect(render.size.pixelRatio).toBe(1);
    expect(offsetX(render.views[0]!)).toBeCloseTo(atFullResolution, 8);
  });
  await runTest(check, headlessPlatform({ viewport: { devicePixelRatio: 2 } }));
  await runTest(check);
});

test("a large display estimate and a small window both limit translation", async () => {
  let current: DisplayMetrics = {
    width: 3840,
    height: 2160,
    devicePixelRatio: 1,
    deviceClass: "tv",
  };
  await runTest(
    withDisplay(
      () => current,
      Effect.gen(function* () {
        const app = yield* build;
        const camera = app.world.spawn();
        addTransform(app.world, camera);
        app.world.add(camera, Camera2D);
        app.world.add(camera, CameraShake);
        const local = app.get(LocalCamera);
        const render = app.get(Render);
        render.resize(3840, 2160, 1);
        local.visualShake = { offsetDegrees: 1, rollDegrees: 0 };
        local.kickDegrees(4, 0);
        app.frame(0.025);
        expect(offsetX(render.views[0]!)).toBeCloseTo(52.37, 2);
        current = { ...current, deviceClass: "desktop" };
        render.resize(400, 300, 1);
        app.frame(0);
        expect(offsetX(render.views[0]!)).toBeCloseTo(18, 7);
      }),
    ),
    headlessPlatform(),
  );
});

test("pixel-snapped shake stays on the grid within the displacement limit", async () => {
  await runTest(
    withDisplay(
      () => display,
      Effect.gen(function* () {
        const app = yield* build;
        const camera = app.world.spawn();
        addTransform(app.world, camera);
        app.world.add(camera, Camera2D, { pixelSize: 10, pixelSnap: true });
        app.world.add(camera, CameraShake);
        const local = app.get(LocalCamera);
        expect(() => local.kickDegrees(4, 0)).toThrow("kickDegrees requires visualShake");
        local.visualShake = { offsetDegrees: 1, rollDegrees: 0, viewingDistanceCm: 100 };
        local.kickDegrees(4, 0);
        app.frame(0.025);
        expect(offsetX(app.get(Render).views[0]!)).toBe(30);
      }),
    ),
    headlessPlatform(),
  );
});

test("split-screen roll moves each viewport corner by the same visual angle", async () => {
  await runTest(
    withDisplay(
      () => display,
      Effect.gen(function* () {
        const app = yield* build;
        for (const width of [0.5, 0.25]) {
          const camera = app.world.spawn();
          addTransform(app.world, camera);
          app.world.add(camera, Camera2D, {
            viewportX: width === 0.5 ? 0 : 0.5,
            viewportWidth: width,
            viewportHeight: width,
          });
          app.world.add(camera, CameraShake);
        }
        const local = app.get(LocalCamera);
        local.visualShake = { offsetDegrees: 0, rollDegrees: 1, viewingDistanceCm: 100 };
        local.shake(1);
        app.frame(0);
        const [large, small] = app.get(Render).views as readonly [View, View];
        const rotation = (view: View) => {
          const { matrix } = requireView2D(view);
          return Math.abs(Math.atan2(matrix.b, matrix.a));
        };
        const cornerDisplacement = (view: View) =>
          Math.hypot(view.viewport.width, view.viewport.height) * Math.sin(rotation(view) / 2);
        expect(rotation(small)).toBeGreaterThan(rotation(large));
        expect(cornerDisplacement(large)).toBeGreaterThan(0);
        expect(cornerDisplacement(large)).toBeLessThanOrEqual(34.37);
        expect(cornerDisplacement(large)).toBeCloseTo(cornerDisplacement(small), 7);
      }),
    ),
    headlessPlatform(),
  );
});
