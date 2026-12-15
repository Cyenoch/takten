import { rmSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";

/** For the thread that `configureRunner.ts` starts beside the game, which may be in an endless loop. */
export interface Guarded {
  /** The process of the tools. */
  readonly parent: number;
  readonly folder: string;
}

const CHECK_MS = 200;
const { parent, folder } = workerData as Guarded;

function end(): void {
  rmSync(folder, { recursive: true, force: true });
  // With everything that the game started.
  process.kill(-process.pid, "SIGKILL");
}

// Tools that are killed end nothing themselves.
setInterval(() => process.ppid !== parent && end(), CHECK_MS);
// The channel to them is closed.
parentPort?.on("message", end);
