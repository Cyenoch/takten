import { test, expect } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  Interior3D,
  Opening3D,
  Primitive3D,
  Surface3D,
  VisibilityRange3D,
} from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { NULL_ENTITY } from "@takten/ecs";
import { project3D, view3D } from "@takten/render";
import { addTransform3D, ChildOf, transform3D, transformPlugin } from "@takten/transform";
import {
  Box3,
  BoxGeometry,
  Frustum,
  Matrix4,
  Mesh,
  OrthographicCamera,
  PerspectiveCamera,
  Vector3,
} from "three";
import { IndoorSky } from "./indoor";
import { interiors, selectDetail, worldError, type DetailHistory } from "./visibility";

test("a collapsing room cannot hide a receiver until its displayed box recovers", () => {
  const world = buildTestApp(
    createApp({ maxEntities: 8, presentationEntities: 8 })
      .use(transformPlugin)
      .use(transform3D({ storage: "presentation" }))
      .presentationComponent(Interior3D, Opening3D, Primitive3D, Surface3D, VisibilityRange3D),
  ).presentation;
  const view = view3D({
    pose: affine3D.identity(),
    viewport: { x: 0, y: 0, width: 100, height: 100 },
    projection: { kind: "perspective", fovY: Math.PI / 2, near: 0.1, far: 10 },
    clearColor: 0,
  });
  const camera = new PerspectiveCamera(90, 1, 0.1, 10);
  const frustum = new Frustum().setFromProjectionMatrix(camera.projectionMatrix);
  const sky = new IndoorSky();
  const walk = interiors(world);
  const parent = world.spawn();
  addTransform3D(world, parent);
  const zone = world.spawn();
  world.relate(zone, ChildOf, parent);
  // One opaque box covers every face throughout the animation.
  const wall = world.spawn();
  world.add(wall, Primitive3D);
  const mesh = new Mesh(new BoxGeometry());
  mesh.scale.setScalar(2);
  mesh.position.z = -4;
  mesh.updateMatrixWorld();
  world.add(zone, Interior3D, {
    left: wall,
    right: wall,
    bottom: wall,
    top: wall,
    back: wall,
    front: wall,
    skyVisibility: 0.2,
  });
  const receiver = new Box3(new Vector3(0, -0.1, -4.1), new Vector3(0, 0.1, -3.9));
  // A thin orthogonal basis is usable until its inverse overflows the device table.
  for (const [scaleX, qz, valid] of [
    [1, 0.5, true],
    [1e-15, 0.5, false],
    [-1, 0.5, true],
    [0, 0.5, false],
    [1e-15, 0, true],
    [1e-39, 0, false],
    [1, 0, true],
  ] as const) {
    addTransform3D(world, parent, { scaleX });
    addTransform3D(world, zone, { z: -4, qz, qw: Math.sqrt(1 - qz * qz) });
    sky.beginView("high");
    const report = { unsealedInteriors: 0, portalOverflows: 0 };
    const hidden = walk(1, view, camera, frustum, sky, () => mesh.matrixWorld, report);
    expect(report.unsealedInteriors).toBe(Number(!valid));
    sky.pack(camera);
    expect(hidden(zone, receiver)).toBe(valid);
    expect(sky.table[0]).toBe(Number(valid));
  }
});

test("error bounds include nonuniform scale and shear along combined axes", () => {
  const scale = new Matrix4().makeScale(-2, 4, 0.25);
  expect(worldError(scale, 0.125)).toBe(0.5);
  const shear = new Matrix4().makeShear(1, 0, 0, 0, 0, 0);
  const diagonal = new Vector3(1, 1, 0).normalize().applyMatrix4(shear);
  expect(worldError(shear, 1)).toBeGreaterThanOrEqual(diagonal.length());
  expect(worldError(shear, 1)).toBeCloseTo(Math.sqrt(3), 12);
});

test("hard distance and error thresholds override residence while coarsening requires both margins", () => {
  const view = view3D({
    pose: affine3D.identity(),
    projection: { kind: "perspective", fovY: Math.PI / 2, near: 0.1, far: 100 },
    viewport: { x: 0, y: 0, width: 200, height: 100 },
    clearColor: 0,
  });
  const camera = new PerspectiveCamera();
  const policy = {
    chunk: NULL_ENTITY,
    occluder: false,
    zone: NULL_ENTITY,
    base: 2,
    minimumDistance: 5,
    deviation: 0.1,
    tolerance: 1,
    hysteresis: 0.1,
    residence: 2,
    transition: 0,
    shadowOnly: false,
    near: 0,
    far: 0,
    shadowFar: 0,
    shadowFade: 0,
    shadowTolerance: 0,
  };
  let previous: DetailHistory | undefined;
  const advance = (distance: number, height: number) => {
    const box = new Box3(new Vector3(-0.1, -0.1, -distance - 1), new Vector3(0.1, 0.1, -distance));
    const choice = selectDetail(
      view,
      camera,
      box,
      policy.deviation,
      policy,
      previous,
      2 * height,
      height,
    );
    previous = { ...choice, revision: 1, source: box, handle: 1 };
    return choice.exact;
  };
  expect([
    advance(7, 100),
    advance(4, 10),
    advance(7, 100),
    advance(5.3, 10),
    advance(7, 100),
    advance(7, 141),
    advance(7, 138),
    advance(7, 130),
    advance(7, 120),
  ]).toEqual([false, true, true, true, false, true, true, true, false]);
  const box = new Box3(new Vector3(-1, -1, -12), new Vector3(1, 1, -10));
  const ortho = new OrthographicCamera();
  previous = undefined;
  const zoom = (span: number) => {
    const sample = {
      ...view,
      projection: { kind: "orthographic" as const, height: span, near: 0.1, far: 100 },
    };
    const choice = selectDetail(sample, ortho, box, policy.deviation, policy, previous, 200, 100);
    const start = project3D(sample, { x: 0, y: 0, z: -10 });
    const end = project3D(sample, { x: policy.deviation, y: 0, z: -10 });
    if (start.kind !== "visible" || end.kind !== "visible") throw new Error("projection clipped");
    expect(choice.pixels).toBeCloseTo(end.x - start.x, 10);
    previous = { ...choice, revision: 1, source: box, handle: 1 };
    return choice.exact;
  };
  expect([12, 9, 10.1, 10.5, 11.2, 10.1, 9.8].map(zoom)).toEqual([
    false,
    true,
    true,
    true,
    false,
    false,
    true,
  ]);
  // An off-axis canopy straddles the near plane. Only the perspective projection is singular.
  box.min.set(7, -1, -12);
  box.max.set(8, 1, 1);
  previous = undefined;
  expect(zoom(13)).toBe(false);
  policy.transition = 0.5;
  const side = {
    ...view,
    projection: { kind: "orthographic" as const, height: 40 / 3, near: 0.1, far: 100 },
  };
  expect(
    selectDetail(side, ortho, box, policy.deviation, policy, previous, 200, 100).blend,
  ).toBeCloseTo(0.5);
  expect(selectDetail(view, camera, box, policy.deviation, policy, previous, 200, 100).blend).toBe(
    1,
  );
});
