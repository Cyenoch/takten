import { Camera2D, Camera3D } from "@takten/camera";
import {
  Environment3D,
  Light3D,
  LightProbeView3D,
  Primitive3D,
  Surface3D,
  VisibilityRange3D,
} from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { PhysicalResourceLedger, SpatialLightingCapture, view3D } from "@takten/render";
import {
  addTransform3D,
  refreshTransform3D,
  StaticTransform3D,
  Transform3D,
} from "@takten/transform";
import type { Texture } from "pixi.js";
import {
  BoxGeometry,
  DirectionalLight,
  FloatType,
  Mesh,
  MeshStandardMaterial,
  OrthographicCamera,
  PlaneGeometry,
  Scene as ThreeScene,
  ShadowMaterial,
  WebGLRenderTarget,
} from "three";
import type { PixiRender } from "../src/index";
import { Atmosphere } from "../src/three/atmosphere";
import { ShadowCache } from "../src/three/casterCache";
import { prepareSpatialCamera } from "../src/three/depth";
import type { SpatialDevice } from "../src/three/device";
import type { Drawable } from "../src/three/instances";
import { setLightingView } from "../src/three/lightingView";
import { ViewLights } from "../src/three/lights";
import { shadowSample } from "../src/three/shadowAtlas";
import { check } from "./report";
import { BACKEND, makeApp, type Scene } from "./scene";
import { capture, compareLighting, rgb } from "./spatialLighting";
import { frameShaders } from "./spatialShadowChecks";

type Shot = Awaited<ReturnType<typeof capture>>;

function camera(s: Scene, height: number, x = 0) {
  const world = s.app.presentation;
  s.world.remove(s.camera, Camera2D);
  s.render.setQuality("high");
  const eye = world.spawn();
  addTransform3D(world, eye, { x, z: 3 });
  world.add(eye, Camera3D, { projection: "orthographic", height, near: 0.1, far: 10 });
  world.add(eye, Environment3D, { toneMapping: "linear" });
  const wall = world.spawn();
  addTransform3D(world, wall, { scaleX: 8, scaleY: 4 });
  world.add(wall, Primitive3D, { kind: "plane", receiveShadow: true });
  return { eye, wall };
}

function lighting(frame: Shot) {
  return frame.diagnostic.spatial!.views[0]!.lighting!;
}

function blocker(
  s: Scene,
  x: number,
  y: number,
  z: number,
  width: number,
  height: number,
  depth: number,
) {
  const world = s.app.presentation;
  const box = world.spawn();
  addTransform3D(world, box, { x, y, z, scaleX: width, scaleY: height, scaleZ: depth });
  world.add(box, Primitive3D, { castShadow: true });
  world.add(box, VisibilityRange3D, { shadowOnly: true });
  return box;
}

/** Count the partially lit columns of the right edge over a band of adjacent scanlines. */
function penumbra(frame: Shot, row: number) {
  let count = 0;
  const center = frame.width / 2;
  for (let y = row - 12; y <= row + 12; y++) {
    const direct = rgb(frame, center + 128, y)[0];
    for (let x = center; x < center + 128; x++) {
      const fraction = rgb(frame, x, y)[0] / direct;
      if (fraction > 0.08 && fraction < 0.92) count++;
    }
  }
  return count / 25;
}

async function softness() {
  const s = await makeApp(512, 768, { graphics3D: "presentation", presentationEntities: 32 });
  const world = s.app.presentation;
  try {
    camera(s, 2);
    const sun = world.spawn();
    addTransform3D(world, sun, { z: 4 });
    world.add(sun, Light3D, {
      kind: "directional",
      intensity: 3,
      shadowCascades: 1,
      shadowSize: 4,
      castShadow: true,
      lowShadow: true,
      shadowMode: "pcss",
      lightSize: 0.015,
    });
    // The bottom edge of a two-metre pole touches the wall, the top is one metre away.
    const pole = blocker(s, 0, 0, 0.52, 0.3, 2, 0.04);
    world.set(pole, Transform3D, { qx: Math.sin(Math.PI / 12), qw: Math.cos(Math.PI / 12) });
    const soft = await capture(s, "shadow-atlas-pcss");
    const widths = [680, 384, 88].map((y) => penumbra(soft, y));
    world.setField(sun, Light3D, "shadowMode", "pcf");
    const hard = await capture(s, "shadow-atlas-pcf");
    const fixed = [680, 384, 88].map((y) => penumbra(hard, y));
    check(
      "a PCSS pole keeps a crisp contact and widens its penumbra with blocker distance",
      widths[0]! < 2 &&
        widths[1]! > widths[0]! + 1 &&
        widths[2]! > widths[1]! + 1 &&
        widths[2]! > 2 * fixed[2]! &&
        Math.max(...fixed) - Math.min(...fixed) < 0.5 &&
        rgb(soft, 256, 680)[0] < 0.01 &&
        rgb(soft, 384, 680)[0] > 0.5,
      { widths, fixed, atlas: lighting(soft).atlas },
    );
    world.setField(sun, Light3D, "shadowMode", "pcss");
    compareLighting("switching from PCF restores the original wide kernel", await capture(s), soft);
    await s.loseGpu();
    compareLighting(
      "device replacement rebinds the PCSS atlas and its sampler views",
      await capture(s),
      soft,
    );
    for (const tier of ["medium", "low"] as const) {
      s.render.setQuality(tier);
      const fallback = await capture(s);
      world.setField(sun, Light3D, "shadowMode", "pcf");
      compareLighting(
        tier + " uses the same fixed PCF taps for an authored PCSS light",
        fallback,
        await capture(s),
      );
      world.setField(sun, Light3D, "shadowMode", "pcss");
    }
  } finally {
    s.dispose();
  }
}

