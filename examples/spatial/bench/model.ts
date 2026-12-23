// NODE_ENV=production bun examples/spatial/bench/model.ts
import assert from "node:assert/strict";
import { heapStats } from "bun:jsc";
import { Effect } from "effect";
import {
  AnimationPlayer,
  Animations,
  animationPlugin,
  modelSocketOf,
  play,
  playOneShot,
} from "@takten/animation";
import { compileClip } from "@takten/animation/documents";
import { readMotion, sampleMotion } from "@takten/animation/motion";
import { Assets, assetsPlugin, createAssets } from "@takten/assets";
import { Camera3D, cameraPlugin } from "@takten/camera";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { graphics3D, Model3D, ModelAnimation3D, sampleModelPose3D } from "@takten/graphics3d";
import { headlessRender, Render } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { addTransform3D, transformPlugin } from "@takten/transform";
import { registerModels } from "../../../packages/backends/render-pixi/src/three/models";
import { SpatialScene } from "../../../packages/backends/render-pixi/src/three/scene";
import { compileModel } from "../../../packages/tools/media/src/models/compile";
import { deliverModel, voxelSource } from "../../../packages/tools/media/src/models/deliver";
import { registry } from "../src/authoring";

const frames = 600;
const warmup = 120;
const alpha = 0.5;
const source = "owl.voxel";
const grid = voxelSource(
  source,
  await Bun.file(new URL("../assets/owl.voxel", import.meta.url)).bytes(),
);
const owl = readMotion(
  await Bun.file(new URL("../motions/owl.motion3d.json", import.meta.url)).json(),
);

// Exercise additional animated joints without changing the example's geometry or budget.
function rig(count: number) {
  const doc = structuredClone(owl);
  assert.equal(doc.rig.kind, "skeleton");
  for (let i = Object.keys(doc.rig.joints).length; i < count; i++) {
    const parent = i % 2 ? "wing.left" : "wing.right";
    const target = "feather." + i;
    doc.rig.joints[target] = { parent, pivot: [i % 2 ? 11 : 1, 3, 3] };
    for (const clip of Object.values(doc.clips)) {
      const wing = clip.tracks.find((track) => track.target === parent);
      assert(wing);
      clip.tracks.push({ ...wing, target });
    }
  }
  return doc;
}

function stats(samples: number[]) {
  samples.sort((a, b) => a - b);
  const n = samples.length;
  const median = (samples[Math.floor((n - 1) / 2)]! + samples[Math.floor(n / 2)]!) / 2;
  return [median, samples[Math.ceil(n * 0.95) - 1]!, samples[n - 1]!].map((t) => +t.toFixed(5));
}

function scrub(joints: number, duration: number) {
  const doc = rig(joints);
  const take = doc.clips.watch!;
  take.duration = duration;
  for (const track of take.tracks) {
    track.keys = Array.from({ length: duration * 4 + 1 }, (_, i) => ({
      time: i / 4,
      value: track.keys[i % 2]!.value,
    }));
  }
  const motion = readMotion(doc);
  const times: number[] = [];
  for (let i = 0; i < 205; i++) {
    const time = (((i * 83) % 200) * duration) / 199;
    const start = performance.now();
    const pose = sampleMotion(motion, "watch", time, grid);
    if (i >= 5) times.push(performance.now() - start);
    assert(Number.isFinite(pose.sockets.head!.m02));
  }
  console.log(JSON.stringify({ joints, duration, scrub: stats(times) }));
}

