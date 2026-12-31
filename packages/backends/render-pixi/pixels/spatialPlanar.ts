import { Camera2D, Camera3D } from "@takten/camera";
import {
  Environment3D,
  PlanarReflection3D,
  Primitive3D,
  Silhouette3D,
  Surface3D,
} from "@takten/graphics3d";
import { RenderTarget2D, targetTexture } from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import {
  Mesh,
  MeshBasicMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  Plane,
  PlaneGeometry,
  Scene,
  Vector3,
  WebGLRenderer,
  WebGLRenderTarget,
} from "three";
import { reflectCamera } from "../src/three/planar";
import { measuredFrame } from "./gpuWork";
import { check, close, shots } from "./report";
import { BACKEND, makeApp } from "./scene";
import { capture, rgb } from "./spatialLighting";

// All three test hosts can expose reversed-Z. Exercise the fallback on a real standard-Z framebuffer too.
function standardDepth() {
  const renderer = new WebGLRenderer({ reversedDepthBuffer: false });
  const target = new WebGLRenderTarget(33, 33);
  const scene = new Scene();
  const card = new PlaneGeometry(4, 4);
  const red = new Mesh(card, new MeshBasicMaterial({ color: 0xff0000 }));
  const green = new Mesh(card, new MeshBasicMaterial({ color: 0x00ff00 }));
  scene.add(red, green);
  red.rotation.x = green.rotation.x = Math.PI / 2;
  red.position.set(0, 1, 0);
  green.position.set(0, -0.25, 0);
  try {
    renderer.setRenderTarget(target);
    for (const camera of [
      new PerspectiveCamera(60, 1, 0.1, 10),
      new OrthographicCamera(-1, 1, 1, -1, 0.1, 10),
    ]) {
      camera.position.set(0, 2, 2);
      camera.lookAt(0, 0, 0);
      camera.updateMatrixWorld();
      const accepted = reflectCamera(camera, new Plane(new Vector3(0, 1, 0)), 0);
      renderer.render(scene, camera);
      const pixel = new Uint8Array(4);
      renderer.readRenderTargetPixels(target, 16, 16, 1, 1, pixel);
      check(
        "standard-Z " + camera.type + " clips the nearer submerged card",
        accepted &&
          !camera.reversedDepth &&
          pixel[0] === 255 &&
          pixel[1] === 0 &&
          renderer.getContext().getError() === 0,
        [...pixel],
      );
      camera.dispose();
    }
  } finally {
    card.dispose();
    red.material.dispose();
    green.material.dispose();
    target.dispose();
    renderer.dispose();
  }
}

