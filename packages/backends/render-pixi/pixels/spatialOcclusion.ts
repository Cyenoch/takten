import type { PublishedAssets } from "@takten/build/runtime";
import { Camera2D, Camera3D } from "@takten/camera";
import {
  Cutaway3D,
  Model3D,
  ModelAnimation3D,
  Primitive3D,
  Surface3D,
  Terrain3D,
  VisibilityRange3D,
} from "@takten/graphics3d";
import { addTransform3D, StaticTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { measuredFrame } from "./gpuWork";
import { check } from "./report";
import { BACKEND, makeApp } from "./scene";
import {
  Bone,
  BoxGeometry,
  DataTexture,
  DoubleSide,
  Float32BufferAttribute,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  Skeleton,
  SkinnedMesh,
  Uint16BufferAttribute,
  WebGLRenderer,
  WebGLRenderTarget,
} from "three";
import type { IndirectStorageBufferAttribute } from "three/webgpu";
import { prepareSpatialCamera, spatialDepthTexture } from "../src/three/depth";
import { DepthPyramid } from "../src/three/hiz";
import { depthReducerGPU } from "../src/three/hizGPU";
import { prepareModelBounds, updateModelBounds } from "../src/three/modelBounds";
import { SoftwareOcclusion } from "../src/three/occlusionGL";
import { occlusionGPU } from "../src/three/occlusionGPU";
import { SpatialRendererGPU } from "../src/three/rendererGPU";

export async function spatialOcclusion() {
  await animatedGate();
  await terrain();
  await mixedViews();
  const adapter = BACKEND === "webgpu" ? await navigator.gpu.requestAdapter() : undefined;
  if (BACKEND === "webgpu" && (!adapter || adapter.info.isFallbackAdapter))
    throw new Error("Expected a hardware WebGPU adapter");
  const device = await adapter?.requestDevice({ requiredFeatures: [] });
  try {
    if (await depthCases(false, device)) await depthCases(true, device);
  } finally {
    device?.destroy();
  }
  for (const antialias of [false, true]) {
    const s = await makeApp(257, 145, {
      graphics3D: "presentation",
      presentationEntities: 1024,
      antialias,
    });
    const { app, render } = s;
    const world = app.presentation;
    const name = antialias ? "4x" : "1x";
    try {
      s.world.remove(s.camera, Camera2D);
      render.setQuality("high");
      const eye = world.spawn();
      addTransform3D(world, eye, { z: 6 });
      world.add(eye, Camera3D, {
        projection: "orthographic",
        height: 6,
        far: 30,
        occlusionCulling: "auto",
      });
      const wall = world.spawn();
      addTransform3D(world, wall, { scaleX: 12, scaleY: 7, z: 2 });
      world.add(wall, Primitive3D, { kind: "plane" });
      world.add(wall, Surface3D, { kind: "basic", color: 0xff0000 });
      world.add(wall, VisibilityRange3D, { occluder: true });
      for (let i = 0; i < 500; i++) {
        const prop = world.spawn();
        addTransform3D(world, prop, {
          x: ((i % 25) - 12) * 0.12,
          y: (Math.floor(i / 25) - 9.5) * 0.12,
          scaleX: 0.13,
          scaleY: 0.13,
          scaleZ: 0.13,
        });
        world.add(prop, Primitive3D, { kind: "box" });
        world.add(prop, Surface3D, { kind: "basic", color: 0x00ff00 });
        world.addTag(prop, StaticTransform3D);
      }
      const sample = async () => {
        const capture = render.requestFrameDiagnostic();
        app.frame(0);
        // Capture the submitted canvas before the first await. A screenshot replays the view.
        const pixels = s.pixels("display");
        const report = await measuredFrame(render, capture);
        const view = report.spatial!.views[0]!;
        const image = await pixels;
        const group = view.batches?.find((batch) => batch.instances === 500);
        const cost = report.resources!.views[0]!;
        const submitted = {
          frame: report.spatial!.instances,
          view: view.instances,
          cost: cost.instances,
          batch: group?.draws,
          calls: view.indirectDraws ?? 0,
          frameCalls: report.stats.indirectDraws ?? 0,
          paths: view.surfaces?.materials,
        };
        return { view, image, centre: image.at(128, 72), stats: view.occlusion, submitted };
      };
      app.frame(0);
      const hidden = await sample();
      check(
        name + " skips all 500 members behind a tagged wall on the settled frame",
        hidden.centre[0]! > 250 &&
          hidden.stats?.occludedMembers === 500 &&
          hidden.stats.occludedBatches === 1 &&
          (BACKEND === "webgl2" ||
            (hidden.view.indirectDraws! >= 2 &&
              hidden.stats.phase2 === 0 &&
              hidden.stats.phase1 === 1)),
        { stats: hidden.stats, centre: hidden.centre, draws: hidden.view.indirectDraws },
      );
      world.set(eye, Transform3D, { z: 1 });
      const cut = await sample();
      check(
        name + " reveals occluded props on the camera cut itself",
        cut.centre[1]! > 250 &&
          cut.stats?.occludedBatches === 0 &&
          (BACKEND === "webgl2" || cut.stats.phase2 === 1),
        { stats: cut.stats, centre: cut.centre },
      );
      const visible = await sample();
      world.set(eye, Camera3D, { occlusionCulling: "off" });
      const ordinary = await sample();
      check(
        name + " first-cut image matches direct submission and switching off retires the hierarchy",
        !ordinary.stats && !ordinary.view.targetBytes?.hiz && ordinary.image.png === cut.image.png,
        { stats: ordinary.stats, centre: ordinary.centre, targets: ordinary.view.targetBytes },
      );
      const gpu = BACKEND === "webgpu";
      const candidate = gpu ? 500 : 0;
      check(
        name + " a rejected batch accounts once for submitted work and zero GPU geometry",
        hidden.submitted.frame === candidate &&
          hidden.submitted.view === candidate &&
          hidden.submitted.cost === candidate &&
          hidden.submitted.batch === Number(gpu) &&
          hidden.submitted.calls === (gpu ? 4 : 0) &&
          hidden.submitted.frameCalls === hidden.submitted.calls &&
          hidden.stats?.occludedMembers === 500,
        { submitted: hidden.submitted, skipped: hidden.stats },
      );
      check(
        name + " the reveal pass and the next visible frame each submit 500 instances once",
        [cut, visible, ordinary].every(
          ({ submitted }) =>
            submitted.frame === 500 &&
            submitted.view === 500 &&
            submitted.cost === 500 &&
            submitted.batch === 1 &&
            submitted.paths?.join() === "unlit" &&
            submitted.calls === submitted.frameCalls,
        ) &&
          cut.submitted.calls === (gpu ? 2 : 0) &&
          visible.submitted.calls === cut.submitted.calls &&
          !ordinary.submitted.calls &&
          (!gpu || (visible.stats?.phase1 === 1 && visible.stats.phase2 === 0)),
        { cut: cut.submitted, visible: visible.submitted, ordinary: ordinary.submitted },
      );
    } finally {
      s.dispose();
    }
  }
}

async function animatedGate() {
  const published = (await (await fetch("/published.json")).json()) as PublishedAssets;
  const bake = await (await fetch("/gate.vat")).bytes();
  const s = await makeApp(160, 96, {
    graphics3D: "presentation",
    presentationEntities: 8,
    published,
    vertexAnimations: { "gate.glb": bake },
  });
  const { render, assets, app } = s;
  const world = app.presentation;
  try {
    s.world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 12 });
    world.add(eye, Camera3D, {
      projection: "orthographic",
      height: 3,
      far: 30,
      occlusionCulling: "auto",
    });
    const panel = world.spawn();
    addTransform3D(world, panel, { z: 2 });
    world.add(panel, Model3D, { source: assets.asset("model3d", "gate.glb") });
    world.add(panel, ModelAnimation3D, { clip: "Open", mode: "clamp", playing: false });
    world.add(panel, VisibilityRange3D, { occluder: true, minimumDistance: 8 });
    const prop = world.spawn();
    // A reflected placement goes through the individual fallback observer.
    addTransform3D(world, prop, { scaleX: -0.3, scaleY: 0.3, scaleZ: 0.3 });
    world.add(prop, Primitive3D, { kind: "box" });
    world.add(prop, Surface3D, { kind: "basic", color: 0x00ff00 });
    await Effect.runPromise(assets.whenLoaded());
    const sample = async () => {
      const capture = render.requestFrameDiagnostic();
      app.frame(0);
      const pixels = s.pixels("display");
      const report = await measuredFrame(render, capture);
      const view = report.spatial!.views[0]!;
      const image = await pixels;
      const batch = view.batches?.find((item) => item.key.startsWith("vat/"));
      const fallback = view.batches?.find(
        (item) => item.fallback === "reflected or singular transform",
      );
      return {
        image,
        batch,
        fallback,
        centre: image.at(80, 48),
        gate: image.at(128, 48),
        stats: view.occlusion,
      };
    };
    app.frame(0);
    const closed = await sample();
    world.set(panel, ModelAnimation3D, { seconds: 1 });
    const open = await sample();
    world.set(eye, Camera3D, { occlusionCulling: "off" });
    const direct = await sample();
    check(
      "a rigid VAT gate moves away without occluding a prop at its rest position",
      closed.centre[0]! > 240 &&
        open.centre[1]! > 240 &&
        open.gate[0]! > 240 &&
        open.stats?.occludedBatches === 0 &&
        open.image.png === direct.image.png &&
        (BACKEND !== "webgpu" || open.stats.phase2 === 1),
      {
        before: closed.centre,
        after: open.centre,
        gate: open.gate,
        direct: direct.centre,
        stats: open.stats,
      },
    );
    check(
      "the baked gate submits one logical color batch in both occlusion phases combined",
      [closed, open, direct].every(
        ({ batch, fallback }) =>
          batch?.draws === 1 && batch.instances === 1 && fallback?.draws === 1,
      ) &&
        open.batch!.uploadedBytes > 0 &&
        !direct.batch!.uploadedBytes &&
        direct.batch?.triangles === 2 &&
        (BACKEND === "webgpu" ? open.batch?.triangles === undefined : open.batch?.triangles === 2),
      { open: open.batch, closed: closed.batch, direct: direct.batch, fallback: open.fallback },
    );
  } finally {
    s.dispose();
  }
}

