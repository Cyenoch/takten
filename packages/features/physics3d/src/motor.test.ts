import { expect, test } from "bun:test";
import { createWorld, inspectSnapshot } from "@takten/ecs";
import { CharacterController3D } from "./components";
import { CharacterMotor3D, driveMotor3D } from "./motor";

test("a generation admits only one valid movement source per step", () => {
  const world = createWorld({ maxEntities: 64, components: [CharacterMotor3D] });
  const id = world.spawn();
  world.add(id, CharacterMotor3D, { generation: 1 });
  const velocity = { kind: "velocity", x: 1, y: -3, z: 2 } as const;
  expect(() => driveMotor3D(world, id, 1, { ...velocity, y: Infinity })).toThrow(/desiredY/);
  expect(() => driveMotor3D(world, id, 1, { x: 0, z: 0, halfHeight: 0 })).toThrow(/halfHeight/);
  expect(driveMotor3D(world, id, 1, velocity)).toBe(true);
  expect(() => driveMotor3D(world, id, 1, { x: 1, z: 0, jump: true })).toThrow(/duplicate/);
});

test("controller churn preserves slot order, generation and future allocation across restore", () => {
  const controller = { ...CharacterController3D, capacity: 2 };
  const world = createWorld({ maxEntities: 128, components: [controller] });
  const first = world.spawn();
  const second = world.spawn();
  const third = world.spawn();
  const query = world.query(CharacterController3D);
  const size = () =>
    inspectSnapshot(world).tables.find((t) => t.owner === "component:CharacterController3D")!.bytes;
  world.add(second, CharacterController3D, { mass: 40 });
  const one = size();
  world.add(first, CharacterController3D, { mass: 50 });
  expect(size()).toBeGreaterThan(one);
  expect(() => world.add(third, CharacterController3D)).toThrow(/capacity/);
  expect(query.first()).toBe(first);
  const checkpoint = world.snapshot();
  const churn = () => {
    world.destroyImmediate(first);
    expect(world.indexOf(first, CharacterController3D)).toBe(-1);
    const next = world.spawn();
    expect(world.slotOf(next)).toBe(world.slotOf(first));
    world.add(next, CharacterController3D, { mass: 60 });
    expect(query.first()).toBe(next);
    expect(world.get(second, CharacterController3D).mass).toBe(40);
    expect(world.has(first, CharacterController3D)).toBe(false);
    return { next, hash: world.stateHash() };
  };
  const expected = churn();
  world.restore(checkpoint);
  expect(churn()).toEqual(expected);
});
