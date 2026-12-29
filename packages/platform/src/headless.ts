import { Context, Effect, Layer, SubscriptionRef } from "effect";

import { DownloadError } from "./downloadError";
import { Emitter } from "./emitter";
import { FontError, PlatformError, WasmError } from "./errors";
import { createFetchHttpSend } from "./fetchHttp";
import { checkFrameRate } from "./frameLimit";
import { WebGL2Error } from "./graphics";
import { setSubscriptionRefUnsafe } from "./retries";
import {
  connectedFromSnapshots,
  createCapabilityTracker,
  createManualClock,
  createTextInput,
  instantiateWasmModule,
  resolvePrecompiledWasm,
  type ManualClock,
} from "./shared";
import { createSocket, createSocketSet, type SocketSink } from "./socket";
import {
  Platform,
  type Access,
  type DeviceTier,
  type FontDescriptors,
  type GamepadSnapshot,
  type InputCapabilities,
  type LoadedImage,
  type MemoryPressure,
  type PlatformApi,
  type PlatformAudioContext,
  type PlatformAudioInterruption,
  type PlatformAudioStream,
  type PlatformHttpSend,
  type PlatformInput,
  type PlatformTextInput,
  type RawInputEvent,
  type Rumble,
  type TextInputEvent,
  type TextInputOptions,
  type Viewport,
} from "./types";

export type { ManualClock };
export { createSocket };

export interface HeadlessInput extends PlatformInput {
  /** Delivers an event as if the player had produced it. */
  emit(event: RawInputEvent): void;
  /** Overrides parts of live `InputCapabilities`. */
  setCapabilities(change: Partial<InputCapabilities>): void;
  /** What `getGamepads()` returns from now on. */
  setGamepads(pads: readonly GamepadSnapshot[]): void;
  /** What `rumble` was called with, oldest first. */
  readonly rumbles: readonly (Rumble & { readonly index: number })[];
  /** What `getKeyNames()` returns from now on. */
  setKeyNames(names: ReadonlyMap<string, string>): void;
  /** What the next calls of `capturePointer` and `startMotion` answer. Both are "granted" at first. */
  readonly access: { capture: Access; motion: Access };
  readonly captured: boolean;
  /** Between `startMotion` and `stopMotion`, also while hidden. */
  readonly motionRunning: boolean;
}

export interface HeadlessTextInput extends PlatformTextInput {
  /** Options of the open session; undefined when none is open. */
  readonly current: TextInputOptions | undefined;
  /** Delivers an event to the open session as if the player had produced it; "close" ends it. */
  emit(event: TextInputEvent): void;
}

export interface HeadlessAudioInterruption extends PlatformAudioInterruption {
  begin(): void;
  end(): void;
}

/** The far end of a socket the game opened, driven by the test. */
export interface HeadlessSocketPeer {
  readonly url: string;
  readonly protocols: readonly string[];
  /** Copies of what the game sent, oldest first. */
  readonly received: (Uint8Array | string)[];
  /** How the game closed it; undefined while it has not. */
  readonly closedBy: { readonly code: number; readonly reason: string } | undefined;
  accept(protocol?: string): void;
  /** The connection fails; the game gets 1006 with an error. */
  refuse(hostMessage?: string): void;
  send(data: Uint8Array | string): void;
  close(code?: number, reason?: string): void;
}

export interface HeadlessPlatform extends PlatformApi {
  readonly clock: ManualClock;
  readonly input: HeadlessInput;
  readonly textInput: HeadlessTextInput;
  readonly audioInterruption: HeadlessAudioInterruption;
  /** Every socket the game opened, oldest first. */
  readonly sockets: readonly HeadlessSocketPeer[];
  /** What `setFrameRate` asked for last. A test decides itself how often it advances the clock. */
  readonly frameRate: number | undefined;
  setViewport(change: Partial<Viewport>): void;
  hide(): void;
  show(): void;
  /** Reports that the network is back. What `readFile` does stays its own business. */
  goOnline(): void;
  /** Warns the app as a phone short of memory does. */
  pressMemory(level: MemoryPressure): void;
  /** Accepts either a logical path (resolved via `wasmModules`, `loadWasm`, or `readFile`) or a precompiled module. */
  loadWasm(
    source: string | WebAssembly.Module,
    imports?: WebAssembly.Imports,
  ): Effect.Effect<WebAssembly.Instance, DownloadError | WasmError>;
}

export class Headless extends Context.Service<Headless, HeadlessPlatform>()(
  "@takten/platform/Headless",
) {}

