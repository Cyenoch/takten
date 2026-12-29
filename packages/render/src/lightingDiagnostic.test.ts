import { expect, test } from "bun:test";
import { affine3D } from "@takten/math";

import { LightClusters } from "./lightClusters";
import {
  SpatialLightingCapture,
  lightingPixelError,
  lightingCandidates,
  settleSpatialLighting,
} from "./lightingDiagnostic";
import { GpuTimingCorrelator, type RenderFrameDiagnostic } from "./diagnostics";
import { emptyStats } from "./stats";
import { view3D } from "./view3D";

const view = view3D({
  pose: affine3D.identity(),
  viewport: { x: 240, y: 90, width: 320, height: 180 },
  projection: { kind: "orthographic", height: 9, near: 1, far: 25 },
  clearColor: 0,
});

function frame(capture: SpatialLightingCapture): RenderFrameDiagnostic {
  return {
    backend: "webgpu",
    tier: "high",
    stats: emptyStats(),
    passes: [],
    batchBreaks: [],
    spatial: {
      instances: 1,
      geometryBytes: 100,
      textureBytes: 0,
      targetBytes: 2048,
      views: [
        {
          camera: view.camera,
          world: "game",
          instances: 1,
          draws: 1,
          refreshed: true,
          lighting: capture.report,
        },
      ],
    },
  };
}

test("a single matched pixel distinguishes a blocked source from an unmeasurable shadow", async () => {
  const light = { domain: 0, entity: 42 };
  const request = { pixel: { world: "game", camera: view.camera, x: 3, y: 2, light } } as const;
  const capture = new SpatialLightingCapture(view, undefined, 8, 4, request);
  expect(new SpatialLightingCapture(view, 1, 8, 4, request).pixel).toBeUndefined();
  expect(
    new SpatialLightingCapture({ ...view, seat: 1 }, undefined, 8, 4, request).pixel,
  ).toBeUndefined();
  const black = [0.1, 0.1, 0.1] as const;
  const sample = { encoding: "linear", color: black, withoutLight: black } as const;
  capture.sample(Promise.resolve({ ...sample, withoutShadow: [1, 1, 1] }));
  expect(capture.report.pixel?.status).toBe("pending");
  await settleSpatialLighting(frame(capture));
  expect(capture.report.pixel).toMatchObject({
    status: "measured",
    light,
    contribution: [0, 0, 0],
    visibleFraction: 0,
  });
  const dark = new SpatialLightingCapture(view, undefined, 8, 4, request);
  dark.sample({ ...sample, withoutShadow: black });
  expect(dark.report.pixel).toMatchObject({ status: "measured" });
  expect(dark.report.pixel).not.toHaveProperty("visibleFraction");
  const open = new SpatialLightingCapture(view, undefined, 8, 4, request);
  const exposed = [0.153564453125, 0.1561279296875, 0.161376953125] as const;
  open.sample({
    encoding: "linear",
    color: exposed,
    withoutLight: [0.00301361083984375, 0.00559234619140625, 0.0109100341796875],
    withoutShadow: exposed,
  });
  expect(open.report.pixel).toMatchObject({ status: "measured", visibleFraction: 1 });
  const lost = new SpatialLightingCapture(view, undefined, 8, 4, request);
  lost.sample(Promise.reject(new Error("device replaced")));
  await settleSpatialLighting(frame(lost));
  expect(lost.report.pixel).toMatchObject({ status: "unavailable", reason: "device replaced" });
  const clipped = new SpatialLightingCapture(view, undefined, 2, 2, request);
  expect(clipped.pixel).toBeUndefined();
  expect(clipped.report.pixel).toMatchObject({ status: "unavailable" });
});

test("readbacks identify the exact camera, seat, texture, pixel, lamp and particle generation", () => {
  const light = { domain: 2, entity: 7, birth: 13 };
  const pixel = { world: "game" as const, camera: view.camera, x: 2, y: 1, light };
  const capture = new SpatialLightingCapture(view, undefined, 8, 4, { pixel });
  capture.sample({ encoding: "linear", color: [1, 1, 1], light });
  const report = frame(capture);
  expect(lightingPixelError({ ...pixel, seat: 0 }, report)).toBeUndefined();
  expect(lightingPixelError({ ...pixel, light: undefined }, report)).toBeUndefined();
  for (const change of [
    { world: "presentation" as const },
    { camera: 1 },
    { seat: 1 },
    { target: 0 },
    { x: 3 },
    { y: 2 },
    { light: { ...light, entity: 9 } },
    { light: { ...light, domain: 1 } },
    { light: { ...light, birth: 14 } },
  ]) {
    expect(lightingPixelError({ ...pixel, ...change }, report)).toContain("differs");
  }
  const untracked = new SpatialLightingCapture(view, undefined, 8, 4, {
    pixel: { ...pixel, light: { domain: 2, entity: 7 } },
  });
  untracked.light({}, { domain: 2, entity: 7, kind: "point", priority: 0, decision: "admitted" });
  expect(untracked.selectedLight()).toBeUndefined();
  expect(untracked.report.pixel).toMatchObject({
    status: "unavailable",
    reason: "Particle light has no stable birth ID",
  });
  capture.sample({ encoding: "linear", color: [1, 1, 1], light: { ...light, birth: 14 } });
  expect(capture.report.pixel?.status).toBe("unavailable");
});

