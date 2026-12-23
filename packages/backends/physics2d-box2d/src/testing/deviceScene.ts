/** A scene for devices that run no tests: 100 bodies in a cave, with joints, two players, digging and loading of chunks. */
import { makeCave } from "../../bench/scenes";
import { box2dCave } from "./box2dCave";
import { caveGame, play } from "./caveGame";

/** Step and state hash. The test of this package keeps them up to date. */
export const EXPECTED_HASHES: readonly (readonly [step: number, hash: number])[] = [
  [1, 3193682529],
  [60, 2825908870],
  [150, 1720229135],
  [300, 2585644906],
];

/** `instance`: a new one of `box2d.wasm`, made with `IMPORTS` of `native.ts`. */
export function deviceScene(instance: WebAssembly.Instance) {
  const cave = makeCave(128);
  const game = caveGame({
    backend: box2dCave({ instantiate: () => instance, imageBytes: 1_000_000 }),
    chunks: cave.boxes,
    bodies: cave.bodies.slice(0, 100),
    gravity: 400,
  });
  const { world } = game.app;
  return {
    get stepIndex() {
      return game.app.stepIndex;
    },
    step: () => play(game, 1),
    hash: () => world.stateHash(),
    snapshot: () => world.snapshot(),
    /** Box2D takes the state over at the start of the next step. */
    restore: (snapshot: Uint8Array) => world.restore(snapshot),
  };
}
