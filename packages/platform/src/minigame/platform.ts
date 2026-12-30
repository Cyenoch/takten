import type { FrameClock } from "@takten/core";
import { logger } from "@takten/log";
import { Context, Effect, FiberSet, Layer, SubscriptionRef } from "effect";

import { Emitter } from "../emitter";
import { PlatformError, type StorageErrorReason } from "../errors";
import { checkFrameRate } from "../frameLimit";
import { openWebGL2, WebGL2Error } from "../graphics";
import { createMotion } from "../motion";
import { setSubscriptionRefUnsafe } from "../retries";
import {
  connectedFromSnapshots,
  createCapabilityTracker,
  createContextWatcher,
  createObservedClock,
  createTextInput,
  rumbleGamepad,
  sameViewport,
  snapshotGamepads,
} from "../shared";
import { createSocket, createSocketSet } from "../socket";
import {
  MINI_GAME_MAX_ITEM_BYTES,
  Platform,
  type DisplayMetrics,
  type KeyEvent,
  type MemoryPressure,
  type PlatformApi,
  type PlatformLifecycle,
  type PlatformStorage,
  type PointerInputEvent,
  type RawInputEvent,
  type Viewport,
} from "../types";
import type {
  HostCallbacks,
  HostKeyEvent,
  HostListener,
  HostMouseButtonEvent,
  HostResizeEvent,
  HostTouchEvent,
  HostWindowInfo,
  IosPerformanceMode,
  MiniGameApi,
  MiniGameHost,
} from "./api";
import { adaptAudioContext, adaptAudioStream } from "./audio";
import { createFiles, hostCall } from "./files";
import { createFileStore } from "./fileStore";
import {
  createMiniGameHttp,
  type MiniGameHttp,
  type MiniGameHttpMethod,
  type MiniGameHttpRequest,
  type MiniGameHttpResponse,
} from "./http";
import { keyboardTextInput } from "./keyboard";
import { hostMotionSensors } from "./motion";
import { createPointerCapture } from "./pointerCapture";
import { hostSocket } from "./socket";
import { readViewport } from "./viewport";

const log = logger("platform");

export type { MiniGameHttpMethod, MiniGameHttpRequest, MiniGameHttpResponse };

export interface MiniGamePlatform extends PlatformApi {
  readonly name: "wechat" | "douyin";
  /** The mode the game really runs in; asking for one in game.json does not guarantee it. */
  readonly iosPerformanceMode: IosPerformanceMode;
  /** Sends a constrained HTTP request (`GET | POST | PUT | DELETE`), aborting on Effect fiber interruption. */
  readonly httpSend: MiniGameHttp["send"];
}

export class MiniGame extends Context.Service<MiniGame, MiniGamePlatform>()(
  "@takten/platform/MiniGame",
) {}

declare const GameGlobal:
  | {
      readonly isIOSHighPerformanceMode?: boolean;
      readonly isIOSHighPerformanceModePlus?: boolean;
    }
  | undefined;

function readPerformanceMode(): IosPerformanceMode {
  if (typeof GameGlobal === "undefined") return "normal";
  if (GameGlobal.isIOSHighPerformanceModePlus) return "high-plus";
  return GameGlobal.isIOSHighPerformanceMode ? "high" : "normal";
}

/**
 * Milliseconds from the host's clock. Both hosts document microseconds, but WeChat's developer tools
 * and some clients return milliseconds, so the unit is measured against `Date` for about 2 ms.
 */
function createNow(api: MiniGameApi): () => number {
  const performance = api.getPerformance();
  const startDate = Date.now();
  const start = performance.now();
  let elapsed = 0;
  while (elapsed < 2) elapsed = Date.now() - startDate;
  const perMillisecond = (performance.now() - start) / elapsed;
  return perMillisecond > 100 ? () => performance.now() / 1000 : () => performance.now();
}

// wasm-bindgen reads global performance.now() for profiling. A host may only provide
// getPerformance(), in microseconds. The global belongs to all overlapping platform scopes.
let wasmClock: { performance: Pick<FrameClock, "now">; users: number } | undefined;

