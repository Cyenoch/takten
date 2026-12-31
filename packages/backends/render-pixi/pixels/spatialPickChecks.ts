import type { ModelDescriptor3D } from "@takten/assets";
import { Camera2D, Camera3D, CameraRig3D, LocalCamera } from "@takten/camera";
import { createWorld } from "@takten/ecs";
import {
  Light3D,
  Billboard3D,
  Model3D,
  Primitive3D,
  Surface3D,
  SurfaceField,
  SurfaceOverride3D,
} from "@takten/graphics3d";
import { headlessForTests } from "@takten/platform/testing";
import {
  project3D,
  screenRay3D,
  settleSpatialLighting,
  RenderTarget2D,
  surfaceHandle,
  targetTexture,
  summarizeRenderDiagnostic,
  type SpatialPick,
  type SurfaceProgram,
} from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect, Exit, Scope } from "effect";
import {
  DataTexture,
  InstancedMesh,
  Mesh,
  MeshBasicMaterial,
  OrthographicCamera,
  PlaneGeometry,
  Scene,
  WebGLRenderTarget,
} from "three";
import type { SpatialDevice } from "../src/three/device";
import { gpuCaps } from "../src/gpuCaps";
import { idMaterial, prepareIds, readId } from "../src/three/pick";
import {
  button,
  defineActions,
  inputPlugin,
  playerInput,
  readInputBlock,
} from "../../../input/src";

import { check } from "./report";
import { makeApp } from "./scene";

/** Exercise all three color bytes independently of the two World codes in a game. */
export async function checkIdBytes(device: SpatialDevice) {
  const scene = new Scene();
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  camera.position.z = 3;
  const target = new WebGLRenderTarget(1, 1);
  const geometry = new PlaneGeometry(2, 2);
  const mask = new DataTexture(new Uint8Array([255, 0, 0, 0, 0, 127, 255, 255]), 2, 1);
  mask.needsUpdate = true;
  const expected = [0x1234ab, 0x38aff2, 0xfafd01];
  const materials = [
    new MeshBasicMaterial(),
    new MeshBasicMaterial({ map: mask, alphaTest: 0.5 }),
    new MeshBasicMaterial({ transparent: true, opacity: 0.1, depthWrite: false }),
  ];
  const planes = materials.map((material, i) => {
    const plane = new Mesh(geometry, idMaterial(material, expected[i]!));
    plane.position.z = i;
    scene.add(plane);
    return plane;
  });
  planes[2]!.position.x = 0.75;
  planes[2]!.scale.x = 0.25;
  try {
    const actual = [];
    for (const x of [8, 40, 55]) {
      camera.setViewOffset(64, 64, x, 32, 1, 1);
      const bytes = await readId(device, scene, camera, target);
      actual.push((bytes[0]! << 16) | (bytes[1]! << 8) | bytes[2]!);
    }
    check(
      "one-pixel offsets return exact 24-bit IDs",
      actual.every((id, i) => id === expected[i]),
      actual,
    );
    scene.clear();
    camera.clearViewOffset();
    const world = createWorld({ maxEntities: 500 });
    const batch = new InstancedMesh(geometry, materials[0], 500);
    batch.userData = {
      world,
      entities: Array.from({ length: 500 }, () => world.spawn()),
      sourceGeometry: geometry,
    };
    scene.add(batch);
    try {
      const { info } = device.renderer;
      const drawCount = () =>
        "drawCalls" in info.render ? info.render.drawCalls : info.render.calls;
      const reset = device.backend === "webgl2" && info.autoReset;
      const before = reset ? 0 : drawCount();
      const triangles = reset ? 0 : info.render.triangles;
      prepareIds(device, scene, camera, world);
      const draws = drawCount() - before;
      const submitted = info.render.triangles - triangles;
      check("500 quads submit one ID draw", draws === 1 && submitted === 1000, {
        draws,
        submitted,
      });
    } finally {
      batch.dispose();
    }
  } finally {
    target.dispose();
    geometry.dispose();
    mask.dispose();
    for (const plane of planes) plane.material.dispose();
    for (const material of materials) material.dispose();
  }
}

const result = (pick: SpatialPick) =>
  pick.kind === "hit" ? pick.entity : pick.kind === "unavailable" ? pick.reason : pick.kind;

