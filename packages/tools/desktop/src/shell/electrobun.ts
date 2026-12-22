import { dlopen, FFIType } from "bun:ffi";
import { homedir } from "node:os";
import { join } from "node:path";

import { setApplicationMenu } from "electrobun/main/app-menu";
import { BrowserWindow } from "electrobun/main/browser-window";
import {
  isSupported as isDockSupported,
  on as onDock,
  setMenu as setDockMenu,
  setProgress as setDockProgress,
} from "electrobun/main/dock";
import events from "electrobun/main/events";
import { Screen, type ApplicationMenuItemConfig } from "electrobun/main/native";
import {
  openFileDialog,
  paths,
  quit,
  showItemInFolder,
  showMessageBox,
} from "electrobun/main/utils";
import { Effect } from "effect";

import {
  bindElectrobunMenuEvents,
  bindElectrobunWindowBridge,
  loadMacWindowDragBridge,
  Native,
  normalizeElectrobunAccelerator,
  resolvePlatformTitleBarStyle,
  revealDirectoryOnPlatform,
  revealProjectPathOnPlatform,
  type DisplayWorkArea,
  type MacWindowDragBridge,
  type MenuItem,
  type NativeWindow,
  type WindowOptions,
} from "./native";

let macWindowAnimationsDisabled = false;

/**
 * Mitigates an Electrobun 2.0.8 + macOS AppKit thread-pool exhaustion bug (docs/plans/electrobun.md §14):
 * each `BrowserWindow` ordered front with default `NSWindow.animationBehavior` spawns an `_NSWindowTransformAnimation`
 * whose `-[NSAnimation _runBlocking]` blocks a `com.apple.root.user-interactive-qos` GCD worker thread indefinitely
 * whenever the macOS session is locked/display-asleep (and Electrobun also retains every closed `NSWindow` via
 * `WindowDelegate.window`). After 90 windows, libdispatch hits `Dispatch Thread Soft Limit: 90` and starves WebKit.
 * Disabling automatic window animations in the volatile in-memory `NSArgumentDomain` (never written to disk) prevents
 * AppKit from spawning `_NSWindowTransformAnimation` threads for every window in the process.
 */
function disableMacWindowAnimations(): void {
  if (macWindowAnimationsDisabled || process.platform !== "darwin") return;
  macWindowAnimationsDisabled = true;

  const objc = dlopen("/usr/lib/libobjc.A.dylib", {
    objc_getClass: { args: [FFIType.cstring], returns: FFIType.ptr },
    sel_registerName: { args: [FFIType.cstring], returns: FFIType.ptr },
  });
  const msg0 = dlopen("/usr/lib/libobjc.A.dylib", {
    objc_msgSend: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
  }).symbols.objc_msgSend;
  const msg1Ptr = dlopen("/usr/lib/libobjc.A.dylib", {
    objc_msgSend: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
  }).symbols.objc_msgSend;
  const msg1Str = dlopen("/usr/lib/libobjc.A.dylib", {
    objc_msgSend: { args: [FFIType.ptr, FFIType.ptr, FFIType.cstring], returns: FFIType.ptr },
  }).symbols.objc_msgSend;
  const msg1Bool = dlopen("/usr/lib/libobjc.A.dylib", {
    objc_msgSend: { args: [FFIType.ptr, FFIType.ptr, FFIType.bool], returns: FFIType.ptr },
  }).symbols.objc_msgSend;
  const msg2PtrVoid = dlopen("/usr/lib/libobjc.A.dylib", {
    objc_msgSend: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.void,
    },
  }).symbols.objc_msgSend;

  const cstr = (text: string) => new TextEncoder().encode(`${text}\0`);
  const cls = (name: string) => objc.symbols.objc_getClass(cstr(name));
  const sel = (name: string) => objc.symbols.sel_registerName(cstr(name));
  const nsString = (text: string) =>
    msg1Str(cls("NSString"), sel("stringWithUTF8String:"), cstr(text));

  const defaults = msg0(cls("NSUserDefaults"), sel("standardUserDefaults"));
  const domain = nsString("NSArgumentDomain");
  const existing = msg1Ptr(defaults, sel("volatileDomainForName:"), domain);
  const next = existing
    ? msg1Ptr(cls("NSMutableDictionary"), sel("dictionaryWithDictionary:"), existing)
    : msg0(cls("NSMutableDictionary"), sel("dictionary"));
  const key = nsString("NSAutomaticWindowAnimationsEnabled");
  const value = msg1Bool(cls("NSNumber"), sel("numberWithBool:"), false);
  msg2PtrVoid(next, sel("setObject:forKey:"), value, key);
  msg2PtrVoid(defaults, sel("setVolatileDomain:forName:"), next, domain);
}

