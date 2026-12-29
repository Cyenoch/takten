import { logger } from "@takten/log";
import { Effect, FiberSet, Layer, SubscriptionRef } from "effect";

import { DownloadError, downloadError, statusError } from "./downloadError";
import { Emitter } from "./emitter";
import { FontError, PlatformError, WasmError } from "./errors";
import { createFetchHttpSend } from "./fetchHttp";
import { createLimitedClock } from "./frameLimit";
import { openWebGL2 } from "./graphics";
import { createMotion } from "./motion";
import { setSubscriptionRefUnsafe } from "./retries";
import {
  connectedFromSnapshots,
  createCapabilityTracker,
  createContextWatcher,
  createTextInput,
  NO_AUDIO_INTERRUPTION,
  rumbleGamepad,
  sameViewport,
  snapshotGamepads,
  type TextInputBackend,
} from "./shared";
import { createSocket, createSocketSet, type SocketSink, type SocketTransport } from "./socket";
import {
  Platform,
  type DisplayMetrics,
  type LoadedImage,
  type PlatformApi,
  type PlatformWebGPU,
  type PointerInputEvent,
  type RawInputEvent,
  type SafeArea,
  type Viewport,
} from "./types";
import { createPointerCapture, webMotionSensors } from "./webInput";
import { webAudioStream } from "./webStream";

const log = logger("platform");

function browserSocket(
  url: string,
  protocols: readonly string[],
): (sink: SocketSink) => SocketTransport {
  return (sink) => {
    const socket = new WebSocket(url, [...protocols]);
    socket.binaryType = "arraybuffer";
    socket.onopen = () => sink.opened(socket.protocol);
    socket.onmessage = ({ data }: MessageEvent<ArrayBuffer | string>) => sink.message(data);
    // Browsers keep the cause to themselves; a close with 1006 follows and is ignored.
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

export interface WebPlatformOptions {
  /**
   * Element the canvas fills. It needs a size of its own and no padding.
   * For safe-area insets the page also needs `viewport-fit=cover` in its viewport meta tag.
   */
  readonly container: HTMLElement;
  /** Use this canvas instead of creating one. It is moved into the container if it is elsewhere. */
  readonly canvas?: HTMLCanvasElement;
  /** Suspend the game while this media query matches, even when the tab is visible. */
  readonly suspendWhen?: MediaQueryList;
  readonly inputEnabled?: () => boolean;
}

/** Keys whose browser default (scrolling, moving focus, quick find) would fight with a game. */
const CAPTURED_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Space",
  "Tab",
  "Backspace",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  "Slash",
  "Quote",
]);

const CTRL_SHORTCUT =
  /^(?:Key[ABCDEFGMPQRSTVWXZ]|Digit[0-9]|Arrow(?:Up|Down|Left|Right)|Space|Tab)$/;

/** They press what has the focus. If that is a text field, it opens and they write nothing. */
const PRESS_KEYS = new Set(["Enter", "NumpadEnter"]);

/** CSS px of one line, for browsers that count the wheel in lines. */
const WHEEL_LINE = 16;

const CANVAS_STYLE: Readonly<Record<string, string>> = {
  display: "block",
  width: "100%",
  height: "100%",
  outline: "none",
  // No browser panning, pinch zoom, double-tap zoom or pull-to-refresh starting on the canvas.
  "touch-action": "none",
  "overscroll-behavior": "none",
  // No long-press selection, callout menu or grey tap flash.
  "user-select": "none",
  "-webkit-user-select": "none",
  "-webkit-touch-callout": "none",
  "-webkit-tap-highlight-color": "transparent",
};

function isWebQuotaError(cause: unknown): boolean {
  if (cause instanceof DOMException) {
    return (
      cause.name === "QuotaExceededError" ||
      cause.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
      cause.code === 22 ||
      cause.code === 1014
    );
  }
  return cause instanceof Error && cause.name === "QuotaExceededError";
}

function isEditable(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
  );
}

/** Browsers give no reason. */
const noAnswer =
  (url: string) =>
  (cause: unknown): DownloadError =>
    downloadError("network", `[platform/web] GET ${url}: ${String(cause)}`, { cause });

