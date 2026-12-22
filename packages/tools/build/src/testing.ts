import type { SceneSelection } from "@takten/scene/runtime";
import type { Viewport } from "@takten/platform";
import type { Target } from "@takten/tools-host";

import type { GameModule } from "./runtime/createGameApp";
import type { GameRun } from "./runtime/gameRun";

export type BuildTarget = Target;
export type { GameRun } from "./runtime/gameRun";

export interface TestGameOptions {
  readonly seed?: number;
  /**
   * To begin to play in, relative to the project: `configure` gets it. Default: like a player, in `startScene` of
   * `takten.json`.
   */
  readonly scene?: SceneSelection;
  /** Instead of the one `src/main.ts` exports, e.g. to pass what the game reads from its address otherwise. */
  readonly configure?: GameModule["configure"];
  /**
   * False leaves out what `goTo` and `recording()` need, which costs two state hashes per step and more where a network
   * session runs steps again.
   */
  readonly record?: boolean;
  /** Default 1280 x 720. */
  readonly viewport?: Partial<Viewport>;
  /** Target platform whose build-time overlays (e.g. `i18n.targetOverlays[target]`) are applied in memory. */
  readonly target?: BuildTarget;
  /**
   * When true (or when `TAKTEN_FROZEN=1`), fail with `StaleDocumentsError` if `.takten/documents.ts` had to be
   * regenerated instead of refreshing already-imported document exports in-place.
   */
  readonly frozen?: boolean;
}

// Not literals in `import`: the typecheck of a project reads this file and has no types for what those use.
const IMPLEMENTATION: string = "./testProject";

/**
 * Starts the game of a project in `bun test`, without a screen, with its own `takten.json`, scenes and assets. It is
 * ready, and at step 0. `dir` is any folder of the project: `import.meta.dir`.
 *
 * The game runs in this process, so components, events and contracts a test imports are those of the game.
 */
export async function createTestGame(dir: string, options: TestGameOptions = {}): Promise<GameRun> {
  const { openTestGame } = (await import(IMPLEMENTATION)) as {
    openTestGame(dir: string, options: TestGameOptions): Promise<GameRun>;
  };
  return openTestGame(dir, options);
}
