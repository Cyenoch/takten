import { createWorld } from "@takten/ecs";
import { Sky3D } from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { type PhysicalResourceLedger, type SurfaceProgram, view3D } from "@takten/render";
import { CanvasSource, Texture } from "pixi.js";
import type { CubeRenderTarget } from "three/webgpu";
import {
  BoxGeometry,
  CanvasTexture,
  DataUtils,
  DirectionalLight,
  LinearMipmapLinearFilter,
  Matrix3,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NearestFilter,
  NearestMipmapNearestFilter,
  OrthographicCamera,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  SRGBColorSpace,
  UnsignedByteType,
  Vector4,
  WebGLRenderTarget,
  WebGLRenderer,
} from "three";
import type { SpatialDevice } from "../src/three/device";
import { Atmosphere } from "../src/three/atmosphere";
import { skyMip } from "../src/three/sky";
import { environmentFilterGL } from "../src/three/environmentGL";
import { EnvironmentMaps, panoramaTexture } from "../src/three/environmentMaps";
import { PhysicalSkies } from "../src/three/physicalSky";
import { environmentPassGL } from "../src/three/environmentPassGL";
import { installReflectionsGL } from "../src/three/reflectionGL";
import { environmentImage } from "../src/three/environmentLoader";
import { Effect } from "effect";
import { defaultSurface, Surfaces } from "../src/three/materials";
import { shareModelTextures, textureStorage } from "../src/three/modelTextures";
import { check, close } from "./report";
import { GpuWorkCounter } from "./gpuWork";

declare const TEST_TAPS: SurfaceProgram;
declare const TEST_FOOTPRINT: SurfaceProgram;
declare const TEST_DETAIL: SurfaceProgram;

type Read = (
  image: Texture,
  background?: number,
  shot?: string,
) => (x: number, y: number) => number[];
const neutral = { clearColor: 0, clearAlpha: 1, exposure: 1, toneMapping: "linear" } as const;

function stripes(size: number, stripe: number, height = size) {
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = height;
  const ctx = canvas.getContext("2d")!;
  for (let x = 0; x < size; x += stripe) {
    ctx.fillStyle = x % (stripe * 2) ? "black" : "white";
    ctx.fillRect(x, 0, stripe, height);
  }
  return canvas;
}

function checkEnvironmentLedger(device: SpatialDevice, ledger: PhysicalResourceLedger) {
  const samples: { kind: string; owner: string; bytes: number }[] = [];
  const stop = ledger.trace(({ kind, owner, bytes }) => {
    if (
      owner.startsWith("spatial.sky.") ||
      owner.startsWith("spatial.environment") ||
      owner === "spatial.reflectionProbe.sh"
    )
      samples.push({ kind, owner, bytes });
  });
  const renderer = device.renderer;
  const calls = () =>
    renderer instanceof WebGLRenderer ? renderer.info.render.frame : renderer.info.render.calls;
  const header = new TextEncoder().encode("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 8\n");
  const bytes = new Uint8Array([...header, 2, 2, 0, 8, 136, 128, 136, 64, 136, 32, 136, 131]);
  const { source } = Effect.runSync(environmentImage("atrium.hdr", bytes));
  const image = new Texture({ source });
  const camera = new PerspectiveCamera(60, 1, 0.1, 40000);
  const second = camera.clone();
  const sun = new DirectionalLight();
  const world = createWorld({ maxEntities: 1, components: [Sky3D] });
  const eye = world.spawn();
  world.add(eye, Sky3D, { mode: "physical", aerialPerspective: true });
  const settings = world.get(eye, Sky3D);
  const backdrop = { ...settings, aerialPerspective: false };
  const sharedWork: number[] = [];
  const sky = (angle: number) => {
    sun.position.set(Math.sin(angle), Math.cos(angle), 0);
    const start = calls();
    device.physicalSky!({ camera, settings, sun, quality: "high", refreshAngle: Math.PI / 180 });
    const first = calls();
    device.physicalSky!({
      camera: second,
      settings: backdrop,
      sun,
      quality: "high",
      refreshAngle: Math.PI / 180,
    });
    sharedWork.push(calls() - first);
    return first - start;
  };
  try {
    const raw = device.sample(image, "sky");
    const global = device.sample(image, "environment");
    const first = device.reflectionProbe!(raw);
    const start = calls();
    const repeated = device.reflectionProbe!(device.sample(image, "sky"));
    const peak = device.textureCosts!().environmentBytes;
    check(
      "shared HDR, PMREM and L2 projection need no repeat render",
      first.cube === global &&
        repeated.harmonics === first.harmonics &&
        calls() === start &&
        peak === 4_194_288 + 4_193_280 + 72,
      { peak, renders: calls() - start },
    );
    const work = [sky(0), sky(0), sky(0.004), sky(0.02)];
    camera.rotation.y = 0.3;
    camera.updateMatrixWorld();
    work.push(sky(0.02));
    check(
      "stationary skies issue zero renders, sub-threshold motion skips PMREM and camera turns only update the 32 slices",
      work[0]! > 36 && work[1] === 0 && work[2] === 34 && work[3]! > work[2]! && work[4] === 32,
      work,
    );
    check(
      "two cameras tracking the same moving sun share one physical panorama and filtered cube",
      sharedWork.every((count) => count === 0) &&
        samples.filter((row) => row.owner === "spatial.sky.panorama" && row.kind === "create")
          .length === 1,
      { work, sharedWork },
    );
  } finally {
    camera.dispose();
    second.dispose();
    image.destroy(true);
    sun.dispose();
    stop();
  }
  const expected = [
    64,
    72,
    32 * 32 * 8,
    256 * 64 * 8,
    192 * 108 * 8,
    32 ** 3 * 8,
    512 * 256 * 8,
    4_193_280,
    4_193_280,
    4_194_288,
  ];
  const matches = (kind: string) => {
    const rows = samples
      .filter((row) => row.kind === kind)
      .map((row) => row.bytes)
      .sort((a, b) => a - b);
    return rows.length === expected.length && rows.every((value, i) => value === expected[i]);
  };
  check(
    "the resource ledger releases every HDR, PMREM, L2 and atmospheric allocation exactly once",
    matches("create") && matches("release") && device.textureCosts!().environmentBytes === 0,
    samples,
  );
}