async function localSoftness() {
  const s = await makeApp(512, 768, { graphics3D: "presentation", presentationEntities: 32 });
  const world = s.app.presentation;
  try {
    camera(s, 2);
    // Hold projected size constant as the blocker approaches the emitter.
    const rows = [660, 384, 108];
    for (const [index, z] of [0.04, 0.75, 1.15].entries()) {
      const scale = (2 - z) / 2;
      const y = (384 - rows[index]!) / 384;
      blocker(s, 0, y * scale, z, 0.28 * scale, 0.3 * scale, 0.02);
    }
    const lamp = world.spawn();
    addTransform3D(world, lamp, { z: 2 });
    world.add(lamp, Light3D, { range: 6, intensity: 10, castShadow: true, angle: 0.7 });
    for (const kind of ["spot", "point"] as const) {
      world.set(lamp, Light3D, { kind, shadowMode: "pcss", lightSize: 0.025 });
      const soft = await capture(s, "shadow-atlas-" + kind);
      const widths = rows.map((y) => penumbra(soft, y));
      world.setField(lamp, Light3D, "lightSize", 0);
      const pinhole = await capture(s);
      const fixed = rows.map((y) => penumbra(pinhole, y));
      check(
        kind + " penumbrae grow with physical blocker distance under perspective projection",
        widths[1]! > widths[0]! + 1 &&
          widths[2]! > widths[1]! + 1 &&
          widths[2]! > 2 * fixed[2]! &&
          rows.every((y) => rgb(soft, 256, y)[0] < 0.01 && rgb(soft, 384, y)[0] > 0.3),
        { widths, fixed },
      );
      world.setField(lamp, Light3D, "shadowMode", "pcf");
      compareLighting(kind + " zero-radius source matches fixed PCF", pinhole, await capture(s));
    }
  } finally {
    s.dispose();
  }
}

async function grazing() {
  const s = await makeApp(512, 256, { graphics3D: "presentation", presentationEntities: 32 });
  const world = s.app.presentation;
  try {
    const { wall } = camera(s, 1.5);
    world.setField(wall, Primitive3D, "castShadow", true);
    world.add(wall, Surface3D, { side: "double" });
    const sun = world.spawn();
    const angle = (80 * Math.PI) / 180;
    addTransform3D(world, sun, {
      x: 4 * Math.sin(angle),
      z: 4 * Math.cos(angle),
      qy: Math.sin(angle / 2),
      qw: Math.cos(angle / 2),
    });
    world.add(sun, Light3D, {
      kind: "directional",
      intensity: 14,
      shadowSize: 3,
      shadowFar: 10,
      shadowCascades: 1,
      castShadow: true,
      shadowBias: 0,
      shadowNormalBias: 0,
      lightSize: 0.05,
    });
    const block = blocker(s, 0.35, 0, 0.06, 0.06, 0.4, 0.12);
    world.add(block, Surface3D, { side: "double" });
    for (const mode of ["pcf", "pcss"] as const) {
      world.setField(sun, Light3D, "shadowMode", mode);
      const picture = await capture(s, "shadow-atlas-grazing-" + mode);
      const lit = [];
      const dark = [];
      for (let x = 60; x < 450; x++) lit.push(rgb(picture, x, 54)[0]);
      // The blocker contacts x=0.32..0.38. Test right through the contact point.
      for (let x = 225; x <= 315; x++) dark.push(rgb(picture, x, 128)[0]);
      check(
        mode + " keeps an 80-degree receiver lit and its contact attached at zero authored bias",
        Math.min(...lit) > 0.4 &&
          Math.min(...lit) > 0.95 * Math.max(...lit) &&
          Math.max(...dark) < 0.02,
        { min: Math.min(...lit), max: Math.max(...lit), contact: Math.max(...dark) },
      );
    }
  } finally {
    s.dispose();
  }
}