const motion = rig(32);
async function compile() {
  const result = await deliverModel(source, grid, motion);
  assert("targets" in result && "cost" in result);
  const compiled = await compileModel(source, result.bytes, {
    targets: result.targets,
    sockets: motion.sockets,
  });
  return { ...compiled, cost: result.cost };
}
const cold = performance.now();
const { modelAnimation, descriptor, siblings, cost } = await compile();
const firstCompile = performance.now() - cold;
assert(modelAnimation);
assert.equal(cost.joints, 32);
const builds: number[] = [];
for (let i = 0; i < 35; i++) {
  const start = performance.now();
  const next = await compile();
  if (i >= 5) builds.push(performance.now() - start);
  assert.equal(next.cost.glbBytes, cost.glbBytes);
}
const models = new Map([[source, modelAnimation]]);
function clip(name: string) {
  return compileClip(
    { model: { source, clip: name }, loop: "loop" },
    name + ".clip.json",
    { registry },
    models,
  );
}
const watch = clip("Watch");
const flutter = clip("Flutter");
const cheer = clip("Cheer");
const text = JSON.stringify(descriptor);
const files = {
  fetchText: () => Effect.succeed(text),
  fetchBytes: (path: string) => Effect.succeed(siblings.find((part) => part.path === path)!.bytes),
  // The CPU scene needs texture dimensions only. No image decoding or GPU submission.
  loadImage: () =>
    Effect.succeed({
      width: cost.textureWidth,
      height: cost.textureHeight,
      source: { width: cost.textureWidth, height: cost.textureHeight } as ImageBitmap,
    }),
};
console.log(
  JSON.stringify({
    bun: Bun.version,
    warmup,
    frames,
    ms: ["median", "p95", "max"],
    firstCompile,
    warmCompile: stats(builds),
    cost,
    packedBytes: Buffer.byteLength(text) + siblings.reduce((sum, s) => sum + s.bytes.length, 0),
  }),
);

