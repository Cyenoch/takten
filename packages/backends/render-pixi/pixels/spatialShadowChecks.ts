import { Camera2D, Camera3D, LocalCamera } from "@takten/camera";
import {
  Cutaway3D,
  Environment3D,
  Light3D,
  Primitive3D,
  Surface3D,
  VisibilityRange3D,
} from "@takten/graphics3d";
import { surfaceHandle, type SurfaceProgram } from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import type { Renderer } from "three/webgpu";
import type { PixiRender } from "../src/index";
import { check, close, shots } from "./report";
import { BACKEND, makeApp, type Scene } from "./scene";

declare const TEST_SHADOW_RECEIVER: SurfaceProgram;

// A retired depth attachment can require a new pipeline object. Its shader
// source should match the one the driver compiled for the original view.
export function frameShaders(s: Scene) {
  const shaders = new Set<string>();
  if (BACKEND !== "webgpu") {
    s.frame();
    return shaders;
  }
  // Observe the actual r188 shader builders through its public debug callback.
  // Three types scene callbacks as WebGL on both renderers.
  const builders: { vertexShader?: string; fragmentShader?: string }[] = [];
  const detach = (s.render as PixiRender).addSpatialOverlay((scene) => {
    const previous = scene.onBeforeRender;
    let reset: (() => void) | undefined;
    scene.onBeforeRender = function (...args) {
      previous.apply(this, args);
      if (reset) return;
      const { debug } = args[0] as unknown as Renderer;
      const before = debug.onNodeBuilderCreated;
      debug.onNodeBuilderCreated = (builder, object) => {
        before?.(builder, object);
        builders.push(builder as { vertexShader?: string; fragmentShader?: string });
      };
      reset = () => {
        debug.onNodeBuilderCreated = before;
      };
    };
    return () => {
      reset?.();
      scene.onBeforeRender = previous;
    };
  });
  try {
    s.frame();
    for (const { vertexShader, fragmentShader } of builders) {
      if (vertexShader) shaders.add(vertexShader);
      if (fragmentShader) shaders.add(fragmentShader);
    }
    return shaders;
  } finally {
    detach();
  }
}