export interface HeadlessOptions {
  /** Default "unknown". */
  readonly deviceTier?: DeviceTier;
  /** Initial input capabilities for tests (`hasKeyboard`, `hasTouch`, `gamepadApiSupported`). */
  readonly inputCapabilities?: Partial<InputCapabilities>;
  /** None by default, so that a test does not depend on the machine it runs on. */
  readonly languages?: readonly string[];
  readonly viewport?: Partial<Viewport>;
  /** Backs `fetchBytes`, `fetchText`, `loadImage` and `loadWasm` (a file read in the CLI, a map in tests). */
  readonly readFile?: (path: string) => Promise<Uint8Array<ArrayBuffer>>;
  /** Backs `loadImage`; there is no built-in image decoder. */
  readonly decodeImage?: (bytes: Uint8Array<ArrayBuffer>, path: string) => Promise<LoadedImage>;
  /** What `getAudioContext` returns; undefined by default. */
  readonly audioContext?: PlatformAudioContext;
  /** Backs `createAudioStream`. */
  readonly createAudioStream?: () => PlatformAudioStream;
  /** Backs `createCanvas`, e.g. a canvas package in tests. */
  readonly createCanvas?: (width: number, height: number) => HTMLCanvasElement;
  /** Backs `loadFont`: registers the file's bytes with whatever `createCanvas` draws with. */
  readonly registerFont?: (
    bytes: Uint8Array<ArrayBuffer>,
    family: string,
    path: string,
    descriptors?: FontDescriptors,
  ) => Promise<string>;
  /** Backs `httpSend`; defaults to standard `fetch` + `AbortController`. */
  readonly httpSend?: PlatformHttpSend;
  /**
   * Precompiled `WebAssembly.Module` instances keyed by logical path (e.g. `"wasm/box2d.wasm"`) or
   * basename (e.g. `"box2d.wasm"`). Matched modules are instantiated via `WebAssembly.instantiate(module, imports)`
   * without dynamic byte compilation.
   */
  readonly wasmModules?: Readonly<Record<string, WebAssembly.Module>>;
  /** Custom WASM loader invoked when `source` is not matched in `wasmModules`. */
  readonly loadWasm?: PlatformApi["loadWasm"];
}

const mapReadFailure = (cause: unknown): DownloadError | PlatformError =>
  cause instanceof DownloadError || cause instanceof PlatformError
    ? cause
    : new PlatformError({
        detail: cause instanceof Error ? cause.message : String(cause),
        cause,
      });

