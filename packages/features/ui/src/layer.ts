import { CurrentApp, type App, type AppBuilder } from "@takten/core";
import type {
  PlatformTextInput,
  TextInputEvent,
  TextInputOptions,
  TextInputSession,
} from "@takten/platform";
import { Context, Deferred, Effect, Exit, FiberSet, Layer } from "effect";

import type { Ui } from "./ui";

/** The interface of an App: `app.get(UiApi)`. */
export class UiApi extends Context.Service<UiApi, Ui>()("@takten/ui/UiApi") {}

export type OpenTextInput = (
  options: TextInputOptions,
  listener: (event: TextInputEvent) => void,
) => TextInputSession;

export function provideUi(
  b: AppBuilder<any, any>,
  textInput: PlatformTextInput,
  make: (app: App, openTextInput: OpenTextInput) => Ui,
): void {
  b.provide(UiApi, {
    backend: "retained",
    capabilities: { deterministic: false, rollback: false, presentationOnly: true },
    layer: Layer.effect(
      UiApi,
      Effect.gen(function* () {
        const app = yield* CurrentApp;
        const runFork = yield* FiberSet.makeRuntime<never>();
        const openTextInput: OpenTextInput = (options, listener) => {
          let acquired!: TextInputSession;
          const closed = Deferred.makeUnsafe<void>();
          runFork(
            Effect.scoped(
              Effect.acquireRelease(
                Effect.sync(() => {
                  acquired = textInput.open(options, (event) => {
                    if (event.type === "close") Deferred.doneUnsafe(closed, Exit.void);
                    listener(event);
                  });
                  return acquired;
                }),
                (session) => Effect.sync(() => session.close()),
              ).pipe(Effect.andThen(Deferred.await(closed))),
            ),
          );
          return acquired;
        };
        const ui = make(app, openTextInput);
        yield* Effect.addFinalizer(() => Effect.sync(() => ui.dispose()));
        return ui;
      }),
    ),
  });
}
