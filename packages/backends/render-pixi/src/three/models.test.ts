import { expect, test } from "bun:test";
import {
  Animations,
  animationPlugin,
  AnimationPlayer,
  AnimationStateMachine,
  animationLayers,
  modelSocketOf,
  type ClipData,
  play,
  seek,
  stopAnimation,
} from "@takten/animation";
import { Assets, assetsPlugin, createAssets, type AssetRegistry } from "@takten/assets";
import { Camera3D, cameraPlugin } from "@takten/camera";
import { buildApp, createApp } from "@takten/core";
import { entitySlot } from "@takten/ecs";
import { runTest } from "@takten/core/testing";
import {
  VisibilityRange3D,
  graphics3D,
  defaultResidency,
  Model3D,
  ModelAnimation3D,
  Primitive3D,
  sampleModelPose3D,
  Surface3D,
  SurfaceOverride3D,
  SurfaceField,
  type ModelSample3D,
} from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { configureLogging, ringSink } from "@takten/log";
import { compileParticleProgram, Particles, particlesPlugin } from "@takten/particles";
import { PlatformError } from "@takten/platform";
import {
  DEFAULT_LAYERS,
  headlessRender,
  PhysicalResourceLedger,
  registerRenderComponents,
  Render,
  type View3D,
  view3D,
} from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import {
  addTransform3D,
  reparent3D,
  refreshTransform3D,
  Transform3D,
  transformPlugin,
} from "@takten/transform";
import { Cause, Deferred, Effect, Exit, Fiber, Scope } from "effect";
import {
  ClampToEdgeWrapping,
  InstancedMesh,
  Mesh,
  LinearFilter,
  LinearMipmapLinearFilter,
  MeshStandardMaterial,
  NearestFilter,
  NoColorSpace,
  RepeatWrapping,
  SkinnedMesh,
  SRGBColorSpace,
  type Scene,
  Vector3,
} from "three";

import { modelDescriptor, modelInstance, registerModels } from "./models";
import { SpatialPicker } from "./pick";
import type { SpatialDevice } from "./device";
import { SpatialScene } from "./scene";
import { PixiRender } from "../backend";
import {
  createMockOpenWebGPU,
  createMockWebGPUPlatform,
  withHeadlessDomAdapter,
} from "../renderTestHarness";

const path = "actor.glb";

function fixture() {
  const data: number[] = [];
  const accessors: object[] = [];
  const views: object[] = [];
  function accessor(type: string, size: number, values: number[], bounds = {}) {
    views.push({ buffer: 0, byteOffset: data.length * 4, byteLength: values.length * 4 });
    data.push(...values);
    const index = accessors.length;
    accessors.push({
      bufferView: index,
      componentType: 5126,
      count: values.length / size,
      type,
      ...bounds,
    });
    return index;
  }
  const position = accessor("VEC3", 3, [0, 0, 0, 1, 0, 0, 0, 1, 0], {
    min: [0, 0, 0],
    max: [1, 1, 0],
  });
  const weights = accessor("VEC4", 4, [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
  const joints = accessors.length;
  views.push({ buffer: 0, byteOffset: data.length * 4, byteLength: 12 });
  data.push(0, 0, 0);
  accessors.push({ bufferView: joints, componentType: 5121, count: 3, type: "VEC4" });
  const times = accessor("SCALAR", 1, [0, 1], { min: [0], max: [1] });
  const move = accessor("VEC3", 3, [0, 0, 0, 4, 0, 0]);
  const morph = accessor("SCALAR", 1, [0, 1]);
  const cubic = accessor("VEC3", 3, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 0, 0, 0, 0, 0]);
  const gltf = {
    asset: { version: "2.0" },
    scenes: [{ name: "Main", nodes: [0, 1] }],
    nodes: [{ name: "body", mesh: 0, skin: 0 }, { name: "joint" }],
    skins: [{ joints: [1] }],
    meshes: [
      {
        weights: [0.25],
        primitives: [
          {
            attributes: { POSITION: position, JOINTS_0: joints, WEIGHTS_0: weights },
            targets: [{ POSITION: position }],
            material: 0,
          },
        ],
      },
    ],
    materials: [
      {
        name: "Shell",
        pbrMetallicRoughness: {
          baseColorTexture: { index: 0 },
          metallicRoughnessTexture: { index: 1 },
        },
      },
    ],
    textures: [{ source: 0 }, { source: 0, sampler: 0 }],
    samplers: [{ wrapS: 33071, minFilter: 9728 }],
    images: [{ uri: "1.png" }],
    animations: [
      {
        name: "Move",
        channels: [
          { sampler: 0, target: { node: 1, path: "translation" } },
          { sampler: 1, target: { node: 0, path: "weights" } },
        ],
        samplers: [
          { input: times, output: move },
          { input: times, output: morph },
        ],
      },
      {
        name: "Step",
        channels: [{ sampler: 0, target: { node: 1, path: "translation" } }],
        samplers: [{ input: times, output: move, interpolation: "STEP" }],
      },
      {
        name: "Curve",
        channels: [{ sampler: 0, target: { node: 1, path: "translation" } }],
        samplers: [{ input: times, output: cubic, interpolation: "CUBICSPLINE" }],
      },
    ],
    buffers: [{ uri: "0.bin", byteLength: data.length * 4 }],
    bufferViews: views,
    accessors,
  };
  const descriptor = {
    version: 1,
    gltf,
    resources: ["0.bin", "1.png"].map((uri) => ({ uri, path: path + ".parts/abcd/" + uri })),
    scenes: ["Main"],
    defaultScene: "Main",
    materials: ["Shell"],
    clips: gltf.animations.map(({ name }) => ({ name, duration: 1 })),
    nodeNames: ["Actor", "Joint"],
    imageBytes: 4,
    bounds: null,
  };
  const padded = new Float32Array([100, 200, ...data, 300]);
  const bytes = new Uint8Array(padded.buffer, 8, data.length * 4);
  let closed = 0;
  const files = {
    fetchText: () => Effect.succeed(JSON.stringify(descriptor)),
    fetchBytes: () => Effect.succeed(bytes),
    loadImage: () =>
      Effect.succeed({
        width: 1,
        height: 1,
        source: { width: 1, height: 1, close: () => closed++ } as ImageBitmap,
      }),
  };
  return { files, descriptor, closed: () => closed };
}

const setup = Effect.fnUntraced(function* (files: Parameters<typeof registerModels>[1]) {
  const app = yield* buildApp(
    createApp({ maxEntities: 4, presentationEntities: 4 })
      .use(assetsPlugin)
      .component(Model3D, ModelAnimation3D, Surface3D),
  );
  const assets = app.get(Assets) as AssetRegistry;
  const loader = registerModels(assets, files, app);
  const handle = assets.asset("model3d", path);
  yield* assets.whenLoaded([handle]);
  return { app, assets, loader, handle };
});

test("a private image supplies two samplers and survives until the last actor detaches", () =>
  runTest(
    Effect.gen(function* () {
      const { files, closed } = fixture();
      const { assets, loader, handle } = yield* setup(files);
      expect(modelDescriptor(assets, handle)?.scenes).toEqual(["Main"]);
      const one = modelInstance(assets, handle, "")!;
      const two = modelInstance(assets, handle, "Main")!;
      const a = one.root.getObjectByName("body") as SkinnedMesh;
      const b = two.root.getObjectByName("body") as SkinnedMesh;
      expect(a.skeleton).not.toBe(b.skeleton);
      expect(a.geometry).toBe(b.geometry);
      expect(a.geometry.getAttribute("position").getX(1)).toBe(1);
      expect(a.material).toBe(b.material);
      const material = a.material as MeshStandardMaterial;
      expect(one.slot(material)).toBe("Shell");
      const color = material.map!;
      const numeric = material.metalnessMap!;
      expect(color.image).toBe(numeric.image);
      expect(color.colorSpace).toBe(SRGBColorSpace);
      expect(numeric.colorSpace).toBe(NoColorSpace);
      expect(color.flipY).toBe(false);
      expect(color.premultiplyAlpha).toBe(false);
      expect(color.wrapS).toBe(RepeatWrapping);
      expect(color.magFilter).toBe(LinearFilter);
      expect(color.minFilter).toBe(LinearMipmapLinearFilter);
      expect(color.generateMipmaps).toBe(true);
      expect(numeric.wrapS).toBe(ClampToEdgeWrapping);
      expect(numeric.minFilter).toBe(NearestFilter);
      expect(numeric.generateMipmaps).toBe(false);
      const disposed: string[] = [];
      a.geometry.addEventListener("dispose", () => disposed.push("mesh"));
      color.addEventListener("dispose", () => disposed.push("color"));
      numeric.addEventListener("dispose", () => disposed.push("numeric"));
      material.addEventListener("dispose", () => disposed.push("material"));
      expect(assets.retainedBytes()).toBeGreaterThan(0);
      a.skeleton.computeBoneTexture();
      b.skeleton.computeBoneTexture();
      one.dispose();
      expect(a.skeleton.boneTexture).toBeNull();
      expect(b.skeleton.boneTexture).not.toBeNull();
      loader.release();
      expect(closed()).toBe(0);
      expect(disposed).toEqual([]);
      two.dispose();
      expect(closed()).toBe(1);
      expect(disposed.sort()).toEqual(["color", "material", "mesh", "numeric"]);
    }),
  ));

const drain = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));