async function edge() {
  const s = await makeApp(384, 128, { graphics3D: "presentation", presentationEntities: 32 });
  const world = s.app.presentation;
  try {
    camera(s, 0.125, 1);
    for (const x of [0, 2]) {
      const sun = world.spawn();
      addTransform3D(world, sun, { x, z: 4 });
      world.add(sun, Light3D, {
        kind: "directional",
        color: x ? 0x0000ff : 0xff0000,
        intensity: 3,
        shadowCascades: 1,
        shadowSize: 2,
        castShadow: true,
        shadowMode: "pcss",
        lightSize: 0.5,
      });
    }
    const block = blocker(s, 1.05, 0, 1, 0.1, 0.3, 0.1);
    const left = await capture(s, "shadow-atlas-right-blocker");
    world.setField(block, Transform3D, "x", 0.95);
    const right = await capture(s, "shadow-atlas-left-blocker");
    const samples = [190, 191, 192, 193].map((x) => [rgb(left, x, 64), rgb(right, x, 64)] as const);
    check(
      "maximum PCSS kernels stay inside both adjacent tiles at their last two texels",
      samples.every(([a, b], i) => a[0] > 0.5 && b[2] > 0.5 && (i < 2 ? b[0] < 0.01 : a[2] < 0.01)),
      { samples, tiles: lighting(left).shadows.map((row) => row.tiles) },
    );
  } finally {
    s.dispose();
  }
}

