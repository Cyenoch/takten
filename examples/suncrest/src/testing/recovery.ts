import type { GameStart } from "@takten/build/runtime";
import type { AppOptions } from "@takten/core";
import { Platform } from "@takten/platform";
import { Effect } from "effect";
import { configure as suncrest } from "../main";

export * from "../main";

// Only the two live peers use inspection. The ordinary Web entry still draws with Pixi.
export const configure = Effect.fn("Suncrest.recovery")(function* (
  options: AppOptions,
  start: GameStart,
) {
  const platform = yield* Platform;
  return yield* suncrest(
    options,
    start,
    platform.roomPlaytest ? { options: "paired", render: "inspection" } : undefined,
  );
});
