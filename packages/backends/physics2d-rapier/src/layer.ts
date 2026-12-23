// oxlint-disable-next-line typescript/triple-slash-reference
/// <reference path="./rapierFiles.d.ts" />
import type { RawResourceDef } from "@takten/ecs";
import { DEFAULT_MAX_ENTITIES, type App, type AppOptions } from "@takten/core";
import type { Physics2DBackend, Physics2DDevice } from "@takten/physics2d";
import { Platform, type DownloadError, type WasmError } from "@takten/platform";
import { Effect, Semaphore } from "effect";

// First: the glue needs it while it loads.
import "@takten/platform/wasmTextDecoder";
import * as glue from "@dimforge/rapier2d-deterministic/rapier_wasm2d_bg.js";
import rapierWasm from "@dimforge/rapier2d-deterministic/rapier_wasm2d_bg.wasm";
import { RapierPhysics2D } from "./device";
import { Image } from "./image";
import { connect, type Rapier } from "./rapier";
import { defineSlots, slotsOf } from "./slots";

/** There can only be one: the glue belongs to the instance that it was connected with last. */
let loadedRapier: Rapier | undefined;
let loadLock: Semaphore.Semaphore | undefined;

const acquireRapier: Effect.Effect<Rapier, DownloadError | WasmError, Platform> = Effect.suspend(
  () => {
    if (loadedRapier) return Effect.succeed(loadedRapier);
    loadLock ??= Semaphore.makeUnsafe(1);
    return loadLock.withPermits(1)(
      Effect.gen(function* () {
        if (loadedRapier) return loadedRapier;
        const platform = yield* Platform;
        const { imports, ready } = connect(glue);
        const instance = yield* platform.loadWasm(rapierWasm, imports);
        loadedRapier = ready(instance);
        return loadedRapier;
      }),
    );
  },
);

export function makeSyncRapierBackend(
  register: NonNullable<Physics2DBackend["register"]>,
  make: (app: App) => Physics2DDevice,
): Physics2DBackend {
  return {
    name: "rapier",
    capabilities: { deterministic: true, rollback: true },
    staticGround: true,
    register,
    create: (app) => Effect.sync(() => make(app)),
  };
}

export function makePlatformRapierBackend(
  imageBytes = 1_000_000,
): Physics2DBackend<DownloadError | WasmError, Platform> {
  const image = Image.define(imageBytes);
  const defined = new Map<number, RawResourceDef>();
  const slotsFor = ({ maxEntities = DEFAULT_MAX_ENTITIES }: AppOptions): RawResourceDef => {
    const def = defined.get(maxEntities) ?? defineSlots(maxEntities);
    defined.set(maxEntities, def);
    return def;
  };
  return {
    name: "rapier",
    capabilities: { deterministic: true, rollback: true },
    staticGround: true,
    register: (b) => void b.resource(image.bytes, image.restored, slotsFor(b.options)),
    create: (app: App) =>
      Effect.map(
        acquireRapier,
        (rapier) =>
          new RapierPhysics2D(
            app,
            rapier,
            new Image(app.world, image),
            slotsOf(app.world.rawResource(slotsFor(app.options))),
          ),
      ),
  };
}
