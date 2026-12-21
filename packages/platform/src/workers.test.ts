import { describe, expect, test } from "bun:test";
import { buildApp, createApp, startLoop } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { Effect } from "effect";

import { PlatformError, WasmError } from "./errors";
import { Headless, headlessPlatform } from "./headless";
import { Platform, type PlatformStorage } from "./types";
import { Workers, workersPlatform } from "./workers";

/** Minimal valid WASM binary exporting `add(a: i32, b: i32) -> i32`. */
const ADD_WASM_BYTES = new Uint8Array([
  0x00,
  0x61,
  0x73,
  0x6d,
  0x01,
  0x00,
  0x00,
  0x00, // magic + version
  0x01,
  0x07,
  0x01,
  0x60,
  0x02,
  0x7f,
  0x7f,
  0x01,
  0x7f, // type: (i32, i32) -> i32
  0x03,
  0x02,
  0x01,
  0x00, // func 0 -> type 0
  0x07,
  0x07,
  0x01,
  0x03,
  0x61,
  0x64,
  0x64,
  0x00,
  0x00, // export "add" -> func 0
  0x0a,
  0x09,
  0x01,
  0x07,
  0x00,
  0x20,
  0x00,
  0x20,
  0x01,
  0x6a,
  0x0b, // code: local.get 0 + local.get 1
]);

/**
 * Simulates Cloudflare `workerd`'s Wasm restriction: any dynamic compilation from raw bytes
 * throws `WebAssembly.CompileError`, while instantiating a precompiled `WebAssembly.Module` works.
 */
async function withWorkerdWasmGuard<T>(
  fn: (stats: { readonly dynamicCompileCalls: () => number }) => Promise<T>,
): Promise<T> {
  const originalCompile = WebAssembly.compile;
  const originalCompileStreaming = WebAssembly.compileStreaming;
  const originalInstantiate = WebAssembly.instantiate;
  const originalInstantiateStreaming = WebAssembly.instantiateStreaming;
  let dynamicCompileCalls = 0;

  const disallow = (): never => {
    dynamicCompileCalls += 1;
    throw new WebAssembly.CompileError("Wasm code generation disallowed by embedder");
  };

  WebAssembly.compile = (() => disallow()) as typeof WebAssembly.compile;
  WebAssembly.compileStreaming = (() => disallow()) as typeof WebAssembly.compileStreaming;
  WebAssembly.instantiateStreaming = (() => disallow()) as typeof WebAssembly.instantiateStreaming;
  WebAssembly.instantiate = ((
    source: BufferSource | WebAssembly.Module,
    imports?: WebAssembly.Imports,
  ) => {
    if (source instanceof WebAssembly.Module) {
      return imports === undefined
        ? originalInstantiate.call(WebAssembly, source)
        : originalInstantiate.call(WebAssembly, source, imports);
    }
    return disallow();
  }) as typeof WebAssembly.instantiate;

  try {
    return await fn({ dynamicCompileCalls: () => dynamicCompileCalls });
  } finally {
    WebAssembly.compile = originalCompile;
    WebAssembly.compileStreaming = originalCompileStreaming;
    WebAssembly.instantiate = originalInstantiate;
    WebAssembly.instantiateStreaming = originalInstantiateStreaming;
  }
}

const PRECOMPILED_ADD = new WebAssembly.Module(ADD_WASM_BYTES);

