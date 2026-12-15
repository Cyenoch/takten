import {
  holdInput,
  inputResource,
  isValidInput,
  LiveInput,
  playerInput,
  type Actions,
} from "@takten/input";

import type { NetInput } from "./input";

/**
 * Sends the actions of `@takten/input`: `defineActions` with as many players as there are seats, and systems that read
 * them with `readInput`. This machine's player has the devices of player 0, whatever the seat:
 * `app.get(LiveInput).assignDevices(0, "all")`.
 */
export function actionsInput(actions: Actions): NetInput {
  const resource = inputResource(actions);
  return {
    resources: [resource],
    byteLength: resource.byteLength / actions.players,
    liveHook: "input.sample",
    sample: (app, step, out) => app.get(LiveInput).samplePlayer(0, step, out),
    write: (app, seat, block) => playerInput(app, actions, seat).set(block),
    predict: (block, out) => holdInput(actions, block, out),
    isValid: (block) => isValidInput(actions, block),
  };
}
