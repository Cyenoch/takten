// oxlint-disable-next-line typescript/triple-slash-reference
/// <reference path="./rapierFiles.d.ts" />
import { defineRawResource } from "@takten/ecs";
import type { Physics3DBackend } from "@takten/physics3d";
import { Platform, WasmError, type DownloadError } from "@takten/platform";
import { Effect, Semaphore } from "effect";
import "@takten/platform/wasmTextDecoder";
import * as raw from "@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.js";
import path from "@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.wasm";
import { Device } from "./device";
import { requests } from "./requests";

import { rapier3dIdentity } from "./identity";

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
          raw.__wbg_set_wasm(instance.exports);
          if (raw.version() !== version || !instance.exports.memory)
            throw new Error("unexpected Rapier module");
          memory = instance.exports.memory as WebAssembly.Memory;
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
}: { readonly imageBytes?: number } = {}): Physics3DBackend<DownloadError | WasmError, Platform> {
  return {
    name: "rapier",
    capabilities: { deterministic: true, rollback: true },
    register(builder, catalog) {
      const image = defineRawResource(
        `Physics3D:v1:rapier-${version}:${sha256}:${catalog.fingerprint}`,
        imageBytes,
        { resizable: true },
      );
      builder.resource(image, requests);
      return (app) =>
        Effect.flatMap(acquire, (heap) =>
          Effect.acquireRelease(
            Effect.sync(() => new Device(app, raw, heap, catalog, image)),
            (device) => Effect.sync(() => device.dispose()),
          ),
        );
    },
  };
}
