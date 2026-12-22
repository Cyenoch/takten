import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTest } from "@takten/core/testing";
import { Effect, Layer, Redacted } from "effect";

import {
  bindElectrobunWindowBridge,
  hasForbiddenResolvedRevealSubpath,
  loadMacWindowDragBridge,
  Native,
  resolvePlatformTitleBarStyle,
  validateRevealProjectPath,
  type ElectrobunEventBus,
} from "./native";
import { fakeNative, type FakeWindow } from "./testing/fakeNative";
import {
  bundledWindow,
  lockedWindow,
  trafficLightOffsetForBarHeight,
  type WindowChromeState,
} from "./windows";

const origin = "http://localhost:4310";
const secret = "token-0123456789abcdef";
const session = { origin, token: Redacted.make(secret) };
const frame = { width: 800, height: 600 };

/** Opens a locked window, uses it while its scope is open, and gives what the system saw of it. */
const opened = async (
  use: (shown: FakeWindow, window: Effect.Success<ReturnType<typeof lockedWindow>>) => void,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly macDragAvailable?: boolean;
    readonly titleBarStyle?: "default" | "hiddenInset";
    readonly trafficLightOffset?: { readonly x: number; readonly y: number };
  } = {},
) => {
  const shell = fakeNative({
    ...(options.platform !== undefined && { platform: options.platform }),
    ...(options.macDragAvailable !== undefined && { macDragAvailable: options.macDragAvailable }),
  });
  await runTest(
    Effect.gen(function* () {
      const window = yield* lockedWindow({
        title: "Editor",
        frame,
        session,
        ...(options.titleBarStyle !== undefined && { titleBarStyle: options.titleBarStyle }),
        ...(options.trafficLightOffset !== undefined && {
          trafficLightOffset: options.trafficLightOffset,
        }),
      });
      use(shell.windows[0]!, window);
    }),
    Layer.succeed(Native, shell.native),
  );
  return shell.windows[0]!;
};
const twoLoads = (shown: FakeWindow) => {
  shown.navigate();
  shown.navigate();
};

/** Runs a script as a page of `at` would, where `page` is its `globalThis`. */
const runAt = (at: string, page: object, script: string) =>
  new Function("location", "globalThis", script)({ origin: at }, page);

test("a locked window shows its own origin only, and has its rules before it loads anything", async () => {
  const shown = await opened(() => {});
  expect(shown.options).toMatchObject({
    locked: true,
    rules: ["^*", "http://localhost:4310", "http://localhost:4310/*"],
  });
  expect(shown.calls).toEqual(["load http://localhost:4310/"]);
});

test("the page gets its token whether it asks before or after it arrives, and again after a reload", async () => {
  const [first, second] = (await opened(twoLoads)).scripts();
  const late: { engineToken?: { value?: string } } = {};
  runAt(origin, late, first!);
  expect(late.engineToken?.value).toBe(secret);
  const arrived: string[] = [];
  runAt(origin, { engineToken: { arrived: (value: string) => arrived.push(value) } }, second!);
  expect(arrived).toEqual([secret]);
});

test("a page of another origin gets nothing, whatever event led to the script", async () => {
  const [script] = (await opened(twoLoads)).scripts();
  expect(script).toContain(secret);
  for (const other of ["http://localhost:43101", "http://127.0.0.1:4310", "null"]) {
    const page = {};
    runAt(other, page, script!);
    expect(page).toEqual({});
  }
});

test("after its service is gone, a window blocks the address, then leaves it, and hands out no token", async () => {
  const shown = await opened((shown, window) => {
    window.unload();
    shown.navigate();
    expect(shown.navigated.size).toBe(0);
  });
  expect(shown.calls.slice(-2)).toEqual(["rules ^* about:blank", "load about:blank"]);
  expect(shown.scripts()).toEqual([]);
});

test("a window closes with its scope and stops listening", async () => {
  const shown = await opened((shown) => {
    expect([shown.isOpen, shown.navigated.size]).toEqual([true, 1]);
  });
  expect([shown.isOpen, shown.navigated.size]).toEqual([false, 0]);
});