test("a paused region keeps its captured light identities and masks when another view reuses the table", () => {
  const capture = new SpatialLightingCapture(view, undefined, 320, 180, {
    pixel: { world: "game", camera: view.camera, x: 1, y: 1 },
  });
  const point = { kind: "point", domain: 0, priority: 0, decision: "admitted" } as const;
  const lamp = {};
  const spark = {};
  capture.limits(64, 2);
  capture.light({}, { ...point, entity: 30, decision: "layer" });
  capture.light(lamp, { ...point, entity: 70 });
  capture.light(spark, { ...point, entity: 70, domain: 2 });
  capture.light({}, { ...point, entity: 104, shadow: "mapped" });
  const table = new LightClusters();
  table.begin(33, true, 1, 25, 1 / 8, 1 / 4.5);
  table.add(31, -7.5, 4, 3.5, 0.1);
  table.add(32, 7.5, -4, 10.5, 0.1);
  const slots = Array<object | undefined>(33);
  slots[31] = lamp;
  slots[32] = spark;
  capture.clusters(table, slots);
  capture.sample({
    encoding: "linear",
    color: [0, 0, 0],
    reference: {
      position: [0, 0, -3.5],
      normal: [0, 0, 1],
      material: "unlit",
      depth: 3.5,
      receiveShadow: false,
    },
  });
  table.begin(256, false, 1, 200, 1, 1);
  slots.fill(undefined);
  const saved = JSON.parse(JSON.stringify(capture.report));
  expect(saved.clusters.masks).toHaveLength(336);
  expect(lightingCandidates(saved, 0, 0, 2)).toEqual([1, 3]);
  expect(lightingCandidates(saved, 0, 0, 9)).toEqual([3]);
  expect(lightingCandidates(saved, 15, 8, 9)).toEqual([2, 3]);
  expect(saved.pixel.region).toEqual({ column: 0, row: 0, slice: 2, candidates: [1, 3] });
  expect(saved.pixel.contribution).toBeUndefined();
  expect(saved.pixel.visibleFraction).toBeUndefined();
});

test("a superseded readback cannot overwrite a device loss or a newer sample", async () => {
  const pixel = {
    world: "game" as const,
    camera: view.camera,
    x: 2,
    y: 1,
    light: { domain: 0, entity: 9 },
  };
  const pending = new SpatialLightingCapture(view, undefined, 8, 4, { pixel });
  pending.sample(Promise.resolve({ encoding: "linear", color: [1, 1, 1] }));
  pixel.x = 7;
  pixel.light.entity = 10;
  await settleSpatialLighting(frame(pending));
  expect(pending.report.pixel).toMatchObject({ x: 2, light: { entity: 9 }, region: { column: 5 } });
  const capture = new SpatialLightingCapture(view, undefined, 8, 4, {
    pixel: { world: "game", camera: view.camera, x: 1, y: 1 },
  });
  const reading = Promise.resolve({ encoding: "linear", color: [1, 1, 1] } as const);
  capture.sample(reading);
  capture.unavailable("device changed");
  await reading;
  expect(capture.report.pixel).toMatchObject({ status: "unavailable", reason: "device changed" });
});

test("shadow timings belong to one device, view and submission, even when a query resolves late", () => {
  const timings = new GpuTimingCorrelator(3);
  const old = new SpatialLightingCapture(view, undefined, 8, 4, {});
  timings.beginFrame(17, 3, true, frame(old));
  timings.onDeviceLoss(4);
  const current = new SpatialLightingCapture(view, undefined, 8, 4, {});
  const target = new SpatialLightingCapture(view, 2, 4, 4, {});
  const report = frame(current);
  const spatial = report.spatial!;
  const main = spatial.views[0]!;
  timings.beginFrame(18, 4, true, {
    ...report,
    spatial: { ...spatial, views: [main, { ...main, target: 2, lighting: target.report }] },
  });
  expect(timings.complete(17, 3, { gpuMs: 8, shadowGpuMs: new Map([[old.cost, 7]]) })).toBe(false);
  expect(old.cost.shadowGpuMs).toBeUndefined();
  expect(
    timings.complete(18, 4, {
      gpuMs: 4,
      shadowGpuMs: new Map([
        [target.cost, 0],
        [current.cost, 2],
        [old.cost, 1],
      ]),
    }),
  ).toBe(true);
  expect(target.cost.shadowGpuMs).toBe(0);
  expect(current.cost.shadowGpuMs).toBe(2);
  expect(old.cost.shadowGpuMs).toBeUndefined();
  expect(timings.complete(18, 4, { gpuMs: 8, shadowGpuMs: new Map([[current.cost, 7]]) })).toBe(
    false,
  );
  expect(current.cost.shadowGpuMs).toBe(2);
});