const surfaceScene = Effect.fnUntraced(function* (
  files: Parameters<typeof registerModels>[1],
  policy = defaultResidency,
) {
  const app = yield* buildApp(
    createApp({ maxEntities: 40, presentationEntities: 16, stepRate: 4, rollback: true })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(cameraPlugin)
      .use(graphics3D())
      .use(particlesPlugin())
      .use(headlessRender()),
  );
  const assets = yield* createAssets;
  const loader = registerModels(assets, files, app, policy);
  const scene = new SpatialScene(
    app,
    assets,
    {
      renderer: { shadowMap: { enabled: false } },
      sample: () => {
        throw new Error("unexpected texture");
      },
    },
    () => undefined,
    () => true,
    undefined,
    undefined,
    policy,
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      scene.dispose();
      loader.release();
    }),
  );
  return { app, world: app.world, scene, assets, source: assets.asset("model3d", path) };
});

test("weighted rigid triangles launch a particle along the posed face normal", () =>
  runTest(
    Effect.gen(function* () {
      const { files, descriptor } = fixture();
      Object.assign(descriptor.gltf, {
        nodes: [
          { name: "guard", mesh: 0 },
          { name: "edge", mesh: 0, translation: [4, 0, 0], scale: [3, 1, 1] },
        ],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
        animations: [],
        skins: [],
      });
      descriptor.clips = [];
      const { app, world, scene, assets, source } = yield* surfaceScene(files);
      yield* assets.whenLoaded([source]);
      const entity = world.spawn();
      addTransform3D(world, entity, { qy: Math.SQRT1_2, qw: Math.SQRT1_2 });
      world.add(entity, Model3D, { source });
      world.flush();
      app.step();
      const sample = (weights?: Float32Array) =>
        scene.modelSurface(world, entity, { alpha: 1, slot: "Shell", weights });
      const area = sample();
      expect(area.attach(0.24, 0, 0).primitive).toBe(0);
      expect(area.attach(0.26, 0, 0).primitive).toBe(1);
      const weights = new Float32Array([0, 1]);
      const edge = sample(weights);
      expect(edge.attach(0, 0, 0).primitive).toBe(1);
      weights[1] = 0;
      expect(() => sample(weights)).toThrow(/Shell.*weighted area/);
      const particles = app.get(Particles).programScene();
      const program = compileParticleProgram({
        emitters: [
          {
            id: "sparks",
            capacity: 1,
            lifetime: 1,
            speed: 6,
            shape: { kind: "model", source: "blade" },
            bursts: [{ at: 0, count: 1 }],
          },
        ],
      });
      const play = particles.play("strike", program, {
        sources: {
          blade: { kind: "surface", sample: () => ({ revision: "impact", value: edge.detach }) },
        },
      });
      particles.sample(0);
      app.frame(0);
      const rows = play.view("sparks");
      const birth = { ...rows.worldPosition(0) };
      expect(birth.z).toBeLessThanOrEqual(-4);
      world.destroyImmediate(entity);
      scene.beginFrame(1);
      particles.sample(1 / 60);
      app.frame(0);
      expect(rows.worldPosition(0).x - birth.x).toBeCloseTo(0.1);
      expect(rows.worldPosition(0).z).toBeCloseTo(birth.z);
    }),
  ));

test("surface births sample each actor's requested take before drawing and follow only their own pose", () =>
  runTest(
    Effect.gen(function* () {
      const { files, descriptor, closed } = fixture();
      const { app, world, scene, assets, source } = yield* surfaceScene(files);
      const spawn = (clip: string) => {
        const entity = world.spawn();
        addTransform3D(world, entity, { x: 10, scaleX: 2 });
        world.add(entity, Model3D, { source });
        world.add(entity, ModelAnimation3D, { clip });
        return entity;
      };
      const moving = spawn("Move");
      const held = spawn("Step");
      for (const z of [4, 8]) {
        const camera = world.spawn();
        addTransform3D(world, camera, { x: 12, z });
        world.add(camera, Camera3D);
      }
      world.flush();
      app.stepN(2);
      app.frame(0);
      const sample = (entity = moving, alpha = 0.5) =>
        scene.modelSurface(world, entity, { slot: "Shell", alpha });
      expect(() => sample()).toThrow("not loaded");
      yield* assets.whenLoaded([source]);
      const first = sample();
      const location = first.attach(0, 0, 0.5);
      const spark = first.detach(0, 0, 0.5);
      // At 0.375 s the joint moved 1.5 and the morphed edge is 1.375 units long.
      expect(spark.position.x).toBeCloseTo(14.375);
      expect(spark.normal).toEqual({ x: 0, y: 0, z: 1 });
      expect(first.at(location)).toEqual(spark);
      expect(sample(held).detach(0, 0, 0.5).position.x).toBeCloseTo(11.25);
      expect(() => sample(held).at(location)).toThrow("stale");
      scene.beginFrame(0.5);
      const views = app.get(Render).views.filter((view) => view.kind === "3d");
      expect(views).toHaveLength(2);
      const displayedPoint = (view: View3D) => {
        const { scene: picture } = scene.prepareView(view);
        const root = picture.children.find((child) => child.userData.entity === moving)!;
        const body = root.getObjectByName("body") as SkinnedMesh;
        return body.getVertexPosition(0, new Vector3()).applyMatrix4(body.matrixWorld).x;
      };
      expect(displayedPoint(views[0]!)).toBeCloseTo(13);
      const local = scene.modelSurface(world, moving, { alpha: 1, space: "local" });
      expect(local.at(location).position.x).toBeCloseTo(2.75);
      expect(displayedPoint(views[1]!)).toBeCloseTo(13);
      scene.beginFrame(0);
      scene.beginFrame(0.5);
      expect(sample(moving, 1).at(location).position.x).toBeCloseTo(15.5);
      expect(first.at(location)).toEqual(spark);
      expect(spark.position.x).toBeCloseTo(14.375);
      const saved = world.snapshot();
      world.restore(saved);
      expect(() => sample().at(location)).toThrow("stale");
      const beforeReload = sample().attach(0, 0, 0);
      assets.reload("model3d", path);
      yield* drain;
      assets.advance(0);
      expect(() => sample().at(beforeReload)).toThrow("stale");
      scene.beginFrame(1);
      expect(closed()).toBe(1);
      expect(first.at(location)).toEqual(spark);
      const beforeRemoval = sample().attach(0, 0, 0);
      world.destroyImmediate(moving);
      const replacement = spawn("Move");
      world.flush();
      expect(() => sample()).toThrow("live model");
      expect(() => sample(replacement).at(beforeRemoval)).toThrow("stale");
      descriptor.materials[0] = descriptor.gltf.materials[0]!.name = "New";
      assets.reload("model3d", path);
      yield* drain;
      assets.advance(0);
      expect(() => sample(replacement)).toThrow(/entity .*slot "Shell".*missing/);
    }),
  ));

const captureErrors = Effect.fnUntraced(function* () {
  const ring = ringSink(10);
  configureLogging({ level: "error", sinks: [ring], repeatsPerSecond: null });
  yield* Effect.addFinalizer(() => Effect.sync(() => configureLogging({ level: "warning" })));
  return () =>
    ring
      .records()
      .map((record) => String(record.properties["error"]))
      .join("\n");
});