test("a game window shows packaged pages only and gets no token", async () => {
  const shell = fakeNative();
  await runTest(bundledWindow({ title: "Game", frame }), Layer.succeed(Native, shell.native));
  const [shown] = shell.windows;
  expect(shown!.options).toMatchObject({ locked: false, rules: ["^*", "views://game/*"] });
  shown!.navigate();
  expect(shown!.calls).toEqual(["load views://game/index.html"]);
});

test("lockedWindow injects WindowChromeState and __taktenWindowControl per platform (darwin, win32, linux, drag fallback)", async () => {
  const darwinShown = await opened((shown) => shown.navigate(), {
    platform: "darwin",
    titleBarStyle: "hiddenInset",
    trafficLightOffset: { x: 12, y: 13 },
  });
  const darwinEvents: WindowChromeState[] = [];
  const darwinPage: {
    __taktenWindowChrome?: WindowChromeState;
    __taktenWindowControl?: (action: "minimize" | "toggleMaximize" | "close") => void;
    CustomEvent?: typeof CustomEvent;
    dispatchEvent?: (event: { detail: WindowChromeState }) => void;
  } = {
    CustomEvent: class {
      constructor(
        public readonly type: string,
        public readonly init?: { detail: WindowChromeState },
      ) {}
      get detail() {
        return this.init!.detail;
      }
    } as unknown as typeof CustomEvent,
    dispatchEvent: (event) => darwinEvents.push(event.detail),
  };
  runAt(origin, darwinPage, darwinShown.scripts()[0]!);
  expect(darwinPage.__taktenWindowChrome).toEqual({
    desktop: true,
    platform: "darwin",
    titleBarStyle: "hiddenInset",
    windowControls: "native-left",
    focused: true,
    fullScreen: false,
    maximized: false,
    trafficLightInsetLeft: 86,
  });
  expect(darwinEvents).toEqual([darwinPage.__taktenWindowChrome!]);
  expect(typeof darwinPage.__taktenWindowControl).toBe("function");

  // Other origins receive nothing even when hiddenInset chrome is enabled.
  const evilPage = {};
  runAt("http://localhost:43101", evilPage, darwinShown.scripts()[0]!);
  expect(evilPage).toEqual({});

  // Windows hiddenInset exposes custom-right with 0 trafficLightInsetLeft.
  const winShown = await opened((shown) => shown.navigate(), {
    platform: "win32",
    titleBarStyle: "hiddenInset",
  });
  const winPage: { __taktenWindowChrome?: WindowChromeState } = {};
  runAt(origin, winPage, winShown.scripts()[0]!);
  expect(winPage.__taktenWindowChrome).toEqual({
    desktop: true,
    platform: "win32",
    titleBarStyle: "hiddenInset",
    windowControls: "custom-right",
    focused: true,
    fullScreen: false,
    maximized: false,
    trafficLightInsetLeft: 0,
  });

  // Linux forces native-titlebar ("default") even if hiddenInset is requested.
  const linuxShown = await opened((shown) => shown.navigate(), {
    platform: "linux",
    titleBarStyle: "hiddenInset",
  });
  const linuxPage: { __taktenWindowChrome?: WindowChromeState } = {};
  runAt(origin, linuxPage, linuxShown.scripts()[0]!);
  expect(linuxPage.__taktenWindowChrome).toEqual({
    desktop: true,
    platform: "linux",
    titleBarStyle: "default",
    windowControls: "native-titlebar",
    focused: true,
    fullScreen: false,
    maximized: false,
    trafficLightInsetLeft: 0,
  });

  // macOS drag-symbol unavailability gracefully falls back to default native-titlebar.
  const fallbackShown = await opened((shown) => shown.navigate(), {
    platform: "darwin",
    macDragAvailable: false,
    titleBarStyle: "hiddenInset",
  });
  const fallbackPage: { __taktenWindowChrome?: WindowChromeState } = {};
  runAt(origin, fallbackPage, fallbackShown.scripts()[0]!);
  expect(fallbackPage.__taktenWindowChrome).toEqual({
    desktop: true,
    platform: "darwin",
    titleBarStyle: "default",
    windowControls: "native-titlebar",
    focused: true,
    fullScreen: false,
    maximized: false,
    trafficLightInsetLeft: 0,
  });
});