async function mixedViews() {
  const s = await makeApp(192, 96, {
    graphics3D: "presentation",
    presentationEntities: 16,
    antialias: true,
    ssr: {},
    aa: "off",
    deband: false,
  });
  const { render } = s;
  const world = s.app.presentation;
  const live = new Set<number>();
  const stop = render.traceResources(({ owner, id, kind }) => {
    if (!owner.startsWith("spatial.view.occlusion.")) return;
    if (kind === "create") live.add(id);
    if (kind === "release" || kind === "loss") live.delete(id);
  });
  try {
    s.world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const cameras = [world.spawn(), world.spawn()];
    for (const [i, eye] of cameras.entries()) {
      addTransform3D(world, eye, { z: i ? 1.5 : 6 });
      world.add(eye, Camera3D, {
        projection: "orthographic",
        height: 4,
        far: 30,
        order: i,
        viewportX: i * 0.5,
        viewportWidth: 0.5,
        occlusionCulling: "auto",
        transparency: "wboit",
      });
    }
    const plane = (z: number, scale: number, color: number) => {
      const id = world.spawn();
      addTransform3D(world, id, { z, scaleX: scale, scaleY: scale });
      world.add(id, Primitive3D, { kind: "plane" });
      world.add(id, Surface3D, { kind: "basic", color });
      return id;
    };
    const wall = plane(2, 6, 0xff0000);
    world.add(wall, VisibilityRange3D, { occluder: true });
    plane(0, 2, 0x00ff00);
    const glass = plane(0.75, 0.75, 0x0000ff);
    world.set(glass, Surface3D, { alphaMode: "blend", opacity: 0.5 });
    const sample = async () => {
      const capture = render.requestFrameDiagnostic();
      s.frame();
      const pixels = s.pixels("display");
      const report = await measuredFrame(render, capture);
      const image = await pixels;
      return {
        image,
        left: image.at(48, 48),
        right: image.at(144, 48),
        stats: report.spatial!.views.map((v) => v.occlusion),
        bytes: report.spatial!.views.map((v) => v.targetBytes!.hiz),
        weighted: report.spatial!.views.map((v) => v.targetBytes!.wboit),
        passes: report.resources!.views.map((v) => v.passes),
        buffers: live.size,
      };
    };
    s.frame();
    const first = await sample();
    check(
      "two cameras keep independent visibility before transparent compositing",
      first.left[0]! > 250 &&
        first.right[1]! > 160 &&
        first.right[2]! > 160 &&
        first.stats[0]?.occludedBatches === 1 &&
        first.stats[1]?.occludedBatches === 0,
      { left: first.left, right: first.right, stats: first.stats },
    );
    world.set(cameras[0]!, Transform3D, { z: 1.5 });
    world.set(cameras[1]!, Transform3D, { z: 6 });
    const swapped = await sample();
    check(
      "the cut frame loads the opaque image before blending and presents both views",
      swapped.left.join() === first.right.join() &&
        swapped.right.join() === first.left.join() &&
        (BACKEND === "webgl2" || swapped.stats[0]?.phase2 === 1),
      { left: swapped.left, right: swapped.right, stats: swapped.stats },
    );
    for (const eye of cameras) world.set(eye, Camera3D, { occlusionCulling: "off" });
    const direct = await sample();
    const gpu = BACKEND === "webgpu";
    check(
      "SSR and occlusion share a single mip chain and retire only the visibility resources",
      swapped.image.png === direct.image.png &&
        !direct.buffers &&
        (!gpu || swapped.buffers > 0) &&
        (!gpu || swapped.weighted.every((bytes) => bytes > 0)) &&
        direct.bytes.every((bytes, i) => bytes > 0 && swapped.bytes[i] === bytes * (gpu ? 2 : 1)) &&
        direct.passes.every((passes, i) => swapped.passes[i] === passes + Number(gpu)),
      {
        paired: swapped.bytes,
        nearest: direct.bytes,
        pairedPasses: swapped.passes,
        directPasses: direct.passes,
        weighted: swapped.weighted,
        buffers: [swapped.buffers, direct.buffers],
      },
    );
    const { spatial } = render;
    if (spatial.kind !== "rendered") throw new Error("expected a spatial renderer");
    world.add(wall, Cutaway3D, { mode: "stencil", fallback: "require", feather: 0 });
    spatial.setCutaway(
      { world: "presentation", entity: cameras[1]!, seat: 0 },
      { groups: 1, at: { x: 0, y: 0, z: 0.1 }, radiusPixels: 17, fadeSeconds: 0 },
    );
    const reference = await sample();
    world.set(cameras[1]!, Camera3D, { occlusionCulling: "auto" });
    s.frame();
    const open = await sample();
    check(
      "a stencil aperture exposes the same opaque and transparent pixels with culling enabled",
      reference.right[1]! > 160 &&
        reference.right[2]! > 160 &&
        open.image.png === reference.image.png &&
        open.stats[1]?.occludedBatches === 0,
      { open: open.right, reference: reference.right, stats: open.stats },
    );
  } finally {
    stop();
    s.dispose();
  }
}

