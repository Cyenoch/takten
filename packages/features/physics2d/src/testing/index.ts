import { describe } from "bun:test";

import type { Physics2DBackend } from "../contract";
import { bodyTests } from "./body";
import { castTests } from "./cast";
import { characterTests } from "./character";
import { effectTests } from "./effect";
import { eventTests } from "./event";
import { groundTests } from "./ground";
import { jointTests } from "./joint";
import { queryTests } from "./query";
import { rollbackTests } from "./rollback";
import { STRICT, Scene, type Contract, type Tolerances } from "./scene";
import { shapeTests } from "./shape";
import { sleepTests } from "./sleep";

export { Scene };
export { motorTests } from "./motor";
export { driveTests } from "./drive";

/**
 * The behaviour every `physics2d` backend must show. Call it from the backend's own test file. Tolerances are about a
 * pixel, so different solvers can pass; determinism and rollback are only checked if the backend claims them.
 */
export function runPhysics2dContractTests(
  makeBackend: () => Physics2DBackend,
  tolerances: Partial<Tolerances> = {},
): void {
  const { name, capabilities, staticGround } = makeBackend();
  const contract: Contract = {
    tolerances: { ...STRICT, ...tolerances },
    scene: (settings, beforePhysics) => new Scene(makeBackend(), settings, beforePhysics),
    capabilities,
  };
  describe(`physics2d contract: ${name}`, () => {
    bodyTests(contract);
    shapeTests(contract);
    sleepTests(contract);
    jointTests(contract);
    effectTests(contract);
    castTests(contract);
    eventTests(contract);
    queryTests(contract);
    characterTests(contract);
    rollbackTests(contract);
    if (staticGround) groundTests(makeBackend);
  });
}
