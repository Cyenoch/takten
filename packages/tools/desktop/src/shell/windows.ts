import { Deferred, Effect, Redacted, Result } from "effect";

import { decodeLockedPageHostMessage, type LockedPageHostMessage } from "../protocol";
import {
  Native,
  type Frame,
  type NativeWindow,
  type TitleBarStyle,
  type TrafficLightOffset,
} from "./native";

/** A service on this computer that a window shows, and what its page needs to talk to it. */
export interface Session {
  readonly origin: string;
  readonly token: Redacted.Redacted<string>;
}

export type WindowControlsMode = "native-left" | "custom-right" | "native-titlebar";

export interface WindowChromeState {
  readonly desktop: true;
  readonly platform: "darwin" | "win32" | "linux";
  readonly titleBarStyle: "default" | "hiddenInset";
  readonly windowControls: WindowControlsMode;
  readonly focused: boolean;
  readonly fullScreen: boolean;
  readonly maximized: boolean;
  readonly trafficLightInsetLeft: number;
}

const CHROME_STYLE_CSS = `[data-window-drag]{-webkit-app-region:drag;app-region:drag;}[data-window-no-drag],button,a,input,select,textarea,[role="button"],[role="tab"],[role="combobox"],[role="menuitem"],[contenteditable]:not([contenteditable="false"]){-webkit-app-region:no-drag;app-region:no-drag;}html[data-window-controls="native-titlebar"] [data-window-drag]{-webkit-app-region:no-drag;app-region:no-drag;}`;

function normalizeChromePlatform(platform: NodeJS.Platform): "darwin" | "win32" | "linux" {
  if (platform === "darwin") return "darwin";
  if (platform === "win32") return "win32";
  return "linux";
}

export const MACOS_TRAFFIC_LIGHT_X = 14;
export const MACOS_TRAFFIC_LIGHT_GROUP_HEIGHT = 14;
/**
 * Calibrated left clearance (`px`) right of the macOS green traffic-light button:
 * at `x = 14` with three 14px circles on 20px pitch (`14 + 54 = 68px` right edge),
 * `86px` guarantees `18px` breathing room before title/controls.
 */
export const MACOS_TRAFFIC_LIGHT_INSET_LEFT = 86;

/** Computes absolute macOS `(x, y)` `setWindowButtonPosition` coordinates centered inside `barHeight`. */
export function trafficLightOffsetForBarHeight(barHeight: number): TrafficLightOffset {
  const safeHeight = Number.isFinite(barHeight) ? barHeight : 36;
  const clamped = Math.min(80, Math.max(24, Math.round(safeHeight)));
  const y = Math.max(4, Math.round((clamped - MACOS_TRAFFIC_LIGHT_GROUP_HEIGHT) / 2));
  return { x: MACOS_TRAFFIC_LIGHT_X, y };
}

/** Computes the locked-page `WindowChromeState` from platform, effective titlebar style, and window flags. */
export function resolveWindowChromeState(input: {
  readonly platform: NodeJS.Platform;
  readonly titleBarStyle: TitleBarStyle;
  readonly focused: boolean;
  readonly fullScreen: boolean;
  readonly maximized: boolean;
}): WindowChromeState {
  const platform = normalizeChromePlatform(input.platform);
  const titleBarStyle: TitleBarStyle = platform === "linux" ? "default" : input.titleBarStyle;
  let windowControls: WindowControlsMode = "native-titlebar";
  if (titleBarStyle === "hiddenInset" && !input.fullScreen) {
    if (platform === "darwin") windowControls = "native-left";
    else if (platform === "win32") windowControls = "custom-right";
  }
  return {
    desktop: true,
    platform,
    titleBarStyle,
    windowControls,
    focused: input.focused,
    fullScreen: input.fullScreen,
    maximized: input.maximized,
    trafficLightInsetLeft: windowControls === "native-left" ? MACOS_TRAFFIC_LIGHT_INSET_LEFT : 0,
  };
}

function sameWindowChromeState(a: WindowChromeState, b: WindowChromeState): boolean {
  return (
    a.platform === b.platform &&
    a.titleBarStyle === b.titleBarStyle &&
    a.windowControls === b.windowControls &&
    a.focused === b.focused &&
    a.fullScreen === b.fullScreen &&
    a.maximized === b.maximized &&
    a.trafficLightInsetLeft === b.trafficLightInsetLeft
  );
}