function checkRadianceFallback(device: SpatialDevice, read: Read) {
  const renderer = device.renderer;
  if (!(renderer instanceof WebGLRenderer)) return;
  const key = {};
  const scene = new Scene();
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  camera.position.z = 2;
  const panel = new Mesh(new PlaneGeometry(1, 1), new MeshStandardMaterial({ metalness: 1 }));
  scene.add(panel);
  const values = [4, 2, 1, 1].map(DataUtils.toHalfFloat);
  const sky = panoramaTexture(new Uint16Array([...values, ...values]), 2, 1, false);
  sky.needsUpdate = true;
  const filter = new EnvironmentMaps(
    () => environmentFilterGL(renderer, false),
    device.enter,
    device.leave,
  );
  const pipeline = environmentPassGL(renderer);
  try {
    const cube = filter.filter(sky);
    scene.environment = cube;
    scene.background = sky;
    const samples = [0.1, 0.6, 1].map((roughness) => {
      panel.material.roughness = roughness;
      const frame = read(device.draw(scene, camera, key, 64, 64, { ...neutral, quality: "low" }));
      return [frame(4, 4), frame(32, 32)];
    });
    check(
      "the no-float WebGL2 filter shades sharp and rough metal entirely through RGBA8",
      sky.type === UnsignedByteType &&
        cube.type === UnsignedByteType &&
        samples.every(
          ([background, metal]) =>
            close([background!], [[231, 170, 124, 255]]) &&
            metal![0]! > 115 &&
            metal![0]! > metal![1]! &&
            metal![1]! > metal![2]! &&
            metal![2]! > 50,
        ),
      samples,
    );
    const maps = filter.probe(sky, WebGLRenderTarget, pipeline);
    scene.environment = null;
    panel.material.metalness = 0;
    installReflectionsGL(panel.material, [
      {
        index: 0,
        maps,
        capture: camera.matrixWorld,
        toLocal: new Matrix3(),
        extent: new Vector4(1, 1, 1, 0),
        params: new Vector4(1, 1, cube.mipmaps.length - 1, 1),
      },
    ]);
    panel.material.needsUpdate = true;
    const matte = read(device.draw(scene, camera, key, 64, 64, { ...neutral, quality: "low" }))(
      32,
      32,
    );
    const resident = filter.bytes;
    filter.release(sky);
    check(
      "an RGBA8 local probe reconstructs signed L2 irradiance and releases its shared cube",
      maps.cube === cube &&
        maps.harmonics.type === UnsignedByteType &&
        resident === 523_776 + 36 &&
        filter.bytes === 0 &&
        [231, 170, 124].every((value, i) => Math.abs(matte[i]! - value) < 5),
      { matte, resident },
    );
  } finally {
    device.release(key);
    pipeline.dispose();
    filter.dispose();
    sky.dispose();
    panel.geometry.dispose();
    panel.material.dispose();
    scene.dispose();
  }
}