async function packedLights() {
  const s = await makeApp(384, 192, { graphics3D: "presentation", presentationEntities: 32 });
  const world = s.app.presentation;
  const { wall } = camera(s, 3);
  world.add(wall, Surface3D, { kind: "physical", roughness: 0.6, clearcoat: 0.3 });
  const helper = new Mesh(new PlaneGeometry(0.15, 0.15), new MeshStandardMaterial());
  helper.receiveShadow = true;
  helper.position.set(2.75, 1.25, 0.01);
  const gl = BACKEND === "webgl2" ? s.canvas.getContext("webgl2") : null;
  let samplers = 0;
  let comparisons = 0;
  let raw = 0;
  let sameStorage = false;
  if (gl)
    helper.onAfterRender = () => {
      const program = gl.getParameter(gl.CURRENT_PROGRAM);
      const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
      const types: number[] = [
        gl.SAMPLER_2D,
        gl.SAMPLER_2D_SHADOW,
        gl.SAMPLER_CUBE,
        gl.SAMPLER_CUBE_SHADOW,
        gl.SAMPLER_3D,
        gl.SAMPLER_2D_ARRAY,
        gl.SAMPLER_2D_ARRAY_SHADOW,
      ];
      samplers = comparisons = raw = 0;
      let storage: WebGLTexture | null = null;
      const previous = gl.getParameter(gl.ACTIVE_TEXTURE);
      for (let index = 0; index < count; index++) {
        const info = gl.getActiveUniform(program, index)!;
        if (!types.includes(info.type)) continue;
        samplers += info.size;
        if (info.type === gl.SAMPLER_2D_SHADOW) comparisons += info.size;
        if (info.name === "tkShadowDepth") raw++;
        if (!info.name.startsWith("tkShadow")) continue;
        const unit = gl.getUniform(program, gl.getUniformLocation(program, info.name)!);
        gl.activeTexture(gl.TEXTURE0 + unit);
        const current = gl.getParameter(gl.TEXTURE_BINDING_2D);
        if (storage) sameStorage = storage === current;
        storage = current;
      }
      gl.activeTexture(previous);
    };
  const detach = (s.render as PixiRender).addSpatialOverlay((scene) => {
    scene.add(helper);
    return () => scene.remove(helper);
  });
  try {
    const sun = world.spawn();
    addTransform3D(world, sun, { z: 4 });
    world.add(sun, Light3D, {
      kind: "directional",
      intensity: 0.8,
      shadowCascades: 4,
      castShadow: true,
    });
    const spots = [];
    for (const x of [-2.25, -0.75, 0.75, 2.25]) {
      const lamp = world.spawn();
      addTransform3D(world, lamp, { x, z: 2 });
      world.add(lamp, Light3D, {
        kind: "spot",
        range: 4,
        angle: 0.32,
        intensity: 10,
        castShadow: true,
      });
      spots.push(lamp);
      blocker(s, x, 0, 1, 0.25, 0.25, 0.1);
    }
    if (!gl) {
      const receivers = [...frameShaders(s)].filter((code) =>
        code.includes("textureSampleCompareLevel("),
      );
      const bindings = receivers.map((code) => ({
        depth: code.match(/: texture_depth_2d\s*;/g)?.length ?? 0,
        comparisons: code.match(/: sampler_comparison\s*;/g)?.length ?? 0,
        textures: code.match(/@binding\([^)]*\)[^;]*:\s*texture_/g)?.length ?? 0,
      }));
      check(
        "the WebGPU receiver binds one comparison sampler and one atlas for all eight projections",
        bindings.length > 0 &&
          bindings.every(
            ({ depth, comparisons, textures }) =>
              depth === 1 && comparisons === 1 && textures > 0 && textures <= 16,
          ),
        bindings,
      );
    }
    const packed = await capture(s, "shadow-atlas-packed");
    const { atlas, shadows } = lighting(packed);
    const tiles = shadows.flatMap((row) => row.tiles ?? []);
    const lit = [48, 144, 240, 336].map((x) => rgb(packed, x, 122)[0]);
    const blocked = [48, 144, 240, 336].map((x) => rgb(packed, x, 96)[0]);
    const units = gl
      ? gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS)
      : s.devices.at(-1)!.limits.maxSampledTexturesPerShaderStage;
    check(
      "four cascades and four spots shade independently with one comparison sampler within 16 units",
      units >= 16 &&
        atlas?.samplers === 1 &&
        atlas.size === 4096 &&
        atlas.usedTexels === 8 * 1024 ** 2 &&
        shadows.length === 5 &&
        shadows[0]?.faces === 4 &&
        tiles.length === 8 &&
        new Set(tiles.map((tile) => tile.x + tile.y * atlas.size)).size === 8 &&
        tiles.every(
          (tile) =>
            tile.size === 1024 && tile.guard === 8 && tile.x % 1024 === 0 && tile.y % 1024 === 0,
        ) &&
        blocked.every((v) => v < 0.005) &&
        lit.every((v) => v > 0.5) &&
        (!gl || (comparisons === 1 && raw === 0 && samplers <= 16)),
      { units, atlas, tiles, samplers, comparisons, raw, blocked, lit },
    );
    for (const lamp of spots) world.set(lamp, Light3D, { shadowMode: "pcss", lightSize: 0.15 });
    const soft = await capture(s, "shadow-atlas-dual");
    const shadowed = [48, 144, 240, 336].map((x) => rgb(soft, x, 96)[0]);
    check(
      "the PCSS blocker and comparison views share a single depth image for every spot",
      lighting(soft).atlas?.samplers === (gl ? 2 : 1) &&
        shadowed.every((v) => v < 0.005) &&
        (!gl || (sameStorage && raw === 1 && comparisons === 1 && samplers <= 16)),
      { atlas: lighting(soft).atlas, samplers, comparisons, raw, sameStorage, shadowed },
    );
    const view = s.render.views[0]!;
    const request = {
      world: "presentation" as const,
      camera: view.camera,
      x: 48,
      y: 96,
      shadowMap: true,
      light: { domain: 1, entity: spots[0]! },
    };
    const inspect = async () => {
      const pixel = lighting(await capture(s, undefined, { pixel: request })).pixel;
      if (pixel?.status !== "measured")
        throw new Error("missing shadow preview: " + JSON.stringify(pixel));
      return pixel.shadowMap;
    };
    const preview = await inspect();
    const spot = preview?.faces[0];
    check(
      "a spot inspection reads its own tile after a PCSS replay",
      preview?.size === 64 &&
        preview.faces.length === 1 &&
        !!spot &&
        spot[32 * 64 + 32]! > 100 &&
        spot[0] === 0,
      { faces: preview?.faces.length, center: spot?.[32 * 64 + 32], corner: spot?.[0] },
    );
    world.set(spots[0]!, Light3D, { kind: "point", priority: 10 });
    const point = await inspect();
    const centers = point?.faces.map((face) => face[32 * 64 + 32]!);
    check(
      "the six point-light preview tiles publish the blocker on the negative Z face",
      centers?.length === 6 &&
        centers[5]! > 100 &&
        centers.slice(0, 5).every((value) => value === 0),
      { centers },
    );
    // Inspectors use Three's standalone shadow mask over an unshadowed surface.
    world.setField(wall, Primitive3D, "receiveShadow", false);
    const catcher = new Mesh(new PlaneGeometry(6, 3), new ShadowMaterial());
    catcher.position.z = 0.01;
    catcher.receiveShadow = true;
    const remove = (s.render as PixiRender).addSpatialOverlay((scene) => {
      scene.add(catcher);
      return () => scene.remove(catcher);
    });
    try {
      const overlay = await capture(s, "shadow-atlas-overlay");
      const colors = [48, 144, 240, 336].map((x) => [
        rgb(overlay, x, 96)[0],
        rgb(overlay, x, 122)[0],
      ]);
      check(
        "a native shadow mask sees the point, spot and cascade atlas projections",
        colors.every(([shade, clear]) => shade! < 0.01 && clear! > 0.5),
        { colors },
      );
    } finally {
      remove();
      catcher.material.dispose();
      catcher.geometry.dispose();
    }
  } finally {
    detach();
    helper.geometry.dispose();
    helper.material.dispose();
    s.dispose();
  }
}