function toMenuConfig(items: readonly MenuItem[]): Array<ApplicationMenuItemConfig> {
  return items.map((item): ApplicationMenuItemConfig => {
    if (item.type === "separator") return { type: "separator" };
    return {
      ...(item.label !== undefined && { label: item.label }),
      ...(item.action !== undefined && { action: item.action }),
      ...(item.role !== undefined && { role: item.role }),
      ...(item.accelerator !== undefined && {
        accelerator: normalizeElectrobunAccelerator(item.accelerator),
      }),
      ...(item.enabled !== undefined && { enabled: item.enabled }),
      ...(item.submenu !== undefined && { submenu: toMenuConfig(item.submenu) }),
    };
  });
}

export interface ElectrobunBindings {
  readonly platform?: NodeJS.Platform;
  readonly BrowserWindow?: typeof BrowserWindow;
  readonly events?: typeof events;
  readonly setApplicationMenu?: typeof setApplicationMenu;
  readonly isDockSupported?: typeof isDockSupported;
  readonly onDock?: typeof onDock;
  readonly setDockMenu?: typeof setDockMenu;
  readonly setDockProgress?: typeof setDockProgress;
  readonly Screen?: typeof Screen;
  readonly openFileDialog?: typeof openFileDialog;
  readonly paths?: typeof paths;
  readonly quit?: typeof quit;
  readonly showItemInFolder?: typeof showItemInFolder;
  readonly showMessageBox?: typeof showMessageBox;
  readonly loadMacWindowDragBridge?: () => MacWindowDragBridge | null;
  readonly disableMacWindowAnimations?: () => void;
}

export function assertValidButtonLabels(buttons: readonly string[]): void {
  for (const label of buttons) {
    if (label.includes(",")) {
      throw new Error(`Electrobun showMessageBox button label cannot contain commas: ${label}`);
    }
  }
}

const DEFAULT_WORK_AREA: DisplayWorkArea = { x: 0, y: 0, width: 1440, height: 900 };

