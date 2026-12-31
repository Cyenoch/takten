import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { authoring as camera } from "@takten/camera/authoring";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { entitySlot } from "@takten/ecs";
import { affine3D } from "@takten/math";
import { headlessRender, Render, SpatialLightingCapture, view3D } from "@takten/render";
import {
  buildScene,
  ComponentRegistry,
  enterScene,
  parseDocument,
  presentationPart,
  provideScenes,
  refreshScenePresentation,
  resolveDocument,
  scenesPlugin,
} from "@takten/scene";
import { spritePlugin } from "@takten/sprite";
import { addTransform3D, ChildOf, Transform3D, transformPlugin } from "@takten/transform";
import { authoring as transform } from "@takten/transform/authoring";
import { Effect, Exit, Scope } from "effect";
import { authoring } from "./authoring";
import {
  beginLightProbeLoad,
  encodeLightProbeData,
  graphics3D,
  IndoorSky3D,
  Interior3D,
  LightProbeView3D,
  lightProbeVersion,
  LightProbeVolume3D,
  probeDepthMax,
  probeReference,
  probePlaneStart,
  probeRows,
  readLightProbeData,
  replaceLightProbeSource,
  sampleLightProbe3D,
  tryLightProbeSource,
} from "./index";

const registry = new ComponentRegistry({ names: { layer: ["actors"] } }).use(
  transform,
  camera,
  authoring,
);

test("a presentation probe volume needs a named source and a positioned, nonsingular box", () => {
  function scene(probe: object, pose: object | null = {}, parent = {}) {
    const lamp = {
      domain: "presentation",
      parent: "root",
      ...(pose && { Transform3D: pose }),
      LightProbeVolume3D: probe,
    };
    const file = "workshop.scene";
    const doc = parseDocument(
      JSON.stringify({ entities: { lamp, root: { Transform3D: parent } } }),
      file,
      registry,
    );
    return buildScene(file, { registry, documents: new Map([[file, doc]]) });
  }
  const valid = scene({ source: "hall", intensity: 0.5, layer: "actors" });
  expect(valid.presentation!.entities[0]!.components.LightProbeVolume3D).toMatchObject({
    source: "hall",
    intensity: 0.5,
  });
  expect(() => scene({})).toThrow(/source/);
  expect(() => scene({ source: " " })).toThrow(/source/);
  expect(() => scene({ source: "\ud800" })).toThrow(/source/);
  expect(() => scene({ source: "hall", intensity: -1 })).toThrow(/intensity/);
  expect(() => scene({ source: "hall" }, null)).toThrow(/Transform3D/);
  expect(() => scene({ source: "hall" }, { scaleX: 0 })).toThrow(/scaleX|singular/);
  expect(() => scene({ source: "hall" }, {}, { scaleZ: 0 })).toThrow(/root.*scaleZ/);
  const rotation = { qz: 0.5, qw: Math.sqrt(0.75) };
  expect(() => scene({ source: "hall" }, rotation, { scaleY: 1e-15 })).toThrow(
    /lamp.*LightProbeVolume3D/,
  );
  expect(() => scene({ source: "hall" }, rotation, { scaleY: -0.75 })).not.toThrow();
  expect(() => scene({ source: "hall" }, { scaleY: 1e-49 })).toThrow(/LightProbeVolume3D/);
  // Orthogonal axes of a small diagonal scale stay distinct. Two rotations can
  // make the same scale disappear in the float32 rows sent to the renderer.
  const eighthTurn = { qz: 0.3826834323650898, qw: 0.9238795325112867 };
  expect(() => scene({ source: "hall" }, { scaleX: 1e-9 })).not.toThrow();
  expect(() => scene({ source: "hall" }, eighthTurn, { ...eighthTurn, scaleX: 1e-9 })).toThrow(
    /LightProbeVolume3D/,
  );
});

test("a shared invalid rotation stays attributed to the authored transform", () => {
  const file = "lamp.scene";
  const entities = {
    root: { Transform3D: { qw: 0 } },
    head: {
      parent: "root",
      Transform3D: {},
      Light3D: { kind: "spot" },
      presentation: { components: { LightProbeVolume3D: { source: "hall" } } },
    },
  };
  const doc = parseDocument(JSON.stringify({ entities }), file, registry);
  const result = resolveDocument(new Map([[file, doc]]), registry, file);
  expect(result.diagnostics.map((issue) => issue.path)).toEqual(["/entities/root/Transform3D"]);
  expect(result.diagnostics[0]!.message).toMatch(/quaternion/);
});

