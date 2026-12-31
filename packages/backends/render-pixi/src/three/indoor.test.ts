import { expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { Interior3D, Opening3D } from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { view3D } from "@takten/render";
import { addTransform3D, transform3D, transformPlugin } from "@takten/transform";
import { Frustum, MathUtils, Matrix4, PerspectiveCamera, Vector3 } from "three";

import { IndoorSky, roomRows } from "./indoor";
import { interiors } from "./visibility";

function street(zEye = 0) {
  const world = buildTestApp(
    createApp({ maxEntities: 32, presentationEntities: 32 })
      .use(transformPlugin)
      .use(transform3D({ storage: "presentation" }))
      .presentationComponent(Interior3D, Opening3D),
  ).presentation;
  const sky = new IndoorSky();
  const select = interiors(world);
  const camera = new PerspectiveCamera(90, 1, 0.1, 100);
  camera.position.z = zEye;
  const view = view3D({
    pose: affine3D.identity(),
    projection: { kind: "perspective", fovY: Math.PI / 2, near: 0.1, far: 100 },
    viewport: { x: 0, y: 0, width: 480, height: 480 },
    clearColor: 0,
  });

  function room(x: number, z: number, windows = 0) {
    const id = world.spawn();
    addTransform3D(world, id, { x, z, scaleX: 2, scaleY: 2, scaleZ: 2 });
    world.add(id, Interior3D, { skyVisibility: 0.2 });
    for (let i = 0; i < windows; i++) {
      world.add(world.spawn(), Opening3D, {
        from: id,
        face: "front",
        u: (i - 3) / 8,
        width: 0.1,
        skyReach: 0.5,
      });
    }
    return id;
  }

  // The axis-aligned test rooms share the camera's orientation. Read the same
  // local distances a fragment at the fixed receiver gets on either backend.
  function skyAt(x: number, point: Vector3) {
    camera.position.x = x;
    camera.updateMatrixWorld();
    const frustum = new Frustum().setFromProjectionMatrix(
      new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
    );
    sky.beginView("low");
    select(1, view, camera, frustum, sky, () => undefined, {
      unsealedInteriors: 0,
      portalOverflows: 0,
    });
    sky.pack(camera);
    const data = sky.table;
    expect(data[0]!).toBeLessThanOrEqual(2);
    let result = 1;
    for (let i = 0; i < data[0]!; i++) {
      const start = (1 + i * roomRows) * 4;
      const local = new Vector3(data[start + 3], data[start + 7], data[start + 11])
        .add(point)
        .sub(camera.position);
      if (Math.max(...local.toArray().map(Math.abs)) > 1) continue;
      let distance = 1;
      for (let j = data[start + 16]! * 4; j < data[start + 17]! * 4; j += 8) {
        const delta = local.clone().sub(new Vector3().fromArray(data, j));
        delta.set(Math.abs(delta.x), Math.abs(delta.y), Math.abs(delta.z));
        delta.sub(new Vector3().fromArray(data, j + 4)).max(new Vector3());
        distance = Math.min(distance, delta.length() * data[j + 3]!);
      }
      result = Math.min(
        result,
        MathUtils.lerp(1, data[start + 15]!, MathUtils.smoothstep(distance, 0, 1)),
      );
    }
    return result;
  }
  return { room, skyAt, world };
}

test("a nearer room crossing the frustum edge eases a visible interior out of the budget", () => {
  const { room, skyAt } = street();
  room(0, -14);
  room(-2, -4);
  room(8, -6);
  const wall = new Vector3(0, 0, -14);
  expect(skyAt(-4, wall)).toBeCloseTo(0.2);
  expect(skyAt(1, wall)).toBe(1);
  expect(Math.abs(skyAt(-0.0005, wall) - skyAt(0.0005, wall))).toBeLessThan(0.01);
});

test("two visible rooms exchange the last opening without a flash at the sill", () => {
  const { room, skyAt, world } = street();
  room(-5, -10, 6);
  const from = room(5, -10, 6);
  world.add(world.spawn(), Opening3D, { from, face: "back", skyReach: 0.5 });
  const sill = new Vector3(5, 0, -10.998);
  expect(skyAt(4, sill)).toBeCloseTo(1);
  expect(skyAt(-4, sill)).toBeCloseTo(0.2);
  expect(Math.abs(skyAt(-0.0005, sill) - skyAt(0.0005, sill))).toBeLessThan(0.01);
});

test("crossing a shared wall keeps the far window continuous even at zero room distance", () => {
  const { room, skyAt, world } = street(0.9);
  room(-1, 0, 6);
  const from = room(1, 0, 6);
  world.add(world.spawn(), Opening3D, { from, face: "back", u: 0.4, width: 0.1, skyReach: 0.5 });
  const sill = new Vector3(1.8, 0, -0.998);
  expect(skyAt(1.5, sill)).toBeCloseTo(1);
  expect(Math.abs(skyAt(-0.0005, sill) - skyAt(0.0005, sill))).toBeLessThan(0.01);
});

test("coincident volumes keep their darkest contribution through edits and restore", () => {
  const { room, skyAt, world } = street();
  const id = room(0, -3);
  world.setField(id, Interior3D, "skyVisibility", 0.05);
  room(0, -3);
  room(0, -3);
  const point = new Vector3(0, 0, -3);
  const before = world.snapshot();
  expect(skyAt(0, point)).toBeCloseTo(0.05);
  addTransform3D(world, id, { x: 20 });
  expect(skyAt(0, point)).toBeCloseTo(0.2);
  world.restore(before);
  expect(skyAt(0, point)).toBeCloseTo(0.05);
});

test("saturation beside two other volumes preserves the occupied room", () => {
  const { room, skyAt } = street();
  room(-1.1, 0);
  room(1.1, 0);
  room(0, 0);
  expect(skyAt(0, new Vector3(0, 0, -0.5))).toBeCloseTo(0.2);
});

test("coincident openings still transmit light at the per-room limit", () => {
  const { room, skyAt, world } = street();
  const from = room(0, -3);
  for (let i = 0; i < 13; i++)
    world.add(world.spawn(), Opening3D, { from, face: "front", skyReach: 0.5 });
  expect(skyAt(0, new Vector3(0, 0, -2.002))).toBeCloseTo(1);
});