const fetchOk = (url: string): Effect.Effect<Response, DownloadError> =>
  Effect.tryPromise({
    try: (signal) => fetch(url, { signal }),
    catch: noAnswer(url),
  }).pipe(
    Effect.flatMap((response) =>
      response.ok
        ? Effect.succeed(response)
        : Effect.fail(statusError(`[platform/web] GET ${url}`, response.status)),
    ),
  );

/** The connection can also break in the middle of a file. */
const fetchFile = <T>(
  url: string,
  read: (response: Response) => Promise<T>,
): Effect.Effect<T, DownloadError> =>
  fetchOk(url).pipe(
    Effect.flatMap((response) =>
      Effect.tryPromise({
        try: () => read(response),
        catch: noAnswer(url),
      }),
    ),
  );

async function decodeImage(url: string): Promise<LoadedImage> {
  const image = new Image();
  // Without CORS approval a cross-origin image cannot be uploaded to WebGL.
  image.crossOrigin = "anonymous";
  image.src = url;
  await image.decode();
  return { width: image.naturalWidth, height: image.naturalHeight, source: image };
}

const loadWebImage = Effect.fn("Platform.loadImage")(function* (url: string) {
  const direct = yield* Effect.exit(
    Effect.tryPromise({
      try: () => decodeImage(url),
      catch: (cause) => cause,
    }),
  );
  if (direct._tag === "Success") return direct.value;

  // Whether the network, the server or the file is at fault, only `fetch` tells.
  const blob = yield* fetchFile(url, (response) => response.blob());
  const own = URL.createObjectURL(blob);
  return yield* Effect.tryPromise({
    try: () => decodeImage(own),
    catch: (cause) =>
      new PlatformError({
        detail: `[platform/web] cannot read image ${url}`,
        cause,
      }),
  }).pipe(Effect.ensuring(Effect.sync(() => URL.revokeObjectURL(own))));
});

function probeWebGamepads(enabled: () => boolean): {
  readonly supported: boolean;
  readonly read: () => readonly (Gamepad | null)[];
} {
  if (typeof navigator === "undefined" || typeof navigator.getGamepads !== "function") {
    return { supported: false, read: () => [] };
  }
  try {
    if (enabled()) navigator.getGamepads();
    return {
      supported: true,
      read: () => {
        try {
          return enabled() ? (navigator.getGamepads() ?? []) : [];
        } catch {
          return [];
        }
      },
    };
  } catch {
    // An iframe without the "gamepad" permission or insecure context: same as unsupported.
    return { supported: false, read: () => [] };
  }
}

function detectInitialInputFlags(): { readonly hasKeyboard: boolean; readonly hasTouch: boolean } {
  const hasMatchMedia = typeof window !== "undefined" && typeof window.matchMedia === "function";
  const hasTouch =
    (typeof navigator !== "undefined" && (navigator.maxTouchPoints ?? 0) > 0) ||
    (typeof window !== "undefined" && "ontouchstart" in window) ||
    (hasMatchMedia && window.matchMedia("(pointer: coarse)").matches);
  const hasFinePointer = hasMatchMedia && window.matchMedia("(any-pointer: fine)").matches;
  return {
    hasTouch,
    hasKeyboard: !hasTouch || hasFinePointer,
  };
}

/** Safari's pinch; not in lib.dom. `scale` counts from the start of the pinch. */
interface GestureEvent extends MouseEvent {
  readonly scale: number;
}

const readKeyNames = Effect.fn("Platform.input.getKeyNames")(function* () {
  const { keyboard } = navigator as {
    readonly keyboard?: { getLayoutMap(): Promise<ReadonlyMap<string, string>> };
  };
  // Chromium only.
  if (!keyboard) return new Map<string, string>();
  return yield* Effect.promise(async () => {
    try {
      return new Map(await keyboard.getLayoutMap());
    } catch (error) {
      // A frame that may not know the layout: same as a browser that cannot tell.
      if (error instanceof DOMException) return new Map<string, string>();
      throw error;
    }
  });
});