async function coverage() {
  const s = await makeApp(128, 64, { graphics3D: true, dpr: 2 });
  const { world, render, assets } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 5 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2 });
    function plane(x: number, z: number) {
      const e = world.spawn();
      addTransform3D(world, e, { x, z });
      world.add(e, Primitive3D, { kind: "plane" });
      world.add(e, Surface3D, { kind: "basic", color: 0x229933 });
      return e;
    }
    const rear = plane(0, 0);
    const twin = plane(-1.25, 0);
    const mask = plane(0, 1);
    world.set(mask, Surface3D, {
      texture: assets.texture("frame"),
      alphaMode: "mask",
      opacity: 0.5,
      color: 0xff0000,
    });
    const front = plane(0.75, 2);
    world.set(front, Surface3D, { alphaMode: "blend", opacity: 0.2, color: 0x0000ff });
    const tie = plane(0.75, 2);
    world.set(tie, Surface3D, { alphaMode: "blend", opacity: 0.1, color: 0xff00ff });
    await Effect.runPromise(assets.whenLoaded());
    s.frame();
    const { spatial } = render;
    const view = render.views[0]!;
    if (spatial.kind !== "rendered" || view.kind !== "3d") throw new Error("missing rendered view");
    const before = (await s.pixels()).all();
    const pick = async (x: number) => result(await spatial.pick(view, x, 32));
    const values = [];
    for (const x of [64, 51, 77, 24, 120, 128]) values.push(await pick(x));
    const expected = [rear, mask, tie, twin, "miss", "miss"];
    check(
      "hole, mask at the alpha cutoff, transparent tie, batched twin and half-open viewport",
      values.every((v, i) => v === expected[i]),
      { values, expected },
    );
    const after = (await s.pixels()).all();
    check(
      "ID draws leave the displayed colors intact",
      before.every((v, i) => v === after[i]),
      values,
    );
    const pending = pick(51);
    const latest = pick(64);
    const raced = await Promise.all([pending, latest]);
    check("a newer click wins", raced[0] === "stale" && raced[1] === rear, raced);
    const burst = await Promise.all(Array.from({ length: 64 }, (_, i) => pick(i === 63 ? 64 : 51)));
    check(
      "only the latest of 64 rapid picks returns an entity",
      burst.slice(0, -1).every((value) => value === "stale") && burst.at(-1) === rear,
      burst,
    );
    const past = pick(51);
    s.app.notifyTimelineSeek(-1);
    const stale = await past;
    const missing = await spatial.pick(view, 51, 32);
    check(
      "a seek invalidates queued reads and the displayed view",
      stale === "stale" && missing.kind === "unavailable",
      [stale, missing.kind],
    );
    s.frame();
    const orphan = pick(64);
    world.destroyImmediate(rear);
    const replacement = plane(0, 0);
    const removed = await orphan;
    check("slot reuse cannot inherit a hit", removed === "stale", { removed, replacement });
    world.remove(mask, Primitive3D);
    world.remove(mask, Surface3D);
    world.add(mask, Billboard3D, { texture: assets.texture("frame") });
    s.frame();
    const billboard = [await pick(64), await pick(51)];
    check(
      "billboard holes expose the mesh behind",
      billboard[0] === replacement && billboard[1] === mask,
      billboard,
    );
    const snapshot = world.snapshot();
    const restoring = pick(51);
    world.restore(snapshot);
    const restored = [await restoring, await pick(51)];
    check(
      "a direct World restore retires even identical entity IDs",
      restored.every((r) => r === "stale"),
      restored,
    );
    s.frame();
    const oldBranch = pick(51);
    s.app.advanceTimelineEpoch();
    const branched = [await oldBranch, await pick(51)];
    check(
      "an epoch change retires the prior display and pending hits",
      branched.every((r) => r === "stale"),
      branched,
    );
  } finally {
    s.dispose();
  }
}

async function frozenModelMask() {
  // A full-screen triangle covers 2 x 16 texels per pixel. An isotropic mip
  // averages the eight-texel alpha stripes below the mask threshold.
  const vertices = new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0, 0, 0, 1, 0, 0, 8]);
  // Match the web platform's image decode. Distinct green and blue channels expose a
  // WebKit upload that would turn yellow into white without affecting mask coverage.
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 256;
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#ff0";
  for (let x = 0; x < 256; x += 16) context.fillRect(x, 0, 8, 256);
  const source = new Image();
  source.src = canvas.toDataURL();
  await source.decode();
  const path = "mask.glb";
  const model: ModelDescriptor3D = {
    version: 1,
    bufferBytes: vertices.byteLength,
    decodedBufferBytes: vertices.byteLength,
    scenes: ["Main"],
    defaultScene: "Main",
    nodeNames: ["Actor"],
    materials: ["Mask"],
    clips: [],
    bounds: null,
    imageBytes: 256 * 256 * 4,
    resources: ["0.bin", "1.png"].map((uri) => ({ uri, path: path + ".parts/abcdef/" + uri })),
    gltf: {
      asset: { version: "2.0" },
      extensionsUsed: ["KHR_materials_unlit"],
      scenes: [{ name: "Main", nodes: [0] }],
      nodes: [{ name: "Actor", mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }] }],
      materials: [
        {
          name: "Mask",
          alphaMode: "MASK",
          alphaCutoff: 0.75,
          extensions: { KHR_materials_unlit: {} },
          pbrMetallicRoughness: { baseColorTexture: { index: 0 } },
        },
      ],
      textures: [{ source: 0 }],
      images: [{ uri: "1.png" }],
      accessors: [
        {
          componentType: 5126,
          type: "VEC3",
          count: 3,
          bufferView: 0,
          min: [-1, -1, 0],
          max: [3, 3, 0],
        },
        { componentType: 5126, type: "VEC2", count: 3, bufferView: 0, byteOffset: 36 },
      ],
      bufferViews: [{ buffer: 0, byteLength: vertices.byteLength }],
      buffers: [{ uri: "0.bin", byteLength: vertices.byteLength }],
    },
  };
  const s = await makeApp(64, 64, {
    graphics3D: true,
    platform: {
      loadImage: () => Effect.succeed({ width: 256, height: 256, source }),
      fetchText: () => Effect.succeed(JSON.stringify(model)),
      fetchBytes: () => Effect.succeed(new Uint8Array(vertices.buffer)),
    },
  });
  const { world, assets, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = () => {
      const id = world.spawn();
      addTransform3D(world, id, { z: 3 });
      world.add(id, Camera3D, { projection: "orthographic", height: 2, clearColor: 0 });
      return id;
    };
    camera();
    const texture = targetTexture(assets, "frozen-model");
    world.add(camera(), RenderTarget2D, { texture, width: 64, height: 64, everyFrames: 0 });
    const actor = world.spawn();
    addTransform3D(world, actor);
    world.add(actor, Model3D, { source: assets.asset("model3d", path) });
    await Effect.runPromise(assets.whenLoaded());
    const { spatial } = render;
    if (spatial.kind !== "rendered") throw new Error("missing rendered service");
    const samples = [];
    for (const override of [true, false]) {
      if (override)
        world.add(actor, SurfaceOverride3D, { fields: SurfaceField.Tint, tint: 0xff0000 });
      else world.remove(actor, SurfaceOverride3D);
      for (const tier of ["high", "low", "high"] as const) {
        render.setQuality(tier);
        s.frame();
        const held = render.displayedTarget(texture);
        const live = render.displayedViews[0];
        if (held?.kind !== "3d" || live?.kind !== "3d") throw new Error("missing mask views");
        const pixels = (await s.pixels()).all();
        const offset = (32 * 64 + 17) * 4;
        samples.push({
          tier,
          override,
          visible: pixels[offset]! > 127 ? actor : "miss",
          green: pixels[offset + 1]!,
          blue: pixels[offset + 2]!,
          live: result(await spatial.pick(live, 17, 32)),
          frozen: result(await spatial.pick(held, 17, 32)),
        });
      }
    }
    const filtered = gpuCaps(s.pixi.renderer()!, "web").maxAnisotropy > 1;
    check(
      "glTF keeps the distinct green and blue channels of a decoded image",
      samples.every(({ blue }) => blue === 0) &&
        (!filtered || samples.some(({ override, green }) => !override && green > 127)),
      samples,
    );
    const initial = filtered ? actor : "miss";
    check(
      "a frozen glTF mask keeps its displayed coverage through live quality changes",
      samples.every(
        ({ live, visible, frozen, tier, override, green }) =>
          live === visible &&
          frozen === initial &&
          (tier === "low" ? visible === "miss" : visible === initial) &&
          green > 127 === (!override && visible === actor),
      ),
      samples,
    );
  } finally {
    s.dispose();
  }
}