type Mode = "direct" | "single" | "triple";
const measure = Effect.fn("bench.model")(function* (count: number, mode: Mode) {
  const app = yield* buildApp(
    createApp({ maxEntities: 128, stepRate: 60, rollback: true, deterministic: true, seed: 1 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(cameraPlugin)
      .use(graphics3D())
      .use(animationPlugin())
      .use(headlessRender({ platform: files, size: { width: 1280, height: 720, pixelRatio: 2 } })),
  );
  const { world } = app;
  const assets = app.get(Assets);
  const handle = assets.asset("model3d", source);
  yield* assets.whenLoaded([handle]);
  // The headless backend owns the metadata registry. Three loads its own scene resources.
  const visuals = yield* createAssets;
  const loader = registerModels(visuals, files, app);
  yield* Effect.addFinalizer(() => Effect.sync(() => loader.release()));
  const load = performance.now();
  assert.equal(visuals.asset("model3d", source), handle);
  yield* visuals.whenLoaded([handle]);
  const loadMs = performance.now() - load;
  const scene = new SpatialScene(
    app,
    visuals,
    {
      renderer: { shadowMap: { enabled: false } },
      sample() {
        throw new Error("Unexpected external texture");
      },
    },
    () => undefined,
    () => true,
  );
  const loaded = loader.get(handle)!;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      scene.dispose();
      assert.equal(loaded.references, 1);
    }),
  );
  const library = app.get(Animations);
  const base = library.defineClip("Watch", watch);
  const wings = library.defineClip("Flutter", flutter);
  const jump = library.defineClip("Cheer", cheer);
  for (const z of [8, 6]) {
    const camera = world.spawn();
    addTransform3D(world, camera, { z });
    world.add(camera, Camera3D);
  }
  const actors = Array.from({ length: count }, (_, i) => {
    const id = world.spawn();
    addTransform3D(world, id, { x: ((i % 8) - 3.5) * 0.7, y: (Math.floor(i / 8) - 3.5) * 0.6 });
    world.add(id, Model3D, { source: handle });
    const seconds = i * app.stepDt;
    if (mode === "direct") world.add(id, ModelAnimation3D, { clip: "Watch", seconds });
    else {
      world.add(id, AnimationPlayer);
      // The player publishes the starting pose on its first step. The direct clock starts at spawn.
      play(app, id, base, { from: seconds + app.stepDt });
      if (mode === "triple") {
        playOneShot(app, id, wings, { additive: true });
        playOneShot(app, id, jump, { additive: true });
      }
    }
    return id;
  });
  app.step();
  app.frame(0);
  const views = app.get(Render).views.filter((v) => v.kind === "3d");
  assert.equal(views.length, 2);
  const fixed: number[] = [],
    pose: number[] = [],
    sync: number[] = [],
    second: number[] = [],
    socket: number[] = [],
    cpu: number[] = [];
  let checksum = 0;
  for (let i = -warmup; i < frames; i++) {
    const start = performance.now();
    app.step();
    const stepped = performance.now();
    if (mode !== "direct") for (const actor of actors) sampleModelPose3D(world, actor, alpha);
    const sampled = performance.now();
    scene.beginFrame(alpha);
    scene.prepareView(views[0]!);
    const prepared = performance.now();
    scene.prepareView(views[1]!);
    const refreshed = performance.now();
    if (mode !== "direct")
      for (const actor of actors) checksum += modelSocketOf(app, actor, "head", alpha).m00;
    const end = performance.now();
    if (i >= 0) {
      fixed.push(stepped - start);
      if (mode !== "direct") {
        pose.push(sampled - stepped);
        socket.push(end - refreshed);
      }
      sync.push(prepared - sampled);
      second.push(refreshed - prepared);
      cpu.push(prepared - start);
    }
  }
  const usage = scene.measure();
  assert.equal(usage.skeletons, count);
  assert.equal(usage.posedModels, mode === "direct" ? 0 : count);
  const channels =
    mode === "direct"
      ? 0
      : watch.model!.take.channels.length +
        (mode === "triple"
          ? flutter.model!.take.channels.length + cheer.model!.take.channels.length
          : 0);
  assert.equal(usage.sampledChannels, count * channels);
  if (mode !== "direct") assert(Number.isFinite(checksum) && checksum !== 0);
  const rotations: number[] = [];
  scene.prepareView(views[0]!).scene.traverseVisible((node) => {
    if (node.name.startsWith("node_")) rotations.push(...node.quaternion.toArray());
  });
  assert(rotations.length >= count * 32 * 4);
  const snapshot = world.snapshot();
  const advance = () => {
    app.stepN(60);
    return [
      world.stateHash(),
      ...(mode === "direct" ? [] : actors.map((actor) => modelSocketOf(app, actor, "head"))),
    ];
  };
  const expected = advance();
  world.restore(snapshot);
  assert.deepEqual(advance(), expected);
  console.log(
    JSON.stringify({
      count,
      mode,
      loadMs,
      fixed: stats(fixed),
      pose: pose.length ? stats(pose) : null,
      sync: stats(sync),
      second: stats(second),
      socket: socket.length ? stats(socket) : null,
      cpu: stats(cpu),
      usage,
    }),
  );

  if (count === 16 && mode === "single") {
    const replacements: number[] = [];
    const memory = [];
    for (let i = 0; i < 50; i++) {
      for (const actor of actors) world.set(actor, Model3D, { visible: false });
      scene.beginFrame(alpha);
      assert.equal(scene.measure().skeletons, 0);
      assert.equal(loaded.references, 1);
      for (const actor of actors) world.set(actor, Model3D, { visible: true });
      const start = performance.now();
      const replacement = i % 2 === 0 ? cheer : watch;
      library.replaceClip("Watch", replacement);
      app.step();
      scene.beginFrame(alpha);
      replacements.push(performance.now() - start);
      assert.equal(loaded.references, 1 + count);
      const current = scene.measure();
      assert.equal(current.skeletonBytes, usage.skeletonBytes);
      assert.equal(current.sampledChannels, count * replacement.model!.take.channels.length);
      if (i === 0 || i === 24 || i === 49) {
        Bun.gc(true);
        memory.push({
          cycle: i + 1,
          heapSize: heapStats().heapSize,
          rss: process.memoryUsage().rss,
        });
      }
    }
    console.log(JSON.stringify({ replacement: stats(replacements), memory }));
  }
  return rotations;
});

for (const count of [1, 16, 64]) {
  const direct = await runTest(measure(count, "direct"));
  const single = await runTest(measure(count, "single"));
  assert.equal(direct.length, single.length);
  const error = direct.reduce(
    (max, value, index) => Math.max(max, Math.abs(value - single[index]!)),
    0,
  );
  console.log(JSON.stringify({ count, rotationComponentError: error }));
  assert(error < 1e-5);
  await runTest(measure(count, "triple"));
}
for (const joints of [24, 64, 128]) for (const seconds of [10, 60]) scrub(joints, seconds);
console.log(JSON.stringify({ maxRSS: process.resourceUsage().maxRSS }));
