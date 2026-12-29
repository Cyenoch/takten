import { logger } from "@takten/log";
import { logLayer } from "@takten/log/effect";
import { Platform, type PlatformApi, type StartScreenOptions } from "@takten/platform";
import { NativeHost, type NativeHostHandle } from "@takten/platform/native";
import { Context, Deferred, Effect, Exit, Layer, Scope } from "effect";

import type { Start } from "./start";

const NATIVE_START_TEXTS: StartScreenOptions["texts"] = {
  loading: "Loading...",
  network: "Network error",
  server: "Server error",
  storage: "Storage full",
  retrying: "Retrying...",
  brokenFile: "Failed to load asset",
  failed: "Game failed to start",
  oldSystem: "Unsupported system",
  oldApp: "Unsupported runtime",
  noWebGL2: "Graphics device unavailable",
  noWebGPU: "Native GPU device unavailable",
  retry: "Retry",
  playAnyway: "Play anyway",
};

/** Headless/log-backed `Start` screen contract for standalone native desktop executables. */
export function nativeStart(): Start {
  const log = logger("native");
  return {
    texts: NATIVE_START_TEXTS,
    interactive: false,
    takeOver() {},
    show(state) {
      if (state.status === "failed") {
        log.error(state.problem.text, {
          reason: state.problem.reason,
          detail: state.problem.detail,
        });
      }
    },
  };
}

/**
 * Runs a native desktop game entry inside an application-lifetime `Scope`, keeping the
 * process alive until the native window requests quit (or SIGINT/SIGTERM arrives) and
 * releasing all scoped resources cleanly on exit or error.
 */
export async function runNative<R, ELayer, E>(
  platformLayer: Layer.Layer<Platform | R, ELayer>,
  wrap: (platform: PlatformApi, scope: Scope.Scope) => PlatformApi,
  program: Effect.Effect<void, E, Scope.Scope | Platform | R>,
): Promise<void> {
  const scope = Scope.makeUnsafe();
  const baseLayer = platformLayer.pipe(Layer.provideMerge(logLayer));
  try {
    const rawContext = await Effect.runPromise(Layer.buildWithScope(baseLayer, scope));
    const platform = wrap(Context.get(rawContext, Platform), scope);
    const context = Context.add(rawContext, Platform, platform);
    const host = Context.getOption(rawContext, NativeHost);
    const done = Effect.runSync(Deferred.make<void>());
    const signalDone = () => {
      Deferred.doneUnsafe(done, Exit.void);
    };

    let stopQuit: (() => void) | undefined;
    if (host._tag === "Some") {
      const nativeHost: NativeHostHandle = host.value;
      stopQuit = nativeHost.onQuit(signalDone);
    }

    const exitAfterFrames = Number(process.env["TAKTEN_NATIVE_EXIT_AFTER_FRAMES"] ?? "0");
    let remainingFrames =
      Number.isInteger(exitAfterFrames) && exitAfterFrames > 0 ? exitAfterFrames : 0;
    let frameHandle: number | undefined;
    const watchFrames = () => {
      if (remainingFrames <= 0) return;
      remainingFrames -= 1;
      if (remainingFrames === 0) {
        signalDone();
        return;
      }
      frameHandle = platform.clock.requestFrame(watchFrames);
    };

    const onSignal = () => signalDone();
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    try {
      await Effect.runPromise(program.pipe(Scope.provide(scope), Effect.provide(context)));
      if (remainingFrames > 0) {
        frameHandle = platform.clock.requestFrame(watchFrames);
      }
      await Effect.runPromise(Deferred.await(done));
      const shotPath = process.env["TAKTEN_NATIVE_SCREENSHOT_OUT"];
      if (shotPath && host._tag === "Some" && host.value.bindings.readbackPng) {
        let buf = new Uint8Array(512 * 1024);
        let rc = host.value.bindings.readbackPng(host.value.ptr, buf);
        if (rc < -1) {
          buf = new Uint8Array(-rc + 1024);
          rc = host.value.bindings.readbackPng(host.value.ptr, buf);
        }
        if (rc > 0) {
          await Bun.write(shotPath, buf.subarray(0, rc));
        }
      }
    } finally {
      if (frameHandle !== undefined) platform.clock.cancelFrame(frameHandle);
      stopQuit?.();
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    await Effect.runPromise(Scope.close(scope, Exit.void));
  } catch (error) {
    await Effect.runPromise(Scope.close(scope, Exit.fail(error)));
    throw error;
  }
}