async function checkAerialFallback(device: SpatialDevice, read: Read) {
  const { renderer, enter, leave } = device;
  const webGPU = !(renderer instanceof WebGLRenderer);
  const pipeline = webGPU
    ? (await import("../src/three/environmentPassGPU")).environmentPassGPU(renderer)
    : environmentPassGL(renderer);
  const filter = webGPU
    ? await import("three/webgpu").then(
        ({ PMREMGenerator }) =>
          new EnvironmentMaps<CubeRenderTarget>(() => new PMREMGenerator(renderer), enter, leave),
      )
    : new EnvironmentMaps(() => environmentFilterGL(renderer, false), enter, leave);
  const skies = new PhysicalSkies(pipeline, filter, {
    webGPU,
    enter,
    leave,
    halfFloat: webGPU,
    volumeSupport: false,
  });
  const world = createWorld({ maxEntities: 1, components: [Sky3D] });
  const eye = world.spawn();
  world.add(eye, Sky3D, { mode: "physical", aerialPerspective: true });
  const settings = world.get(eye, Sky3D);
  const camera = new PerspectiveCamera(60, 1, 0.1, 50000);
  const other = camera.clone();
  const scene = new Scene();
  const wall = new Mesh(new PlaneGeometry(14000, 14000), new MeshBasicMaterial({ color: 0 }));
  wall.position.set(0, 4000, -24000);
  scene.add(wall);
  const atmosphere = new Atmosphere(new Map(), device.createAtmosphere);
  const view = view3D({
    viewport: { x: 0, y: 0, width: 64, height: 64 },
    clearColor: 0,
    pose: affine3D.identity(),
    projection: { kind: "perspective", fovY: Math.PI / 3, near: 0.1, far: 50000 },
  });
  const key = {};
  try {
    const sky = skies.prepare({ camera, settings, quality: "high" });
    const first = skies.bytes;
    const second = skies.prepare({ camera: other, settings, quality: "medium" });
    const shared = skies.bytes;
    camera.dispose();
    const retained = skies.bytes;
    const low = skies.prepare({ camera: other, settings, quality: "low" });
    scene.background = second.background;
    const draw = (aerial: typeof low.aerial) => {
      atmosphere.bind(scene, view, undefined, 0, false, aerial);
      const frame = read(device.draw(scene, other, key, 64, 64, neutral));
      return { wall: frame(32, 22), sky: frame(5, 22) };
    };
    const haze = draw(second.aerial);
    const plain = draw(low.aerial);
    check(
      "without a 3D float attachment only the distant receiver gains height scattering",
      !!sky.aerial &&
        !sky.aerial.volume &&
        !low.aerial &&
        haze.wall[2]! > 45 &&
        plain.wall[2]! < 3 &&
        haze.sky[2]! > 80 &&
        close([haze.sky], [plain.sky]),
      { haze, plain },
    );
    other.dispose();
    check(
      "two cameras share one climate until the last camera retires",
      sky.background === second.background &&
        first === shared &&
        first === retained &&
        first > 0 &&
        skies.bytes === 0 &&
        filter.bytes === 0,
      [first, shared, retained, skies.bytes, filter.bytes],
    );
  } finally {
    device.release(key);
    atmosphere.clear(scene);
    skies.dispose();
    pipeline.dispose();
    filter.dispose();
    wall.geometry.dispose();
    wall.material.dispose();
    scene.dispose();
  }
}