function buildChromeUpdateScript(origin: string, chrome: WindowChromeState): string {
  const serialized = JSON.stringify(chrome);
  return `if (location.origin === ${JSON.stringify(origin)}) {
  globalThis.__taktenWindowChrome = ${serialized};
  if (typeof globalThis.CustomEvent === "function" && typeof globalThis.dispatchEvent === "function") {
    globalThis.dispatchEvent(new globalThis.CustomEvent("takten:window-chrome", { detail: globalThis.__taktenWindowChrome }));
  }
}`;
}

function buildChromeBootstrapSnippet(chrome?: WindowChromeState): string {
  if (chrome === undefined) return "";
  const serialized = JSON.stringify(chrome);
  return `
  globalThis.__taktenWindowChrome = ${serialized};
  if (typeof globalThis.CustomEvent === "function" && typeof globalThis.dispatchEvent === "function") {
    globalThis.dispatchEvent(new globalThis.CustomEvent("takten:window-chrome", { detail: globalThis.__taktenWindowChrome }));
  }
  if (typeof globalThis.__taktenWindowControl !== "function") {
    globalThis.__taktenWindowControl = (action) => {
      if (typeof globalThis.__electrobunSendToHost !== "function") return;
      if (action === "minimize") globalThis.__electrobunSendToHost({ _tag: "WindowMinimize" });
      else if (action === "toggleMaximize") globalThis.__electrobunSendToHost({ _tag: "WindowToggleMaximize" });
      else if (action === "close") globalThis.__electrobunSendToHost({ _tag: "WindowClose" });
    };
  }
  if (typeof document !== "undefined" && !document.getElementById("takten-window-chrome-style")) {
    const parent = document.head || document.documentElement;
    if (parent && typeof document.createElement === "function") {
      const style = document.createElement("style");
      style.id = "takten-window-chrome-style";
      style.textContent = ${JSON.stringify(CHROME_STYLE_CSS)};
      parent.appendChild(style);
    }
  }
  if (typeof document !== "undefined" && typeof document.addEventListener === "function" && !globalThis.__taktenWindowDragInstalled) {
    Object.defineProperty(globalThis, "__taktenWindowDragInstalled", { value: true, configurable: true });
    const INTERACTIVE_SELECTOR = 'button, a, input, select, textarea, [role="button"], [role="tab"], [role="combobox"], [role="menuitem"], [contenteditable]:not([contenteditable="false"])';
    const isWindowDragTarget = (target) => {
      let el = target && typeof target.getAttribute === "function"
        ? target
        : target && target.parentElement
          ? target.parentElement
          : null;
      while (el) {
        if (typeof el.hasAttribute === "function" && el.hasAttribute("data-window-no-drag")) return false;
        if (typeof el.matches === "function" && el.matches(INTERACTIVE_SELECTOR)) return false;
        if (typeof globalThis.getComputedStyle === "function") {
          try {
            const style = globalThis.getComputedStyle(el);
            const region = (style.getPropertyValue("-webkit-app-region") || style.getPropertyValue("app-region") || "").trim().toLowerCase();
            if (region === "no-drag") return false;
            if (region === "drag") return true;
          } catch {}
        }
        if (typeof el.hasAttribute === "function" && el.hasAttribute("data-window-drag")) return true;
        el = el.parentElement ?? null;
      }
      return false;
    };
    let dragging = false;
    document.addEventListener("mousedown", (event) => {
      dragging = false;
      if (event.button !== 0) return;
      const state = globalThis.__taktenWindowChrome;
      if (!state || state.titleBarStyle !== "hiddenInset" || state.fullScreen || state.platform !== "darwin") return;
      if (!isWindowDragTarget(event.target)) return;
      dragging = true;
      if (typeof globalThis.__electrobunSendToHost !== "function") return;
      const perf = globalThis.performance;
      const mouseDownTimestamp = perf && Number.isFinite(perf.timeOrigin) && Number.isFinite(event.timeStamp)
        ? perf.timeOrigin + event.timeStamp
        : undefined;
      const rawDetail = event.detail;
      const clickCount = Number.isInteger(rawDetail) && rawDetail >= 1 ? Math.min(8, rawDetail) : undefined;
      globalThis.__electrobunSendToHost({
        _tag: "StartWindowDrag",
        ...(mouseDownTimestamp !== undefined && mouseDownTimestamp >= 0 ? { mouseDownTimestamp } : {}),
        ...(clickCount !== undefined ? { clickCount } : {}),
      });
    });
    const stopDragging = () => {
      if (!dragging) return;
      dragging = false;
      if (typeof globalThis.__electrobunSendToHost === "function") {
        globalThis.__electrobunSendToHost({ _tag: "StopWindowDrag" });
      }
    };
    document.addEventListener("mouseup", (event) => {
      if (event.button === 0) stopDragging();
    });
    if (typeof globalThis.addEventListener === "function") {
      globalThis.addEventListener("blur", stopDragging);
    }
  }`;
}