test("a swap checks current entity selectors at publication and retires a held picture separately", () =>
  runTest(
    Effect.gen(function* () {
      const errors = yield* captureErrors();
      const { files, descriptor, closed } = fixture();
      const { app, assets, loader, handle } = yield* setup(files);
      const original = modelInstance(assets, handle, "")!;
      const releasePicture = original.retain();
      const entity = app.presentation.spawn();
      app.presentation.add(entity, Model3D, { source: handle });
      app.presentation.add(entity, ModelAnimation3D, { clip: "Move" });
      app.presentation.flush();

      const step = descriptor.clips[1]!;
      const animation = descriptor.gltf.animations[1]!;
      step.name = animation.name = "New";
      expect(assets.reload("model3d", path)).toBe(true);
      yield* drain;
      app.presentation.set(entity, ModelAnimation3D, { clip2: "Step" });
      assets.advance(0);
      expect(original.current()).toBe(true);
      expect(closed()).toBe(1);

      step.name = animation.name = "Step";
      descriptor.materials[0] = descriptor.gltf.materials[0]!.name = "New";
      const actor = app.world.spawn();
      app.world.add(actor, Model3D, { source: handle });
      app.world.add(actor, Surface3D, { slot: "Shell" });
      app.world.flush();
      assets.reload("model3d", path);
      yield* drain;
      assets.advance(0);
      expect(original.current()).toBe(true);
      expect(closed()).toBe(2);
      expect(errors()).toContain(`actor.glb presentation entity ${entity} ModelAnimation3D.clip2`);
      expect(errors()).toContain(`actor.glb world entity ${actor} material`);

      app.world.set(actor, Surface3D, { slot: "New" });
      assets.reload("model3d", path);
      yield* drain;
      expect(original.current()).toBe(true);
      assets.advance(0);
      expect(original.current()).toBe(false);
      expect(modelDescriptor(assets, handle)?.materials).toEqual(["New"]);
      original.dispose();
      expect(closed()).toBe(2);
      releasePicture();
      expect(closed()).toBe(3);
      loader.release();
      expect(closed()).toBe(4);
    }),
  ));

test("absolute samples restore sparse channels and blend independent times from the same clip", () =>
  runTest(
    Effect.gen(function* () {
      const { assets, handle } = yield* setup(fixture().files);
      const actor = modelInstance(assets, handle, "")!;
      const thumbnail = modelInstance(assets, handle, "")!;
      const mesh = actor.root.getObjectByName("body") as SkinnedMesh;
      const read = () => [mesh.skeleton.bones[0]!.position.x, mesh.morphTargetInfluences![0]];
      const pose: ModelSample3D = {
        clip: "Move",
        seconds: 0.25,
        clip2: "Move",
        seconds2: 0.75,
        weight: 0.25,
      };
      thumbnail.sample({ ...pose, weight: 1 });
      expect(actor.durationOf("Move")).toBe(1);
      for (const [weight, x, morph] of [
        [0, 1, 0.25],
        [1, 3, 0.75],
        [0.25, 1.5, 0.375],
        [0.25, 1.5, 0.375],
      ] as const) {
        actor.sample({ ...pose, weight });
        expect(read()).toEqual([x, morph]);
      }
      actor.sample({ ...pose, seconds: 1, clip2: "Step", weight: 0.5 });
      expect(read()).toEqual([2, 0.625]);
      actor.sample({ ...pose, clip: "Step", clip2: "" });
      expect(read()).toEqual([0, 0.25]);
      actor.sample({ ...pose, clip: "Step", clip2: "", seconds: 1 });
      expect(read()).toEqual([4, 0.25]);
      actor.sample({ ...pose, clip: "Curve", clip2: "" });
      expect(read()).toEqual([0.625, 0.25]);
      actor.sample(pose);
      expect(read()).toEqual([1.5, 0.375]);
      actor.sample(undefined);
      expect(read()).toEqual([0, 0.25]);
      actor.dispose();
      expect(thumbnail.root.getObjectByName("joint")!.position.x).toBe(3);
      thumbnail.dispose();
    }),
  ));

test("a late success cannot displace the old model after a newer image failed", () =>
  runTest(
    Effect.gen(function* () {
      const errors = yield* captureErrors();
      const { files, closed } = fixture();
      const ready = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      let attempt = 0;
      const { assets, handle, loader } = yield* setup({
        ...files,
        loadImage: () => {
          attempt++;
          if (attempt === 2)
            return Deferred.succeed(ready, undefined).pipe(
              Effect.andThen(Deferred.await(finish)),
              Effect.andThen(files.loadImage()),
            );
          if (attempt === 3) return Effect.fail(new PlatformError({ detail: "corrupt PNG" }));
          return files.loadImage();
        },
      });
      const old = modelInstance(assets, handle, "")!;
      assets.reload("model3d", path);
      yield* Deferred.await(ready);
      assets.reload("model3d", path);
      yield* drain;
      expect(errors()).toContain("actor.glb.parts/abcd/1.png");
      expect(errors()).toContain("corrupt PNG");
      yield* Deferred.succeed(finish, undefined);
      yield* drain;
      assets.advance(0);
      expect(closed()).toBe(1);
      expect(old.current()).toBe(true);
      assets.reload("model3d", path);
      yield* drain;
      assets.advance(0);
      expect(old.current()).toBe(false);
      old.dispose();
      loader.release();
      expect(closed()).toBe(3);
    }),
  ));

test("a released load closes the image even when its host decode finishes late", () =>
  runTest(
    Effect.gen(function* () {
      const { files, closed } = fixture();
      const started = yield* Deferred.make<void>();
      const done = yield* Deferred.make<void>();
      const app = yield* buildApp(createApp().use(assetsPlugin));
      const assets = app.get(Assets) as AssetRegistry;
      const binding = registerModels(
        assets,
        {
          ...files,
          loadImage: () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(done)),
              Effect.andThen(files.loadImage()),
              Effect.uninterruptible,
            ),
        },
        app,
      );
      const handle = assets.asset("model3d", path);
      yield* Deferred.await(started);
      assets.release([handle]);
      assets.advance(0);
      assets.advance(0);
      expect(assets.status(handle).state).toBe("released");
      yield* drain;
      yield* Deferred.succeed(done, undefined);
      yield* drain;
      expect(closed()).toBe(1);
      expect(assets.status(handle).state).toBe("released");
      binding.release();
    }),
  ));

test("incomplete bytes and unsafe texture bindings fail under the logical model path", () =>
  runTest(
    Effect.gen(function* () {
      yield* captureErrors();
      const { files, descriptor, closed } = fixture();
      const truncated = yield* Effect.flip(
        setup({ ...files, fetchBytes: () => Effect.succeed(new Uint8Array(2)) }),
      );
      expect(String(truncated)).toContain("actor.glb.parts/abcd/0.bin");
      descriptor.clips[0]!.duration = 99;
      const mismatch = yield* Effect.flip(setup(files));
      expect(String(mismatch)).toContain("clips[0].duration");
      expect(closed()).toBe(1);
      descriptor.clips[0]!.duration = 1;
      const pbr = descriptor.gltf.materials[0]!.pbrMetallicRoughness;
      pbr.metallicRoughnessTexture.index = 0;
      const mixed = yield* Effect.flip(setup(files));
      expect(String(mixed)).toContain("actor.glb");
      expect(String(mixed)).toContain("metallicRoughnessTexture");
      pbr.metallicRoughnessTexture.index = 1;
      Object.assign(descriptor.gltf.textures[0]!, {
        extensions: { EXT_texture_webp: { source: 0 } },
      });
      const unsupported = yield* Effect.flip(setup(files));
      expect(String(unsupported)).toContain("textures[0].extensions");
    }),
  ));

test("each clone releases its own imported instance matrix buffer once", () =>
  runTest(
    Effect.gen(function* () {
      const { files, descriptor } = fixture();
      const { gltf } = descriptor;
      const extension = "EXT_mesh_gpu_instancing";
      Object.assign(gltf, {
        scenes: [{ name: "Main", nodes: [0] }],
        nodes: [
          {
            name: "props",
            mesh: 0,
            extensions: { [extension]: { attributes: { TRANSLATION: 0 } } },
          },
        ],
        extensionsUsed: [extension],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
        animations: [],
        skins: [],
      });
      descriptor.clips = [];
      descriptor.nodeNames = ["Props"];
      const { assets, handle, loader } = yield* setup(files);
      const one = modelInstance(assets, handle, "")!;
      const two = modelInstance(assets, handle, "")!;
      const a = one.root.getObjectByName("props") as InstancedMesh;
      const b = two.root.getObjectByName("props") as InstancedMesh;
      expect(one.slot(a.material as MeshStandardMaterial)).toBeUndefined();
      expect(a.count).toBe(3);
      expect(a.instanceMatrix.array).not.toBe(b.instanceMatrix.array);
      const released: string[] = [];
      a.instanceMatrix.addEventListener("dispose", () => released.push("one"));
      b.instanceMatrix.addEventListener("dispose", () => released.push("two"));
      one.dispose();
      one.dispose();
      expect(released).toEqual(["one"]);
      expect(b.instanceMatrix.array[28]).toBe(1);
      two.dispose();
      loader.release();
      expect(released).toEqual(["one", "two"]);
    }),
  ));