export async function spatialPlanar() {
  if (BACKEND === "webgl2") standardDepth();
  const s = await makeApp(128, 96, {
    graphics3D: true,
    aa: "off",
    antialias: true,
    deband: false,
  });
  const { world, render } = s;
  const live = new Map<number, number>();
  let creates = 0;
  let linearCreates = 0;
  const stop = render.traceResources(({ owner, kind, id, bytes }) => {
    if (owner === "spatial.view.linear" && kind === "create") linearCreates++;
    if (owner !== "spatial.view.planar") return;
    if (kind === "create") {
      creates++;
      live.set(id, bytes);
    } else if (kind === "release" || kind === "loss") live.delete(id);
  });
  try {
    render.setQuality("high");
    world.remove(s.camera, Camera2D);
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 4 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 3, clearColor: 0 });
    world.add(eye, Environment3D, { toneMapping: "linear" });
    const plane = (x: number, y: number, z: number, size: number) => {
      const id = world.spawn();
      addTransform3D(world, id, { x, y, z, scaleX: size, scaleY: size });
      world.add(id, Primitive3D, { kind: "plane" });
      return id;
    };
    const mirror = plane(0, 0, 0, 4);
    world.add(mirror, PlanarReflection3D);
    // At z=5 these single-sided panels lie behind the main eye. A nearer green plane
    // between the virtual eye and mirror would cover both without hardware clipping.
    const red = plane(-0.75, 0.5, 5, 0.8);
    const blue = plane(0.75, -0.5, 5, 0.8);
    const back = plane(0, 0, -0.25, 4);
    for (const [id, color] of [
      [red, 0xff0000],
      [blue, 0x0000ff],
      [back, 0x00ff00],
    ] as const) {
      world.set(id, Transform3D, { qy: 1, qw: 0 });
      world.add(id, Surface3D, { kind: "basic", color });
    }
    world.setField(blue, Primitive3D, "layer", 1);
    const measure = () => {
      render.requestFrameDiagnostic();
      s.frame();
      return render.consumeFrameDiagnostic()!.spatial!.views;
    };
    await Effect.runPromise(render.prepare());
    const request = render.requestFrameDiagnostic();
    s.frame();
    const displayed = s.pixels("display");
    const report = await measuredFrame(render, request);
    const first = report.spatial!.views[0]!;
    const image = await displayed;
    const timing = report.passes.find(
      (pass) => pass.gpuTimings?.planarReflection !== undefined,
    )?.gpuTimings;
    const caps = report.spatial!.caps!;
    check(
      caps.timestampQuery
        ? "the mirror pass reports its native GPU interval"
        : "the mirror pass reports unavailable GPU timestamps on this device",
      caps.timestampQuery
        ? timing?.planarReflection !== undefined
        : report.gpuUnavailable === "unsupported" && !timing,
      { timing, unavailable: report.gpuUnavailable },
    );
    shots["planar-overhead"] = image.png;
    const colors = [image.at(40, 32), image.at(88, 64), image.at(64, 48)];
    check(
      (caps.reversedZ ? "reversed-Z" : "standard-Z") +
        " clips hidden geometry and reflects both off-screen panels with correct orientation",
      close(colors, [
        [255, 0, 0],
        [0, 0, 255],
        [0, 0, 0],
      ]),
      colors,
    );
    const half = 64 * 48 * 12;
    check(
      "one half-resolution HDR mirror owns its color and depth, without an opaque copy",
      first.targetBytes?.planar === half &&
        first.captures === 0 &&
        live.size === 1 &&
        [...live.values()][0] === half,
      { first, live: [...live] },
    );
    const count = creates;
    world.setField(mirror, PlanarReflection3D, "layerMask", 1);
    measure();
    const mask = await s.pixels();
    check(
      "the mirror mask excludes blue and the held screenshot keeps the same allocation",
      close(
        [mask.at(40, 32), mask.at(88, 64)],
        [
          [255, 0, 0],
          [0, 0, 0],
        ],
      ) && creates === count,
      { colors: [mask.at(40, 32), mask.at(88, 64)], creates, count },
    );
    world.setField(mirror, PlanarReflection3D, "maxDistance", 2);
    const distant = measure()[0]!;
    check(
      "a distant mirror retires its capture",
      distant.targetBytes?.planar === 0 && !live.size,
      distant,
    );
    world.set(mirror, PlanarReflection3D, { maxDistance: 0, layerMask: 3, blur: 1 });
    const blurred = measure()[0]!;
    const blurredRed = (await s.pixels()).at(40, 32);
    check(
      "reflection roughness uses tracked HDR mip levels",
      blurred.targetBytes!.planar > half && blurredRed[0]! > 10 && blurredRed[0]! < 160,
      { blurredRed, bytes: blurred.targetBytes },
    );
    world.set(mirror, PlanarReflection3D, { blur: 0, resolutionScale: 0.25 });
    const smaller = measure()[0]!;
    check(
      "quarter resolution replaces the old mirror storage",
      smaller.targetBytes?.planar === half / 4 &&
        live.size === 1 &&
        [...live.values()][0] === half / 4,
      { smaller, live: [...live] },
    );
    const other = plane(1.5, 0, 0, 3);
    world.set(mirror, Transform3D, { x: -1.5, qy: Math.SQRT1_2, qw: Math.SQRT1_2 });
    world.set(other, Transform3D, { qy: -Math.SQRT1_2, qw: Math.SQRT1_2 });
    world.add(other, PlanarReflection3D, { priority: 8 });
    world.set(eye, Camera3D, { projection: "perspective", fovY: Math.PI / 2 });
    const high = measure()[0]!;
    check(
      "two facing mirrors use exactly two nonrecursive reflection targets",
      live.size === 2 && high.targetBytes?.planar === half * 1.25 && high.draws < 20,
      { high, live: [...live] },
    );
    render.setQuality("medium");
    const medium = measure()[0]!;
    check(
      "the higher-priority mirror wins on medium",
      live.size === 1 && medium.targetBytes?.planar === half,
      { medium, live: [...live] },
    );
    render.setQuality("low");
    const low = measure()[0]!;
    check(
      "low quality releases every mirror allocation",
      !live.size && low.targetBytes?.planar === 0,
      low,
    );

    render.setQuality("high");
    world.destroyImmediate(other);
    const up = { qx: -Math.SQRT1_2, qy: 0, qw: Math.SQRT1_2 };
    const down = { ...up, qx: Math.SQRT1_2 };
    world.set(mirror, Transform3D, { ...up, x: 0 });
    world.set(mirror, PlanarReflection3D, { resolutionScale: 0.5 });
    world.set(red, Transform3D, { ...down, y: 5, z: -0.5 });
    world.set(blue, Transform3D, { ...down, y: 5, z: 0.5 });
    world.set(back, Transform3D, { ...down, y: -0.25, z: 0 });
    world.set(eye, Transform3D, { ...up, y: 4, z: 0 });
    world.set(eye, Camera3D, { projection: "orthographic" });
    const target = world.spawn();
    addTransform3D(world, target, { ...up, y: 4 });
    world.add(target, Camera3D, { height: 3, projection: "orthographic", layerMask: 1 });
    const texture = targetTexture(s.assets, "floor");
    world.add(target, RenderTarget2D, { texture, width: 64, height: 48, everyFrames: 0 });
    await Effect.runPromise(s.assets.whenLoaded([texture]));
    const pair = measure();
    const floor = await s.pixels("display");
    shots["planar-ceiling"] = floor.png;
    check(
      "a horizontal mirror sees ceiling panels above the eye and clips the submerged plane",
      close([floor.at(40, 32), floor.at(88, 64), floor.at(64, 48)], colors),
      [floor.at(40, 32), floor.at(88, 64), floor.at(64, 48)],
    );
    check(
      "screen and target cameras own distinct mirror slots",
      live.size === 2 &&
        pair.find((row) => row.camera === target)?.targetBytes?.planar === half / 4 &&
        pair.find((row) => row.camera === eye)?.targetBytes?.planar === half &&
        [...live.values()].reduce((a, b) => a + b, 0) === half * 1.25,
      { pair, live: [...live] },
    );
    const allocated = creates;
    const held = measure();
    check(
      "the named view holds both its image and its mirror while the screen refreshes",
      held.some((row) => row.camera === target && !row.refreshed) && creates === allocated,
      held,
    );
    world.set(target, RenderTarget2D, { width: 86, height: 58 });
    const resized = measure();
    const namedBytes = 43 * 29 * 12;
    check(
      "resizing a held output replaces only its own reflection allocation",
      resized.some(
        (row) => row.camera === target && row.refreshed && row.targetBytes?.planar === namedBytes,
      ) &&
        live.size === 2 &&
        creates === allocated + 1 &&
        [...live.values()].includes(namedBytes),
      { resized, live: [...live], creates, allocated },
    );
    const marker = plane(1.5, 0.5, 0, 0.2);
    world.set(marker, Transform3D, up);
    world.add(marker, Surface3D, { kind: "basic", color: 0xffffff });
    world.add(marker, Silhouette3D);
    const slots = [...live.keys()];
    const priorCreates = creates;
    const beforeStencil = linearCreates;
    for (const samples of [4, 1]) {
      world.set(target, RenderTarget2D, { everyFrames: 1, samples });
      const displayed = await capture(s, undefined, {
        pixel: { camera: target, world: "game", target: texture, x: 29, y: 19 },
      });
      const changed = displayed.diagnostic.spatial!.views;
      const named = changed.find((row) => row.camera === target)!;
      const pixel = named.lighting?.pixel;
      const left = rgb(displayed, 40, 32);
      const right = rgb(displayed, 88, 64);
      check(
        "a stencil view retains both mirrors when the named camera switches to " +
          samples +
          "x MSAA",
        named.quality?.samples === samples &&
          named.targetBytes?.planar === namedBytes &&
          changed.find((row) => row.camera === eye)?.targetBytes?.planar === half &&
          linearCreates === beforeStencil + (samples === 4 ? 2 : 3) &&
          creates === priorCreates &&
          slots.every((id) => live.has(id)) &&
          pixel?.status === "measured" &&
          pixel.color[0] === 1 &&
          pixel.color[1] === 0 &&
          pixel.color[2] === 0 &&
          left[0] === 1 &&
          left[1] === 0 &&
          left[2] === 0 &&
          right[0] === 0 &&
          right[1] === 0 &&
          right[2] === 1,
        {
          samples: named.quality?.samples,
          slots,
          live: [...live],
          creates,
          priorCreates,
          linearCreates,
          beforeStencil,
          pixel,
          left,
          right,
        },
      );
    }
    world.destroyImmediate(marker);
    world.setField(target, RenderTarget2D, "everyFrames", 0);
    const old = [...live.keys()];
    await s.loseGpu();
    await Effect.runPromise(render.prepare("startup"));
    const recovered = measure();
    const restored = await s.pixels("display");
    check(
      "device recovery retires both prior slots and restores the first displayed reflection",
      old.every((id) => !live.has(id)) &&
        live.size === 2 &&
        [...live.values()].includes(namedBytes) &&
        [...live.values()].includes(half) &&
        close(
          [restored.at(40, 32), restored.at(88, 64)],
          [
            [255, 0, 0],
            [0, 0, 255],
          ],
        ),
      { old, live: [...live], recovered, red: restored.at(40, 32), blue: restored.at(88, 64) },
    );
    world.setField(target, RenderTarget2D, "everyFrames", 1);
    world.remove(mirror, PlanarReflection3D);
    const removed = measure();
    check(
      "removing the last mirror releases every refreshed view's capture",
      live.size === 0 && removed.every((row) => row.targetBytes?.planar === 0),
      { live: [...live], removed },
    );
  } finally {
    stop();
    s.dispose();
  }
}