async function portrait() {
  const s = await makeApp(128, 64, { graphics3D: true });
  const { world, render, assets } = s;
  try {
    world.remove(s.camera, Camera2D);
    const texture = targetTexture(assets, "held");
    const camera = () => {
      const e = world.spawn();
      addTransform3D(world, e, { z: 3 });
      world.add(e, Camera3D, { projection: "orthographic", height: 2 });
      return e;
    };
    camera();
    const target = camera();
    world.add(target, RenderTarget2D, {
      texture,
      width: 128,
      height: 64,
      everyFrames: 4,
      clearAlpha: 0,
    });
    const actor = world.spawn();
    addTransform3D(world, actor, { x: -1 });
    world.add(actor, Primitive3D, { kind: "box" });
    world.add(actor, Surface3D, { kind: "basic" });
    await Effect.runPromise(assets.whenLoaded());
    const { spatial } = render;
    if (spatial.kind !== "rendered") throw new Error("missing rendered service");
    const compare = async (label: string, expected: number | "miss") => {
      const live = render.views[0]!;
      const held = render.targetViews[0]!.view;
      if (live.kind !== "3d" || held.kind !== "3d") throw new Error("missing 3D camera");
      const [a, b] = await Promise.all([spatial.pick(live, 96, 32), spatial.pick(held, 32, 32)]);
      check(label, result(a) === actor && result(b) === expected, [result(a), result(b), expected]);
    };
    render.requestFrameDiagnostic();
    s.frame();
    const initial = summarizeRenderDiagnostic(render.consumeFrameDiagnostic()!);
    world.set(actor, Transform3D, { x: 1 });
    s.frame();
    s.frame();
    render.requestFrameDiagnostic();
    s.frame();
    const periodic = render.consumeFrameDiagnostic()!;
    await compare("the last held pose coexists with the live one", actor);
    s.frame();
    await compare("the fourth frame refreshes the portrait", "miss");
    world.set(target, RenderTarget2D, { everyFrames: 0 });
    world.set(actor, Transform3D, { x: -1 });
    s.frame();
    s.frame();
    const read = async () => {
      const view = render.targetViews[0]!.view;
      if (view.kind !== "3d") throw new Error("missing portrait");
      return result(await spatial.pick(view, view.viewport.width / 2 - 32, 32));
    };
    const frozen = await read();
    render.requestFrameDiagnostic();
    s.frame();
    const diagnostic = render.consumeFrameDiagnostic()!;
    const work = diagnostic.spatial?.views;
    const bytes = periodic.spatial!.targetBytes;
    const views = periodic.resources!.views;
    // Each view owns scene color, depth and a single display attachment shared with Pixi.
    const expectedBytes = views.reduce((sum, view) => sum + 128 * 64 * (view.hdr ? 16 : 12), 0);
    const summary = summarizeRenderDiagnostic(periodic);
    const { spatial: spatialWork, ...planar } = periodic;
    check(
      "periodic portraits keep both sets of attachments between refreshes",
      views.length === 2 &&
        views.every((view) => view.samples === 1 && view.depthBytes === 128 * 64 * 4) &&
        bytes === expectedBytes &&
        initial.totalTargetBytes === summary.totalTargetBytes &&
        summary.totalTargetBytes === bytes + 128 * 64 * 4 &&
        summary.totalTargetBytes - summarizeRenderDiagnostic(planar).totalTargetBytes === bytes,
      {
        initial: initial.totalTargetBytes,
        held: summary.totalTargetBytes,
        expectedBytes,
        spatialWork,
      },
    );
    const costs = diagnostic.resources!.views;
    check(
      "freezing the portrait retires only its scratch and keeps the named output",
      costs.find((row) => row.view.destination === texture)?.intermediateBytes === 0 &&
        diagnostic.spatial!.targetBytes * 2 === bytes &&
        summarizeRenderDiagnostic(diagnostic).totalTargetBytes === bytes / 2 + 128 * 64 * 4,
      costs,
    );
    check(
      "a held portrait has no draws and the live camera reports its own work",
      work?.length === 2 &&
        work[0]!.target === texture &&
        !work[0]!.refreshed &&
        work[0]!.draws === 0 &&
        work[1]!.refreshed &&
        work[1]!.draws > 0,
      work,
    );
    world.set(target, RenderTarget2D, { width: 144 });
    s.frame();
    const resized = await read();
    check("resize refreshes a frozen portrait", frozen === "miss" && resized === actor, [
      frozen,
      resized,
    ]);
    world.set(actor, Primitive3D, { kind: "sphere" });
    s.frame();
    const held = render.targetViews[0]!.view;
    const live = render.views[0]!;
    if (held.kind !== "3d" || live.kind !== "3d") throw new Error("missing geometry views");
    const corner = [
      result(await spatial.pick(held, 54, 46)),
      result(await spatial.pick(live, 46, 46)),
    ];
    check(
      "a frozen box keeps its corners after the live mesh becomes a sphere",
      corner[0] === actor && corner[1] === "miss",
      corner,
    );
    world.restore(world.snapshot());
    const interrupted = await Effect.runPromiseExit(render.screenshot());
    s.frame();
    const refreshed = result(await spatial.pick(held, 54, 46));
    const recovered = await Effect.runPromiseExit(render.screenshot());
    check(
      "a same-step restore invalidates capture and redraws even a frozen portrait",
      interrupted._tag === "Failure" && refreshed === "miss" && recovered._tag === "Success",
      [interrupted._tag, refreshed, recovered._tag],
    );
    world.set(actor, Transform3D, { x: 1 });
    s.frame();
    world.remove(target, RenderTarget2D);
    const replacement = camera();
    const subject = world.spawn();
    addTransform3D(world, subject);
    world.add(replacement, CameraRig3D, { mode: "orbit", subject, distance: 3 });
    world.add(replacement, RenderTarget2D, {
      texture,
      width: 144,
      height: 64,
      everyFrames: 0,
      clearAlpha: 0,
    });
    s.frame();
    const changed = await read();
    check("a new producer cannot reuse a frozen sample", changed === "miss", changed);
    const shown = render.displayedTarget(texture);
    if (shown?.kind !== "3d") throw new Error("missing rig sample");
    world.set(subject, Transform3D, { x: 2 });
    s.app.get(LocalCamera).orbit(replacement, { destination: texture, yaw: Math.PI / 2 });
    s.frame();
    s.frame();
    const projected = project3D(shown, { x: 1, y: 0, z: 0 });
    if (projected.kind !== "visible") throw new Error("held actor clipped");
    const ray = screenRay3D(shown, projected.x, projected.y);
    const captured = await Effect.runPromise(render.screenshot());
    const picked = result(await spatial.pick(shown, projected.x, projected.y));
    check(
      "capture, projection, ray and pick share the frozen rig sample",
      captured.startsWith("data:image/png") &&
        render.displayedTarget(texture) === shown &&
        projected.x === 104 &&
        ray?.origin.x === 1 &&
        picked === actor,
      { projected, ray, picked },
    );
    world.set(replacement, RenderTarget2D, { everyFrames: 1 });
    s.frame();
    const updated = render.displayedTarget(texture);
    if (updated?.kind !== "3d") throw new Error("missing refreshed rig");
    check(
      "the next pass consumes the held orbit once and samples the moving subject",
      Math.abs(updated.pose.m03 - 5) < 1e-6 &&
        Math.abs(updated.pose.m23) < 1e-6 &&
        result(await spatial.pick(updated, 72, 32)) === actor,
      updated.pose,
    );
  } finally {
    s.dispose();
  }
}

