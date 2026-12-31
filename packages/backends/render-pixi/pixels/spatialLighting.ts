import type { PublishedAssets } from "@takten/build/runtime";
import { Camera2D, Camera3D, LocalCamera } from "@takten/camera";
import {
  Cutaway3D,
  Environment3D,
  Light3D,
  LightProbeVolume3D,
  Model3D,
  ModelAnimation3D,
  Primitive3D,
  replaceLightProbeSource,
  Surface3D,
  VisibilityRange3D,
} from "@takten/graphics3d";
import {
  settleSpatialLighting,
  summarizeRenderDiagnostic,
  surfaceHandle,
  type SpatialLightingRequest,
  type SurfaceProgram,
} from "@takten/render";
import { addTransform3D, StaticTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { SRGBToLinear } from "three/src/math/ColorManagement.js";
import { check, shots } from "./report";
import { BACKEND, fetchFile, makeApp, type Scene } from "./scene";

declare const TEST_SHUTTER: SurfaceProgram;
declare const TEST_UNLIT_SHUTTER: SurfaceProgram;
declare const TEST_PERFORATED: SurfaceProgram;
declare const TEST_HORIZON_MASK: SurfaceProgram;

const linear = Float64Array.from({ length: 256 }, (_, i) => SRGBToLinear(i / 255));

export async function mountPanel(s: Scene, layer = 0, path = "red.probes") {
  const visual = s.app.presentation;
  const volume = visual.spawn();
  addTransform3D(visual, volume);
  visual.add(volume, LightProbeVolume3D, { source: "panel", intensity: 0.4, layer });
  replaceLightProbeSource(s.app, "panel", await (await fetchFile(path)).bytes());
  return volume;
}

export async function capture(s: Scene, name?: string, request: SpatialLightingRequest = {}) {
  s.render.requestFrameDiagnostic(undefined, request);
  if (s.app.executionPhase === "playing") s.app.stepN(1);
  s.app.frame(0);
  const diagnostic = s.render.consumeFrameDiagnostic();
  if (!diagnostic?.spatial || diagnostic.backend !== BACKEND)
    throw new Error("missing spatial draw on " + BACKEND);
  const image = await s.pixels("display");
  if (request.pixel) await settleSpatialLighting(diagnostic);
  if (name) shots[name] = image.png;
  if (BACKEND === "webgl2") {
    const gl = s.canvas.getContext("webgl2")!;
    const error = gl.getError();
    if (error !== gl.NO_ERROR)
      throw new Error("WebGL2 error " + error + " after " + (name ?? "lighting capture"));
  }
  return { rgba: image.all(), diagnostic, width: s.canvas.width };
}

type Picture = { rgba: Uint8ClampedArray; width: number };

export function rgb({ rgba, width }: Picture, x: number, y: number) {
  const offset = (y * width + x) * 4;
  return [linear[rgba[offset]!]!, linear[rgba[offset + 1]!]!, linear[rgba[offset + 2]!]!] as const;
}

export function compareLighting(name: string, actual: Picture, reference: Picture) {
  const { width, rgba } = actual;
  let largest = 0;
  let at = 0;
  let energy = 0;
  for (let i = 0; i < rgba.length; i++) {
    const error = Math.abs(rgba[i]! - reference.rgba[i]!);
    if (error > largest) {
      largest = error;
      at = i;
    }
    if (i % 4 !== 3) energy += Math.abs(linear[rgba[i]!]! - linear[reference.rgba[i]!]!);
  }
  check(name, width === reference.width && rgba.length === reference.rgba.length && largest <= 2, {
    largest,
    x: Math.floor(at / 4) % width,
    y: Math.floor(at / (4 * width)),
    meanLinearError: (4 * energy) / (3 * rgba.length),
  });
}

// Decode before subtracting the unlit frame. Neutral receivers use red by default.
export function patch({ rgba, width }: Picture, x: number, y: number, radius = 3, channel = 0) {
  const values = [];
  for (let j = y - radius; j <= y + radius; j++) {
    for (let i = x - radius; i <= x + radius; i++) {
      values.push(linear[rgba[(j * width + i) * 4 + channel]!]!);
    }
  }
  return values;
}

function illumination(off: Picture, shaded: Picture, clear: Picture, x: number, y: number) {
  const base = patch(off, x, y);
  const reference = patch(clear, x, y).map((n, i) => n - base[i]!);
  const fraction = patch(shaded, x, y).map((n, i) => (n - base[i]!) / reference[i]!);
  fraction.sort((a, b) => a - b);
  return {
    direct: Math.min(...reference),
    p05: fraction[Math.floor(0.05 * fraction.length)]!,
    p95: fraction[Math.ceil(0.95 * fraction.length) - 1]!,
  };
}

export function room(s: Scene) {
  const { world, render } = s;
  world.remove(s.camera, Camera2D);
  render.setQuality("high");
  const eye = world.spawn();
  addTransform3D(world, eye, { z: 10 });
  world.add(eye, Camera3D, { projection: "orthographic", height: 8, far: 30 });
  world.add(eye, Environment3D, { exposure: 1, toneMapping: "linear", localLights: "clustered" });
  const wall = world.spawn();
  addTransform3D(world, wall, { scaleX: 15, scaleY: 8 });
  world.add(wall, Primitive3D, { kind: "plane", receiveShadow: true });
  world.add(wall, Surface3D);
  const lamp = world.spawn();
  addTransform3D(world, lamp, { x: -3, z: 4 });
  world.addTag(lamp, StaticTransform3D);
  world.add(lamp, Light3D, {
    kind: "point",
    range: 12,
    intensity: 38,
    castShadow: true,
    occlusion: "required",
  });
  function box(x: number, y: number, z: number, scaleX: number, scaleY: number, scaleZ: number) {
    const e = world.spawn();
    addTransform3D(world, e, { x, y, z, scaleX, scaleY, scaleZ });
    world.add(e, Primitive3D, { castShadow: true, receiveShadow: true });
    world.add(e, Surface3D);
    return e;
  }
  // At z=2, the shadow of each jamb lands twice as far from the lamp on the back wall.
  const left = box(-1.9, 0, 2, 1.6, 3, 0.06);
  const right = box(0.65, 0, 2, 1.1, 3, 0.06);
  const floor = box(-4.1, 1.2, 2, 3, 0.1, 3);
  for (const e of [left, right, floor]) world.addTag(e, StaticTransform3D);
  const door = box(-0.5, 0, 2, 1.2, 2.1, 0.06);
  const swing = (angle: number) => {
    // Rotate the center around the hinge at the end of the left jamb.
    world.set(door, Transform3D, {
      x: -1.1 + 0.6 * Math.cos(angle),
      z: 2 - 0.6 * Math.sin(angle),
      qy: Math.sin(angle / 2),
      qw: Math.cos(angle / 2),
    });
  };
  const actor = box(-4, 0, 0.25, 0.65, 1.6, 0.5);
  box(-4, 2.4, 0.25, 0.65, 1.6, 0.5);
  return { eye, lamp, wall, right, door, actor, swing };
}

type Room = ReturnType<typeof room> & { frame: number };
type Emitter = "point" | "spot";

async function roomRoute(
  s: Scene,
  setup: Room,
  kind: Emitter,
  shadowCache: boolean,
  clear: Picture,
) {
  const { world, render } = s;
  const { eye, lamp, door, actor, right, swing, frame } = setup;
  const prefix = "lighting-" + kind + "-";
  const spatial = render.spatial;
  if (spatial.kind !== "rendered") throw new Error("missing spatial renderer");
  const pixel = {
    camera: eye,
    world: "game",
    x: 160,
    y: 80,
    light: { domain: 0, entity: lamp },
  } as const;
  world.set(eye, Environment3D, { shadowCache });
  const draw = (stage: string, request?: SpatialLightingRequest) =>
    capture(s, shadowCache ? prefix + stage : undefined, request);
  const closed = await draw("closed");
  const repeat = await capture(s);
  if (shadowCache) {
    s.frame();
    const normal = await s.pixels("display");
    compareLighting(
      kind + " draws the same image without diagnostics",
      { rgba: normal.all(), width: s.canvas.width },
      closed,
    );
    const step = s.app.stepIndex;
    s.app.setExecutionPhase("paused_idle");
    const paused = await capture(s, undefined, { pixel });
    s.app.setExecutionPhase("playing");
    compareLighting(kind + " preserves the displayed picture during inspection", paused, closed);
    const blocked = paused.diagnostic.spatial!.views[0]!.lighting?.pixel;
    check(
      kind + " blocked pixel agrees with the independent unshadowed frame during pause",
      step === s.app.stepIndex &&
        blocked?.status === "measured" &&
        blocked.encoding === "linear" &&
        blocked.light?.entity === lamp &&
        blocked.visibleFraction !== undefined &&
        blocked.visibleFraction < 0.01 &&
        !!blocked.withoutShadow &&
        Math.abs(blocked.withoutShadow[0] - rgb(clear, 160, 80)[0]) < 0.006,
      blocked ?? null,
    );
  }
  // The ray from (-3, 0, 4) through the far end of the door meets the wall at x≈2.
  swing(0.36);
  const half = await draw("half");
  swing(Math.PI / 2);
  const open = await draw("open", shadowCache ? { pixel } : undefined);
  const snapshot = world.snapshot();
  world.set(actor, Transform3D, { x: -0.5, z: 2, scaleZ: 0.2 });
  const crossing = await draw("crossing");
  world.set(actor, Transform3D, { y: 1.2 });
  const moved = await draw("moved");
  world.restore(snapshot);
  const ref = { world: "game" as const, entity: eye, seat: 0 };
  world.add(right, Cutaway3D, {
    mode: "dither",
    shadow: "keep",
    minCoverage: 0.5,
    feather: 0,
  });
  spatial.setCutaway(ref, {
    at: { x: 0.65, y: 0, z: 0 },
    radiusPixels: 14,
    groups: 1,
    fadeSeconds: 0,
  });
  const cut = await draw("cut");
  world.set(eye, Transform3D, { x: 0.5 });
  const shifted = await draw("shifted");
  world.set(eye, Transform3D, { x: 0 });
  world.set(right, Cutaway3D, { mode: "clip", shadow: "match", minCoverage: 0 });
  const matched = await draw("matched");
  spatial.setCutaway(ref, undefined);
  world.destroyImmediate(right);
  const removed = await draw("removed");
  world.restore(snapshot);
  const restored = await draw("restored");
  world.set(right, Surface3D, { alphaMode: "mask", texture: frame, opacity: 0.5 });
  const window = await draw("window");
  if (shadowCache) {
    const held = await capture(s);
    const shadow = held.diagnostic.spatial!.views[0]!.lighting!.shadows[0];
    check(kind + " reuses a stationary texture mask after upload", shadow?.draws === 0, shadow);
  }
  world.set(right, Surface3D, { opacity: 0.25 });
  const transparent = await draw("transparent");
  world.set(right, Surface3D, { opacity: 0.5 });
  const reset = await draw("reset");
  world.set(right, Surface3D, { opacity: 1, alphaCutoff: 1 });
  const unit = await draw("unit");
  // Neighboring panes share geometry and texture. Only the second pane's opacity
  // crosses its cutoff. Its shadow must update even though its transform is static.
  world.set(right, Surface3D, { alphaCutoff: 0.5 });
  const pane = world.spawn();
  addTransform3D(world, pane, { x: -0.5, z: 2, scaleX: 1.1, scaleY: 3, scaleZ: 0.06 });
  world.addTag(pane, StaticTransform3D);
  world.add(pane, Primitive3D, { castShadow: true, receiveShadow: true });
  world.add(pane, Surface3D, { alphaMode: "mask", texture: frame, opacity: 0.25 });
  const faded = await draw("faded");
  world.set(pane, Surface3D, { opacity: 0.5 });
  const opaque = await draw("opaque");
  world.restore(snapshot);
  const shutter = (program: SurfaceProgram) => {
    world.set(right, Surface3D, { shader: surfaceHandle(program), alphaMode: "mask" });
    return spatial.bindUniforms({ world: "game", entity: right }, program);
  };
  const litShutter = shutter(TEST_SHUTTER);
  litShutter.commit({ uniforms: { gap: 0.22 } });
  const gap = await draw("gap");
  // At 20 pixels/m the display moves the aperture left by 30 px. The lamp stays put.
  world.set(eye, Transform3D, { x: 1.5 });
  const shiftedGap = await draw("gap-shifted");
  world.set(eye, Transform3D, { x: 0 });
  litShutter.commit({ uniforms: { gap: 0 } });
  const sealed = await draw("sealed");
  shutter(TEST_UNLIT_SHUTTER).commit({ uniforms: { gap: 0.22 } });
  const unlitGap = await draw("unlit-gap");
  world.set(right, Surface3D, { shader: surfaceHandle(TEST_PERFORATED), alphaMode: "opaque" });
  spatial.bindUniforms({ world: "game", entity: right }, TEST_PERFORATED).commit({ uniforms: {} });
  const perforated = await draw("discard");
  world.restore(snapshot);
  swing(0);
  const shut = await draw("shut");
  world.destroyImmediate(door);
  const demolished = await draw("demolished");
  world.set(lamp, Transform3D, { x: -1.2 });
  const relocated = await draw("relocated");
  return {
    closed,
    repeat,
    half,
    open,
    crossing,
    moved,
    cut,
    shifted,
    matched,
    removed,
    restored,
    window,
    transparent,
    reset,
    unit,
    faded,
    opaque,
    gap,
    shiftedGap,
    sealed,
    unlitGap,
    perforated,
    shut,
    demolished,
    relocated,
  };
}

async function compareRoom(s: Scene, setup: Room, kind: Emitter) {
  const { world } = s;
  const { lamp, eye } = setup;
  const shadow = (image: Awaited<ReturnType<typeof capture>>) =>
    image.diagnostic.spatial?.views[0]?.lighting?.shadows.find((row) => row.entity === lamp);
  const prefix = "lighting-" + kind + "-";
  world.set(lamp, Light3D, { kind, intensity: 0, angle: 1.2 });
  const off = await capture(s, prefix + "off");
  world.set(lamp, Light3D, { intensity: 38 });
  world.set(eye, Environment3D, { shadows: false });
  const clear = await capture(s, prefix + "direct");
  world.set(eye, Environment3D, { shadows: true });
  const initial = world.snapshot();
  const trace = [];
  for (const opacity of [0, 0.5, 1]) {
    world.set(setup.right, Surface3D, { alphaMode: "hash", opacity });
    const frame = await capture(s);
    const values = patch(frame, 205, 80, 7);
    trace.push(values.reduce((a, b) => a + b, 0) / values.length);
  }
  check(
    kind + " hashed coverage casts a partial shadow",
    trace[0]! > trace[1]! + 0.003 && trace[1]! > trace[2]! + 0.003,
    trace,
  );

  // Run the complete route before forcing a redraw. Toggling the cache in the middle
  // would lose the history needed to reveal stale casters or a partial refresh.
  world.restore(initial);
  const cached = await roomRoute(s, setup, kind, true, clear);
  world.restore(initial);
  const fresh = await roomRoute(s, setup, kind, false, clear);
  world.restore(initial);
  for (const stage of Object.keys(cached) as (keyof typeof cached)[]) {
    compareLighting(kind + " " + stage + " agrees with a full redraw", cached[stage], fresh[stage]);
  }
  const { closed, repeat, half, open, crossing, moved, restored, relocated } = cached;
  compareLighting(kind + " holds an unchanged shadow", repeat, closed);
  compareLighting(kind + " restores the original open frame", restored, open);
  compareLighting(kind + " closes the door again", cached.shut, closed);
  const leak = illumination(off, closed, clear, 160, 80);
  const upstairs = illumination(off, closed, clear, 40, 32);
  const torso = illumination(off, closed, clear, 40, 80);
  check(
    kind + " lights the lower actor while the door and floor block direct light",
    [leak, upstairs].every((p) => p.direct > 0.05 && p.p95 < 0.01) &&
      torso.direct > 0.25 &&
      torso.p05 > 0.97,
    { leak, upstairs, torso },
  );

  const visible = open.diagnostic.spatial!.views[0]!.lighting?.pixel;
  check(
    kind + " contributes once at the open pixel",
    visible?.status === "measured" &&
      visible.encoding === "linear" &&
      visible.visibleFraction !== undefined &&
      Math.abs(visible.visibleFraction - 1) < 0.02 &&
      !!visible.contribution &&
      Math.abs(visible.contribution[0] - rgb(open, 160, 80)[0]) < 0.006,
    visible ?? null,
  );
  const left = illumination(off, half, clear, 149, 80);
  const rightSide = illumination(off, half, clear, 171, 80);
  const lit = illumination(off, open, clear, 149, 80);
  check(
    kind + " exposes only the open half of the door, then the whole passage",
    left.direct > 0.05 &&
      left.p95 < 0.01 &&
      rightSide.direct > 0.05 &&
      rightSide.p05 > 0.97 &&
      lit.p05 > 0.97,
    { left, rightSide, lit },
  );

  const first = shadow(closed);
  const held = shadow(repeat);
  const changed = shadow(moved);
  const redraw = shadow(fresh.moved);
  check(
    kind + " reuses static depth while moving casters redraw only their contribution",
    first?.faces === (kind === "point" ? 6 : 1) &&
      first.static === "redrawn" &&
      held?.static === "reused" &&
      held.dynamic === "reused" &&
      held.draws === 0 &&
      held.composites === 0 &&
      changed?.static === "reused" &&
      changed.dynamic === "redrawn" &&
      (changed.draws ?? 0) > 0 &&
      redraw?.static === "uncached" &&
      redraw.dynamic === "uncached",
    [first, held, changed, redraw],
  );
  const before = illumination(off, crossing, clear, 160, 80);
  const after = illumination(off, moved, clear, 160, 80);
  const next = illumination(off, moved, clear, 160, 32);
  check(
    kind + " moves the actor shadow and clears its old footprint",
    before.p95 < 0.01 && after.p05 > 0.97 && next.direct > 0.05 && next.p95 < 0.01,
    { before, after, next },
  );

  const { cut, shifted, matched, removed, demolished } = cached;
  const clearedDoor = illumination(off, demolished, clear, 160, 80);
  check(kind + " removes the closed door's shadow", clearedDoor.p05 > 0.97, clearedDoor);
  const shaded = illumination(off, cut, clear, 202, 80);
  const shiftedWall = rgb(shifted, 192, 80)[0];
  const clipped = illumination(off, matched, clear, 202, 80);
  const exposed = illumination(off, removed, clear, 202, 80);
  const rebuilt = illumination(off, restored, clear, 202, 80);
  const face = patch(cut, 133, 80, 6);
  check(
    kind + " keeps the solid shadow during a partial cutaway and restores it after demolition",
    Math.max(...face) - Math.min(...face) > 0.15 &&
      shaded.direct > 0.02 &&
      shaded.p95 < 0.01 &&
      shiftedWall < 0.005 &&
      clipped.p05 > 0.97 &&
      exposed.p05 > 0.97 &&
      rebuilt.p95 < 0.01,
    {
      shaded,
      shiftedWall,
      clipped,
      exposed,
      rebuilt,
      face: [Math.min(...face), Math.max(...face)],
    },
  );
  checkWindows(kind, cached, off, clear);
  const oldFootprint = rgb(closed, 202, 80)[0];
  const cleared = rgb(relocated, 202, 80)[0];
  const invalidated = shadow(relocated);
  check(
    kind + " clears the previous wall shadow after moving the lamp",
    oldFootprint < 0.005 && cleared > 0.05 && invalidated?.static === "redrawn",
    { oldFootprint, cleared, shadow: invalidated },
  );
  world.set(lamp, Transform3D, { scaleZ: 0 });
  const collapsed = await capture(s, prefix + "zero-axis");
  const lighting = collapsed.diagnostic.spatial!.views[0]!.lighting;
  const source = lighting?.lights.find((light) => light.entity === lamp);
  const spot = kind === "spot";
  check(
    kind + " handles a zero direction axis without losing the view",
    spot
      ? source?.decision === "invalid-direction" &&
          source.shadow === undefined &&
          !shadow(collapsed)
      : source?.decision === "admitted" &&
          source.shadow === "mapped" &&
          shadow(collapsed)?.faces === 6,
    source ?? null,
  );
  compareLighting(
    kind + " zero axis has the expected direct illumination",
    collapsed,
    spot ? off : closed,
  );
  world.set(lamp, Transform3D, { scaleZ: 1 });
  compareLighting(
    kind + " regains its previous coverage after scale recovery",
    await capture(s),
    closed,
  );
}

function checkWindows(
  kind: Emitter,
  cached: Awaited<ReturnType<typeof roomRoute>>,
  off: Picture,
  clear: Picture,
) {
  const { window } = cached;
  // The camera sees the panes at x=133 and x=110. Their shadows land at x=205 and x=160.
  const faces = [window, cached.unit, cached.gap, cached.unlitGap, cached.faded].map(
    (image) => rgb(image, 133, 103)[0],
  );
  faces.push(rgb(cached.opaque, 110, 103)[0]);
  const holes = [rgb(cached.transparent, 133, 103)[0], rgb(cached.faded, 110, 103)[0]];
  check(
    kind + " draws single, instanced and procedural panes at the alpha cutoff",
    faces.every((value) => value > 0.15) && holes.every((value) => value < 0.005),
    { faces, holes },
  );
  const hole = illumination(off, window, clear, 205, 80);
  const sill = illumination(off, window, clear, 205, 126);
  const unitSill = illumination(off, cached.unit, clear, 205, 126);
  const fadedSill = illumination(off, cached.transparent, clear, 205, 126);
  compareLighting(kind + " restores the single masked window after a fade", cached.reset, window);
  check(
    kind + " shines through an opening and stops at a sill exactly at the alpha cutoff",
    hole.p05 > 0.97 &&
      sill.direct > 0.015 &&
      sill.p95 < 0.01 &&
      unitSill.p95 < 0.01 &&
      fadedSill.p05 > 0.97,
    { hole, sill, unitSill, fadedSill },
  );
  const faint = illumination(off, cached.faded, clear, 160, 126);
  const solid = illumination(off, cached.opaque, clear, 160, 126);
  const neighbor = illumination(off, cached.faded, clear, 205, 126);
  const opening = illumination(off, cached.opaque, clear, 160, 80);
  const batches = cached.faded.diagnostic.spatial!.views[0]!.batches;
  check(
    kind + " tracks each masked instance below and at the alpha cutoff",
    batches?.some((b) => b.instances === 2 && b.draws > 1 && b.uploadedBytes > 0) === true &&
      faint.direct > 0.03 &&
      faint.p05 > 0.97 &&
      solid.p95 < 0.01 &&
      neighbor.p95 < 0.01 &&
      opening.p05 > 0.97,
    { faint, solid, neighbor, opening, batches },
  );
  const slot = illumination(off, cached.gap, clear, 205, 80);
  const rim = illumination(off, cached.gap, clear, 205, 126);
  const filled = illumination(off, cached.sealed, clear, 205, 80);
  check(
    kind + " applies a procedural opening to shadows when just the shader uniform changes",
    slot.direct > 0.02 && slot.p05 > 0.97 && rim.p95 < 0.01 && filled.p95 < 0.01,
    { slot, rim, filled },
  );
  const translated = rgb(cached.shiftedGap, 175, 80)[0];
  check(
    kind + " evaluates the screen-space aperture in the receiving camera",
    translated < 0.005 && rgb(cached.gap, 205, 80)[0] > 0.02,
    { translated, original: rgb(cached.gap, 205, 80)[0] },
  );
  for (const [label, image] of [
    ["unlit mask", cached.unlitGap],
    ["opaque discard", cached.perforated],
  ] as const) {
    const opening = illumination(off, image, clear, 205, 80);
    const border = illumination(off, image, clear, 205, 126);
    check(
      kind + " respects procedural coverage for " + label,
      opening.p05 > 0.97 && border.p95 < 0.01,
      { opening, border },
    );
  }
}

async function checkShadowBudget(s: Scene, { eye, lamp, wall }: Room) {
  const { world, render } = s;
  world.set(lamp, Light3D, { kind: "point", color: 0xff0000, priority: 1 });
  for (const [color, occlusion, priority] of [
    [0x00ff00, "required", 0],
    [0x0000ff, "optional", 2],
  ] as const) {
    const other = world.spawn();
    addTransform3D(world, other, { x: -3, z: 4 });
    world.add(other, Light3D, {
      kind: "spot",
      range: 12,
      angle: 1.2,
      intensity: 38,
      castShadow: true,
      occlusion,
      color,
      priority,
    });
  }
  render.setQuality("low");
  const sample = async (name: string) => {
    const frame = await capture(s, "lighting-budget-" + name);
    const view = frame.diagnostic.spatial!.views[0]!.lighting;
    return {
      wall: rgb(frame, 160, 80),
      actor: rgb(frame, 40, 80),
      edge: rgb(frame, 238, 80),
      lights: view?.lights,
      shadows: view?.shadows,
    };
  };
  const low = await sample("low");
  // The orthographic view ends at x=6 and y=4. Both the cone and the sphere
  // narrowly miss it, despite intersecting each frustum plane separately.
  const outside = world.spawn();
  addTransform3D(world, outside, { x: 7.5, z: 3 });
  world.add(outside, Light3D, {
    kind: "spot",
    angle: 0.1,
    range: 4,
    color: 0x00ff00,
    intensity: 38,
    priority: 3,
    castShadow: true,
    occlusion: "required",
  });
  const cone = await sample("outside");
  world.set(outside, Transform3D, { x: 6.8, y: 4.8 });
  world.set(outside, Light3D, { kind: "point", range: 1 });
  const corner = await sample("corner");
  world.set(outside, Transform3D, { x: 6.1, y: 0 });
  world.set(outside, Light3D, { kind: "spot", range: 4 });
  const grazing = await sample("grazing");
  check(
    "a required lamp takes the only shadow slot once its light reaches the view",
    [cone, corner].every(
      (image) =>
        image.actor[0] === low.actor[0] &&
        image.lights?.some((l) => l.entity === outside && l.decision === "frustum") &&
        image.lights.some((l) => l.entity === lamp && l.shadow === "mapped"),
    ) &&
      grazing.lights?.some((l) => l.entity === outside && l.shadow === "mapped") === true &&
      grazing.edge[1] > low.edge[1] + 0.05 &&
      grazing.actor[0] < 0.005,
    { cone, corner, grazing },
  );
  world.destroyImmediate(outside);
  world.set(wall, Primitive3D, { receiveShadow: false });
  const unshadowed = await sample("opt-out");
  world.set(wall, Primitive3D, { receiveShadow: true });
  render.setQuality("medium");
  const medium = await sample("medium");
  s.app.get(LocalCamera).setRange3D(eye, {
    far: 30,
    horizonStart: 25,
    horizonEnd: 30,
    shadowFadeStart: 12,
    shadowDistance: 15,
    shadowStrength: 0,
  });
  const unavailable = await sample("no-strength");
  world.set(eye, Environment3D, { shadows: false });
  const disabled = await sample("disabled");
  check(
    "required point occlusion takes the low shadow slot and leaves optional direct lighting",
    low.actor[0] > 0.35 &&
      low.actor[1] < 0.005 &&
      low.actor[2] > 0.35 &&
      low.wall[0] < 0.005 &&
      low.wall[1] < 0.005 &&
      low.wall[2] > 0.05 &&
      unshadowed.wall[0] > 0.05 &&
      low.lights?.some((l) => l.decision === "occlusion") === true,
    { low, unshadowed },
  );
  check(
    "medium maps both required lamps before higher-priority optional detail",
    medium.actor.every((c) => c > 0.35) &&
      medium.wall[0] < 0.005 &&
      medium.wall[1] < 0.005 &&
      medium.wall[2] > 0.05,
    medium,
  );
  check(
    "unverified required lights are suppressed unless the view explicitly switches shadows off",
    unavailable.actor[0] < 0.005 &&
      unavailable.actor[1] < 0.005 &&
      unavailable.actor[2] > 0.35 &&
      disabled.wall.every((c) => c > 0.05),
    { unavailable, disabled },
  );
}

async function sectionedRoof() {
  const s = await makeApp(128, 96, { graphics3D: "presentation", presentationEntities: 16 });
  try {
    s.world.remove(s.camera, Camera2D);
    s.render.setQuality("high");
    const world = s.app.presentation;
    const camera = world.spawn();
    // A 6 cm gap exposes any accidental reliance on camera distance.
    addTransform3D(world, camera, { z: 2.08 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 4, near: 0.01 });
    world.add(camera, Environment3D, { toneMapping: "linear" });
    const lamp = world.spawn();
    addTransform3D(world, lamp, { z: 4 });
    world.add(lamp, Light3D, { kind: "spot", intensity: 38, range: 10, castShadow: true });
    const room = world.spawn();
    addTransform3D(world, room, { scaleX: 6, scaleY: 4 });
    world.add(room, Primitive3D, { kind: "plane", receiveShadow: true });
    const roof = world.spawn();
    addTransform3D(world, roof, { z: 2, scaleZ: 0.04 });
    world.addTag(roof, StaticTransform3D);
    world.add(roof, Primitive3D, { castShadow: true });
    world.add(roof, Surface3D, { alphaMode: "mask", color: 0x00ff00 });
    world.add(roof, VisibilityRange3D);
    const pick = async () => {
      const { spatial, views } = s.render;
      const view = views[0];
      if (spatial.kind !== "rendered" || view?.kind !== "3d") throw new Error("missing roof view");
      const hit = await spatial.pick(view, 64, 48);
      return hit.kind === "hit" ? hit.entity : hit.kind;
    };
    const solid = await capture(s, "roof-solid");
    const before = await pick();
    world.setField(roof, VisibilityRange3D, "shadowOnly", true);
    const cut = await capture(s, "roof-cut");
    const after = await pick();
    const held = await capture(s);
    const shadow = held.diagnostic.spatial!.views[0]!.lighting!.shadows[0];
    world.setField(camera, Environment3D, "shadowCache", false);
    compareLighting("a shadow-only roof agrees with an uncached redraw", cut, await capture(s));
    world.setField(camera, Environment3D, "shadowCache", true);
    await capture(s);
    world.setField(roof, Surface3D, "opacity", 0.25);
    const perforated = await capture(s, "roof-masked");
    world.setField(roof, Surface3D, "opacity", 1);
    compareLighting("restoring the roof mask restores its shadow", cut, await capture(s));
    world.destroyImmediate(roof);
    const removed = await capture(s, "roof-removed");
    compareLighting(
      "a missing roof and a discarded roof expose the same room",
      removed,
      perforated,
    );
    const face = rgb(solid, 64, 48),
      shaded = rgb(cut, 64, 48),
      lit = rgb(removed, 64, 48);
    check(
      "a near roof reveals the pickable room and retains static shadows until demolition",
      before === roof &&
        after === room &&
        face[1] > 0.2 &&
        shaded[0] < 0.01 &&
        lit[0] > 0.1 &&
        shadow?.static === "reused" &&
        shadow.draws === 0,
      {
        before,
        after,
        roof,
        room,
        face,
        shaded,
        lit,
        shadow,
        cold: summarizeRenderDiagnostic(solid.diagnostic),
        warm: summarizeRenderDiagnostic(held.diagnostic),
      },
    );
  } finally {
    s.dispose();
  }
}

async function preparedShutter(program: SurfaceProgram) {
  const s = await makeApp(240, 160, { graphics3D: true });
  const { world, render } = s;
  try {
    const { eye, right } = room(s);
    const spatial = render.spatial;
    if (spatial.kind !== "rendered") throw new Error("missing spatial renderer");
    world.set(right, Surface3D, { shader: surfaceHandle(program), alphaMode: "mask" });
    spatial.bindUniforms({ world: "game", entity: right }, program).commit({
      uniforms: { gap: 0.22 },
    });
    await Effect.runPromise(render.prepare("startup"));
    const first = await capture(s, "lighting-startup-" + program.lighting);
    const slot = rgb(first, 205, 80)[0];
    const rim = rgb(first, 205, 126)[0];
    check(
      program.lighting + " uses the receiving viewport for the prepared shadow",
      slot > 0.02 && rim < 0.005,
      { slot, rim },
    );
    world.set(eye, Environment3D, { shadowCache: false });
    compareLighting(
      program.lighting + " warmed aperture matches a redraw",
      first,
      await capture(s),
    );
    if (program.lighting === "unlit") {
      world.set(eye, Environment3D, { shadowCache: true });
      world.add(right, Cutaway3D, { mode: "clip", minCoverage: 0 });
      spatial.setCutaway(
        { world: "game", entity: eye, seat: 0 },
        { at: { x: 0.65, y: 0, z: 0 }, radiusPixels: 6, groups: 1, fadeSeconds: 0 },
      );
      for (const shadow of ["keep", "match"] as const) {
        world.setField(right, Cutaway3D, "shadow", shadow);
        // The sampled rim lies outside the cut. Only its material threshold changes.
        const samples = [];
        for (const cutoff of [0.4, 0.6, 0.5]) {
          world.setField(right, Surface3D, "alphaCutoff", cutoff);
          const image = await capture(s);
          samples.push({ cutoff, face: rgb(image, 133, 103)[1], light: rgb(image, 205, 126)[0] });
        }
        check(
          shadow + " cutaway follows the unlit rim cutoff in both color and shadow",
          samples.every(({ cutoff, face, light }) =>
            cutoff <= 0.5 ? face > 0.5 && light < 0.005 : face < 0.005 && light > 0.02,
          ),
          samples,
        );
      }
    }
  } finally {
    s.dispose();
  }
}

async function horizonMask() {
  const s = await makeApp(300, 300, { graphics3D: true, presentationEntities: 16 });
  const { app, world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye);
    world.add(eye, Camera3D, { projection: "orthographic", height: 3, far: 12 });
    world.add(eye, Environment3D, { localLights: "clustered", toneMapping: "linear" });
    app.get(LocalCamera).setRange3D(eye, {
      far: 12,
      horizonStart: 6.1,
      horizonEnd: 7.1,
      shadowFadeStart: 8,
      shadowDistance: 10,
      shadowStrength: 1,
    });
    const lamp = world.spawn();
    addTransform3D(world, lamp, { x: -0.6 });
    world.add(lamp, Light3D, {
      kind: "point",
      range: 8,
      intensity: 12,
      castShadow: true,
      occlusion: "required",
    });
    const wall = world.spawn();
    addTransform3D(world, wall, { x: 0.24 });
    world.add(wall, Primitive3D, { kind: "plane", receiveShadow: true });
    const sheet = world.spawn();
    addTransform3D(world, sheet, { scaleX: 0.3, scaleY: 0.8 });
    world.addTag(sheet, StaticTransform3D);
    world.add(sheet, Primitive3D, { kind: "plane", castShadow: true });
    world.add(sheet, Surface3D, {
      shader: surfaceHandle(TEST_HORIZON_MASK),
      side: "double",
      alphaMode: "mask",
      alphaCutoff: 0.5,
    });
    if (render.spatial.kind !== "rendered") throw new Error("missing spatial renderer");
    render.spatial
      .bindUniforms({ world: "game", entity: sheet }, TEST_HORIZON_MASK)
      .commit({ uniforms: {} });
    const volume = await mountPanel(s);
    // 6.6 m is the exact mask boundary. At 256 m these distinct eye positions
    // round to the same absolute float32 value. The relative depths still differ.
    const distances = [6.59998, 6.600008, 6.6];
    for (const shift of [0, 256, 512.125]) {
      // A non-integral lamp-to-sheet distance also catches conversion through
      // rounded light-space coordinates, even near the world origin.
      world.setField(lamp, Transform3D, "z", shift === 0 ? 1.1 : shift + 1.05);
      world.setField(sheet, Transform3D, "z", shift + 0.05);
      world.setField(wall, Transform3D, "z", shift - 0.35);
      app.presentation.setField(volume, Transform3D, "z", shift);
      const at = (distance: number, name?: string) => {
        world.setField(eye, Transform3D, "z", shift + 0.05 + distance);
        return capture(s, name);
      };
      for (const enabled of [false, true]) {
        app.presentation.setField(volume, LightProbeVolume3D, "enabled", enabled);
        const label = "horizon-" + shift + (enabled ? "-probe" : "-plain");
        world.setField(eye, Environment3D, "shadowCache", true);
        const cached = [];
        for (const distance of distances) cached.push(await at(distance, label + "-" + distance));
        const held = await capture(s);
        const shadow = held.diagnostic.spatial!.views[0]!.lighting!.shadows[0];
        // The camera sees the green sheet at x=150. The ray from the lamp through
        // its center lands on the wall at x=174. Blue isolates direct light from the red probe.
        const samples = cached.map((image, i) => {
          const lighting = image.diagnostic.spatial!.views[0]!.lighting!;
          const [, green, blue] = rgb(image, 150, 150);
          const [red, , direct] = rgb(image, 174, 150);
          return {
            distance: distances[i]!,
            face: green - blue,
            direct,
            bounce: red - direct,
            mapped: lighting.shadows[0]?.entity === lamp,
            probe: lighting.probes.some((p) => p.entity === volume && p.decision === "admitted"),
          };
        });
        check(
          label + " keeps mask color and shadow in sync across the horizon cutoff",
          samples.every(
            ({ distance, face, direct, bounce, mapped, probe }) =>
              mapped &&
              probe === enabled &&
              (enabled ? bounce > 0.004 : Math.abs(bounce) < 0.001) &&
              (distance <= 6.6
                ? face > 0.15 && direct < 0.003
                : Math.abs(face) < 0.02 && direct > 0.01),
          ) && shadow?.draws === 0,
          { samples, shadow },
        );
        compareLighting(label + " holds the exact cutoff", held, cached.at(-1)!);
        world.setField(eye, Environment3D, "shadowCache", false);
        for (const [i, distance] of distances.entries())
          compareLighting(
            label + " at " + distance + " m matches a full redraw",
            cached[i]!,
            await at(distance),
          );
      }
    }
  } finally {
    s.dispose();
  }
}