describe("workersPlatform & precompiled WebAssembly.Module support", () => {
  test("workersPlatform instantiates precompiled modules via wasmModules (exact, normalized, basename) and direct Module under workerd guard", async () => {
    await withWorkerdWasmGuard(async ({ dynamicCompileCalls }) => {
      await runTest(
        Effect.gen(function* () {
          const workers = yield* Workers;
          const platform = yield* Platform;
          expect(platform).toBe(workers);
          expect(platform.name).toBe("workers");

          const exact = yield* platform.loadWasm("wasm/add.wasm");
          const normalized = yield* platform.loadWasm("./wasm/add.wasm");
          const basenameFallback = yield* platform.loadWasm("/abs/path/to/add.wasm");
          const direct = yield* workers.loadWasm(PRECOMPILED_ADD);

          for (const instance of [exact, normalized, basenameFallback, direct]) {
            const add = instance.exports.add as (a: number, b: number) => number;
            expect(add(19, 23)).toBe(42);
          }
          expect(dynamicCompileCalls()).toBe(0);
        }),
        workersPlatform({
          wasmModules: { "wasm/add.wasm": PRECOMPILED_ADD },
        }),
      );
    });
  });

  test("headlessPlatform instantiates precompiled modules via wasmModules and direct Module without dynamic compilation or readFile", async () => {
    let readFileCalls = 0;
    await withWorkerdWasmGuard(async ({ dynamicCompileCalls }) => {
      await runTest(
        Effect.gen(function* () {
          const headless = yield* Headless;
          const byLogicalPath = yield* headless.loadWasm("wasm/add.wasm");
          const byBasename = yield* headless.loadWasm("/some/other/dir/add.wasm");
          const byDirectModule = yield* headless.loadWasm(PRECOMPILED_ADD);

          for (const instance of [byLogicalPath, byBasename, byDirectModule]) {
            const add = instance.exports.add as (a: number, b: number) => number;
            expect(add(7, 8)).toBe(15);
          }
          expect(readFileCalls).toBe(0);
          expect(dynamicCompileCalls()).toBe(0);
        }),
        headlessPlatform({
          wasmModules: { "wasm/add.wasm": PRECOMPILED_ADD },
          readFile: async () => {
            readFileCalls += 1;
            return ADD_WASM_BYTES.slice();
          },
        }),
      );
    });
  });

  test("missing WASM module on workersPlatform fails explicitly with WasmError naming the path and never invokes dynamic compilation", async () => {
    let readFileCalls = 0;
    await withWorkerdWasmGuard(async ({ dynamicCompileCalls }) => {
      await runTest(
        Effect.gen(function* () {
          const platform = yield* Platform;
          const error = yield* Effect.flip(platform.loadWasm("wasm/missing.wasm"));
          expect(error).toBeInstanceOf(WasmError);
          if (error instanceof WasmError) {
            expect(error.path).toBe("wasm/missing.wasm");
            expect(error.message).toContain("wasm/missing.wasm");
            expect(error.cause).toBeInstanceOf(PlatformError);
          }
          expect(readFileCalls).toBe(0);
          expect(dynamicCompileCalls()).toBe(0);
        }),
        workersPlatform({
          wasmModules: { "wasm/add.wasm": PRECOMPILED_ADD },
          // Even when readFile is present, workersPlatform MUST NOT fall back to dynamic byte compilation.
          readFile: async () => {
            readFileCalls += 1;
            return ADD_WASM_BYTES.slice();
          },
        }),
      );
    });
  });

  test("ambiguous basename matches in wasmModules require exact path and never guess", async () => {
    await withWorkerdWasmGuard(async ({ dynamicCompileCalls }) => {
      await runTest(
        Effect.gen(function* () {
          const platform = yield* Platform;
          const a = yield* platform.loadWasm("a/shared.wasm");
          const b = yield* platform.loadWasm("b/shared.wasm");
          expect((a.exports.add as (x: number, y: number) => number)(1, 2)).toBe(3);
          expect((b.exports.add as (x: number, y: number) => number)(3, 4)).toBe(7);

          const error = yield* Effect.flip(platform.loadWasm("c/shared.wasm"));
          expect(error).toBeInstanceOf(WasmError);
          expect(error.message).toContain("c/shared.wasm");
          expect(dynamicCompileCalls()).toBe(0);
        }),
        workersPlatform({
          wasmModules: {
            "a/shared.wasm": PRECOMPILED_ADD,
            "b/shared.wasm": PRECOMPILED_ADD,
          },
        }),
      );
    });
  });

  test("custom loadWasm hook handles unmatched paths on both workersPlatform and headlessPlatform", async () => {
    await withWorkerdWasmGuard(async ({ dynamicCompileCalls }) => {
      const seenPaths: string[] = [];
      const customLoadWasm = (path: string, imports?: WebAssembly.Imports) =>
        Effect.tryPromise({
          try: async () => {
            seenPaths.push(path);
            return imports === undefined
              ? await WebAssembly.instantiate(PRECOMPILED_ADD)
              : await WebAssembly.instantiate(PRECOMPILED_ADD, imports);
          },
          catch: (cause) => new WasmError({ path, detail: String(cause), cause }),
        });

      await runTest(
        Effect.gen(function* () {
          const platform = yield* Platform;
          const instance = yield* platform.loadWasm("custom/add.wasm");
          expect((instance.exports.add as (a: number, b: number) => number)(10, 5)).toBe(15);
        }),
        workersPlatform({ loadWasm: customLoadWasm }),
      );

      await runTest(
        Effect.gen(function* () {
          const platform = yield* Platform;
          const instance = yield* platform.loadWasm("custom/headless-add.wasm");
          expect((instance.exports.add as (a: number, b: number) => number)(20, 5)).toBe(25);
        }),
        headlessPlatform({ loadWasm: customLoadWasm }),
      );

      expect(seenPaths).toEqual(["custom/add.wasm", "custom/headless-add.wasm"]);
      expect(dynamicCompileCalls()).toBe(0);
    });
  });

  test("workersPlatform provides manual clock, in-memory or custom storage, TextDecoder fetchText, and fetch-backed httpSend", () =>
    runTest(
      Effect.gen(function* () {
        const workers = yield* Workers;
        const app = yield* buildApp(createApp({ stepRate: 50 }));
        const stop = startLoop(app, workers.clock);
        workers.clock.advance(20);
        expect(app.stepIndex).toBe(1);
        workers.clock.advance(40);
        expect(app.stepIndex).toBe(3);
        stop();

        expect(yield* workers.storage.get("k")).toBeNull();
        yield* workers.storage.set("k", "v");
        expect(yield* workers.storage.get("k")).toBe("v");
        yield* workers.storage.remove("k");
        expect(yield* workers.storage.get("k")).toBeNull();

        expect(yield* workers.fetchText("config.json")).toBe('{"ok":true}');

        const response = yield* workers.httpSend({
          url: "https://example.invalid/ping",
          method: "GET",
        });
        expect(response.statusCode).toBe(200);
        expect(response.data).toBe("pong");
        expect(response.header["x-worker"]).toBe("1");
      }),
      workersPlatform({
        readFile: async (path) => {
          if (path === "config.json") {
            return new TextEncoder().encode('{"ok":true}');
          }
          throw new PlatformError({ detail: `not found: ${path}` });
        },
        fetch: (async () =>
          new Response("pong", {
            status: 200,
            headers: { "x-worker": "1" },
          })) as unknown as typeof fetch,
      }),
    ));

  test("workersPlatform respects custom PlatformStorage override", () => {
    const backing = new Map<string, string>([["preset", "yes"]]);
    const customStorage: PlatformStorage = {
      get: (key) => Effect.sync(() => backing.get(key) ?? null),
      set: (key, value) =>
        Effect.sync(() => {
          backing.set(key, value);
        }),
      remove: (key) =>
        Effect.sync(() => {
          backing.delete(key);
        }),
    };
    return runTest(
      Effect.gen(function* () {
        const platform = yield* Platform;
        expect(yield* platform.storage.get("preset")).toBe("yes");
        yield* platform.storage.set("slot", "1");
        expect(backing.get("slot")).toBe("1");
      }),
      workersPlatform({ storage: customStorage }),
    );
  });
});
