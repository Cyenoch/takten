import assert from "node:assert/strict";
import type { EntityId, World } from "@takten/ecs";
import {
  Environment3D,
  Light3D,
  LightProbeVolume3D,
  Primitive3D,
  Surface3D,
  VisibilityRange3D,
} from "@takten/graphics3d";
import {
  surfaceHandle,
  view3D,
  type SpatialLightingDiagnostic,
  type SpatialLightingRequest,
  type View3D,
} from "@takten/render";
import { ChildOf, StaticTransform3D, Transform3D } from "@takten/transform";
import { compileSpatialShaderSource } from "../../../../tools/build/src/shaders/project";
import type { NativeRender } from "../backend";

function compile(name: string, body: string, channel = "") {
  return compileSpatialShaderSource(
    `// @spatial pbr
fn effect(uv: vec2<f32>) -> vec4<f32> { ${body} }
${channel}`,
    name + ".shader.wgsl",
  );
}

const normalMask = compile(
  "normal-mask",
  "return vec4<f32>(1.0, 1.0, 1.0, 0.5 + 0.5 * viewNormal.z);",
);
const signed = compile("distance", "return vec4<f32>(1.0, 1.0, 1.0, uv.x - 0.5);");
const horizon = compile("horizon", "return vec4<f32>(1.0, 1.0, 1.0, horizonVisibility);");
const paint = compile("paint", "return vec4<f32>(0.5 + 0.25 * uTime, 1.0, 1.0, 1.0);");
const cut = compile("cut", "if (uv.y < uTime) { discard; } return vec4<f32>(1.0);");
const emission = compile(
  "cut-channel",
  "return vec4<f32>(1.0);",
  "fn emission(uv: vec2<f32>) -> vec3<f32> { if (uv.y < uTime) { discard; } return vec3<f32>(0.0); }",
);

interface LightingFixture {
  world: World;
  view: View3D;
  render: NativeRender;
  receiver: EntityId;
  create(x: number, y: number, z: number, sx?: number, sy?: number, sz?: number): EntityId;
  inspect(request?: SpatialLightingRequest): SpatialLightingDiagnostic;
  reset(): void;
  compareFull(label: string): SpatialLightingDiagnostic;
}