async function frozenOnly() {
  const exposure = { minEv: -3, maxEv: 2, speedUp: 3, speedDown: 3, snap: true };
  let metering = false;
  const s = await makeApp(64, 64, {
    graphics3D: true,
    autoExposure: () => metering && exposure,
  });
  const { world, render, assets } = s;
  const scratch = new Set<number>();
  let allocations = 0;
  const stop = render.traceResources(({ kind, owner, id }) => {
    if (!owner.startsWith("spatial.view.")) return;
    if (kind === "create") {
      scratch.add(id);
      allocations++;
    } else if (kind === "release" || kind === "loss") scratch.delete(id);
  });
  try {
    render.setQuality("high");
    const { spatial } = render;
    if (spatial.kind !== "rendered") throw new Error("missing rendered service");
    const actor = world.spawn();
    addTransform3D(world, actor);
    world.add(actor, Primitive3D, { kind: "box" });
    world.add(actor, Surface3D, { kind: "basic", color: 0xff0000 });
    let visits = 0;
    render.setEntityVisibilityFilter!((entity) => {
      if (entity === actor) visits++;
      return true;
    });
    s.frame();
    check("a planar frame skips the spatial drawable query", visits === 0, visits);
    const texture = targetTexture(assets, "only");
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 3 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2 });
    world.add(camera, RenderTarget2D, {
      texture,
      width: 64,
      height: 64,
      samples: 4,
      everyFrames: 3,
    });
    s.sprite("target:only", 32, 32, 64, 64);
    await Effect.runPromise(assets.whenLoaded());
    visits = 0;
    s.frame();
    const first = render.displayedTarget(texture);
    const count = allocations;
    s.frame();
    s.frame();
    const periodic = render.displayedTarget(texture);
    s.frame();
    const shown = render.displayedTarget(texture);
    if (shown?.kind !== "3d") throw new Error("missing displayed portrait");
    check(
      "only due frames visit the box and the next periodic draw reuses its attachments",
      visits === 2 &&
        first === periodic &&
        shown !== first &&
        count === 2 &&
        allocations === count &&
        scratch.size === count,
      { visits, count, allocations, live: scratch.size },
    );
    const initial = await s.pixels("display");
    const reading = spatial.pick(shown, 32, 32);
    world.setField(camera, RenderTarget2D, "everyFrames", 0);
    world.setField(actor, Transform3D, "x", 5);
    visits = 0;
    render.requestFrameDiagnostic();
    s.frame();
    const held = render
      .consumeFrameDiagnostic()!
      .resources!.views.find((row) => row.view.destination === texture)!;
    const frozen = await s.pixels("display");
    const picked = [result(await reading), result(await spatial.pick(shown, 32, 32))];
    check(
      "a frozen 4x portrait retains its pixels, sample count and independent picks with no scratch",
      visits === 0 &&
        !scratch.size &&
        allocations === count &&
        held.hdr &&
        held.samples === 4 &&
        held.passes === 0 &&
        held.intermediateBytes === 0 &&
        held.depthBytes === 0 &&
        render.displayedTarget(texture) === shown &&
        initial.at(32, 32)[0]! > 240 &&
        initial.png === frozen.png &&
        picked.every((id) => id === actor),
      { visits, picked, held, allocations, live: scratch.size, center: frozen.at(32, 32) },
    );
    world.setField(camera, RenderTarget2D, "everyFrames", 1);
    s.frame();
    const resumed = render.displayedTarget(texture);
    check(
      "resuming a frozen producer redraws the current transform with one new attachment set",
      visits === 1 &&
        allocations === 2 * count &&
        scratch.size === count &&
        resumed?.kind === "3d" &&
        resumed !== shown &&
        result(await spatial.pick(resumed, 32, 32)) === "miss",
      { visits, allocations, live: scratch.size },
    );
    world.setField(actor, Transform3D, "x", 0);
    render.requestFrameDiagnostic(undefined, {
      pixel: { camera, world: "game", target: texture, x: 32, y: 32 },
    });
    s.frame();
    const inspection = render.consumeFrameDiagnostic()!;
    world.setField(camera, RenderTarget2D, "everyFrames", 0);
    s.frame();
    const retained = scratch.size;
    await settleSpatialLighting(inspection);
    const pixel = inspection.spatial!.views[0]!.lighting!.pixel;
    s.frame();
    check(
      "an outstanding lighting read delays scratch retirement until its last reader finishes",
      retained === count && !scratch.size && pixel?.status === "measured" && pixel.color[0] === 1,
      { retained, live: scratch.size, pixel },
    );
    metering = true;
    world.setField(actor, Primitive3D, "visible", false);
    world.setField(camera, Camera3D, "clearColor", 0x404040);
    world.setField(camera, RenderTarget2D, "everyFrames", 1);
    const center = async () => {
      s.frame();
      return (await s.pixels("display")).at(32, 32)[0]!;
    };
    const metered = await center();
    exposure.snap = false;
    world.setField(camera, RenderTarget2D, "everyFrames", 0);
    world.setField(camera, Camera3D, "clearColor", 0x808080);
    const paused = await center();
    world.setField(camera, RenderTarget2D, "everyFrames", 1);
    const adapted = await center();
    check(
      "a zero-time refresh resumes the retained exposure instead of metering a new first frame",
      Math.abs(metered - 118) <= 2 && paused === metered && adapted > 220,
      { metered, paused, adapted },
    );
  } finally {
    stop();
    s.dispose();
  }
}

