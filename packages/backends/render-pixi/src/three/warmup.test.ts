import { expect, test } from "bun:test";
import { assetsPlugin, createAssets } from "@takten/assets";
import { Camera2D, Camera3D, cameraPlugin, spatialViewsForPreparation } from "@takten/camera";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { graphics3D, PlanarReflection3D, Primitive3D } from "@takten/graphics3d";
import { configureLogging, ringSink } from "@takten/log";
import { Bloom, Crt, DEFAULT_LAYERS, headlessRender, Vignette } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { addTransform3D, transformPlugin } from "@takten/transform";
import { Effect, Exit } from "effect";
import { Texture } from "pixi.js";
import {
  BatchedMesh,
  BoxGeometry,
  DirectionalLight,
  Mesh,
  PerspectiveCamera,
  Scene,
  WebGPUCoordinateSystem,
  WebGLRenderTarget,
  type WebGLRenderer,
} from "three";
import { PixiRender } from "../backend";
import { createMockDiagnosticWebGPU } from "../diagnosticHarness";
import { loadWebGPU } from "../programs";
import { withHeadlessDomAdapter } from "../renderTestHarness";
import type { SpatialDevice } from "./device";
import { measureScene } from "./measure";
import { planeGL } from "./waterGL";
import { warmupGL } from "./warmup";

test("camera warmup skips unrelated passes and reports planar validation errors through both preparation APIs", () =>
  withHeadlessDomAdapter(() =>
    runTest(
      Effect.gen(function* () {
        yield* Effect.promise(loadWebGPU);
        const mock = createMockDiagnosticWebGPU();
        const app = yield* buildApp(
          createApp({ presentationEntities: 8 })
            .use(transformPlugin)
            .use(assetsPlugin)
            .use(spritePlugin)
            .use(cameraPlugin)
            .use(graphics3D({ storage: "presentation" }))
            .use(headlessRender()),
        );
        const world = app.presentation;
        const eye = world.spawn();
        addTransform3D(world, eye, { z: 3 });
        world.add(eye, Camera3D);
        const plane = world.spawn();
        addTransform3D(world, plane);
        world.add(plane, Primitive3D, { kind: "plane" });
        world.add(plane, PlanarReflection3D);
        world.flush();
        let failPlanar = false;
        const scopes: (GPUError | null)[] = [];
        const uncaptured: GPUError[] = [];
        const device = {
          ...mock.device,
          pushErrorScope() {
            scopes.push(null);
          },
          async popErrorScope() {
            return scopes.pop()!;
          },
        };
        let draws = 0;
        const spatial = {
          backend: "webgpu",
          available: true,
          renderer: {
            coordinateSystem: WebGPUCoordinateSystem,
            capabilities: { reversedDepthBuffer: false },
            shadowMap: { enabled: false },
          },
          profile: () => ({ linearHdr: true }),
          createPlane: planeGL,
          beginFrame() {},
          prepareViews() {},
          beginView() {},
          bindSky() {},
          compile() {},
          drawPlanars() {
            if (!failPlanar) return;
            const error = { message: "invalid mirror attachment" };
            if (scopes.length) scopes[scopes.length - 1] = error;
            else uncaptured.push(error);
          },
          draw() {
            draws++;
            return Texture.WHITE;
          },
          release() {},
          dispose() {},
        } as unknown as SpatialDevice;
        let compilations = 0;
        const render = yield* PixiRender.make(
          app,
          yield* createAssets,
          mock.platform,
          DEFAULT_LAYERS,
          { backend: "webgpu", spatialPicking: false, aa: "off" },
          async () => ({
            ...mock.opened,
            device,
            spatial,
            compile: async () => {
              compilations++;
            },
          }),
          true,
        );
        render.setQuality("high");
        const { view } = spatialViewsForPreparation(app, render.size)[0]!;
        if (render.spatial.kind !== "rendered" || !render.spatial.warmupView)
          throw new Error("Missing warmup");
        const warm = render.spatial.warmupView;
        yield* warm(view);
        const single = compilations;
        const other = app.world.spawn();
        app.world.add(other, Camera2D);
        app.world.add(other, Bloom, { intensity: 1 });
        app.world.add(other, Crt, { enabled: true });
        const standby = world.spawn();
        addTransform3D(world, standby, { z: 2 });
        world.add(standby, Camera3D, { active: false });
        world.add(standby, Vignette, { strength: 0.5 });
        app.world.flush();
        world.flush();
        compilations = 0;
        yield* warm(view);
        const withOther = compilations;
        world.add(eye, Vignette, { strength: 0.8 });
        world.flush();
        compilations = 0;
        yield* warm(view);
        const withPost = compilations;
        failPlanar = true;
        configureLogging({ level: "error", sinks: [ringSink(4)] });
        yield* Effect.addFinalizer(() => Effect.sync(() => configureLogging({ level: "warning" })));
        for (const prepare of [warm(view), render.prepare()]) {
          const exit = yield* Effect.exit(prepare);
          expect(Exit.findErrorOption(exit)).toMatchObject({
            _tag: "Some",
            value: {
              _tag: "PlatformError",
              detail: expect.stringMatching(
                new RegExp(
                  "webgpu.*camera " + eye + " planar reflection.*invalid mirror attachment",
                ),
              ),
            },
          });
        }
        expect(uncaptured).toEqual([]);
        expect(scopes).toEqual([]);
        expect(draws).toBe(3);
        expect(single).toBeGreaterThan(0);
        expect(withOther).toBe(single);
        expect(withPost).toBeGreaterThan(single);
      }),
    ),
  ));