/** Compare linear HDR at the receiver with a one-light replay bypassing only its shadow. */
export function checkShadowCoverage({
  world,
  view,
  render,
  receiver,
  create,
  inspect,
  reset,
  compareFull,
}: LightingFixture) {
  const { spatial } = render;
  assert(spatial.kind === "rendered");
  const { width, height } = view.viewport;
  const samples = [];
  function check(entity: EntityId, x: number, y: number, blocked: boolean, label: string) {
    const { pixel } = inspect({
      pixel: {
        camera: view.camera,
        world: "presentation",
        light: { domain: 1, entity },
        x: Math.floor(width / 2 + (x * height) / 8),
        y: Math.floor(height / 2 - (y * height) / 8),
      },
    });
    assert(pixel?.status === "measured" && pixel.withoutLight && pixel.withoutShadow, label);
    const direct = pixel.color[0] - pixel.withoutLight[0];
    const open = pixel.withoutShadow[0] - pixel.withoutLight[0];
    assert(
      open > 0.01 && Math.abs(direct - (blocked ? 0 : open)) < 0.001,
      label + " " + JSON.stringify({ direct, open, blocked, surface: pixel.reference }),
    );
    return { label, direct, open, blocked };
  }
  for (const kind of ["point", "spot", "directional"] as const) {
    reset();
    const lamp = create(0, 0, 4.1);
    world.add(lamp, Light3D, {
      kind,
      intensity: 20,
      range: 12,
      castShadow: true,
      occlusion: kind === "directional" ? "optional" : "required",
    });
    const wall = create(0, 0, 4, 3, 3, 0.04);
    world.add(wall, Primitive3D, { castShadow: true });
    world.add(wall, VisibilityRange3D, { shadowOnly: true });
    world.addTag(wall, StaticTransform3D);
    if (kind !== "directional") {
      // The receiver is 4.1 m from the light. Neither it nor the wall reaches this map.
      world.setField(lamp, Light3D, "shadowNear", 4.2);
      samples.push(check(lamp, 0, 0, true, kind + " before the required shadow map"));
      world.setField(lamp, Light3D, "occlusion", "optional");
      samples.push(check(lamp, 0, 0, false, kind + " before the optional shadow map"));
      world.set(lamp, Light3D, { shadowNear: 0.1, occlusion: "required" });
    }
    samples.push(check(lamp, 0.28, 0.13, true, kind + " near-plane wall"));
    world.setField(wall, Primitive3D, "castShadow", false);
    samples.push(check(lamp, 0.28, 0.13, false, kind + " wall removed"));
    if (kind === "spot") {
      // Bias moves the sample to a depth of 1.1 m, where the cone radius is 1.91 m.
      world.setField(lamp, Light3D, "shadowNormalBias", 3);
      samples.push(check(lamp, 1.75, 0, false, "inside the biased spot projection"));
      samples.push(check(lamp, 2.05, 0, true, "outside the biased spot projection"));
      world.setField(lamp, Light3D, "shadowNormalBias", 0);
    }

    world.set(lamp, Transform3D, { x: -2, z: 4, qy: -Math.sqrt(0.1), qw: Math.sqrt(0.9) });
    world.set(wall, Transform3D, { x: -0.5, z: 2, scaleX: 1.25, scaleY: 1.5, scaleZ: 1 });
    world.set(wall, Primitive3D, { kind: "plane", castShadow: true });
    world.add(wall, Surface3D, { alphaMode: "mask" });
    for (const reversed of [false, true]) {
      for (const scaleX of [-1.25, 1.25]) {
        world.set(wall, Transform3D, { scaleX, qy: reversed ? 1 : 0, qw: reversed ? 0 : 1 });
        for (const side of ["front", "back", "double"] as const) {
          world.setField(wall, Surface3D, "side", side);
          const blocked = side === "double" || reversed === (side === "front");
          samples.push(check(lamp, 1, 0, blocked, [kind, side, reversed, scaleX].join("/")));
        }
      }
    }
    samples.push(check(lamp, -2, 0, false, kind + " beside the wall"));
    compareFull(kind + " sidedness");

    // The same triangle faces the display camera and faces away from the light.
    reset();
    const back = create(3, 0, -2);
    const z = -2 / Math.sqrt(13);
    world.set(back, Transform3D, { qy: Math.sqrt((1 - z) / 2), qw: Math.sqrt((1 + z) / 2) });
    world.add(back, Light3D, { kind, intensity: 20, range: 9, castShadow: true });
    world.set(receiver, Transform3D, { qy: 0.5, qw: Math.sqrt(0.75) });
    // Intersect the left half (u < 0.5), so the signed coverage is negative.
    const sheet = create(1.85, 0, -1, 2, 2, 1);
    world.add(sheet, Primitive3D, { kind: "plane", castShadow: true });
    world.addTag(sheet, StaticTransform3D);
    world.add(sheet, Surface3D, { side: "double" });
    for (const shader of [normalMask, signed, cut, emission]) {
      world.set(sheet, Surface3D, {
        shader: surfaceHandle(shader),
        alphaMode: shader === normalMask ? "mask" : "opaque",
      });
      const writer = spatial.bindUniforms({ world: "presentation", entity: sheet }, shader);
      writer.commit({ time: 0.25 });
      const label = kind + " " + shader.name;
      samples.push(check(back, 0, 0, true, label));
      if (kind !== "directional") assert.equal(inspect().cost.shadowDraws, 0, label);
      compareFull(label);
      if (shader === cut || shader === emission) {
        writer.commit({ time: 0.75 });
        samples.push(check(back, 0, 0, false, label + " opened"));
        compareFull(label + " opened");
      }
      writer.release();
    }
  }

  reset();
  const spot = create(0, 0, 4);
  const rig = create(0, 0, 0);
  world.relate(spot, ChildOf, rig);
  world.add(spot, Light3D, {
    kind: "spot",
    range: 8,
    intensity: 20,
    castShadow: true,
    occlusion: "required",
  });
  const point = create(-1, 0, 4, 1, 1, 0);
  world.add(point, Light3D, { kind: "point", range: 8, intensity: 20, castShadow: true });
  for (const scaleZ of [1, -1, 0, 1]) {
    world.setField(rig, Transform3D, "scaleZ", scaleZ);
    const report = inspect();
    const entry = report.lights.find((l) => l.entity === spot)!;
    assert.equal(entry.decision, scaleZ === 0 ? "invalid-direction" : "admitted");
    assert.equal(report.shadows.length, scaleZ === 0 ? 1 : 2);
    samples.push(check(point, 0, 0, false, "other lamp with rig scale " + scaleZ));
  }

  reset();
  for (let i = 0; i < 4; i++)
    world.add(create(i / 8, 0, 3), Light3D, { kind: "point", range: 12, castShadow: true });
  const room = create(0, 0, 3, 3, 3, 3);
  world.add(room, Primitive3D, { castShadow: true });
  world.addTag(room, StaticTransform3D);
  world.add(room, Surface3D, { side: "double", shader: surfaceHandle(paint) });
  const writer = spatial.bindUniforms({ world: "presentation", entity: room }, paint);
  const draws = [];
  for (const [time, x] of [
    [0, 0],
    [0, 0],
    [0.5, 0],
    [0.5, 0.1],
    [0.5, 0.1],
  ] as const) {
    writer.commit({ time });
    render.setViews([view3D({ ...view, pose: { ...view.pose, m03: x } })]);
    draws.push(inspect().cost.shadowDraws);
  }
  writer.release();
  assert.deepEqual(draws, [24, 0, 0, 0, 0]);
  reset();
  return { samples, draws };
}

