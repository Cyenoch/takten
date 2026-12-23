import { buildApp, createApp } from "@takten/core";
import { Physics3D, physics3dPlugin } from "@takten/physics3d";
import { headlessPlatform } from "@takten/platform/headless";
import { WasmError } from "@takten/platform";
import { transformPlugin } from "@takten/transform";
import { Deferred, Effect, Fiber } from "effect";
import { rapierPhysics3d } from "../src/index";
import { Native } from "../src/native";

const selected = rapierPhysics3d();
const duringRestore = Bun.argv.includes("--restore");
function builder(maxEntities: number) {
  return createApp({ maxEntities, rollback: true, deterministic: true })
    .use(transformPlugin)
    .use(physics3dPlugin({ backend: selected }));
}

const probe = Effect.gen(function* () {
  const waiting = yield* Deferred.make<void>();
  let calls = 0;
  const loading = headlessPlatform({
    loadWasm: () => {
      calls++;
      return Effect.andThen(Deferred.succeed(waiting, undefined), Effect.never);
    },
  });
  const first = builder(16);
  first.checkCapabilities();
  if (calls) throw new Error("configuration acquired a device");
  const pending = yield* Effect.forkChild(
    Effect.scoped(buildApp(first).pipe(Effect.provide(loading))),
  );
  yield* Deferred.await(waiting);
  yield* Fiber.interrupt(pending);
  if (Native.liveResources) throw new Error("startup cancellation leaked a World");
  const failed = headlessPlatform({
    loadWasm: (path) => Effect.fail(new WasmError({ path, detail: "unavailable" })),
  });
  const failure = yield* Effect.exit(
    Effect.scoped(buildApp(builder(32)).pipe(Effect.provide(failed))),
  );
  if (failure._tag !== "Failure" || Native.liveResources)
    throw new Error("failed startup acquired a World");
  let injectTrap = false;
  const ready = headlessPlatform({
    loadWasm: (source, imports) =>
      Effect.promise(async () => {
        if (typeof source !== "string") throw new Error("expected a logical module path");
        const { instance } = await WebAssembly.instantiate(
          await Bun.file(source).arrayBuffer(),
          imports,
        );
        const operation = duringRestore
          ? "rawserializationpipeline_deserializeAll"
          : "rawphysicspipeline_stepWithEvents";
        const invoke = instance.exports[operation];
        if (typeof invoke !== "function") throw new Error("missing " + operation);
        return {
          exports: {
            ...instance.exports,
            [operation](...args: number[]) {
              if (injectTrap) throw new WebAssembly.RuntimeError("injected solver trap");
              return invoke(...args);
            },
          },
        };
      }),
  });
  yield* Effect.scoped(
    Effect.gen(function* () {
      const app = yield* buildApp(builder(32));
      const active = Native.liveResources;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const other = yield* buildApp(builder(64));
          app.step();
          other.step();
          if (other.get(Physics3D).stepIndex !== 1 || Native.liveResources !== 2 * active)
            throw new Error("missing independent solver");
        }),
      );
      app.step();
      if (app.get(Physics3D).stepIndex !== 2 || Native.liveResources !== active)
        throw new Error("survivor lost its solver");
      const checkpoint = app.world.snapshot();
      const peer = yield* buildApp(builder(32));
      injectTrap = true;
      function rejects(action: () => void, expected: string) {
        try {
          action();
        } catch (error) {
          if (String(error).includes(expected)) return;
          throw error;
        }
        throw new Error("compromised binding remained usable");
      }
      rejects(
        () => (duringRestore ? peer.world.restore(checkpoint) : peer.step()),
        "injected solver trap",
      );
      rejects(() => peer.step(), "faulted");
      rejects(() => app.get(Physics3D).debug(), "Reload");
      rejects(() => app.world.restore(checkpoint), "Reload");
      rejects(() => app.step(), "terminated");
    }).pipe(Effect.provide(ready)),
  );
  if (Native.liveResources || calls !== 1) throw new Error("unclean release");
});
await Effect.runPromise(Effect.scoped(probe));
