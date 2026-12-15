import type { App } from "@takten/core";
import type { Physics2DBackend, Physics2DDevice } from "@takten/physics2d";
import { Effect } from "effect";

export function wrapSyncDevice(
  name: string,
  register: NonNullable<Physics2DBackend["register"]>,
  make: (app: App) => Physics2DDevice,
): Physics2DBackend {
  return {
    name,
    capabilities: { deterministic: true, rollback: true },
    register,
    create: (app) => Effect.sync(() => make(app)),
  };
}