/** The display camera sees the mask at x = 0 and its shadow beside it at x = 0.24. */
export function checkHorizonCoverage(
  { world, view, render, receiver, create, inspect, compareFull }: LightingFixture,
  probe: EntityId,
) {
  const { spatial } = render;
  assert(spatial.kind === "rendered");
  const panel = create(0, 0, 0, 0.3, 0.8);
  world.add(panel, Primitive3D, { kind: "plane", castShadow: true });
  world.addTag(panel, StaticTransform3D);
  world.add(panel, Surface3D, {
    shader: surfaceHandle(horizon),
    side: "double",
    alphaMode: "mask",
  });
  const binding = spatial.bindUniforms({ world: "presentation", entity: panel }, horizon);
  binding.commit({ time: 0 });
  world.set(receiver, Transform3D, { x: 0.24, scaleX: 1, scaleY: 1 });
  const lamp = create(-0.6, 0, 0);
  world.add(lamp, Light3D, { intensity: 20, range: 8, castShadow: true, shadowSize: 4 });
  const { width, height } = view.viewport;
  const pick = (x: number) =>
    inspect({
      pixel: {
        camera: view.camera,
        world: "presentation",
        light: { domain: 1, entity: lamp },
        x: Math.floor(width / 2 + (x * height) / 3),
        y: Math.floor(height / 2),
      },
    });
  const samples = [];
  for (const kind of ["point", "spot", "directional"] as const) {
    const sun = kind === "directional";
    const yaw = sun ? -Math.atan(0.6) : 0;
    world.set(lamp, Transform3D, { qy: Math.sin(yaw / 2), qw: Math.cos(yaw / 2) });
    world.set(lamp, Light3D, { kind, occlusion: sun ? "optional" : "required" });
    // The first three eye positions round to the same absolute f32. Only
    // the relative row distinguishes the two sides of the 0.5 cutoff.
    for (const [shift, depth, enabled] of [
      [256, 6.59998, true],
      [256, 6.600008, true],
      [256, 6.59998, true],
      [256, 6.59998, false],
      [256, 6.59998, true],
      [512.125, 6.6, true],
      [512.125, 6.6, false],
      [512.125, 6.6, true],
    ] as const) {
      world.setField(panel, Transform3D, "z", shift + 0.05);
      world.setField(receiver, Transform3D, "z", shift - 0.35);
      world.setField(lamp, Transform3D, "z", shift + 1.05);
      world.setField(probe, Transform3D, "z", shift);
      world.setField(probe, LightProbeVolume3D, "enabled", enabled);
      const eye = shift + 0.05 + depth;
      render.setViews([
        view3D({
          ...view,
          pose: { ...view.pose, m23: eye },
          projection: { kind: "orthographic", height: 3, near: 0.1, far: 12 },
          range: {
            horizonStart: 6.1,
            horizonEnd: 7.1,
            shadowFadeStart: 8,
            shadowDistance: 10,
            shadowStrength: 1,
          },
        }),
      ]);
      const { pixel, cost, probes } = pick(0.24);
      const repeat = pick(0);
      assert(pixel?.status === "measured" && pixel.withoutLight && pixel.withoutShadow);
      assert(repeat.pixel?.status === "measured" && repeat.pixel.reference);
      const material = repeat.pixel.reference.material;
      const direct = pixel.color[0] - pixel.withoutLight[0];
      const bypass = pixel.withoutShadow[0] - pixel.withoutLight[0];
      const row = {
        kind,
        shift,
        depth,
        enabled,
        material,
        direct,
        bypass,
        draws: cost.shadowDraws,
      };
      assert.equal(probes[0]?.decision, enabled ? "admitted" : "disabled");
      assert.equal(pixel.reference?.material, "lit");
      assert(bypass > 0.01, JSON.stringify(row));
      assert.equal(direct, material === "custom" ? 0 : bypass, JSON.stringify(row));
      if (enabled) assert.equal(material, depth <= 6.6 ? "custom" : "lit", JSON.stringify(row));
      if (!sun) {
        assert(cost.shadowDraws! > 0, JSON.stringify(row));
        assert.equal(repeat.cost.shadowDraws, 0);
      }
      samples.push(row);
    }
    compareFull(kind + " horizon coverage");
  }
  binding.release();
  return samples;
}