/** A platform layer without a screen, for tests, the CLI and server-side simulation. */
export function headlessPlatform(options: HeadlessOptions = {}): Layer.Layer<Platform | Headless> {
  return Layer.effectContext(
    Effect.gen(function* () {
      yield* Effect.annotateLogsScoped({ category: "platform" });
      const hiddenRef = yield* SubscriptionRef.make(false);
      const onlineRef = yield* SubscriptionRef.make(true);

      const events = new Emitter<RawInputEvent>();
      const resized = new Emitter<Viewport>();
      const hides = new Emitter<void>();
      const shows = new Emitter<void>();
      const onlines = new Emitter<void>();
      const pressures = new Emitter<MemoryPressure>();
      const stored = new Map<string, string>();
      let clipboardText = "";
      let pads: readonly GamepadSnapshot[] = [];
      const rumbles: (Rumble & { readonly index: number })[] = [];
      let keyNames: ReadonlyMap<string, string> = new Map();
      const access: HeadlessInput["access"] = { capture: "granted", motion: "granted" };
      let captured = false;
      let motionRunning = false;
      const capabilities = yield* createCapabilityTracker({
        hasKeyboard: true,
        hasTouch: false,
        gamepadApiSupported: true,
        connectedGamepads: [],
        ...options.inputCapabilities,
      });
      const emit = (event: RawInputEvent) => {
        if (event.type === "capture") captured = event.captured;
        capabilities.observeEvent(event);
        events.emit(event);
      };
      const capture = (next: boolean) => {
        if (captured !== next) emit({ type: "capture", captured: next });
      };
      let hidden = false;
      let viewport: Viewport = {
        width: 1280,
        height: 720,
        devicePixelRatio: 1,
        safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
        occluded: [],
        ...options.viewport,
      };

      let session:
        | {
            readonly options: TextInputOptions;
            readonly emit: (event: Exclude<TextInputEvent, { type: "close" }>) => void;
            readonly end: (error?: Error) => void;
          }
        | undefined;
      const text = createTextInput((textOptions, emitText, end) => {
        session = { options: textOptions, emit: emitText, end };
        return () => {
          session = undefined;
        };
      });
      const interruptionBegins = new Emitter<void>();
      const interruptionEnds = new Emitter<void>();
      let interrupted = false;
      let frameRate: number | undefined;
      const peers: HeadlessSocketPeer[] = [];
      const sockets = createSocketSet();
      const connectPeer = (url: string, protocols: readonly string[]) => (sink: SocketSink) => {
        const received: (Uint8Array | string)[] = [];
        let closedBy: HeadlessSocketPeer["closedBy"];
        peers.push({
          url,
          protocols,
          received,
          get closedBy() {
            return closedBy;
          },
          accept: (protocol = "") => sink.opened(protocol),
          refuse: (hostMessage = "refused") => sink.failed(hostMessage),
          send: (data) => sink.message(typeof data === "string" ? data : data.slice().buffer),
          close: (code = 1000, reason = "") => sink.closed(code, reason),
        });
        return {
          bufferedAmount: 0,
          send: (data: ArrayBuffer | string) =>
            void received.push(typeof data === "string" ? data : new Uint8Array(data)),
          close(code: number, reason: string) {
            closedBy = { code, reason };
          },
        };
      };

      const fetchBytes = Effect.fn("Platform.fetchBytes")(function* (path: string) {
        if (!options.readFile) {
          return yield* new PlatformError({
            detail: `[platform/headless] cannot load "${path}": pass the readFile option`,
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
          for (const emitter of [
            events,
            resized,
            hides,
            shows,
            onlines,
            pressures,
            interruptionBegins,
            interruptionEnds,
          ]) {
            emitter.clear();
          }
        }),
      );

      const platform: HeadlessPlatform = {
        name: "headless",
        clock: createManualClock(),
        hidden: hiddenRef,
        online: onlineRef,
        input: {
          onEvent: (listener) => events.on(listener),
          capabilities: capabilities.ref,
          getCapabilities: capabilities.get,
          onCapabilitiesChange: capabilities.onChange,
          setCapabilities(change) {
            const nextPads =
              change.gamepadApiSupported === false && change.connectedGamepads === undefined
                ? []
                : change.gamepadApiSupported === true && change.connectedGamepads === undefined
                  ? connectedFromSnapshots(pads)
                  : change.connectedGamepads;
            capabilities.set({
              ...change,
              ...(nextPads !== undefined && { connectedGamepads: nextPads }),
            });
          },
          getGamepads: () => (capabilities.get().gamepadApiSupported ? pads : []),
          getViewport: () => viewport,
          rumbles,
          rumble: (index, effect) => void rumbles.push({ index, ...effect }),
          emit,
          setGamepads(next) {
            pads = next;
            if (capabilities.get().gamepadApiSupported) capabilities.syncGamepads(next);
          },
          access,
          getKeyNames: Effect.fn("Platform.input.getKeyNames")(() => Effect.succeed(keyNames)),
          setKeyNames(names) {
            keyNames = names;
          },
          get captured() {
            return captured;
          },
          capturePointer: Effect.fn("Platform.input.capturePointer")(() =>
            Effect.sync(() => {
              if (access.capture === "granted") capture(true);
              return access.capture;
            }),
          ),
          releasePointer: () => capture(false),
          get motionRunning() {
            return motionRunning;
          },
          startMotion: Effect.fn("Platform.input.startMotion")(function* (motionOptions = {}) {
            if (motionOptions.consent && !(yield* motionOptions.consent())) {
              return "denied" as const;
            }
            motionRunning = access.motion === "granted";
            return access.motion;
          }),
          stopMotion() {
            motionRunning = false;
          },
        },
        storage: {
          listKeys: () => Effect.sync(() => [...stored.keys()]),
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
        },
        clipboard: {
          readText: Effect.fn("Platform.clipboard.readText")(() =>
            Effect.sync(() => clipboardText),
          ),
          writeText: Effect.fn("Platform.clipboard.writeText")((value: string) =>
            Effect.sync(() => {
              clipboardText = value;
            }),
          ),
        },
        textInput: {
          open: text.open,
          get current() {
            return session?.options;
          },
          emit(event) {
            if (!session) {
              throw new Error(`[platform/headless] no text input is open for "${event.type}"`);
            }
            if (event.type === "close") session.end(event.error);
            else session.emit(event);
          },
        },
        audioInterruption: {
          get interrupted() {
            return interrupted;
          },
          onBegin: (listener) => interruptionBegins.on(listener),
          onEnd: (listener) => interruptionEnds.on(listener),
          begin() {
            if (interrupted) return;
            interrupted = true;
            interruptionBegins.emit();
          },
          end() {
            if (!interrupted) return;
            interrupted = false;
            interruptionEnds.emit();
          },
        },
        sockets: peers,
        connectSocket: (url, { protocols = [] } = {}) =>
          Effect.acquireRelease(
            Effect.sync(() => sockets.add(createSocket(url, connectPeer(url, protocols)))),
            (socket) => Effect.sync(() => socket.shutdown()),
          ),
        getAudioContext: () => options.audioContext,
        createAudioStream() {
          if (!options.createAudioStream) {
            throw new Error(
              "[platform/headless] cannot stream audio: pass the createAudioStream option",
            );
          }
          return options.createAudioStream();
        },
        lifecycle: {
          get hidden() {
            return hidden;
          },
          onHide: (listener) => hides.on(listener),
          onShow: (listener) => shows.on(listener),
          preventUnload: () => () => {},
          onMemoryPressure: (listener) => pressures.on(listener),
        },
        getCanvas() {
          throw new Error(
            "[platform/headless] there is no canvas; use a headless render backend or the web platform",
          );
        },
        createWebGL2() {
          throw new WebGL2Error({ platform: "headless", problem: "device" });
        },
        languages: options.languages ?? [],
        getDeviceTier: Effect.fn("Platform.getDeviceTier")(() =>
          Effect.succeed(options.deviceTier ?? "unknown"),
        ),
        get frameRate() {
          return frameRate;
        },
        setFrameRate(fps) {
          checkFrameRate(fps);
          frameRate = fps;
        },
        getViewport: () => viewport,
        onResize: (listener) => resized.on(listener),
        onOnline: (listener) => onlines.on(listener),
        goOnline: () => {
          setSubscriptionRefUnsafe(onlineRef, true);
          onlines.emit();
        },
        createCanvas(width, height) {
          if (!options.createCanvas) {
            throw new Error(
              `[platform/headless] cannot create a ${width}x${height} canvas: pass the createCanvas option`,
            );
          }
          return options.createCanvas(width, height);
        },
        loadFont: Effect.fn("Platform.loadFont")(function* (path, family, descriptors) {
          if (!options.registerFont) {
            return yield* new FontError({
              path,
              detail: `[platform/headless] cannot load font "${path}": pass the registerFont option`,
            });
          }
          const bytes = yield* fetchBytes(path).pipe(
            Effect.mapError((cause) =>
              cause instanceof DownloadError
                ? cause
                : new FontError({
                    path,
                    detail: `[platform/headless] cannot load font "${path}": ${cause.message}`,
                    cause,
                  }),
            ),
          );
          return yield* Effect.tryPromise({
            try: () => options.registerFont!(bytes, family, path, descriptors),
            catch: (cause) =>
              new FontError({
                path,
                detail: `[platform/headless] cannot load font "${path}"`,
                cause,
              }),
          });
        }),
        loadImage: Effect.fn("Platform.loadImage")(function* (path) {
          if (!options.decodeImage) {
            return yield* new PlatformError({
              detail: `[platform/headless] cannot decode image "${path}": pass the decodeImage option`,
            });
          }
          const bytes = yield* fetchBytes(path);
          return yield* Effect.tryPromise({
            try: () => options.decodeImage!(bytes, path),
            catch: mapReadFailure,
          });
        }),
        loadSubpackage: Effect.fn("Platform.loadSubpackage")(() => Effect.void),
        fetchBytes,
        fetchText: Effect.fn("Platform.fetchText")(function* (path) {
          const bytes = yield* fetchBytes(path);
          return new TextDecoder().decode(bytes);
        }),
        httpSend: options.httpSend ?? createFetchHttpSend("[platform/headless]"),
        loadWasm: Effect.fn("Platform.loadWasm")(function* (
          source: string | WebAssembly.Module,
          imports?: WebAssembly.Imports,
        ) {
          if (typeof source !== "string") {
            return yield* instantiateWasmModule(
              "[platform/headless]",
              "<precompiled>",
              source,
              imports,
            );
          }
          const precompiled = resolvePrecompiledWasm(options.wasmModules, source);
          if (precompiled) {
            return yield* instantiateWasmModule(
              "[platform/headless]",
              source,
              precompiled,
              imports,
            );
          }
          if (options.loadWasm) {
            return yield* options.loadWasm(source, imports);
          }
          const bytes = yield* fetchBytes(source).pipe(
            Effect.mapError((cause) =>
              cause instanceof DownloadError
                ? cause
                : new WasmError({ path: source, detail: cause.message, cause }),
            ),
          );
          return yield* Effect.tryPromise({
            try: async () => {
              const { instance } = await WebAssembly.instantiate(bytes, imports);
              return instance;
            },
            catch: (cause) =>
              new WasmError({
                path: source,
                detail: `[platform/headless] cannot instantiate "${source}": ${String(cause)}`,
                cause,
              }),
          });
        }),
        setViewport(change) {
          viewport = { ...viewport, ...change };
          resized.emit(viewport);
        },
        hide() {
          if (hidden) return;
          hidden = true;
          // Same order as the real targets: held input is dropped, then the app hears about it.
          emit({ type: "blur" });
          capture(false);
          setSubscriptionRefUnsafe(hiddenRef, true);
          hides.emit();
        },
        show() {
          if (!hidden) return;
          hidden = false;
          setSubscriptionRefUnsafe(hiddenRef, false);
          shows.emit();
        },
        pressMemory: (level) => pressures.emit(level),
      };

      return Context.make(Platform, platform).pipe(Context.add(Headless, platform));
    }),
  );
}