async function frozenMask() {
  const s = await makeApp(64, 64, { graphics3D: true });
  const { world, render, assets } = s;
  try {
    const mask = targetTexture(assets, "mask");
    world.set(s.camera, Camera2D, { order: -2, layerMask: 4 });
    world.add(s.camera, RenderTarget2D, { texture: mask, width: 64, height: 64, clearAlpha: 0 });
    const shape = s.sprite("white", 32, 32, 64, 64, 2);
    const camera = () => {
      const e = world.spawn();
      addTransform3D(world, e, { z: 3 });
      world.add(e, Camera3D, { projection: "orthographic", height: 1, layerMask: 1 });
      return e;
    };
    const portrait = camera();
    world.add(portrait, RenderTarget2D, {
      texture: targetTexture(assets, "portrait"),
      width: 64,
      height: 64,
      everyFrames: 0,
    });
    camera();
    const actor = world.spawn();
    addTransform3D(world, actor, {});
    world.add(actor, Primitive3D, { kind: "plane" });
    world.add(actor, Surface3D, { kind: "basic", texture: mask, alphaMode: "mask" });
    await Effect.runPromise(assets.whenLoaded());
    s.frame();
    world.destroyImmediate(shape);
    s.frame();
    const frozen = render.targetViews.find((t) => t.view.camera === portrait)!.view;
    const live = render.views[0]!;
    const { spatial } = render;
    if (frozen.kind !== "3d" || live.kind !== "3d" || spatial.kind !== "rendered")
      throw new Error("missing mask views");
    const hits = [
      result(await spatial.pick(frozen, 32, 32)),
      result(await spatial.pick(live, 32, 32)),
    ];
    check(
      "a frozen mask retains the old pixels after its input is cleared",
      hits[0] === actor && hits[1] === "miss",
      hits,
    );
  } finally {
    s.dispose();
  }
}

