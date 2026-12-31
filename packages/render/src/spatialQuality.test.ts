import { expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { affine3D } from "@takten/math";
import {
  Bloom,
  ColorAdjust,
  DepthOfField,
  headlessRender,
  resolveSpatialAA,
  spatialAACapabilities,
  spatialShading,
  spatialCameraPost,
  spatialExposure,
  spatialQualityDiagnostic,
  Pixelate,
  PostShader,
  Tonemap,
  view3D,
  Vignette,
} from "./index";

test("specular variance and block smoothing are tier bounded", () => {
  expect(spatialShading.low).toMatchObject({
    specularAaVariance: 0,
    specularAaThreshold: 0,
    deblock: false,
  });
  for (const tier of ["medium", "high"] as const) {
    const profile = spatialShading[tier];
    expect(profile.specularAaVariance).toBeGreaterThan(0);
    expect(profile.specularAaThreshold).toBeLessThanOrEqual(0.2);
    expect(profile.deblock).toBe(true);
  }
});

test("edge filtering follows effective samples and explicit overrides on each tier", () => {
  expect(resolveSpatialAA("auto", "low", 1)).toBe("fxaa");
  for (const tier of ["medium", "high"] as const) {
    expect(resolveSpatialAA("auto", tier, 4)).toBeUndefined();
    expect(resolveSpatialAA("auto", tier, 1)).toBe("smaa");
    expect(resolveSpatialAA("fxaa", tier, 4)).toBe("fxaa");
  }
  expect(resolveSpatialAA("smaa", "low", 2)).toBe("smaa");
  expect(resolveSpatialAA("off", "high", 1)).toBeUndefined();
  expect(spatialAACapabilities(undefined)).toEqual({ fxaa: false, smaa: false });
  expect(spatialAACapabilities("off")).toEqual({ fxaa: false, smaa: false });
  expect(spatialAACapabilities("fxaa")).toEqual({ fxaa: true, smaa: false });
  expect(spatialAACapabilities("smaa")).toEqual({ fxaa: false, smaa: true });
  expect(spatialAACapabilities("auto")).toEqual({ fxaa: true, smaa: true });
  expect(spatialAACapabilities((_, target) => (target ? "smaa" : "off"))).toEqual({
    fxaa: true,
    smaa: true,
  });
});

function cameraView() {
  const app = buildTestApp(
    createApp({ maxEntities: 8, presentationEntities: 8 })
      .component(DepthOfField)
      .use(headlessRender()),
  );
  const world = app.presentation;
  const camera = world.spawn();
  const view = view3D({
    camera,
    cameraWorld: world,
    viewport: { x: 0, y: 0, width: 640, height: 360 },
    clearColor: 0,
    pose: affine3D.identity(),
    projection: { kind: "perspective", fovY: Math.PI / 2, near: 0.01, far: 100 },
  });
  return { app, world, camera, view };
}

test("the displayed lens uses forward metres, sensor height and physical target size", () => {
  const { app, world, camera, view } = cameraView();
  const game = app.world.spawn();
  app.world.add(game, DepthOfField, { focusDistance: 5 });
  expect(game).toBe(camera);
  expect(spatialCameraPost(app.world, view, "high", 800, true).dof).toBeUndefined();
  // 90° and a 24 mm sensor give a 12 mm lens. At 212 mm focus and f/2,
  // the limiting radius for an infinitely distant point is 0.18 mm.
  world.add(camera, DepthOfField, { focusDistance: 0.212, aperture: 2 });
  const high = spatialCameraPost(world, view, "high", 800, true);
  expect(high.dof?.cocScale).toBeCloseTo(6);
  expect(high.dof?.maxBlurRadius).toBe(8);
  expect(spatialCameraPost(world, view, "medium", 400, false).dof?.cocScale).toBeCloseTo(3);
  expect(spatialCameraPost(world, view, "low", 800, false).dof).toBeUndefined();
  const overhead = view3D({
    ...view,
    projection: { kind: "orthographic", height: 10, near: 0.1, far: 100 },
  });
  expect(spatialCameraPost(world, overhead, "high", 800, true).dof).toBeUndefined();
  world.set(camera, DepthOfField, { aperture: 0 });
  expect(() => spatialCameraPost(world, view, "high", 800, true)).toThrow(/camera .*aperture/);
  world.set(camera, DepthOfField, { aperture: 2, focusDistance: 0.01 });
  expect(() => spatialCameraPost(world, view, "high", 800, true)).toThrow(/camera .*focusDistance/);
  world.set(camera, DepthOfField, { enabled: false });
  expect(spatialCameraPost(world, view, "high", 800, true).dof).toBeUndefined();
});

test("a spatial view resolves highlight range, a single curve and ordered display effects", () => {
  const { world, view, camera } = cameraView();
  world.add(camera, Bloom, { threshold: 1 });
  world.add(camera, Vignette, { order: 5, strength: 0.24 });
  world.add(camera, ColorAdjust, { order: 10, exposure: 1, tonemap: Tonemap.AgX });
  const hdr = spatialCameraPost(world, view, "high", 360, true);
  expect(hdr.bloom?.threshold).toBe(1);
  expect(hdr.vignetteFirst).toBeTrue();
  expect(spatialExposure(view, hdr.color, 1.5, false)).toBe(3);
  expect(() => spatialExposure(view, hdr.color, 1.5, true)).toThrow(
    /camera .*toneMapping.*tonemap/,
  );
  expect(spatialCameraPost(world, view, "high", 360, false).bloom).toBeUndefined();
  world.set(camera, Bloom, { threshold: 0.8 });
  world.set(camera, ColorAdjust, { order: 5, tonemap: Tonemap.None });
  const ldr = spatialCameraPost(world, view, "medium", 360, false);
  expect(ldr.bloom).toBeDefined();
  expect(ldr.vignetteFirst).toBeFalse();
  expect(spatialExposure(view, ldr.color, 1, true)).toBe(2);
});

test("a refreshed view explains missing depth, HDR, LUT and backend effects independently", () => {
  const { app, world, view, camera } = cameraView();
  world.add(camera, Bloom, { order: 100, threshold: 1 });
  world.add(camera, ColorAdjust, { contrast: 1.05, lut: 4 });
  world.add(camera, Vignette, { radius: 1 });
  world.add(camera, Pixelate, { size: 1 });
  world.add(camera, DepthOfField);
  world.add(camera, PostShader, { shader: 3 });
  const options = {
    tier: "medium",
    hdr: false,
    samples: 1,
    requestedAA: "auto",
    depth: false,
    lutReady: false,
    skips: { shader: "backend" },
  } as const;
  const result = spatialQualityDiagnostic(app.world, view, options);
  expect(result.aa).toBe("smaa");
  expect(result.effects).toEqual([
    { kind: "dof", status: "skipped", reason: "depth" },
    { kind: "bloom", status: "skipped", reason: "hdr" },
    { kind: "color", status: "applied" },
    { kind: "lut", status: "skipped", reason: "loading" },
    { kind: "shader", status: "skipped", reason: "backend" },
  ]);
  const fresh = spatialQualityDiagnostic(world, view, {
    ...options,
    samples: 4,
    hdr: true,
    depth: true,
    lutReady: true,
    skips: {},
  });
  expect(fresh.aa).toBe("msaa");
  expect(fresh.effects).toHaveLength(5);
  expect(fresh.effects.every((entry) => entry.status === "applied")).toBeTrue();
  expect(spatialQualityDiagnostic(world, view, { ...options, tier: "low" }).effects[0]).toEqual({
    kind: "dof",
    status: "skipped",
    reason: "tier",
  });
  world.set(camera, ColorAdjust, { contrast: 1 });
  world.set(camera, DepthOfField, { maxBlurRadius: 0 });
  const pending = spatialQualityDiagnostic(world, view, options);
  expect(pending.effects.map((effect) => effect.kind)).toEqual(["bloom", "lut", "shader"]);
});
