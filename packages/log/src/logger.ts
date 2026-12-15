import { getLogger, type Logger } from "@logtape/logtape";

import { configureFallback } from "./configure";
import { isMuted } from "./steps";

/** The logger of an engine package, e.g. `logger("audio")` for the category `engine.audio`. */
export function logger(name: string): Logger {
  return gameLogger("engine", name);
}

/** A logger under the game's own root category, e.g. `gameLogger("mygame", "shop")`. */
export function gameLogger(game: string, ...path: readonly string[]): Logger {
  configureFallback();
  return getLogger([game, ...path]);
}

const seen = new Set<string>();

/**
 * True the first time it is called with this logger category and key: `if (once(log, "no-webp")) log.warn(...)`.
 * Keys are kept forever, so use fixed ones. Never let simulation state depend on the result.
 */
export function once(log: Logger, key: string): boolean {
  if (isMuted()) return false;
  const id = JSON.stringify([log.category, key]);
  if (seen.has(id)) return false;
  seen.add(id);
  return true;
}