export async function lightingRoom() {
  await sectionedRoof();
  await preparedShutter(TEST_SHUTTER);
  await preparedShutter(TEST_UNLIT_SHUTTER);
  await horizonMask();
  const s = await makeApp(240, 160, { graphics3D: true });
  try {
    const setup = { ...room(s), frame: s.assets.texture("frame") };
    await Effect.runPromise(s.assets.whenLoaded());
    await compareRoom(s, setup, "point");
    await compareRoom(s, setup, "spot");
    await checkShadowBudget(s, setup);
  } finally {
    s.dispose();
  }
}

/** The marked root stays fixed. Only skinning changes the shadow on the right side of the wall. */
export async function lightingSkin() {
  const published: PublishedAssets = await (await fetch("/published.json")).json();
  const s = await makeApp(256, 128, { graphics3D: true, published });
  const { world, render } = s;
  const atlasEvents: { kind: string; id: number; bytes: number }[] = [];
  const stop = render.traceResources(({ kind, owner, id, bytes }) => {
    if (owner === "spatial.shadow.atlas") atlasEvents.push({ kind, id, bytes });
  });
  try {
    const { eye, lamp, actor, door, right } = room(s);
    world.set(eye, Camera3D, { height: 4 });
    world.destroyImmediate(actor);
    world.destroyImmediate(door);
    world.destroyImmediate(right);
    world.set(lamp, Transform3D, { x: -3.5 });
    const model = world.spawn();
    addTransform3D(world, model, {
      x: 0.2,
      y: -0.65,
      z: 1.6,
      qy: Math.SQRT1_2,
      qw: Math.SQRT1_2,
      scaleX: 0.017,
      scaleY: 0.017,
      scaleZ: 0.017,
    });
    world.addTag(model, StaticTransform3D);
    world.add(model, Model3D, {
      source: s.assets.asset("model3d", "Fox.glb"),
      castShadow: true,
      receiveShadow: true,
    });
    world.add(model, ModelAnimation3D, { clip: "Walk", playing: false });
    await Effect.runPromise(s.assets.whenLoaded());
    await Effect.runPromise(render.prepare("startup"));
    const standing = await capture(s, "lighting-skin-standing");
    atlasEvents.length = 0;
    const preview = await Effect.runPromise(
      render
        .prepare({
          variants: [
            {
              kind: "model",
              id: "fox-shadow",
              revision: "1",
              path: "Fox.glb",
              passes: ["color", "shadow"],
            },
          ],
        })
        .pipe(
          Effect.map((lease) => lease.inspect()),
          Effect.scoped,
        ),
    );
    const [allocated, released] = atlasEvents;
    check(
      "a shadow recipe uses a temporary atlas and releases it after warming the displayed model",
      preview.kind === "ready" &&
        atlasEvents.length === 2 &&
        allocated?.kind === "create" &&
        allocated.bytes === 128 ** 2 * 4 &&
        released?.kind === "release" &&
        released.id === allocated.id,
      { preview, atlasEvents },
    );
    compareLighting(
      "model shadow preparation preserves the displayed light and pose",
      await capture(s),
      standing,
    );
    world.set(model, ModelAnimation3D, { seconds: 0.25 });
    const stride = await capture(s, "lighting-skin-stride");
    world.set(eye, Environment3D, { shadowCache: false });
    compareLighting(
      "a posed model under a fixed lamp agrees with an uncached shadow",
      stride,
      await capture(s),
    );
    world.set(eye, Environment3D, { shadows: false });
    const clear = await capture(s, "lighting-skin-direct");
    let changed = 0;
    let shaded = 0;
    // x > 1.5 m is beyond the model bounds. Only its projected silhouette can change there.
    for (let y = 0; y < 128; y++) {
      for (let x = 178; x < 256; x++) {
        const i = (y * 256 + x) * 4;
        if (Math.abs(stride.rgba[i]! - standing.rgba[i]!) > 20) changed++;
        if (clear.rgba[i]! - stride.rgba[i]! > 35) shaded++;
      }
    }
    const skinned = stride.diagnostic.spatial!.skinnedVertices;
    check(
      "animated joints move the shadow of a stationary imported model",
      (skinned ?? 0) > 0 && changed > 20 && shaded > 100,
      { skinned, changed, shaded },
    );
  } finally {
    stop();
    s.dispose();
  }
}
