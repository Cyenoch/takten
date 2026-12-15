import { useSyncExternalStore } from "react";

export type WindowControlsMode = "native-left" | "custom-right" | "native-titlebar";
export type WindowControlAction = "minimize" | "toggleMaximize" | "close";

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

export interface WebWindowChromeState {
  readonly desktop: false;
  readonly platform: null;
  readonly titleBarStyle: "default";
  readonly windowControls: "native-titlebar";
  readonly focused: true;
  readonly fullScreen: false;
  readonly maximized: false;
  readonly trafficLightInsetLeft: 0;
}

export type EffectiveWindowChromeState = WindowChromeState | WebWindowChromeState;

export const WINDOW_CHROME_EVENT = "takten:window-chrome";

export const WEB_WINDOW_CHROME: WebWindowChromeState = {
  desktop: false,
  platform: null,
  titleBarStyle: "default",
  windowControls: "native-titlebar",
  focused: true,
  fullScreen: false,
  maximized: false,
  trafficLightInsetLeft: 0,
};

interface WindowChromeGlobals {
  __taktenWindowChrome?: WindowChromeState;
  __taktenWindowControl?: (action: WindowControlAction) => void;
}

let cachedChrome: EffectiveWindowChromeState = WEB_WINDOW_CHROME;

function isSameChromeState(a: EffectiveWindowChromeState, b: EffectiveWindowChromeState): boolean {
  return (
    a.desktop === b.desktop &&
    a.platform === b.platform &&
    a.titleBarStyle === b.titleBarStyle &&
    a.windowControls === b.windowControls &&
    a.focused === b.focused &&
    a.fullScreen === b.fullScreen &&
    a.maximized === b.maximized &&
    a.trafficLightInsetLeft === b.trafficLightInsetLeft
  );
}

function normalizeWindowChrome(raw: unknown): EffectiveWindowChromeState {
  if (typeof raw !== "object" || raw === null) return WEB_WINDOW_CHROME;
  const candidate = raw as Partial<WindowChromeState>;
  if (candidate.desktop !== true) return WEB_WINDOW_CHROME;
  if (
    candidate.platform !== "darwin" &&
    candidate.platform !== "win32" &&
    candidate.platform !== "linux"
  ) {
    return WEB_WINDOW_CHROME;
  }
  const titleBarStyle = candidate.titleBarStyle === "hiddenInset" ? "hiddenInset" : "default";
  const windowControls: WindowControlsMode =
    candidate.windowControls === "native-left" ||
    candidate.windowControls === "custom-right" ||
    candidate.windowControls === "native-titlebar"
      ? candidate.windowControls
      : "native-titlebar";
  const fullScreen = Boolean(candidate.fullScreen);
  const inset =
    typeof candidate.trafficLightInsetLeft === "number" &&
    Number.isFinite(candidate.trafficLightInsetLeft) &&
    candidate.trafficLightInsetLeft >= 0
      ? candidate.trafficLightInsetLeft
      : 0;
  return {
    desktop: true,
    platform: candidate.platform,
    titleBarStyle,
    windowControls,
    focused: candidate.focused !== false,
    fullScreen,
    maximized: Boolean(candidate.maximized),
    trafficLightInsetLeft: fullScreen ? 0 : inset,
  };
}

/** Reads the desktop shell chrome state or returns Web-safe defaults when running in a browser. */
export function readWindowChrome(): EffectiveWindowChromeState {
  const raw = (globalThis as WindowChromeGlobals).__taktenWindowChrome;
  const next = normalizeWindowChrome(raw);
  if (isSameChromeState(cachedChrome, next)) {
    return cachedChrome;
  }
  cachedChrome = next;
  return cachedChrome;
}

/** Subscribes to `"takten:window-chrome"` updates emitted by the desktop shell. */
export function subscribeWindowChrome(listener: () => void): () => void {
  const target =
    typeof window !== "undefined" && typeof window.addEventListener === "function"
      ? window
      : typeof globalThis.addEventListener === "function"
        ? globalThis
        : null;
  if (!target) return () => {};
  target.addEventListener(WINDOW_CHROME_EVENT, listener);
  return () => {
    target.removeEventListener(WINDOW_CHROME_EVENT, listener);
  };
}

/** React hook returning live window chrome state (Web-safe defaults outside the desktop shell). */
export function useWindowChrome(): EffectiveWindowChromeState {
  return useSyncExternalStore(subscribeWindowChrome, readWindowChrome, readWindowChrome);
}

/** Triggers a native window control action when running inside the desktop shell (no-op in Web mode). */
export function triggerWindowControl(action: WindowControlAction): boolean {
  const control = (globalThis as WindowChromeGlobals).__taktenWindowControl;
  if (typeof control !== "function") return false;
  control(action);
  return true;
}