/** Forwards keyboard and focus events of the page to `emit` until `signal` aborts, and pointer events once there is a canvas. */
function listenInput(
  emit: (event: RawInputEvent) => void,
  signal: AbortSignal,
  hidden: () => boolean,
  enabled: () => boolean,
) {
  const heldKeys = new Set<string>();
  const { keyboard } = navigator as {
    readonly keyboard?: { lock?(keys: string[]): Promise<void>; unlock?(): void };
  };
  if (keyboard?.lock) {
    const lock = keyboard.lock.bind(keyboard);
    let requested: Promise<void> | undefined;
    const unlock = () => {
      if (!requested) return;
      requested = undefined;
      keyboard.unlock?.();
    };
    const syncLock = () => {
      if (!document.fullscreenElement || !enabled()) return unlock();
      if (requested) return;
      const request = lock([
        "KeyW",
        "KeyA",
        "KeyS",
        "KeyD",
        "KeyR",
        "KeyT",
        "KeyN",
        "KeyC",
        "ControlLeft",
        "ControlRight",
        "Tab",
        "Escape",
      ]);
      requested = request;
      // A rejected request must not invalidate the lock from a later fullscreen session.
      void request.catch(() => {
        if (requested === request) requested = undefined;
      });
    };
    signal.addEventListener("abort", unlock, { once: true });
    document.addEventListener("fullscreenchange", syncLock, { signal });
    window.addEventListener("focus", syncLock, { signal });
    window.addEventListener(
      "blur",
      () => {
        if (!enabled()) unlock();
      },
      { signal },
    );
  }

  window.addEventListener(
    "keydown",
    (e) => {
      if (hidden() || !enabled() || isEditable(e.target)) return;
      if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && CTRL_SHORTCUT.test(e.code)) {
        e.preventDefault();
      }
      const captured = CAPTURED_KEYS.has(e.code) && !e.ctrlKey && !e.metaKey && !e.altKey;
      if (e.repeat || heldKeys.has(e.code)) {
        if (captured) e.preventDefault();
        return;
      }
      heldKeys.add(e.code);
      emit({ type: "keydown", code: e.code, key: e.key });
      // A text field that was opened just now gets this key from the browser.
      const opened = isEditable(document.activeElement);
      if (opened ? PRESS_KEYS.has(e.code) : captured) e.preventDefault();
    },
    { signal },
  );
  const release = (code: string) => {
    if (heldKeys.delete(code)) emit({ type: "keyup", code });
  };
  window.addEventListener(
    "keyup",
    (e) => {
      release(e.code);
      // macOS sends no keyup for keys let go while Command is down.
      if (e.code.startsWith("Meta")) for (const code of heldKeys) release(code);
    },
    { signal },
  );

  const blur = () => {
    heldKeys.clear();
    emit({ type: "blur" });
  };
  window.addEventListener("blur", blur, { signal });

  return {
    /** What is held now will not send its release. */
    blur,
    listenTo: (canvas: HTMLCanvasElement) => listenPointers(canvas, heldKeys, emit, signal),
  };
}

function canvasPointScale(
  canvas: Pick<HTMLElement, "clientWidth" | "clientHeight">,
  rect: Pick<DOMRectReadOnly, "width" | "height">,
): { readonly scaleX: number; readonly scaleY: number } {
  return {
    scaleX: rect.width > 0 && canvas.clientWidth > 0 ? canvas.clientWidth / rect.width : 1,
    scaleY: rect.height > 0 && canvas.clientHeight > 0 ? canvas.clientHeight / rect.height : 1,
  };
}