test("two cameras see independent poses and overrides for scenes sharing mesh and joint roots", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        createApp({ maxEntities: 8, stepRate: 4 })
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(spritePlugin)
          .use(cameraPlugin)
          .use(graphics3D())
          .use(headlessRender()),
      );
      // Headless owns the app's metadata loader. Give the graphics scene its own visual registry.
      const assets = yield* createAssets;
      const { descriptor, files } = fixture();
      descriptor.scenes.push("Portrait");
      descriptor.defaultScene = "Portrait";
      descriptor.nodeNames.push("Backdrop");
      descriptor.gltf.nodes.push({ name: "backdrop" });
      descriptor.gltf.scenes.push({ name: "Portrait", nodes: [0, 1, 2] });
      Object.assign(descriptor.gltf, { scene: 1 });
      const loader = registerModels(assets, files, app);
      const handle = assets.asset("model3d", path);
      const { world } = app;
      for (const playing of [true, false]) {
        const actor = world.spawn();
        addTransform3D(world, actor);
        world.add(actor, Model3D, { source: handle, scene: playing ? "Main" : "" });
        world.add(actor, ModelAnimation3D, { clip: "Move", playing, seconds: playing ? 0 : 0.75 });
        if (!playing)
          world.add(actor, Surface3D, { slot: "Shell", kind: "basic", color: 0x11ccff });
        const camera = world.spawn();
        addTransform3D(world, camera, { z: playing ? 5 : 10 });
        world.add(camera, Camera3D);
      }
      world.flush();
      app.step();
      app.step();
      app.frame(0);
      const device = {
        renderer: { shadowMap: { enabled: false } },
        sample: () => {
          throw new Error("unexpected 2D texture");
        },
      };
      const primitive = world.spawn();
      addTransform3D(world, primitive);
      world.add(primitive, Primitive3D);
      const ledger = new PhysicalResourceLedger(1);
      const scene = new SpatialScene(
        app,
        assets,
        device,
        () => undefined,
        () => true,
        undefined,
        ledger,
      );
      scene.beginFrame(0.5);
      const views = app.get(Render).views.filter((view) => view.kind === "3d");
      expect(views).toHaveLength(2);
      const meshes = (view: View3D) => {
        const result: SkinnedMesh[] = [];
        scene.prepareView(view).scene.traverseVisible((node) => {
          if (node instanceof SkinnedMesh) result.push(node);
        });
        return result;
      };
      expect(meshes(views[0]!)).toHaveLength(0);
      yield* assets.whenLoaded([handle]);
      const thumbnail = modelInstance(assets, handle, "")!;
      thumbnail.sample({ clip: "Move", seconds: 0.1, clip2: "", seconds2: 0, weight: 0 });
      scene.beginFrame(0.5);
      const visible = meshes(views[0]!);
      const positions = (view: View3D) =>
        meshes(view).map((mesh) => mesh.skeleton.bones[0]!.position.x);
      expect(visible).toHaveLength(2);
      expect(visible.map((mesh) => !!mesh.parent!.getObjectByName("backdrop"))).toEqual([
        false,
        true,
      ]);
      expect(visible.map((mesh) => mesh.morphTargetInfluences![0])).toEqual([0.375, 0.75]);
      expect(visible.map((mesh) => mesh.getVertexPosition(0, new Vector3()).x)).toEqual([1.5, 3]);
      expect(visible[0]!.geometry).toBe(visible[1]!.geometry);
      expect(visible[0]!.material).not.toBe(visible[1]!.material);
      expect(positions(views[0]!)).toEqual([1.5, 3]);
      thumbnail.dispose();
      expect(positions(views[1]!)).toEqual([1.5, 3]);
      app.step();
      scene.beginFrame(0.5);
      expect(positions(views[1]!)).toEqual([2.5, 3]);
      const initial = ledger.snapshot();
      expect(initial.skeletons.live).toBe(2);
      expect(initial.buffers.live).toBeGreaterThan(0);
      expect(initial.materials.live).toBeGreaterThan(0);
      for (const generation of [2, 3]) {
        ledger.loseGeneration(generation - 1, generation);
        scene.beginFrame(0.5);
        const recovered = ledger.snapshot();
        for (const kind of ["skeletons", "buffers", "materials"] as const) {
          expect(recovered[kind].live).toBe(initial[kind].live);
          expect(recovered[kind].created).toBe(initial[kind].live * generation);
          expect(recovered[kind].lost).toBe(initial[kind].live * (generation - 1));
        }
      }
      scene.dispose();
      expect(ledger.reconcile().live).toBe(0);
      loader.release();
    }),
  ));

test("a reimport validates each actor against its own replacement clip before switching node indices", () =>
  runTest(
    Effect.gen(function* () {
      const errors = yield* captureErrors();
      const { files, descriptor, closed } = fixture();
      const { gltf } = descriptor;
      const wave = gltf.animations[0]!;
      wave.name = "Wave";
      wave.channels.length = wave.samplers.length = 1;
      gltf.animations = [wave];
      descriptor.clips = [{ name: "Wave", duration: 1 }];
      function generation(body: number): ClipData {
        const hand = 1 - body;
        const root = { name: "body", children: [hand] };
        gltf.nodes[body] = root;
        gltf.nodes[hand] = { name: "hand" };
        descriptor.nodeNames = gltf.nodes.map((node) => node.name);
        gltf.scenes[0]!.nodes = [body];
        wave.channels[0]!.target.node = hand;
        const rest = { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] };
        return {
          version: 2,
          kind: "clip",
          model: {
            source: path,
            scene: {
              name: "Main",
              nodes: [
                { ...rest, id: "body", index: body, parent: -1 },
                { ...rest, id: "hand", index: hand, parent: body },
              ],
            },
            take: {
              name: "Wave",
              duration: 1,
              channels: [
                {
                  node: hand,
                  path: "translation",
                  interpolation: "LINEAR",
                  times: [0, 1],
                  values: [0, 0, 0, 4, 0, 0],
                },
              ],
            },
          },
        };
      }
      const original = generation(0);
      const app = yield* buildApp(
        createApp({ maxEntities: 4, stepRate: 4, rollback: true })
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(spritePlugin)
          .use(cameraPlugin)
          .use(graphics3D())
          .use(animationPlugin({ capacity: { ModelPoseCapture: 1, AnimationCapture: 1 } }))
          .use({ name: "render", build: registerRenderComponents }),
      );
      const assets = app.get(Assets) as AssetRegistry;
      const loader = registerModels(assets, files, app);
      const handle = assets.byPath("model3d", path);
      yield* assets.whenLoaded([handle]);
      const { world } = app;
      const animations = app.get(Animations);
      const actor = world.spawn();
      addTransform3D(world, actor);
      world.add(actor, Model3D, { source: handle });
      const clip = animations.defineClip("wave", original);
      world.add(actor, AnimationPlayer, { clip });
      const held = world.spawn();
      addTransform3D(world, held);
      world.add(held, Model3D, { source: handle });
      world.add(held, AnimationPlayer, { clip });
      world.flush();
      app.step();
      seek(app, actor, 0.5, { sampleNow: true });
      const first = modelInstance(assets, handle, "Main")!;
      first.sample(sampleModelPose3D(world, actor, 1));
      expect(first.root.getObjectByName("hand")!.position.x).toBeCloseTo(2);
      world.set(actor, AnimationPlayer, { playing: false });
      seek(app, held, 0.5, { sampleNow: true });
      play(app, held, clip, { capture: true, restart: true, fade: 1 });
      app.step();
      stopAnimation(app, held);
      app.stepN(8);
      const saved = world.snapshot();
      const skinPath = "costume.glb";
      const resources = descriptor.resources;
      descriptor.resources = resources.map(({ uri }) => ({
        uri,
        path: skinPath + ".parts/abcd/" + uri,
      }));
      const skin = assets.byPath("model3d", skinPath);
      yield* assets.whenLoaded([skin]);
      descriptor.resources = resources;
      const next = generation(1);
      const failures: string[] = [];
      const reload = (name: string, data: ClipData) => {
        const ready = Deferred.makeUnsafe<void>();
        const clips = new Map([[name, data]]);
        assets.reload("model3d", path, {
          related: { clips, animations },
          ready: () => Deferred.doneUnsafe(ready, Effect.void),
          commit() {
            animations.replaceClips(clips);
            return true;
          },
          failed(error) {
            failures.push(error.message);
            Deferred.doneUnsafe(ready, Effect.die(error));
          },
        });
        return Deferred.await(ready);
      };
      yield* reload("unrelated", next);
      assets.advance(0);
      expect(errors()).toContain("missing posed node 0 under parent -1");
      expect(animations.revision).toBe(0);
      expect(closed()).toBe(1);
      yield* reload("wave", original);
      assets.advance(0);
      expect(failures[1]).toContain('clip "wave" scene "Main" missing posed node 0');
      expect(animations.revision).toBe(0);
      world.setField(actor, Model3D, "skin", skin);
      yield* reload("wave", next);
      assets.advance(0);
      expect(failures[2]).toContain("missing posed node 1 under parent -1");
      expect(animations.revision).toBe(0);
      expect(first.current()).toBe(true);
      expect(
        sampleModelPose3D(world, actor, 1)?.nodes.find((node) => node.index === 1)?.local.x,
      ).toBeCloseTo(2);
      world.setField(actor, Model3D, "skin", 0);
      yield* reload("wave", next);
      world.restore(saved);
      expect(animations.revision).toBe(0);
      assets.advance(0);
      expect(failures).toHaveLength(3);
      expect(animations.revision).toBe(1);
      expect(modelDescriptor(assets, handle)?.nodeNames).toEqual(["hand", "body"]);
      const actorModel = modelInstance(assets, handle, "Main")!;
      actorModel.sample(sampleModelPose3D(world, actor, 1));
      expect(actorModel.root.getObjectByName("hand")!.position.x).toBeCloseTo(2);
      expect(actorModel.root.getObjectByName("body")!.position.x).toBe(0);
      expect(first.current()).toBe(false);
      expect(first.root.getObjectByName("hand")!.position.x).toBeCloseTo(2);
      expect(closed()).toBe(3);
      first.dispose();
      expect(closed()).toBe(4);
      const takeover = () => {
        actorModel.sample(sampleModelPose3D(world, held, 1));
        expect(actorModel.root.getObjectByName("hand")!.position.x).toBeCloseTo(1.5);
        world.add(held, ModelAnimation3D, { clip: "Wave", playing: false, seconds: 0.25 });
        world.flush();
        expect(sampleModelPose3D(world, held, 1)).toBeUndefined();
        play(app, actor, clip, { capture: true, restart: true, fade: 1 });
        app.step();
        actorModel.sample(sampleModelPose3D(world, actor, 1));
        expect(actorModel.root.getObjectByName("hand")!.position.x).toBeCloseTo(1.5);
        return world.stateHash();
      };
      const hash = takeover();
      world.restore(saved);
      expect(takeover()).toBe(hash);
      actorModel.dispose();
      loader.release();
      expect(closed()).toBe(6);
    }),
  ));

