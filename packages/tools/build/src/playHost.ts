import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { configFile, createHostEffect } from "@takten/tools-host";
import { Effect, type Scope } from "effect";

import { buildTools } from "./index";
import { resolveDevServerServices, type DevServerServices } from "./services";

function findProjectRoot(dir: string): string {
  for (let at = resolve(dir); ; at = dirname(at)) {
    if (existsSync(configFile(at))) return realpathSync(at);
    if (at === dirname(at)) {
      throw new Error(`[play] ${dir} is not in a Takten project: no takten.json`);
    }
  }
}

/**
 * Opens the Takten project containing `dir` inside the caller's `Scope` with `buildTools` loaded
 * and returns `DevServerServices` ready for `PlayedGame.open`, `captureScreenshot`, or `takeScreenshot`.
 */
export const openPlayHost = Effect.fn("Play.openHost")(function* (
  dir: string,
): Effect.fn.Return<DevServerServices, unknown, Scope.Scope> {
  const root = yield* Effect.try({
    try: () => findProjectRoot(dir),
    catch: (cause) => cause,
  });
  const host = yield* createHostEffect();
  yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
  yield* host.project.open(root);
  return yield* resolveDevServerServices(host);
});
