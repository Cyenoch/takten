import { CurrentApp, type App, type AppBuilder } from "@takten/core";
import { Render } from "@takten/render";
import { Context, Effect, Layer } from "effect";

import type { DebugApi } from "./plugin";

export class Debug extends Context.Service<Debug, DebugApi>()("@takten/debug/Debug") {}

export function provideDebug(
  b: AppBuilder<any, any>,
  make: (app: App) => { readonly api: DebugApi; readonly release: () => void },
): void {
  b.provide(Debug, {
    backend: "builtin",
    capabilities: { deterministic: false, rollback: false, presentationOnly: true },
    layer: Layer.effect(
      Debug,
      Effect.gen(function* () {
        const app = yield* CurrentApp;
        const render = yield* Render;
        const stopStats = render.collectStats();
        const { api, release } = make(app);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            stopStats();
            release();
          }),
        );
        return api;
      }),
    ),
  });
}