function checkSky(device: SpatialDevice, read: Read) {
  device.beginFrame(0, "high");
  const scene = new Scene();
  const camera = new PerspectiveCamera(90, 1, 0.1, 100);
  const source = new Texture({ source: new CanvasSource({ resource: stripes(1024, 2, 512) }) });
  const key = {};
  const draw = () => device.draw(scene, camera, key, 64, 64, neutral);
  draw();
  const before = device.textureCosts!();
  scene.background = device.sample(source, "sky");
  const work = new GpuWorkCounter();
  try {
    draw();
    const cold = work.take();
    draw();
    const warm = work.take();
    check(
      "drawing a decoded panorama adds just the sky triangle to the scene, with no hidden cube",
      cold.textures === 0 && warm.textures === 0 && cold.draws === 2 && warm.draws === 2,
      { cold, warm },
    );
  } finally {
    work.stop();
  }
  const row = (yaw: number, name?: string) => {
    camera.rotation.y = yaw;
    const at = read(draw(), 0, name);
    return Array.from({ length: 40 }, (_, x) => at(12 + x, 32)[0]!);
  };
  const delta = (label: string) => {
    const a = row(0, label);
    const b = row(1 / 256, label + "-moved");
    return a.reduce((sum, v, i) => sum + Math.abs(v - b[i]!), 0) / a.length;
  };
  const filtered = delta("sky-filtered");
  const gray = row(0);
  // The central 64×64 tile of the same projection at 512×512 physical pixels.
  camera.setViewOffset(512, 512, 224, 224, 64, 64);
  const original = delta("sky-base");
  const full = row(0);
  const after = device.textureCosts!();
  check(
    "a minified 1024×512 sky suppresses subpixel yaw flicker and a larger view restores source stripes",
    original > 5 &&
      filtered < 1 &&
      gray.every((v) => Math.abs(v - 188) <= 2) &&
      Math.max(...full) >= 253 &&
      Math.min(...full) <= 2,
    { original, filtered, gray, full },
  );
  check(
    "sky-only sampling holds one full-resolution RGBA8 mip chain without an IBL cube",
    after.environmentBytes === before.environmentBytes &&
      after.conversionBytes - before.conversionBytes === 2_796_204,
    { before, after },
  );
  // Center the seam inside one derivative quad. At half a texel per pixel the
  // two center samples mix the last black and first white texels in linear light.
  camera.fov = (2 * Math.atan(Math.PI / 32) * 180) / Math.PI;
  camera.setViewOffset(64, 64, -1, 0, 64, 64);
  const interior = row(0);
  const seam = row(Math.PI / 2, "sky-seam");
  scene.backgroundRotation.y = -Math.PI / 2;
  const rotated = row(0);
  check(
    "longitude wraps through a derivative quad without blurring either side of the seam",
    close([seam, rotated], [interior, interior]) &&
      close([seam.slice(19, 23)], [[0, 137, 225, 255]]),
    { interior, seam, rotated },
  );
  const panorama = stripes(1024, 16, 512);
  const paint = panorama.getContext("2d")!;
  paint.fillStyle = "#204080";
  paint.fillRect(0, 0, 1024, 16);
  paint.fillStyle = "#902010";
  paint.fillRect(0, 496, 1024, 16);
  // At +45° latitude, distinguish the three cardinal axes and a continuous ramp across −X.
  for (const [i, color] of ["#f00000", "#00f000", "#0000f0"].entries()) {
    paint.fillStyle = color;
    paint.fillRect((i + 1) * 256 - 16, 112, 32, 32);
  }
  for (let x = -16; x < 16; x++) {
    paint.fillStyle = `rgb(${130 + 4 * x}, 210, 60)`;
    paint.fillRect((1024 + x) % 1024, 112, 1, 32);
  }
  const poles = new Texture({ source: new CanvasSource({ resource: panorama }) });
  scene.background = device.sample(poles, "sky");
  scene.backgroundRotation.y = 0;
  camera.fov = (2 * Math.atan(Math.PI / 4) * 180) / Math.PI;
  camera.updateProjectionMatrix();
  const reduced = row(Math.PI / 2, "sky-seam-filtered");
  check(
    "four-texel footprints keep high-contrast stripes across the longitude wrap",
    close([reduced], [row(0)]) && close([reduced.slice(19, 23)], [[0, 0, 255, 255]]),
    reduced,
  );
  {
    const view = view3D({
      viewport: { x: 0, y: 0, width: 64, height: 64 },
      clearColor: 0,
      pose: affine3D.identity(),
      projection: { kind: "perspective", fovY: (camera.fov * Math.PI) / 180, near: 0.1, far: 100 },
      range: {
        horizonStart: 1,
        horizonEnd: 2,
        shadowFadeStart: 1,
        shadowDistance: 2,
        shadowStrength: 0,
      },
    });
    scene.backgroundRotation.y = -Math.PI / 2;
    scene.backgroundIntensity = 0.5;
    const sky = row(0);
    const distant = new Mesh(new PlaneGeometry(10, 10), new MeshBasicMaterial());
    distant.position.z = -4;
    scene.add(distant);
    const atmosphere = new Atmosphere(new Map(), device.createAtmosphere);
    atmosphere.bind(scene, view, undefined, skyMip(scene.background, camera, 64, 64));
    const horizon = row(0, "sky-horizon");
    check(
      "the horizon matches the yaw, intensity and mip of the sky at the seam",
      close([horizon], [sky]),
      { sky, horizon },
    );
    const peer = new Scene();
    const copy = new Mesh(distant.geometry, distant.material);
    copy.position.copy(distant.position);
    peer.add(copy);
    const fog = new Atmosphere(new Map(), device.createAtmosphere);
    fog.bind(
      peer,
      { ...view, range: undefined },
      {
        mode: "distance",
        color: 0x00ff00,
        density: 20,
        start: 0,
        baseY: 0,
        falloff: 0,
      },
      0,
    );
    const sample = (target: Scene) =>
      read(device.draw(target, camera, key, 64, 64, neutral))(34, 32);
    const shared = [sample(scene), sample(peer), sample(scene), sample(peer)];
    atmosphere.clear(scene);
    shared.push(sample(scene), sample(peer));
    const green = [0, 255, 0, 255];
    const stripe = [188, 188, 188, 255];
    check(
      "two scenes sharing a material select their own atmosphere at draw time and release independently",
      close(shared, [stripe, green, stripe, green, [255, 255, 255, 255], green]),
      shared,
    );
    fog.clear(peer);
    peer.dispose();
    distant.removeFromParent();
    distant.material.dispose();
    distant.geometry.dispose();
    scene.backgroundIntensity = 1;
  }
  camera.fov = (2 * Math.atan((Math.PI * Math.SQRT1_2) / 32) * 180) / Math.PI;
  camera.setViewOffset(64, 64, -0.5, -0.5, 64, 64);
  camera.rotation.set(Math.PI / 4, 0, 0);
  const axes = [0, Math.PI / 2, Math.PI].map((yaw) => {
    scene.backgroundRotation.y = yaw;
    return read(draw())(32, 32);
  });
  scene.backgroundRotation.y = -Math.PI / 2;
  const ramp = read(draw(), 0, "sky-wrap-ramp");
  const center = Array.from({ length: 17 }, (_, index) => ramp(index + 24, 32));
  check(
    "positive sky yaw turns −Z toward +X and +Z and preserves a continuous ramp across −X",
    close(axes, [
      [240, 0, 0, 255],
      [0, 240, 0, 255],
      [0, 0, 240, 255],
    ]) &&
      close(
        center,
        center.map((_, i) => [112 + 2 * i, 210, 60, 255]),
      ),
    { axes, center },
  );
  scene.backgroundRotation.y = 0;
  const caps = [1, -1].map((direction) => {
    camera.rotation.set((direction * Math.PI) / 2, 0, 0);
    const at = read(draw(), 0, direction > 0 ? "sky-north" : "sky-south");
    return at(32, 32);
  });
  check(
    "north and south poles clamp latitude and retain the source colors",
    close(caps, [
      [32, 64, 128, 255],
      [144, 32, 16, 255],
    ]),
    caps,
  );
  // The low tier quantizes linear light to RGBA8 before the display transfer.
  const low = read(device.draw(scene, camera, key, 64, 64, { ...neutral, quality: "low" }))(32, 32);
  check(
    "the low tier preserves the south pole through the linear RGBA8 target",
    close([low], [[144, 34, 13, 255]]),
    low,
  );
  poles.destroy(true);
  device.release(key);
  source.destroy(true);
  scene.dispose();
}

