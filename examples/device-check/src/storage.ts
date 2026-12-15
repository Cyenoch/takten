import type { PlatformApi, PlatformError, PlatformStorage } from "@takten/platform";
import { Effect } from "effect";

import type { Result } from "./results";

const PROBE = "device-check.probe";
const STARTS = "device-check.starts";
/** 200 kB on hosts that store two bytes per character. */
const TEXT = "蛋🥚a".repeat(25_000);

const roundTrip = (storage: PlatformStorage): Effect.Effect<string | undefined, PlatformError> =>
  Effect.gen(function* () {
    yield* storage.set(PROBE, TEXT);
    const read = yield* storage.get(PROBE);
    if (read !== TEXT) {
      return `wrote ${TEXT.length} characters and read ${read?.length ?? "nothing"}`;
    }
    yield* storage.remove(PROBE);
    return (yield* storage.get(PROBE)) === null ? undefined : "a removed key is still there";
  });

/** The count of starts says in the second run whether what was stored is still there after the host was closed. */
export const checkStorage = ({
  storage,
}: Pick<PlatformApi, "storage">): Effect.Effect<Result[], PlatformError> =>
  Effect.gen(function* () {
    const problem = yield* roundTrip(storage);
    const starts = Number((yield* storage.get(STARTS)) ?? 0);
    yield* storage.set(STARTS, String(starts + 1));
    return [
      {
        state: problem === undefined ? "PASS" : "FAIL",
        name: "storage",
        text: problem ?? `${TEXT.length} characters are written, read and removed`,
      },
      {
        state: "INFO",
        name: "stored before",
        text: starts === 0 ? "nothing, this is the first run" : `${starts} earlier runs`,
      },
    ];
  });