export async function cascadedShadows() {
  const s = await makeApp(480, 240, { graphics3D: true, presentationEntities: 16 });
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye);
    world.add(eye, Camera3D, { near: 1, far: 160, fovY: Math.PI / 2 });
    world.add(eye, Environment3D, { aoStrength: 0.8, toneMapping: "linear" });
    const range = {
      far: 160,
      horizonStart: 140,
      horizonEnd: 160,
      shadowFadeStart: 90,
      shadowDistance: 120,
      shadowStrength: 1,
    };
    const local = s.app.get(LocalCamera);
    local.setRange3D(eye, range);
    const sun = world.spawn();
    addTransform3D(world, sun, { qy: -Math.sin(Math.PI / 8), qw: Math.cos(Math.PI / 8) });
    world.add(sun, Light3D, {
      kind: "directional",
      intensity: 3,
      castShadow: true,
      shadowSize: 1,
      shadowFar: 120,
    });
    if (render.spatial.kind !== "rendered") throw new Error("missing 3D renderer");
    // Sample four separated view depths. The nearest caster lies behind the eye.
    const visuals = s.app.presentation;
    const boxes = [];
    for (const [index, depth] of [4, 16, 39, 105].entries()) {
      const x = (index - 1.5) * depth;
      const patch = world.spawn();
      addTransform3D(world, patch, { x, z: -depth, scaleX: depth * 0.7, scaleY: depth * 0.9 });
      world.add(patch, Primitive3D, { kind: "plane", receiveShadow: true });
      world.add(patch, Surface3D, { shader: surfaceHandle(TEST_SHADOW_RECEIVER) });
      render.spatial
        .bindUniforms({ world: "game", entity: patch }, TEST_SHADOW_RECEIVER)
        .commit({ uniforms: {} });
      const box = visuals.spawn();
      const offset = index === 0 ? 28 : depth * 0.45;
      addTransform3D(visuals, box, {
        x: x - offset,
        z: offset - depth,
        scaleX: depth * 0.09,
        scaleY: depth * 0.4,
        scaleZ: depth * 0.09,
      });
      visuals.add(box, Primitive3D, { castShadow: true });
      boxes.push(box);
    }
    const sample = async (name: string, xs = [60, 180, 300, 420]) => {
      render.requestFrameDiagnostic();
      const shaders = frameShaders(s);
      const { targetBytes } = render.consumeFrameDiagnostic()!.spatial!;
      const { at, png } = await s.pixels();
      shots[name] = png;
      return {
        shaders,
        values: xs.map((x) => at(x, 120)[0]!),
        right: xs.map((x) => at(x + 9, 120)[0]!),
        edge: Array.from({ length: 10 }, (_, i) => at(44 + i, 120)[0]!),
        targetBytes,
      };
    };
    const shaded = await sample("cascades");
    world.set(eye, Transform3D, { x: 0.001 });
    const pan = await sample("cascades-pan");
    const yaw = 0.045;
    world.set(eye, Transform3D, { x: 0, qy: Math.sin(yaw / 2), qw: Math.cos(yaw / 2) });
    const orbit = await sample(
      "cascades-turned",
      [-1.5, -0.5, 0.5, 1.5].map((x) =>
        Math.round(240 + (120 * (x + Math.tan(yaw))) / (1 - x * Math.tan(yaw))),
      ),
    );
    world.set(eye, Transform3D, { qy: 0, qw: 1 });
    world.set(sun, Light3D, { shadowNormalBias: 0.2 });
    const offset = await sample("cascades-offset");
    world.set(sun, Light3D, { shadowNormalBias: 0, shadowCasterMargin: 0 });
    const clipped = await sample("cascades-margin-zero");
    world.set(eye, Environment3D, { shadows: false });
    const off = await sample("cascades-off");
    check(
      "four depth slices shade custom PBR receivers, including a caster behind the eye and a fading far shadow",
      shaded.values.slice(0, 3).every((v) => v < 12) &&
        shaded.values[3]! > 70 &&
        shaded.values[3]! < off.values[3]! - 20 &&
        off.values.every((v) => v > 140) &&
        orbit.values.slice(0, 3).every((v) => v < 12) &&
        orbit.values[3]! < shaded.values[3]! - 20,
      { shaded, off, orbit },
    );
    check(
      "world-space normal offset grows with texel size through distant splits",
      offset.right.slice(0, 3).every((v, i) => v > shaded.right[i]! + 50),
      { shaded, offset },
    );
    check(
      "sub-texel panning holds a filtered edge and the caster margin recovers the clipped shadow",
      shaded.edge.some((v) => v < 20) &&
        shaded.edge.some((v) => v > 150) &&
        shaded.edge.every((v, i) => Math.abs(v - pan.edge[i]!) < 16) &&
        clipped.values[0]! > 150 &&
        clipped.values[1]! < 12,
      { shaded, pan, clipped },
    );
    check(
      "four cascades share one high-tier depth atlas and retire when disabled",
      shaded.targetBytes - off.targetBytes === 4096 * 4096 * 4,
      { shaded, off },
    );
    world.set(eye, Environment3D, { shadows: true });
    world.set(sun, Light3D, { shadowCasterMargin: 40 });
    const resumed = await sample("cascades-enabled");
    if (BACKEND === "webgpu") {
      const changed = [...resumed.shaders].filter((code) => !shaded.shaders.has(code)).length;
      check(
        "restoring cascades reuses the original WebGPU shader sources",
        shaded.shaders.size > 0 && changed === 0,
        { initial: shaded.shaders.size, restored: resumed.shaders.size, changed },
      );
      render.requestFrameDiagnostic();
      s.app.frame(0);
      const { programsCompiled } = render.consumeFrameDiagnostic()!.stats;
      check("the next frame reuses the restored cascade pipelines", programsCompiled === 0, {
        programsCompiled,
      });
    }
    render.setQuality("medium");
    const medium = await sample("cascades-medium");
    render.setQuality("low");
    const low = await sample("cascades-low");
    render.setQuality("high");
    const high = await sample("cascades-high");
    check(
      "a static scene recovers shadows after re-enabling and switching high, medium and low tiers",
      [resumed, high].every(
        (p) => p.targetBytes === shaded.targetBytes && p.values.join() === shaded.values.join(),
      ) &&
        low.values.every((v) => v > 140) &&
        medium.values[1]! < 12 &&
        medium.values[2]! < 12,
      { resumed, medium, low, high },
    );
    // Split at 21. From depth 11 to 21 the second map covers a caster
    // beyond the first map's near plane. The receiver at 16 lies halfway.
    visuals.set(boxes[1]!, Transform3D, { x: -68, z: 44, scaleX: 4, scaleZ: 4 });
    visuals.add(boxes[1]!, VisibilityRange3D, { shadowFar: 100 });
    world.set(sun, Light3D, {
      shadowCascades: 2,
      shadowSplitLambda: (60.5 - 21) / (60.5 - Math.sqrt(120)),
      shadowCascadeBlend: 0,
      shadowCasterMargin: 0,
    });
    const firstOnly = await sample("cascades-hard");
    world.set(sun, Light3D, { shadowCascadeBlend: 0.5 });
    const blend = await sample("cascades-blend");
    world.set(sun, Light3D, { shadowSplitLambda: 1 });
    const nextOnly = await sample("cascades-next");
    visuals.set(boxes[1]!, VisibilityRange3D, { shadowFar: 50 });
    const retired = await sample("cascades-shadow-far");
    check(
      "a receiver halfway through a split blends both shadows and respects the caster visibility range",
      firstOnly.values[1]! > 150 &&
        blend.values[1]! > 110 &&
        blend.values[1]! < 160 &&
        nextOnly.values[1]! < 12 &&
        retired.values[1]! > 150,
      { firstOnly, blend, nextOnly, retired },
    );
    // Both cameras frame the first patch. Only the left seat's light is cascaded.
    world.set(sun, Light3D, {
      layer: 1,
      shadowCascades: 3,
      shadowSplitLambda: 0.75,
      shadowCascadeBlend: 0.1,
      shadowCasterMargin: 60,
    });
    const single = world.spawn();
    addTransform3D(world, single, {
      x: -39,
      z: 29,
      qy: -Math.sin(Math.PI / 8),
      qw: Math.cos(Math.PI / 8),
    });
    world.add(single, Light3D, {
      layer: 2,
      kind: "directional",
      intensity: 3,
      castShadow: true,
      shadowSize: 8,
      shadowCascades: 1,
    });
    const right = world.spawn();
    const projection = {
      projection: "orthographic" as const,
      height: 2,
      viewportWidth: 0.5,
      near: 1,
      far: 160,
    };
    world.set(eye, Transform3D, { x: -6 });
    world.set(eye, Camera3D, { ...projection, order: -1, layerMask: 3 });
    addTransform3D(world, right, { x: -6 });
    world.add(right, Camera3D, { ...projection, viewportX: 0.5, layerMask: 5 });
    const fade = { ...range, shadowFadeStart: 3, shadowDistance: 5 };
    local.setRange3D(eye, fade);
    const seats = [120, 360];
    const split = await sample("cascades-split", seats);
    local.setRange3D(right, fade);
    local.setRange3D(eye, range);
    world.set(right, Camera3D, { order: -2 });
    const reversed = await sample("cascades-reversed", seats);
    await s.loseGpu();
    const restored = await sample("cascades-restored", seats);
    check(
      "three cascades and a single map keep their own atmospheric fade in both view orders after restore",
      split.values[0]! > 110 &&
        split.values[0]! < 160 &&
        split.values[1]! < 12 &&
        [reversed, restored].every(
          (p) => p.values[0]! < 12 && p.values[1]! > 110 && p.values[1]! < 160,
        ),
      { split, reversed, restored },
    );
    world.set(right, Camera3D, { layerMask: 3 });
    const shared = await sample("cascades-shared", seats);
    const repeated = await sample("cascades-repeated", seats);
    world.set(right, Camera3D, { order: 0 });
    const swapped = await sample("cascades-swapped", seats);
    check(
      "two views of the same directional light fit separate depth ranges",
      [shared, repeated, swapped].every(
        (p) => p.values[0]! < 12 && p.values[1]! > 110 && p.values[1]! < 160,
      ),
      { shared, repeated, swapped },
    );
    world.set(eye, Camera3D, { layerMask: 7 });
    world.set(right, Camera3D, { layerMask: 7 });
    const mixed = await sample("cascades-mixed", seats);
    world.set(single, Transform3D, { x: -29 });
    const moved = await sample("cascades-mixed-moved", seats);
    check(
      "cascades and a single map sharing one material follow their own lights",
      mixed.values[0]! < 12 &&
        mixed.values[1]! > 170 &&
        moved.values[0]! > 170 &&
        moved.values[1]! > mixed.values[1]! + 15,
      { mixed, moved },
    );

    // Both seats share the light, but only the left seat sees the first caster.
    world.destroyImmediate(sun);
    world.set(single, Transform3D, { x: -39 });
    visuals.set(boxes[0]!, Primitive3D, { layer: 1 });
    world.set(right, Camera3D, { layerMask: 5 });
    local.setRange3D(right, range);
    const readSeats = async (source: "display" | "screenshot") => {
      const { at } = await s.pixels(source);
      return seats.map((x) => at(x, 120));
    };
    for (const first of ["left", "right"]) {
      world.set(right, Camera3D, { order: first === "left" ? 0 : -2 });
      s.frame();
      const display = await readSeats("display");
      const screenshot = await readSeats("screenshot");
      check(
        `a single directional light preserves each view's caster layers on replay with the ${first} camera first`,
        display[0]![0]! < 12 && display[1]![0]! > 150 && close(display, screenshot),
        { display, screenshot },
      );
    }
  } finally {
    s.dispose();
  }
}