test.each([false, true])(
  "late clones, shadows and held ID pictures use the controller pose and return to direct playback (layered=%s)",
  (layered) =>
    runTest(
      Effect.gen(function* () {
        const errors = yield* captureErrors();
        const { files, closed, descriptor } = fixture();
        descriptor.nodeNames[1] = "joint";
        descriptor.scenes.push("Backdrop");
        descriptor.nodeNames.push("extra");
        descriptor.gltf.nodes.push({ name: "extra" });
        descriptor.gltf.scenes.push({ name: "Backdrop", nodes: [2] });
        const app = yield* buildApp(
          createApp({ maxEntities: 8, stepRate: 4, rollback: true })
            .use(transformPlugin)
            .use(assetsPlugin)
            .use(spritePlugin)
            .use(cameraPlugin)
            .use(graphics3D())
            .use(animationPlugin())
            .use(headlessRender({ platform: files })),
        );
        const assets = yield* createAssets;
        const loader = registerModels(assets, files, app);
        const handle = assets.asset("model3d", path);
        expect(app.get(Assets).asset("model3d", path)).toBe(handle);
        const { world } = app;
        const rest = {
          translation: [0, 0, 0],
          rotation: [0, 0, 0, 1],
          scale: [1, 1, 1],
          parent: -1,
        };
        const animations = app.get(Animations);
        const move: ClipData = {
          version: 2,
          kind: "clip",
          model: {
            source: path,
            scene: {
              name: "Main",
              sockets: [{ ...rest, id: "tool", node: 1 }],
              nodes: [
                { ...rest, index: 1, id: "joint" },
                { ...rest, index: 0, id: "body", weights: [0.25] },
              ],
            },
            take: {
              name: "Move",
              duration: 1,
              channels: [
                {
                  node: 1,
                  path: "translation",
                  interpolation: "LINEAR",
                  times: [0, 1],
                  values: [0, 0, 0, 4, 0, 0],
                },
                {
                  node: 0,
                  path: "weights",
                  interpolation: "LINEAR",
                  times: [0, 1],
                  values: [0, 1],
                },
              ],
            },
          },
        };
        const clip = animations.defineClip("move", move);
        const actor = world.spawn();
        addTransform3D(world, actor);
        world.add(actor, Model3D, { source: handle, castShadow: true });
        if (layered) {
          const child = {
            version: 2,
            kind: "machine",
            start: "walk",
            states: { walk: { clip: "move" } },
          } as const;
          animations.defineMachine("action", child);
          const machine = animations.defineMachine("actor", {
            ...child,
            layers: [
              {
                id: "upper",
                machine: "action",
                mode: "override",
                mask: { include: ["joint"] },
                speed: 1,
                sync: "base",
                weight: 0.4,
                events: "active",
              },
            ],
          });
          world.add(actor, AnimationStateMachine, { machine });
        } else world.add(actor, AnimationPlayer, { clip });
        for (const z of [4, 8]) {
          const camera = world.spawn();
          addTransform3D(world, camera, { z });
          world.add(camera, Camera3D);
        }
        world.flush();
        app.stepN(3);
        app.frame(0);
        const [live, portrait] = app.get(Render).views.filter((view) => view.kind === "3d");
        // Observe actual skinned ID geometry at the device boundary, before rasterization.
        const samples: number[][] = [];
        const device = {
          available: true,
          enter() {},
          leave() {},
          retainCoverage() {},
          renderer: {
            shadowMap: { enabled: false },
            setRenderTarget() {},
            setClearColor() {},
            clear() {},
            render(scene: Scene) {
              scene.updateMatrixWorld(true);
              scene.traverseVisible((mesh) => {
                if (mesh instanceof SkinnedMesh)
                  samples.push([
                    mesh.getVertexPosition(0, new Vector3()).x,
                    mesh.morphTargetInfluences![0]!,
                  ]);
              });
            },
            async readRenderTargetPixelsAsync() {
              return new Uint8Array(4);
            },
          },
        } as unknown as SpatialDevice;
        const spatial = new SpatialScene(
          app,
          assets,
          device,
          () => undefined,
          () => true,
        );
        const picker = new SpatialPicker(app, device, () => true);
        spatial.beginFrame(0.5);
        expect(spatial.complete).toBe(false);
        yield* assets.whenLoaded([handle]);
        spatial.beginFrame(0.5);
        const publish = (view: View3D) => {
          const { scene, camera } = spatial.prepareView(view);
          picker.stage(view, scene, camera, 32, 32);
          picker.commit();
          return scene.getObjectByName("body") as SkinnedMesh;
        };
        const body = publish(portrait!);
        expect(body.castShadow).toBe(true);
        const direct = modelInstance(assets, handle, "Main")!;
        const reference = direct.root.getObjectByName("body") as SkinnedMesh;
        for (const alpha of [0, 0.5, 1]) {
          spatial.beginFrame(alpha);
          direct.sample({
            clip: "Move",
            seconds: (1 + alpha) / 4,
            clip2: "",
            seconds2: 0,
            weight: 0,
          });
          direct.root.updateMatrixWorld(true);
          expect(body.morphTargetInfluences).toEqual(reference.morphTargetInfluences);
          expect(body.getVertexPosition(1, new Vector3())).toEqual(
            reference.getVertexPosition(1, new Vector3()),
          );
        }
        direct.dispose();
        spatial.beginFrame(0.5);
        expect(body.getVertexPosition(0, new Vector3()).x).toBeCloseTo(1.5);
        expect(spatial.measure()).toMatchObject({
          skeletons: 1,
          posedModels: 1,
          sampledChannels: layered ? 3 : 2,
          skinnedVertices: 3,
        });
        const snapshot = world.snapshot();
        descriptor.gltf.scenes[0]!.nodes = [0];
        descriptor.gltf.scenes[1]!.nodes = [1, 2];
        assets.reload("model3d", path);
        yield* drain;
        assets.advance(0);
        expect(errors()).toContain("missing posed node 1");
        expect(closed()).toBe(1);
        seek(app, actor, 0.75, { sampleNow: true });
        const posed = spatial.modelSurface(world, actor, { alpha: 0, slot: "Shell" });
        expect(posed.detach(0, 0, 0.5).position.x).toBeCloseTo(3.875);
        spatial.beginFrame(0);
        expect(publish(live!)).toBe(body);
        for (const view of [live!, portrait!]) {
          const { x, y } = view.viewport;
          const result = yield* Effect.promise(() => picker.pick(view, x, y));
          expect(result.kind).toBe("miss");
        }
        expect(samples).toEqual([
          [3, 0.75],
          [1.5, 0.375],
        ]);
        world.restore(snapshot);
        spatial.beginFrame(0);
        expect(body.getVertexPosition(0, new Vector3()).x).toBeCloseTo(2);
        descriptor.gltf.scenes[0]!.nodes = [0, 1];
        descriptor.gltf.scenes[1]!.nodes = [2];
        const failures: Error[] = [];
        const reload = (length: number) =>
          assets.reload("model3d", path, {
            ready() {},
            commit() {
              animations.replaceClips(new Map([["move", { ...move, length }]]));
              return true;
            },
            failed(error) {
              failures.push(error);
            },
          });
        expect(reload(1e-8)).toBe(true);
        yield* drain;
        assets.advance(0);
        expect(failures[0]?.message).toContain("zero ticks");
        expect(animations.revision).toBe(0);
        expect(closed()).toBe(2);
        spatial.beginFrame(1);
        expect(publish(live!)).toBe(body);
        expect(reload(2)).toBe(true);
        yield* drain;
        expect(animations.revision).toBe(0);
        assets.advance(0);
        expect(animations.revision).toBe(1);
        spatial.beginFrame(1);
        let replacement = publish(live!);
        expect(replacement).not.toBe(body);
        expect(replacement.getVertexPosition(0, new Vector3()).x).toBeCloseTo(1);
        // The old portrait still owns its source.
        expect(closed()).toBe(2);
        if (layered) {
          const status = { state: "", phase: 0, weight: 0, generation: 0, transition: 0 };
          const layers = animationLayers(app);
          expect(layers.readLayer(actor, "upper", status)).toBe(true);
          const before = { ...status };
          const checkpoint = world.snapshot();
          const skinPath = "alternate.glb";
          descriptor.resources = descriptor.resources.map(({ uri }) => ({
            uri,
            path: skinPath + ".parts/abcd/" + uri,
          }));
          const skin = assets.asset("model3d", skinPath);
          yield* assets.whenLoaded([skin]);
          world.setField(actor, Model3D, "skin", skin);
          spatial.beginFrame(1);
          const skinned = publish(live!);
          expect(skinned).not.toBe(replacement);
          expect(skinned.getVertexPosition(0, new Vector3()).x).toBeCloseTo(1);
          expect(modelSocketOf(app, actor, "tool").m03).toBeCloseTo(1);
          expect(layers.readLayer(actor, "upper", status)).toBe(true);
          expect(status).toEqual(before);
          world.add(actor, Surface3D, { slot: "missing", kind: "basic" });
          expect(() => spatial.beginFrame(1)).toThrow("missing in model " + skin + " scene");
          world.remove(actor, Surface3D);
          app.step();
          world.restore(checkpoint);
          spatial.beginFrame(1);
          replacement = publish(live!);
          expect(replacement.getVertexPosition(0, new Vector3()).x).toBeCloseTo(1);
          expect(modelSocketOf(app, actor, "tool").m03).toBeCloseTo(1);
          expect(layers.readLayer(actor, "upper", status)).toBe(true);
          expect(status).toEqual(before);
          world.remove(actor, AnimationStateMachine);
        } else stopAnimation(app, actor);
        world.add(actor, ModelAnimation3D, {
          clip: "Step",
          seconds: 1,
          mode: "clamp",
          playing: false,
        });
        world.flush();
        spatial.beginFrame(1);
        expect(replacement.morphTargetInfluences).toEqual([0.25]);
        expect(replacement.skeleton.bones[0]!.position.x).toBe(4);
        world.remove(actor, ModelAnimation3D);
        spatial.beginFrame(1);
        expect(replacement.skeleton.bones[0]!.position.x).toBe(0);
        spatial.dispose();
        loader.release();
        expect(closed()).toBe(layered ? 3 : 2);
        picker.dispose();
        expect(closed()).toBe(layered ? 5 : 4);
      }),
    ),
);

