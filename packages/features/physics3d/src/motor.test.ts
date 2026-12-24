import { expect, test } from "bun:test";
import { createWorld } from "@takten/ecs";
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
