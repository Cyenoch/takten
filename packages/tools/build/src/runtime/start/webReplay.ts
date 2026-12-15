import { logLayer } from "@takten/log/effect";
import {
  createSandboxStorage,
  Platform,
  wrapPlatformWithSandbox,
  type PlatformApi,
} from "@takten/platform";
import { recordingFromBytes, ReplayError, replayPlugin } from "@takten/replay";
import { isReport, reportFromBytes } from "@takten/report";
import { Context, Effect, Exit, Layer, Scope } from "effect";

import { createGameApp, type GameModule, type StartOptions } from "../createGameApp";
import { executeReplay } from "../headless";
import type { RunHashes } from "../runHashes";

/**
 * Replays a `.takten-repro` or binary recording inside headless Chrome against the `"web-dev"` bundle
 * and posts `{ ok, diverged, summary }` or `{ ok: false, error, code }` back to `/_replay/result`.
 */
export async function runWebReplay(
  platformLayer: Layer.Layer<Platform>,
  wrap: (platform: PlatformApi, scope: Scope.Scope) => PlatformApi,
  game: GameModule,
  start: StartOptions,
  hashes: RunHashes,
  subpackages: readonly string[] = [],
): Promise<void> {
  const scope = Scope.makeUnsafe();
  const baseLayer = platformLayer.pipe(Layer.provideMerge(logLayer));
  const reportResult = async (payload: unknown) => {
    await fetch("/_replay/result", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  };
  try {
    const res = await fetch("/_replay/recording");
    if (!res.ok) throw new Error(`[replay] failed to fetch recording (${res.status})`);
    const bytes = new Uint8Array(await res.arrayBuffer());

    const rawContext = await Effect.runPromise(Layer.buildWithScope(baseLayer, scope));
    const sandboxWrapped = wrapPlatformWithSandbox(wrap(Context.get(rawContext, Platform), scope), {
      storage: createSandboxStorage(),
    }).platform;
    const context = Context.add(rawContext, Platform, sandboxWrapped);

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        for (const name of subpackages) {
          yield* sandboxWrapped.loadSubpackage(name);
        }
        const report = isReport(bytes) ? reportFromBytes(bytes) : undefined;
        const recording = report ? report.recording : recordingFromBytes(bytes);
        const { seed, stepRate } = recording;
        const { app } = yield* createGameApp(game, {
          ...start,
          app: { seed, stepRate },
          plugins: [replayPlugin],
          loadAllScenes: true,
        });
        return executeReplay(
          app,
          game,
          report ? { kind: "report", report } : { kind: "recording", recording },
          hashes,
        );
      }).pipe(Scope.provide(scope), Effect.provide(context)),
    );
    await reportResult({ ok: true, ...outcome });
  } catch (error) {
    const code = error instanceof ReplayError ? error.code : undefined;
    const message =
      error instanceof ReplayError
        ? error.message
        : error instanceof Error
          ? (error.stack ?? error.message)
          : String(error);
    await reportResult({ ok: false, error: message, ...(code ? { code } : {}) }).catch(() => {});
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void)).catch(() => {});
  }
}