function checkFloor(device: SpatialDevice, read: Read, cap: number) {
  const scene = new Scene();
  const camera = new PerspectiveCamera((2 * Math.atan(0.5) * 180) / Math.PI, 1, 0.1, 48);
  camera.position.set(0, 1, Math.sqrt(63));
  camera.lookAt(0, 0, 0);
  const image = stripes(256, 4);
  const source = new Texture({ source: new CanvasSource({ resource: image }) });
  const surfaces = new Surfaces(device, () => source);
  const model = new CanvasTexture(image);
  model.colorSpace = SRGBColorSpace;
  const nearest = model.clone();
  nearest.magFilter = NearestFilter;
  nearest.minFilter = NearestMipmapNearestFilter;
  nearest.repeat.setScalar(1 / 16);
  const floor = new Mesh(new PlaneGeometry(20, 20), new MeshBasicMaterial({ map: model }));
  floor.rotation.x = -Math.PI / 2;
  const prop = new Mesh(new BoxGeometry(2, 2, 2), new MeshBasicMaterial({ map: nearest }));
  prop.position.set(2, 1, 0);
  scene.add(floor, prop);
  const sameImage = model.clone();
  const other = new MeshBasicMaterial({ map: sameImage });
  const resources = shareModelTextures([floor.material, prop.material, other]);
  let uploads = 0;
  model.onUpdate = () => uploads++;
  device.uploadModelTexture!(model);
  device.bindModelTextures!([...resources]);
  const baseline = device.textureCosts!().conversionBytes;
  const results = [];
  const key = {};
  for (const tier of ["high", "low", "medium", "high"] as const) {
    device.beginFrame(1 / 60, tier);
    const shared = floor.material.map!;
    surfaces.beginView();
    const data = { ...defaultSurface, texture: 1 };
    const terrain = surfaces.surface(data);
    const tile = surfaces.surface({
      ...data,
      wrapU: "repeat",
      wrapV: "repeat",
      uvScaleX: 2,
      uvScaleY: 2,
      anisotropy: 1,
    });
    const capped = surfaces.surface({ ...data, anisotropy: 2 });
    for (const entry of [terrain, tile, capped]) surfaces.bind(entry);
    const surface = terrain.material.map!;
    const limited = tile.material.map!;
    const pixels = [];
    for (const map of [surface, shared]) {
      floor.material.map = map;
      const at = read(
        device.draw(scene, camera, key, 64, 64, neutral),
        0,
        (map === surface ? "floor-" : "model-") + tier,
      );
      const row = Array.from({ length: 24 }, (_, x) => at(12 + x, 32)[0]!);
      const edges = Array.from({ length: 12 }, (_, x) => at(44 + x, 24)[0]!);
      pixels.push({
        contrast: Math.max(...row) - Math.min(...row),
        crisp:
          Math.max(...edges) >= 253 &&
          Math.min(...edges) <= 2 &&
          edges.every((v) => v <= 2 || v >= 253),
      });
    }
    results.push({
      tier,
      pixels,
      limit: surface.anisotropy,
      modelLimit: shared.anisotropy,
      sameView: other.map === shared,
      voxelLimit: prop.material.map!.anisotropy,
      singleChain:
        textureStorage(limited) === textureStorage(surface) &&
        limited.anisotropy === 1 &&
        limited.repeat.x === 2 &&
        surface.repeat.x === 1 &&
        capped.material.map!.anisotropy === Math.min(2, surface.anisotropy) &&
        surface.minFilter === LinearMipmapLinearFilter &&
        device.textureCosts!().conversionBytes === baseline + 349524,
    });
    surfaces.endFrame();
  }
  const [high, low, medium, again] = results;
  check(
    "a grazing floor retains stripe contrast while the voxel prop keeps hard texel edges",
    high!.limit === Math.min(cap, 8) &&
      medium!.limit === Math.min(cap, 4) &&
      low!.limit === 1 &&
      high!.pixels.every(
        ({ contrast }, index) =>
          (cap <= 1 || contrast > low!.pixels[index]!.contrast + 15) &&
          Math.abs(again!.pixels[index]!.contrast - contrast) <= 2,
      ) &&
      results.every((r) => r.pixels.every((p) => p.crisp)),
    results,
  );
  check(
    "model bindings share storage and update only the trilinear sampler across quality changes",
    uploads === 1 &&
      textureStorage(prop.material.map!) === model &&
      textureStorage(floor.material.map!) === model &&
      results.every((r) => r.limit === r.modelLimit && r.sameView && r.voxelLimit === 1),
    { uploads, results },
  );
  check(
    "UV transforms and anisotropy caps share one 256-square converted mip chain",
    results.every((r) => r.singleChain),
    results,
  );
  const pinned = floor.material.map!;
  let disposed = 0;
  pinned.addEventListener("dispose", () => disposed++);
  const releaseA = device.retainCoverage(pinned)!;
  const releaseB = device.retainCoverage(pinned)!;
  device.beginFrame(0, "low");
  const lowView = floor.material.map!;
  device.beginFrame(0, "high");
  const reused = floor.material.map === pinned;
  device.beginFrame(0, "low");
  releaseA();
  releaseA();
  const afterFirst = disposed;
  releaseB();
  check(
    "only the last reader retires a frozen model sampler and returning to its tier reuses it",
    reused &&
      !afterFirst &&
      (cap > 1 ? lowView !== pinned && disposed === 1 : lowView === pinned && !disposed),
    { reused, afterFirst, disposed, cap },
  );
  device.release(key);
  surfaces.dispose();
  source.destroy(true);
  for (const texture of resources) texture.dispose();
  other.dispose();
  sameImage.dispose();
  nearest.dispose();
  for (const mesh of [floor, prop]) {
    mesh.material.dispose();
    mesh.geometry.dispose();
  }
}

