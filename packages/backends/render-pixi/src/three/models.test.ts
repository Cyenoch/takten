import { expect, test } from "bun:test";
import { Assets, assetsPlugin, createAssets, type AssetRegistry } from "@takten/assets";
import { Camera3D, cameraPlugin } from "@takten/camera";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import {
  graphics3D,
  Model3D,
  ModelAnimation3D,
  Surface3D,
  type ModelSample3D,
} from "@takten/graphics3d";
import { configureLogging, ringSink } from "@takten/log";
import { PlatformError } from "@takten/platform";
import { headlessRender, Render, type View3D } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { addTransform3D, transformPlugin } from "@takten/transform";
import { Deferred, Effect } from "effect";
import {
  ClampToEdgeWrapping,
  InstancedMesh,
  LinearFilter,
  LinearMipmapLinearFilter,
  MeshStandardMaterial,
  NearestFilter,
  NoColorSpace,
  RepeatWrapping,
  SkinnedMesh,
  SRGBColorSpace,
  Vector3,
} from "three";

import { modelDescriptor, modelInstance, registerModels } from "./models";
import { SpatialScene } from "./scene";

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
      const scene = new SpatialScene(
        app,
        assets,
        device,
        () => undefined,
        () => true,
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
      scene.dispose();
      loader.release();
    }),
  ));