async function blendedRuns() {
  const s = await makeApp(128, 64, { graphics3D: true });
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    const cameras = [];
    for (const reverse of [false, true]) {
      const camera = world.spawn();
      cameras.push(camera);
      addTransform3D(world, camera, reverse ? { z: -4, qy: 1, qw: 0 } : { z: 4 });
      world.add(camera, Camera3D, {
        projection: "orthographic",
        height: 2,
        viewportWidth: 0.5,
        viewportX: reverse ? 0.5 : 0,
      });
    }
    const ids = Array.from({ length: 98 }, (_, i) => {
      const id = world.spawn();
      addTransform3D(world, id, { z: (i - 49) * 0.04, scaleX: i === 49 ? -1 : 1 });
      world.add(id, Primitive3D, { kind: "plane" });
      world.add(id, Surface3D, {
        kind: "basic",
        side: "double",
        alphaMode: "blend",
        opacity: i === 97 ? 0 : 0.2,
        color: Math.floor(i / 2) % 2 ? 0xff6300 : 0x2060ff,
      });
      return id;
    });
    const { spatial } = render;
    if (spatial.kind !== "rendered") throw new Error("missing spatial renderer");
    const sample = async () => {
      render.requestFrameDiagnostic();
      s.frame();
      const info = render.consumeFrameDiagnostic()!.spatial!;
      const pixels = (await s.pixels()).all();
      const hits = [];
      for (const view of render.views) {
        if (view.kind !== "3d") throw new Error("expected spatial view");
        hits.push(result(await spatial.pick(view, view.viewport.x + 32, 32)));
      }
      return { hits, pixels, info };
    };
    const grouped = await sample();
    world.setField(cameras[0]!, Camera3D, "order", 1);
    const reversed = await sample();
    check(
      "reversing camera submission preserves both visible runs and picks",
      reversed.pixels.every((v, i) => v === grouped.pixels[i]) &&
        reversed.hits[0] === grouped.hits[1] &&
        reversed.hits[1] === grouped.hits[0],
      reversed.hits,
    );
    world.setField(cameras[0]!, Camera3D, "order", 0);
    // Alternate layers to force separate submission while keeping both layers visible.
    for (const [index, id] of ids.entries()) world.setField(id, Primitive3D, "layer", index % 2);
    const reference = await sample();
    check(
      "98 blended planes skip a transparent front instance and preserve reflected winding",
      grouped.info.instances > 0 &&
        reference.info.instances === 0 &&
        grouped.info.views.every((view) =>
          view.batches?.some((batch) => batch.fallback?.includes("reflected")),
        ) &&
        grouped.hits[0] === ids.at(-2) &&
        grouped.hits[1] === ids[0] &&
        grouped.hits.every((id, i) => id === reference.hits[i]) &&
        grouped.pixels.every((v, i) => v === reference.pixels[i]),
      { hits: grouped.hits, reference: reference.hits, instances: grouped.info.instances },
    );
  } finally {
    s.dispose();
  }
}

declare const TEST_SHUTTER: SurfaceProgram;
declare const TEST_UNLIT_SHUTTER: SurfaceProgram;
declare const TEST_PERFORATED: SurfaceProgram;