async function terrain() {
  const s = await makeApp(128, 128, {
    graphics3D: "presentation",
    presentationEntities: 16,
    terrain: { plateau: { columns: 2, rows: 2, width: 32, depth: 32, heights: Array(9).fill(0) } },
  });
  const { app, render } = s;
  const world = app.presentation;
  try {
    s.world.remove(s.camera, Camera2D);
    render.setQuality("medium");
    const eye = world.spawn();
    addTransform3D(world, eye, { x: -8, y: 6, z: -8, qx: -Math.SQRT1_2, qw: Math.SQRT1_2 });
    world.add(eye, Camera3D, {
      projection: "orthographic",
      height: 6,
      far: 30,
      occlusionCulling: "auto",
    });
    const ground = world.spawn();
    addTransform3D(world, ground);
    world.add(ground, Terrain3D, { source: "plateau" });
    world.add(ground, Surface3D, { kind: "basic", color: 0xff0000 });
    for (const [i, kind] of (["box", "cylinder", "sphere"] as const).entries()) {
      const prop = world.spawn();
      addTransform3D(world, prop, { x: -9.25 + i * 1.25, y: -2, z: -8 });
      world.add(prop, Primitive3D, { kind });
      world.add(prop, Surface3D, { kind: "basic", color: 0x00ff00 });
      world.addTag(prop, StaticTransform3D);
    }
    const sample = async () => {
      const capture = render.requestFrameDiagnostic();
      app.frame(0);
      const image = s.pixels("display");
      const view = (await measuredFrame(render, capture)).spatial!.views[0]!;
      return {
        batches: view.batches,
        instances: view.instances,
        stats: view.occlusion,
        center: (await image).at(64, 64),
      };
    };
    app.frame(0);
    const above = await sample();
    check(
      "a terrain tile hides a packed box, cylinder and sphere as one batch",
      above.stats?.occludedBatches === 1 &&
        above.stats.occludedMembers === 3 &&
        above.center[0]! > 250 &&
        above.batches?.some(
          (batch) => batch.key.startsWith("batched/") && batch.instances === 3,
        ) === true,
      above,
    );
    world.set(eye, Transform3D, { y: -1 });
    const below = await sample();
    check(
      "the packed batch appears immediately after a cut under the terrain",
      below.stats?.occludedBatches === 0 && below.center[1]! > 250,
      below,
    );
    world.set(eye, Camera3D, { occlusionCulling: "off" });
    const direct = await sample();
    const packed = (sample: typeof direct) =>
      sample.batches?.find((batch) => batch.key.startsWith("batched/"));
    check(
      "packed geometry accounts once for the submitted range and reports triangles only for direct work",
      above.instances === (BACKEND === "webgpu" ? 3 : 0) &&
        packed(above)?.draws === Number(BACKEND === "webgpu") &&
        below.instances === 3 &&
        direct.instances === 3 &&
        packed(below)?.draws === 1 &&
        packed(direct)?.draws === 1 &&
        (packed(direct)?.triangles ?? 0) > 0 &&
        (BACKEND === "webgpu"
          ? packed(below)?.triangles === undefined
          : packed(below)?.triangles === packed(direct)?.triangles),
      { above, below, direct },
    );
  } finally {
    s.dispose();
  }
}

