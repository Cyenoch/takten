import { CurrentApp, type App, type Plugin } from "@takten/core";
import { Context, Effect, Layer } from "effect";

import { hex } from "./recording";

class ReplayLayout extends Context.Service<ReplayLayout, { readonly hash: string }>()(
  "@takten/replay/ReplayLayout",
) {}

/**
 * Needed by every App that records or replays. Add it before plugins that write to the World.
 * The ECS keeps a fingerprint of the layout, field types included, in the Arena but does not expose it.
 * Before anything is spawned the state hash depends on that fingerprint, the seed, the step rate and the
 * initial resources, so it is taken here, when the World is brand new.
 */
export const replayPlugin: Plugin = {
  name: "replay",
  build(b) {
    b.provide(ReplayLayout, {
      backend: "replay",
      capabilities: { deterministic: true, rollback: true },
      layer: Layer.effect(
        ReplayLayout,
        Effect.map(CurrentApp, ({ world }) => ({ hash: hex(world.stateHash()) })),
      ),
    });
  },
};

export function layoutHash(app: App): string {
  return app.get(ReplayLayout).hash;
}