async function stationary() {
  const s = await makeApp(384, 192, { graphics3D: "presentation", presentationEntities: 32 });
  const world = s.app.presentation;
  const live = new Map<number, number>();
  const stop = s.render.traceResources(({ owner, kind, bytes, id }) => {
    if (owner !== "spatial.shadow.atlas" && owner !== "spatial.shadow.static") return;
    if (kind === "create") live.set(id, bytes);
    if (kind === "release" || kind === "loss") live.delete(id);
  });
  try {
    const { eye } = camera(s, 3);
    const lamps = [];
    const walls = [];
    for (const x of [-1.5, 1.5]) {
      const lamp = world.spawn();
      addTransform3D(world, lamp, { x, z: 4 });
      world.add(lamp, Light3D, {
        kind: "directional",
        intensity: 1.5,
        // Red measures the sum. Green isolates the left light and blue the right.
        color: x < 0 ? 0xffff00 : 0xff00ff,
        shadowCascades: 1,
        shadowSize: 2.5,
        castShadow: true,
      });
      lamps.push(lamp);
      const fixed = blocker(s, x, 0.35, 1, 0.4, 0.4, 0.2);
      world.addTag(fixed, StaticTransform3D);
      walls.push(fixed);
    }
    const actor = blocker(s, -1.5, -0.45, 0.5, 0.4, 0.4, 0.2);
    const cold = await capture(s, "shadow-atlas-static");
    const held = await capture(s);
    const spatial = held.diagnostic.spatial!;
    check(
      "stationary directional projections reuse both static and mixed tiles without copies",
      lighting(cold).shadows.every((row) => row.static === "redrawn") &&
        lighting(held).shadows.every(
          (row) => row.static === "reused" && row.draws === 0 && row.composites === 0,
        ) &&
        spatial.shadowAtlasBytes === 4096 ** 2 * 4 &&
        spatial.cachedShadowBytes === 4096 ** 2 * 4 &&
        lighting(held).cost.shadowBytes === 2 * 4096 ** 2 * 4 &&
        live.size === 2 &&
        [...live.values()].every((bytes) => bytes === 4096 ** 2 * 4),
      {
        cold: lighting(cold).shadows,
        held: lighting(held).shadows,
        bytes: [spatial.shadowAtlasBytes, spatial.cachedShadowBytes],
        live: [...live],
      },
    );
    world.setField(actor, Transform3D, "x", -1);
    const moved = await capture(s, "shadow-atlas-moving");
    const [mixed, idle] = lighting(moved).shadows;
    check(
      "only the displaced silhouette is restored before a dynamic-only directional draw",
      mixed?.static === "reused" &&
        mixed.dynamic === "redrawn" &&
        mixed.draws === 1 &&
        mixed.composites === 1 &&
        idle?.draws === 0 &&
        idle.composites === 0 &&
        (lighting(moved).cost.compositeBytes ?? 0) > 0 &&
        lighting(moved).cost.compositeBytes! < 2048 ** 2 * 4 &&
        rgb(moved, 96, 125)[0] > rgb(held, 96, 125)[0] + 0.3 &&
        rgb(moved, 128, 125)[0] < rgb(held, 128, 125)[0] - 0.3,
      { mixed, idle, cost: lighting(moved).cost },
    );
    const oldIds = [...live.keys()];
    await s.loseGpu();
    const replacement = await capture(s, "shadow-atlas-recovered");
    compareLighting(
      "the first restored frame reproduces both directional tiles",
      replacement,
      moved,
    );
    check(
      "recovery replaces both atlas allocations and rebuilds their static depth",
      oldIds.length === 2 &&
        oldIds.every((id) => !live.has(id)) &&
        live.size === 2 &&
        replacement.diagnostic.resources!.deviceGeneration >
          moved.diagnostic.resources!.deviceGeneration &&
        lighting(replacement).shadows.every((row) => row.static === "redrawn") &&
        lighting(replacement).cost.shadowBytes === 2 * 4096 ** 2 * 4,
      { oldIds, live: [...live], shadows: lighting(replacement).shadows },
    );
    world.setField(actor, Primitive3D, "visible", false);
    const empty = await capture(s);
    const recovered = lighting(empty).shadows[0]!;
    check(
      "the last departing actor restores its footprint and releases the static atlas",
      live.size === 1 &&
        empty.diagnostic.spatial!.cachedShadowBytes === 0 &&
        recovered.static === "reused" &&
        recovered.dynamic === "empty" &&
        recovered.draws === 0 &&
        recovered.composites === 1 &&
        rgb(empty, 128, 125)[0] > rgb(moved, 128, 125)[0] + 0.3,
      { live: [...live], recovered },
    );
    world.setField(actor, Primitive3D, "visible", true);
    const returned = await capture(s);
    compareLighting("returning to a mixed tile preserves all static depth", returned, moved);
    const restored = lighting(returned).shadows[0]!;
    check(
      "the first returning actor saves the existing static tile and draws once",
      live.size === 2 &&
        restored.static === "reused" &&
        restored.dynamic === "redrawn" &&
        restored.draws === 1 &&
        restored.composites === 1,
      { live: [...live], restored },
    );
    world.set(actor, Transform3D, { x: 1.5, y: 0.35 });
    await capture(s);
    world.set(actor, Transform3D, { x: 1.1, y: -0.45 });
    const across = await capture(s, "shadow-atlas-reassigned");
    const shifted = lighting(across).shadows[1]!;
    check(
      "the second light restores its static wall after the first light returns a cache slot",
      shifted.static === "reused" &&
        shifted.composites === 1 &&
        shifted.draws === 1 &&
        rgb(across, 288, 74)[2] < 0.01 &&
        rgb(across, 262, 125)[2] < 0.01 &&
        rgb(moved, 262, 125)[2] > 0.3 &&
        rgb(across, 128, 125)[1] > 0.3 &&
        rgb(moved, 128, 125)[1] < 0.01,
      {
        shifted,
        fixed: rgb(across, 288, 74),
        actor: rgb(across, 262, 125),
        clear: rgb(across, 128, 125),
      },
    );
    world.setField(actor, Transform3D, "x", -1);
    compareLighting("cross-tile restores round-trip both silhouettes", await capture(s), moved);
    world.setField(walls[1]!, Transform3D, "x", 1.9);
    refreshTransform3D(world, walls[1]!);
    const wall = await capture(s);
    world.setField(lamps[0]!, Transform3D, "x", -1.45);
    const lamp = await capture(s);
    const [left, right] = lighting(wall).shadows;
    const [changed, retained] = lighting(lamp).shadows;
    check(
      "moving one wall or light only invalidates its own directional tile",
      left?.draws === 0 &&
        right?.reason === "static casters" &&
        right.draws === 1 &&
        changed?.reason === "projection" &&
        changed.static === "redrawn" &&
        retained?.draws === 0 &&
        rgb(wall, 288, 74)[0] > rgb(held, 288, 74)[0] + 0.3,
      { left, right, changed, retained },
    );
    world.setField(eye, Environment3D, "shadowCache", false);
    const full = await capture(s);
    compareLighting("incremental directional tiles match a full redraw", lamp, full);
    check(
      "disabling the cache releases its paired depth attachment",
      live.size === 1 &&
        full.diagnostic.spatial?.cachedShadowBytes === 0 &&
        lighting(full).cost.shadowBytes === 4096 ** 2 * 4,
      lighting(full).cost,
    );
    world.setField(eye, Environment3D, "shadowCache", true);
    await capture(s);
    world.setField(walls[1]!, Primitive3D, "visible", false);
    const hidden = await capture(s);
    const [other, removed] = lighting(hidden).shadows;
    check(
      "removing a member from a static batch preserves unaffected directional depth",
      other?.draws === 0 &&
        other.composites === 0 &&
        removed?.reason === "static casters" &&
        rgb(hidden, 314, 74)[0] > rgb(wall, 314, 74)[0] + 0.3,
      { other, removed },
    );
    world.setField(eye, Environment3D, "shadows", false);
    const off = await capture(s);
    check(
      "disabling the last shadow retires all shadow atlas storage",
      live.size === 0 &&
        off.diagnostic.spatial?.shadowAtlasBytes === 0 &&
        off.diagnostic.spatial.cachedShadowBytes === 0,
      { live: [...live], bytes: off.diagnostic.spatial?.shadowAtlasBytes },
    );
    for (const lamp of lamps) world.setField(lamp, Light3D, "intensity", 0);
    world.setField(eye, Environment3D, "shadows", true);
    const dark = await capture(s);
    check(
      "zero-intensity suns reserve no tiles or atlas storage",
      live.size === 0 && !lighting(dark).atlas && lighting(dark).shadows.length === 0,
      { live: [...live], shadows: lighting(dark).shadows },
    );
    s.render.setQuality("low");
    world.set(lamps[0]!, Light3D, { lowShadow: true, intensity: 1.5 });
    const low = await capture(s, "shadow-atlas-low-copy");
    const first = lighting(low);
    const area = 1024 ** 2;
    check(
      "a full low-tier tile retains static depth beneath a moving actor",
      first.atlas?.usedTexels === area &&
        first.shadows.length === 1 &&
        first.shadows[0]?.draws === 2 &&
        first.cost.compositeBytes === (BACKEND === "webgpu" ? area : 1020 ** 2) * 4 &&
        first.cost.shadowBytes === 2 * area * 4 &&
        live.size === 2 &&
        [...live.values()].every((bytes) => bytes === area * 4) &&
        rgb(low, 96, 74)[0] < 0.01 &&
        rgb(low, 128, 125)[0] < 0.01 &&
        rgb(low, 96, 125)[0] > 0.3,
      {
        live: [...live],
        atlas: first.atlas,
        shadows: first.shadows,
        cost: first.cost,
        fixed: rgb(low, 96, 74),
        actor: rgb(low, 128, 125),
        clear: rgb(low, 96, 125),
      },
    );
    world.setField(actor, Transform3D, "y", 0.35);
    const crossing = await capture(s);
    world.setField(eye, Environment3D, "shadowCache", false);
    compareLighting(
      "a restored low-tier footprint matches a fresh depth pass",
      crossing,
      await capture(s),
    );
    world.setField(actor, Transform3D, "y", -0.45);
    compareLighting(
      "a whole-atlas depth copy preserves the low-tier reference",
      low,
      await capture(s, "shadow-atlas-low-reference"),
    );
    world.set(lamps[1]!, Light3D, {
      kind: "point",
      intensity: 1.5,
      range: 6,
      occlusion: "required",
    });
    const compact = lighting(await capture(s));
    const [sun, point] = compact.shadows;
    check(
      "a low-tier sun steps down to keep all six faces of a required lamp",
      compact.atlas?.size === 1024 &&
        compact.atlas.usedTexels === 512 ** 2 + 6 * 128 ** 2 &&
        sun?.size === 512 &&
        sun.entity === lamps[0] &&
        point?.size === 128 &&
        point.entity === lamps[1] &&
        point.faces === 6 &&
        point.tiles?.length === 6,
      { atlas: compact.atlas, sun, point },
    );
  } finally {
    stop();
    s.dispose();
  }
}

