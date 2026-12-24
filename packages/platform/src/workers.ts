import { Context, Effect, Layer, SubscriptionRef } from "effect";

import { DownloadError } from "./downloadError";
import { FontError, PlatformError, WasmError } from "./errors";
import { createFetchHttpSend } from "./fetchHttp";
import { checkFrameRate } from "./frameLimit";
import { WebGL2Error } from "./graphics";
import {
  createCapabilityTracker,
  createManualClock,
  createTextInput,
  instantiateWasmModule,
  NO_AUDIO_INTERRUPTION,
  resolvePrecompiledWasm,
  type ManualClock,
} from "./shared";
import { createSocket, createSocketSet, type SocketSink, type SocketTransport } from "./socket";
import {
  Platform,
  type DeviceTier,
  type PlatformApi,
  type PlatformHttpSend,
  type PlatformStorage,
  type Viewport,
} from "./types";

export type { ManualClock };

export interface WorkersPlatform extends PlatformApi {
  readonly name: "workers";
  readonly clock: ManualClock;
  /**
   * Instantiates a precompiled `WebAssembly.Module` (passed directly or matched from `wasmModules`)
   * without dynamic byte compilation. Fails explicitly with `WasmError` when missing.
   */
  loadWasm(
    source: string | WebAssembly.Module,
    imports?: WebAssembly.Imports,
  ): Effect.Effect<WebAssembly.Instance, DownloadError | WasmError>;
}

export class Workers extends Context.Service<Workers, WorkersPlatform>()(
  "@takten/platform/Workers",
) {}

export interface WorkersPlatformOptions {
  /** Default `"unknown"`. */
  readonly deviceTier?: DeviceTier;
  /** Preferred locales; empty by default so simulation does not depend on host locale. */
  readonly languages?: readonly string[];
  readonly viewport?: Partial<Viewport>;
  /** Custom storage backend; defaults to an in-memory map scoped to this platform instance. */
  readonly storage?: PlatformStorage;
  /** Optional asset reader backing `fetchBytes` and `fetchText`. */
  readonly readFile?: (path: string) => Promise<Uint8Array<ArrayBuffer>>;
  /**
   * Precompiled `WebAssembly.Module` instances keyed by logical path (e.g. `"wasm/box2d.wasm"`) or
   * basename (e.g. `"box2d.wasm"`). Matched modules are instantiated via `WebAssembly.instantiate(module, imports)`
   * without dynamic byte compilation.
   */
  readonly wasmModules?: Readonly<Record<string, WebAssembly.Module>>;
  /** Custom WASM loader invoked when `source` is not matched in `wasmModules`. */
  readonly loadWasm?: PlatformApi["loadWasm"];
  /** Custom `httpSend`; defaults to Web Standard `fetch` + `AbortController`. */
  readonly httpSend?: PlatformHttpSend;
  /** Custom `fetch` implementation used by the default `httpSend`. */
  readonly fetch?: typeof fetch;
}

const mapReadFailure = (cause: unknown): DownloadError | PlatformError =>
  cause instanceof DownloadError || cause instanceof PlatformError
    ? cause
    : new PlatformError({
        detail: cause instanceof Error ? cause.message : String(cause),
        cause,
      });

function workerSocket(
  url: string,
  protocols: readonly string[],
): (sink: SocketSink) => SocketTransport {
  return (sink) => {
    const socket = new WebSocket(url, [...protocols]);
    socket.binaryType = "arraybuffer";
    socket.onopen = () => sink.opened(socket.protocol);
    socket.onmessage = ({ data }: MessageEvent<ArrayBuffer | string>) => sink.message(data);
    socket.onerror = () => sink.failed("");
    socket.onclose = ({ code, reason }) => sink.closed(code, reason);
    return {
      get bufferedAmount() {
        return socket.bufferedAmount;
      },
      send: (data) => socket.send(data),
      close: (code, reason) => socket.close(code, reason),
    };
  };
}

function createMemoryStorage(): PlatformStorage {
  const stored = new Map<string, string>();
  return {
    get: Effect.fn("Platform.storage.get")((key: string) =>
      Effect.sync(() => stored.get(key) ?? null),
    ),
    set: Effect.fn("Platform.storage.set")((key: string, value: string) =>
      Effect.sync(() => {
        stored.set(key, value);
      }),
    ),
    remove: Effect.fn("Platform.storage.remove")((key: string) =>
      Effect.sync(() => {
        stored.delete(key);
      }),
    ),
  };
}

/**
 * A headless `PlatformApi` layer built exclusively on Web Standards for Cloudflare Workers (`workerd`).
 * Uses a manual frame clock, never imports `bun:*` or `node:*`, and forbids dynamic WebAssembly compilation.
 */
