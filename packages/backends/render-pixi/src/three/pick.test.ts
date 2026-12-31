import { expect, test } from "bun:test";
import { assetsPlugin, createAssets } from "@takten/assets";
import { Camera3D, cameraPlugin } from "@takten/camera";
import { buildApp, createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { entitySlot } from "@takten/ecs";
import { graphics3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { headlessRender, view3D } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { addTransform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { Texture } from "pixi.js";
import {
  Bone,
  BoxGeometry,
  DataTexture,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  OrthographicCamera,
  Scene,
  Skeleton,
  SkinnedMesh,
  Vector4,
  WebGLCoordinateSystem,
} from "three";

import {
  createMockOpenWebGPU,
  createMockWebGPUPlatform,
  withHeadlessDomAdapter,
} from "../renderTestHarness";
import type { SpatialDevice } from "./device";
import { SpatialFrame } from "./frame";
import { SpatialPicker } from "./pick";
import { cutSample } from "./cutaway";

const view = view3D({
  viewport: { x: 0, y: 0, width: 64, height: 64 },
  pose: { ...affine3D.identity(), m23: 4 },
  projection: { kind: "orthographic", height: 2, near: 0.1, far: 10 },
  clearColor: 0,
});

test.each([false, undefined])(
  "displayed picking %s controls coverage retention from the first frame",
  (spatialPicking) =>
    withHeadlessDomAdapter(() =>
      runTest(
        Effect.gen(function* () {
          const app = yield* buildApp(
            createApp({ maxEntities: 8 })
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(cameraPlugin)
              .use(graphics3D())
              .use(headlessRender()),
          );
          const { world } = app;
          const camera = world.spawn();
          addTransform3D(world, camera, { z: 4 });
          world.add(camera, Camera3D);
          const subject = world.spawn();
          addTransform3D(world, subject);
          world.add(subject, Primitive3D, { kind: "plane" });
          world.add(subject, Surface3D, {
            kind: "basic",
            alphaMode: "mask",
            alphaCutoff: 0.5,
            texture: 1,
          });
          world.flush();
          const map = new DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
          const { platform } = createMockWebGPUPlatform();
          const frame = new SpatialFrame(
            app,
            yield* createAssets,
            platform,
            () => Texture.WHITE,
            () => true,
            spatialPicking === undefined ? {} : { spatialPicking },
          );
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              frame.dispose();
              map.dispose();
            }),
          );
          const passes: string[] = [];
          let holds = 0;
          const device = {
            backend: "webgl2",
            available: true,
            renderer: {
              coordinateSystem: WebGLCoordinateSystem,
              capabilities: { reversedDepthBuffer: false },
              shadowMap: { enabled: false },
              setRenderTarget() {},
              setClearColor() {},
              clear() {},
              render(scene: Scene) {
                passes.push("selection:" + scene.children.length);
              },
              async readRenderTargetPixelsAsync() {
                return new Uint8Array([1, 0, entitySlot(subject), 255]);
              },
            },
            prepareViews() {},
            beginFrame() {},
            beginView() {},
            profile: () => ({ linearHdr: false }),
            resetExposure() {},
            enter() {},
            leave() {},
            bindSky() {},
            compile() {},
            release() {},
            dispose() {},
            remainingFragmentSlots: (used: number) => 16 - used,
            sample: () => map,
            retainCoverage() {
              holds++;
              return () => holds--;
            },
            draw(scene: Scene) {
              passes.push(
                "color:" +
                  scene.children.filter((node) => node.visible && node.userData.world === world)
                    .length,
              );
              return Texture.WHITE;
            },
          } as unknown as SpatialDevice;
          frame.connect(createMockOpenWebGPU().renderer, device);
          const enabled = spatialPicking !== false;
          const size = { width: 64, height: 64, pixelRatio: 1 };
          yield* Effect.promise(() =>
            frame.prepare(
              size,
              "high",
              new AbortController().signal,
              () => {},
              undefined,
              "startup",
            ),
          );
          expect(passes).toEqual(enabled ? ["color:1", "selection:1"] : ["color:1"]);
          expect(holds).toBe(0);
          passes.length = 0;
          const helper = new Mesh(new BoxGeometry(), new MeshBasicMaterial());
          helper.userData = { world, entity: camera };
          helper.frustumCulled = false;
          frame.overlay = (scene) => {
            scene.add(helper);
            return () => {
              scene.remove(helper);
            };
          };
          const live = { ...view, camera };
          const out = { target: Texture.WHITE, clear: undefined, pixelRatio: 1 };
          frame.begin(1, 0, "high", [live], []);
          frame.draw(live, out, Texture.WHITE);
          frame.complete();
          expect(passes).toEqual(["color:2"]);
          expect(holds).toBe(enabled ? 1 : 0);
          frame.draw(live, { ...out, capture: true }, Texture.WHITE);
          expect(passes).toEqual(["color:2", "color:1"]);
          expect(holds).toBe(enabled ? 1 : 0);
          passes.length = 0;
          const hit = yield* Effect.promise(() => frame.pick(live, 32, 32));
          if (enabled) {
            expect(hit).toMatchObject({ kind: "hit", entity: subject });
            expect(passes).toEqual(["selection:1"]);
          } else {
            expect(hit).toMatchObject({
              kind: "unavailable",
              reason: expect.stringContaining("disabled"),
            });
            expect(passes).toEqual([]);
          }
          frame.invalidate();
          expect(holds).toBe(0);
          helper.geometry.dispose();
          helper.material.dispose();
        }),
      ),
    ),
);

