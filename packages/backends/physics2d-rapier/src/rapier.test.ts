import { runPhysics2dContractTests } from "@takten/physics2d/testing";

import { backendOf } from "./backend";
import { newInstance } from "./testing/instances";

const rapier = newInstance();
runPhysics2dContractTests(() => backendOf(rapier), {
  // Its numbers have 32 bits.
  areaDigits: 4,
});