/** Measure the contribution of one admitted lamp, including at the axis of a subpixel cone. */
export function checkLightVolumes({
  world,
  view,
  render,
  receiver,
  create,
  inspect,
  reset,
}: LightingFixture) {
  const eye = { ...view.pose, m23: 5 };
  const viewport = { x: 0, y: 0, width: 129, height: 65 };
  const point = (entity: EntityId, offset = 0) => {
    const report = inspect({
      pixel: {
        world: "presentation",
        camera: view.camera,
        light: { domain: 1, entity },
        x: 64 + offset,
        y: 32,
      },
    });
    const pixel = report.pixel;
    assert(pixel?.status === "measured" && pixel.withoutLight, JSON.stringify(pixel));
    return {
      direct: pixel.color[0] - pixel.withoutLight[0],
      bypass: pixel.withoutShadow && pixel.withoutShadow[0] - pixel.withoutLight[0],
      cone: pixel.reference?.cone,
      report,
    };
  };
  reset();
  render.setQuality("low");
  const center = create(0, 0, 3);
  const competitor = create(3.5, 0, 3);
  for (const entity of [center, competitor])
    world.add(entity, Light3D, {
      kind: entity === center ? "point" : "spot",
      range: 4,
      angle: 0.1,
      intensity: 9,
      priority: entity === center ? 0 : 10,
      occlusion: "required",
      castShadow: true,
    });
  const admission = [];
  for (const projection of [
    { kind: "perspective", fovY: 0.4899573262537283, near: 0.1, far: 10 },
    { kind: "orthographic", height: 2, near: 0.1, far: 10 },
  ] as const) {
    render.setViews([view3D({ ...view, pose: eye, viewport, projection })]);
    const { direct, report } = point(center);
    assert(direct > 0.1 && report.lights.find((l) => l.entity === center)?.shadow === "mapped");
    assert.equal(report.lights.find((l) => l.entity === competitor)?.decision, "frustum");
    admission.push({ projection, direct, lights: report.lights });
  }
  world.set(competitor, Light3D, { kind: "point", range: 1 });
  world.set(competitor, Transform3D, { x: 2.8, y: 1.8 });
  const corner = point(center);
  assert(corner.direct > 0.1);
  assert.equal(corner.report.lights.find((l) => l.entity === competitor)?.decision, "frustum");

  reset();
  const spot = create(0, 0, 3);
  world.add(spot, Light3D, { kind: "spot", range: 4, intensity: 9 });
  for (let i = 0; i < 16; i++) world.add(create(0, 0, 1), Light3D, { kind: "point", range: 0.1 });
  world.setField(view.camera, Environment3D, "localLights", "clustered");
  render.setViews([
    view3D({
      ...view,
      pose: eye,
      viewport,
      projection: { kind: "orthographic", height: 0.02, near: 0.1, far: 10 },
    }),
  ]);
  world.set(receiver, Transform3D, { scaleX: 0.04, scaleY: 0.025 });
  world.setField(spot, Light3D, "angle", 0.0001);
  const centerPixel = point(spot);
  const adjacent = point(spot, 1);
  assert(centerPixel.direct > 0.1 && centerPixel.cone === "inside");
  assert(adjacent.direct === 0 && adjacent.cone === "outside");
  const blocker = create(0, 0, 1.5, 0.01, 0.01, 0.05);
  world.add(blocker, Primitive3D, { castShadow: true });
  world.add(blocker, VisibilityRange3D, { shadowOnly: true });
  const shadows = [];
  for (const angle of [0.0001, 1e-7]) {
    world.set(spot, Light3D, { angle, castShadow: true });
    world.setField(blocker, Primitive3D, "castShadow", true);
    const blocked = point(spot);
    world.setField(blocker, Primitive3D, "castShadow", false);
    const open = point(spot);
    assert.equal(blocked.direct, 0);
    assert.equal(blocked.bypass, centerPixel.direct);
    assert.equal(open.direct, blocked.bypass);
    shadows.push({ angle, blocked: blocked.direct, open: open.direct, bypass: blocked.bypass });
  }
  world.destroyImmediate(blocker);
  const cones = [];
  for (const angle of [0.0001, 0.0002, 0.0003, 0.35]) {
    // Three pixels span 75% of the cone radius at a depth of three metres.
    const height = (65 * 3 * angle) / 4;
    world.set(receiver, Transform3D, { scaleX: height * 2, scaleY: height * 1.1 });
    render.setViews([
      view3D({
        ...view,
        pose: eye,
        viewport,
        projection: {
          kind: "orthographic",
          height,
          near: 0.1,
          far: 10,
        },
      }),
    ]);
    for (const mode of ["clustered", "direct"] as const) {
      world.setField(view.camera, Environment3D, "localLights", mode);
      for (const castShadow of [false, true]) {
        world.set(spot, Light3D, { angle, castShadow, penumbra: 0 });
        const axis = point(spot);
        const inside = point(spot, 3);
        const outside = point(spot, 5);
        assert.equal(
          axis.report.lights.find((l) => l.entity === spot)?.shadow,
          castShadow ? "mapped" : "off",
        );
        assert.equal(axis.report.clusters?.slots.length, mode === "clustered" ? 17 : undefined);
        assert(axis.direct > 0.1 && axis.cone === "inside");
        assert(inside.direct > 0.05 && inside.cone === "inside");
        assert(outside.direct === 0 && outside.cone === "outside");
        world.setField(spot, Light3D, "penumbra", 0.5);
        const softAxis = point(spot);
        const soft = point(spot, 3);
        const ratio = soft.direct / inside.direct;
        const angleAtPixel = Math.atan(0.75 * angle);
        const t =
          (Math.cos(0.5 * angle) - Math.cos(angleAtPixel)) /
          (Math.cos(0.5 * angle) - Math.cos(angle));
        const expected = 1 - t * t * (3 - 2 * t);
        assert(Math.abs(axis.direct - softAxis.direct) < 0.001);
        assert(Math.abs(ratio - expected) < 0.005, JSON.stringify({ angle, ratio, expected }));
        cones.push({
          angle,
          mode,
          castShadow,
          axis: axis.direct,
          inside: inside.direct,
          outside: outside.direct,
          ratio,
          expected,
        });
      }
    }
  }
  reset();
  return {
    admission,
    corner: corner.direct,
    center: centerPixel.direct,
    adjacent: adjacent.direct,
    shadows,
    cones,
  };
}