const unit = { x: 1, y: 1, z: 1 };
const view = view3D({
  pose: affine3D.identity(),
  viewport: { x: 0, y: 0, width: 80, height: 60 },
  clearColor: 0,
  projection: { kind: "perspective", fovY: 1, near: 0.1, far: 10 },
});

function redField(red: number, alongX = 0) {
  const data = new Float32Array(probeRows * 4);
  data[0] = red;
  data[9] = alongX;
  data[27] = 1;
  for (let offset = 28; offset < data.length; offset += 4) data[offset + 3] = 2;
  return encodeLightProbeData({ resolution: unit, size: unit, data });
}

function build(bytes: Uint8Array) {
  return buildTestApp(
    createApp({
      maxEntities: 4,
      presentationEntities: 16,
      stepRate: 60,
      seed: 1,
      defaultPlugins: [transformPlugin, assetsPlugin, spritePlugin, cameraPlugin],
    }).use(graphics3D({ probes: { hall: bytes } })),
  );
}

test("a replacement withdraws the old field before decoding and ignores out-of-order deliveries", () => {
  const bytes = redField(0.75);
  const app = build(bytes);
  const other = build(bytes);
  const source = () => tryLightProbeSource(app, "hall");
  const initial = source()!;
  expect(initial.data[0]).toBe(0.75);
  const first = beginLightProbeLoad(app, "hall");
  expect(source()).toBeUndefined();
  const second = beginLightProbeLoad(app, "hall");
  expect(second(redField(1.5))).toBe(true);
  expect(first(redField(1))).toBe(false);
  expect(second(bytes)).toBe(false);
  expect(source()!.data[0]).toBe(1.5);
  const stale = beginLightProbeLoad(app, "hall");
  replaceLightProbeSource(app, "hall", undefined);
  expect(stale(bytes)).toBe(false);
  expect(source()).toBeUndefined();
  replaceLightProbeSource(app, "hall", bytes);
  expect(source()).not.toBe(initial);
  const bad = bytes.slice();
  bad[4] = lightProbeVersion - 1;
  expect(() => replaceLightProbeSource(app, "hall", bad)).toThrow(/hall.*version.*rebake/);
  expect(source()).toBeUndefined();
  expect(tryLightProbeSource(other, "hall")!.data[0]).toBe(0.75);
  const previousTimeline = beginLightProbeLoad(app, "hall");
  app.advanceTimelineEpoch();
  expect(previousTimeline(bytes)).toBe(false);
  expect(source()).toBeUndefined();
});

test("decode accepts unaligned byte slices and rejects damaged or inconsistent payloads with their source", () => {
  const bytes = redField(2);
  const backing = new Uint8Array(bytes.length + 3);
  backing.set(bytes, 1);
  const slice = backing.subarray(1, 1 + bytes.length);
  const result = readLightProbeData(slice, "lobby");
  expect(result.validCount).toBe(1);
  slice[40]! ^= 1;
  expect(result.data[0]).toBe(2);
  expect(() => readLightProbeData(slice, "lobby")).toThrow(/lobby.*checksum/);
  expect(() => readLightProbeData(bytes.subarray(1), "lobby")).toThrow(/lobby/);
  expect(() => readLightProbeData(bytes.subarray(0, 4), "lobby")).toThrow(/lobby/);
});

test("a volume cannot reference an empty, nested or malformed visibility plane", () => {
  const { data } = readLightProbeData(redField(1), "hall");
  const encode = () => encodeLightProbeData({ resolution: unit, size: unit, data });
  const first = probePlaneStart;
  data.set([first, first, 0, -2], 28);
  expect(encode).toThrow(/visibility/);
  data.set([first, first + 1, 0, -1], 4 * first);
  expect(encode).toThrow(/visibility/);
  data.set([1, 0, 0, 0.25], 4 * first);
  data.set([first, first, NaN, -2], 28);
  expect(encode).toThrow(/visibility/);
  data.set([first, first, -1.0001, -2], 28);
  expect(encode).toThrow(/visibility/);
  data.set([first, first, 0, -65537], 28);
  expect(encode).toThrow(/visibility/);
  data.set([-1, -1, -1, -16777218], 28);
  expect(encode).toThrow(/visibility/);
  data.set([-1, -1, 0, -1], 28);
  expect(encode).toThrow(/visibility/);
  // A packed depth code cannot refer to unpopulated rows, even in the last lane.
  const code = probeDepthMax + 2;
  data.set([-1, -1, -1, -1 - (code << 18)], 28);
  expect(encode).toThrow(/visibility/);
  data.set([1, 0, 0, 0.25], 4 * (first + 1));
  expect(encode).not.toThrow();
});

