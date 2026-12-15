import {
  CurrentApp,
  SandboxRegistry,
  type JsonValue,
  type Plugin,
  type SandboxParticipant,
} from "@takten/core";
import { logger } from "@takten/log";
import { Platform, type PlatformError } from "@takten/platform";
import { Context, Effect, Layer, Option, Scope } from "effect";

import type { SaveHost } from "./directory";
import type { SaveError } from "./errors";
import { storeInternal } from "./internal";
import { openSaves, type SaveStore, type StoreOptions } from "./store";

export interface SavesServiceApi {
  readonly device: SaveStore;
  openProfile(profile: string): Effect.Effect<SaveStore, SaveError | PlatformError, Scope.Scope>;
  /** Synchronously flushes or settles all open stores before an Editor Checkpoint is captured. */
  flushAllForCheckpoint(): Effect.Effect<void, SaveError | PlatformError>;
}

/** Standard `Context.Service` managing device & profile `SaveStore`s and sandbox checkpoint synchronization. */
export class Saves extends Context.Service<Saves, SavesServiceApi>()("@takten/save/Saves") {}

export interface SavesLayerOptions extends Partial<StoreOptions> {
  readonly deviceProfile?: string;
  /**
   * Enables deterministic sandbox mode (`lock: "none"`, `autosaveDelay: 0`, deterministic timestamps/rebuilds,
   * and `SandboxRegistry` integration so open `SaveDoc`s rewind atomically alongside `SandboxStorage`).
   */
  readonly sandbox?: boolean;
  readonly participantId?: string;
}

export function savesLayer(options: SavesLayerOptions = {}): Layer.Layer<Saves, never, Platform> {
  return Layer.effect(
    Saves,
    Effect.gen(function* () {
      const platform = yield* Platform;
      const appOpt = yield* Effect.serviceOption(CurrentApp);
      const registryOpt = yield* Effect.serviceOption(SandboxRegistry);

      const sandbox = options.sandbox ?? false;
      let syntheticClock = 1;
      const defaultNow = (): number => {
        if (Option.isSome(appOpt)) {
          const app = appOpt.value;
          return Math.round(app.stepIndex * app.stepDt * 1000) * 1000 + syntheticClock++;
        }
        return syntheticClock++;
      };

      const host: SaveHost = sandbox ? { storage: platform.storage, lock: "none" } : platform;

      const storeOptions: StoreOptions = {
        autosaveDelay: options.autosaveDelay ?? (sandbox ? 0 : 1000),
        deterministic: options.deterministic ?? sandbox,
        // Nobody waits for a save that is written on its own: without a listener of the game it is at least logged.
        onError:
          options.onError ??
          ((error) => logger("save").error("A save could not be written: {error}", { error })),
        ...(options.now ? { now: options.now } : sandbox ? { now: defaultNow } : {}),
        ...(options.compression ? { compression: options.compression } : {}),
        ...(options.sign ? { sign: options.sign } : {}),
        ...(options.acceptUnsigned !== undefined ? { acceptUnsigned: options.acceptUnsigned } : {}),
      };

      const activeStores = new Set<SaveStore>();
      const device = yield* openSaves(host, options.deviceProfile ?? "device", storeOptions);
      activeStores.add(device);

      const openProfile = Effect.fn("Saves.openProfile")(function* (profile: string) {
        const store = yield* openSaves(host, profile, storeOptions);
        activeStores.add(store);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            activeStores.delete(store);
          }),
        );
        return store;
      });

      const flushAllForCheckpoint = Effect.fn("Saves.flushAllForCheckpoint")(function* () {
        for (const store of activeStores) {
          yield* store.flush();
        }
      });

      if (Option.isSome(registryOpt)) {
        let captureRev = 0;
        const participant: SandboxParticipant<{ readonly rev: number; readonly clock: number }> = {
          id: options.participantId ?? "@takten/save/Saves",
          order: 100,
          beforeCapture(): void {
            if (!sandbox) return;
            for (const store of activeStores) {
              storeInternal(store).flushForSandbox();
            }
          },
          capture() {
            return { rev: ++captureRev, clock: syntheticClock };
          },
          restore(snapshot): void {
            syntheticClock = snapshot.clock;
          },
          afterRestore(): void {
            for (const store of activeStores) {
              storeInternal(store).restoreFromStorage();
            }
          },
          inspect(): JsonValue {
            return {
              sandbox,
              profiles: [...activeStores].map((s) => s.profile),
            };
          },
        };
        const unregister = registryOpt.value.register(participant);
        yield* Effect.addFinalizer(() => Effect.sync(unregister));
      }

      return {
        device,
        openProfile,
        flushAllForCheckpoint,
      };
    }),
  );
}

export function savesPlugin(options: SavesLayerOptions = {}): Plugin<never, Platform, Saves> {
  return {
    name: "saves",
    build(b) {
      b.provide(Saves, {
        backend: options.sandbox ? "sandbox" : "platform",
        capabilities: {
          deterministic: Boolean(options.sandbox),
          rollback: Boolean(options.sandbox),
          presentationOnly: true,
        },
        layer: savesLayer(options),
      });
    },
  };
}