/** Builds the `Native` adapter backed by Electrobun bindings (injectable for contract tests). */
export function createElectrobunNative(bindings: ElectrobunBindings = {}): Native["Service"] {
  const platform = bindings.platform ?? process.platform;
  const WindowCtor = bindings.BrowserWindow ?? BrowserWindow;
  const eventBus = bindings.events ?? events;
  const applyAppMenu = bindings.setApplicationMenu ?? setApplicationMenu;
  const dockSupported = bindings.isDockSupported ?? isDockSupported;
  const listenDock = bindings.onDock ?? onDock;
  const applyDockMenu = bindings.setDockMenu ?? setDockMenu;
  const applyDockProgress = bindings.setDockProgress ?? setDockProgress;
  const screenApi = bindings.Screen ?? Screen;
  const openDialog = bindings.openFileDialog ?? openFileDialog;
  const appPaths = bindings.paths ?? paths;
  const quitApp = bindings.quit ?? quit;
  const revealItem = bindings.showItemInFolder ?? showItemInFolder;
  const messageBox = bindings.showMessageBox ?? showMessageBox;
  const resolveDragBridge = bindings.loadMacWindowDragBridge ?? loadMacWindowDragBridge;
  const suppressAnimations = bindings.disableMacWindowAnimations ?? disableMacWindowAnimations;

  let macDragBridgeResolved = false;
  let cachedMacDragBridge: MacWindowDragBridge | null = null;
  const getMacWindowDragBridge = (): MacWindowDragBridge | null => {
    if (platform !== "darwin") return null;
    if (!macDragBridgeResolved) {
      macDragBridgeResolved = true;
      cachedMacDragBridge = resolveDragBridge();
    }
    return cachedMacDragBridge;
  };

  function createWindow({
    title,
    frame,
    locked,
    startup,
    rules,
    titleBarStyle,
    trafficLightOffset,
  }: WindowOptions): NativeWindow {
    if (platform === "darwin") suppressAnimations();
    const requestedStyle = titleBarStyle ?? "default";
    const dragBridge =
      platform === "darwin" && requestedStyle === "hiddenInset" ? getMacWindowDragBridge() : null;
    const effectiveTitleBarStyle = resolvePlatformTitleBarStyle(
      platform,
      requestedStyle,
      dragBridge !== null,
    );
    // AppKit can expose the empty WKWebView before the first local document arrives.
    const waitForDocument = platform === "darwin" && locked && startup !== "hidden";
    const window = new WindowCtor({
      title,
      frame,
      hidden: waitForDocument || startup === "hidden",
      url: null,
      sandbox: locked,
      allowedProtocols: { views: !locked, appData: false },
      navigationRules: JSON.stringify(rules),
      titleBarStyle: effectiveTitleBarStyle,
    });
    if (waitForDocument) {
      const navigation = `did-navigate-${window.webview.id}`;
      const reveal = () => {
        if (window.ptr && !window.isVisible()) window.show();
      };
      eventBus.once(navigation, reveal);
      eventBus.once(`close-${window.id}`, () => eventBus.off(navigation, reveal));
    }
    // Use absolute `setWindowButtonPosition(x, y)` instead of BrowserWindow's `trafficLightOffset`,
    // which Electrobun's native macOS wrapper adds on top of AppKit's default button origin.
    if (
      platform === "darwin" &&
      effectiveTitleBarStyle === "hiddenInset" &&
      trafficLightOffset !== undefined
    ) {
      window.setWindowButtonPosition(trafficLightOffset.x, trafficLightOffset.y);
    }
    return bindElectrobunWindowBridge(eventBus, window, window.webview, frame, {
      titleBarStyle: effectiveTitleBarStyle,
      canSetWindowButtonPosition: platform === "darwin" && effectiveTitleBarStyle === "hiddenInset",
      isAlive: () => Boolean(window.ptr),
      startWindowDrag: (dragOptions) => {
        if (dragBridge === null) return;
        const windowPtr = window.ptr;
        if (!windowPtr) return;
        const mouseDownTimestamp = dragOptions?.mouseDownTimestamp;
        const clickCount = dragOptions?.clickCount;
        if (
          dragBridge.startWindowMoveWithEvent !== undefined &&
          typeof mouseDownTimestamp === "number" &&
          Number.isFinite(mouseDownTimestamp) &&
          mouseDownTimestamp > 0 &&
          typeof clickCount === "number" &&
          Number.isInteger(clickCount) &&
          clickCount > 0 &&
          clickCount <= 0xffffffff
        ) {
          dragBridge.startWindowMoveWithEvent(windowPtr, mouseDownTimestamp, clickCount);
          return;
        }
        dragBridge.startWindowMove(windowPtr);
      },
      stopWindowDrag: () => {
        dragBridge?.stopWindowMove();
      },
    });
  }

  return Native.of({
    platform,
    createWindow,
    ask: ({ message, confirm, cancel }) =>
      Effect.sync(() => assertValidButtonLabels([confirm, cancel])).pipe(
        Effect.andThen(() =>
          Effect.promise(() =>
            messageBox({
              type: "warning",
              message,
              buttons: [confirm, cancel],
              defaultId: 0,
              cancelId: 1,
            }),
          ),
        ),
        Effect.map(({ response }) => response === 0),
      ),
    choose: ({ message, detail, buttons, defaultIndex = 0, cancelIndex = -1 }) =>
      Effect.sync(() => assertValidButtonLabels(buttons)).pipe(
        Effect.andThen(() =>
          Effect.promise(() =>
            messageBox({
              type: "warning",
              message,
              ...(detail !== undefined && { detail }),
              buttons: [...buttons],
              defaultId: defaultIndex,
              cancelId: cancelIndex,
            }),
          ),
        ),
        Effect.map(({ response }) => response),
      ),
    chooseDirectory: (startingFolder) =>
      Effect.promise(() =>
        openDialog({
          startingFolder:
            startingFolder !== undefined && startingFolder.length > 0 ? startingFolder : homedir(),
          canChooseFiles: false,
          canChooseDirectory: true,
          allowsMultipleSelection: false,
        }),
      ).pipe(
        Effect.map((selected) => {
          const first = selected[0];
          return typeof first === "string" && first.length > 0 ? first : null;
        }),
      ),
    revealInFolder: (canonicalDir) =>
      revealDirectoryOnPlatform(platform, canonicalDir, { showItemInFolder: revealItem }),
    revealProjectPathOnPlatform: (projectDir, relPath) =>
      revealProjectPathOnPlatform(platform, projectDir, relPath, { showItemInFolder: revealItem }),
    setApplicationMenu: (menu) => {
      applyAppMenu(toMenuConfig(menu));
    },
    setDockMenu: (menu) => {
      if (!dockSupported()) return;
      applyDockMenu(toMenuConfig(menu));
    },
    setDockProgress: (progress) => {
      if (!dockSupported()) return;
      if (progress === null) {
        applyDockProgress(null);
        return;
      }
      if (Number.isFinite(progress)) {
        applyDockProgress(Math.min(1, Math.max(0, progress)));
      }
    },
    onMenuAction: (listener) => bindElectrobunMenuEvents(eventBus, listenDock, listener),
    onReopen: (listener) => {
      eventBus.on("reopen", listener);
      return () => eventBus.off("reopen", listener);
    },
    displays: () => {
      const all = screenApi.getAllDisplays();
      return all.length > 0 ? all.map((display) => display.workArea) : [DEFAULT_WORK_AREA];
    },
    primaryDisplay: () => screenApi.getPrimaryDisplay()?.workArea ?? DEFAULT_WORK_AREA,
    configDir: () => join(appPaths.config, "takten-desktop"),
    onBeforeQuit: (listener) => {
      eventBus.on("before-quit", (event: { response?: { allow: boolean } }) => {
        if (!listener()) event.response = { allow: false };
      });
    },
    quit: quitApp,
  });
}

export const electrobun = createElectrobunNative();