export function workersPlatform(
  options: WorkersPlatformOptions = {},
): Layer.Layer<Platform | Workers> {
  return Layer.effectContext(
    Effect.gen(function* () {
      yield* Effect.annotateLogsScoped({ category: "platform" });
      const hiddenRef = yield* SubscriptionRef.make(false);
      const onlineRef = yield* SubscriptionRef.make(true);
      const capabilities = yield* createCapabilityTracker({
        hasKeyboard: false,
        hasTouch: false,
        gamepadApiSupported: false,
        connectedGamepads: [],
      });
      const viewport: Viewport = {
        width: 1280,
        height: 720,
        devicePixelRatio: 1,
        safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
        occluded: [],
        ...options.viewport,
      };
      const text = createTextInput((_textOptions, _emit, end) => {
        end(new Error("[platform/workers] text input is not supported in Cloudflare Workers"));
        return () => {};
      });
      const sockets = createSocketSet();
      const storage = options.storage ?? createMemoryStorage();
      const clock = createManualClock("[platform/workers]");

      const fetchBytes = Effect.fn("Platform.fetchBytes")(function* (path: string) {
        if (!options.readFile) {
          return yield* new PlatformError({
            detail: `[platform/workers] cannot load "${path}": pass the readFile option`,
          });
        }
        return yield* Effect.tryPromise({
          try: () => options.readFile!(path),
          catch: mapReadFailure,
        });
      });

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          text.dispose();
          sockets.dispose();
          capabilities.dispose();
        }),
      );

      const noopUnsubscribe = () => {};

      const platform: WorkersPlatform = {
        name: "workers",
        clock,
        hidden: hiddenRef,
        online: onlineRef,
        input: {
          onEvent: () => noopUnsubscribe,
          capabilities: capabilities.ref,
          getCapabilities: capabilities.get,
          onCapabilitiesChange: capabilities.onChange,
          getGamepads: () => [],
          getViewport: () => viewport,
          rumble: () => {},
          getKeyNames: Effect.fn("Platform.input.getKeyNames")(() =>
            Effect.succeed(new Map<string, string>()),
          ),
          capturePointer: Effect.fn("Platform.input.capturePointer")(() =>
            Effect.succeed("unsupported" as const),
          ),
          releasePointer: () => {},
          startMotion: Effect.fn("Platform.input.startMotion")(() =>
            Effect.succeed("unsupported" as const),
          ),
          stopMotion: () => {},
        },
        storage,
        lifecycle: {
          hidden: false,
          onHide: () => noopUnsubscribe,
          onShow: () => noopUnsubscribe,
          preventUnload: () => noopUnsubscribe,
          onMemoryPressure: () => noopUnsubscribe,
        },
        textInput: { open: text.open },
        audioInterruption: NO_AUDIO_INTERRUPTION,
        getAudioContext: () => undefined,
        createAudioStream() {
          throw new Error(
            "[platform/workers] audio streams are not supported in Cloudflare Workers",
          );
        },
        getCanvas() {
          throw new Error(
            "[platform/workers] there is no canvas in Cloudflare Workers; use a headless render backend",
          );
        },
        createWebGL2() {
          throw new WebGL2Error({ platform: "workers", problem: "device" });
        },
        languages: options.languages ?? [],
        getDeviceTier: Effect.fn("Platform.getDeviceTier")(() =>
          Effect.succeed(options.deviceTier ?? "unknown"),
        ),
        setFrameRate(fps) {
          checkFrameRate(fps);
        },
        connectSocket: (url, { protocols = [] } = {}) =>
          Effect.acquireRelease(
            Effect.sync(() => sockets.add(createSocket(url, workerSocket(url, protocols)))),
            (socket) => Effect.sync(() => socket.shutdown()),
          ),
        getViewport: () => viewport,
        onResize: () => noopUnsubscribe,
        onOnline: () => noopUnsubscribe,
        createCanvas(width, height) {
          throw new Error(
            `[platform/workers] cannot create a ${width}x${height} canvas in Cloudflare Workers`,
          );
        },
        loadFont: Effect.fn("Platform.loadFont")(function* (path) {
          return yield* new FontError({
            path,
            detail: `[platform/workers] cannot load font "${path}": fonts are not supported in Cloudflare Workers`,
          });
        }),
        loadImage: Effect.fn("Platform.loadImage")(function* (path) {
          return yield* new PlatformError({
            detail: `[platform/workers] cannot load image "${path}": image decoding is not supported in Cloudflare Workers`,
          });
        }),
        loadSubpackage: Effect.fn("Platform.loadSubpackage")(() => Effect.void),
        fetchBytes,
        fetchText: Effect.fn("Platform.fetchText")(function* (path) {
          const bytes = yield* fetchBytes(path);
          return new TextDecoder().decode(bytes);
        }),
        httpSend: options.httpSend ?? createFetchHttpSend("[platform/workers]", options.fetch),
        loadWasm: Effect.fn("Platform.loadWasm")(function* (
          source: string | WebAssembly.Module,
          imports?: WebAssembly.Imports,
        ) {
          if (typeof source !== "string") {
            return yield* instantiateWasmModule(
              "[platform/workers]",
              "<precompiled>",
              source,
              imports,
            );
          }
          const precompiled = resolvePrecompiledWasm(options.wasmModules, source);
          if (precompiled) {
            return yield* instantiateWasmModule("[platform/workers]", source, precompiled, imports);
          }
          if (options.loadWasm) {
            return yield* options.loadWasm(source, imports);
          }
          const cause = new PlatformError({
            detail:
              `[platform/workers] missing precompiled WASM module "${source}": ` +
              `dynamic WebAssembly compilation is disallowed on Cloudflare Workers; register it in wasmModules or pass a precompiled WebAssembly.Module`,
          });
          return yield* new WasmError({
            path: source,
            detail: cause.detail,
            cause,
          });
        }),
      };

      return Context.make(Platform, platform).pipe(Context.add(Workers, platform));
    }),
  );
}