test("installation respects ECS source names and lifetime even when bytes arrive after disposal", async () => {
  const bytes = redField(1);
  const app = build(bytes);
  expect(() => beginLightProbeLoad(app, "灯".repeat(86))).toThrow(/255/);
  const complete = beginLightProbeLoad(app, "pending");
  await Effect.runPromise(Scope.close(app.scope!, Exit.void));
  expect(complete(bytes)).toBe(false);
  expect(tryLightProbeSource(app, "hall")).toBeUndefined();
});

test("a thin wall removes the opposite 40 percent before interpolation even with an upward normal", () => {
  const resolution = { x: 2, y: 2, z: 2 };
  const data = new Float32Array(probeRows * 4 * 8);
  for (let i = 0; i < 8; i++) {
    const offset = i * probeRows * 4;
    const bright = (i & 1) !== 0;
    data.set(readLightProbeData(redField(bright ? 10 : 0), "cell").data, offset);
    data[offset + 3] = bright ? -3 : 0;
    // A separating sheet at x=0, half a cell from each probe.
    const start = offset + 28 + (bright ? 16 : 0) * 4;
    for (let j = start; j < start + 64; j += 4) data.set([bright ? -1 : 1, 0, 0, 0.5], j);
  }
  const bytes = encodeLightProbeData({ resolution, size: resolution, data });
  const volume = readLightProbeData(bytes, "partition");
  const sample = (x: number, y = 1) =>
    sampleLightProbe3D(volume, { x, y: 0, z: 0 }, { x: 0, y, z: 0 });
  expect(sample(-0.1).irradiance.x).toBe(0);
  expect(sample(-0.1).weights).toEqual([0.25, 0, 0.25, 0, 0.25, 0, 0.25, 0]);
  expect(sample(0.1).irradiance.x).toBeCloseTo(7);
  expect(sample(0.1, -1).irradiance.x).toBeCloseTo(13);
  expect(sample(1.001).irradiance.x).toBe(0);
});

test("a translated and rotated receiver preserves the wall side and the mapped light direction", () => {
  const wall = Math.fround(0.05);
  const data = new Float32Array(probeRows * 4 * 2);
  for (const cell of [0, 1]) {
    const offset = cell * probeRows * 4;
    data.set(readLightProbeData(redField(cell, cell), "cell").data, offset);
    const start = offset + 28 + cell * 64;
    const distance = 0.5 + ((cell ? -1 : 1) * wall) / 0.25;
    for (let j = start; j < start + 64; j += 4) data.set([cell ? -1 : 1, 0, 0, distance], j);
  }
  const bytes = encodeLightProbeData({
    resolution: { ...unit, x: 2 },
    size: { ...unit, x: 0.5 },
    data,
  });
  const app = build(bytes);
  const world = app.presentation;
  const id = world.spawn();
  addTransform3D(world, id, { z: -3, qz: 0.5, qw: Math.sqrt(0.75) });
  world.add(id, LightProbeVolume3D, { source: "hall" });
  const selection = new LightProbeView3D();
  for (const x of [0, 64, 256]) {
    world.set(id, Transform3D, { x });
    const camera = view3D({
      pose: { ...affine3D.identity(), m03: x },
      viewport: { x: 0, y: 0, width: 80, height: 60 },
      projection: { kind: "orthographic", height: 1, near: 0.1, far: 10 },
      clearColor: 0,
    });
    selection.collect(app, camera, app.frame(0).alpha, "low");
    const { matrix } = selection.volumes[0]!;
    const point = affine3D.transformPoint({ ...unit }, matrix, { x: wall, y: 0, z: 0 });
    const mapped = { x: 0, y: 0, z: 1 };
    const side = (sign: number) =>
      probeReference(selection.volumes, point, mapped, undefined, {
        x: sign * matrix.m00,
        y: sign * matrix.m10,
        z: sign * matrix.m20,
      })!;
    expect(side(-1).irradiance[0]).toBe(0);
    expect(side(1).irradiance[0]).toBeCloseTo(1, 6);
    expect(side(1).weights).toEqual([0, 1, 0, 0, 0, 0, 0, 0]);

    // A 70 m float32 depth can land just past this plane. Only the
    // uncertainty along the measured ray can put the point in contact.
    const face = { x: -matrix.m00, y: -matrix.m10, z: 0 };
    function inspect(offset: number, error?: typeof face) {
      const hit = affine3D.transformPoint({ ...unit }, matrix, { x: wall + offset, y: 0, z: 0 });
      return probeReference(selection.volumes, hit, mapped, undefined, face, error)!.irradiance[0];
    }
    const rounded = Math.fround(70 + wall) - (70 + wall);
    const halfUlp = 2 ** -18;
    const along = { x: matrix.m00 * halfUlp, y: matrix.m10 * halfUlp, z: 0 };
    expect(inspect(rounded)).toBeCloseTo(1, 6);
    expect(inspect(rounded, along)).toBe(0);
    expect(inspect(rounded, { x: -along.y, y: along.x, z: 0 })).toBeCloseTo(1, 6);
    expect(inspect(0.00005, along)).toBeCloseTo(1, 6);
    expect(inspect(-0.00005, along)).toBe(0);
  }
});