// Exercise real clip conventions on an independent device, including one without
// optional WebGPU features. Only the test reads commands, after submitting the frame.
async function depthCases(reversedDepthBuffer: boolean, device?: GPUDevice) {
  const w = 129,
    h = 95;
  const gpu = device && new SpatialRendererGPU({ device, reversedDepthBuffer });
  const gl = gpu ? undefined : new WebGLRenderer({ reversedDepthBuffer });
  const renderer = gpu ?? gl!;
  if (gpu) {
    gpu.frameAutoUpdate = false;
    await gpu.init();
  }
  const camera = new PerspectiveCamera(90, w / h, 0.125, 30);
  camera.updateMatrixWorld();
  prepareSpatialCamera(camera, renderer);
  const target = new WebGLRenderTarget(w, h, {
    depthTexture: spatialDepthTexture(w, h, reversedDepthBuffer),
  });
  const mode = reversedDepthBuffer ? "reversed" : "standard";
  const scene = new Scene();
  const wall = new Mesh(new PlaneGeometry(8, 8), new MeshBasicMaterial({ color: 0xff0000 }));
  wall.position.z = -2;
  const prop = new Mesh(
    new BoxGeometry(),
    new MeshBasicMaterial({ color: 0x00ff00, side: DoubleSide }),
  );
  prop.position.z = -5;
  const skin = new SkinnedMesh(
    new PlaneGeometry(0.44, 0.44),
    new MeshBasicMaterial({ color: 0xff00ff }),
  );
  skin.geometry.setAttribute("skinIndex", new Uint16BufferAttribute(new Uint16Array(16), 4));
  skin.geometry.setAttribute(
    "skinWeight",
    new Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 4),
  );
  const bone = new Bone();
  skin.add(bone);
  skin.bind(new Skeleton([bone]));
  prepareModelBounds(skin);
  skin.position.set(-0.65, 0, -4);
  const displacementMap = new DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  displacementMap.needsUpdate = true;
  const displaced = new Mesh(
    new PlaneGeometry(0.44, 0.44),
    new MeshStandardMaterial({ emissive: 0x00ffff, displacementMap, displacementScale: 3 }),
  );
  displaced.position.set(0.65, 0, -4);
  scene.add(wall, prop, skin, displaced);
  const draws = [wall, prop, skin, displaced].map((root) => ({
    root,
    layer: 0,
    surface: undefined,
    occluder: root === wall,
  }));
  const software = new SoftwareOcclusion();
  const reduce = gpu && depthReducerGPU(gpu);
  const cull = gpu && occlusionGPU(gpu, device!)();
  const hiz = reduce && new DepthPyramid(WebGLRenderTarget, w, h, reduce.type, "farthest");
  const commands: { source: IndirectStorageBufferAttribute; offset: number }[] = [];
  let after = 0;
  prop.onAfterRender = () => {
    after++;
  };
  prop.onBeforeRender = (_renderer, _scene, _eye, geometry) => {
    const source = geometry.getIndirect();
    if (source && typeof geometry.indirectOffset === "number")
      commands.push({ source, offset: geometry.indirectOffset });
  };
  function submit(enabled: boolean) {
    // Three samples a skeleton once per renderer frame, including both phases.
    gpu?.updateFrame(0);
    scene.updateMatrixWorld(true);
    updateModelBounds(skin);
    commands.length = 0;
    after = 0;
    renderer.setRenderTarget(target);
    if (!enabled) renderer.render(scene, camera);
    else if (cull) {
      cull.batches.collect(draws, camera);
      cull.render(scene, camera, target, hiz!, reduce!);
    } else {
      try {
        software.select(draws, camera, w, h, false);
        renderer.render(scene, camera);
      } finally {
        software.restore();
      }
    }
  }
  async function read() {
    const pixels = new Uint8Array(w * h * 4);
    if (gpu) pixels.set(await gpu.readRenderTargetPixelsAsync(target, 0, 0, w, h));
    else gl!.readRenderTargetPixels(target, 0, 0, w, h, pixels);
    return pixels;
  }
  async function parity(label: string, channel: number) {
    submit(true);
    const actual = await read();
    submit(false);
    const expected = await read();
    const centre = 4 * (47 * w + 64);
    check(
      mode + " " + label,
      actual[centre + channel]! > 240 && actual.every((value, i) => value === expected[i]),
      {
        centre: Array.from(actual.slice(centre, centre + 4)),
        mismatched: actual.findIndex((v, i) => v !== expected[i]),
      },
    );
    return actual;
  }
  try {
    submit(true);
    submit(true);
    check(
      mode + " uses the requested depth convention and restores the shared geometry",
      camera.reversedDepth === reversedDepthBuffer && prop.geometry.getIndirect() === null,
      { reversed: camera.reversedDepth, calls: commands.length },
    );
    if (gpu) {
      check(mode + " both native submissions preserve the mesh callbacks", after === 2, { after });
      const counts = await Promise.all(
        commands.map(
          async ({ source, offset }) =>
            new Uint32Array(await gpu.getArrayBufferAsync(source, null, offset + 4, 4))[0],
        ),
      );
      check(
        mode + " wall leaves both native indexed indirect commands empty",
        counts.join() === "0,0",
        counts,
      );
    }
    bone.position.z = 3;
    const result = await parity("skin and displacement match a direct frame", 0);
    const pink = 4 * (47 * w + 33);
    const cyan = 4 * (47 * w + 95);
    check(
      mode + " animated and displaced geometry reach the foreground",
      result[pink]! > 240 &&
        result[pink + 2]! > 240 &&
        result[cyan + 1]! > 240 &&
        result[cyan + 2]! > 240,
      [Array.from(result.slice(pink, pink + 4)), Array.from(result.slice(cyan, cyan + 4))],
    );
    if (gpu) {
      // Cross both a 32-bit history word and a 64-thread workgroup. Reordering
      // after a capacity increase must retain each mesh's own visibility.
      const copies = Array.from({ length: 65 }, () => {
        const root = new Mesh(prop.geometry, prop.material);
        root.position.copy(prop.position);
        scene.add(root);
        draws.push({ root, layer: 0, surface: undefined, occluder: false });
        return root;
      });
      submit(true);
      submit(true);
      wall.position.x = 8;
      draws.reverse();
      submit(true);
      const counts = await Promise.all(
        commands.map(async ({ source, offset }) => {
          const words = new Uint32Array(await gpu.getArrayBufferAsync(source));
          let instances = 0;
          for (let i = 1; i < words.length; i += source.itemSize) instances += words[i]!;
          return { prop: words[offset / 4 + 1], instances };
        }),
      );
      check(
        mode + " reordered commands reveal all 66 shared-geometry meshes in phase two",
        counts[0]?.prop === 0 &&
          counts[1]?.prop === 1 &&
          counts[1]?.instances === copies.length + 1,
        counts,
      );
      draws.reverse();
      draws.length -= copies.length;
      for (const mesh of copies) {
        scene.remove(mesh);
        mesh.dispose();
      }
      wall.position.x = 0;
      submit(true);
    }
    wall.position.x = 4.02;
    await parity("partial coverage retains the visible side of a box", 1);
    wall.position.x = 0;
    submit(true);
    prop.position.z = -0.4;
    await parity("camera-enclosing bounds pass the near-plane guard", 1);
    check(
      mode + " ends without a graphics API error",
      !gl || gl.getContext().getError() === 0,
      mode,
    );
    return !!gpu || !!gl!.getContext().getExtension("EXT_clip_control");
  } finally {
    cull?.dispose();
    hiz?.dispose();
    reduce?.dispose();
    skin.skeleton.dispose();
    displacementMap.dispose();
    for (const mesh of [wall, prop, skin, displaced]) {
      mesh.geometry.dispose();
      mesh.material.dispose();
      mesh.dispose();
    }
    target.dispose();
    camera.dispose();
    scene.dispose();
    await renderer.dispose();
  }
}