test("StartWindowDrag is refused when unfocused, in fullScreen, or on default titleBarStyle", async () => {
  await opened(
    (shown) => {
      shown.navigate();

      // Focused + non-fullscreen hiddenInset allows drag and forwards gesture metadata.
      shown.emitHostMessage({
        _tag: "StartWindowDrag",
        mouseDownTimestamp: 420.5,
        clickCount: 2,
      });
      expect(shown.dragCalls).toEqual([{ mouseDownTimestamp: 420.5, clickCount: 2 }]);

      // Unfocused refuses StartWindowDrag.
      shown.simulateBlur();
      shown.emitHostMessage({ _tag: "StartWindowDrag", mouseDownTimestamp: 500, clickCount: 1 });
      expect(shown.dragCalls).toHaveLength(1);

      // Re-focusing permits drag again, while entering fullScreen refuses it.
      shown.simulateFocus();
      shown.setFullScreen(true);
      shown.emitHostMessage({ _tag: "StartWindowDrag", mouseDownTimestamp: 600, clickCount: 1 });
      expect(shown.dragCalls).toHaveLength(1);

      // Exiting fullScreen restores drag; StopWindowDrag forwards stopWindowDrag.
      shown.setFullScreen(false);
      shown.emitHostMessage({ _tag: "StartWindowDrag", mouseDownTimestamp: 700, clickCount: 1 });
      shown.emitHostMessage({ _tag: "StopWindowDrag" });
      expect(shown.dragCalls).toHaveLength(2);
      expect(shown.calls).toContain("stopWindowDrag");
    },
    { platform: "darwin", titleBarStyle: "hiddenInset" },
  );

  // Default titleBarStyle (e.g., drag-symbol fallback) refuses StartWindowDrag / StopWindowDrag.
  await opened(
    (shown) => {
      shown.navigate();
      shown.emitHostMessage({ _tag: "StartWindowDrag", mouseDownTimestamp: 100, clickCount: 1 });
      shown.emitHostMessage({ _tag: "StopWindowDrag" });
      expect(shown.dragCalls).toHaveLength(0);
      expect(shown.calls).not.toContain("stopWindowDrag");
    },
    { platform: "darwin", macDragAvailable: false, titleBarStyle: "hiddenInset" },
  );
});

test("WindowClose calls requestClose() (honoring will-close cancel), never raw close()", async () => {
  await opened(
    (shown, window) => {
      shown.navigate();
      let allowClose = false;
      window.onWillClose(() => allowClose);

      const page: {
        __taktenWindowControl?: (action: "minimize" | "toggleMaximize" | "close") => void;
      } = {
        __electrobunSendToHost: (msg: unknown) => shown.emitHostMessage(msg),
      } as never;
      runAt(origin, page, shown.scripts()[0]!);

      // First close attempt is blocked by onWillClose.
      page.__taktenWindowControl!("close");
      expect(shown.isOpen).toBe(true);
      expect(shown.requestCloseCalls).toBe(1);
      expect(shown.closeCalls).toBe(0);

      // Once onWillClose approves, requestClose closes cleanly.
      allowClose = true;
      page.__taktenWindowControl!("close");
      expect(shown.isOpen).toBe(false);
      expect(shown.requestCloseCalls).toBe(2);
      expect(shown.closeCalls).toBe(1);
    },
    { platform: "win32", titleBarStyle: "hiddenInset" },
  );
});

