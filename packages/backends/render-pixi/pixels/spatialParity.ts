import { Assets } from "@takten/assets";
import { Camera3D } from "@takten/camera";
import type { App } from "@takten/core";
import {
  bindParticles3D,
  decalPose3D,
  Decal3D,
  Environment3D,
  Light3D,
  Primitive3D,
  Surface3D,
} from "@takten/graphics3d";
import { detAtan2, detCos, detSin } from "@takten/math";
import {
  Bloom,
  ColorAdjust,
  DepthOfField,
  effectLimits,
  Quality,
  Render,
  Vignette,
  type QualityTier,
  type RenderFrameDiagnostic,
  type SpatialAA,
} from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { summary } from "./report";

export const parityImages = ["white", "slopes", "frame", "lut", "quad"] as const;
export const parityTiers = ["low", "medium", "high"] as const;
export const motionSteps = [1, 2, 3, 4, 5, 6] as const;

type Spatial = NonNullable<RenderFrameDiagnostic["spatial"]>;
export interface ParityFrame {
  readonly name: string;
  readonly backend: RenderFrameDiagnostic["backend"];
  readonly frame: number;
  readonly step: number;
  readonly tier: QualityTier;
  readonly camera: number;
  readonly pose: number[];
  readonly projection: object;
  readonly viewport: { x: number; y: number; width: number; height: number };
  readonly exposure: number;
  readonly view: Spatial["views"][number];
  readonly particleOutputs: Spatial["particleOutputs"];
  readonly targetBytes: number;
  readonly textureBytes: number;
  readonly geometryBytes: number;
  readonly stats: RenderFrameDiagnostic["stats"];
  readonly cpuMs: number;
}
export interface ParityReport {
  readonly width: number;
  readonly height: number;
  readonly frames: ParityFrame[];
  readonly coldMs: number;
  readonly warmMs: ReturnType<typeof summary>;
}

