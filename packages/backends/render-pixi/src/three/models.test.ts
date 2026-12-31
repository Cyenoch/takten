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
import { packAstc, Assets, assetsPlugin, createAssets, type AssetRegistry } from "@takten/assets";
import { Camera3D, cameraPlugin } from "@takten/camera";
import { buildApp, createApp } from "@takten/core";
import { entitySlot } from "@takten/ecs";
import { runTest } from "@takten/core/testing";
import {
  Cutaway3D,
  Decal3D,
  Foliage3D,
  setFoliageWind3D,
  VisibilityRange3D,
  graphics3D,
  defaultResidency,
  Light3D,
  Model3D,
  ModelAnimation3D,
  Outline3D,
  Primitive3D,
  registerModelPoseSource3D,
  sampleModelPose3D,
  Surface3D,
  SpatialMaterials,
  Terrain3D,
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
  type GpuBackend,
  headlessRender,
  PhysicalResourceLedger,
  registerRenderComponents,
  Render,
  surfaceHandle,
  targetTexture,
  type View3D,
  view3D,
} from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import {
  addTransform3D,
  GlobalTransform3D,
  reparent3D,
  refreshTransform3D,
  Transform3D,
  transformPlugin,
} from "@takten/transform";
import { Cause, Deferred, Effect, Exit, Fiber, Scope } from "effect";
import {
  type BufferAttribute,
  ClampToEdgeWrapping,
  CompressedTexture,
  DataTexture,
  FloatType,
  Frustum,
  InstancedMesh,
  Mesh,
  LinearFilter,
  LinearMipmapLinearFilter,
  Matrix4,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  NearestFilter,
  NoColorSpace,
  RepeatWrapping,
  ShaderLib,
  SkinnedMesh,
  SRGBColorSpace,
  type Camera,
  type Scene,
  Vector3,
  WebGLCoordinateSystem,
} from "three";

import { modelDescriptor, modelInstance, registerModels, type ModelInstance } from "./models";
import { bytesOf } from "./measure";
import { loadModel, ModelBudget, meshParts } from "./modelLoader";
import { createSurfaceGL } from "./deviceGL";
import { SpatialFrame } from "./frame";
import { SpatialPicker } from "./pick";
import type { SpatialDevice } from "./device";
import { SpatialScene, type SceneOutput } from "./scene";
import { createSky } from "./sky";
import { PixiRender } from "../backend";
import {
  createMockOpenWebGPU,
  createMockWebGPUPlatform,
  withHeadlessDomAdapter,
} from "../renderTestHarness";

const path = "actor.glb";
const projection = {
  coordinateSystem: WebGLCoordinateSystem,
  capabilities: { reversedDepthBuffer: false },
} as const;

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
    fetchText: (file = path) => Effect.succeed(JSON.stringify(descriptor).replaceAll(path, file)),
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

function rigidFixture() {
  const model = fixture();
  Object.assign(model.descriptor.gltf, {
    nodes: [{ name: "body", mesh: 0 }, { name: "joint" }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    animations: [],
    skins: [],
  });
  model.descriptor.clips = [];
  return model;
}

function outfitFixture() {
  const model = fixture();
  const { gltf } = model.descriptor;
  const buffer = gltf.buffers[0]!;
  const indices = new Uint16Array([0, 1, 2, 0, 2, 1]);
  const bufferView = gltf.bufferViews.length;
  gltf.bufferViews.push({
    buffer: 0,
    byteOffset: buffer.byteLength,
    byteLength: indices.byteLength,
  });
  buffer.byteLength += indices.byteLength;
  const index = gltf.accessors.length;
  gltf.accessors.push({ bufferView, componentType: 5123, count: indices.length, type: "SCALAR" });
  Object.assign(gltf.meshes[0]!.primitives[0]!, {
    indices: index,
    extras: {
      taktenParts: [
        { part: "shirt", start: 0, count: 3, coveredBy: 1 },
        { part: "coat", start: 3, count: 3, requires: 1 },
      ],
    },
  });
  const original = model.files.fetchBytes;
  model.files.fetchBytes = () =>
    Effect.map(original(), (bytes) => {
      const data = new Uint8Array(buffer.byteLength);
      data.set(bytes);
      data.set(new Uint8Array(indices.buffer), bytes.byteLength);
      return data;
    });
  return model;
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

test.each(["webgl2", "webgpu"] as const)(
  "%s loads a locally compressed model within exact independent budgets",
  async (backend) => {
    const { compressedGrid } = await import("../../../../tools/media/tests/gridFixture");
    const { descriptor, siblings } = await compressedGrid(path);
    const encoded = siblings[0]!;
    const received: string[] = [];
    const budget = {
      ...defaultResidency,
      maxSourceBytes: descriptor.bufferBytes,
      maxStagingBytes: descriptor.bufferBytes + descriptor.meshoptDecodedBytes!,
      maxDeviceBytes: descriptor.decodedBufferBytes,
    };
    await runTest(
      Effect.gen(function* () {
        let bytes = new Uint8Array(encoded.bytes.length);
        const files = {
          fetchText: () => Effect.succeed(JSON.stringify(descriptor)),
          fetchBytes: (file: string) => {
            received.push(file);
            return Effect.succeed(bytes);
          },
          loadImage: () => Effect.die("Unexpected image"),
        };
        for (const key of ["maxSourceBytes", "maxDeviceBytes", "maxStagingBytes"] as const) {
          const tooSmall = new ModelBudget({ ...budget, [key]: budget[key] - 1 }, backend);
          const issue = yield* Effect.flip(loadModel(files, path, tooSmall));
          expect(issue.message).toContain(`requires ${budget[key]} bytes`);
        }
        expect(received).toEqual([]);
        const exact = new ModelBudget(budget, backend);
        const corrupt = yield* Effect.flip(loadModel(files, path, exact));
        expect(corrupt.message).toContain(path);
        const padded = new Uint8Array(encoded.bytes.length + 5);
        padded.set(encoded.bytes, 3);
        bytes = padded.subarray(3, 3 + encoded.bytes.length);
        const model = yield* loadModel(files, path, exact);
        expect(model.bytes).toBe(descriptor.bufferBytes);
        expect([...model.geometryBytes.values()]).toEqual([descriptor.decodedBufferBytes]);
        const mesh = model.cloneScene(0).root.getObjectByName("node_0") as Mesh;
        expect(mesh.geometry.index?.count).toBe(31 * 31 * 6);
        const position = mesh.geometry.getAttribute("position");
        const uv = mesh.geometry.getAttribute("uv");
        expect(position.count).toBe(1024);
        for (const i of [0, 127, 519, 1023]) {
          expect(position.getX(i)).toBeCloseTo(2 * uv.getX(i) - 1, 4);
          expect(position.getY(i)).toBeCloseTo(2 * uv.getY(i) - 1, 4);
        }
        model.dispose();
        const next = yield* loadModel(files, path, exact);
        next.dispose();
        expect(received).toEqual([encoded.path, encoded.path, encoded.path]);
      }),
    );
  },
);

test("compressed model storage follows device support and releases with the model", () =>
  runTest(
    Effect.gen(function* () {
      const { files, descriptor, closed } = fixture();
      const pbr = descriptor.gltf.materials[0]!.pbrMetallicRoughness;
      Object.assign(pbr, { metallicRoughnessTexture: undefined });
      const level = new Uint8Array(32);
      level.set([19, 171, 161, 92, 8, 8, 1, 1, 0, 0, 1, 0, 0, 1, 0, 0]);
      const compressedTexture = () => Effect.succeed(packAstc([level], true));
      const budget = new ModelBudget(defaultResidency, "webgl2");
      for (const support of [true, false, "aligned"] as const) {
        budget.connect(support === "aligned" ? "webgpu" : "webgl2", support);
        const model = yield* loadModel({ ...files, compressedTexture }, path, budget);
        const texture = model.resources.find((r) => r instanceof CompressedTexture);
        expect(!!texture).toBe(support === true);
        let released = 0;
        if (texture instanceof CompressedTexture) {
          expect(bytesOf(texture)).toBe(16);
          expect(texture.colorSpace).toBe(SRGBColorSpace);
          expect(texture.flipY).toBe(false);
          expect(texture.generateMipmaps).toBe(false);
          texture.addEventListener("dispose", () => released++);
        }
        model.dispose();
        expect(released).toBe(support === true ? 1 : 0);
      }
      expect(closed()).toBe(2);
    }),
  ));

test("physical extensions reject conflicting roles before transfer and retain their sampler views", () =>
  runTest(
    Effect.gen(function* () {
      const { files, descriptor, closed } = fixture();
      const color = { index: 0 };
      const data = { index: 1 };
      const thicknessTexture = { index: 0 };
      const extensions = {
        KHR_materials_transmission: { transmissionFactor: 0.6, transmissionTexture: data },
        KHR_materials_volume: { thicknessFactor: 0.3, thicknessTexture, attenuationDistance: 5 },
        KHR_materials_ior: { ior: 1.4 },
        KHR_materials_specular: { specularColorTexture: color, specularTexture: data },
        KHR_materials_sheen: { sheenColorTexture: color, sheenRoughnessTexture: data },
        KHR_materials_iridescence: { iridescenceTexture: data, iridescenceThicknessTexture: data },
        KHR_materials_anisotropy: { anisotropyTexture: data },
      };
      Object.assign(descriptor.gltf, { extensionsUsed: Object.keys(extensions) });
      Object.assign(descriptor.gltf.materials[0]!, { extensions });
      const budget = new ModelBudget(defaultResidency, "webgl2");
      let transfers = 0;
      const input = {
        ...files,
        fetchBytes: () => {
          transfers++;
          return files.fetchBytes();
        },
      };
      const failure = yield* Effect.flip(loadModel(input, path, budget));
      expect(failure.message).toMatch(
        /materials\[0\].*KHR_materials_volume\.thicknessTexture\.index.*texture 0/,
      );
      expect(transfers).toBe(0);
      thicknessTexture.index = 1;
      const model = yield* loadModel(input, path, budget);
      const material = model.resources.find((item) => item instanceof MeshPhysicalMaterial)!;
      expect(material).toBeInstanceOf(MeshPhysicalMaterial);
      expect(material.transmission).toBe(0.6);
      expect(material.thickness).toBe(0.3);
      expect(material.attenuationDistance).toBe(5);
      expect(material.ior).toBe(1.4);
      for (const map of [material.specularColorMap, material.sheenColorMap])
        expect(map?.colorSpace).toBe(SRGBColorSpace);
      for (const map of [
        material.specularIntensityMap,
        material.sheenRoughnessMap,
        material.iridescenceMap,
        material.iridescenceThicknessMap,
        material.anisotropyMap,
        material.transmissionMap,
        material.thicknessMap,
      ])
        expect(map?.colorSpace).toBe(NoColorSpace);
      model.dispose();
      expect(closed()).toBe(1);
    }),
  ));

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

test("parts and repeated passes share one bone texture update per sampled actor", () =>
  runTest(
    Effect.gen(function* () {
      const { descriptor, files } = fixture();
      const { primitives } = descriptor.gltf.meshes[0]!;
      primitives.push({ ...primitives[0]! });
      const { assets, handle, loader } = yield* setup(files);
      const actor = modelInstance(assets, handle, "")!;
      const [a, b] = actor.root.getObjectByName("body")!.children as SkinnedMesh[];
      a!.skeleton.computeBoneTexture();
      const sample = (seconds: number) => {
        actor.sample({ clip: "Move", seconds, clip2: "", seconds2: 0, weight: 0 });
        actor.root.updateMatrixWorld(true);
        a!.skeleton.update();
        const texture = a!.skeleton.boneTexture!;
        const before = texture.version;
        b!.skeleton.update();
        a!.skeleton.update();
        expect(b!.skeleton.boneTexture).toBe(texture);
        expect(texture.version).toBe(before);
        expect(a!.skeleton.boneMatrices![12]).toBeCloseTo(seconds * 4);
        return before;
      };
      const first = sample(0.25);
      expect(sample(0.75)).toBeGreaterThan(first);
      actor.dispose();
      loader.release();
    }),
  ));

const drain = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));

const surfaceScene = Effect.fnUntraced(function* (
  files: Parameters<typeof registerModels>[1],
  policy = defaultResidency,
  backend: GpuBackend = "webgl2",
  bake?: Uint8Array,
) {
  const app = yield* buildApp(
    createApp({ maxEntities: 40, presentationEntities: 16, stepRate: 4, rollback: true })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(cameraPlugin)
      .use(graphics3D({ vertexAnimations: bake && { [path]: bake } }))
      .use(particlesPlugin())
      .use(headlessRender()),
  );
  const assets = yield* createAssets;
  const loader = registerModels(assets, files, app, policy, backend);
  const materials = new SpatialMaterials(app);
  const scene = new SpatialScene(
    app,
    assets,
    {
      backend,
      crowd: bake && { maxTextureSize: 2048, type: FloatType },
      renderer: {
        shadowMap: { enabled: false },
        ...projection,
      },
      createProgram: createSurfaceGL,
      beginView() {},
      remainingFragmentSlots: (textures: number) => 16 - textures,
      sample: () => {
        throw new Error("unexpected texture");
      },
    },
    () => undefined,
    (entity, of) => app.get(Render).isEntityVisible!(entity, of),
    materials,
    undefined,
    policy,
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      scene.dispose();
      materials.dispose();
      loader.release();
    }),
  );
  return {
    app,
    world: app.world,
    scene,
    materials,
    assets,
    budget: loader.budget,
    source: assets.asset("model3d", path),
  };
});

test.each(["primitive", "model"])(
  "a simulation %s draws Surface3D.shader with terrain registered only for presentation",
  (kind) =>
    runTest(
      Effect.gen(function* () {
        const model = fixture();
        const attributes = model.descriptor.gltf.meshes[0]!.primitives[0]!.attributes;
        Object.assign(attributes, { COLOR_0: attributes.POSITION });
        const { app, world, assets, scene, materials, source } = yield* surfaceScene(model.files);
        expect(app.components.has(Terrain3D.name)).toBe(false);
        yield* assets.whenLoaded([source]);
        const shader = {
          name: "solid",
          sourceFile: "solid.shader.wgsl",
          sourceHash: "solid",
          lighting: "unlit",
          reads: [],
          uniforms: {},
          spatial: {
            stage: "opaque",
            map: false,
            normal: false,
            color: false,
            depth: false,
            uv: false,
          },
          fragment: "precision highp float;",
        } as const;
        const entity = world.spawn();
        addTransform3D(world, entity);
        if (kind === "model") world.add(entity, Model3D, { source });
        else world.add(entity, Primitive3D, { kind: "box" });
        world.add(entity, Surface3D, {
          shader: surfaceHandle(shader),
          slot: kind === "model" ? "Shell" : "",
        });
        materials.bind({ world: "game", entity }, shader).commit();
        scene.beginFrame(1, [crowdView]);
        const programs = scene.prepareView(crowdView).programs;
        expect(programs.map((p) => p.shader)).toEqual([shader]);
        expect(programs[0]!.material.vertexColors).toBe(kind === "model");
      }),
    ),
);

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