function listenPointers(
  canvas: HTMLCanvasElement,
  heldKeys: ReadonlySet<string>,
  emit: (event: RawInputEvent) => void,
  signal: AbortSignal,
): void {
  const pointer = (e: PointerEvent) => {
    // A held mouse can enter from the letterbox after hovering over the canvas.
    if (
      e.type === "pointermove" &&
      e.buttons !== 0 &&
      document.pointerLockElement !== canvas &&
      !canvas.hasPointerCapture(e.pointerId)
    )
      return;
    const rect = canvas.getBoundingClientRect();
    const { scaleX, scaleY } = canvasPointScale(canvas, rect);
    emit({
      type: e.type as PointerInputEvent["type"],
      id: e.pointerId,
      pointerType: e.pointerType === "touch" || e.pointerType === "pen" ? e.pointerType : "mouse",
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
      buttons: e.type === "pointercancel" ? 0 : e.buttons,
      ...(e.type === "pointermove" &&
        e.pointerType === "mouse" && {
          dx: e.movementX * scaleX,
          dy: e.movementY * scaleY,
        }),
    });
  };
  canvas.addEventListener(
    "pointerdown",
    (e) => {
      // Keeps moves and the release coming when the pointer leaves the canvas.
      if (document.pointerLockElement !== canvas) canvas.setPointerCapture(e.pointerId);
      pointer(e);
    },
    { signal },
  );
  for (const type of ["pointermove", "pointerup", "pointercancel"] as const) {
    canvas.addEventListener(type, pointer, { signal });
  }

  canvas.addEventListener(
    "wheel",
    (e) => {
      // The page would scroll, or zoom for a pinch on a trackpad.
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const { scaleX, scaleY } = canvasPointScale(canvas, rect);
      const x = (e.clientX - rect.left) * scaleX;
      const y = (e.clientY - rect.top) * scaleY;
      // Browsers report a pinch as a wheel with Control that nobody holds, 100 px for a factor of e.
      if (e.ctrlKey && !heldKeys.has("ControlLeft") && !heldKeys.has("ControlRight")) {
        emit({ type: "zoom", x, y, scale: Math.exp(-e.deltaY / 100) });
        return;
      }
      const unit =
        e.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? WHEEL_LINE
          : e.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? canvas.clientHeight || rect.height
            : 1;
      emit({
        type: "wheel",
        x,
        y,
        dx: e.deltaX * unit,
        dy: e.deltaY * unit,
      });
    },
    { signal, passive: false },
  );
  let touching = false;
  for (const type of ["touchstart", "touchend", "touchcancel"] as const) {
    canvas.addEventListener(type, (e) => void (touching = e.touches.length > 0), { signal });
  }
  let lastScale = 1;
  canvas.addEventListener("gesturestart", () => void (lastScale = 1), { signal });
  canvas.addEventListener(
    "gesturechange",
    (event) => {
      // Two fingers on the screen are two pointers already.
      if (touching) return;
      const { scale, clientX, clientY } = event as GestureEvent;
      const rect = canvas.getBoundingClientRect();
      const { scaleX, scaleY } = canvasPointScale(canvas, rect);
      emit({
        type: "zoom",
        x: (clientX - rect.left) * scaleX,
        y: (clientY - rect.top) * scaleY,
        scale: scale / lastScale,
      });
      lastScale = scale;
    },
    { signal },
  );
  // The side buttons go back and forward in the browser's history, the middle one starts autoscroll.
  for (const type of ["mousedown", "mouseup"] as const) {
    canvas.addEventListener(
      type,
      (e) => {
        if (e.button === 1 || e.button > 2) e.preventDefault();
      },
      { signal },
    );
  }

  const prevent = (e: Event) => e.preventDefault();
  // iOS Safari ignores parts of `touch-action`: it needs these for the long-press magnifier,
  // double-tap zoom, rubber-band scrolling and pinch (`gesture*`).
  for (const type of [
    "touchstart",
    "touchmove",
    "touchend",
    "gesturestart",
    "gesturechange",
    "contextmenu",
    "selectstart",
    "dragstart",
  ]) {
    canvas.addEventListener(type, prevent, { signal, passive: false });
  }
}