test("120 pick-free refreshes reuse batch and joint storage and preserve the first requested pose", async () => {
  const app = buildTestApp(createApp({ maxEntities: 8 }));
  const { world } = app;
  const entity = world.spawn();
  const entity2 = world.spawn();
  const mesh = new InstancedMesh(new BoxGeometry(), new MeshBasicMaterial(), 500);
  const coverage = new InstancedBufferAttribute(new Float32Array(1000), 2);
  mesh.geometry.setAttribute("tkCoverage", coverage);
  mesh.userData = { world, entities: Array(500).fill(entity), sourceGeometry: mesh.geometry };
  mesh.frustumCulled = false;
  const bone = new Bone();
  const skin = new SkinnedMesh(new BoxGeometry(), new MeshBasicMaterial());
  skin.userData = { world, entity };
  skin.bind(new Skeleton([bone]), new Matrix4());
  skin.frustumCulled = false;
  const cut = {
    projection: new Matrix4(),
    circle: new Vector4(),
    raster: new Vector4(),
    edge: new Vector4(),
  };
  cutSample.set(skin.material, cut);
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  const scene = new Scene();
  scene.add(mesh, skin);
  const recorded: number[][] = [];
  const device = {
    available: true,
    enter() {},
    leave() {},
    renderer: {
      setRenderTarget() {},
      setClearColor() {},
      clear() {},
      render(selection: Scene) {
        const batch = selection.children[0] as InstancedMesh;
        const actor = selection.children[1] as SkinnedMesh<BoxGeometry, MeshBasicMaterial>;
        const rows = batch.geometry.getAttribute("tkCoverage");
        const ids = batch.geometry.getAttribute("tkPickId");
        recorded.push([
          selection.children.length,
          batch.count,
          batch.instanceMatrix.array[499 * 16 + 12]!,
          rows.getX(499),
          rows.getY(499),
          Math.round(ids.getX(499) * 255),
          Math.round(ids.getZ(499) * 255),
          actor.skeleton.bones[0]!.matrixWorld.elements[12],
          cutSample.get(actor.material)!.circle.x,
        ]);
      },
      async readRenderTargetPixelsAsync() {
        return new Uint8Array([1, 0, entitySlot(entity2), 255]);
      },
    },
  } as unknown as SpatialDevice;
  const picker = new SpatialPicker(app, device, () => true);
  const publish = () => {
    const allocations = picker.stage(view, scene, camera, 64, 64);
    picker.commit();
    return allocations;
  };
  expect(publish()).toBeGreaterThan(0);
  expect(publish()).toBeGreaterThan(0);
  let buffers = 0;
  const before = world.stateHash();
  for (let i = 0; i < 120; i++) {
    mesh.instanceMatrix.array[499 * 16 + 12] = i;
    mesh.userData.entities[499] = i % 2 ? entity2 : entity;
    coverage.setXY(499, 0.75, 0.25);
    bone.matrixWorld.elements[12] = i + 2 ** -28;
    cut.circle.x = i + 0.5;
    buffers += publish();
  }
  expect(recorded).toEqual([]);
  expect(buffers).toBe(0);
  mesh.instanceMatrix.array.fill(0);
  mesh.userData.entities.fill(entity);
  coverage.setXY(499, 0, 0);
  bone.matrixWorld.identity();
  cut.circle.x = 0;
  expect(await picker.pick(view, 32, 32)).toMatchObject({ kind: "hit", entity: entity2 });
  expect(recorded).toEqual([
    [2, 500, 119, 0.75, 0.25, 1, entitySlot(entity2), 119 + 2 ** -28, 119.5],
  ]);
  expect(world.stateHash()).toBe(before);
  picker.dispose();
  for (const part of [mesh, skin]) {
    part.geometry.dispose();
    part.material.dispose();
    part.dispose();
  }
  skin.skeleton.dispose();
  camera.dispose();
  scene.dispose();
});