test.each(["webgl2", "webgpu"] as const)(
  "a live %s outfit reuses its posed mesh while held surfaces keep their own faces",
  (backend) =>
    runTest(
      Effect.gen(function* () {
        const { files } = outfitFixture();
        const { app, world, scene, assets, source } = yield* surfaceScene(
          files,
          defaultResidency,
          backend,
        );
        const actor = world.spawn();
        addTransform3D(world, actor);
        world.add(actor, Model3D, { source, castShadow: true });
        world.add(actor, ModelAnimation3D, { clip: "Move" });
        const camera = world.spawn();
        addTransform3D(world, camera, { z: 5 });
        world.add(camera, Camera3D);
        world.flush();
        app.stepN(2);
        app.frame(0);
        yield* assets.whenLoaded([source]);
        const other = modelInstance(assets, source, "Main")!;
        const view = app.get(Render).views.find((v) => v.kind === "3d")!;
        const show = (outfit: number) => {
          world.setField(actor, Model3D, "outfit", outfit);
          scene.beginFrame(0.5);
          return scene.prepareView(view).scene.getObjectByName("body") as SkinnedMesh;
        };
        const mesh = show(0);
        const shirt = mesh.geometry;
        const skeleton = mesh.skeleton;
        const held = scene.modelSurface(world, actor, { alpha: 0.5, weights: [1] });
        const location = held.attach(0, 0, 0.5);
        const resident = scene.measure().geometryBytes;
        expect(meshParts.get(mesh)).toEqual([{ part: "shirt", start: 0, count: 3 }]);
        expect(held.at(location).normal.z).toBe(1);
        expect(show(1)).toBe(mesh);
        const coat = mesh.geometry;
        expect(coat).not.toBe(shirt);
        expect(coat.getAttribute("position")).toBe(shirt.getAttribute("position"));
        expect(coat.getAttribute("skinWeight")).toBe(shirt.getAttribute("skinWeight"));
        expect(Array.from(shirt.index!.array)).toEqual([0, 1, 2]);
        expect(Array.from(coat.index!.array)).toEqual([0, 2, 1]);
        expect(mesh.skeleton).toBe(skeleton);
        expect(mesh.castShadow).toBe(true);
        expect(mesh.getVertexPosition(0, new Vector3()).x).toBeCloseTo(1.5);
        expect(meshParts.get(mesh)).toEqual([{ part: "coat", start: 0, count: 3 }]);
        const current = scene.modelSurface(world, actor, { alpha: 0.5, weights: [1] });
        expect(current.detach(0, 0, 0.5).normal.z).toBe(-1);
        expect(() => current.at(location)).toThrow("stale");
        expect(held.at(location).normal.z).toBe(1);
        expect((other.root.getObjectByName("body") as Mesh).geometry).toBe(shirt);
        for (let i = 0; i < 16; i++) expect(show(i % 2).geometry).toBe(i % 2 ? coat : shirt);
        expect(scene.measure().geometryBytes).toBe(resident);
        expect(() => show(2)).toThrow("Model3D.outfit");
        other.dispose();
      }),
    ),
);

test("covering a complete outfit primitive keeps the sibling visible and its palette shared", () =>
  runTest(
    Effect.gen(function* () {
      const { files, descriptor } = fixture();
      const { primitives } = descriptor.gltf.meshes[0]!;
      primitives.push(
        Object.assign({}, primitives[0]!, {
          extras: { taktenParts: [{ part: "pack", start: 0, count: 3, requires: 2 }] },
        }),
      );
      const { app, world, scene, assets, source } = yield* surfaceScene(files);
      const actor = world.spawn();
      addTransform3D(world, actor);
      world.add(actor, Model3D, { source, castShadow: true });
      const camera = world.spawn();
      addTransform3D(world, camera, { z: 4 });
      world.add(camera, Camera3D);
      world.flush();
      app.frame(0);
      yield* assets.whenLoaded([source]);
      const view = app.get(Render).views.find((v) => v.kind === "3d")!;
      const show = (outfit: number) => {
        world.setField(actor, Model3D, "outfit", outfit);
        scene.beginFrame(1);
        return scene.prepareView(view).scene.getObjectByName("body")!.children as SkinnedMesh[];
      };
      const [body, pack] = show(0);
      expect(body!.layers.mask).toBe(1);
      expect(pack!.layers.mask).toBe(0);
      expect(pack!.castShadow).toBe(false);
      expect(meshParts.get(pack!)).toEqual([]);
      const before = scene.modelSurface(world, actor, { alpha: 1, weights: [1] });
      expect(show(2)[1]).toBe(pack!);
      expect(body!.skeleton).toBe(pack!.skeleton);
      expect(pack!.castShadow).toBe(true);
      expect(pack!.layers.mask).toBe(1);
      const after = scene.modelSurface(world, actor, { alpha: 1, weights: [0, 1] });
      expect(after.attach(0, 0, 0).primitive).toBe(1);
      expect(before.attach(0, 0, 0).primitive).toBe(0);
      expect(show(0)[1]!.layers.mask).toBe(0);
    }),
  ));

test("an outfit's vertex and index allocations retire after the last held view", () =>
  runTest(
    Effect.gen(function* () {
      const { files, closed, descriptor } = outfitFixture();
      const { assets, handle, loader } = yield* setup(files);
      expect(assets.retainedBytes()).toBe(
        descriptor.gltf.buffers[0]!.byteLength + descriptor.imageBytes + 12,
      );
      const actor = modelInstance(assets, handle, "Main")!;
      const geometries = Array.from(actor.geometryBytes.keys());
      const bytes = [...actor.geometryBytes.values()].reduce((sum, size) => sum + size, 0);
      // The fixture shares POSITION with its morph target. Two index views share the three vertices.
      expect(bytes).toBe(3 * (3 * 4 + 4 * 4 + 4) + 2 * 3 * 2);
      expect(geometries).toHaveLength(2);
      let disposed = 0;
      for (const geometry of geometries) geometry.addEventListener("dispose", () => disposed++);
      const detach = actor.retain();
      actor.dispose();
      loader.release();
      expect(disposed).toBe(0);
      detach();
      expect(disposed).toBe(geometries.length);
      expect(closed()).toBe(1);
    }),
  ));