test("views rank the visible volume boxes independently and follow layer, activation and source changes", () => {
  const bytes = redField(1);
  const app = build(bytes);
  const world = app.presentation;
  function place(x: number, z: number, priority = 0, layer = 0, source = "hall") {
    const id = world.spawn();
    addTransform3D(world, id, { x, z });
    world.add(id, LightProbeVolume3D, { source, priority, layer });
    return id;
  }
  const far = place(0, -8);
  const near = place(0, -2);
  const bright = place(1.4, -4, 1);
  const other = place(0, -3, 5, 1);
  place(4, -6, 10);
  place(0, 2, 10);
  place(0, -2, 10, 0, "unknown");
  const init = {
    pose: affine3D.identity(),
    viewport: { x: 0, y: 0, width: 40, height: 40 },
    clearColor: 0,
    projection: { kind: "orthographic", height: 2, near: 0.1, far: 10 },
  } as const;
  const first = view3D({ ...init, layerMask: 1 });
  const second = view3D({ ...init, layerMask: 2 });
  const a = new LightProbeView3D();
  const b = new LightProbeView3D();
  const capture = new SpatialLightingCapture(first, undefined, 40, 40, {});
  a.collect(app, first, 1, "low", capture);
  expect(capture.report.probes.map((p) => p.decision).sort()).toEqual([
    "admitted",
    "admitted",
    "budget",
    "frustum",
    "frustum",
    "layer",
    "missing",
  ]);
  expect(capture.report.probes.find((p) => p.entity === far)).toMatchObject({
    decision: "budget",
    count: 1,
    validCount: 1,
    source: "hall",
  });
  b.collect(app, second, 1, "high");
  expect(a.volumes.map((v) => v.id)).toEqual([bright, near]);
  expect(b.volumes.map((v) => v.id)).toEqual([other]);
  expect([a.missing, a.omitted]).toEqual([1, 1]);
  expect(a.volumes[0]!.inverse.m03).toBeCloseTo(-1.4);
  world.set(bright, LightProbeVolume3D, { enabled: false });
  a.collect(app, first, 1, "high");
  expect(a.volumes.map((v) => v.id)).toEqual([near, far]);
  replaceLightProbeSource(app, "hall", undefined);
  a.collect(app, first, 1, "high");
  expect(a.volumes).toHaveLength(0);
  replaceLightProbeSource(app, "hall", bytes);
  world.destroyImmediate(near);
  b.collect(app, second, 1, "high");
  a.collect(app, first, 1, "high");
  expect(a.volumes.map((v) => v.id)).toEqual([far]);
  expect(b.volumes.map((v) => v.id)).toEqual([other]);
  a.clear();
  expect(a.volumes).toHaveLength(0);
  expect(a.enabled).toBe(false);
  expect([a.missing, a.culled, a.omitted]).toEqual([0, 0, 0]);
  expect(b.volumes.map((v) => v.id)).toEqual([other]);
  a.collect(app, first, 1, "high");
  expect(a.volumes.map((v) => v.id)).toEqual([far]);
});