test("held and queued picks survive batch growth, discarded draws and later frames", async () => {
  const app = buildTestApp(createApp({ maxEntities: 8 }));
  const { world } = app;
  const first = world.spawn();
  const second = world.spawn();
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  const scene = new Scene();
  const portrait = { ...view, camera: world.spawn() };
  const target = { view: portrait, texture: 7, clearAlpha: 1, everyFrames: 0 };
  const mesh = new InstancedMesh(new BoxGeometry(), new MeshBasicMaterial(), 3);
  const coverage = new InstancedBufferAttribute(new Float32Array(6), 2);
  mesh.geometry.setAttribute("tkCoverage", coverage);
  mesh.frustumCulled = false;
  let references = 0;
  const source = {
    current: () => true,
    retain() {
      references++;
      return () => references--;
    },
  };
  mesh.userData = {
    world,
    entities: [first, second, second],
    sourceGeometry: mesh.geometry,
    modelInstance: source,
  };
  scene.add(mesh);
  const displayed: number[][] = [];
  let settle!: (bytes: Uint8Array) => void;
  const pending = new Promise<Uint8Array>((resolve) => {
    settle = resolve;
  });
  const bytes = new Uint8Array([1, 0, entitySlot(first), 255]);
  const device = {
    available: true,
    enter() {},
    leave() {},
    renderer: {
      setRenderTarget() {},
      setClearColor() {},
      clear() {},
      render(selection: Scene) {
        const sample = selection.children[0] as InstancedMesh;
        displayed.push([
          sample.count,
          sample.instanceMatrix.array[12]!,
          sample.geometry.getAttribute("tkCoverage").getX(0),
        ]);
      },
      readRenderTargetPixelsAsync() {
        return displayed.length === 1 ? pending : Promise.resolve(bytes);
      },
    },
  } as unknown as SpatialDevice;
  const picker = new SpatialPicker(app, device, () => true);
  function stage(x: number, count: number, held = false) {
    mesh.count = count;
    mesh.instanceMatrix.array[12] = x;
    coverage.setXY(0, x / 16, 0.25);
    picker.stage(held ? portrait : view, scene, camera, 64, 64, held ? target.texture : undefined);
  }
  stage(1, 1, true);
  picker.commit();
  stage(2, 1);
  picker.commit();
  const active = picker.pick(view, 32, 32);
  stage(3, 2);
  picker.commit();
  const queued = picker.pick(view, 32, 32);
  for (const x of [4, 5, 6, 7]) {
    picker.retain([view], [target]);
    stage(x, x === 7 ? 1 : 3);
    picker.commit();
  }
  stage(8, 3);
  picker.discard();
  expect(references).toBe(4);
  settle(bytes);
  expect((await active).kind).toBe("stale");
  expect((await queued).kind).toBe("hit");
  expect(references).toBe(2);
  expect((await picker.pick(portrait, 32, 32)).kind).toBe("hit");
  expect((await picker.pick(view, 32, 32)).kind).toBe("hit");
  expect(displayed).toEqual([
    [1, 2, 0.125],
    [2, 3, 0.1875],
    [1, 1, 0.0625],
    [1, 7, 0.4375],
  ]);
  const replacing = picker.pick(portrait, 32, 32);
  stage(9, 2, true);
  picker.commit();
  expect((await replacing).kind).toBe("stale");
  picker.invalidateTarget(7);
  expect(references).toBe(1);
  picker.dispose();
  expect(references).toBe(0);
  mesh.geometry.dispose();
  mesh.material.dispose();
  mesh.dispose();
  camera.dispose();
  scene.dispose();
});