test("a one-byte outfit reservation miss releases the candidate's source and staging storage", () =>
  runTest(
    Effect.gen(function* () {
      const { files, descriptor, closed } = outfitFixture();
      yield* captureErrors();
      const total = descriptor.gltf.buffers[0]!.byteLength + descriptor.imageBytes + 12;
      const { assets, source } = yield* surfaceScene(files, {
        ...defaultResidency,
        maxSourceBytes: total * 2 - 1,
        maxStagingBytes: total,
      });
      yield* assets.whenLoaded([source]);
      const other = assets.asset("model3d", "spare.glb");
      const failure = yield* Effect.flip(assets.whenLoaded([other]));
      expect(failure.message).toContain("source requires 12 bytes, available 11");
      expect(closed()).toBe(1);
      assets.release([source]);
      assets.advance(0);
      assets.advance(0);
      yield* assets.whenLoaded([other]);
      expect(assets.retainedBytes()).toBe(total);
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
      app.presentation.set(entity, Model3D, { source: 0, skin: handle, scene: "Detached" });
      const skin = assets.declare("model3d", "costume.glb");
      app.world.add(app.world.spawn(), Model3D, { source: handle, skin, visible: false });
      assets.reload("model3d", path);
      yield* drain;
      expect(original.current()).toBe(true);
      assets.advance(0);
      expect(original.current()).toBe(false);
      expect(assets.status(skin).state).toBe("released");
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
        backend: "webgl2" as const,
        renderer: { shadowMap: { enabled: false }, ...projection },
        beginView() {},
        remainingFragmentSlots: (textures: number) => 16 - textures,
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
        const { files, closed, descriptor } = outfitFixture();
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
          backend: "webgl2",
          available: true,
          beginView() {},
          enter() {},
          leave() {},
          retainCoverage() {},
          renderer: {
            shadowMap: { enabled: false },
            ...projection,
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
                    mesh.geometry.index!.getX(1),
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
        world.setField(actor, Model3D, "outfit", 1);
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
          [3, 0.75, 2],
          [1.5, 0.375, 1],
        ]);
        world.restore(snapshot);
        spatial.beginFrame(0);
        expect(body.geometry.index!.getX(1)).toBe(1);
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
          world.setField(actor, Model3D, "outfit", 1);
          spatial.beginFrame(1);
          expect(publish(live!)).toBe(replacement);
          expect(modelSocketOf(app, actor, "tool").m03).toBeCloseTo(1);
          expect(layers.readLayer(actor, "upper", status)).toBe(true);
          expect(status).toEqual(before);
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

test("a selected part belongs to one live occurrence and cannot bind a missing replacement", () =>
  runTest(
    Effect.gen(function* () {
      const { descriptor, files } = rigidFixture();
      const node = descriptor.gltf.nodes[0]!;
      Object.assign(node, { extras: { taktenPart: "handle" } });
      const { world, scene, assets, source } = yield* surfaceScene(files);
      yield* assets.whenLoaded([source]);
      const first = world.spawn();
      const second = world.spawn();
      for (const id of [first, second]) {
        addTransform3D(world, id, { x: id === first ? -1 : 0.5 });
        world.add(id, Model3D, { source });
      }
      world.add(second, Outline3D, { part: "handle" });
      scene.beginFrame(1, [crowdView]);
      const view = scene.prepareView(crowdView);
      expect(view.outlines?.draws).toHaveLength(1);
      expect(view.outlines?.draws[0]?.mesh.matrixWorld.elements[12]).toBeCloseTo(0.5);
      expect(scene.batchStats().map((batch) => batch.instances)).toEqual([2]);
      expect(scene.prepareView({ ...crowdView, layerMask: 0 }).outlines).toBeUndefined();
      const errors = yield* captureErrors();
      Object.assign(node, { extras: { taktenPart: "different" } });
      assets.reload("model3d", path);
      yield* drain;
      assets.advance(0);
      expect(errors()).toContain(`actor.glb world entity ${second} Outline3D.part`);
      scene.beginFrame(1, [crowdView]);
      expect(scene.prepareView(crowdView).outlines?.draws).toHaveLength(1);
      world.set(second, Outline3D, { part: "unknown" });
      expect(() => {
        scene.beginFrame(1, [crowdView]);
        scene.prepareView(crowdView);
      }).toThrow(/actor.glb.*Outline3D.part.*unknown/);
    }),
  ));

test("an imported instance group keeps separate part names on shared geometry", () =>
  runTest(
    Effect.gen(function* () {
      const { descriptor, files } = rigidFixture();
      const extension = "EXT_mesh_gpu_instancing";
      Object.assign(descriptor.gltf, {
        extensionsUsed: [extension],
        nodes: [
          {
            name: "body",
            mesh: 0,
            extras: { taktenPart: "panel" },
            extensions: { [extension]: { attributes: { TRANSLATION: 0 } } },
          },
          { name: "joint" },
        ],
        meshes: [
          {
            primitives: [
              { attributes: { POSITION: 0 }, material: 0 },
              { attributes: { POSITION: 0 }, extras: { taktenPart: "latch" } },
            ],
          },
        ],
      });
      const { world, scene, assets, source } = yield* surfaceScene(files);
      yield* assets.whenLoaded([source]);
      const id = world.spawn();
      addTransform3D(world, id);
      world.add(id, Model3D, { source });
      world.add(id, Outline3D, { part: "latch" });
      const selection = () => {
        scene.beginFrame(1, [crowdView]);
        const draws = scene.prepareView(crowdView).outlines?.draws;
        expect(draws).toHaveLength(1);
        return draws![0]!.mesh as InstancedMesh;
      };
      const latch = selection();
      expect(latch.count).toBe(3);
      expect((latch.material as MeshStandardMaterial).map).toBeNull();
      world.set(id, Outline3D, { part: "panel" });
      const panel = selection();
      expect(panel.count).toBe(3);
      expect((panel.material as MeshStandardMaterial).map).toBeDefined();
      expect(panel.geometry).toBe(latch.geometry);
    }),
  ));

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

test("ranged model batches follow each part across camera, cutaway and shadow changes", () =>
  runTest(
    Effect.gen(function* () {
      const { files, descriptor } = fixture();
      Object.assign(descriptor.gltf, {
        nodes: [
          { name: "body", mesh: 0 },
          { name: "other", mesh: 0, translation: [8, 0, 0] },
        ],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
        animations: [],
        skins: [],
      });
      descriptor.clips = [];
      const { app, scene, assets, source } = yield* surfaceScene(files);
      yield* assets.whenLoaded([source]);
      const world = app.presentation;
      const sun = world.spawn();
      addTransform3D(world, sun);
      world.add(sun, Light3D, { kind: "directional", castShadow: true, lowShadow: true });
      const spawn = (x: number) => {
        const id = world.spawn();
        addTransform3D(world, id, { x });
        world.add(id, Model3D, { source, castShadow: true });
        world.add(id, VisibilityRange3D, { shadowFar: 10 });
        return id;
      };
      const first = spawn(-1);
      const second = spawn(0);
      const camera = app.world.spawn();
      const picture = (x: number, shadows: boolean) =>
        scene.prepareView({
          ...crowdView,
          camera,
          pose: { ...crowdView.pose, m03: x },
          range: {
            horizonStart: 5,
            horizonEnd: 10,
            shadowDistance: 8,
            shadowFadeStart: 5,
            shadowStrength: Number(shadows),
          },
        }).scene;
      const render = (x: number, shadows = false) =>
        picture(x, shadows).children.filter(
          (node): node is InstancedMesh => node.visible && node instanceof InstancedMesh,
        );
      const positions = (x: number, shadows = false) => {
        const batches = render(x, shadows);
        expect(batches).toHaveLength(1);
        const batch = batches[0]!;
        expect(batch.castShadow).toBe(shadows);
        expect(batch.layers.mask).toBe(1);
        return batch.userData.entities.map((id: number, i: number) => [
          id,
          batch.instanceMatrix.array[16 * i + 12],
        ]);
      };
      scene.beginFrame(1);
      expect(positions(0)).toEqual([
        [first, -1],
        [second, 0],
      ]);
      expect(positions(8)).toEqual([
        [first, 7],
        [second, 8],
      ]);
      const matrices = render(8)[0]!.instanceMatrix;
      matrices.clearUpdateRanges();
      expect(render(8)[0]!.instanceMatrix.updateRanges).toEqual([]);
      expect(render(0)[0]!.instanceMatrix.updateRanges).toEqual([{ start: 0, count: 32 }]);
      expect(render(4)).toHaveLength(0);
      expect(positions(0, true)).toEqual([
        [first, -1],
        [first, 7],
        [second, 0],
        [second, 8],
      ]);
      world.setField(first, VisibilityRange3D, "shadowOnly", true);
      scene.beginFrame(1);
      const split = render(0, true);
      expect(split).toHaveLength(2);
      expect(split.find((batch) => batch.layers.isEnabled(0))?.userData.entities).toEqual([
        second,
        second,
      ]);
      expect(split.find((batch) => !batch.layers.isEnabled(0))?.userData.entities).toEqual([
        first,
        first,
      ]);
      world.setField(first, VisibilityRange3D, "shadowOnly", false);
      world.add(first, Cutaway3D, { group: 1 });
      scene.beginFrame(1);
      expect(positions(0)).toEqual([
        [first, -1],
        [second, 0],
      ]);
      expect(render(0, true).map((batch) => batch.userData.entities)).toEqual([
        [first, first],
        [second, second],
      ]);
      const projector = world.spawn();
      addTransform3D(world, projector);
      world.add(projector, Decal3D, { texture: targetTexture(assets, "stamp"), receiverMask: 1 });
      scene.beginFrame(1);
      expect(render(0)).toHaveLength(0);
      world.remove(projector, Decal3D);
      scene.beginFrame(1);
      expect(render(0)).toHaveLength(1);

      const ref = { world: "game" as const, entity: camera, seat: 0 };
      const focus = {
        groups: 1,
        at: { x: 0, y: 0, z: 0 },
        radiusPixels: 12,
        fadeSeconds: 0,
      };
      scene.cutaways.set(ref, focus);
      const singles: Mesh[] = [];
      picture(0, false).traverseVisible((node) => {
        if (node instanceof Mesh && node.layers.isEnabled(0)) singles.push(node);
      });
      expect(singles).toHaveLength(4);
      expect(singles.every((mesh) => !(mesh instanceof InstancedMesh) && !mesh.castShadow)).toBe(
        true,
      );
      world.add(second, Cutaway3D, { group: 1 });
      expect(render(0)).toHaveLength(1);
      world.col(Cutaway3D, "feather")[entitySlot(second)] = 0.5;
      expect(render(0)).toHaveLength(0);
      world.setField(first, Cutaway3D, "feather", 0.5);
      expect(render(0)).toHaveLength(1);
      for (const change of [
        { mode: "clip" },
        { minCoverage: 0.25 },
        { shadow: "match" },
        { fallback: "dither" },
      ] as const) {
        world.set(second, Cutaway3D, change);
        expect(render(0)).toHaveLength(0);
        world.set(first, Cutaway3D, change);
        expect(render(0)).toHaveLength(1);
      }
      world.remove(second, Cutaway3D);
      expect(render(0)).toHaveLength(0);
      world.setField(first, Cutaway3D, "group", 3);
      scene.cutaways.set(ref, focus, { ...focus, groups: 2 });
      expect(render(4)).toHaveLength(0);
      expect(() => render(0)).toThrow(/group 3 matches multiple cutaway masks/);
      world.remove(first, Cutaway3D);
      expect(render(0)).toHaveLength(1);
      world.setField(first, Transform3D, "scaleX", -1);
      refreshTransform3D(world, first);
      scene.beginFrame(1);
      expect(render(0)).toHaveLength(0);
      expect(scene.batchStats().map((row) => row.fallback)).toEqual([
        "reflected or singular transform",
        "reflected or singular transform",
      ]);
      world.setField(first, Transform3D, "scaleX", 1);
      world.setField(first, Transform3D, "x", -0.25);
      refreshTransform3D(world, first);
      scene.beginFrame(1);
      expect(positions(0)).toEqual([
        [first, -0.25],
        [second, 0],
      ]);
    }),
  ));

test("independent animated child matrices batch unless their inherited transform shears", () =>
  runTest(
    Effect.gen(function* () {
      const { files, descriptor } = fixture();
      Object.assign(descriptor.gltf, {
        scenes: [{ name: "Main", nodes: [0] }],
        nodes: [
          { name: "body", mesh: 0, children: [1] },
          {
            name: "joint",
            mesh: 0,
            rotation: [0, 0, Math.sin(Math.PI / 8), Math.cos(Math.PI / 8)],
          },
        ],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
        skins: [],
      });
      descriptor.gltf.animations[0]!.channels.pop();
      const {
        app,
        scene,
        assets,
        source: base,
      } = yield* surfaceScene({
        ...files,
        fetchText: (file: string) =>
          Effect.succeed(JSON.stringify(descriptor).replaceAll(path, file)),
      });
      const source = assets.asset("model3d", "detail.glb");
      yield* assets.whenLoaded([source, base]);
      const world = app.presentation;
      const actor = (x: number, scaleX: number, seconds: number) => {
        const id = world.spawn();
        addTransform3D(world, id, { x, scaleX });
        world.add(id, Model3D, { source, receiveShadow: true });
        world.add(id, ModelAnimation3D, { clip: "Move", playing: false, seconds });
        world.add(id, VisibilityRange3D, { far: 8, base, deviation: 0.01, tolerance: 1 });
        return id;
      };
      const first = actor(-1.25, 2, 0.125);
      const second = actor(0.5, 1, 0.25);
      const draw = () => {
        scene.beginFrame(1, [crowdView]);
        return scene.prepareView(crowdView);
      };
      const { scene: picture, camera } = draw();
      const batch = picture.children.find((node) => node instanceof InstancedMesh)!;
      const matrices = (mesh: InstancedMesh) =>
        Array.from({ length: mesh.count }, (_, i) => {
          const matrix = new Matrix4();
          mesh.getMatrixAt(i, matrix);
          return matrix.elements[12];
        });
      expect(scene.selection.levels.map((item) => item.displayed)).toEqual([base, base]);
      expect(batch.receiveShadow).toBe(true);
      expect(batch.userData.entities).toEqual([first, second, second]);
      expect(matrices(batch)).toEqual([-1.25, 0.5, 1.5]);
      const separate = picture.children.find((node) => node.userData.entity === first)!;
      const joint = separate.getObjectByName("joint") as Mesh;
      expect(separate.visible && joint.layers.test(camera.layers)).toBe(true);
      expect(joint.matrixWorld.elements[12]).toBeCloseTo(-0.25);
      expect(scene.batchStats().find((item) => item.fallback)).toMatchObject({
        key: String(first),
        fallback: "shear",
      });
      scene.prepareView(crowdView, 7, 512, 256);
      expect(scene.selection.levels.map((item) => item.displayed)).toEqual([source, source]);
      const exact = picture.children.find(
        (node): node is InstancedMesh => node.visible && node instanceof InstancedMesh,
      )!;
      expect(matrices(exact)).toEqual([-1.25, 0.5, 1.5]);
      world.setField(second, ModelAnimation3D, "seconds", 0.125);
      draw();
      expect(matrices(batch)).toEqual([-1.25, 0.5, 1]);
      let released = 0;
      batch.instanceMatrix.addEventListener("dispose", () => released++);
      world.destroyImmediate(second);
      draw();
      expect(released).toBe(1);
      expect(joint.parent!.layers.test(camera.layers)).toBe(true);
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
      const { geometryBytes, textureBytes } = scene.measure();
      for (let i = 0; i < 100; i++) {
        for (const id of ids.slice(0, 31)) world.setField(id, Model3D, "visible", false);
        scene.beginFrame(1, views);
        expect(meshes(primary)).toHaveLength(0);
        expect(meshes(secondary)[0]!.skeleton.bones[0]!.position.x).toBeCloseTo(3);
        expect(scene.measure()).toMatchObject({
          dormantActors: 31,
          skeletons: 1,
          skinnedVertices: 3,
          geometryBytes,
          textureBytes,
        });
        for (const id of ids) world.setField(id, Model3D, "visible", true);
        scene.beginFrame(1, views);
        expect(meshes(primary).every((mesh, index) => mesh.skeleton === original[index])).toBe(
          true,
        );
      }
      scene.beginFrame(1, []);
      expect(scene.measure()).toMatchObject({
        dormantActors: 32,
        skeletons: 0,
        skinnedVertices: 0,
        geometryBytes,
        textureBytes,
      });
      for (const id of ids) world.destroyImmediate(id);
      scene.beginFrame(1, views);
      expect(scene.measure().skeletons).toBe(0);
    }),
  ));

test("clearing and rebinding the last model actors frees their shared source after one unused frame", () =>
  runTest(
    Effect.gen(function* () {
      const { files, closed } = fixture();
      const { app, scene, assets, source } = yield* surfaceScene(files);
      yield* assets.whenLoaded([source]);
      const world = app.presentation;
      const floor = world.spawn();
      const roof = world.spawn();
      for (const id of [floor, roof]) {
        addTransform3D(world, id);
        world.add(id, Model3D, { source });
      }
      scene.beginFrame(1, [crowdView]);
      expect(scene.measure().skeletons).toBe(2);

      const next = assets.declare("model3d", "next.glb");
      world.setField(floor, Model3D, "source", next);
      world.set(roof, Model3D, { source: 0, visible: false });
      assets.release([source]);
      assets.advance(0);
      scene.beginFrame(1, [crowdView]);
      assets.advance(0);
      expect(assets.status(source).state).toBe("released");
      expect(closed()).toBe(1);
      yield* assets.whenLoaded([next]);
      scene.beginFrame(1, [crowdView]);
      expect(scene.measure().skeletons).toBe(1);
    }),
  ));

test.each(["skin", "base"])(
  "a shared %s survives one dormant model clearing its source and retires on the last rebind",
  (kind) =>
    runTest(
      Effect.gen(function* () {
        const { files, closed } = kind === "skin" ? fixture() : rigidFixture();
        const { app, scene, assets, source: displayed } = yield* surfaceScene(files);
        yield* assets.whenLoaded([displayed]);
        const world = app.presentation;
        const source = assets.declare("model3d", "primary.glb");
        const first = world.spawn();
        const last = world.spawn();
        for (const id of [first, last]) {
          addTransform3D(world, id);
          world.add(id, Model3D, { source, skin: kind === "skin" ? displayed : 0 });
          if (kind === "base")
            world.add(id, VisibilityRange3D, { base: displayed, deviation: 0.01 });
        }
        const draw = () => {
          assets.advance(0);
          scene.beginFrame(1, [crowdView]);
          scene.prepareView(crowdView);
          scene.endFrame();
        };
        draw();
        if (kind === "skin") scene.modelSurface(world, first, { alpha: 1 });
        world.setField(first, Model3D, "visible", false);
        draw();
        expect(scene.measure().dormantActors).toBe(1);

        world.setField(first, Model3D, "source", 0);
        assets.release([displayed]);
        draw();
        expect(scene.measure().dormantActors).toBe(0);
        if (kind === "skin")
          expect(() => scene.modelSurface(world, first, { alpha: 1 })).toThrow("model not loaded");
        world.setField(last, Model3D, "visible", false);
        draw();
        expect(assets.status(displayed).state).toBe("loaded");
        expect(scene.measure().dormantActors).toBe(1);

        const next = assets.declare("model3d", "next.glb");
        if (kind === "skin") world.setField(last, Model3D, "skin", next);
        else world.setField(last, VisibilityRange3D, "base", next);
        assets.release([displayed]);
        draw();
        draw();
        expect(assets.status(displayed).state).toBe("released");
        expect(assets.status(next).state).toBe("released");
        expect(closed()).toBe(1);
      }),
    ),
);

test("dormant count, private bytes and age retire the least recently seen full identities", () =>
  runTest(
    Effect.gen(function* () {
      for (const limits of [
        { maxDormantActors: 0 },
        { maxDormantActors: 1 },
        { maxDormantBytes: 0 },
        { idleFrames: 1 },
      ]) {
        const { files, closed } = fixture();
        const { world, scene, assets, source } = yield* surfaceScene(files, {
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
        scene.modelSurface(world, ids[0]!, { alpha: 1 });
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
        if (limits.idleFrames) {
          scene.beginFrame(1, []);
          expect(scene.measure().dormantActors).toBe(2);
        }
        assets.release([source]);
        assets.advance(0);
        scene.beginFrame(1, []);
        assets.advance(0);
        scene.beginFrame(1, []);
        const retained = limits.maxDormantActors === 1;
        expect(originals[0]!.boneTexture).toBeNull();
        expect(!!originals[1]!.boneTexture).toBe(retained);
        expect(assets.status(source).state).toBe(retained ? "loaded" : "released");
        expect(closed()).toBe(retained ? 0 : 1);
      }
    }),
  ));

test("a replaced generation does not evict another model from the last dormant slot", () =>
  runTest(
    Effect.gen(function* () {
      const { files, closed } = fixture();
      const { scene, world, assets, source } = yield* surfaceScene(files, {
        ...defaultResidency,
        maxDormantActors: 1,
      });
      const other = assets.asset("model3d", "other.glb");
      yield* assets.whenLoaded([source, other]);
      for (const handle of [source, other]) {
        const id = world.spawn();
        addTransform3D(world, id);
        world.add(id, Model3D, { source: handle });
      }
      scene.beginFrame(1, [crowdView]);
      assets.reload("model3d", "other.glb");
      yield* drain;
      assets.advance(0);
      scene.beginFrame(1, []);
      expect(closed()).toBe(1);
      expect(scene.measure().dormantActors).toBe(1);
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

test("view preparation resumes shared transfers and publishes only the surviving actors", () =>
  runTest(
    Effect.gen(function* () {
      const { app, world, scene, assets, source } = yield* surfaceScene(fixture().files, {
        ...defaultResidency,
        uploadBytesPerFrame: 160,
      });
      const handles = [
        source,
        ...["a", "b", "c", "c", "d", "e", "f"].map((name) =>
          assets.asset("model3d", name + ".glb"),
        ),
      ];
      yield* assets.whenLoaded(handles);
      const ids = handles.map((handle) => {
        const id = world.spawn();
        addTransform3D(world, id);
        world.add(id, Model3D, { source: handle });
        return id;
      });
      const visible = () =>
        scene
          .prepareView(crowdView)
          .scene.children.filter((root) => root.visible)
          .map((root) => root.userData.entity);
      scene.beginFrame(1, [crowdView], "startup");
      expect(scene.pending).toBe(true);
      yield* Effect.promise(() => scene.stagePending(() => false));
      scene.beginFrame(1, [crowdView], "startup");
      expect(scene.pending).toBe(true);
      expect(visible()).toEqual(ids.slice(0, 2));
      const removed = ids[2]!;
      const hidden = ids[5]!;
      const filtered = ids[6]!;
      const rebound = ids[7]!;
      const absent = [removed, hidden, filtered];
      const retiring = [...absent, rebound].map((id) => world.getField(id, Model3D, "source"));
      yield* Effect.promise(() => {
        const pending = scene.stagePending(() => true);
        world.destroyImmediate(removed);
        world.setField(hidden, Model3D, "visible", false);
        app.get(Render).setEntityVisibilityFilter!((id) => id !== filtered);
        world.setField(rebound, Model3D, "source", source);
        assets.release(retiring);
        assets.advance(0);
        return pending;
      });
      scene.beginFrame(1, [crowdView], "startup");
      expect(scene.pending).toBe(false);
      expect(visible()).toEqual(ids.filter((id) => !absent.includes(id)));
      assets.advance(0);
      for (const handle of retiring) expect(assets.status(handle).state).toBe("released");
    }),
  ));

test.each(["startup", "current"] as const)(
  "a live frame during %s preparation reuses device transfers and owns the displayed scene",
  (phase) =>
    withHeadlessDomAdapter(() =>
      runTest(
        Effect.gen(function* () {
          const app = yield* buildApp(
            createApp({ maxEntities: 16, presentationEntities: 8 })
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(cameraPlugin)
              .use(graphics3D())
              .use(headlessRender()),
          );
          const { world } = app;
          const assets = yield* createAssets;
          const { files, descriptor } = fixture();
          const { platform } = createMockWebGPUPlatform();
          Object.assign(platform, files, {
            fetchText: (file: string) =>
              Effect.succeed(JSON.stringify(descriptor).replaceAll(path, file)),
          });
          const frame = new SpatialFrame(
            app,
            assets,
            platform,
            () => undefined,
            () => true,
            {
              residency: { uploadBytesPerFrame: 160 },
            },
          );
          yield* Effect.addFinalizer(() => Effect.sync(() => frame.dispose()));
          let uploads = 0,
            compiles = 0,
            draws = 0;
          const sky = createSky();
          const panorama = new DataTexture(new Uint8Array(4), 1, 1);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              sky.dispose();
              panorama.dispose();
            }),
          );
          const loss = new Set<() => void>();
          const device = {
            backend: "webgl2",
            available: true,
            profile: () => ({ linearHdr: false }),
            onContextLoss(listener: () => void) {
              loss.add(listener);
              return () => loss.delete(listener);
            },
            prepareViews() {},
            beginFrame() {},
            beginView() {},
            enter() {},
            leave() {},
            bindSky(scene: Scene, camera: Camera) {
              return sky.attach(scene, camera, panorama, 128, 64);
            },
            release() {},
            dispose() {},
            uploadModelTexture() {
              uploads++;
            },
            async compile(scene: Scene) {
              compiles++;
              const triangle = scene.children.find((root) => root.renderOrder === -Infinity);
              expect(triangle).toBeDefined();
              await Promise.resolve();
              // The next frame can use the same scene before the driver reports readiness.
              expect(triangle?.parent === null).toBe(true);
              expect(scene.background).toBe(panorama);
            },
            draw() {
              draws++;
            },
            renderer: {
              ...projection,
              shadowMap: { enabled: false },
              setRenderTarget() {},
              setClearColor() {},
              clear() {},
              render() {},
            },
          } as unknown as SpatialDevice;
          frame.connect(createMockOpenWebGPU().renderer, device);
          const camera = world.spawn();
          addTransform3D(world, camera, { z: 5 });
          world.add(camera, Camera3D);
          const show = () => {
            frame.begin(1, 0, "high", [crowdView], []);
            frame.complete();
            frame.discard();
          };
          const add = (source: number) => {
            const id = world.spawn();
            addTransform3D(world, id);
            world.add(id, Model3D, { source });
          };
          const handles = ["a", "b", "c", "d"].map((name) =>
            assets.asset("model3d", name + ".glb"),
          );
          yield* assets.whenLoaded(handles);
          add(handles[0]!);
          world.flush();
          if (phase === "current") show();
          const first = uploads;
          for (const source of handles.slice(1)) add(source);
          world.flush();
          yield* Effect.promise(() => {
            const pending = frame.prepare(
              { width: 128, height: 64, pixelRatio: 1 },
              "high",
              new AbortController().signal,
              () => {},
              undefined,
              phase,
            );
            show();
            return pending;
          });
          if (phase === "startup") {
            expect(compiles).toBe(0);
            expect(draws).toBe(0);
            return;
          }
          expect(first).toBeGreaterThan(0);
          expect(compiles).toBe(1);
          expect(draws).toBe(1);
          expect(uploads).toBe(first * handles.length);
          show();
          expect(frame.pending).toBe(false);
          expect(frame.canCapture).toBe(true);
          expect(uploads).toBe(first * handles.length);
          for (const notify of loss) notify();
          show();
          expect(uploads).toBeGreaterThan(first * handles.length);
          expect(frame.pending).toBe(true);
        }),
      ),
    ),
);

test.each(["idle", "other layer"])(
  "a periodic view keeps each requesting actor and detail between refreshes (%s)",
  (mode) =>
    runTest(
      Effect.gen(function* () {
        const { files, closed } = rigidFixture();
        const {
          app,
          scene,
          assets,
          source: base,
        } = yield* surfaceScene(files, {
          ...defaultResidency,
          idleFrames: 0,
          maxDormantActors: 0,
          maxDormantBytes: 0,
        });
        const exact = assets.asset("model3d", "detail.glb");
        yield* assets.whenLoaded([base, exact]);
        const world = app.presentation;
        const add = () => {
          const id = world.spawn();
          addTransform3D(world, id);
          world.add(id, Model3D, { source: exact });
          world.add(id, VisibilityRange3D, { base, deviation: 0.1 });
          return id;
        };
        const first = add();
        const last = add();
        const view = { ...crowdView, layerMask: 1 };
        const other = { ...crowdView, layerMask: 2 };
        const output: SceneOutput = { view, destination: 7, state: "periodic" };
        const refresh = () => {
          scene.beginFrame(1, [view]);
          const { scene: picture, modelUses } = scene.prepareView(view, 7);
          output.modelUses = modelUses;
          scene.endFrame();
          return picture.children.filter(
            (root) => root.userData.modelInstance && !(root instanceof InstancedMesh),
          );
        };
        const wait = () => {
          assets.advance(0);
          scene.beginFrame(1, mode === "idle" ? [] : [other], "current", [output]);
          if (mode !== "idle") scene.prepareView(other);
          scene.endFrame();
        };
        const originals = refresh();
        expect(originals).toHaveLength(4);
        assets.release([base, exact]);
        for (let i = 0; i < 3; i++) {
          wait();
          expect(originals.every((root) => root.parent)).toBe(true);
          expect(scene.measure().dormantActors).toBe(0);
          expect(closed()).toBe(0);
        }
        const resumed = refresh();
        expect(resumed).toHaveLength(4);
        expect(resumed.every((root) => originals.includes(root))).toBe(true);
        world.destroyImmediate(first);
        wait();
        for (const root of originals) expect(!!root.parent).toBe(root.userData.entity === last);
        // The base is unchanged, but this entity no longer owns the old detail.
        world.setField(last, Model3D, "source", assets.declare("model3d", "next.glb"));
        assets.release([exact]);
        wait();
        wait();
        expect(assets.status(exact).state).toBe("released");
        expect(originals.filter((root) => root.parent)).toHaveLength(1);
        world.destroyImmediate(last);
        assets.release([base]);
        wait();
        wait();
        expect(assets.status(base).state).toBe("released");
        expect(closed()).toBe(2);
      }),
    ),
);

test("a periodic base-only picture cannot renew another view's detail lease", () =>
  runTest(
    Effect.gen(function* () {
      const { files, closed } = rigidFixture();
      const { app, scene, assets, source: base } = yield* surfaceScene(files);
      const exact = assets.asset("model3d", "detail.glb");
      yield* assets.whenLoaded([base, exact]);
      const world = app.presentation;
      const id = world.spawn();
      addTransform3D(world, id);
      world.add(id, Model3D, { source: exact });
      world.add(id, VisibilityRange3D, { base, deviation: 0.1 });
      const distant = { ...crowdView, viewport: { x: 0, y: 0, width: 16, height: 8 } };
      scene.beginFrame(1, [crowdView, distant]);
      const near = scene.prepareView(crowdView, 7);
      expect(scene.selection.levels[0]!.displayed).toBe(exact);
      const far = scene.prepareView(distant, 8);
      expect(scene.selection.levels[0]!.displayed).toBe(base);
      scene.endFrame();
      assets.release([base, exact]);
      for (let i = 0; i < 2; i++) {
        assets.advance(0);
        scene.beginFrame(1, [], "current", [
          { view: crowdView, destination: 7, state: "frozen", modelUses: near.modelUses },
          { view: distant, destination: 8, state: "periodic", modelUses: far.modelUses },
        ]);
        scene.endFrame();
      }
      expect(assets.status(exact).state).toBe("released");
      expect(assets.status(base).state).toBe("loaded");
      expect(scene.measure().dormantActors).toBe(0);
      expect(closed()).toBe(1);
    }),
  ));

test("a periodic skinned actor releases its old rig on reload and when its view retires", () =>
  runTest(
    Effect.gen(function* () {
      const { files, closed } = fixture();
      const { world, scene, assets, source } = yield* surfaceScene(files, {
        ...defaultResidency,
        maxDormantActors: 0,
      });
      yield* assets.whenLoaded([source]);
      const id = world.spawn();
      addTransform3D(world, id);
      world.add(id, Model3D, { source });
      const output: SceneOutput = { view: crowdView, destination: 7, state: "periodic" };
      const refresh = () => {
        scene.beginFrame(1, [crowdView]);
        const { scene: picture, modelUses } = scene.prepareView(crowdView, 7);
        output.modelUses = modelUses;
        scene.endFrame();
        return (picture.getObjectByName("body") as SkinnedMesh).skeleton;
      };
      const wait = () => {
        scene.beginFrame(1, [], "current", [output]);
        scene.endFrame();
      };
      const skeleton = refresh();
      wait();
      expect(skeleton.boneTexture).not.toBeNull();
      const other = { ...crowdView, layerMask: 2 };
      scene.beginFrame(1, [other], "current", [output]);
      const visible: SkinnedMesh[] = [];
      scene.prepareView(other).scene.traverseVisible((mesh) => {
        if (mesh instanceof SkinnedMesh) visible.push(mesh);
      });
      scene.endFrame();
      expect(visible).toHaveLength(0);
      expect(skeleton.boneTexture).not.toBeNull();
      expect(assets.reload("model3d", path)).toBe(true);
      yield* drain;
      assets.advance(0);
      wait();
      expect(skeleton.boneTexture).toBeNull();
      expect(closed()).toBe(1);
      const next = refresh();
      wait();
      expect(next.boneTexture).not.toBeNull();
      scene.beginFrame(1, []);
      scene.endFrame();
      expect(next.boneTexture).toBeNull();
    }),
  ));

test("a rebound refinement releases its base and exact source after the last view leaves", () =>
  runTest(
    Effect.gen(function* () {
      const { files, closed } = rigidFixture();
      const { app, scene, assets, source: base } = yield* surfaceScene(files);
      const exact = assets.asset("model3d", "detail.glb");
      yield* assets.whenLoaded([base, exact]);
      const world = app.presentation;
      const first = world.spawn();
      const last = world.spawn();
      for (const id of [first, last]) {
        addTransform3D(world, id);
        world.add(id, Model3D, { source: exact });
        world.add(id, VisibilityRange3D, { base, deviation: 0.1 });
      }
      const draw = () => {
        assets.advance(0);
        scene.beginFrame(1, [crowdView]);
        scene.prepareView(crowdView);
        const levels = scene.selection.levels.map((level) => level.displayed);
        scene.prepareView(crowdView, 7, 16, 8);
        scene.endFrame();
        return levels;
      };
      expect(draw()).toEqual([exact, exact]);
      expect(scene.selection.levels.map((level) => level.displayed)).toEqual([base, base]);
      world.destroyImmediate(first);
      assets.release([base, exact]);
      expect(draw()).toEqual([exact]);
      expect(draw()).toEqual([exact]);
      expect(closed()).toBe(0);

      world.setField(last, Model3D, "source", assets.declare("model3d", "next.glb"));
      world.remove(last, VisibilityRange3D);
      assets.release([base, exact]);
      assets.advance(0);
      scene.beginFrame(1, [crowdView]);
      assets.advance(0);
      expect(assets.status(base).state).toBe("released");
      expect(assets.status(exact).state).toBe("released");
      expect(closed()).toBe(2);
    }),
  ));

test("directional and local shadow texels select their own geometry without changing color", () =>
  runTest(
    Effect.gen(function* () {
      const { app, scene, assets, source: base } = yield* surfaceScene(rigidFixture().files);
      const source = assets.asset("model3d", "near.glb");
      yield* assets.whenLoaded([source, base]);
      app.get(Render).setQuality("high");
      const world = app.presentation;
      const sun = world.spawn();
      addTransform3D(world, sun, { z: 5 });
      world.add(sun, Light3D, {
        kind: "directional",
        castShadow: true,
        shadowSize: 128,
        shadowCascades: 1,
      });
      const id = world.spawn();
      addTransform3D(world, id);
      world.add(id, Model3D, { source, castShadow: true });
      world.add(id, VisibilityRange3D, { base, deviation: 0.05, tolerance: 2, shadowTolerance: 1 });
      const levels = (height: number) => {
        scene.beginFrame(1, [crowdView]);
        const result = scene.prepareView(crowdView, undefined, height * 2, height);
        const color: string[] = [];
        const casters: string[] = [];
        for (const root of result.scene.children) {
          if (root.userData.entity !== id) continue;
          root.traverseVisible((mesh) => {
            if (!(mesh instanceof Mesh)) return;
            if (mesh.layers.test(result.camera.layers))
              color.push(root.userData.modelInstance.path);
            if (mesh.castShadow) casters.push(root.userData.modelInstance.path);
          });
        }
        scene.endFrame();
        return { color, casters };
      };
      const fine = assets.nameOf(source);
      const coarse = assets.nameOf(base);
      expect(levels(128)).toEqual({ color: [fine], casters: [coarse] });
      expect(levels(32)).toEqual({ color: [coarse], casters: [coarse] });
      world.setField(sun, Light3D, "shadowSize", 64);
      expect(levels(32)).toEqual({ color: [coarse], casters: [fine] });
      world.setField(id, VisibilityRange3D, "transition", 0.5);
      expect(levels(64)).toEqual({ color: [coarse, fine], casters: [fine] });
      world.setField(sun, Light3D, "shadowSize", 128);
      expect(levels(64)).toEqual({ color: [coarse, fine], casters: [coarse] });
      const lamp = world.spawn();
      addTransform3D(world, lamp, { z: 2 });
      world.add(lamp, Light3D, { kind: "point", range: 4, castShadow: true });
      expect(levels(32)).toEqual({ color: [coarse], casters: [fine] });
      world.setField(id, VisibilityRange3D, "shadowOnly", true);
      expect(levels(32)).toEqual({ color: [], casters: [fine] });
      world.setField(id, VisibilityRange3D, "shadowFar", 1);
      expect(levels(32)).toEqual({ color: [], casters: [] });
    }),
  ));

test("a planted model shares complementary detail coverage and wind with both shadow passes", () =>
  runTest(
    Effect.gen(function* () {
      const { app, scene, assets, source: base } = yield* surfaceScene(rigidFixture().files);
      const source = assets.asset("model3d", "near.glb");
      yield* assets.whenLoaded([source, base]);
      const world = app.presentation;
      const id = world.spawn();
      addTransform3D(world, id);
      world.add(id, Model3D, { source, castShadow: true });
      world.add(id, Foliage3D, { slot: "Shell", sway: 0.25 });
      world.add(id, VisibilityRange3D, { base, deviation: 0.05, tolerance: 2, transition: 0.5 });
      setFoliageWind3D(app, { directionX: 1, directionZ: 0, speed: 2, gust: 1, time: 5 });
      const render = (height: number) => {
        scene.beginFrame(1, [crowdView]);
        const result = scene.prepareView(crowdView, undefined, height * 2, height);
        const meshes: Mesh[] = [];
        result.scene.traverseVisible((node) => {
          if (node instanceof Mesh && node.layers.test(result.camera.layers)) meshes.push(node);
        });
        return meshes;
      };
      const sample = (material: Mesh["customDepthMaterial"], shader: typeof ShaderLib.standard) => {
        const stage = { ...shader, uniforms: { ...shader.uniforms } };
        material!.onBeforeCompile(
          stage as Parameters<NonNullable<typeof material>["onBeforeCompile"]>[0],
          {} as never,
        );
        return stage.uniforms;
      };
      const transition = render(64);
      expect(transition).toHaveLength(2);
      const coverage = transition
        .map((mesh) => {
          const color = sample(mesh.material as MeshStandardMaterial, ShaderLib.standard);
          const depth = sample(mesh.customDepthMaterial, ShaderLib.depth);
          const distance = sample(mesh.customDistanceMaterial, ShaderLib.distance);
          for (const uniforms of [color, depth, distance]) {
            expect(uniforms.tkWind!.value.toArray()).toEqual([1, 0, 3, 5]);
            expect(uniforms.tkLodCoverage!.value.x).toBe(color.tkLodCoverage!.value.x);
          }
          return color.tkLodCoverage!.value.x as number;
        })
        .sort((a, b) => a - b);
      expect(coverage[0]).toBeCloseTo(-0.648);
      expect(coverage[1]).toBeCloseTo(0.648);
      const fine = render(128);
      expect(fine).toHaveLength(1);
      expect(scene.selection.levels[0]?.displayed).toBe(source);
      expect(render(24)).toHaveLength(1);
      expect(scene.selection.levels[0]?.displayed).toBe(base);
      world.remove(id, Foliage3D);
      const ordinary = render(24)[0]!;
      expect(
        sample(ordinary.material as MeshStandardMaterial, ShaderLib.standard).tkWind,
      ).toBeUndefined();
      world.add(id, Foliage3D, { slot: "Removed" });
      expect(() => render(24)).toThrow(/entity .*Foliage3D.slot.*Removed.*actor.glb/);
    }),
  ));

test("a deferred model refines only the requesting view, retaining the resident batch", () =>
  runTest(
    Effect.gen(function* () {
      const { files } = rigidFixture();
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
            return yield* files.fetchText(file);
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
        backend: "webgl2",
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
                node instanceof Mesh
                  ? Array(node instanceof InstancedMesh ? node.count : 1).fill(
                      (node.geometry.getAttribute("position") as BufferAttribute).id,
                    )
                  : [],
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
        return ((batches[0] as InstancedMesh).geometry.getAttribute("position") as BufferAttribute)
          .id;
      };
      scene.beginFrame(1, [crowdView]);
      show(64, base);
      expect(assets.status(source).state).toBe("released");
      const low = show(128, base, true);
      expect(assets.status(source).state).toBe("pending");
      expect(scene.selection.levels[0]?.excessPx).toBeCloseTo(1.2);
      show(64, base);
      scene.endFrame();
      expect(assets.status(source).state).toBe("pending");
      scene.beginFrame(1, [crowdView]);
      show(64, base);
      scene.endFrame();
      expect(assets.status(source).state).toBe("released");
      scene.beginFrame(1, [crowdView]);
      show(128, base);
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

test("concurrent preparations share the slice opened by an intervening live frame", () =>
  runTest(
    Effect.gen(function* () {
      const { scene, assets, source } = yield* surfaceScene(rigidFixture().files, {
        ...defaultResidency,
        uploadBytesPerFrame: 88,
      });
      const handles = [
        source,
        ...["a", "b", "c"].map((name) => assets.asset("model3d", name + ".glb")),
      ];
      yield* assets.whenLoaded(handles);
      const models = handles.map((handle) => modelInstance(assets, handle, "")!);
      try {
        scene.beginFrame(1, []);
        const stage = (model: ModelInstance) => scene.stageRequired(model, () => {});
        yield* Effect.promise(() => Promise.all(models.slice(0, 2).map(stage)));
        expect(scene.modelUploads()).toMatchObject({ bytes: 88, slices: 1 });
        yield* Effect.promise(() => {
          const pending = Promise.all(models.slice(2).map(stage));
          scene.beginFrame(1, []);
          return pending;
        });
        expect(scene.modelUploads()).toMatchObject({ bytes: 88, peak: 88, slices: 2 });
        yield* Effect.promise(() => Promise.all(models.map(stage)));
        expect(scene.modelUploads()).toMatchObject({ bytes: 88, peak: 88, slices: 2 });
      } finally {
        for (const model of models) model.dispose();
      }
    }),
  ));

test("mandatory coverage wins the first open slot over hints in the same frame", () =>
  runTest(
    Effect.gen(function* () {
      const { files } = rigidFixture();
      const reads: string[] = [];
      const last = yield* Deferred.make<void>();
      const { assets, source } = yield* surfaceScene(
        {
          ...files,
          prepareAsset(file) {
            reads.push(file);
            if (file === "next.glb") return Deferred.succeed(last, undefined).pipe(Effect.asVoid);
            return Effect.void;
          },
        },
        { ...defaultResidency, maxLoads: 1 },
      );
      yield* assets.whenLoaded([source]);
      const next = assets.declare("model3d", "next.glb");
      const hint = assets.retain([next], { priority: "speculative" });
      // An unbounded projection requests exact geometry in either camera order.
      const handles = ["z.glb", "a.glb"].map((file) => assets.declare("model3d", file));
      const details = assets.retain(handles, { priority: "detail", excess: Infinity });
      const gate = assets.asset("model3d", "gate.glb");
      yield* assets.whenLoaded([gate]);
      yield* Deferred.await(last);
      expect(reads).toEqual([path, "gate.glb", "a.glb", "z.glb", "next.glb"]);
      details();
      hint();
    }),
  ));

test("two views and a preparation promote shared work ahead of speculative neighbors", () =>
  runTest(
    Effect.gen(function* () {
      const { files, descriptor, closed } = rigidFixture();
      const bytes = descriptor.gltf.buffers[0]!.byteLength + descriptor.imageBytes;
      const paused = yield* Deferred.make<void>();
      const lastRead = yield* Deferred.make<void>();
      const discovered = yield* Deferred.make<void>();
      const reads: string[] = [];
      const {
        app,
        scene,
        assets,
        source: base,
        budget,
      } = yield* surfaceScene(
        {
          ...files,
          prepareAsset(file) {
            reads.push(file);
            if (file === "nearby.glb")
              return Deferred.succeed(lastRead, undefined).pipe(Effect.asVoid);
            return file === "busy.glb" ? Deferred.await(paused) : Effect.void;
          },
        },
        { ...defaultResidency, maxLoads: 1, maxStagingBytes: bytes, maxSourceBytes: bytes * 7 },
      );
      yield* assets.whenLoaded([base]);
      const handles = ["busy", "nearby", "leaves", "small", "large", "gate"].map((name) =>
        assets.declare("model3d", name + ".glb"),
      );
      const [busy, nearby, leaves, small, large, gate] = handles as [
        number,
        number,
        number,
        number,
        number,
        number,
      ];
      assets.setLoader("collection", {
        load: (name, needs) =>
          Effect.sync(() => needs(() => assets.asset("model3d", name + ".glb"))).pipe(
            Effect.tap(() => Deferred.succeed(discovered, undefined)),
          ),
        unload() {},
      });
      const group = assets.declare("collection", "leaves");
      const release = assets.retain(handles, { priority: "speculative" });
      yield* drain;
      expect(reads).toEqual([path, "busy.glb"]);
      const world = app.presentation;
      const ids = [small, large].map((source, i) => {
        const id = world.spawn();
        addTransform3D(world, id);
        world.add(id, Model3D, { source });
        world.add(id, VisibilityRange3D, { base, deviation: i ? 0.25 : 0.1, tolerance: 1 });
        return id;
      });
      const reverse = view3D({
        ...crowdView,
        pose: { ...affine3D.identity(), m00: -1, m22: -1, m23: -5 },
      });
      const show = (expected: number[]) => {
        scene.beginFrame(1, [crowdView, reverse]);
        for (const camera of [crowdView, reverse]) {
          scene.prepareView(camera);
          expect(scene.selection.levels.map(({ displayed }) => displayed)).toEqual(expected);
        }
        scene.endFrame();
      };
      show([base, base]);
      const setup = yield* Scope.make();
      const prepared = yield* assets
        .prefetch({
          id: "arrival",
          revision: "1",
          priority: "preparation",
          roots: [{ asset: "collection", path: "leaves" }],
        })
        .pipe(Scope.provide(setup), Effect.forkChild);
      yield* Deferred.await(discovered);
      const required = yield* Effect.forkChild(assets.whenLoaded([gate]));
      yield* drain;
      expect(budget.measure()).toMatchObject({
        activeLoads: 1,
        queuedLoads: 5,
        queued: { required: 1, preparation: 1, detail: 2, speculative: 1 },
        staging: { reserved: 0 },
        source: { resident: bytes, reserved: 0 },
      });
      yield* Deferred.succeed(paused, undefined);
      yield* Fiber.join(required);
      expect((yield* Fiber.join(prepared)).inspect()).toEqual({ kind: "ready", evidence: [group] });
      yield* Deferred.await(lastRead);
      expect(reads).toEqual([
        path,
        "busy.glb",
        "gate.glb",
        "leaves.glb",
        "large.glb",
        "small.glb",
        "nearby.glb",
      ]);
      yield* assets.whenLoaded([busy, nearby, leaves, small, large]);
      show([small, large]);
      expect(budget.measure()).toMatchObject({
        activeLoads: 0,
        queuedLoads: 0,
        peakLoads: 1,
        maxLoads: 1,
        source: { resident: 7 * bytes, reserved: 0, peak: 7 * bytes, limit: 7 * bytes },
        staging: { reserved: 0, peak: bytes, limit: bytes },
        estimatedDevice: { resident: 7 * 44, reserved: 0, peak: 7 * 44 },
      });
      release();
      yield* Scope.close(setup, Exit.void);
      for (const id of ids) world.destroyImmediate(id);
      show([]);
      assets.release([base]);
      assets.advance(0);
      assets.advance(0);
      expect(closed()).toBe(7);
      expect(budget.measure().source).toMatchObject({
        resident: 0,
        reserved: 0,
        retiring: 0,
        released: bytes * 7,
      });
    }),
  ));

test("a one-byte refusal keeps both views on the base until the retiring owner releases capacity", () =>
  runTest(
    Effect.gen(function* () {
      yield* captureErrors();
      const { files, descriptor, closed } = rigidFixture();
      const bytes = descriptor.gltf.buffers[0]!.byteLength + descriptor.imageBytes;
      const peak = 3 * bytes - 1;
      const reads: string[] = [];
      const {
        app,
        scene,
        assets,
        source: base,
        budget,
      } = yield* surfaceScene(
        {
          ...files,
          fetchText(file) {
            reads.push(file);
            return files.fetchText(file);
          },
        },
        { ...defaultResidency, maxSourceBytes: peak, maxDeviceBytes: 88, uploadBytesPerFrame: 36 },
      );
      yield* assets.whenLoaded([base]);
      const hold = yield* Scope.make();
      const lease = yield* assets
        .prefetch({ id: "start", revision: "1", roots: [{ asset: "model3d", path }] })
        .pipe(Scope.provide(hold));
      const original = modelInstance(assets, base, "")!;
      const ready = yield* Deferred.make<void>();
      assets.reload("model3d", path, {
        ready: () => Deferred.doneUnsafe(ready, Effect.void),
        failed: (error) => Deferred.doneUnsafe(ready, Effect.die(error)),
        commit: () => true,
      });
      yield* Deferred.await(ready);
      expect(original.current()).toBe(true);
      assets.advance(0);
      expect(original.current()).toBe(false);
      expect(lease.inspect().kind).toBe("invalidated");
      original.dispose();
      expect(budget.measure()).toMatchObject({
        source: { resident: bytes, retiring: bytes, peak: 2 * bytes },
        estimatedDevice: { resident: 44, retiring: 44, peak: 88 },
      });
      const world = app.presentation;
      const id = world.spawn();
      const exact = assets.declare("model3d", "exact.glb");
      addTransform3D(world, id);
      world.add(id, Model3D, { source: exact });
      world.add(id, VisibilityRange3D, { base, deviation: 0.2 });
      const show = () => {
        scene.beginFrame(1, [crowdView]);
        const levels = [undefined, 8].map((target) => {
          scene.prepareView(crowdView, target);
          return scene.selection.levels[0];
        });
        scene.endFrame();
        expect(levels[0]?.displayed).toBe(levels[1]?.displayed);
        expect(scene.modelUploads().peak).toBeLessThanOrEqual(36);
        return levels[0];
      };
      expect(show()).toBeUndefined();
      expect(scene.modelUploads().bytes).toBe(8);
      expect(show()?.displayed).toBe(base);
      expect(scene.modelUploads().bytes).toBe(36);
      yield* drain;
      const refused = show();
      expect(refused?.displayed).toBe(base);
      expect(refused?.fallback).toContain("requires " + bytes + " bytes, available " + (bytes - 1));
      expect(show()?.displayed).toBe(base);
      yield* drain;
      expect(reads).toEqual([path, path, "exact.glb"]);
      expect(budget.measure()).toMatchObject({
        refusals: 1,
        failedLoads: 1,
        source: { reserved: 0 },
      });
      yield* Scope.close(hold, Exit.void);
      expect(closed()).toBe(1);
      expect(budget.measure().source.retiring).toBe(0);
      expect(show()?.displayed).toBe(base);
      yield* drain;
      expect(assets.status(exact).state).toBe("loaded");
      expect(show()?.displayed).toBe(base);
      expect(show()?.displayed).toBe(exact);
      expect(scene.modelUploads().bytes).toBe(36);
      expect(reads).toEqual([path, path, "exact.glb", "exact.glb"]);
      expect(budget.measure().source).toMatchObject({
        limit: peak,
        peak: 2 * bytes,
        released: bytes,
      });
    }),
  ));

test("a large scene and its preparation share model loads at the configured concurrency", () =>
  runTest(
    Effect.gen(function* () {
      const { files, descriptor, closed } = fixture();
      const bytes = descriptor.gltf.buffers[0]!.byteLength + descriptor.imageBytes;
      const maxLoads = 3;
      const app = yield* buildApp(createApp().use(assetsPlugin));
      const assets = app.get(Assets) as AssetRegistry;
      const reads: string[] = [];
      let decoded = 0;
      let peak = 0;
      registerModels(
        assets,
        {
          ...files,
          fetchText: (file) => {
            reads.push(file);
            peak = Math.max(peak, reads.length - decoded);
            return Effect.succeed(JSON.stringify(descriptor).replaceAll(path, file));
          },
          loadImage: () =>
            Effect.gen(function* () {
              yield* Effect.yieldNow;
              decoded++;
              return yield* files.loadImage();
            }),
        },
        app,
        { ...defaultResidency, maxLoads, maxStagingBytes: maxLoads * bytes },
      );
      const roots = Array.from({ length: 256 }, (_, i) => ({
        asset: "model3d",
        path: `prop-${i}.glb`,
      }));
      const handles = roots.map((root) => assets.byPath(root.asset, root.path));
      const scope = yield* Scope.make();
      const prepared = yield* assets
        .prefetch({ id: "scene", revision: "1", roots })
        .pipe(Scope.provide(scope), Effect.forkChild);
      yield* assets.whenLoaded(handles);
      expect((yield* Fiber.join(prepared)).inspect()).toEqual({ kind: "ready", evidence: handles });
      expect(peak).toBe(maxLoads);
      expect(reads.toSorted()).toEqual(roots.map((root) => root.path).sort());
      expect(assets.retainedBytes()).toBe(roots.length * bytes);
      yield* Scope.close(scope, Exit.void);
      assets.advance(0);
      assets.advance(0);
      expect(assets.retainedBytes()).toBe(0);
      expect(closed()).toBe(roots.length);
    }),
  ));

test("leaving a scene and superseding a reload cancel only their own queued model reads", () =>
  runTest(
    Effect.gen(function* () {
      const { files, descriptor, closed } = fixture();
      const app = yield* buildApp(createApp().use(assetsPlugin));
      const assets = app.get(Assets) as AssetRegistry;
      const reads: string[] = [];
      const gate = yield* Deferred.make<void>();
      registerModels(
        assets,
        {
          ...files,
          prepareAsset(file) {
            reads.push(file);
            return file === "busy.glb" ? Deferred.await(gate) : Effect.void;
          },
          fetchText: (file) => Effect.succeed(JSON.stringify(descriptor).replaceAll(path, file)),
        },
        app,
        { ...defaultResidency, maxLoads: 1 },
      );
      const actor = assets.byPath("model3d", path);
      yield* assets.whenLoaded([actor]);
      const original = modelInstance(assets, actor, "")!;
      const busy = assets.byPath("model3d", "busy.glb");
      yield* drain;
      const departing = assets.declare("model3d", "old.glb");
      const shared = assets.declare("model3d", "shared.glb");
      const arriving = assets.declare("model3d", "next.glb");
      const leave = assets.retain([departing, shared], { priority: "speculative" });
      assets.reload("model3d", path);
      yield* drain;
      const leaveNext = assets.retain([shared, arriving], { priority: "speculative" });
      leave();
      assets.reload("model3d", path);
      yield* drain;
      expect(assets.status(departing).state).toBe("released");
      expect(assets.status(shared).state).toBe("pending");
      expect(reads).toEqual([path, "busy.glb"]);
      yield* Deferred.succeed(gate, undefined);
      yield* assets.whenLoaded([busy, shared, arriving]);
      yield* drain;
      expect(reads.toSorted()).toEqual([path, path, "busy.glb", "next.glb", "shared.glb"]);
      expect(original.current()).toBe(true);
      assets.advance(0);
      expect(original.current()).toBe(false);
      original.dispose();
      leaveNext();
      assets.release([actor, busy]);
      assets.advance(0);
      assets.advance(0);
      expect(closed()).toBe(5);
      expect(assets.retainedBytes()).toBe(0);
    }),
  ));

test("model admission counts each bound image allocation with its own mip chain", () =>
  runTest(
    Effect.gen(function* () {
      yield* captureErrors();
      const { descriptor, files } = fixture();
      const { gltf } = descriptor;
      gltf.samplers.push({ wrapS: 33071, minFilter: 9984 });
      gltf.textures.push({ source: 0, sampler: 1 }, { source: 0 }, { source: 1 }, { source: 2 });
      Object.assign(gltf.materials[0]!, {
        emissiveTexture: { index: 2, texCoord: 1 },
        occlusionTexture: { index: 3 },
        normalTexture: { index: 4 },
      });
      for (const uri of ["2.png", "3.png"]) {
        gltf.images.push({ uri });
        descriptor.resources.push({ uri, path: path + ".parts/abcd/" + uri });
      }
      // The 5x3 source has two shared color samplers, a linear base and a linear
      // mip chain. The 2x1 normal has its own chain. The 1x1 image is unbound.
      descriptor.imageBytes = 60 + 8 + 4;
      const buffer = gltf.buffers[0]!.byteLength;
      // Position (also used by the morph), weights and unsigned byte joint indices.
      const geometry = 36 + 48 + 12;
      const device = geometry + 2 * (60 + 8 + 4) + 60 + (8 + 4);
      const sizes = new Map([
        ["1.png", { width: 5, height: 3 }],
        ["2.png", { width: 2, height: 1 }],
        ["3.png", { width: 1, height: 1 }],
      ]);
      let closed = 0;
      const { assets, source } = yield* surfaceScene(
        {
          ...files,
          fetchText: (file) => Effect.succeed(JSON.stringify(descriptor).replaceAll(path, file)),
          loadImage: (file) => {
            const size = sizes.get(file.split("/").at(-1)!)!;
            const source = { ...size, close: () => closed++ } as ImageBitmap;
            return Effect.succeed({ ...size, source });
          },
        },
        { ...defaultResidency, maxDeviceBytes: 2 * device - 1 },
      );
      yield* assets.whenLoaded([source]);
      expect(assets.retainedBytes()).toBe(buffer + descriptor.imageBytes);
      const instance = modelInstance(assets, source, "")!;
      const release = instance.retain();
      instance.dispose();
      const other = assets.asset("model3d", "other.glb");
      const miss = yield* Effect.flip(assets.whenLoaded([other]));
      expect(miss.message).toContain("other.glb");
      expect(miss.message).toContain(
        `estimated device requires ${device} bytes, available ${device - 1}`,
      );
      expect(closed).toBe(3);
      expect(assets.retainedBytes()).toBe(buffer + descriptor.imageBytes);
      release();
      assets.release([source]);
      assets.advance(0);
      assets.advance(0);
      expect(closed).toBe(6);
      yield* assets.whenLoaded([other]);
      expect(assets.retainedBytes()).toBe(buffer + descriptor.imageBytes);
      assets.release([other]);
      assets.advance(0);
      assets.advance(0);
      expect(closed).toBe(9);
      expect(assets.retainedBytes()).toBe(0);
    }),
  ));

test("WebGPU admission includes widened joint indices before uploading the model", () =>
  runTest(
    Effect.gen(function* () {
      yield* captureErrors();
      const { descriptor, files } = fixture();
      // Three widens each joint index to four bytes. The two 1x1 maps use distinct color spaces.
      const device = 36 + 48 + 48 + 4 + 4;
      const { assets, source } = yield* surfaceScene(
        {
          ...files,
          fetchText: (file) => Effect.succeed(JSON.stringify(descriptor).replaceAll(path, file)),
        },
        { ...defaultResidency, maxDeviceBytes: device },
        "webgpu",
      );
      yield* assets.whenLoaded([source]);
      const other = assets.asset("model3d", "other.glb");
      const miss = yield* Effect.flip(assets.whenLoaded([other]));
      expect(miss.message).toContain(`estimated device requires ${device} bytes, available 0`);
    }),
  ));

const indexedFrame = Effect.fnUntraced(function* (maxDeviceBytes: number) {
  const { files, descriptor, closed } = fixture();
  const { gltf } = descriptor;
  // A second primitive shares the first one's attributes but adds three 16-bit indices.
  const original = yield* files.fetchBytes();
  const bytes = new Uint8Array([...original, 0, 0, 1, 0, 2, 0, 0, 0]);
  gltf.buffers[0]!.byteLength = bytes.length;
  const bufferView =
    gltf.bufferViews.push({ buffer: 0, byteOffset: original.length, byteLength: 6 }) - 1;
  const indices =
    gltf.accessors.push({ bufferView, componentType: 5123, type: "SCALAR", count: 3 }) - 1;
  const { primitives } = gltf.meshes[0]!;
  primitives.push(Object.assign({}, primitives[0]!, { indices }));

  const app = yield* buildApp(createApp().use(assetsPlugin));
  const assets = app.get(Assets) as AssetRegistry;
  const { platform } = createMockWebGPUPlatform();
  Object.assign(platform, files, {
    fetchText: (file: string) => Effect.succeed(JSON.stringify(descriptor).replaceAll(path, file)),
    fetchBytes: () => Effect.succeed(bytes),
  });
  const source = assets.asset("model3d", path);
  const options = {
    backend: "webgpu",
    residency: { maxDeviceBytes },
  } as const;
  const frame = new SpatialFrame(
    app,
    assets,
    platform,
    () => undefined,
    () => true,
    options,
  );
  yield* Effect.addFinalizer(() => Effect.sync(() => frame.dispose()));
  const connect = (backend: GpuBackend) => {
    const spatial = {
      backend,
      renderer: {
        ...projection,
        shadowMap: { enabled: false },
      },
      dispose() {},
      restore() {},
    } as unknown as SpatialDevice;
    frame.connect(createMockOpenWebGPU().renderer, spatial);
    return async (model: ModelInstance, uploadBytesPerFrame: number) => {
      const ledger = new PhysicalResourceLedger(1);
      const scene = new SpatialScene(
        app,
        assets,
        spatial,
        () => undefined,
        () => true,
        undefined,
        ledger,
        {
          ...defaultResidency,
          uploadBytesPerFrame,
        },
      );
      try {
        await scene.stageRequired(model, () => {});
        const { buffers, textures } = ledger.snapshot();
        return { buffers: buffers.estimatedBytes, textures: textures.estimatedBytes };
      } finally {
        scene.dispose();
      }
    };
  };
  const pauseDecode = () => {
    const started = Deferred.makeUnsafe<void>();
    const finish = Deferred.makeUnsafe<void>();
    Object.assign(platform, {
      loadImage: () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
          Effect.andThen(files.loadImage()),
        ),
    });
    return { started: Deferred.await(started), finish: Deferred.succeed(finish, undefined) };
  };
  return { frame, assets, source, connect, closed, pauseDecode };
});

test("initial WebGL2 fallback admits a queued model at its exact buffer and texture limit", () =>
  withHeadlessDomAdapter(() =>
    runTest(
      Effect.gen(function* () {
        // Positions, weights, byte joints, 16-bit indices and two 1x1 texture owners.
        const { assets, source, connect, frame } = yield* indexedFrame(36 + 48 + 12 + 6 + 8);
        const loading = yield* Effect.forkChild(assets.whenLoaded([source]));
        yield* drain;
        const stage = connect("webgl2");
        yield* Fiber.join(loading);
        frame.restore();
        const model = modelInstance(assets, source, "")!;
        expect(yield* Effect.promise(() => stage(model, 102))).toEqual({
          buffers: 102,
          textures: 8,
        });
        model.dispose();
      }),
    ),
  ));

test("WebGPU fallback reprices uploaded and untouched shared attributes, including an editor reload", () =>
  withHeadlessDomAdapter(() =>
    runTest(
      Effect.gen(function* () {
        yield* captureErrors();
        const { assets, source, connect, frame, closed } = yield* indexedFrame(110 * 3);
        const stageGPU = connect("webgpu");
        const idle = assets.asset("model3d", "idle.glb");
        yield* assets.whenLoaded([source, idle]);
        const held = modelInstance(assets, source, "")!;
        const pending = modelInstance(assets, idle, "")!;
        // WebGPU aligns the six index bytes to eight and expands all twelve joints.
        expect(yield* Effect.promise(() => stageGPU(held, 140))).toEqual({
          buffers: 140,
          textures: 8,
        });
        const mesh = held.root.getObjectByProperty("isSkinnedMesh", true) as SkinnedMesh;
        const joints = mesh.geometry.getAttribute("skinIndex") as BufferAttribute;
        const original = joints.array;
        joints.array = new Uint32Array(original);
        frame.disconnect();
        const restoreGPU = connect("webgpu");
        expect(yield* Effect.promise(() => restoreGPU(held, 140))).toEqual({
          buffers: 140,
          textures: 8,
        });
        frame.disconnect();
        const incoming = assets.asset("model3d", "incoming.glb");
        yield* drain;
        expect(assets.status(incoming).state).toBe("pending");
        const stageGL = connect("webgl2");
        // Three binds Uint32Array with vertexAttribIPointer, but skinIndex is a vec4.
        expect(mesh.geometry.getAttribute("skinIndex").array).toBe(original);
        yield* assets.whenLoaded([incoming]);
        expect(yield* Effect.promise(() => stageGL(pending, 102))).toEqual({
          buffers: 102,
          textures: 8,
        });
        expect(yield* Effect.promise(() => stageGL(held, 102))).toEqual({
          buffers: 102,
          textures: 8,
        });
        yield* Effect.promise(() =>
          expect(stageGL(held, 101)).rejects.toThrow("transfer requires 102 bytes, available 101"),
        );

        const other = assets.asset("model3d", "other.glb");
        const miss = yield* Effect.flip(assets.whenLoaded([other]));
        expect(miss.message).toContain("estimated device requires 110 bytes, available 0");
        pending.dispose();
        assets.release([idle]);
        assets.advance(0);
        assets.advance(0);
        expect(assets.reload("model3d", path)).toBe(true);
        yield* drain;
        assets.advance(0);
        expect(held.current()).toBe(false);
        expect(closed()).toBe(2);
        held.dispose();
        expect(closed()).toBe(3);
        yield* assets.whenLoaded([other]);
      }),
    ),
  ));

test("an editor reload decoded across a loss fits the WebGL2 limit with a held revision", () =>
  withHeadlessDomAdapter(() =>
    runTest(
      Effect.gen(function* () {
        const { assets, source, frame, connect, closed, pauseDecode } = yield* indexedFrame(
          110 * 2,
        );
        connect("webgpu");
        yield* assets.whenLoaded([source]);
        const held = modelInstance(assets, source, "")!;
        const decode = pauseDecode();
        expect(assets.reload("model3d", path)).toBe(true);
        yield* decode.started;
        frame.disconnect();
        yield* decode.finish;
        yield* drain;
        assets.advance(0);
        expect(held.current()).toBe(true);
        expect(closed()).toBe(0);
        connect("webgl2");
        yield* drain;
        assets.advance(0);
        expect(held.current()).toBe(false);
        expect(closed()).toBe(0);
        held.dispose();
        expect(closed()).toBe(1);
        frame.dispose();
        expect(closed()).toBe(2);
      }),
    ),
  ));

test.each(["failure", "disposal"])("a decoded candidate is released on recovery %s", (outcome) =>
  withHeadlessDomAdapter(() =>
    runTest(
      Effect.gen(function* () {
        yield* captureErrors();
        const { assets, source, frame, connect, closed, pauseDecode } = yield* indexedFrame(148);
        connect("webgpu");
        yield* assets.whenLoaded([source]);
        const decode = pauseDecode();
        const incoming = assets.asset("model3d", "waiting.glb");
        const waiting = yield* Effect.forkChild(Effect.flip(assets.whenLoaded([incoming])));
        yield* decode.started;
        frame.disconnect();
        yield* decode.finish;
        yield* drain;
        expect(closed()).toBe(0);
        if (outcome === "failure") {
          frame.failRecovery(new Error("no graphics device"));
          const failure = yield* Fiber.join(waiting);
          expect(failure.message).toContain("waiting.glb");
          expect(failure.message).toContain("no graphics device");
          expect(closed()).toBe(1);
          frame.dispose();
        } else {
          frame.dispose();
          expect((yield* Fiber.join(waiting))._tag).toBe("NoLoaderError");
          yield* drain;
        }
        expect(closed()).toBe(2);
        expect(assets.retainedBytes()).toBe(0);
      }),
    ),
  ),
);

test("a failed model decode releases its image and its entire loading reservation", () =>
  runTest(
    Effect.gen(function* () {
      yield* captureErrors();
      const { descriptor, files, closed } = fixture();
      const bytes = descriptor.gltf.buffers[0]!.byteLength + descriptor.imageBytes;
      let width = 2;
      const { assets, source, budget } = yield* surfaceScene(
        {
          ...files,
          loadImage: () => files.loadImage().pipe(Effect.map((image) => ({ ...image, width }))),
        },
        { ...defaultResidency, maxSourceBytes: bytes + 4, maxStagingBytes: bytes + 4 },
      );
      const mismatch = yield* Effect.flip(assets.whenLoaded([source]));
      expect(mismatch.message).toContain("decoded image");
      expect(closed()).toBe(1);
      expect(assets.retainedBytes()).toBe(0);
      // A matching aggregate cannot make a 1x1 source occupy the reported 2x1 texture.
      descriptor.imageBytes = 8;
      const invalid = yield* Effect.flip(assets.whenLoaded([source]));
      expect(invalid.message).toContain("images[0]");
      expect(closed()).toBe(2);
      expect(budget.measure()).toMatchObject({
        failedLoads: 2,
        activeLoads: 0,
        source: { reserved: 0, resident: 0, peak: bytes + 4 },
        staging: { reserved: 0, peak: bytes + 4 },
        estimatedDevice: { reserved: 0, resident: 0 },
      });
      descriptor.imageBytes = 4;
      width = 1;
      yield* assets.whenLoaded([source]);
      expect(assets.retainedBytes()).toBe(bytes);
      expect(budget.measure().source).toMatchObject({ resident: bytes, reserved: 0 });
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
          backend: "webgpu",
          available: true,
          setQuality() {},
          sampleCount(samples = 1) {
            return samples === 4 ? 4 : 0;
          },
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
          compile() {
            compiling.resolve();
            return pending.promise;
          },
          renderer: {
            shadowMap: { enabled: false },
            ...projection,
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
        const prime = (model = path, samples: 1 | 2 | 4 = 1) =>
          render.prepare({
            variants: [
              {
                kind: "model",
                id: "display",
                revision: "1",
                path: model,
                samples,
                passes: ["color", "shadow", "pick"],
              },
            ],
          });
        const scope = yield* Scope.make();
        expect(yield* Effect.flip(prime(path, 2))).toMatchObject({
          subject: "display",
          reason: "capability",
          detail: expect.stringContaining("2 samples"),
        });
        expect(loads).toBe(0);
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
        const renewed = yield* prime(path, 4);
        expect(renewed.inspect()).toMatchObject({
          kind: "ready",
          evidence: [{ id: "display", samples: 4, backend: "webgpu" }],
        });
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

test("unchanged ranged models skip hierarchy updates and resume after motion or animation", () =>
  runTest(
    Effect.gen(function* () {
      const { app, scene, assets, source } = yield* surfaceScene(fixture().files);
      yield* assets.whenLoaded([source]);
      const world = app.presentation;
      const id = world.spawn();
      addTransform3D(world, id, { x: -6.5 });
      world.add(id, Model3D, { source });
      world.add(id, VisibilityRange3D, { far: 10 });
      const draw = () => {
        scene.beginFrame(1, [crowdView]);
        return scene.prepareView(crowdView).scene;
      };
      const body = draw().getObjectByName("body") as SkinnedMesh;
      const update = body.updateMatrixWorld;
      let updates = 0;
      body.updateMatrixWorld = function (force) {
        updates++;
        update.call(this, force);
      };
      draw();
      expect(updates).toBe(0);
      expect(scene.selection.rejectedChunks).toBe(1);
      world.setField(id, VisibilityRange3D, "deviation", 6);
      draw();
      expect(scene.selection.rejectedChunks).toBe(0);
      world.setField(id, VisibilityRange3D, "deviation", 0);
      draw();
      expect(scene.selection.rejectedChunks).toBe(1);
      world.add(id, ModelAnimation3D, { clip: "Move", playing: false, seconds: 0.75 });
      draw();
      expect(scene.selection.rejectedChunks).toBe(0);
      world.remove(id, ModelAnimation3D);
      draw();
      expect(scene.selection.rejectedChunks).toBe(1);
      world.setField(id, Transform3D, "x", 0);
      refreshTransform3D(world, id);
      draw();
      expect(scene.selection.rejectedChunks).toBe(0);
      expect(body.matrixWorld.elements[12]).toBeCloseTo(0);

      const parent = world.spawn();
      addTransform3D(world, parent, { scaleX: 2 });
      addTransform3D(world, id, { qz: 0.6, qw: 0.8 });
      reparent3D(world, id, parent, false);
      const picture = draw();
      const root = picture.children.find((node) => node.userData.entity === id)!;
      expect(root.visible && !body.frustumCulled).toBe(true);
      scene.prepareView({ ...crowdView, pose: { ...crowdView.pose, m03: 100 } });
      expect(scene.selection.rejectedChunks).toBe(1);
      expect(root.visible).toBe(false);
      scene.prepareView(crowdView);
      expect(root.visible).toBe(true);

      addTransform3D(world, parent, { scaleX: 1 });
      draw();
      expect(body.frustumCulled).toBe(true);
    }),
  ));

test("ranged models follow edits, restore and slot reuse across camera and frame boundaries", () =>
  runTest(
    Effect.gen(function* () {
      const { app, scene, assets, source } = yield* surfaceScene(fixture().files);
      yield* assets.whenLoaded([source]);
      const w = app.presentation;
      const front = w.spawn();
      const side = w.spawn();
      for (const id of [front, side]) {
        addTransform3D(w, id, { x: id === front ? 0 : 20 });
        w.add(id, Model3D, { source, layer: id === front ? 0 : 1 });
        w.add(id, VisibilityRange3D, { chunk: front, far: 5 });
      }
      const primary = { ...crowdView, camera: w.spawn(), cameraWorld: w, layerMask: 1 };
      const secondary = {
        ...primary,
        camera: w.spawn(),
        layerMask: 2,
        pose: { ...crowdView.pose, m03: 20 },
      };
      const saved = w.snapshot();
      const views = [primary, secondary];
      const visible = (view: View3D) =>
        scene
          .prepareView(view)
          .scene.children.filter((root) => root.visible && root.userData.world === w)
          .map((root) => root.userData.entity);
      scene.beginFrame(1, views, "startup");
      expect(visible(secondary)).toEqual([side]);
      expect(visible(primary)).toEqual([front]);
      scene.beginFrame(1, views);
      expect(visible(secondary)).toEqual([side]);

      w.setField(front, Model3D, "layer", 1);
      scene.beginFrame(1, views);
      expect(visible(primary)).toEqual([]);
      expect(visible({ ...secondary, pose: primary.pose })).toEqual([front]);
      w.setField(front, Model3D, "layer", 0);
      scene.beginFrame(1, [secondary]);
      expect(visible(secondary)).toEqual([side]);
      scene.beginFrame(1, views);
      expect(visible(primary)).toEqual([front]);

      const render = app.get(Render);
      render.setEntityVisibilityFilter!((entity) => entity !== front, "presentation");
      scene.beginFrame(1, views);
      expect(visible(primary)).toEqual([]);
      render.setEntityVisibilityFilter!(undefined, "presentation");
      scene.beginFrame(1, views);
      expect(visible(primary)).toEqual([front]);

      w.columns(VisibilityRange3D).far[w.indexOf(front, VisibilityRange3D)] = 3;
      w.setField(side, VisibilityRange3D, "chunk", side);
      scene.beginFrame(1, views);
      expect(visible(primary)).toEqual([]);
      expect(scene.selection.rejectedChunks).toBe(2);
      w.remove(front, VisibilityRange3D);
      scene.beginFrame(1, views);
      expect(visible(primary)).toEqual([front]);
      w.add(front, VisibilityRange3D, { chunk: front });
      w.setField(front, Model3D, "visible", false);
      scene.beginFrame(1, views);
      expect(visible(primary)).toEqual([]);
      expect(scene.selection.testedChunks).toBe(1);

      w.restore(saved);
      scene.beginFrame(1, views);
      expect(visible(primary)).toEqual([front]);
      expect(scene.selection.testedChunks).toBe(1);

      w.setField(side, VisibilityRange3D, "shadowOnly", true);
      scene.beginFrame(1, views);
      expect(visible(secondary)).toEqual([]);
      w.destroyImmediate(side);
      const other = w.spawn();
      expect(entitySlot(other)).toBe(entitySlot(side));
      addTransform3D(w, other, { x: 20 });
      w.add(other, Model3D, { source, layer: 1 });
      w.add(other, VisibilityRange3D, { chunk: front, far: 5 });
      scene.beginFrame(1, views);
      expect(visible(secondary)).toEqual([other]);
      scene.beginFrame(1, views);
      expect(visible(secondary)).toEqual([other]);

      w.destroyImmediate(front);
      const replacement = w.spawn();
      expect(entitySlot(replacement)).toBe(entitySlot(front));
      addTransform3D(w, replacement);
      w.add(replacement, Model3D, { source });
      w.add(replacement, VisibilityRange3D);
      scene.beginFrame(1, views);
      expect(visible(primary)).toEqual([replacement]);
      expect(scene.selection.testedChunks).toBe(2);
    }),
  ));

test("edits to shared models survive a failed pass and an offscreen replacement", () =>
  runTest(
    Effect.gen(function* () {
      const { files, descriptor, closed } = fixture();
      const { app, scene, assets, source } = yield* surfaceScene(files);
      yield* assets.whenLoaded([source]);
      const world = app.presentation;
      const first = world.spawn();
      const second = world.spawn();
      for (const entity of [first, second]) {
        addTransform3D(world, entity, { x: entity === first ? 0 : 20 });
        world.add(entity, Model3D, { source, scene: "Main", edgeShadow: entity === second });
        world.add(entity, VisibilityRange3D, { chunk: first });
      }
      const draw = () => {
        scene.beginFrame(1, [crowdView]);
        const { scene: picture, edgeShadows } = scene.prepareView(crowdView);
        const bodies = picture.children
          .filter((root) => root.visible && root.userData.world === world)
          .map((root) => root.getObjectByName("body") as SkinnedMesh);
        return { bodies, edgeShadows };
      };
      const initial = draw();
      expect(initial.bodies).toHaveLength(1);
      expect(initial.edgeShadows?.size).toBe(0);
      expect(draw().edgeShadows?.size).toBe(0);

      // Grow the set of placements while an existing model moves into view.
      const distant = world.spawn();
      addTransform3D(world, distant, { x: 40 });
      world.add(distant, Model3D, { source });
      world.add(distant, VisibilityRange3D, { chunk: first });
      const slot = entitySlot(second);
      world.setField(first, Model3D, "scene", "Gone");
      world.columns(GlobalTransform3D).m03[slot] = 0.25;
      expect(draw).toThrow('unknown scene "Gone"');
      world.setField(first, Model3D, "scene", "Main");
      const moved = draw();
      expect(moved.bodies).toHaveLength(2);
      const edited = moved.bodies[1]!;
      expect(edited.matrixWorld.elements[12]).toBe(0.25);
      expect(moved.edgeShadows?.has(edited)).toBe(true);

      const offset = 0.25 + 2 ** -37;
      world.columns(GlobalTransform3D).m03[slot] = offset;
      expect(draw().bodies[1]!.matrixWorld.elements[12]).toBe(offset);
      world.columns(Model3D).receiveShadow[slot] = 1;
      expect(draw().bodies[1]!.receiveShadow).toBe(true);

      world.setField(first, VisibilityRange3D, "chunk", world.spawn());
      world.setField(second, Model3D, "scene", "Gone");
      expect(draw).toThrow('unknown scene "Gone"');
      world.setField(second, Model3D, "scene", "Main");
      expect(draw().bodies).toHaveLength(2);
      expect(scene.selection.testedChunks).toBe(2);

      world.columns(VisibilityRange3D).far[slot] = 1;
      expect(draw().bodies).toHaveLength(1);
      descriptor.gltf.meshes[0]!.weights = [0.5];
      assets.reload("model3d", path);
      yield* drain;
      assets.advance(0);
      expect(draw().bodies[0]?.morphTargetInfluences).toEqual([0.5]);
      expect(closed()).toBe(1);
      world.columns(VisibilityRange3D).far[slot] = 0;
      expect(draw().bodies.map((body) => body.morphTargetInfluences)).toEqual([[0.5], [0.5]]);
    }),
  ));

test("ranged models follow material overrides, asset swaps and component removal", () =>
  runTest(
    Effect.gen(function* () {
      const { files, descriptor, closed } = fixture();
      const { app, scene, assets, source } = yield* surfaceScene(files);
      yield* assets.whenLoaded([source]);
      const w = app.presentation;
      const id = w.spawn();
      addTransform3D(w, id);
      w.add(id, Model3D, { source });
      w.add(id, VisibilityRange3D);
      const body = () => {
        scene.beginFrame(1, [crowdView]);
        const picture = scene.prepareView(crowdView).scene;
        return picture.getObjectByName("body") as SkinnedMesh | undefined;
      };
      const sun = w.spawn();
      addTransform3D(w, sun);
      w.add(sun, Light3D, { kind: "directional", castShadow: true, lowShadow: true });
      const original = body()!;
      expect(body()).toBe(original);
      expect(original.castShadow).toBe(false);
      w.setField(id, Model3D, "castShadow", true);
      expect(body()?.castShadow).toBe(true);
      w.setField(id, VisibilityRange3D, "shadowFar", 1);
      expect(body()?.castShadow).toBe(false);
      w.setField(id, VisibilityRange3D, "shadowFar", 0);
      expect(body()?.castShadow).toBe(true);
      expect(original.receiveShadow).toBe(false);
      w.setField(id, Model3D, "receiveShadow", true);
      expect(body()?.receiveShadow).toBe(true);
      w.setField(id, Model3D, "edgeShadow", true);
      scene.beginFrame(1, [crowdView]);
      expect(scene.prepareView(crowdView).edgeShadows?.has(original)).toBe(true);
      w.setField(id, Model3D, "edgeShadow", false);
      scene.beginFrame(1, [crowdView]);
      expect(scene.prepareView(crowdView).edgeShadows).toBeUndefined();
      const imported = original.material;
      w.add(id, SurfaceOverride3D, {
        slot: "Shell",
        fields: SurfaceField.Tint,
        tint: 0xff0000,
      });
      expect((body()!.material as MeshStandardMaterial).color.getHex()).toBe(0xff0000);
      w.setField(id, SurfaceOverride3D, "slot", "Missing");
      expect(body).toThrow(/SurfaceOverride3D.slot missing: Missing/);
      w.remove(id, SurfaceOverride3D);
      expect(body()?.material).toBe(imported);
      w.add(id, Surface3D, { slot: "Shell", kind: "basic", color: 0x11ccff });
      expect((body()!.material as MeshStandardMaterial).color.getHex()).toBe(0x11ccff);
      w.remove(id, Surface3D);
      expect(body()?.material).toBe(imported);
      descriptor.gltf.meshes[0]!.weights = [0.5];
      assets.reload("model3d", path);
      yield* drain;
      expect(body()).toBe(original);
      assets.advance(0);
      const next = body();
      expect(next).not.toBe(original);
      expect(next?.morphTargetInfluences).toEqual([0.5]);
      expect(closed()).toBe(1);
      w.remove(id, Model3D);
      expect(body()).toBeUndefined();
      expect(scene.selection.testedChunks).toBe(0);
      w.add(id, Model3D, { source });
      expect(body()?.receiveShadow).toBe(false);
      expect(scene.selection.testedChunks).toBe(1);
    }),
  ));

test.each([true, false])(
  "an attachment source can move or detach an otherwise unchanged ranged model (indexed=%s)",
  (indexed) =>
    runTest(
      Effect.gen(function* () {
        const { app, scene, assets, source } = yield* surfaceScene(fixture().files);
        yield* assets.whenLoaded([source]);
        const w = app.presentation;
        const id = w.spawn();
        addTransform3D(w, id, { x: 20 });
        w.add(id, Model3D, { source });
        w.add(id, VisibilityRange3D);
        const draw = () => {
          scene.beginFrame(1, [crowdView]);
          return scene
            .prepareView(crowdView)
            .scene.children.some((root) => root.visible && root.userData.entity === id);
        };
        expect(draw()).toBe(false);
        let attached: ReturnType<typeof affine3D.identity> | null | undefined;
        registerModelPoseSource3D(w, {
          targets: indexed ? () => new Set(attached === undefined ? [] : [id]) : undefined,
          sample: () => undefined,
          socket: () => undefined,
          attachment: () => attached,
        });
        expect(draw()).toBe(false);
        attached = affine3D.identity();
        expect(draw()).toBe(true);
        attached = null;
        expect(draw()).toBe(false);
        expect(scene.selection.testedChunks).toBe(0);
        attached = affine3D.identity();
        expect(draw()).toBe(true);
        attached = undefined;
        expect(draw()).toBe(false);
      }),
    ),
);

test("a moving joint and morph can reach into an otherwise offscreen chunk", () =>
  runTest(
    Effect.gen(function* () {
      const { app, scene, assets, source } = yield* surfaceScene(fixture().files);
      yield* assets.whenLoaded([source]);
      const w = app.presentation;
      const chunk = w.spawn();
      const actor = w.spawn();
      const box = w.spawn();
      for (const id of [actor, box]) {
        addTransform3D(w, id, { x: -6.5 });
        w.add(id, VisibilityRange3D, { chunk, far: 10 });
      }
      w.add(actor, Model3D, { source });
      w.add(actor, ModelAnimation3D, { clip: "Move", playing: false, seconds: 0.75 });
      w.add(box, Primitive3D);
      scene.beginFrame(1, [crowdView]);
      const { scene: picture, camera } = scene.prepareView(crowdView);
      const visible = picture.children.filter((node) => node.visible && node.userData.world === w);
      expect(visible.map((node) => node.userData.entity)).toEqual([actor]);
      expect(scene.selection.rejectedChunks).toBe(0);
      const body = visible[0]!.getObjectByName("body") as SkinnedMesh;
      const frustum = new Frustum().setFromProjectionMatrix(
        new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
      );
      const hand = body.getVertexPosition(1, new Vector3()).applyMatrix4(body.matrixWorld);
      expect(hand.x).toBeCloseTo(-1.75);
      expect(body.frustumCulled && frustum.intersectsObject(body)).toBe(true);
      w.setField(actor, ModelAnimation3D, "seconds", 0);
      scene.beginFrame(1, [crowdView]);
      scene.prepareView(crowdView);
      expect(frustum.intersectsObject(body)).toBe(false);
      expect(scene.selection.rejectedChunks).toBe(1);
      expect(picture.children.some((node) => node.visible && node.userData.world === w)).toBe(
        false,
      );
    }),
  ));

test("nonuniform joint parents and signed morph weights stay inside each clone's local bounds", () =>
  runTest(
    Effect.gen(function* () {
      const { files, descriptor } = fixture();
      const { gltf } = descriptor;
      gltf.meshes[0]!.weights = [-2.5];
      gltf.scenes[0]!.nodes = [0, 2];
      Object.assign(gltf.nodes[0]!, { translation: [3, 0, 0], scale: [0.5, 1, 1] });
      Object.assign(gltf.nodes[1]!, {
        rotation: [0, 0, Math.sin(Math.PI / 8), Math.cos(Math.PI / 8)],
      });
      gltf.nodes.push({ name: "torso" });
      Object.assign(gltf.nodes[2]!, { children: [1], scale: [4, 0.5, 1] });
      descriptor.nodeNames.push("Torso");
      const { world, scene, assets, source } = yield* surfaceScene(files);
      yield* assets.whenLoaded([source]);
      for (const x of [-4, 8, 0]) {
        const id = world.spawn();
        addTransform3D(world, id, { x, scaleX: x === 0 ? 0 : 3, scaleY: 0.75 });
        world.add(id, Model3D, { source });
        if (x > 0) world.add(id, ModelAnimation3D, { clip: "Move", playing: false, seconds: 0.75 });
      }
      scene.beginFrame(1, [crowdView]);
      const meshes = scene
        .prepareView(crowdView)
        .scene.children.map((root) => root.getObjectByName("body") as SkinnedMesh);
      expect(meshes).toHaveLength(3);
      expect(meshes[0]!.geometry).toBe(meshes[1]!.geometry);
      // At zero scale Three's inverse bind matrix collapses every vertex to the origin.
      expect(meshes[2]!.boundingBox!.containsPoint(new Vector3())).toBe(true);
      expect(meshes[2]!.boundingSphere!.radius).toBe(0);
      for (const mesh of meshes.slice(0, 2)) {
        expect(mesh.frustumCulled).toBe(true);
        for (let i = 0; i < 3; i++) {
          const point = mesh.getVertexPosition(i, new Vector3());
          expect(mesh.boundingSphere!.containsPoint(point)).toBe(true);
          expect(mesh.boundingBox!.containsPoint(point)).toBe(true);
        }
      }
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

test("distant VAT animation advances without sampling joints and resumes the same clock in a near view", () =>
  runTest(
    Effect.gen(function* () {
      const { files, descriptor } = fixture();
      const bytes = yield* files.fetchBytes();
      const bake = yield* Effect.promise(async () => {
        const { bakeVertexAnimation3D } = await import("@takten/media/model-bake");
        return bakeVertexAnimation3D(
          {
            name: path,
            content: new Blob([JSON.stringify(descriptor)]),
            siblings: [{ path: descriptor.resources[0]!.path, bytes }],
          },
          { clips: ["Move"], fps: 8 },
        );
      });
      const { app, scene, assets, source } = yield* surfaceScene(
        files,
        defaultResidency,
        "webgl2",
        bake,
      );
      yield* assets.whenLoaded([source]);
      const world = app.presentation;
      const id = world.spawn();
      addTransform3D(world, id, { scaleX: 0.25, scaleY: 0.25, scaleZ: 0.25 });
      world.add(id, Model3D, { source });
      world.add(id, VisibilityRange3D, { minimumDistance: 3 });
      world.add(id, ModelAnimation3D, { clip: "Move", playing: false, seconds: 0.25 });
      const near = view3D({
        viewport: crowdView.viewport,
        clearColor: 0,
        pose: { ...affine3D.identity(), m23: 2 },
        projection: crowdView.projection,
      });
      const sample = () => {
        scene.beginFrame(1, [crowdView]);
        const picture = scene.prepareView(crowdView).scene;
        const skin = picture.getObjectByName("body") as SkinnedMesh;
        const batch = picture.children.find(
          (root) => root.visible && root instanceof InstancedMesh,
        ) as InstancedMesh;
        return {
          bone: skin.skeleton.bones[0]!.position.x,
          time: batch.geometry.getAttribute("tkClipTime").getX(0),
        };
      };
      expect(sample()).toEqual({ bone: 0, time: 0.25 });
      world.set(id, ModelAnimation3D, { seconds: 0.5 });
      expect(sample()).toEqual({ bone: 0, time: 0.5 });
      scene.beginFrame(1, [near, crowdView]);
      const close = scene.prepareView(near).scene.getObjectByName("body") as SkinnedMesh;
      expect(close.skeleton.bones[0]!.position.x).toBe(2);
      scene.prepareView(crowdView);
      expect(scene.batchStats().some((row) => row.key.startsWith("vat/"))).toBe(true);
      world.set(id, ModelAnimation3D, { seconds: 0.75 });
      expect(sample()).toEqual({ bone: 2, time: 0.75 });
      world.set(id, ModelAnimation3D, { clip2: "Step", weight: 0.5 });
      scene.beginFrame(1, [crowdView]);
      scene.prepareView(crowdView);
      expect(close.skeleton.bones[0]!.position.x).toBe(1.5);
      expect(scene.batchStats().some((row) => row.key.startsWith("vat/"))).toBe(false);
    }),
  ));