test("resize/focus/blur diff fullScreen + maximized and WindowMinimize / WindowToggleMaximize sync chrome state", async () => {
  await opened(
    (shown) => {
      shown.navigate();
      const page: {
        __taktenWindowChrome?: WindowChromeState;
        __taktenWindowControl?: (action: "minimize" | "toggleMaximize" | "close") => void;
        __electrobunSendToHost?: (msg: unknown) => void;
      } = {
        __electrobunSendToHost: (msg: unknown) => shown.emitHostMessage(msg),
      };
      const applyLatest = () => {
        const latest = shown.scripts().at(-1)!;
        runAt(origin, page, latest);
      };
      applyLatest();
      const countAfterLoad = shown.scripts().length;

      // No-op resize emits ZERO redundant scripts.
      shown.simulateResize();
      expect(shown.scripts()).toHaveLength(countAfterLoad);

      // Toggle maximize -> maximized: true, toggle again -> maximized: false.
      page.__taktenWindowControl!("toggleMaximize");
      applyLatest();
      expect(page.__taktenWindowChrome?.maximized).toBe(true);
      expect(shown.isMaximized()).toBe(true);

      page.__taktenWindowControl!("toggleMaximize");
      applyLatest();
      expect(page.__taktenWindowChrome?.maximized).toBe(false);
      expect(shown.isMaximized()).toBe(false);

      // FullScreen on Windows collapses custom-right -> native-titlebar, then restores on exit.
      shown.setFullScreen(true);
      applyLatest();
      expect(page.__taktenWindowChrome?.fullScreen).toBe(true);
      expect(page.__taktenWindowChrome?.windowControls).toBe("native-titlebar");
      expect(page.__taktenWindowChrome?.trafficLightInsetLeft).toBe(0);

      // WindowToggleMaximize is ignored while fullScreen.
      page.__taktenWindowControl!("toggleMaximize");
      expect(shown.isMaximized()).toBe(false);

      shown.setFullScreen(false);
      applyLatest();
      expect(page.__taktenWindowChrome?.fullScreen).toBe(false);
      expect(page.__taktenWindowChrome?.windowControls).toBe("custom-right");

      // Minimize blurs and updates focused: false.
      page.__taktenWindowControl!("minimize");
      applyLatest();
      expect(shown.isMinimized()).toBe(true);
      expect(page.__taktenWindowChrome?.focused).toBe(false);
    },
    { platform: "win32", titleBarStyle: "hiddenInset" },
  );
});