test("parallel warmup yields before reflection and stops polling after interruption", async () => {
  const controller = new AbortController();
  const polls: number[] = [];
  const renderer = {
    compile() {},
    info: { programs: [{ program: {} }] },
    getContext: () => ({
      isContextLost: () => false,
      getExtension: () => ({ COMPLETION_STATUS_KHR: 0x91b1 }),
      getProgramParameter(_program: unknown, key: number) {
        polls.push(key);
        return false;
      },
    }),
  } as unknown as WebGLRenderer;
  const pending = warmupGL(
    renderer,
    new Scene(),
    new PerspectiveCamera(),
    () => !controller.signal.aborted,
    (submit) => submit(),
  );
  expect(polls).toEqual([0x91b1]);
  controller.abort();
  await pending;
  expect(polls).toEqual([0x91b1]);
});

test("fallback warmup respects a slice boundary and leaves live parents and lighting intact", async () => {
  const scene = new Scene();
  const a = new Mesh(),
    b = new Mesh();
  a.add(new Mesh());
  scene.add(a, b, new DirectionalLight());
  const submitted: Mesh[] = [];
  const renderer = {
    getContext: () => ({ isContextLost: () => false, getExtension: () => null }),
    compile(mesh: Mesh, _eye: unknown, owner: Scene) {
      expect(owner).toBe(scene);
      submitted.push(mesh);
    },
  } as unknown as WebGLRenderer;
  const task = warmupGL(
    renderer,
    scene,
    new PerspectiveCamera(),
    () => true,
    (submit) => submit(),
    0,
  );
  expect(submitted).toHaveLength(1);
  await task;
  expect(submitted).toHaveLength(2);
  expect(a.parent).toBe(scene);
  expect(b.parent).toBe(scene);
});

test("measurement counts a shared shadow attachment once and includes the batch matrix and index textures", () => {
  const scene = new Scene();
  const a = new DirectionalLight(),
    b = new DirectionalLight();
  const atlas = new WebGLRenderTarget(32, 16, { depthBuffer: false });
  a.shadow.map = b.shadow.map = atlas;
  const batch = new BatchedMesh(4, 24, 36);
  batch.addGeometry(new BoxGeometry());
  scene.add(batch, a, b);
  const measured = measureScene(scene, []);
  expect(measured.targetBytes).toBe(32 * 16 * 4);
  expect(measured.directionalShadowBytes).toBe(measured.targetBytes);
  expect(measured.batchBytes).toBe(measured.geometryBytes + 4 * 64 + 4 * 4);
  expect(measured.textureBytes).toBe(4 * 64 + 4 * 4);
  batch.dispose();
  atlas.dispose();
});