/** A field off to the side of the game that receives typing and IME composition. */
function webTextInput(
  container: HTMLElement,
  getCanvas: () => HTMLCanvasElement,
): TextInputBackend {
  return (options, emit, end) => {
    const field = document.createElement(options.multiline ? "textarea" : "input");
    field.value = options.value ?? "";
    if (options.maxLength !== undefined) field.maxLength = options.maxLength;
    field.enterKeyHint = options.confirmType ?? "done";
    field.autocomplete = "off";
    field.spellcheck = false;
    field.setAttribute("autocapitalize", "off");
    const canvas = getCanvas();
    const at = canvas.getBoundingClientRect();
    const { scaleX, scaleY } = canvasPointScale(canvas, at);
    const r = options.rect ?? { x: 0, y: 0, width: 1, height: 1 };
    // Invisible but laid out, so the IME window opens at the field. 16 px keeps iOS from zooming in.
    field.style.cssText =
      `position:fixed;left:${at.left + r.x / scaleX}px;top:${at.top + r.y / scaleY}px;` +
      `width:${r.width / scaleX}px;height:${r.height / scaleY}px;opacity:0;font-size:16px;` +
      "border:0;padding:0;margin:0;resize:none;pointer-events:none;caret-color:transparent";
    // Mount into viewport root (`fullscreenElement ?? document.body`) so CSS transforms on `container`
    // (such as Fit 16:9 scaling) do not create a containing block that double-offsets/scales `position:fixed`.
    (document.fullscreenElement ?? document.body ?? container).appendChild(field);
    // The union of both field types has no event map.
    const events: HTMLElement = field;

    const abort = new AbortController();
    const { signal } = abort;
    let start = field.value.length;
    let stop = start;
    const reportSelection = () => {
      const s = field.selectionStart ?? 0;
      const e = field.selectionEnd ?? s;
      if (s === start && e === stop) return;
      start = s;
      stop = e;
      emit({ type: "selection", start, end: stop });
    };
    events.addEventListener(
      "input",
      () => {
        emit({ type: "value", value: field.value });
        reportSelection();
      },
      { signal },
    );
    document.addEventListener(
      "selectionchange",
      () => document.activeElement === field && reportSelection(),
      { signal },
    );
    events.addEventListener(
      "compositionupdate",
      (e) => emit({ type: "composition", text: e.data }),
      { signal },
    );
    events.addEventListener("compositionend", () => emit({ type: "composition", text: "" }), {
      signal,
    });
    events.addEventListener(
      "keydown",
      (e) => {
        if (e.isComposing) return;
        if (e.key === "Escape") {
          e.preventDefault();
          end();
        } else if (e.key === "Enter" && (!options.multiline || e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          emit({ type: "confirm", value: field.value });
          end();
        }
      },
      { signal },
    );
    // Pressing the canvas would move focus off the field. The game decides whether a press closes it.
    container.addEventListener(
      "mousedown",
      (e) => {
        if (e.target === getCanvas()) e.preventDefault();
      },
      { signal },
    );
    // Tabbing away or a phone hiding its keyboard ends the session; the window losing focus does not.
    events.addEventListener("blur", () => document.hasFocus() && end(), { signal });

    field.focus({ preventScroll: true });
    field.setSelectionRange(start, stop);
    return () => {
      abort.abort();
      field.remove();
    };
  };
}

export function webPlatform(options: WebPlatformOptions): Layer.Layer<Platform> {
  return Layer.effect(
    Platform,
    Effect.gen(function* () {
      yield* Effect.annotateLogsScoped({ category: "platform" });
      const isHidden = () => document.hidden || !!options.suspendWhen?.matches;
      const hiddenRef = yield* SubscriptionRef.make(isHidden());
      const onlineRef = yield* SubscriptionRef.make(navigator.onLine);
      const runBg = yield* FiberSet.makeRuntime();

      const { container } = options;
      let canvas = options.canvas ?? document.createElement("canvas");
      for (const [name, value] of Object.entries(CANVAS_STYLE)) {
        canvas.style.setProperty(name, value);
      }
      if (canvas.parentElement !== container) container.appendChild(canvas);

      // `env(safe-area-inset-*)` is only readable through a computed style.
      const probe = document.createElement("div");
      probe.style.cssText =
        "position:fixed;visibility:hidden;pointer-events:none;" +
        "padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)";
      document.body.appendChild(probe);

      const abort = new AbortController();
      const { signal } = abort;
      const events = new Emitter<RawInputEvent>();
      const resized = new Emitter<Viewport>();
      const hides = new Emitter<void>();
      const shows = new Emitter<void>();
      const onlines = new Emitter<void>();
      window.addEventListener(
        "online",
        () => {
          setSubscriptionRefUnsafe(onlineRef, true);
          onlines.emit();
        },
        { signal },
      );
      window.addEventListener("offline", () => setSubscriptionRefUnsafe(onlineRef, false), {
        signal,
      });

      const enabled = options.inputEnabled ?? (() => true);
      const gamepadProbe = probeWebGamepads(enabled);
      const initialPads = gamepadProbe.supported ? snapshotGamepads(gamepadProbe.read()) : [];
      const capabilities = yield* createCapabilityTracker({
        ...detectInitialInputFlags(),
        gamepadApiSupported: gamepadProbe.supported,
        connectedGamepads: connectedFromSnapshots(initialPads),
      });
      const emit = (event: RawInputEvent) => {
        // The key listener admits presses and pairs their releases across focus changes.
        const key = event.type === "keydown" || event.type === "keyup";
        if (!key && event.type !== "blur" && (hiddenRef.value || !enabled())) return;
        capabilities.observeEvent(event);
        events.emit(event);
      };
      const pollGamepads = () => {
        if (!gamepadProbe.supported) return [];
        const pads = snapshotGamepads(gamepadProbe.read());
        capabilities.syncGamepads(pads);
        return pads;
      };
      window.addEventListener("gamepadconnected", pollGamepads, { signal });
      window.addEventListener("gamepaddisconnected", pollGamepads, { signal });
      let unloadGuards = 0;
      const beforeUnload = (event: BeforeUnloadEvent) => {
        event.preventDefault();
        event.returnValue = "";
      };
      const input = listenInput(emit, signal, isHidden, enabled);
      input.listenTo(canvas);
      const getCanvas = () => canvas;
      const pointerCapture = createPointerCapture(getCanvas, emit, signal);
      const motion = createMotion(webMotionSensors, emit);
      const visibilityChanged = () => {
        const hidden = isHidden();
        if (hidden === hiddenRef.value) return;
        if (hidden) {
          input.blur();
          motion.pause();
        } else {
          refresh();
          runBg(motion.resume());
        }
        setSubscriptionRefUnsafe(hiddenRef, hidden);
        (hidden ? hides : shows).emit();
      };

      /** The window's insets, reduced by how far the container is from each window edge. */
      const readSafeArea = (): SafeArea => {
        const css = getComputedStyle(probe);
        const rect = container.getBoundingClientRect();
        const inset = (padding: string, gap: number) =>
          Math.max(0, (parseFloat(padding) || 0) - Math.max(0, gap));
        return {
          top: inset(css.paddingTop, rect.top),
          right: inset(css.paddingRight, window.innerWidth - rect.right),
          bottom: inset(css.paddingBottom, window.innerHeight - rect.bottom),
          left: inset(css.paddingLeft, rect.left),
        };
      };
      const measure = (): Viewport => ({
        width: container.clientWidth,
        height: container.clientHeight,
        devicePixelRatio: window.devicePixelRatio,
        safeArea: readSafeArea(),
        occluded: [],
      });
      let viewport = measure();
      const refresh = () => {
        const next = measure();
        if (sameViewport(viewport, next)) return;
        viewport = next;
        resized.emit(viewport);
      };
      const observer = new ResizeObserver(refresh);
      observer.observe(container);
      document.addEventListener("visibilitychange", visibilityChanged, { signal });
      options.suspendWhen?.addEventListener("change", visibilityChanged, { signal });
      window.addEventListener("resize", refresh, { signal });
      document.addEventListener("fullscreenchange", refresh, { signal });
      const clock = createLimitedClock({
        now: () => performance.now(),
        request: (callback) => requestAnimationFrame(callback),
        cancel: (handle) => cancelAnimationFrame(handle),
      });
      // Flipping a phone by 180 degrees swaps the side insets without a resize, and iOS updates them a frame late.
      let flipFrame = 0;
      const onFlip = () => {
        clock.cancelFrame(flipFrame);
        flipFrame = clock.requestFrame(refresh, "platform.orientation");
      };
      window.addEventListener("orientationchange", onFlip, { signal });
      // Moving the window to a screen with another pixel ratio does not always resize it.
      const watchPixelRatio = () => {
        matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener(
          "change",
          () => {
            refresh();
            watchPixelRatio();
          },
          { once: true, signal },
        );
      };
      watchPixelRatio();
      const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
      const touchScreen = window.matchMedia("(pointer: coarse)");
      const tv = /smart-tv|smarttv|hbbtv|googletv|tizen|webos/i.test(navigator.userAgent);
      let display: DisplayMetrics | undefined;

      const contexts = createContextWatcher(clock);
      const fonts = new Set<FontFace>();
      let disposed = false;
      const textInput = createTextInput(webTextInput(container, getCanvas));
      let audioContext: AudioContext | undefined;
      const sockets = createSocketSet();
      const webGPU: Omit<PlatformWebGPU, "gpu"> = {
        createContext() {
          // Not in lib.dom for this name.
          const context = canvas.getContext("webgpu") as GPUCanvasContext | null;
          if (!context) throw new Error("[platform/web] the canvas gave no WebGPU context");
          return context;
        },
        replaceCanvas() {
          const fresh = canvas.cloneNode() as HTMLCanvasElement;
          canvas.replaceWith(fresh);
          canvas = fresh;
          input.listenTo(fresh);
          input.blur();
          return fresh;
        },
      };

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          disposed = true;
          abort.abort();
          motion.stop();
          observer.disconnect();
          clock.cancelFrame(flipFrame);
          contexts.dispose();
          capabilities.dispose();
          textInput.dispose();
          sockets.dispose();
          audioContext?.close().catch((error: unknown) => {
            log.error("the AudioContext did not close", { error });
          });
          for (const face of fonts) document.fonts.delete(face);
          for (const emitter of [events, resized, hides, shows, onlines]) emitter.clear();
          probe.remove();
          if (canvas !== options.canvas) canvas.remove();
        }),
      );

      const platform: PlatformApi = {
        name: "web",
        clock,
        hidden: hiddenRef,
        online: onlineRef,
        input: {
          ...(options.inputEnabled && { isEnabled: enabled }),
          onEvent: (listener) => events.on(listener),
          get touchPrimary() {
            return touchScreen.matches;
          },
          capabilities: capabilities.ref,
          getCapabilities: capabilities.get,
          onCapabilitiesChange: capabilities.onChange,
          getGamepads: pollGamepads,
          getViewport: () => viewport,
          rumble: (index, effect) =>
            gamepadProbe.supported ? rumbleGamepad(gamepadProbe.read(), index, effect) : undefined,
          getKeyNames: readKeyNames,
          capturePointer: pointerCapture.capture,
          releasePointer: pointerCapture.release,
          startMotion: motion.start,
          stopMotion: motion.stop,
        },
        storage: {
          listKeys: Effect.fn("Platform.storage.listKeys")(() =>
            Effect.try({
              try: () => {
                const keys: string[] = [];
                for (let i = 0; i < localStorage.length; i++) {
                  const key = localStorage.key(i);
                  if (key !== null) keys.push(key);
                }
                return keys;
              },
              catch: (cause) =>
                new PlatformError({
                  detail: `[platform/web] storage list keys: ${String(cause)}`,
                  reason: "io",
                  cause,
                }),
            }),
          ),
          get: Effect.fn("Platform.storage.get")((key: string) =>
            Effect.try({
              try: () => localStorage.getItem(key),
              catch: (cause) =>
                new PlatformError({
                  detail: `[platform/web] storage get "${key}": ${String(cause)}`,
                  reason: "io",
                  cause,
                }),
            }),
          ),
          set: Effect.fn("Platform.storage.set")((key: string, value: string) =>
            Effect.try({
              try: () => localStorage.setItem(key, value),
              catch: (cause) =>
                new PlatformError({
                  detail: `[platform/web] storage set "${key}": ${String(cause)}`,
                  reason: isWebQuotaError(cause) ? "quota" : "io",
                  cause,
                }),
            }),
          ),
          remove: Effect.fn("Platform.storage.remove")((key: string) =>
            Effect.try({
              try: () => localStorage.removeItem(key),
              catch: (cause) =>
                new PlatformError({
                  detail: `[platform/web] storage remove "${key}": ${String(cause)}`,
                  reason: "io",
                  cause,
                }),
            }),
          ),
        },
        lifecycle: {
          get hidden() {
            return hiddenRef.value;
          },
          onHide: (listener) => hides.on(listener),
          onShow: (listener) => shows.on(listener),
          preventUnload() {
            if (unloadGuards++ === 0)
              window.addEventListener("beforeunload", beforeUnload, { signal });
            let released = false;
            return () => {
              if (released) return;
              released = true;
              if (--unloadGuards === 0) window.removeEventListener("beforeunload", beforeUnload);
            };
          },
          onMemoryPressure: () => () => {},
        },
        textInput: { open: textInput.open },
        audioInterruption: NO_AUDIO_INTERRUPTION,
        connectSocket: (url, { protocols = [] } = {}) =>
          Effect.acquireRelease(
            Effect.sync(() => sockets.add(createSocket(url, browserSocket(url, protocols)))),
            (socket) => Effect.sync(() => socket.shutdown()),
          ),
        getAudioContext: () => (audioContext ??= new AudioContext()),
        createAudioStream: webAudioStream,
        getCanvas,
        get webGPU() {
          // Missing in old browsers and on pages without https.
          const gpu = navigator.gpu as GPU | undefined;
          return gpu && { gpu, ...webGPU };
        },
        createWebGL2: (attributes = {}) => openWebGL2("web", canvas, attributes, "device"),
        get languages() {
          return navigator.languages;
        },
        getDeviceTier: Effect.fn("Platform.getDeviceTier")(() =>
          Effect.succeed("unknown" as const),
        ),
        setFrameRate: (fps) => clock.setFrameRate(fps),
        getViewport: () => viewport,
        getDisplay: () => {
          const { width, height } = window.screen;
          const devicePixelRatio = window.devicePixelRatio;
          const reduced = reducedMotion.matches;
          const deviceClass = tv
            ? "tv"
            : !touchScreen.matches
              ? "desktop"
              : Math.min(width, height) >= 600
                ? "tablet"
                : "phone";
          if (
            display?.width === width &&
            display.height === height &&
            display.devicePixelRatio === devicePixelRatio &&
            display.reducedMotion === reduced &&
            display.deviceClass === deviceClass
          )
            return display;
          return (display = {
            width,
            height,
            devicePixelRatio,
            reducedMotion: reduced,
            deviceClass,
          });
        },
        onResize: (listener) => resized.on(listener),
        onOnline: (listener) => onlines.on(listener),
        watchContext: contexts.watch,
        createCanvas(width, height) {
          const offscreen = document.createElement("canvas");
          offscreen.width = width;
          offscreen.height = height;
          return offscreen;
        },
        loadFont: Effect.fn("Platform.loadFont")(function* (path, family, descriptors) {
          const buffer = yield* fetchFile(path, (response) => response.arrayBuffer());
          return yield* Effect.tryPromise({
            try: async () => {
              const face = new FontFace(
                family,
                buffer,
                // lib.dom lacks variationSettings.
                descriptors as FontFaceDescriptors,
              );
              await face.load();
              if (disposed) throw new Error("the platform was disposed while it loaded");
              document.fonts.add(face);
              fonts.add(face);
              return family;
            },
            catch: (cause) =>
              new FontError({
                path,
                detail: `[platform/web] cannot load font ${path}`,
                cause,
              }),
          });
        }),
        loadImage: loadWebImage,
        loadSubpackage: Effect.fn("Platform.loadSubpackage")(() => Effect.void),
        fetchBytes: Effect.fn("Platform.fetchBytes")(function* (url) {
          const buffer = yield* fetchFile(url, (response) => response.arrayBuffer());
          return new Uint8Array(buffer);
        }),
        fetchText: Effect.fn("Platform.fetchText")((url) =>
          fetchFile(url, (response) => response.text()),
        ),
        httpSend: createFetchHttpSend("[platform/web]"),
        loadWasm: Effect.fn("Platform.loadWasm")(function* (path, imports) {
          const response = yield* fetchOk(path);
          // Streaming compilation rejects any other MIME type, and some static hosts do not know .wasm.
          const streamable = response.headers.get("content-type") === "application/wasm";
          return yield* Effect.tryPromise({
            try: async () => {
              const { instance } = streamable
                ? await WebAssembly.instantiateStreaming(response, imports)
                : await WebAssembly.instantiate(await response.arrayBuffer(), imports);
              return instance;
            },
            catch: (cause) =>
              new WasmError({
                path,
                detail: `[platform/web] cannot instantiate ${path}: ${String(cause)}`,
                cause,
              }),
          });
        }),
      };

      return platform;
    }),
  );
}