test("injected sandbox drag listener honors data-window-drag, data-window-no-drag, and interactive elements", async () => {
  const shown = await opened((s) => s.navigate(), {
    platform: "darwin",
    titleBarStyle: "hiddenInset",
  });

  const sent: unknown[] = [];
  const docListeners = new Map<string, Array<(ev: unknown) => void>>();
  const winListeners = new Map<string, Array<(ev: unknown) => void>>();

  const makeEl = (tag: string, attrs: Record<string, string> = {}, parent: unknown = null) => ({
    tagName: tag.toUpperCase(),
    parentElement: parent,
    hasAttribute: (name: string) => Object.prototype.hasOwnProperty.call(attrs, name),
    getAttribute: (name: string) =>
      Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null,
    matches: (selector: string) => {
      const t = tag.toLowerCase();
      if (["button", "a", "input", "select", "textarea"].includes(t)) return true;
      if (attrs.role && ["button", "tab", "combobox", "menuitem"].includes(attrs.role)) return true;
      if (
        attrs.contenteditable !== undefined &&
        attrs.contenteditable !== "false" &&
        selector.includes("contenteditable")
      ) {
        return true;
      }
      return false;
    },
  });

  const pageEnv: Record<string, unknown> = {
    __electrobunSendToHost: (msg: unknown) => sent.push(msg),
    performance: { timeOrigin: 1_000_000 },
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    document: {
      head: { appendChild: () => {} },
      getElementById: () => null,
      createElement: () => ({ id: "", textContent: "" }),
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        const list = docListeners.get(type) ?? [];
        list.push(fn);
        docListeners.set(type, list);
      },
    },
  };

  new Function("location", "globalThis", "document", shown.scripts()[0]!)(
    { origin },
    pageEnv,
    pageEnv.document,
  );

  const dragHeader = makeEl("header", { "data-window-drag": "" });
  const dragTextNode = { parentElement: dragHeader };
  const noDragZone = makeEl("div", { "data-window-no-drag": "" }, dragHeader);
  const noDragChild = makeEl("span", {}, noDragZone);

  const interactiveControls = [
    makeEl("button", {}, dragHeader),
    makeEl("a", {}, dragHeader),
    makeEl("input", {}, dragHeader),
    makeEl("select", {}, dragHeader),
    makeEl("textarea", {}, dragHeader),
    makeEl("div", { role: "button" }, dragHeader),
    makeEl("div", { role: "tab" }, dragHeader),
    makeEl("div", { role: "combobox" }, dragHeader),
    makeEl("div", { role: "menuitem" }, dragHeader),
    makeEl("div", { contenteditable: "true" }, dragHeader),
    noDragChild,
  ];

  const dispatchMouseDown = (target: unknown, detail = 1, button = 0) => {
    for (const fn of docListeners.get("mousedown") ?? []) {
      fn({ button, target, timeStamp: 25, detail });
    }
  };
  const dispatchMouseUp = (button = 0) => {
    for (const fn of docListeners.get("mouseup") ?? []) {
      fn({ button });
    }
  };

  for (const control of interactiveControls) {
    dispatchMouseDown(control);
  }
  expect(sent).toEqual([]);

  // Blank drag region starts drag with timestamp + clickCount and stops on mouseup.
  dispatchMouseDown(dragTextNode, 2, 0);
  dispatchMouseUp(0);
  expect(sent).toEqual([
    { _tag: "StartWindowDrag", mouseDownTimestamp: 1_000_025, clickCount: 2 },
    { _tag: "StopWindowDrag" },
  ]);
});

test("loadMacWindowDragBridge falls back to default titlebar with structured warning when symbols are absent", () => {
  const warnings: Array<{ message: string; data: Record<string, unknown> }> = [];
  const missingBridge = loadMacWindowDragBridge({
    candidates: ["/nonexistent/libNativeWrapper.dylib"],
    openLibrary: () => {
      throw new Error("dlopen failed: symbol startWindowMove not found");
    },
    warn: (message, data) => warnings.push({ message, data }),
  });
  expect(missingBridge).toBeNull();
  expect(warnings).toHaveLength(1);
  expect(warnings[0]!.message).toContain("falling back to default titlebar");
  expect(resolvePlatformTitleBarStyle("darwin", "hiddenInset", false)).toBe("default");
  expect(resolvePlatformTitleBarStyle("darwin", "hiddenInset", true)).toBe("hiddenInset");
  expect(resolvePlatformTitleBarStyle("win32", "hiddenInset", false)).toBe("hiddenInset");
  expect(resolvePlatformTitleBarStyle("linux", "hiddenInset", false)).toBe("default");
});