function provideWasmClock(now: FrameClock["now"]) {
  return Effect.acquireRelease(
    Effect.sync(() => {
      const current = Reflect.get(globalThis, "performance");
      if (current !== undefined) {
        if (!wasmClock || current !== wasmClock.performance) return;
        wasmClock.users++;
      } else {
        const performance = { now };
        Object.assign(globalThis, { performance });
        wasmClock = { performance, users: 1 };
      }
      return wasmClock;
    }),
    (clock) =>
      Effect.sync(() => {
        if (!clock) return;
        clock.users--;
        if (clock.users > 0) return;
        if (Reflect.get(globalThis, "performance") === clock.performance) {
          Reflect.deleteProperty(globalThis, "performance");
        }
        if (wasmClock === clock) wasmClock = undefined;
      }),
  );
}

function classifyStorageError(message: string): StorageErrorReason {
  if (/item max length|max key length|single.*limit|data size exceed|exceed.*item/i.test(message)) {
    return "item-too-large";
  }
  if (
    /exceed storage max size|storage.*limit.*exceed|storage is full|no space|quota/i.test(message)
  ) {
    return "quota";
  }
  return "io";
}

// Layers over the same wx/tt API share a storage handle and therefore the same save semaphore.
const storageByApi = new WeakMap<MiniGameApi, PlatformStorage>();

function storageFor({ api, name }: MiniGameHost): PlatformStorage {
  const existing = storageByApi.get(api);
  if (existing) return existing;
  const call = <T>(
    action: string,
    run: (callbacks: HostCallbacks<T>) => void,
    reason?: (detail: string) => StorageErrorReason,
  ) =>
    hostCall<T, PlatformError>(
      `[platform/${name}] storage ${action}`,
      run,
      (detail) => new PlatformError({ detail, reason: reason ? reason(detail) : "io" }),
    );
  const listKeys = () =>
    call<{ keys: readonly string[] }>("keys", (callbacks) => api.getStorageInfo(callbacks)).pipe(
      Effect.map(({ keys }) => keys),
    );
  const hasKey = (key: string) => listKeys().pipe(Effect.map((keys) => keys.includes(key)));
  const storage: PlatformStorage = {
    maxItemBytes: MINI_GAME_MAX_ITEM_BYTES,
    listKeys,
    get: Effect.fn("Platform.storage.get")(function* (key) {
      // Try reading directly first; only consult `getStorageInfo` when WeChat fails or Douyin returns "".
      const got = yield* Effect.result(
        call<{ data: unknown }>(`get "${key}"`, (callbacks) =>
          api.getStorage({ key, ...callbacks }),
        ),
      );
      if (got._tag === "Failure") {
        if (name === "wechat" && !(yield* hasKey(key))) return null;
        return yield* got.failure;
      }
      const { data } = got.success;
      if (typeof data !== "string") {
        return yield* new PlatformError({
          detail: `[platform/${name}] storage get "${key}": not a string but ${typeof data}`,
          reason: "io",
        });
      }
      if (data === "" && name === "douyin" && !(yield* hasKey(key))) return null;
      return data;
    }),
    set: Effect.fn("Platform.storage.set")((key, value) =>
      Effect.uninterruptible(
        call(
          `set "${key}"`,
          (callbacks) => api.setStorage({ key, data: value, ...callbacks }),
          classifyStorageError,
        ).pipe(Effect.asVoid),
      ),
    ),
    remove: Effect.fn("Platform.storage.remove")((key) =>
      Effect.uninterruptible(
        call(`remove "${key}"`, (callbacks) => api.removeStorage({ key, ...callbacks })).pipe(
          Effect.asVoid,
        ),
      ),
    ),
  };
  storageByApi.set(api, storage);
  return storage;
}

const TRIM_MEMORY_RUNNING_MODERATE = 5;

type Subscribe = <T>(
  on: HostListener<T> | undefined,
  off: HostListener<T> | undefined,
  listener: (event: T) => void,
) => void;

const MOUSE_ID = -1;
const PRIMARY = 1;
/** Bits of `PointerInputEvent.buttons` by the host's number. The left button arrives as a touch. */
const MOUSE_BUTTONS: Readonly<Record<number, number>> = { 1: 4, 2: 2 };

/**
 * The mouse of a PC as one pointer. WeChat sends the left button as a touch, and the documentation says nothing about
 * left clicks in the mouse events, so only the touch counts. Not verified on a client.
 */
