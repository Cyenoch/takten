import { expect, test } from "bun:test";
import { BodyType, KinematicDrive2D, box } from "@takten/physics2d";
import {
  motorTests,
  driveTests,
  runPhysics2dContractTests,
  Scene,
} from "@takten/physics2d/testing";
import { addTransform, Transform2D } from "@takten/transform";

import { backendOn } from "./backend";
import { IMPORTS } from "./native";

const wasm = new WebAssembly.Module(
  await Bun.file(new URL("../box2d.wasm", import.meta.url)).arrayBuffer(),
);

const backend = () => backendOn(new WebAssembly.Instance(wasm, IMPORTS));
motorTests(backend);
driveTests(backend);
test("kinematic deck rejects excessive Box2D speed and turn before moving", () => {
  const scene = new Scene(backend(), {}, undefined, { drives: {} });
  const { app } = scene;
  const { world } = app;
  const driver = world.spawn();
  addTransform(world, driver);
  const deck = scene.body({ x: 0, y: 0 }, box(20, 10), { type: BodyType.Kinematic });
  world.add(deck, KinematicDrive2D, { driver });
  app.step();
  for (const target of [
    { x: 1000, rotation: 0 },
    { x: 0, rotation: Math.PI / 2 },
  ]) {
    world.set(driver, Transform2D, target);
    expect(() => app.step()).toThrow(new RegExp(`platform ${deck}.*solver limits.*step`));
    expect(scene.at(deck)).toMatchObject({ x: 0, rotation: 0 });
  }
  world.set(deck, KinematicDrive2D, { place: true });
  app.step();
  expect(scene.at(deck).rotation).toBeCloseTo(Math.PI / 2);
  expect(scene.velocity(deck).angular).toBe(0);
  scene.dispose();
});
runPhysics2dContractTests(backend, {
  // It solves the two corners of a landing one after the other. Plain Box2D wanders just as far.
  landingDrift: [0.5, 3, 25],
  // The same.
  landingTurn: 0.005,
  // Its numbers have 32 bits.
  areaDigits: 4,
  // Friction overshoots for one step, by 1.003 px/s.
  beltOvershoot: 2,
});