test("bindElectrobunWindowBridge wires blur, resize, zoom, maximize, button position, and drag", () => {
  const handlers = new Map<string, Set<(...args: unknown[]) => void>>();
  const bus: ElectrobunEventBus = {
    on: (name, listener) => {
      const set = handlers.get(name) ?? new Set();
      set.add(listener);
      handlers.set(name, set);
    },
    once: (name, listener) => {
      const wrapper = (...args: unknown[]) => {
        handlers.get(name)?.delete(wrapper);
        listener(...args);
      };
      bus.on(name, wrapper);
    },
    off: (name, listener) => {
      handlers.get(name)?.delete(listener);
    },
  };
  const emit = (name: string) => {
    for (const fn of Array.from(handlers.get(name) ?? [])) fn();
  };

  let fullScreen = false;
  let maximized = false;
  let zoom = 1;
  const ops: string[] = [];
  const win = {
    id: 7,
    isMinimized: () => false,
    unminimize: () => {},
    isVisible: () => true,
    show: () => {},
    showInactive: () => {},
    activate: () => {},
    setTitle: () => {},
    requestClose: () => ops.push("requestClose"),
    getFrame: () => frame,
    close: () => ops.push("close"),
    isFullScreen: () => fullScreen,
    isMaximized: () => maximized,
    minimize: () => ops.push("minimize"),
    maximize: () => {
      maximized = true;
      ops.push("maximize");
    },
    unmaximize: () => {
      maximized = false;
      ops.push("unmaximize");
    },
    setWindowButtonPosition: (x: number, y: number) => ops.push(`btn:${x},${y}`),
    setPageZoom: (z: number) => {
      zoom = z;
    },
    getPageZoom: () => zoom,
  };
  const view = {
    id: 9,
    loadURL: () => {},
    setNavigationRules: () => {},
    executeJavascript: () => {},
    on: () => {},
  };

  const bridge = bindElectrobunWindowBridge(bus, win, view, frame, {
    titleBarStyle: "hiddenInset",
    startWindowDrag: (opts) => ops.push(`drag:${opts?.clickCount ?? 0}`),
    stopWindowDrag: () => ops.push("stopDrag"),
  });

  let blurs = 0;
  let resizes = 0;
  const offBlur = bridge.on("blur", () => blurs++);
  const offResize = bridge.on("resize", () => resizes++);

  emit("blur-7");
  fullScreen = true;
  emit("resize-7");
  expect(blurs).toBe(1);
  expect(resizes).toBe(1);
  expect(bridge.isFullScreen()).toBe(true);

  bridge.setWindowButtonPosition(12, 14);
  bridge.setPageZoom(1.25);
  expect(bridge.getPageZoom()).toBe(1.25);
  bridge.maximize();
  expect(bridge.isMaximized()).toBe(true);
  bridge.unmaximize();
  expect(bridge.isMaximized()).toBe(false);
  bridge.startWindowDrag({ clickCount: 2 });
  bridge.stopWindowDrag();
  expect(ops).toEqual(["btn:12,14", "maximize", "unmaximize", "drag:2", "stopDrag"]);

  offBlur();
  offResize();
  emit("blur-7");
  emit("resize-7");
  expect([blurs, resizes]).toEqual([1, 1]);
});

test("bindElectrobunWindowBridge keeps where a moved window was once it has closed, without being asked before", () => {
  const handlers = new Map<string, Set<() => void>>();
  const bus: ElectrobunEventBus = {
    on: (name, listener) => {
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name)!.add(listener as () => void);
    },
    once: (name, listener) => {
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name)!.add(listener as () => void);
    },
    off: (name, listener) => {
      handlers.get(name)?.delete(listener as () => void);
    },
  };
  const opened = { x: 224, y: 175, width: 1280, height: 800 };
  let live = opened;
  const win = {
    id: 21,
    isMinimized: () => false,
    unminimize: () => {},
    isVisible: () => true,
    show: () => {},
    showInactive: () => {},
    activate: () => {},
    setTitle: () => {},
    requestClose: () => {},
    getFrame: () => live,
    close: () => {},
    isFullScreen: () => false,
    isMaximized: () => false,
    minimize: () => {},
    maximize: () => {},
    unmaximize: () => {},
    setWindowButtonPosition: () => {},
    setPageZoom: () => {},
    getPageZoom: () => 1,
  };
  const view = {
    id: 22,
    loadURL: () => {},
    setNavigationRules: () => {},
    executeJavascript: () => {},
    on: () => {},
  };
  const bridge = bindElectrobunWindowBridge(bus, win, view, opened);

  const emit = (name: string) => {
    for (const fn of Array.from(handlers.get(name) ?? [])) fn();
  };
  // Dragged by its title bar, then Cmd+Q: nothing asks where it is before quitting closes it.
  live = { ...opened, x: 300, y: 200 };
  emit("move-21");
  emit("close-21");
  live = { x: 0, y: 0, width: 0, height: 0 };

  expect(bridge.frame()).toEqual({ ...opened, x: 300, y: 200 });
});

