/**
 * Of `runSimulation`, since the ECS hashes only what is in use (2026-12-03): the same in Bun with and without its JIT.
 * The earlier ones were also the same in Node, Chromium 158 and the WebKit of macOS 27.2.1; check these there again.
 * `simulation.test.ts` compares them in Bun.
 */
export const HASHES: readonly string[] = [
  "b6002435",
  "33b0cf62",
  "f6f204c8",
  "6181cf7d",
  "1565583d",
  "62e034b2",
];