export async function localShadows() {
  const s = await makeApp(400, 80, { graphics3D: true, presentationEntities: 16 });
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("medium");
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2 });
    world.add(camera, Environment3D, { toneMapping: "linear" });
    const wall = world.spawn();
    addTransform3D(world, wall, { scaleX: 10, scaleY: 2 });
    world.add(wall, Primitive3D, { kind: "plane", receiveShadow: true });
    world.add(wall, Surface3D, { shader: surfaceHandle(TEST_SHADOW_RECEIVER) });
    if (render.spatial.kind !== "rendered") throw new Error("missing 3D renderer");
    render.spatial
      .bindUniforms({ world: "game", entity: wall }, TEST_SHADOW_RECEIVER)
      .commit({ uniforms: {} });

    // Five separate pools of light on the wall. Each box sits halfway to its spot.
    const yaw = -Math.atan(0.5) / 2;
    const lamps = [-4, -2, 0, 2, 4, 0].map((x, i) => {
      const lamp = world.spawn();
      const behind = i === 5;
      addTransform3D(world, lamp, {
        x: x - 1,
        z: behind ? 12 : 2,
        qy: Math.sin(yaw),
        qw: Math.cos(yaw),
      });
      world.add(lamp, Light3D, {
        kind: "spot",
        castShadow: true,
        intensity: behind ? 5000 : 20,
        priority: behind ? 10 : i === 1 || i === 3 ? 1 : 0,
        angle: 0.25,
        range: 4,
      });
      const box = world.spawn();
      addTransform3D(world, box, {
        x: x - 0.5,
        z: behind ? 11 : 1,
        scaleX: 0.25,
        scaleY: 0.4,
        scaleZ: 0.25,
      });
      world.add(box, Primitive3D, { castShadow: true });
      return { lamp, box };
    });
    const sample = async (name: string) => {
      render.requestFrameDiagnostic();
      s.frame();
      const { targetBytes, views } = render.consumeFrameDiagnostic()!.spatial!;
      const batch = views[0]!.batches?.find((draw) => draw.instances === 2)?.draws;
      const { at, png } = await s.pixels();
      shots[name] = png;
      return { values: [40, 120, 200, 280, 360].map((x) => at(x, 40)[0]!), targetBytes, batch };
    };
    const first = await sample("spots");
    world.set(lamps[4]!.lamp, Light3D, { priority: 4 });
    world.set(lamps[1]!.lamp, Light3D, { priority: 2 });
    const moved = await sample("spots-reprioritized");
    render.setQuality("high");
    const enlarged = await sample("spots-high");
    render.setQuality("medium");
    const reduced = await sample("spots-resized");
    world.set(camera, Environment3D, { shadows: false });
    const disabled = await sample("spots-off");
    render.setQuality("high");
    const highDisabled = await sample("spots-high-off");
    render.setQuality("medium");
    check(
      "only two prioritized spots shade the PBR wall while the other pools stay lit",
      first.values.every((value, i) => (i === 1 || i === 3 ? value < 10 : value > 150)) &&
        moved.values.every((value, i) => (i === 1 || i === 4 ? value < 10 : value > 150)) &&
        disabled.values.every((value) => value > 150),
      { first, moved, disabled },
    );
    check(
      "switching quality resizes existing spot maps and retires surplus casters",
      enlarged.values.filter((value) => value < 10).length === 4 &&
        enlarged.targetBytes - highDisabled.targetBytes === 4096 * 4096 * 4 &&
        reduced.values.every((value, i) => (i === 1 || i === 4 ? value < 10 : value > 150)) &&
        reduced.targetBytes === first.targetBytes,
      { enlarged, reduced, highDisabled },
    );
    check(
      "reassigning and disabling spots charges exactly one medium-tier depth atlas",
      first.targetBytes === moved.targetBytes &&
        first.targetBytes - disabled.targetBytes === 2048 * 2048 * 4,
      { first, moved, disabled },
    );
    world.set(camera, Environment3D, { shadows: true });
    for (const { lamp } of lamps) world.destroyImmediate(lamp);
    const point = world.spawn();
    addTransform3D(world, point, { x: -1, z: 2 });
    world.add(point, Light3D, { kind: "point", range: 4, castShadow: true, intensity: 20 });
    const medium = await sample("point-medium");
    render.setQuality("high");
    const high = await sample("point-high");
    await s.loseGpu();
    const restored = await sample("point-restored");
    const ref = { world: "game" as const, entity: camera, seat: 0 };
    world.add(lamps[2]!.box, Cutaway3D, { mode: "clip", shadow: "match", feather: 0 });
    render.spatial.setCutaway(ref, {
      at: { x: -0.5, y: 0, z: 0 },
      radiusPixels: 15,
      groups: 1,
      fadeSeconds: 0,
    });
    const cut = await sample("point-cut");
    world.set(lamps[2]!.box, Cutaway3D, { shadow: "keep" });
    const kept = await sample("point-keep");
    check(
      "a cutaway can match or keep the point light shadow",
      cut.values[2]! > 150 && kept.values[2]! < 10,
      { cut, kept },
    );
    render.spatial.setCutaway(ref, undefined);
    world.set(lamps[2]!.box, Transform3D, { y: 1 });
    const uncovered = await sample("point-moved");
    world.set(point, Light3D, { castShadow: false });
    const direct = await sample("point-direct");
    check(
      "a high-tier point shadow tracks moving geometry and survives device replacement",
      medium.values[2]! > 150 &&
        high.values[2]! < 10 &&
        restored.values[2]! < 10 &&
        uncovered.values[2]! > 150 &&
        direct.values[2]! > 150,
      { medium, high, restored, uncovered, direct },
    );
    check(
      "six point-light faces share one high-tier depth atlas",
      restored.targetBytes - direct.targetBytes === 4096 * 4096 * 4,
      { restored, direct },
    );

    // The batch sphere spans the wall. Only the raised lamp can project
    // either off-screen member onto the visible half of the wall.
    const visuals = s.app.presentation;
    const outside = [-2, 2].map((y) => {
      const box = visuals.spawn();
      addTransform3D(visuals, box, { x: -0.5, y, z: 1, scaleX: 0.4, scaleY: 0.4, scaleZ: 0.4 });
      visuals.add(box, Primitive3D, { castShadow: true });
      visuals.add(box, VisibilityRange3D, { shadowFar: 10 });
      return box;
    });
    world.set(point, Light3D, { castShadow: true, intensity: 200, range: 6 });
    const away = await sample("point-outside");
    world.set(point, Transform3D, { y: 4 });
    const crossing = await sample("point-crossing");
    world.set(point, Transform3D, { y: 0 });
    const clear = await sample("point-clear");
    check(
      "a shadow-only batch submits only when a member can shade the wall",
      away.batch === 0 &&
        away.values[2]! > 150 &&
        crossing.batch! > 0 &&
        crossing.values[2]! < 10 &&
        clear.batch === 0 &&
        clear.values[2]! === away.values[2]!,
      { away, crossing, clear },
    );
    for (const box of outside) visuals.destroyImmediate(box);

    // The caster is outside both cameras, but lies on the line from the light to the wall center.
    world.set(camera, Camera3D, { viewportWidth: 0.5, order: -1 });
    const second = world.spawn();
    addTransform3D(world, second, { z: 4 });
    world.add(second, Camera3D, {
      projection: "orthographic",
      height: 2,
      viewportX: 0.5,
      viewportWidth: 0.5,
    });
    world.add(second, Environment3D, { shadows: false, toneMapping: "linear" });
    world.set(point, Transform3D, { x: -6 });
    world.set(point, Light3D, { castShadow: true, intensity: 2000, range: 10 });
    const occluder = lamps[2]!.box;
    for (const { box } of lamps) if (box !== occluder) world.destroyImmediate(box);
    world.set(occluder, Transform3D, { x: -3, y: 0 });
    world.add(occluder, Surface3D, { shader: surfaceHandle(TEST_SHADOW_RECEIVER) });
    render.spatial
      .bindUniforms({ world: "game", entity: occluder }, TEST_SHADOW_RECEIVER)
      .commit({ uniforms: {} });
    const split = async (name: string) => {
      render.requestFrameDiagnostic();
      s.frame();
      const { targetBytes } = render.consumeFrameDiagnostic()!.spatial!;
      const { at, png } = await s.pixels();
      shots[name] = png;
      return { left: at(100, 40)[0]!, right: at(300, 40)[0]!, targetBytes };
    };
    const splitView = await split("shadow-split");
    const main = render.views.find((v) => v.camera === camera);
    if (main?.kind !== "3d") throw new Error("missing shadow view");
    const hit = await render.spatial.pick(main, 100, 40);
    world.set(camera, Environment3D, { shadows: false });
    const off = await split("shadow-split-off");
    world.set(second, Environment3D, { shadows: true });
    const reversed = await split("shadow-split-reversed");
    world.set(second, Camera3D, { order: -2 });
    const reordered = await split("shadow-split-reordered");
    check(
      "an off-screen PBR caster shades just one camera and leaves the visible wall pickable",
      splitView.left < 10 &&
        splitView.right > 150 &&
        off.left > 150 &&
        hit.kind === "hit" &&
        hit.entity === wall,
      { splitView, off, hit: hit.kind },
    );
    check(
      "a retired point shadow reappears on the other view in either draw order",
      [reversed, reordered].every(
        (sample) =>
          sample.left > 150 && sample.right < 10 && sample.targetBytes === splitView.targetBytes,
      ),
      { reversed, reordered },
    );
    check(
      "the last view cannot retire a map used by an earlier view in the same frame",
      splitView.targetBytes - off.targetBytes === 4096 * 4096 * 4,
      { splitView, off },
    );
  } finally {
    s.dispose();
  }
}