test("bindElectrobunWindowBridge guards native window mutators with isAlive against async close races", () => {
  const bus: ElectrobunEventBus = {
    on: () => {},
    once: () => {},
    off: () => {},
  };
  let alive = true;
  const ops: string[] = [];
  const assertAlive = (op: string) => {
    if (!alive) throw `Can't ${op}. Window no longer exists`;
    ops.push(op);
  };
  const win = {
    id: 11,
    isMinimized: () => false,
    unminimize: () => {},
    isVisible: () => true,
    show: () => {},
    showInactive: () => {},
    activate: () => {},
    setTitle: () => {},
    requestClose: () => {},
    getFrame: () => frame,
    close: () => {},
    isFullScreen: () => false,
    isMaximized: () => false,
    minimize: () => assertAlive("minimize"),
    maximize: () => assertAlive("maximize"),
    unmaximize: () => assertAlive("unmaximize"),
    setWindowButtonPosition: (x: number, y: number) =>
      assertAlive(`setWindowButtonPosition:${x},${y}`),
    setPageZoom: () => {},
    getPageZoom: () => 1,
  };
  const view = {
    id: 12,
    loadURL: () => {},
    setNavigationRules: () => {},
    executeJavascript: () => {},
    on: () => {},
  };

  const bridge = bindElectrobunWindowBridge(bus, win, view, frame, {
    titleBarStyle: "hiddenInset",
    isAlive: () => alive,
  });

  bridge.minimize();
  bridge.maximize();
  bridge.unmaximize();
  bridge.setWindowButtonPosition(14, 15);
  expect(ops).toEqual(["minimize", "maximize", "unmaximize", "setWindowButtonPosition:14,15"]);

  // Once native handle disappears before async close event fires, all 4 mutators no-op without throwing.
  alive = false;
  expect(() => {
    bridge.minimize();
    bridge.maximize();
    bridge.unmaximize();
    bridge.setWindowButtonPosition(14, 15);
  }).not.toThrow();
  expect(ops).toHaveLength(4);
});

test("validateRevealProjectPath traverses nested directories via OS '..' and rejects resolved .git/.takten segments", async () => {
  const root = mkdtempSync(join(tmpdir(), "takten-reveal-nested-"));
  try {
    const nestedDir = join(root, "assets", "sprites");
    mkdirSync(nestedDir, { recursive: true });
    const spriteFile = join(nestedDir, "player.png");
    writeFileSync(spriteFile, "png");
    const canonicalRoot = realpathSync(root);

    const resolved = await Effect.runPromise(
      validateRevealProjectPath(canonicalRoot, "assets/sprites/player.png"),
    );
    expect(resolved).toBe(realpathSync(spriteFile));

    expect(
      hasForbiddenResolvedRevealSubpath(
        canonicalRoot,
        join(canonicalRoot, "sub", ".git", "config"),
      ),
    ).toBe(true);
    expect(
      hasForbiddenResolvedRevealSubpath(
        canonicalRoot,
        join(canonicalRoot, "sub", ".TAKTEN", "state"),
      ),
    ).toBe(true);
    expect(hasForbiddenResolvedRevealSubpath("C:\\proj", "C:\\proj\\sub\\.git\\config")).toBe(true);
    expect(
      hasForbiddenResolvedRevealSubpath(
        canonicalRoot,
        join(canonicalRoot, "assets", "sprites", "player.png"),
      ),
    ).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("trafficLightOffsetForBarHeight guards non-finite heights cleanly", () => {
  expect(trafficLightOffsetForBarHeight(Number.NaN)).toEqual({ x: 14, y: 11 });
  expect(trafficLightOffsetForBarHeight(Number.POSITIVE_INFINITY)).toEqual({ x: 14, y: 11 });
  expect(trafficLightOffsetForBarHeight(36)).toEqual({ x: 14, y: 11 });
  expect(trafficLightOffsetForBarHeight(40)).toEqual({ x: 14, y: 13 });
  expect(trafficLightOffsetForBarHeight(44)).toEqual({ x: 14, y: 15 });
});