test("a volume collapsed by its own or its parent's pose frees its place until it recovers", () => {
  const app = build(redField(1));
  const world = app.presentation;
  const selection = new LightProbeView3D();
  const parent = world.spawn();
  addTransform3D(world, parent);
  function place(priority: number) {
    const id = world.spawn();
    addTransform3D(world, id, { z: -3 });
    world.add(id, LightProbeVolume3D, { source: "hall", priority });
    return id;
  }
  const first = place(2);
  const next = place(1);
  const animated = place(3);
  const rooms = new IndoorSky3D().bind(world);
  world.add(first, Interior3D, { skyVisibility: 0.5 });
  world.add(animated, Interior3D, { skyVisibility: 0.25 });
  world.relate(animated, ChildOf, parent);
  // With this rotation a collapsed parent can leave three nonzero basis columns.
  world.set(animated, Transform3D, { qz: 0.5, qw: Math.sqrt(0.75) });
  function collect(expectedRooms: number) {
    const capture = new SpatialLightingCapture(view, undefined, 80, 60, {});
    const { alpha } = app.frame(0);
    const table = rooms(view, "low", alpha)!;
    expect(table[0]).toBe(expectedRooms);
    expect(table.every(Number.isFinite)).toBe(true);
    selection.collect(app, view, alpha, "low", capture);
    expect(capture.report.probes).toHaveLength(3);
    return capture.report.probes.find((p) => p.entity === animated)!.decision;
  }
  expect(collect(2)).toBe("admitted");
  expect(selection.volumes.map((v) => v.id)).toEqual([animated, first]);
  expect(selection.omitted).toBe(1);
  for (const target of [animated, parent]) {
    world.set(target, Transform3D, { scaleX: 0 });
    expect(collect(1)).toBe("degenerate");
    expect(selection.volumes.map((v) => v.id)).toEqual([first, next]);
    expect(selection.omitted).toBe(0);
    world.set(target, Transform3D, { scaleX: -1 });
    expect(collect(2)).toBe("admitted");
    expect(selection.volumes.map((v) => v.id)).toEqual([animated, first]);
    const placement = selection.volumes[0]!;
    const inverse = affine3D.invert(affine3D.identity(), placement.matrix);
    expect(placement.inverse).toEqual(inverse);
  }
  world.set(animated, Transform3D, { scaleX: 1e-49 });
  expect(collect(1)).toBe("degenerate");
  expect(selection.volumes.map((v) => v.id)).toEqual([first, next]);
});

test("moving and replacing an overlapping volume changes the selected receiver on that frame", () => {
  const app = build(redField(1));
  const world = app.presentation;
  replaceLightProbeSource(app, "pool", redField(3));
  const selection = new LightProbeView3D();
  const point = { x: 0, y: 0, z: -3 };
  const floor = world.spawn();
  addTransform3D(world, floor, point);
  world.add(floor, LightProbeVolume3D, { source: "hall" });
  const moving = world.spawn();
  addTransform3D(world, moving, { ...point, x: 1 });
  world.add(moving, LightProbeVolume3D, { source: "pool", priority: 1 });
  function sample() {
    selection.collect(app, view, app.frame(0).alpha, "low");
    const hit = probeReference(selection.volumes, point, unit)!;
    return [hit.entity, hit.irradiance[0]];
  }
  expect(sample()).toEqual([floor, 1]);
  world.set(moving, Transform3D, { x: 0.25 });
  expect(sample()).toEqual([moving, 3]);
  world.set(moving, Transform3D, { scaleZ: 0 });
  expect(sample()).toEqual([floor, 1]);
  world.destroyImmediate(moving);
  const replacement = world.spawn();
  expect(entitySlot(replacement)).toBe(entitySlot(moving));
  expect(replacement).not.toBe(moving);
  addTransform3D(world, replacement, point);
  world.add(replacement, LightProbeVolume3D, { source: "hall", priority: 2, intensity: 0.5 });
  expect(sample()).toEqual([replacement, 0.5]);
});