/** Exercise real depth comparisons on a device opened without optional float filtering. */
export async function checkCoreShadow(device: GPUDevice) {
  const { SpatialRendererGPU } = await import("../src/three/rendererGPU");
  const { createShadowBlit, setupDirectionalShadow, ShadowCulling } =
    await import("../src/three/cascadesGPU");
  const renderer = new SpatialRendererGPU({ device, reversedDepthBuffer: true });
  renderer.drawingPipeline = new ShadowCulling();
  const target = new WebGLRenderTarget(64, 64);
  const scene = new ThreeScene();
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  const sun = new DirectionalLight(0xffffff, 3);
  const panel = new Mesh(new PlaneGeometry(2, 2), new MeshStandardMaterial());
  const box = new Mesh(new BoxGeometry(0.5, 0.5, 0.2), panel.material);
  const lights = new ViewLights();
  const cache = new ShadowCache();
  const blit = createShadowBlit(true);
  try {
    await renderer.init();
    renderer.shadowMap.enabled = true;
    camera.position.z = 3;
    sun.position.set(0, 0, 3);
    camera.updateMatrixWorld();
    prepareSpatialCamera(camera, renderer);
    panel.receiveShadow = true;
    box.castShadow = true;
    box.position.z = 1;
    box.updateMatrixWorld();
    scene.add(sun, sun.target, panel);
    lights.beginView(camera);
    lights.addDirectional(
      sun,
      true,
      true,
      {
        camera,
        quality: "high",
        strength: 1,
        range: undefined,
        setupDirectionalShadow,
      },
      0,
      0,
      sun.id,
    );
    setLightingView(scene, {
      camera,
      mode: "auto",
      quality: "high",
      probes: new LightProbeView3D(),
      shadows: cache,
    });
    const sample = shadowSample(sun);
    sample.mode = "pcss";
    sample.radius = 0.08;
    lights.admitLocal("high", 1, "auto", true, 512);
    cache.begin();
    cache.pcss = lights.pcss;
    cache.select(
      lights.projections,
      lights.layout,
      [{ root: box, layer: 0, surface: undefined }],
      camera,
      64,
      64,
      true,
    );
    cache.render(renderer, blit);
    renderer.setRenderTarget(target);
    renderer.render(scene, camera);
    const rgba = await renderer.readRenderTargetPixelsAsync(target, 0, 0, 64, 64);
    const shade = rgba[4 * (32 * 64 + 32)]!;
    const lit = rgba[4 * (32 * 64 + 56)]!;
    check(
      "depth32float PCSS keeps blocker loads and comparison sampling without float32 filtering",
      !device.features.has("float32-filterable") &&
        cache.active.texture.type === FloatType &&
        lights.pcss &&
        shade < 5 &&
        lit > 190,
      { shade, lit },
    );
  } finally {
    setLightingView(scene, undefined);
    cache.dispose();
    blit.dispose();
    sun.dispose();
    box.geometry.dispose();
    panel.geometry.dispose();
    panel.material.dispose();
    camera.dispose();
    target.dispose();
    scene.dispose();
    await renderer.dispose();
  }
}

