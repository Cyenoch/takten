import { logLayer } from "@takten/log/effect";
import { Platform, type PlatformApi } from "@takten/platform";
import { ReplayError } from "@takten/replay";
import { readReplaySource } from "@takten/report";
import type { ComponentRegistry } from "@takten/scene";
import { Context, Effect, Exit, Layer, Scope } from "effect";

import type { GameModule, StartOptions } from "../createGameApp";
import { headlessGame } from "../headless";
import type { InspectionRequest } from "../inspectionQuery";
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
  registry?: ComponentRegistry,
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
    const inspection = (await (
      await fetch("/_replay/inspection")
    ).json()) as InspectionRequest | null;

    const rawContext = await Effect.runPromise(Layer.buildWithScope(baseLayer, scope));
    const context = Context.add(
      rawContext,
      Platform,
      wrap(Context.get(rawContext, Platform), scope),
    );
    const replay = headlessGame(game, start, hashes, undefined, subpackages, registry);
    const outcome = await Effect.runPromise(
      replay
        .replay({ parsed: readReplaySource(bytes), ...(inspection && { inspection }) })
        .pipe(Scope.provide(scope), Effect.provide(context)),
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
