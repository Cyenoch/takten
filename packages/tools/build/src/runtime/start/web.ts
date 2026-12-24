import { downloadError, statusError, type DownloadError, type StartScreen } from "@takten/platform";
import { Effect, PubSub, SubscriptionRef } from "effect";

import { openScreen } from "./openScreen";
import { problemOf, showFiles, type Start, type StartConfig } from "./start";
import { StartFiles, type StartSignals } from "./startFiles";

/** Id of the script with the game in the page. */
export const GAME_SCRIPT = "game-code";

declare global {
  /** From the script in the page to the one with the game. */
  // oxlint-disable-next-line no-var
  var engineStart: Start | undefined;
}

const makeSignals = Effect.gen(function* () {
  const hidden = yield* SubscriptionRef.make(document.hidden);
  const online = yield* SubscriptionRef.make(navigator.onLine);
  const set = (ref: SubscriptionRef.SubscriptionRef<boolean>, value: boolean) => {
    ref.value = value;
    PubSub.publishUnsafe(ref.pubsub, value);
  };
  const onVisibility = () => set(hidden, document.hidden);
  const onOnline = () => set(online, true);
  const onOffline = () => set(online, false);
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      document.addEventListener("visibilitychange", onVisibility);
      addEventListener("online", onOnline);
      addEventListener("offline", onOffline);
    }),
    () =>
      Effect.sync(() => {
        document.removeEventListener("visibilitychange", onVisibility);
        removeEventListener("online", onOnline);
        removeEventListener("offline", onOffline);
      }),
  );
  const signals: StartSignals = {
    hidden,
    online,
    lifecycle: {
      onShow(listener) {
        const changed = () => !document.hidden && listener();
        document.addEventListener("visibilitychange", changed);
        return () => document.removeEventListener("visibilitychange", changed);
      },
    },
    onOnline(listener) {
      addEventListener("online", listener);
      return () => removeEventListener("online", listener);
    },
  };
  return signals;
});

/** Whether the server has the file now, past what the browser remembers. */
const ask = (url: string): Effect.Effect<void, DownloadError> =>
  Effect.tryPromise({
    try: (signal) => fetch(url, { cache: "no-store", signal }),
    catch: (cause) => downloadError("network", String(cause), { cause }),
  }).pipe(
    Effect.flatMap((response) =>
      response.ok ? Effect.void : Effect.fail(statusError(url, response.status)),
    ),
  );

/**
 * Runs in the page itself, before the script with the game has arrived, and is the first to know if it does not.
 * Browsers remember a module that failed, so only loading the page again gets it.
 */
export function open(screen: StartScreen, config: StartConfig): void {
  const opened = openScreen(screen, config, navigator.languages);
  const { show, texts } = opened;
  const restart = () => location.reload();
  const fail = (error: unknown) =>
    show({ status: "failed", problem: problemOf(error, texts), retry: restart });

  const early = new AbortController();
  const { signal } = early;
  const uncaught = (event: Event) => {
    const { error, message } = event as ErrorEvent;
    fail(error ?? message);
  };
  addEventListener("error", uncaught, { signal });
  const rejected = (event: Event) => fail((event as PromiseRejectionEvent).reason);
  addEventListener("unhandledrejection", rejected, { signal });
  globalThis.engineStart = { ...opened, restart, takeOver: () => early.abort() };

  const script = document.getElementById(GAME_SCRIPT) as HTMLScriptElement;
  const missing = Effect.scoped(
    Effect.gen(function* () {
      let wasGone = false;
      const signals = yield* makeSignals;
      const files = new StartFiles(signals, () => {
        wasGone ||= files.problem !== undefined;
        showFiles(opened, files);
      });
      const exit = yield* Effect.exit(
        files.load(ask(script.src)).pipe(Effect.ensuring(Effect.sync(() => files.end()))),
      );
      if (exit._tag === "Failure") {
        fail(
          exit.cause.reasons[0]?._tag === "Fail" ? exit.cause.reasons[0].error : String(exit.cause),
        );
        return;
      }
      // If it was there at once, something else is missing, and loading again by itself might never end.
      if (wasGone) restart();
      else fail(new Error(`${script.src} did not load`));
    }),
  );
  script.addEventListener("error", () => void Effect.runPromise(missing), { signal });
}
