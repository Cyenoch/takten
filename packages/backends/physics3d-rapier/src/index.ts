// oxlint-disable-next-line typescript/triple-slash-reference
/// <reference path="./rapierFiles.d.ts" />
import { withResourceCapacity } from "@takten/core";
import { defineRawResource } from "@takten/ecs";
import type { Physics3DBackend } from "@takten/physics3d";
import { Platform, WasmError, type DownloadError } from "@takten/platform";
import { Effect, Semaphore } from "effect";
import "@takten/platform/wasmTextDecoder";
import * as raw from "@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.js";
import path from "@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.wasm";
import { Device } from "./device";
import { imageVersion } from "./image";
import { MAX_QUERY_SCRATCH_CAPACITY } from "./queries";
import { requests } from "./requests";

import { rapier3dIdentity } from "./identity";
import { bindRapier } from "./bind";

/** Imported path, including the bundler's final name, for hosts that precompile the solver. */
export const rapier3dWasm: string = path;

const { version, sha256 } = rapier3dIdentity;
// Generated classes share the module's binding. Rebinding would invalidate every live World.
let memory: WebAssembly.Memory | undefined;
let lock: Semaphore.Semaphore | undefined;
const acquire = Effect.suspend(() => {
  lock ??= Semaphore.makeUnsafe(1);
  return lock.withPermits(1)(
    Effect.gen(function* () {
      if (memory) return memory;
      const platform = yield* Platform;
      const instance = yield* platform.loadWasm(path, {
        "./rapier_wasm3d_bg.js": raw as unknown as WebAssembly.ModuleImports,
      });
      return yield* Effect.try({
        try: () => {
          memory = bindRapier(instance.exports);
          return memory;
        },
        catch: (cause) =>
          new WasmError({ path, detail: `[physics3d] failed to bind Rapier ${version}`, cause }),
      });
    }),
  );
});

export function rapierPhysics3d({
  imageBytes = 1048576,
  queryScratchCapacity,
}: {
  readonly imageBytes?: number;
  readonly queryScratchCapacity?: number;
} = {}): Physics3DBackend<DownloadError | WasmError, Platform> {
  if (
    queryScratchCapacity !== undefined &&
    (!Number.isSafeInteger(queryScratchCapacity) ||
      queryScratchCapacity < 1 ||
      queryScratchCapacity > MAX_QUERY_SCRATCH_CAPACITY)
  ) {
    throw new Error(
      `[physics3d] queryScratchCapacity must be an integer from 1 to ${MAX_QUERY_SCRATCH_CAPACITY}`,
    );
  }
  return {
    name: "rapier",
    capabilities: { deterministic: true, rollback: true, extra: { staticMotor3D: true } },
    register(builder, catalog) {
      const image = withResourceCapacity(
        "physics3d",
        "image",
        defineRawResource(
          `Physics3D:v${imageVersion}:rapier-${version}:${sha256}:${catalog.fingerprint}`,
          imageBytes,
          { resizable: true },
        ),
      );
      withResourceCapacity("physics3d", "requests", requests);
      builder.resource(image, requests);
      return (app) =>
        Effect.flatMap(acquire, (heap) =>
          Effect.acquireRelease(
            Effect.sync(() => new Device(app, raw, heap, catalog, image, queryScratchCapacity)),
            (device) => Effect.sync(() => device.dispose()),
          ),
        );
    },
  };
}