async function batchBehindShutter() {
  const s = await makeApp(240, 160, { graphics3D: true, aa: "off" });
  const { world, render, assets } = s;
  try {
    world.remove(s.camera, Camera2D);
    const eye = () => {
      const id = world.spawn();
      addTransform3D(world, id, { z: 5 });
      world.add(id, Camera3D, { projection: "orthographic", height: 2, clearColor: 0 });
      return id;
    };
    eye();
    const target = targetTexture(assets, "shutter");
    world.add(eye(), RenderTarget2D, { texture: target, width: 240, height: 160, everyFrames: 0 });
    const light = world.spawn();
    addTransform3D(world, light);
    world.add(light, Light3D, { kind: "ambient", intensity: 4 });
    const cards = Array.from({ length: 500 }, (_, i) => {
      const id = world.spawn();
      addTransform3D(world, id, {
        x: ((i % 25) - 11.5) / 10,
        y: (10 - Math.floor(i / 25)) * 0.09,
        scaleX: 0.08,
        scaleY: 0.08,
      });
      world.add(id, Primitive3D, { kind: "plane" });
      world.add(id, Surface3D, {
        kind: "basic",
        color: 0x00ff00,
        alphaMode: "mask",
        opacity: i === 498 ? 0.25 : 1,
      });
      return id;
    });
    const panel = world.spawn();
    addTransform3D(world, panel, { z: 1 });
    world.add(panel, Primitive3D, { kind: "plane" });
    world.add(panel, Surface3D, { color: 0xff0000, alphaCutoff: 0.25 });
    world.flush();
    await Effect.runPromise(assets.whenLoaded());
    const { spatial } = render;
    if (spatial.kind !== "rendered") throw new Error("missing spatial renderer");
    const programs = [TEST_SHUTTER, TEST_UNLIT_SHUTTER, TEST_PERFORATED];
    for (const shader of programs) {
      const masked = "gap" in shader.uniforms;
      world.set(panel, Surface3D, {
        shader: surfaceHandle(shader),
        alphaMode: masked ? "mask" : "opaque",
      });
      const binding = spatial.bindUniforms({ world: "game", entity: panel }, shader);
      binding.commit({ uniforms: masked ? { gap: 0.22 } : {} });
      if (shader === programs[0]) for (let frame = 0; frame < 120; frame++) s.frame();
      render.requestFrameDiagnostic();
      s.frame();
      const info = render.consumeFrameDiagnostic()!.spatial!;
      const live = render.displayedViews[0];
      const held = render.displayedTarget(target);
      if (live?.kind !== "3d" || held?.kind !== "3d") throw new Error("missing shutter views");
      const pixels = (await s.pixels()).all();
      const hole = (80 * 240 + 132) * 4;
      const solid = (52 * 240 + 132) * 4;
      if (masked) binding.commit({ uniforms: { gap: 0 } });
      const values = [];
      for (const [x, y] of [
        [132, 80],
        [132, 52],
        [220, 145],
        [212, 145],
      ] as const)
        values.push(result(await spatial.pick(live, x, y)));
      const expected = [cards[263], panel, cards[499], "miss"];
      s.frame();
      const frozen = result(await spatial.pick(held, 132, 80));
      const refreshed = result(await spatial.pick(live, 132, 80));
      check(
        shader.sourceFile + " preserves the displayed aperture and IDs within a 500-instance batch",
        info.views.some((v) =>
          v.batches?.some((batch) => batch.instances === 500 && batch.draws === 1),
        ) &&
          pixels[hole + 1]! > 127 &&
          pixels[solid]! > 127 &&
          values.every((v, i) => v === expected[i]) &&
          frozen === cards[263] &&
          refreshed === (masked ? panel : cards[263]),
        {
          values,
          expected,
          frozen,
          refreshed,
          instances: info.instances,
          hole: pixels[hole + 1],
          solid: pixels[solid],
        },
      );
    }
  } finally {
    s.dispose();
  }
}

async function hashedCards() {
  const s = await makeApp(128, 64, { graphics3D: true, aa: "off" });
  const { world, render } = s;
  try {
    render.setQuality("high");
    world.remove(s.camera, Camera2D);
    const cameras = [false, true].map((reverse) => {
      const eye = world.spawn();
      addTransform3D(world, eye, reverse ? { z: -4, qy: 1, qw: 0 } : { z: 4 });
      world.add(eye, Camera3D, {
        projection: "orthographic",
        height: 2,
        viewportWidth: 0.5,
        viewportX: reverse ? 0.5 : 0,
      });
      return eye;
    });
    const white = s.assets.texture("white");
    await Effect.runPromise(s.assets.whenLoaded());
    const cards = [-1, 1].map((side) => {
      const id = world.spawn();
      addTransform3D(world, id, { x: side * 0.08, qy: side * Math.sin(0.24), qw: Math.cos(0.24) });
      world.add(id, Primitive3D, { kind: "plane", castShadow: true });
      world.add(id, Surface3D, {
        kind: "basic",
        side: "double",
        alphaMode: "hash",
        texture: white,
        opacity: 0.5,
        color: side < 0 ? 0xff0000 : 0x00ff00,
      });
      return id;
    });
    const sun = world.spawn();
    addTransform3D(world, sun);
    world.add(sun, Light3D, { kind: "directional", castShadow: true, intensity: 3 });
    const { spatial } = render;
    if (spatial.kind !== "rendered") throw new Error("missing spatial renderer");
    for (const height of [2, 4]) {
      for (const eye of cameras) world.setField(eye, Camera3D, "height", height);
      render.requestFrameDiagnostic();
      s.frame();
      const info = render.consumeFrameDiagnostic()!.spatial!;
      const pixels = (await s.pixels()).all();
      let covered = 0,
        missed = 0;
      const errors = [];
      for (const view of render.views) {
        if (view.kind !== "3d") throw new Error("missing spatial view");
        for (let i = -6; i <= 6; i++) {
          const x = view.viewport.x + 32 + i,
            y = 31;
          const at = (y * 128 + x) * 4;
          const expected = pixels[at]! > 127 ? cards[0] : pixels[at + 1]! > 127 ? cards[1] : "miss";
          const pick = result(await spatial.pick(view, x, y));
          if (expected === "miss") missed++;
          else covered++;
          if (pick !== expected) errors.push({ x, y, expected, pick });
        }
      }
      check(
        "opposing hashed cards write depth and pick only the displayed fragments at height " +
          height,
        !errors.length && covered > 0 && missed > 0 && info.instances > 0,
        { errors, covered, missed, instances: info.instances },
      );
    }
  } finally {
    s.dispose();
  }
}