/** Use the mobile cache budget with the actual device's depth format and copy path. */
export function checkMobileShadowCache(
  device: SpatialDevice,
  read: (texture: Texture) => (x: number, y: number) => number[],
) {
  const ledger = new PhysicalResourceLedger();
  const cache = new ShadowCache(ledger, true);
  const scene = new ThreeScene();
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  camera.position.z = 3;
  prepareSpatialCamera(camera, device.renderer);
  camera.updateMatrixWorld();
  const view = view3D({
    viewport: { x: 0, y: 0, width: 64, height: 64 },
    pose: { ...affine3D.identity(), m23: 3 },
    projection: { kind: "orthographic", height: 2, near: 0.1, far: 10 },
    clearColor: 0,
  });
  const lights = new ViewLights();
  const atmosphere = new Atmosphere(lights.cascades, device.createAtmosphere);
  const material = new MeshStandardMaterial();
  const wall = new Mesh(new PlaneGeometry(2, 2), material);
  wall.receiveShadow = true;
  scene.add(wall);
  const block = new BoxGeometry(0.2, 0.2, 0.1);
  const draws: Drawable[] = [];
  lights.beginView(camera);
  for (const x of [-0.5, 0.5]) {
    const light = new DirectionalLight(x < 0 ? 0xff0000 : 0x0000ff, 3);
    light.position.set(x, 0, 3);
    light.target.position.x = x;
    const lens = light.shadow.camera;
    lens.left = lens.bottom = -0.45;
    lens.right = lens.top = 0.45;
    lens.far = 10;
    lens.updateProjectionMatrix();
    scene.add(light, light.target);
    lights.addDirectional(
      light,
      true,
      true,
      {
        camera,
        quality: "high",
        strength: 1,
        range: undefined,
        setupDirectionalShadow: device.setupDirectionalShadow,
      },
      0,
      0,
      light.id,
    );
    for (const y of [0.25, -0.25]) {
      const root = new Mesh(block, material);
      root.position.set(x, y, 1);
      root.castShadow = true;
      root.updateMatrixWorld();
      draws.push({ root, layer: 0, staticCaster: y > 0, surface: undefined });
    }
  }
  lights.admitLocal("high", 1, "auto", true, 4096);
  const enabled = device.renderer.shadowMap.enabled;
  device.renderer.shadowMap.enabled = true;
  try {
    setLightingView(scene, {
      camera,
      mode: "auto",
      quality: "high",
      shadows: cache,
      probes: new LightProbeView3D(),
    });
    atmosphere.bind(scene, view, undefined, 0);
    const left = draws[1]!.root;
    const right = draws[3]!.root;
    const draw = (x: number) => {
      right.position.x = x;
      right.updateMatrixWorld();
      device.beginFrame(1 / 60, "high");
      const capture = new SpatialLightingCapture(view, undefined, 64, 64, {});
      cache.begin();
      cache.select(lights.projections, lights.layout, draws, camera, 64, 64, true, capture);
      const at = read(
        device.draw(scene, camera, scene, 64, 64, {
          clearColor: 0,
          clearAlpha: 1,
          exposure: 1,
          toneMapping: "linear",
        }),
      );
      cache.end();
      return {
        right: capture.report.shadows[1],
        fixed: at(48, 24)[2]!,
        center: at(48, 40)[2]!,
        edge: at(56, 40)[2]!,
      };
    };
    const cold = draw(0.5);
    const overflow = draw(0.75);
    const held = draw(0.75);
    const targets = ledger.snapshot().targets;
    check(
      "two mixed 2048 tiles share a 16 MiB mobile cache by redrawing the overflow",
      targets.live === 2 &&
        targets.estimatedBytes === (4096 ** 2 + 2048 ** 2) * 4 &&
        cold.center < 5 &&
        cold.edge > 180 &&
        overflow.fixed < 5 &&
        overflow.center > 180 &&
        overflow.edge < 5 &&
        overflow.right?.static === "redrawn" &&
        overflow.right.draws === 2 &&
        overflow.right.composites === 0 &&
        held.right?.draws === 0 &&
        held.right.composites === 0 &&
        held.edge < 5,
      { cold, overflow, held, targets },
    );
    left.visible = false;
    const promoted = draw(0.5);
    const moved = draw(0.75);
    right.visible = false;
    const restored = draw(0.75);
    check(
      "a returned cache slot saves clean static depth before the next dynamic draw",
      promoted.right?.composites === 1 &&
        promoted.center < 5 &&
        promoted.edge > 180 &&
        moved.right?.static === "reused" &&
        moved.right.draws === 1 &&
        moved.right.composites === 1 &&
        moved.center > 180 &&
        moved.edge < 5 &&
        moved.fixed < 5 &&
        restored.center > 180 &&
        restored.edge > 180 &&
        restored.fixed < 5 &&
        ledger.snapshot().targets.estimatedBytes === 4096 ** 2 * 4,
      { promoted, moved, restored },
    );
  } finally {
    device.renderer.shadowMap.enabled = enabled;
    atmosphere.clear(scene);
    setLightingView(scene, undefined);
    cache.dispose();
    device.release(scene);
    for (const { light } of lights.projections) light.dispose();
    camera.dispose();
    block.dispose();
    wall.geometry.dispose();
    material.dispose();
    scene.dispose();
  }
}

export async function shadowAtlas() {
  await packedLights();
  await stationary();
  await softness();
  await localSoftness();
  await grazing();
  await edge();
}