function checkDetail(device: SpatialDevice, read: Read, cap: number) {
  const base = stripes(32, 16);
  const paint = base.getContext("2d")!;
  paint.fillStyle = "black";
  paint.fillRect(0, 0, 16, 32);
  paint.fillStyle = "red";
  paint.fillRect(16, 0, 16, 32);
  const fine = stripes(64, 1);
  const pen = fine.getContext("2d")!;
  pen.fillStyle = "black";
  pen.fillRect(0, 0, 64, 8);
  pen.fillRect(0, 56, 64, 8);
  const inputs = [base, fine].map(
    (resource) => new Texture({ source: new CanvasSource({ resource }) }),
  );
  const surfaces = new Surfaces(device, (handle) => inputs[handle - 1]);
  const scene = new Scene();
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  camera.position.z = 3;
  const key = {};
  const geometry = new PlaneGeometry(2, 2);
  const baseline = device.textureCosts!().conversionBytes;
  const costs = () => device.textureCosts!().conversionBytes - baseline;
  function frame(
    detail: number,
    wrap: "clamp" | "repeat",
    anisotropy = 1,
    tier: "high" | "low" = "high",
  ) {
    device.beginFrame(1 / 60, tier);
    surfaces.beginView();
    const surface = { ...defaultSurface, wrapU: wrap, wrapV: wrap, anisotropy };
    const values = { time: 0, map: 1, detail, uniforms: {} };
    const binding = surfaces.program(
      { shader: TEST_DETAIL, values },
      "mesh",
      0xffffff,
      1,
      0,
      "straight",
      surface,
    );
    const ready = surfaces.bind(binding);
    surfaces.endFrame();
    if (!ready) return;
    const plane = new Mesh(geometry, binding.material);
    scene.add(plane);
    const pixels = read(
      device.draw(scene, camera, key, 64, 64, { ...neutral, programs: [binding.program] }),
      0,
      "spatial-detail-" + tier + "-" + anisotropy + "-" + detail + "-" + wrap,
    );
    scene.remove(plane);
    return [pixels(16, 32), pixels(48, 32)];
  }
  const same = frame(1, "repeat");
  const one = costs();
  const split = frame(2, "clamp");
  const two = costs();
  const joined = frame(1, "clamp");
  const missing = frame(3, "clamp");
  const retired = costs();
  const resumed = frame(2, "clamp");
  const high = frame(2, "clamp", 0);
  const low = frame(2, "clamp", 0, "low");
  check(
    "a PBR channel splits initially shared samplers and independently wraps and minifies detail",
    !!same &&
      close(same, [
        [0, 0, 0, 255],
        [0, 0, 0, 255],
      ]) &&
      !!split &&
      close(split, [
        [255, 255, 0, 255],
        [255, 255, 188, 255],
      ]) &&
      !!joined &&
      close(joined, [
        [255, 0, 0, 255],
        [255, 0, 0, 255],
      ]) &&
      !missing &&
      !!resumed &&
      close(resumed, split),
    { same, split, joined, missing, resumed },
  );
  check(
    "a repeated detail gradient respects both the material cap and the quality tier",
    !!split &&
      !!high &&
      !!low &&
      close(low, split) &&
      (cap <= 1 ? close(high, low) : high[1]![2]! > low[1]![2]! + 15),
    { split, high, low, cap },
  );
  surfaces.dispose();
  for (const input of inputs) input.destroy(true);
  check(
    "detail shares a compatible mip chain and releases its own chain after the last draw",
    one === 5460 && two === 27304 && retired === one && costs() === 0,
    { one, two, retired, released: costs() },
  );
  geometry.dispose();
  device.release(key);
}