async function displayedRange() {
  const scope = Scope.makeUnsafe();
  const { input } = headlessForTests({ viewport: { width: 128, height: 96 } }, scope);
  const actions = defineActions(
    { click: button({ pointerButtons: ["primary"] }) },
    { worldPointer3D: true },
  );
  const s = await makeApp(128, 96, {
    graphics3D: true,
    aa: "off",
    plugins: [inputPlugin(actions, input)],
  });
  const { app, world, render } = s;
  const { spatial } = render;
  try {
    if (spatial.kind !== "rendered") throw new Error("missing spatial renderer");
    world.remove(s.camera, Camera2D);
    const eye = world.spawn();
    addTransform3D(world, eye);
    world.add(eye, Camera3D, { fovY: Math.PI / 2, near: 0.5 });
    const panel = world.spawn();
    const center = { x: 2, y: 0, z: -4 };
    addTransform3D(world, panel, center);
    world.add(panel, Primitive3D, { kind: "plane" });
    world.add(panel, Surface3D, { kind: "basic", color: 0x00ff00 });
    const lens = app.get(LocalCamera);
    const range = (far: number) =>
      lens.setRange3D(eye, {
        far,
        horizonStart: far - 1,
        horizonEnd: far,
        shadowFadeStart: far - 1,
        shadowDistance: far,
        shadowStrength: 1,
      });
    const record = () => {
      input.emit({ type: "pointermove", id: 1, pointerType: "mouse", x: 88, y: 48, buttons: 0 });
      app.step();
      const bytes = playerInput(app, actions, 0).slice();
      const pointer = readInputBlock(actions, bytes).pointer.worldPointer3D();
      if (pointer.kind !== "ray") throw new Error("missing recorded ray: " + pointer.kind);
      return pointer.ray;
    };
    range(8);
    s.frame();
    const first = render.displayedViews[0]!;
    if (first.kind !== "3d") throw new Error("missing initial range");
    const projection = project3D(first, center);
    const ray = screenRay3D(first, 88, 48)!;
    const pixel = (await s.pixels()).at(88, 48);
    // The next simulation step still samples the visible picture.
    range(3);
    const previous = record();
    const change = result(await spatial.pick(first, 88, 48));
    check(
      "a pending far-plane change keeps the displayed off-axis ray, depth, color and ID",
      projection.kind === "visible" &&
        projection.depth === 4 &&
        Math.abs(projection.x - 88) < 1e-6 &&
        Math.abs(ray.near * -ray.direction.z - 0.5) < 1e-6 &&
        Math.abs(ray.far * -ray.direction.z - 8) < 1e-6 &&
        previous.far === Math.fround(ray.far) &&
        previous.near === Math.fround(ray.near) &&
        previous.direction.x === Math.fround(ray.direction.x) &&
        change === panel &&
        pixel[1] === 255,
      { projection, ray, previous, pixel, change },
    );
    app.frame(0);
    const next = render.displayedViews[0]!;
    if (next.kind !== "3d") throw new Error("missing clipped range");
    const clipped = (await s.pixels()).at(88, 48);
    const current = record();
    const hit = result(await spatial.pick(next, 88, 48));
    check(
      "the refreshed color, pick and recorded ray clip together at the new forward depth",
      project3D(next, center).kind === "clipped" &&
        clipped[1] === 0 &&
        hit === "miss" &&
        next.projection.far === 3 &&
        next.range?.shadowDistance === 3 &&
        next.range.horizonEnd === 3 &&
        Math.abs(current.far * -current.direction.z - 3) < 1e-6 &&
        current.near === previous.near,
      { clipped, hit, current, range: next.range },
    );
  } finally {
    s.dispose();
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
}

async function closing() {
  const s = await makeApp(64, 64, { graphics3D: true });
  const { world, render } = s;
  world.remove(s.camera, Camera2D);
  const camera = world.spawn();
  addTransform3D(world, camera, { z: 3 });
  world.add(camera, Camera3D);
  s.frame();
  const view = render.views[0]!;
  const { spatial } = render;
  if (spatial.kind !== "rendered" || view.kind !== "3d") throw new Error("missing rendered view");
  const active = spatial.pick(view, 32, 32);
  const queued = spatial.pick(view, 32, 32);
  s.dispose();
  const values = await Promise.all([active, queued]);
  const after = await spatial.pick(view, 32, 32);
  check(
    "closing invalidates pending intents and releases the displayed sample",
    values.every((v) => v.kind === "stale") && after.kind === "unavailable",
    [...values, after],
  );
}

export const SPATIAL_PICK_SUITES = {
  "spatial-pick-range": displayedRange,
  "spatial-pick-batch": batchBehindShutter,
  "spatial-pick-hash": hashedCards,
  "spatial-pick-runs": blendedRuns,
  "spatial-pick-closing": closing,
  "spatial-pick-coverage": coverage,
  "spatial-pick-held-model": frozenModelMask,
  "spatial-pick-held": portrait,
  "spatial-pick-held-only": frozenOnly,
  "spatial-pick-mask": frozenMask,
};