const crowdView = view3D({
  viewport: { x: 0, y: 0, width: 128, height: 64 },
  clearColor: 0,
  pose: { ...affine3D.identity(), m23: 5 },
  projection: { kind: "orthographic", height: 2, near: 0.1, far: 10 },
});

test("a transparent single-mesh model reports one hierarchy fallback per view", () =>
  runTest(
    Effect.gen(function* () {
      const { files, descriptor } = fixture();
      Object.assign(descriptor.gltf, {
        nodes: [{ name: "body", mesh: 0 }, { name: "joint" }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
        animations: [],
        skins: [],
      });
      descriptor.clips = [];
      const { world, scene, assets, source } = yield* surfaceScene(files);
      yield* assets.whenLoaded([source]);
      const id = world.spawn();
      addTransform3D(world, id);
      world.add(id, Model3D, { source });
      world.add(id, Surface3D, { slot: "Shell", kind: "basic", alphaMode: "blend" });
      scene.beginFrame(1, [crowdView]);
      scene.prepareView(crowdView);
      const reports = scene.batchStats();
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({ key: String(id), fallback: "model hierarchy" });
    }),
  ));

test("32 actors retain private skeletons over 100 visibility changes and honor both camera masks", () =>
  runTest(
    Effect.gen(function* () {
      const { world, scene, assets, source } = yield* surfaceScene(fixture().files);
      yield* assets.whenLoaded([source]);
      const ids = Array.from({ length: 32 }, (_, i) => {
        const id = world.spawn();
        addTransform3D(world, id);
        world.add(id, Model3D, { source, layer: i === 31 ? 1 : 0 });
        world.add(id, ModelAnimation3D, { clip: "Move", playing: false, seconds: 0.75 });
        return id;
      });
      const primary = { ...crowdView, layerMask: 1 };
      const secondary = { ...crowdView, layerMask: 2 };
      const meshes = (view: View3D) => {
        const result: SkinnedMesh[] = [];
        scene.prepareView(view).scene.traverseVisible((node) => {
          if (node instanceof SkinnedMesh) result.push(node);
        });
        return result;
      };
      const views = [primary, secondary];
      scene.beginFrame(1, views);
      const original = meshes(primary).map((mesh) => mesh.skeleton);
      expect(original).toHaveLength(31);
      for (let i = 0; i < 100; i++) {
        for (const id of ids.slice(0, 31)) world.setField(id, Model3D, "visible", false);
        scene.beginFrame(1, views);
        expect(meshes(primary)).toHaveLength(0);
        expect(meshes(secondary)[0]!.skeleton.bones[0]!.position.x).toBeCloseTo(3);
        expect(scene.measure().dormantActors).toBe(31);
        for (const id of ids) world.setField(id, Model3D, "visible", true);
        scene.beginFrame(1, views);
        expect(meshes(primary).every((mesh, index) => mesh.skeleton === original[index])).toBe(
          true,
        );
      }
      scene.beginFrame(1, []);
      expect(scene.measure().dormantActors).toBe(32);
      for (const id of ids) world.destroyImmediate(id);
      scene.beginFrame(1, views);
      expect(scene.measure().skeletons).toBe(0);
    }),
  ));

test("dormant count, private bytes and age retire the least recently seen full identities", () =>
  runTest(
    Effect.gen(function* () {
      for (const limits of [{ maxDormantActors: 1 }, { maxDormantBytes: 0 }, { idleFrames: 1 }]) {
        const { world, scene, assets, source } = yield* surfaceScene(fixture().files, {
          ...defaultResidency,
          ...limits,
        });
        yield* assets.whenLoaded([source]);
        const ids = Array.from({ length: 2 }, () => {
          const id = world.spawn();
          addTransform3D(world, id);
          world.add(id, Model3D, { source });
          return id;
        });
        scene.beginFrame(1);
        const roots = scene.prepareView(crowdView).scene.children;
        const originals = ids.map(
          (id) =>
            (
              roots
                .find((root) => root.userData.entity === id)!
                .getObjectByName("body") as SkinnedMesh
            ).skeleton,
        );
        scene.beginFrame(1, []);
        if (limits.idleFrames) {
          expect(scene.measure().dormantActors).toBe(2);
          scene.beginFrame(1, []);
        }
        expect(originals[0]!.boneTexture).toBeNull();
        expect(!!originals[1]!.boneTexture).toBe(limits.maxDormantActors === 1);
      }
    }),
  ));

test("two model sources share one admission budget and a destroyed pending actor never appears", () =>
  runTest(
    Effect.gen(function* () {
      const { files, descriptor } = fixture();
      const { world, scene, assets, source } = yield* surfaceScene(
        {
          ...files,
          fetchText: (file: string) =>
            Effect.succeed(JSON.stringify(descriptor).replaceAll(path, file)),
        },
        { ...defaultResidency, uploadBytesPerFrame: 160 },
      );
      const second = assets.asset("model3d", "other.glb");
      yield* assets.whenLoaded([source, second]);
      const actors = [source, source, second].map((handle) => {
        const id = world.spawn();
        addTransform3D(world, id);
        world.add(id, Model3D, { source: handle });
        return id;
      });
      scene.beginFrame(1, [crowdView]);
      expect(scene.pending).toBe(true);
      const shown = () =>
        scene
          .prepareView(crowdView)
          .scene.children.filter((root) => root.visible)
          .map((root) => root.userData.entity);
      expect(shown()).toEqual(actors.slice(0, 2));
      world.destroyImmediate(actors[2]!);
      scene.beginFrame(1, [crowdView]);
      expect(scene.pending).toBe(false);
      expect(shown()).toEqual(actors.slice(0, 2));
    }),
  ));

test("a deferred model refines only the requesting view, retaining the resident batch", () =>
  runTest(
    Effect.gen(function* () {
      const { files, descriptor } = fixture();
      Object.assign(descriptor.gltf, {
        nodes: [{ name: "body", mesh: 0 }, { name: "joint" }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
        animations: [],
        skins: [],
      });
      descriptor.clips = [];
      const gate = yield* Deferred.make<void>();
      const {
        app,
        scene,
        assets,
        source: base,
      } = yield* surfaceScene({
        ...files,
        fetchText: (file: string) =>
          Effect.gen(function* () {
            if (file !== path) yield* Deferred.await(gate);
            return JSON.stringify(descriptor).replaceAll(path, file);
          }),
      });
      const source = assets.declare("model3d", "detail.glb");
      yield* assets.whenLoaded([base]);
      const world = app.presentation;
      const chunk = world.spawn();
      const ids = [-1, 0].map((x) => {
        const id = world.spawn();
        addTransform3D(world, id, { x });
        world.add(id, Model3D, { source });
        world.add(id, VisibilityRange3D, { base, chunk, deviation: 0.05, tolerance: 2 });
        return id;
      });
      const sampled: number[][] = [];
      const device = {
        available: true,
        enter() {},
        leave() {},
        retainCoverage() {},
        renderer: {
          setRenderTarget() {},
          setClearColor() {},
          clear() {},
          render(selection: Scene) {
            sampled.push(
              selection.children.flatMap((node) =>
                node instanceof Mesh ? [node.geometry.id] : [],
              ),
            );
          },
          async readRenderTargetPixelsAsync() {
            const slot = entitySlot(ids[1]!);
            return new Uint8Array([2, slot >> 8, slot & 255, 255]);
          },
        },
      } as unknown as SpatialDevice;
      const picker = new SpatialPicker(app, device, () => true);
      yield* Effect.addFinalizer(() => Effect.sync(() => picker.dispose()));
      const show = (height: number, expected: number, publish = false) => {
        const { scene: picture, camera } = scene.prepareView(
          crowdView,
          undefined,
          height * 2,
          height,
        );
        const batches = picture.children.filter(
          (root) => root.visible && root instanceof InstancedMesh,
        );
        expect(batches).toHaveLength(1);
        expect(batches[0]!.userData.entities).toEqual(ids);
        expect(batches[0]!.userData.modelInstance.path).toBe(assets.nameOf(expected));
        expect(scene.selection.levels.map((l) => l.displayed)).toEqual([expected, expected]);
        if (publish) {
          picker.stage(crowdView, picture, camera, height * 2, height, 7);
          picker.commit();
        }
        return (batches[0] as InstancedMesh).geometry.id;
      };
      scene.beginFrame(1, [crowdView]);
      show(64, base);
      expect(assets.status(source).state).toBe("released");
      const low = show(128, base, true);
      expect(assets.status(source).state).toBe("pending");
      expect(scene.selection.levels[0]?.excessPx).toBeCloseTo(1.2);
      yield* Deferred.succeed(gate, undefined);
      yield* assets.whenLoaded([source]);
      scene.beginFrame(1, [crowdView]);
      const high = show(128, source);
      expect(low).not.toBe(high);
      const pick = () => Effect.promise(() => picker.pick(crowdView, 64, 32));
      expect(yield* pick()).toMatchObject({ kind: "hit", entity: ids[1] });
      show(64, base);
      show(128, source, true);
      expect(yield* pick()).toMatchObject({ kind: "hit", entity: ids[1] });
      expect(sampled).toEqual([
        [low, low],
        [high, high],
      ]);
      world.add(ids[1]!, Surface3D, { slot: "Shell", kind: "basic", color: 0x335588 });
      const parent = world.spawn();
      addTransform3D(world, parent, { scaleX: 2, scaleY: 1.5 });
      reparent3D(world, ids[0]!, parent, false);
      const individual = () => {
        scene.beginFrame(1, [crowdView]);
        const { scene: picture, camera } = scene.prepareView(crowdView, 7, 256, 128);
        const owners = picture.children.filter(
          (node) => node.visible && node.userData.world === world,
        );
        expect(owners.every((node) => !(node instanceof InstancedMesh))).toBe(true);
        picker.stage(crowdView, picture, camera, 256, 128, 7);
        picker.commit();
        return owners.map((node) => node.userData.entity);
      };
      expect(individual()).toEqual(ids);
      expect(yield* pick()).toMatchObject({ kind: "hit", entity: ids[1] });
      expect(sampled.at(-1)).toEqual([high, high]);
      world.setField(parent, Transform3D, "x", 100);
      refreshTransform3D(world, parent);
      expect(individual()).toEqual([ids[1]]);
      expect(yield* pick()).toMatchObject({ kind: "hit", entity: ids[1] });
      expect(sampled.at(-1)).toEqual([high]);
      world.destroyImmediate(ids[1]!);
      expect(entitySlot(world.spawn())).toBe(entitySlot(ids[1]!));
      expect((yield* pick()).kind).toBe("stale");
    }),
  ));

test("a one-byte source miss fails before transfer and releasing a held clone restores capacity", () =>
  runTest(
    Effect.gen(function* () {
      const { files, descriptor } = fixture();
      yield* captureErrors();
      const bytes = descriptor.gltf.buffers[0]!.byteLength + descriptor.imageBytes;
      let transfers = 0;
      const { assets, source } = yield* surfaceScene(
        {
          ...files,
          fetchText: (file: string) =>
            Effect.succeed(JSON.stringify(descriptor).replaceAll(path, file)),
          fetchBytes: () => {
            transfers++;
            return files.fetchBytes();
          },
        },
        { ...defaultResidency, maxSourceBytes: bytes * 2 - 1 },
      );
      yield* assets.whenLoaded([source]);
      const clone = modelInstance(assets, source, "")!;
      const other = assets.asset("model3d", "spare.glb");
      const miss = yield* Effect.flip(assets.whenLoaded([other]));
      expect(miss.message).toContain("requires " + bytes + " bytes, available " + (bytes - 1));
      expect(transfers).toBe(1);
      clone.dispose();
      assets.release([source]);
      assets.advance(0);
      assets.advance(0);
      yield* assets.whenLoaded([other]);
      expect(transfers).toBe(2);
    }),
  ));

test("unseen variant preparation survives one reader leaving and rejects work from a lost generation", () =>
  withHeadlessDomAdapter(() =>
    runTest(
      Effect.gen(function* () {
        const { files } = fixture();
        const { platform } = createMockWebGPUPlatform();
        const opened = createMockOpenWebGPU().opened;
        const gpu = opened.device!;
        Object.assign(gpu, {
          pushErrorScope() {},
          async popErrorScope() {
            return null;
          },
        });
        Object.assign(gpu.queue, { async onSubmittedWorkDone() {} });
        const app = yield* buildApp(
          createApp({ presentationEntities: 8 })
            .use(transformPlugin)
            .use(assetsPlugin)
            .use(spritePlugin)
            .use(cameraPlugin)
            .use(graphics3D())
            .use({ name: "render-components", build: registerRenderComponents }),
        );
        let pending = Promise.withResolvers<void>();
        let compiling = Promise.withResolvers<void>();
        const draws: string[] = [];
        const listeners = new Set<() => void>();
        const loading = yield* Deferred.make<void>();
        let fail = false;
        let loads = 0;
        const spatial = {
          available: true,
          onContextLoss(release: () => void) {
            listeners.add(release);
            return () => listeners.delete(release);
          },
          enter() {},
          leave() {},
          release() {},
          dispose() {},
          draw(scene: Scene) {
            const mesh = scene.getObjectByName("body") as SkinnedMesh;
            expect(mesh.castShadow).toBe(true);
            draws.push("color");
          },
          renderer: {
            shadowMap: { enabled: false },
            compileAsync() {
              compiling.resolve();
              return pending.promise;
            },
            setRenderTarget() {},
            setClearColor() {},
            clear() {},
            render(scene: Scene) {
              if (fail) throw new Error("pick pass rejected");
              expect(scene.children[0]).toBeInstanceOf(SkinnedMesh);
              draws.push("pick");
            },
          },
        } as unknown as SpatialDevice;
        Object.assign(platform, files, {
          fetchText(file: string) {
            if (file === "pending.glb")
              return Deferred.succeed(loading, undefined).pipe(Effect.andThen(Effect.never));
            loads++;
            return files.fetchText();
          },
        });
        const render = yield* PixiRender.make(
          app,
          app.get(Assets),
          platform,
          DEFAULT_LAYERS,
          { backend: "webgpu" },
          async () => ({ ...opened, spatial }),
          true,
        );
        const prime = (model = path) =>
          render.prepare({
            variants: [
              {
                kind: "model",
                id: "display",
                revision: "1",
                path: model,
                passes: ["color", "shadow", "pick"],
              },
            ],
          });
        const scope = yield* Scope.make();
        const first = yield* prime().pipe(Scope.provide(scope), Effect.forkChild);
        yield* Effect.promise(() => compiling.promise);
        const other = yield* Effect.forkChild(prime());
        yield* Scope.close(scope, Exit.void);
        const cancelled = yield* Fiber.await(first);
        expect(Exit.isFailure(cancelled) && Cause.hasInterruptsOnly(cancelled.cause)).toBe(true);
        pending.resolve();
        const ready = yield* Fiber.join(other);
        expect(ready.inspect().kind).toBe("ready");
        expect(draws).toEqual(["color", "pick"]);
        expect(loads).toBe(1);
        fail = true;
        expect(yield* Effect.flip(prime())).toMatchObject({
          reason: "execution",
          subject: "display",
          detail: expect.stringContaining("pick pass rejected"),
        });
        fail = false;
        pending = Promise.withResolvers<void>();
        compiling = Promise.withResolvers<void>();
        const late = yield* Effect.forkChild(prime());
        yield* Effect.promise(() => compiling.promise);
        for (const notify of listeners) notify();
        expect(ready.inspect().kind).toBe("invalidated");
        const invalidated = yield* Fiber.await(late);
        expect(Exit.findErrorOption(invalidated)).toMatchObject({
          _tag: "Some",
          value: { _tag: "PreparationFailure", reason: "invalidated", subject: "display" },
        });
        pending.resolve();
        const renewed = yield* prime();
        expect(renewed.inspect().kind).toBe("ready");
        expect(draws).toEqual(["color", "pick", "color", "color", "pick"]);
        const waiting = yield* Effect.forkChild(
          prime("pending.glb").pipe(
            Effect.catchTag("PreparationFailure", (error) => Effect.succeed(error.reason)),
          ),
        );
        yield* Deferred.await(loading);
        render.setQuality(render.quality === "high" ? "low" : "high");
        expect(yield* Fiber.join(waiting)).toBe("invalidated");
        const assets = app.get(Assets);
        expect(assets.status(assets.declare("model3d", "pending.glb")).state).toBe("released");
        expect(renewed.inspect().kind).toBe("invalidated");
      }),
    ),
  ));

test("a model decode in progress keeps the surviving prefetch reader and releases the image once", () =>
  runTest(
    Effect.gen(function* () {
      const { files, closed } = fixture();
      const app = yield* buildApp(createApp().use(assetsPlugin));
      const assets = app.get(Assets) as AssetRegistry;
      const started = yield* Deferred.make<void>();
      const done = yield* Deferred.make<void>();
      let decodes = 0;
      const loader = registerModels(
        assets,
        {
          ...files,
          loadImage: () =>
            Effect.gen(function* () {
              decodes++;
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(done);
              return yield* files.loadImage();
            }),
        },
        app,
      );
      const group = { id: "model", revision: "1", roots: [{ asset: "model3d", path }] };
      const a = yield* Scope.make();
      const b = yield* Scope.make();
      const first = yield* assets.prefetch(group).pipe(Scope.provide(a), Effect.forkChild);
      const second = yield* assets.prefetch(group).pipe(Scope.provide(b), Effect.forkChild);
      yield* Deferred.await(started);
      yield* Scope.close(a, Exit.void);
      expect(Exit.isFailure(yield* Fiber.await(first))).toBe(true);
      yield* Deferred.succeed(done, undefined);
      expect((yield* Fiber.join(second)).inspect().kind).toBe("ready");
      expect(decodes).toBe(1);
      expect(closed()).toBe(0);
      yield* Scope.close(b, Exit.void);
      assets.advance(0);
      assets.advance(0);
      expect(closed()).toBe(1);
      loader.release();
      expect(closed()).toBe(1);
    }),
  ));

test("a deforming member does not inherit a rigid chunk rejection", () =>
  runTest(
    Effect.gen(function* () {
      const { app, scene, assets, source } = yield* surfaceScene(fixture().files);
      yield* assets.whenLoaded([source]);
      const w = app.presentation;
      const chunk = w.spawn();
      const actor = w.spawn();
      const box = w.spawn();
      for (const id of [actor, box]) {
        addTransform3D(w, id, { x: 100 });
        w.add(id, VisibilityRange3D, { chunk, far: 10 });
      }
      w.add(actor, Model3D, { source });
      w.add(box, Primitive3D);
      scene.beginFrame(1, [crowdView]);
      const { scene: picture } = scene.prepareView(crowdView);
      const visible = picture.children.filter((node) => node.visible && node.userData.world === w);
      expect(visible.map((node) => node.userData.entity)).toEqual([actor]);
      expect(scene.selection.rejectedChunks).toBe(0);
      expect((visible[0]!.getObjectByName("body") as SkinnedMesh).frustumCulled).toBe(false);
    }),
  ));

test("sparse slot changes preserve a sibling's imported samplers, skin and morph", () =>
  runTest(
    Effect.gen(function* () {
      const { world, scene, assets, source } = yield* surfaceScene(fixture().files);
      yield* assets.whenLoaded([source]);
      const first = world.spawn(),
        second = world.spawn();
      for (const id of [first, second]) {
        addTransform3D(world, id);
        world.add(id, Model3D, { source });
      }
      const show = () => {
        scene.beginFrame(1);
        const meshes: SkinnedMesh[] = [];
        scene.prepareView(crowdView).scene.traverseVisible((node) => {
          if (node instanceof SkinnedMesh) meshes.push(node);
        });
        return meshes;
      };
      const originals = show();
      const original = originals[0]!.material as MeshStandardMaterial;
      world.add(first, SurfaceOverride3D, {
        slot: "Shell",
        fields: SurfaceField.Tint | SurfaceField.Opacity,
        tint: 0xff0000,
        opacity: 0.5,
        roughness: 0,
      });
      const changed = show();
      const material = changed[0]!.material as MeshStandardMaterial;
      expect(material.color.getHex()).toBe(0xff0000);
      expect(material.opacity).toBeCloseTo(0.5);
      expect(material.transparent).toBe(false);
      expect(material.roughness).toBe(original.roughness);
      expect(material.map).toBe(original.map);
      expect(material.metalnessMap).toBe(original.metalnessMap);
      expect(changed[1]!.material).toBe(original);
      expect(original.color.getHex()).toBe(0xffffff);
      expect(changed[0]!.skeleton).toBe(originals[0]!.skeleton);
      expect(changed[0]!.morphTargetInfluences).toEqual([0.25]);
      world.set(first, SurfaceOverride3D, {
        slot: "",
        fields: SurfaceField.Roughness | SurfaceField.Metalness | SurfaceField.Emission,
        roughness: 0.25,
        metalness: 0.75,
        emission: 2,
      });
      expect(show()[0]!.material).toMatchObject({
        roughness: 0.25,
        metalness: 0.75,
        emissiveIntensity: 2,
        opacity: 1,
      });
      world.setField(first, SurfaceOverride3D, "slot", "Absent");
      expect(show).toThrow("entity " + first + " SurfaceOverride3D.slot missing: Absent");
    }),
  ));