function createMouse(emit: (event: RawInputEvent) => void) {
  let buttons = 0;
  let last: { readonly x: number; readonly y: number } | undefined;
  const send = (
    type: PointerInputEvent["type"],
    x: number,
    y: number,
    moved?: { readonly dx: number; readonly dy: number },
  ) => {
    last = { x, y };
    emit({ type, id: MOUSE_ID, pointerType: "mouse", x, y, buttons, ...moved });
  };
  return {
    press(bit: number, x: number, y: number) {
      const first = buttons === 0;
      buttons |= bit;
      send(first ? "pointerdown" : "pointermove", x, y);
    },
    release(bit: number, x: number, y: number) {
      // Pressed before the last blur.
      if ((buttons & bit) === 0) return;
      buttons &= ~bit;
      send(buttons === 0 ? "pointerup" : "pointermove", x, y);
    },
    move: (x: number, y: number, dx = x - (last?.x ?? x), dy = y - (last?.y ?? y)) =>
      send("pointermove", x, y, { dx, dy }),
    reset: () => void (buttons = 0),
  };
}

/** Forwards touches, mouse and keys to `emit`. Returns a function that releases everything held. */
function listenInput(
  { api, hasMouse }: MiniGameHost,
  subscribe: Subscribe,
  emit: (event: RawInputEvent) => void,
  isCaptured: () => boolean,
): () => void {
  // Events of anything not in here belong to a press from before the last blur.
  const touches = new Set<number>();
  const keys = new Set<string>();
  const mouse = createMouse(emit);
  /** The touch that is the left mouse button. */
  let mouseTouch: number | undefined;

  const touch =
    (type: PointerInputEvent["type"]) =>
    ({ changedTouches }: HostTouchEvent) => {
      const released = type === "pointerup" || type === "pointercancel";
      for (const t of changedTouches) {
        const id = t.identifier;
        // More than one at a time come from a touch screen.
        if (type === "pointerdown" && hasMouse && touches.size === 0) mouseTouch = id;
        if (type === "pointerdown") touches.add(id);
        else if (!touches.has(id)) continue;
        if (released) touches.delete(id);
        const x = (t.clientX ?? t.screenX) as number;
        const y = (t.clientY ?? t.screenY) as number;
        if (id === mouseTouch) {
          if (type === "pointerdown") mouse.press(PRIMARY, x, y);
          else if (released) mouse.release(PRIMARY, x, y);
          else if (!isCaptured()) mouse.move(x, y);
          if (released) mouseTouch = undefined;
          continue;
        }
        emit({ type, id, pointerType: "touch", x, y, buttons: released ? 0 : 1 });
      }
    };
  subscribe(api.onTouchStart, api.offTouchStart, touch("pointerdown"));
  subscribe(api.onTouchMove, api.offTouchMove, touch("pointermove"));
  subscribe(api.onTouchEnd, api.offTouchEnd, touch("pointerup"));
  subscribe(api.onTouchCancel, api.offTouchCancel, touch("pointercancel"));

  if (hasMouse) {
    const button = (change: "press" | "release") => (e: HostMouseButtonEvent) => {
      const bit = MOUSE_BUTTONS[e.button];
      if (bit !== undefined) mouse[change](bit, e.x, e.y);
    };
    subscribe(api.onMouseDown, api.offMouseDown, button("press"));
    subscribe(api.onMouseUp, api.offMouseUp, button("release"));
    subscribe(api.onMouseMove, api.offMouseMove, ({ x, y, movementX, movementY }) => {
      // While the left button is held, its touch reports the same movement, but not how far a captured mouse went.
      if (mouseTouch === undefined || isCaptured()) mouse.move(x, y, movementX, movementY);
    });
    // Taken as CSS px, as in the Chromium the PC client is built on. Not verified on a client.
    subscribe(api.onWheel, api.offWheel, ({ x, y, deltaX, deltaY }) =>
      emit({ type: "wheel", x, y, dx: deltaX, dy: deltaY }),
    );
  }

  const key =
    (type: KeyEvent["type"]) =>
    ({ code, key: name }: HostKeyEvent) => {
      const down = type === "keydown";
      if (keys.has(code) === down) return;
      if (down) keys.add(code);
      else keys.delete(code);
      emit(down && name !== undefined ? { type, code, key: name } : { type, code });
    };
  subscribe(api.onKeyDown, api.offKeyDown, key("keydown"));
  subscribe(api.onKeyUp, api.offKeyUp, key("keyup"));

  return () => {
    touches.clear();
    mouseTouch = undefined;
    mouse.reset();
    keys.clear();
    emit({ type: "blur" });
  };
}

