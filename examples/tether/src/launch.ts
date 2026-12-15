import type { BadConnectionOptions } from "@takten/net";

export interface Launch {
  readonly relayUrl: string;
  /** A bad connection to simulate, with the clock of the platform if it names none. */
  readonly network: Partial<BadConnectionOptions> | undefined;
}

/** How this copy of the game was started. In browsers, `launch.web.ts` reads it from the address. */
export function readLaunch(): Launch {
  return { relayUrl: "ws://localhost:4710", network: undefined };
}