export async function checkSpatialFiltering(
  device: SpatialDevice,
  read: Read,
  cap: number,
  ledger: PhysicalResourceLedger,
) {
  checkFloor(device, read, cap);
  checkSky(device, read);
  checkRadianceFallback(device, read);
  await checkAerialFallback(device, read);
  checkEnvironmentLedger(device, ledger);
  checkDetail(device, read, cap);
  const scene = new Scene();
  const key = {};
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  camera.position.z = 3;
  const tile = stripes(64, 1);
  const ctx = tile.getContext("2d")!;
  ctx.fillStyle = "#00ff00";
  ctx.fillRect(0, 0, 8, 64);
  ctx.fillRect(56, 0, 8, 64);
  const source = new Texture({ source: new CanvasSource({ resource: tile }) });
  const program = device.createProgram(TEST_TAPS);
  const plane = new Mesh(new PlaneGeometry(2, 2), program.material);
  const upper = new Mesh(new PlaneGeometry(2, 1), new MeshBasicMaterial({ color: 0xff0000 }));
  upper.position.set(0, 0.5, -1);
  scene.add(plane, upper);
  device.beginFrame(1 / 60, "low");
  program.update({ time: 0, uniforms: {} }, device.sample(source));
  const at = read(
    device.draw(scene, camera, key, 64, 64, { ...neutral, programs: [program] }),
    0,
    "spatial-taps",
  );
  const ends = [at(4, 62), at(60, 62)];
  check(
    "select evaluates unchosen explicit level and gradient arguments on both sides",
    close(ends, [
      [0, 0, 0, 255],
      [0, 0, 0, 255],
    ]),
    ends,
  );
  const choices = [at(4, 57), at(20, 57), at(44, 57)];
  check(
    "select evaluates integer arguments and preserves exact IDs and boolean vector lanes",
    close(choices, [
      [0, 0, 0, 255],
      [255, 0, 255, 255],
      [0, 255, 0, 255],
    ]),
    choices,
  );
  // The wrap is between pixels 40 and 41 in the same derivative quad.
  const colors = [at(8, 32), at(24, 32), at(36, 32), at(40, 32), at(41, 32), at(56, 8), at(56, 24)];
  check(
    "explicit LOD zero and two select a white texel and a linear-space average",
    close(colors.slice(0, 2), [
      [255, 255, 255, 255],
      [188, 188, 188, 255],
    ]),
    colors,
  );
  check(
    "branched and looped gradients preserve map mips and opaque capture orientation",
    close(colors.slice(2), [
      [188, 188, 188, 255],
      [0, 255, 0, 255],
      [0, 255, 0, 255],
      [255, 0, 0, 255],
      [0, 0, 0, 255],
    ]),
    colors,
  );
  const atmosphere = new Atmosphere(new Map(), device.createAtmosphere);
  const view = view3D({
    viewport: { x: 0, y: 0, width: 64, height: 64 },
    clearColor: 0,
    pose: affine3D.identity(),
    projection: { kind: "orthographic", height: 2, near: 0.1, far: 10 },
  });
  atmosphere.bind(
    scene,
    view,
    {
      mode: "distance",
      color: 0xff0000,
      density: 2,
      start: 0,
      baseY: 0,
      falloff: 0,
    },
    0,
  );
  const solid = read(device.draw(scene, camera, key, 64, 64, { ...neutral, programs: [program] }))(
    8,
    32,
  );
  program.tint.w = 0;
  const underFog = read(
    device.draw(scene, camera, key, 64, 64, { ...neutral, programs: [program] }),
  )(32, 48);
  check(
    "unlit output owns its final color at full and zero coverage in dense fog",
    close(
      [solid, underFog],
      [
        [255, 255, 255, 255],
        [0, 0, 0, 255],
      ],
    ),
    { solid, underFog },
  );
  atmosphere.clear(scene);
  source.destroy(true);
  for (const mesh of [plane, upper]) {
    scene.remove(mesh);
    mesh.geometry.dispose();
    mesh.material.dispose();
  }

  const image = document.createElement("canvas");
  image.width = 3075;
  image.height = 2053;
  image.getContext("2d")!.fillRect(0, 0, image.width, image.height);
  const large = new Texture({ source: new CanvasSource({ resource: image }) });
  const footprint = device.createProgram(TEST_FOOTPRINT);
  footprint.update({ time: 0, uniforms: {} }, device.sample(large));
  // With a 512 px focal length and 8 unit distance, a pixel covers 1/64 unit
  // across this floor and eight times that along it. One unit spans 16384 texels.
  const floor = new Mesh(new PlaneGeometry(4, 4), footprint.material);
  floor.rotation.x = -Math.PI / 2;
  scene.add(floor);
  const grazing = new PerspectiveCamera((2 * Math.atan(1 / 16) * 180) / Math.PI, 1, 0.1, 24);
  // Center the derivative quad (pixels 32 and 33) on the optical axis.
  grazing.setViewOffset(64, 64, -1, -1, 64, 64);
  const samples = [];
  for (const yaw of [0, Math.PI / 4]) {
    grazing.position.set(Math.sqrt(63) * Math.sin(yaw), 1, Math.sqrt(63) * Math.cos(yaw));
    grazing.lookAt(0, 0, 0);
    const pixel = read(
      device.draw(scene, grazing, key, 64, 64, { ...neutral, programs: [footprint] }),
      0,
      yaw ? "footprint-45" : "footprint-0",
    );
    samples.push([8, 20, 32, 44, 56].map((x) => pixel(x, 32)));
  }
  check(
    "3075×2053 mip dimensions, 8:1 derivatives at 0° and 45°, rotated, rank-one and zero gradients",
    samples.every((row) =>
      close(row, [
        [0, 0, 255, 255],
        [188, 188, 188, 255],
        [188, 188, 188, 255],
        [188, 0, 188, 255],
        [0, 0, 0, 255],
      ]),
    ),
    samples,
  );
  device.release(key);
  floor.geometry.dispose();
  floor.material.dispose();
  large.destroy(true);
}