/** The main frame may show `origin` and nothing else. `${origin}*` would also match longer ports and other hosts. */
export const rulesFor = (origin: string): string[] => ["^*", origin, `${origin}/*`];

/**
 * Gives the page its token and optionally installs the narrow in-page `CmdOrCtrl+Shift+O` -> `{ _tag: "OpenLauncher" }`
 * shortcut bridge (and optional `WindowChromeState` / drag / window control seams) after each load. Events can be
 * forged and may come late, so it is the check inside the script that keeps the token from a page of another origin.
 * The result stops it for good and forgets the token.
 */
export function handTokenOver(
  window: NativeWindow,
  session: Session,
  getChromeState?: () => WindowChromeState,
  options?: { readonly enableLauncherShortcut?: boolean },
): () => void {
  const enableLauncherShortcut = options?.enableLauncherShortcut !== false;
  let current: Session | undefined = session;
  const remove = window.onNavigated(() => {
    if (!current) return;
    const { origin, token } = current;
    const chromeSnippet = buildChromeBootstrapSnippet(getChromeState?.());
    const launcherShortcutSnippet = enableLauncherShortcut
      ? `
  if (typeof globalThis.addEventListener === "function" && !globalThis.__taktenLauncherShortcutInstalled) {
    Object.defineProperty(globalThis, "__taktenLauncherShortcutInstalled", { value: true, configurable: true });
    globalThis.addEventListener("keydown", (event) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        !event.altKey &&
        !event.repeat &&
        (event.code === "KeyO" || String(event.key ?? "").toLowerCase() === "o")
      ) {
        event.preventDefault();
        if (typeof globalThis.__electrobunSendToHost === "function") {
          globalThis.__electrobunSendToHost({ _tag: "OpenLauncher" });
        }
      }
    }, true);
  }`
      : "";
    window.runScript(`if (location.origin === ${JSON.stringify(origin)}) {
  const slot = (globalThis.engineToken ??= {});
  slot.value = ${JSON.stringify(Redacted.value(token))};
  slot.arrived?.(slot.value);${launcherShortcutSnippet}${chromeSnippet}
}`);
  });
  return () => {
    current = undefined;
    remove();
  };
}

const open = Effect.fnUntraced(function* (create: (native: Native["Service"]) => NativeWindow) {
  const native = yield* Native;
  const window = yield* Effect.acquireRelease(
    Effect.sync(() => create(native)),
    (window) => Effect.sync(() => window.close()),
  );
  const closed = yield* Deferred.make<void>();
  window.onClosed(() => Deferred.doneUnsafe(closed, Effect.void));
  return { window, closed: Deferred.await(closed), platform: native.platform };
});

/**
 * A window for pages that are not ours to trust: what a service on this computer serves, project code, user HTML. Such
 * a page reaches nothing but its own origin. It closes with its scope.
 */