function createMiniGameGamepadProbe(api: MiniGameApi): {
  readonly supported: boolean;
  readonly read: () => readonly unknown[];
} {
  if (typeof api.getGamepads === "function") {
    try {
      api.getGamepads();
      return {
        supported: true,
        read: () => {
          try {
            return (api.getGamepads?.() as readonly unknown[] | undefined) ?? [];
          } catch {
            return [];
          }
        },
      };
    } catch {
      // Host exposed getGamepads but throws on call; fall back safely.
    }
  }
  const nav = (globalThis as { readonly navigator?: { readonly getGamepads?: unknown } }).navigator;
  if (nav && typeof nav.getGamepads === "function") {
    const getGamepads = nav.getGamepads as () => readonly unknown[] | undefined;
    try {
      getGamepads.call(nav);
      return {
        supported: true,
        read: () => {
          try {
            return getGamepads.call(nav) ?? [];
          } catch {
            return [];
          }
        },
      };
    } catch {
      // SecurityError or unsupported host navigator.getGamepads.
    }
  }
  return { supported: false, read: () => [] };
}

export function miniGamePlatform(host: MiniGameHost): Layer.Layer<Platform | MiniGame> {
  return Layer.effectContext(
    Effect.gen(function* () {
      yield* Effect.annotateLogsScoped({ category: "platform" });
      const hiddenRef = yield* SubscriptionRef.make(false);
      const onlineRef = yield* SubscriptionRef.make(true);
      const runBg = yield* FiberSet.makeRuntime();

      const { api } = host;
      const canvas = api.createCanvas();
      const clock: FrameClock = createObservedClock({
        now: createNow(api),
        requestFrame: (cb) => requestAnimationFrame(cb),
        cancelFrame: (handle) => cancelAnimationFrame(handle),
      });
      yield* provideWasmClock(clock.now);
      const contexts = createContextWatcher(clock);
      const events = new Emitter<RawInputEvent>();
      const resized = new Emitter<Viewport>();
      const hides = new Emitter<void>();
      const shows = new Emitter<void>();
      const pressures = new Emitter<MemoryPressure>();
      const onlines = new Emitter<void>();
      const cleanups: (() => void)[] = [];
      const subscribe: Subscribe = (on, off, listener) => {
        on?.call(api, listener);
        cleanups.push(() => off?.call(api, listener));
      };

      const displayOf = (info: HostWindowInfo): DisplayMetrics => {
        const width = info.screenWidth ?? info.windowWidth;
        const height = info.screenHeight ?? info.windowHeight;
        return {
          width,
          height,
          devicePixelRatio: info.pixelRatio,
          ...(info.dpi === undefined ? {} : { physicalDpi: info.dpi }),
          deviceClass: host.hasMouse
            ? "desktop"
            : Math.min(width, height) >= 600
              ? "tablet"
              : "phone",
        };
      };
      const windowInfo = host.getWindowInfo();
      let display = displayOf(windowInfo);
      let viewport = readViewport(windowInfo, host.getMenuButton());
      const refresh = (size?: HostResizeEvent) => {
        const windowInfo = { ...host.getWindowInfo(), ...size };
        display = displayOf(windowInfo);
        const next = readViewport(windowInfo, host.getMenuButton());
        if (sameViewport(viewport, next)) return;
        viewport = next;
        resized.emit(viewport);
      };
      // The event carries the new size; the window info can still hold the old one.
      subscribe(api.onWindowResize, api.offWindowResize, ({ windowWidth, windowHeight }) =>
        refresh({ windowWidth, windowHeight }),
      );
      // Unverified: a game that starts with the home button on the left gets an event for it.
      let reversed = false;
      // Turning the phone by 180 degrees moves the insets without a resize.
      let turnFrame = 0;
      subscribe(api.onDeviceOrientationChange, api.offDeviceOrientationChange, (turn) => {
        reversed = turn?.value === "landscapeReverse";
        clock.cancelFrame(turnFrame);
        turnFrame = clock.requestFrame(() => refresh(), "platform.orientation");
      });

      const gamepadProbe = createMiniGameGamepadProbe(api);
      const initialPads = gamepadProbe.supported ? snapshotGamepads(gamepadProbe.read()) : [];
      const capabilities = yield* createCapabilityTracker({
        hasKeyboard: host.hasMouse && typeof api.onKeyDown === "function",
        hasTouch: !host.hasMouse,
        gamepadApiSupported: gamepadProbe.supported,
        connectedGamepads: connectedFromSnapshots(initialPads),
      });
      const emit = (event: RawInputEvent) => {
        capabilities.observeEvent(event);
        events.emit(event);
      };
      const pointerCapture = createPointerCapture(host, clock, emit);
      const releaseInput = listenInput(host, subscribe, emit, () => pointerCapture.captured);
      const pollGamepads = () => {
        if (!gamepadProbe.supported) return [];
        const pads = snapshotGamepads(gamepadProbe.read());
        capabilities.syncGamepads(pads);
        return pads;
      };
      if (gamepadProbe.supported) {
        const onGamepadChange = () => {
          pollGamepads();
        };
        const subscribeGamepad = (
          on: typeof api.onGamepadConnected,
          off: typeof api.offGamepadConnected,
        ) => {
          if (typeof on !== "function") return;
          try {
            on.call(api, onGamepadChange);
          } catch {
            return;
          }
          cleanups.push(() => {
            try {
              off?.call(api, onGamepadChange);
            } catch {
              // Broken host unsubscribe must not abort platform finalizer.
            }
          });
        };
        subscribeGamepad(api.onGamepadConnected, api.offGamepadConnected);
        subscribeGamepad(api.onGamepadDisconnected, api.offGamepadDisconnected);
      }
      const motion = createMotion(
        hostMotionSensors(host, clock.now, subscribe, () =>
          viewport.width <= viewport.height ? 0 : reversed ? 270 : 90,
        ),
        emit,
      );
      let audioContext: { readonly value: ReturnType<typeof adaptAudioContext> } | undefined;
      const closeAudioContext = () => {
        audioContext?.value?.close().catch((error: unknown) => {
          log.error("the audio context of {host} did not close", { host: host.name, error });
        });
        audioContext = undefined;
      };
      let hidden = false;
      const hide = () => {
        if (hidden) return;
        hidden = true;
        releaseInput();
        pointerCapture.release();
        motion.pause();
        setSubscriptionRefUnsafe(hiddenRef, true);
        hides.emit();
      };
      const show = () => {
        // The window may have changed in the background, and some clients report the menu button late.
        refresh();
        // Hosts also send this at launch.
        if (!hidden) return;
        hidden = false;
        if (host.audioContextDiesWhenHidden) closeAudioContext();
        runBg(motion.resume());
        setSubscriptionRefUnsafe(hiddenRef, false);
        shows.emit();
      };
      subscribe(api.onHide, api.offHide, hide);
      subscribe(api.onShow, api.offShow, show);
      // WeChat on a PC sends no `onHide` for a minimized window.
      subscribe(api.onWindowStateChange, api.offWindowStateChange, ({ state }) =>
        state === "minimize" ? hide() : show(),
      );
      subscribe(api.onMemoryWarning, api.offMemoryWarning, (warning) =>
        pressures.emit(warning?.level === TRIM_MEMORY_RUNNING_MODERATE ? "low" : "critical"),
      );
      subscribe(api.onNetworkStatusChange, api.offNetworkStatusChange, (network) => {
        const isOnline = network?.networkType !== "none";
        setSubscriptionRefUnsafe(onlineRef, isOnline);
        if (isOnline) onlines.emit();
      });

      const sockets = createSocketSet();
      const keyboard = keyboardTextInput(host);
      const textInput = createTextInput(keyboard.backend);
      const interruptionBegins = new Emitter<void>();
      const interruptionEnds = new Emitter<void>();
      let interrupted = false;
      subscribe(api.onAudioInterruptionBegin, api.offAudioInterruptionBegin, () => {
        if (interrupted) return;
        interrupted = true;
        interruptionBegins.emit();
      });
      subscribe(api.onAudioInterruptionEnd, api.offAudioInterruptionEnd, () => {
        if (!interrupted) return;
        interrupted = false;
        interruptionEnds.emit();
      });

      const lifecycle: PlatformLifecycle = {
        get hidden() {
          return hidden;
        },
        onHide: (listener) => hides.on(listener),
        onShow: (listener) => shows.on(listener),
        preventUnload: () => () => {},
        onMemoryPressure: (listener) => pressures.on(listener),
      };
      const onOnline = (listener: () => void) => onlines.on(listener);
      const iosPerformanceMode = readPerformanceMode();
      const http = createMiniGameHttp(host);
      const files = yield* createFiles(host, { hidden: hiddenRef, online: onlineRef }, http);

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          motion.stop();
          pointerCapture.dispose();
          for (const cleanup of cleanups) cleanup();
          capabilities.dispose();
          clock.cancelFrame(turnFrame);
          contexts.dispose();
          textInput.dispose();
          keyboard.dispose();
          sockets.dispose();
          closeAudioContext();
          for (const emitter of [
            events,
            resized,
            hides,
            shows,
            pressures,
            onlines,
            interruptionBegins,
            interruptionEnds,
          ]) {
            emitter.clear();
          }
        }),
      );

      const platform: MiniGamePlatform = {
        name: host.name,
        iosPerformanceMode,
        clock,
        hidden: hiddenRef,
        online: onlineRef,
        input: {
          onEvent: (listener) => events.on(listener),
          touchPrimary: !host.hasMouse,
          capabilities: capabilities.ref,
          getCapabilities: capabilities.get,
          onCapabilitiesChange: capabilities.onChange,
          getGamepads: pollGamepads,
          rumble: (index, effect) =>
            gamepadProbe.supported ? rumbleGamepad(gamepadProbe.read(), index, effect) : undefined,
          getViewport: () => viewport,
          getKeyNames: Effect.fn("Platform.input.getKeyNames")(() =>
            Effect.succeed(new Map<string, string>()),
          ),
          capturePointer: pointerCapture.capture,
          releasePointer: pointerCapture.release,
          startMotion: motion.start,
          stopMotion: motion.stop,
        },
        storage: storageFor(host),
        lifecycle,
        textInput: { open: textInput.open },
        audioInterruption: {
          get interrupted() {
            return interrupted;
          },
          onBegin: (listener) => interruptionBegins.on(listener),
          onEnd: (listener) => interruptionEnds.on(listener),
        },
        getAudioContext: () =>
          (audioContext ??= { value: adaptAudioContext(host.createAudioContext()) }).value,
        createAudioStream: () => adaptAudioStream(api.createInnerAudioContext()),
        connectSocket: (url, { protocols = [] } = {}) =>
          Effect.acquireRelease(
            Effect.sync(() => sockets.add(createSocket(url, hostSocket(api, url, protocols)))),
            (socket) => Effect.sync(() => socket.shutdown()),
          ),
        getCanvas: () => canvas,
        createWebGL2(attributes = {}) {
          const { problem, unreliable } = host.webGL2Problem(iosPerformanceMode);
          if (unreliable) throw new WebGL2Error({ platform: host.name, problem });
          return openWebGL2(host.name, canvas, attributes, problem);
        },
        get languages() {
          const language = host.getLanguage();
          return language ? [language.replaceAll("_", "-")] : [];
        },
        getDeviceTier: () => host.getDeviceTier(),
        setFrameRate(fps) {
          checkFrameRate(fps);
          api.setPreferredFramesPerSecond?.(fps);
        },
        createCanvas(width, height) {
          const offscreen = api.createCanvas();
          offscreen.width = width;
          offscreen.height = height;
          const ctx = offscreen.getContext("2d");
          if (!ctx)
            throw new Error(`[platform/${host.name}] an offscreen canvas has no 2D context`);
          // Pixi's text and canvas pool call it, and older clients lack it.
          if (typeof ctx.resetTransform !== "function") {
            ctx.resetTransform = () => ctx.setTransform(1, 0, 0, 1, 0, 0);
          }
          return offscreen;
        },
        getViewport: () => viewport,
        getDisplay: () => display,
        onResize: (listener) => resized.on(listener),
        onOnline,
        watchContext: contexts.watch,
        ...files,
        httpSend: http.send,
        fileStore: createFileStore(host),
      };

      return Context.make(Platform, platform).pipe(Context.add(MiniGame, platform));
    }),
  );
}