test("a compiled volume follows its displayed parent and disappears on scene replacement", () => {
  const registry = new ComponentRegistry({ names: { layer: ["room"] } }).use(
    transform,
    camera,
    authoring,
  );
  function make(file: string, entities: object) {
    const doc = parseDocument(JSON.stringify({ entities }), file, registry);
    return buildScene(file, { registry, documents: new Map([[file, doc]]) });
  }
  const hall = make("hall.scene", {
    anchor: { Transform3D: { x: 1, z: -6, scaleX: -2, scaleY: 3 } },
    grid: {
      domain: "presentation",
      parent: "anchor",
      Transform3D: { x: 0.5, qz: 0.5, qw: 0.8660254037844386 },
      LightProbeVolume3D: { source: "hall", layer: "room" },
    },
  });
  const app = buildTestApp(
    createApp({ maxEntities: 16, presentationEntities: 16 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(cameraPlugin)
      .use(scenesPlugin)
      .use(graphics3D({ probes: { hall: redField(0.75) } }))
      .use(headlessRender()),
  );
  provideScenes(app, [hall, make("other.scene", {})], {
    names: { layer: ["room"] },
    resolveAsset: () => 0,
  });
  const visit = enterScene(app, "hall.scene");
  const selection = new LightProbeView3D();
  function visible() {
    const { alpha } = app.frame(0);
    selection.collect(app, view, alpha, "medium");
    return selection.volumes;
  }
  const grid = visible()[0]!;
  expect(grid.id).toBe(presentationPart(app, visit, "grid")!);
  expect(grid.matrix.m03).toBeCloseTo(0);
  expect(grid.matrix.m23).toBeCloseTo(-6);
  expect(grid.matrix.m10).toBeCloseTo(2.5980762);
  expect(grid.matrix.m00).toBeCloseTo(-1);
  const local = affine3D.transformPoint({ ...unit }, grid.inverse, { x: 0, y: 0, z: -6 });
  expect(sampleLightProbe3D(grid.data, local, unit).irradiance.x).toBeCloseTo(0.75);
  const point = { x: 0, y: 0, z: -6 };
  const normal = { x: 1, y: 0, z: 2 };
  const directional = readLightProbeData(redField(1, 1), "wall");
  const overlap = [{ ...grid, data: directional, intensity: 2 }, grid];
  // The transpose takes (1, 0, 2) to (-1, √3, 2) in the reflected box.
  const expected = 2 * (1 - 1 / Math.sqrt(8));
  const reference = probeReference(overlap, point, normal, "material")!;
  expect(reference.entity).toBe(grid.id);
  expect(reference.irradiance[0]).toBeCloseTo(expected);
  expect(reference.weights).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
  expect(reference.skipped).toBe("material");
  expect(probeReference(overlap, { ...point, x: 10 }, normal)).toBeUndefined();
  app.setExecutionPhase("paused_idle");
  replaceLightProbeSource(app, "hall", redField(0.25));
  expect(visible()[0]!.data.data[0]).toBe(0.25);
  app.get(Render).setEntityVisibilityFilter!(() => false, "presentation");
  expect(visible()).toHaveLength(0);
  app.get(Render).setEntityVisibilityFilter!(undefined, "presentation");
  expect(visible()).toHaveLength(1);
  const obsolete = beginLightProbeLoad(app, "hall");
  const edited = make("hall.scene", {
    anchor: { Transform3D: { x: 1, z: -6, scaleX: -2, scaleY: 3 } },
    grid: {
      domain: "presentation",
      parent: "anchor",
      Transform3D: { x: 0.5 },
      LightProbeVolume3D: { source: "hall", layer: "room" },
    },
  });
  expect(refreshScenePresentation(app, edited)).toBe("refreshed");
  expect(obsolete(redField(3))).toBe(false);
  expect(visible()).toHaveLength(0);
  expect(beginLightProbeLoad(app, "hall")(redField(2))).toBe(true);
  expect(visible()[0]!.data.data[0]).toBe(2);
  app.setExecutionPhase("playing");
  const late = beginLightProbeLoad(app, "hall");
  enterScene(app, "other.scene");
  expect(late(redField(2))).toBe(false);
  expect(visible()).toHaveLength(0);
  expect(selection.enabled).toBe(false);
});

test.each([undefined, 16])(
  "an editor preview reads merged probes with presentation capacity %s",
  (presentationEntities) => {
    const app = buildTestApp(
      createApp({
        maxEntities: 16,
        presentationEntities,
        defaultPlugins: [transformPlugin, assetsPlugin, spritePlugin, cameraPlugin],
      })
        .use(graphics3D({ storage: "presentation", probes: { hall: redField(1) } }))
        .use(headlessRender())
        .includePresentationComponentsInPreview(),
    );
    const id = app.world.spawn();
    addTransform3D(app.world, id, { z: -2 });
    app.world.add(id, LightProbeVolume3D, { source: "hall" });
    const selection = new LightProbeView3D();
    selection.collect(app, view, app.frame(0).alpha, "high");
    expect(selection.volumes.map((v) => v.id)).toEqual([id]);
    app.get(Render).setEntityVisibilityFilter!(() => false);
    selection.collect(app, view, app.frame(0).alpha, "high");
    expect(selection.volumes).toHaveLength(0);
  },
);