export const lockedWindow = Effect.fn("lockedWindow")(function* (options: {
  readonly title: string;
  readonly frame: Frame;
  readonly session: Session;
  readonly titleBarStyle?: TitleBarStyle;
  readonly trafficLightOffset?: TrafficLightOffset;
  readonly enableLauncherShortcut?: boolean;
  readonly onPageHostMessage?: (message: LockedPageHostMessage) => void;
}) {
  const { title, frame } = options;
  let currentOrigin = options.session.origin;
  const { window, closed, platform } = yield* open((native) =>
    native.createWindow({
      title,
      frame,
      locked: true,
      rules: rulesFor(currentOrigin),
      ...(options.titleBarStyle !== undefined && { titleBarStyle: options.titleBarStyle }),
      ...(options.trafficLightOffset !== undefined && {
        trafficLightOffset: options.trafficLightOffset,
      }),
    }),
  );

  let active = true;
  let hasNavigated = false;
  let focused = true;
  let chromeState = resolveWindowChromeState({
    platform,
    titleBarStyle: window.titleBarStyle,
    focused,
    fullScreen: window.isFullScreen(),
    maximized: window.isMaximized(),
  });

  const syncChromeState = () => {
    const nextState = resolveWindowChromeState({
      platform,
      titleBarStyle: window.titleBarStyle,
      focused,
      fullScreen: window.isFullScreen(),
      maximized: window.isMaximized(),
    });
    if (sameWindowChromeState(chromeState, nextState)) return;
    chromeState = nextState;
    if (active && hasNavigated) {
      window.runScript(buildChromeUpdateScript(currentOrigin, chromeState));
    }
  };

  const attachTokenHandoff = (session: Session) =>
    handTokenOver(
      window,
      session,
      () => {
        hasNavigated = true;
        chromeState = resolveWindowChromeState({
          platform,
          titleBarStyle: window.titleBarStyle,
          focused,
          fullScreen: window.isFullScreen(),
          maximized: window.isMaximized(),
        });
        return chromeState;
      },
      { enableLauncherShortcut: options.enableLauncherShortcut !== false },
    );

  let stopToken = attachTokenHandoff(options.session);

  const stopFocus = window.on("focus", () => {
    focused = true;
    syncChromeState();
  });
  const stopBlur = window.on("blur", () => {
    focused = false;
    syncChromeState();
  });
  const stopResize = window.on("resize", () => {
    syncChromeState();
  });

  const stopHostMessage = window.onHostMessage((raw) => {
    if (!active) return;
    const decoded = decodeLockedPageHostMessage(raw);
    if (Result.isFailure(decoded)) return;
    const msg = decoded.success;
    switch (msg._tag) {
      case "StartWindowDrag":
        if (window.titleBarStyle === "hiddenInset" && focused && !window.isFullScreen()) {
          window.startWindowDrag({
            ...(msg.mouseDownTimestamp !== undefined && {
              mouseDownTimestamp: msg.mouseDownTimestamp,
            }),
            ...(msg.clickCount !== undefined && { clickCount: msg.clickCount }),
          });
        }
        return;
      case "StopWindowDrag":
        if (window.titleBarStyle === "hiddenInset") {
          window.stopWindowDrag();
        }
        return;
      case "WindowMinimize":
        window.minimize();
        return;
      case "WindowToggleMaximize":
        if (!window.isFullScreen()) {
          if (window.isMaximized()) window.unmaximize();
          else window.maximize();
          syncChromeState();
        }
        return;
      case "WindowClose":
        window.requestClose();
        return;
      case "OpenLauncher":
        options.onPageHostMessage?.(msg);
        return;
    }
  });

  const stop = () => {
    active = false;
    stopToken();
    stopFocus();
    stopBlur();
    stopResize();
    stopHostMessage();
  };
  window.onClosed(stop);
  yield* Effect.addFinalizer(() => Effect.sync(stop));
  window.load(`${currentOrigin}/`);
  return {
    closed,
    frame: () => window.frame(),
    setTitle: (nextTitle: string) => window.setTitle(nextTitle),
    runOriginScript: (body: string) => {
      if (!active) return;
      window.runScript(`if (location.origin === ${JSON.stringify(currentOrigin)}) {\n${body}\n}`);
    },
    focus: () => window.focus(),
    requestClose: () => window.requestClose(),
    close: () => window.close(),
    isFullScreen: () => window.isFullScreen(),
    isMaximized: () => window.isMaximized(),
    setWindowButtonPosition: (x: number, y: number) => window.setWindowButtonPosition(x, y),
    setPageZoom: (zoomLevel: number) => window.setPageZoom(zoomLevel),
    getPageZoom: () => window.getPageZoom(),
    onWillClose: (listener: () => boolean) => window.onWillClose(listener),
    onFocused: (listener: () => void) => window.onFocused(listener),
    onBlurred: (listener: () => void) => window.on("blur", listener),
    onResize: (listener: () => void) => window.on("resize", listener),
    /** Replaces the active session origin in place while preserving window focus, chrome state, and listeners. */
    transition: (nextSession: Session) => {
      if (!active) return;
      stopToken();
      hasNavigated = false;
      currentOrigin = nextSession.origin;
      stopToken = attachTokenHandoff(nextSession);
      window.setRules(rulesFor(currentOrigin));
      window.load(`${currentOrigin}/`);
    },
    /** For when the service is gone, at once: whoever listens on its port next must get neither token nor page. */
    unload: () => {
      stop();
      window.setRules(["^*", "about:blank"]);
      window.load("about:blank");
    },
  };
});

/** The window of a desktop game, for the page packaged with it. It closes with its scope. */
export const bundledWindow = Effect.fn("bundledWindow")(function* (options: {
  readonly title: string;
  readonly frame: Frame;
}) {
  const { window, closed } = yield* open((native) =>
    native.createWindow({ ...options, locked: false, rules: ["^*", "views://game/*"] }),
  );
  window.load("views://game/index.html");
  return { closed };
});