/** One ECS scene and one fixed-step camera track drive all three real devices. */
export function parityScene(app: App, aa: { mode: SpatialAA }, display?: () => string) {
  const world = app.presentation;
  const camera = world.spawn();
  const render = app.get(Render);
  const assets = app.get(Assets);
  const tex = (name: (typeof parityImages)[number]) => assets.texture(name + ".png");
  const white = tex("white"),
    slopes = tex("slopes"),
    frame = tex("frame"),
    lut = tex("lut"),
    sheet = tex("quad");
  const plane = (
    x: number,
    y: number,
    z: number,
    scaleX: number,
    scaleY: number,
    color: number,
    layer = 0,
  ) => {
    const id = world.spawn();
    addTransform3D(world, id, { x, y, z, scaleX, scaleY });
    world.add(id, Primitive3D, { kind: "plane", layer });
    world.add(id, Surface3D, { kind: "basic", color });
    return id;
  };
  addTransform3D(world, camera, { z: 6 });
  world.add(camera, Camera3D, {
    fovY: 2 * detAtan2(1, 2),
    near: 0.2,
    far: 30,
    clearColor: 0x142235,
  });
  world.add(camera, Environment3D, { exposure: 1, toneMapping: "linear" });
  world.add(camera, DepthOfField, {
    focusDistance: 6,
    aperture: 0.05,
    maxBlurRadius: 5,
    enabled: false,
  });
  world.add(camera, Bloom, {
    threshold: 0.7,
    knee: 0.08,
    intensity: 0.5,
    spread: 0.4,
    minQuality: Quality.Medium,
    enabled: false,
  });
  world.add(camera, ColorAdjust, {
    lut,
    lutStrength: 0.14,
    exposure: -0.25,
    saturation: 0.85,
    enabled: false,
  });
  world.add(camera, Vignette, { strength: 0.52, radius: 0.36, enabled: false });
  const lamp = world.spawn();
  addTransform3D(world, lamp, { qy: detSin(0.32), qw: detCos(0.32) });
  world.add(lamp, Light3D, { kind: "directional", intensity: 2.6 });
  // A distant high-contrast chart behind a sloped edge tests parallax and defocus.
  for (let i = -15; i <= 15; i++) plane(i * 0.6, 3.7, -6, 0.22, 2.2, 0x7a99ae);
  const bar = plane(0, 1.7, 0.6, 5, 0.18, 0xffffff);
  world.set(bar, Transform3D, { qz: detSin(0.105), qw: detCos(0.105) });
  const left = plane(-2.5, 0, 0, 2, 2, 0x4c627c);
  const right = plane(2.5, 0, 0, 2, 2, 0x35434d);
  const mask = plane(0, 0, 0, 2, 2, 0x556064);
  const excluded = plane(0.65, 0, 0.18, 0.22, 0.9, 0x00ff00, 1);
  const blocker = plane(-0.66, 0, 0.8, 0.19, 0.8, 0x00ffff);
  world.set(left, Surface3D, { kind: "standard", roughness: 1 });
  world.set(right, Surface3D, { kind: "physical", roughness: 0.85, clearcoat: 0.15 });
  world.set(mask, Surface3D, { texture: frame, alphaMode: "mask", alphaCutoff: 0.5 });
  const marks = [left, mask, right].map((wall, i) => {
    const turn = i === 0 ? 0.4 : 0;
    const slope = i === 2 ? -0.5 : 0;
    world.set(wall, Transform3D, {
      qx: detSin(slope / 2),
      qy: detSin(turn / 2),
      qw: detCos((turn + slope) / 2),
    });
    const point = { x: (i - 1) * 2.5, y: 0, z: 0 };
    const normal = { x: detSin(turn), y: -detSin(slope), z: detCos(turn + slope) };
    const mark = world.spawn();
    addTransform3D(world, mark, decalPose3D({ point, normal }, 0.5));
    world.add(mark, Decal3D, {
      texture: white,
      normalMap: slopes,
      depth: 0.5,
      width: 1.7,
      height: 1.7,
      normalCos: 0.65,
      receiverMask: 1,
      tint: 0xff7038,
      fallback: "color",
      order: i,
    });
    return mark;
  });
  const sparks = {
    count: 4,
    emitter: "sparks",
    worldPosition: (row: number) => ({ x: row - 1.5, y: -1.92, z: 0.3 }),
    value: (name: string, row: number) => (name === "cell" ? [-1, 3.4, 8, 99][row]! : 0),
  };
  const release = bindParticles3D(app, sparks, [
    {
      kind: "billboard",
      size: 0.6,
      texture: sheet,
      flipbookCols: 4,
      flipbookRows: 4,
      flipbookFrame: "cell",
      flipbookBlend: true,
    },
  ]);
  const toggles = {
    DepthOfField: (enabled: boolean) => world.setField(camera, DepthOfField, "enabled", enabled),
    Bloom: (enabled: boolean) => world.setField(camera, Bloom, "enabled", enabled),
    ColorAdjust: (enabled: boolean) => world.setField(camera, ColorAdjust, "enabled", enabled),
    Vignette: (enabled: boolean) => world.setField(camera, Vignette, "enabled", enabled),
  };
  const enableEffects = (tier: QualityTier) => {
    render.setQuality(tier);
    for (const enable of Object.values(toggles)) enable(true);
    aa.mode = "auto";
  };
  const frames: ParityFrame[] = [];
  const capture = Effect.fnUntraced(function* (name: string, shots: Record<string, string>) {
    const request = render.requestFrameDiagnostic();
    const start = performance.now();
    app.frame(0);
    const cpuMs = performance.now() - start;
    const diagnostic = request.consume();
    const view = diagnostic?.spatial?.views.find(
      (v) => v.target === undefined && v.camera === camera,
    );
    const image = render.displayedViews.find((v) => v.camera === camera);
    if (
      !diagnostic?.spatial ||
      diagnostic.captureError ||
      diagnostic.frame === undefined ||
      diagnostic.step !== app.stepIndex ||
      !view?.refreshed ||
      !view.quality ||
      !view.surfaces ||
      image?.kind !== "3d"
    )
      throw new Error(
        name +
          ": " +
          (diagnostic?.captureError ?? "missing submitted spatial camera or effect evidence"),
      );
    const { pose, projection, viewport } = image;
    const grade = world.get(camera, ColorAdjust);
    const exposure =
      world.get(camera, Environment3D).exposure * (grade.enabled ? 2 ** grade.exposure : 1);
    frames.push({
      name,
      frame: diagnostic.frame,
      step: diagnostic.step,
      backend: diagnostic.backend,
      tier: diagnostic.tier,
      camera,
      pose: [
        pose.m00,
        pose.m01,
        pose.m02,
        pose.m03,
        pose.m10,
        pose.m11,
        pose.m12,
        pose.m13,
        pose.m20,
        pose.m21,
        pose.m22,
        pose.m23,
      ],
      projection: { ...projection },
      viewport: { ...viewport },
      exposure,
      view,
      particleOutputs: diagnostic.spatial.particleOutputs,
      targetBytes: diagnostic.spatial.targetBytes,
      textureBytes: diagnostic.spatial.textureBytes,
      geometryBytes: diagnostic.spatial.geometryBytes,
      stats: diagnostic.stats,
      cpuMs,
    });
    shots[name] = display ? display() : yield* render.screenshot();
  });
  return Effect.fnUntraced(function* (shots: Record<string, string>) {
    const { width, height } = render.size;
    const start = performance.now();
    yield* assets.whenLoaded();
    render.setQuality("high");
    yield* render.prepare("startup");
    const coldMs = performance.now() - start;
    app.stepN(1);
    yield* capture("surface", shots);
    yield* capture("warm", shots);
    for (const mark of marks) world.setField(mark, Decal3D, "normalMap", 0);
    yield* capture("paint", shots);
    for (const mark of marks) world.setField(mark, Decal3D, "visible", false);
    yield* capture("bare", shots);
    for (const mark of marks) world.set(mark, Decal3D, { normalMap: slopes, visible: true });
    world.setField(marks[1]!, Transform3D, "x", 0.5);
    yield* capture("moved", shots);
    world.setField(marks[1]!, Transform3D, "x", 0);
    yield* capture("restored", shots);
    render.effectUsage.triangles = effectLimits.high.triangles - 4;
    yield* capture("limited", shots);
    render.effectUsage.triangles = 0;
    for (const tier of parityTiers) {
      enableEffects(tier);
      addTransform3D(world, camera, { x: 0 });
      yield* capture(tier + "-still", shots);
      yield* capture(tier + "-repeat", shots);
      for (const step of motionSteps) {
        addTransform3D(world, camera, { x: step * 0.0375 });
        app.stepN(1);
        yield* capture(tier + "-move-" + step, shots);
      }
      addTransform3D(world, camera, { x: 0 });
      yield* capture(tier + "-return", shots);
    }
    const warm: number[] = [];
    for (let i = 0; i < 32; i++) {
      const start = performance.now();
      app.frame(0);
      warm.push(performance.now() - start);
    }
    for (const [name, enable] of Object.entries(toggles)) {
      enable(false);
      yield* capture("without-" + name, shots);
      enable(true);
    }
    world.setField(camera, ColorAdjust, "lutStrength", 0);
    yield* capture("without-lut", shots);
    world.setField(camera, ColorAdjust, "lutStrength", 0.14);
    aa.mode = "off";
    yield* capture("without-aa", shots);
    world.set(camera, Camera3D, { projection: "orthographic", height: 6 });
    yield* capture("orthographic", shots);
    release();
    for (const entity of [...marks, left, right, mask, excluded, blocker])
      world.destroyImmediate(entity);
    yield* capture("released", shots);
    return { width, height, frames, coldMs, warmMs: summary(warm) } satisfies ParityReport;
  });
}
