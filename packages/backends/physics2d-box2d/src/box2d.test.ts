import { runPhysics2dContractTests } from "@takten/physics2d/testing";

import { backendOn } from "./backend";
import { IMPORTS } from "./native";

const wasm = new WebAssembly.Module(
  await Bun.file(new URL("../box2d.wasm", import.meta.url)).arrayBuffer(),
);

runPhysics2dContractTests(() => backendOn(new WebAssembly.Instance(wasm, IMPORTS)), {
  // It solves the two corners of a landing one after the other. Plain Box2D wanders just as far.
  landingDrift: [0.5, 3, 25],
  // The same.
  landingTurn: 0.005,
  // Its numbers have 32 bits.
  areaDigits: 4,
  // Friction overshoots for one step, by 1.003 px/s.
  beltOvershoot: 2,
});
