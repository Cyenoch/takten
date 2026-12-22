import { dlopen, FFIType, type Pointer } from "bun:ffi";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import { logger } from "@takten/log";
import { Context, Effect, Schema } from "effect";

const log = logger("desktop");

export interface Frame {
  readonly x?: number;
  readonly y?: number;
  readonly width: number;
  readonly height: number;
}

export interface DisplayWorkArea {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type MenuItem =
  | { readonly type: "separator" }
  | {
      readonly type?: "normal";
      readonly label?: string;
      readonly action?: string;
      readonly role?: string;
      readonly accelerator?: string;
      readonly enabled?: boolean;
      readonly submenu?: readonly MenuItem[];
    };

export type TitleBarStyle = "default" | "hiddenInset";

export interface MacWindowDragBridge {
  readonly startWindowMove: (windowPtr: Pointer) => void;
  readonly stopWindowMove: () => void;
  readonly startWindowMoveWithEvent?: (
    windowPtr: Pointer,
    mouseDownTimestamp: number,
    clickCount: number,
  ) => void;
}

const defaultMacDragCandidates = (): readonly string[] => {
  const candidates = new Set<string>([join(process.cwd(), "libNativeWrapper.dylib")]);
  if (process.argv0) {
    candidates.add(join(dirname(process.argv0), "libNativeWrapper.dylib"));
  }
  return Array.from(candidates);
};

/**
 * Loads `libNativeWrapper.dylib` drag symbols on macOS so `sandbox: true` windows can drive native
 * `performWindowDragWithEvent:` / `performTitlebarDoubleClick`. Returns `null` with a structured
 * warning when symbols are absent so callers can safely fall back to `titleBarStyle: "default"`.
 */
export function loadMacWindowDragBridge(
  options: {
    readonly candidates?: readonly string[];
    readonly openLibrary?: typeof dlopen;
    readonly warn?: (message: string, data: Record<string, unknown>) => void;
  } = {},
): MacWindowDragBridge | null {
  const openLibrary = options.openLibrary ?? dlopen;
  const warn = options.warn ?? ((message, data) => log.warn(message, data));
  const candidates = options.candidates ?? defaultMacDragCandidates();
  let lastError: unknown = null;

  for (const candidatePath of candidates) {
    try {
      const base = openLibrary(candidatePath, {
        startWindowMove: { args: [FFIType.ptr], returns: FFIType.void },
        stopWindowMove: { args: [], returns: FFIType.void },
      });
      if (
        typeof base.symbols.startWindowMove !== "function" ||
        typeof base.symbols.stopWindowMove !== "function"
      ) {
        continue;
      }
      let startWindowMoveWithEvent:
        ((windowPtr: Pointer, mouseDownTimestamp: number, clickCount: number) => void) | undefined;
      try {
        const withEvent = openLibrary(candidatePath, {
          startWindowMoveWithEvent: {
            args: [FFIType.ptr, FFIType.f64, FFIType.u32],
            returns: FFIType.void,
          },
        });
        if (typeof withEvent.symbols.startWindowMoveWithEvent === "function") {
          startWindowMoveWithEvent = withEvent.symbols.startWindowMoveWithEvent;
        }
      } catch {
        // Older wrapper without `startWindowMoveWithEvent` still supports `startWindowMove`.
      }
      return {
        startWindowMove: base.symbols.startWindowMove,
        stopWindowMove: base.symbols.stopWindowMove,
        ...(startWindowMoveWithEvent !== undefined && { startWindowMoveWithEvent }),
      };
    } catch (error) {
      lastError = error;
    }
  }

  warn(
    "macOS libNativeWrapper.dylib drag symbols unavailable; falling back to default titlebar: {error}",
    {
      error:
        lastError instanceof Error ? lastError.message : String(lastError ?? "missing symbols"),
    },
  );
  return null;
}

/** Resolves the effective `TitleBarStyle` for the current platform and native drag availability. */
export function resolvePlatformTitleBarStyle(
  platform: NodeJS.Platform,
  requested: TitleBarStyle | undefined,
  hasMacDragBridge: boolean,
): TitleBarStyle {
  if (requested !== "hiddenInset") return "default";
  if (platform === "darwin") return hasMacDragBridge ? "hiddenInset" : "default";
  if (platform === "win32") return "hiddenInset";
  return "default";
}

export interface TrafficLightOffset {
  readonly x: number;
  readonly y: number;
}

export interface WindowDragOptions {
  readonly mouseDownTimestamp?: number;
  readonly clickCount?: number;
}

export type NativeWindowEvent = "focus" | "blur" | "resize";

export interface WindowOptions {
  readonly startup?: "splash" | "hidden";
  readonly title: string;
  readonly frame: Frame;
  /** Without access to the shell or to packaged files. */
  readonly locked: boolean;
  /** Globs for the main frame: `^` blocks, the last match decides and no match allows. */
  readonly rules: readonly string[];
  readonly titleBarStyle?: TitleBarStyle;
  readonly trafficLightOffset?: TrafficLightOffset;
}

/** A window that shows nothing until `load`. After it closed, all of this does nothing. */
export interface NativeWindow {
  readonly titleBarStyle: TitleBarStyle;
  load(url: string): void;
  setRules(rules: readonly string[]): void;
  runScript(script: string): void;
  setTitle(title: string): void;
  focus(): void;
  showInactive(): void;
  isMinimized(): boolean;
  isFullScreen(): boolean;
  isMaximized(): boolean;
  minimize(): void;
  maximize(): void;
  unmaximize(): void;
  /** Requests a user-initiated close that consults `onWillClose` before closing. */
  requestClose(): void;
  setWindowButtonPosition(x: number, y: number): void;
  setPageZoom(zoomLevel: number): void;
  getPageZoom(): number;
  startWindowDrag(options?: WindowDragOptions): void;
  stopWindowDrag(): void;
  on(event: NativeWindowEvent, listener: () => void): () => void;
  /**
   * Something may have loaded. The page can make this up, so it proves nothing about what is shown. Returns what
   * removes the listener.
   */
  onNavigated(listener: () => void): () => void;
  /** Called before a user-initiated close. Returning `false` cancels the close. */
  onWillClose(listener: () => boolean): () => void;
  /** Called when the window becomes the active foreground window. */
  onFocused(listener: () => void): () => void;
  /** Called when a sandboxed webview emits an event via Electrobun's `__electrobunSendToHost` bridge. */
  onHostMessage(listener: (message: unknown) => void): () => void;
  onClosed(listener: () => void): void;
  frame(): Frame;
  close(): void;
}

export interface Question {
  readonly message: string;
  readonly confirm: string;
  readonly cancel: string;
}

export interface ChoiceQuestion {
  readonly message: string;
  readonly detail?: string;
  /** Button labels (must not contain commas because Electrobun joins labels with `,`). */
  readonly buttons: readonly string[];
  readonly defaultIndex?: number;
  readonly cancelIndex?: number;
}

export class RevealPathError extends Schema.TaggedError<RevealPathError>()("RevealPathError", {
  path: Schema.String,
  problem: Schema.String,
}) {
  override get message(): string {
    return `cannot reveal path ${this.path}: ${this.problem}`;
  }
}

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates that `targetDir` is an existing, non-symlink canonical directory with no control characters
 * or traversal segments before handing it to OS file-manager APIs.
 */
export const validateRevealDirectoryPath = Effect.fnUntraced(function* (
  targetDir: string,
): Effect.fn.Return<string, RevealPathError> {
  if (targetDir.length === 0 || hasControlCharacter(targetDir)) {
    return yield* new RevealPathError({
      path: targetDir,
      problem: "path must be non-empty without control characters",
    });
  }
  if (!isAbsolute(targetDir)) {
    return yield* new RevealPathError({
      path: targetDir,
      problem: "path must be absolute",
    });
  }
  const segments =
    process.platform === "win32" ? targetDir.split(/[\\/]+/) : targetDir.split(/\/+/);
  if (segments.some((part) => part === "." || part === "..")) {
    return yield* new RevealPathError({
      path: targetDir,
      problem: "path cannot contain '.' or '..' traversal segments",
    });
  }

  return yield* Effect.try({
    try: () => {
      const info = lstatSync(targetDir, { throwIfNoEntry: false });
      if (info === undefined) {
        throw new RevealPathError({ path: targetDir, problem: "directory does not exist" });
      }
      if (info.isSymbolicLink()) {
        throw new RevealPathError({ path: targetDir, problem: "symbolic links are not allowed" });
      }
      if (!info.isDirectory()) {
        throw new RevealPathError({ path: targetDir, problem: "target is not a directory" });
      }
      const canonical = realpathSync(targetDir);
      if (canonical !== targetDir) {
        throw new RevealPathError({
          path: targetDir,
          problem: "path is not canonical",
        });
      }
      return canonical;
    },
    catch: (error) =>
      error instanceof RevealPathError
        ? error
        : new RevealPathError({
            path: targetDir,
            problem: error instanceof Error ? error.message : String(error),
          }),
  });
});

/**
 * Opens the OS file manager for an already-validated canonical directory.
 * On Linux (`electrobun.md` §3.3), Electrobun's `showItemInFolder` invokes `system("xdg-open \"...\"")`
 * and is vulnerable to `$(...)` shell command injection, so Linux always spawns `xdg-open` directly
 * with an argument vector and zero shell interpretation.
 */
export const revealDirectoryOnPlatform = Effect.fnUntraced(function* (
  platform: NodeJS.Platform,
  canonicalDir: string,
  adapters: {
    readonly showItemInFolder: (path: string) => void;
    readonly spawnArgv?: (argv: readonly [string, ...string[]]) => void;
  },
): Effect.fn.Return<void, RevealPathError> {
  const verified = yield* validateRevealDirectoryPath(canonicalDir);
  yield* Effect.try({
    try: () => {
      if (platform === "linux") {
        const spawn =
          adapters.spawnArgv ??
          ((argv) => {
            Bun.spawn([...argv], { stdio: ["ignore", "ignore", "ignore"] });
          });
        spawn(["xdg-open", verified]);
        return;
      }
      adapters.showItemInFolder(verified);
    },
    catch: (error) =>
      new RevealPathError({
        path: verified,
        problem: error instanceof Error ? error.message : String(error),
      }),
  });
});

interface VerifiedProjectTarget {
  readonly path: string;
  readonly isDirectory: boolean;
}

const MAX_REVEAL_REL_PATH_LENGTH = 4096;

function validateVerifiedProjectTargetSync(
  projectDir: string,
  relPath: string,
): VerifiedProjectTarget {
  if (projectDir.length === 0 || hasControlCharacter(projectDir) || !isAbsolute(projectDir)) {
    throw new RevealPathError({
      path: projectDir,
      problem: "project directory must be an absolute path without control characters",
    });
  }
  const rootSegments =
    process.platform === "win32" ? projectDir.split(/[\\/]+/) : projectDir.split(/\/+/);
  if (rootSegments.some((part) => part === "." || part === "..")) {
    throw new RevealPathError({
      path: projectDir,
      problem: "project directory cannot contain '.' or '..' traversal segments",
    });
  }

  if (
    relPath.length === 0 ||
    relPath.length > MAX_REVEAL_REL_PATH_LENGTH ||
    hasControlCharacter(relPath) ||
    /[\\:]/.test(relPath)
  ) {
    throw new RevealPathError({
      path: relPath,
      problem: "relative path must be non-empty without \\, : or control characters",
    });
  }
  const parts = relPath.split("/");
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") {
      throw new RevealPathError({
        path: relPath,
        problem: "relative path cannot contain empty, '.' or '..' segments",
      });
    }
    if (/^\.(git|takten)$/i.test(part)) {
      throw new RevealPathError({
        path: relPath,
        problem: "paths inside .git or .takten are forbidden",
      });
    }
  }

  const givenRootInfo = lstatSync(projectDir, { bigint: true, throwIfNoEntry: false });
  if (givenRootInfo === undefined) {
    throw new RevealPathError({ path: projectDir, problem: "project directory does not exist" });
  }
  if (givenRootInfo.isSymbolicLink()) {
    throw new RevealPathError({
      path: projectDir,
      problem: "project directory cannot be a symbolic link",
    });
  }
  if (!givenRootInfo.isDirectory()) {
    throw new RevealPathError({ path: projectDir, problem: "project path is not a directory" });
  }

  const canonicalRoot = realpathSync(projectDir);
  const rootInfo = lstatSync(canonicalRoot, { bigint: true, throwIfNoEntry: false });
  if (rootInfo === undefined || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new RevealPathError({
      path: projectDir,
      problem: "canonical project directory is invalid",
    });
  }
  if (givenRootInfo.dev !== rootInfo.dev || givenRootInfo.ino !== rootInfo.ino) {
    throw new RevealPathError({
      path: projectDir,
      problem: "project directory identity mismatch against realpath root",
    });
  }

  const forbiddenRootEntries: Array<{ readonly dev: bigint; readonly ino: bigint }> = [];
  for (const forbiddenName of [".git", ".takten"]) {
    const info = lstatSync(join(canonicalRoot, forbiddenName), {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (info !== undefined) {
      forbiddenRootEntries.push({ dev: info.dev, ino: info.ino });
    }
  }

  let current = canonicalRoot;
  let parentDev = rootInfo.dev;
  let parentIno = rootInfo.ino;
  let finalInfo = rootInfo;

  for (let i = 0; i < parts.length; i++) {
    const currentInfo = lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (
      currentInfo === undefined ||
      currentInfo.isSymbolicLink() ||
      !currentInfo.isDirectory() ||
      currentInfo.dev !== parentDev ||
      currentInfo.ino !== parentIno
    ) {
      throw new RevealPathError({
        path: relPath,
        problem: "parent directory changed during path traversal",
      });
    }

    const part = parts[i]!;
    const next = join(current, part);
    const nextInfo = lstatSync(next, { bigint: true, throwIfNoEntry: false });
    if (nextInfo === undefined) {
      throw new RevealPathError({ path: relPath, problem: "target path does not exist" });
    }
    if (nextInfo.isSymbolicLink()) {
      throw new RevealPathError({ path: relPath, problem: "symbolic links are not allowed" });
    }
    if (nextInfo.dev !== rootInfo.dev) {
      throw new RevealPathError({
        path: relPath,
        problem: "path crosses filesystem device boundary",
      });
    }
    if (
      forbiddenRootEntries.some((entry) => entry.dev === nextInfo.dev && entry.ino === nextInfo.ino)
    ) {
      throw new RevealPathError({
        path: relPath,
        problem: "path resolves to .git or .takten",
      });
    }
    const isLast = i === parts.length - 1;
    if (!isLast && !nextInfo.isDirectory()) {
      throw new RevealPathError({
        path: relPath,
        problem: "intermediate segment is not a directory",
      });
    }
    if (nextInfo.isDirectory()) {
      // Append `${sep}..` directly so the OS kernel resolves `next/..` on disk instead of `path.join` collapsing it lexically.
      const parentCheck = lstatSync(`${next}${sep}..`, { bigint: true, throwIfNoEntry: false });
      if (
        parentCheck === undefined ||
        parentCheck.dev !== parentDev ||
        parentCheck.ino !== parentIno
      ) {
        throw new RevealPathError({
          path: relPath,
          problem: "directory parent identity mismatch during traversal",
        });
      }
    }

    current = next;
    parentDev = nextInfo.dev;
    parentIno = nextInfo.ino;
    finalInfo = nextInfo;
  }

  const finalReal = realpathSync(current);
  const finalRealInfo = lstatSync(finalReal, { bigint: true, throwIfNoEntry: false });
  if (
    finalRealInfo === undefined ||
    finalRealInfo.dev !== finalInfo.dev ||
    finalRealInfo.ino !== finalInfo.ino ||
    (!finalReal.startsWith(`${canonicalRoot}${sep}`) && !finalReal.startsWith(`${canonicalRoot}/`))
  ) {
    throw new RevealPathError({
      path: relPath,
      problem: "resolved target does not match walked project entry",
    });
  }
  if (hasForbiddenResolvedRevealSubpath(canonicalRoot, finalReal)) {
    throw new RevealPathError({
      path: relPath,
      problem: "paths inside .git or .takten are forbidden",
    });
  }

  return { path: finalReal, isDirectory: finalInfo.isDirectory() };
}

/**
 * Re-checks relative segments of a canonical `realpathSync` target against `.git`/`.takten`
 * to close Windows NTFS trailing-dot / 8.3 short-name nested directory bypasses.
 */
export function hasForbiddenResolvedRevealSubpath(
  canonicalRoot: string,
  resolvedPath: string,
): boolean {
  if (resolvedPath.length <= canonicalRoot.length) return false;
  const relStart =
    canonicalRoot.endsWith(sep) || canonicalRoot.endsWith("/")
      ? canonicalRoot.length
      : canonicalRoot.length + 1;
  const relSegments = resolvedPath.slice(relStart).split(/[\\/]+/);
  return relSegments.some((segment) => /^\.(git|takten)$/i.test(segment));
}

/**
 * Validates `relPath` inside `projectDir` via per-segment `lstat(..., { bigint: true })` walk,
 * rejecting symlinks, traversal, control chars, `.git`/`.takten`, and device/inode discontinuity.
 */
export const validateRevealProjectPath = Effect.fnUntraced(function* (
  projectDir: string,
  relPath: string,
): Effect.fn.Return<string, RevealPathError> {
  return yield* Effect.try({
    try: () => validateVerifiedProjectTargetSync(projectDir, relPath).path,
    catch: (error) =>
      error instanceof RevealPathError
        ? error
        : new RevealPathError({
            path: relPath,
            problem: error instanceof Error ? error.message : String(error),
          }),
  });
});

/**
 * Reveals a validated project-relative file or directory in the OS file manager.
 * On Linux, spawns `xdg-open` directly via argv without shell interpolation.
 */
export const revealProjectPathOnPlatform = Effect.fnUntraced(function* (
  platform: NodeJS.Platform,
  projectDir: string,
  relPath: string,
  adapters: {
    readonly showItemInFolder: (path: string) => void;
    readonly spawnArgv?: (argv: readonly [string, ...string[]]) => void;
  },
): Effect.fn.Return<void, RevealPathError> {
  const verified = yield* Effect.try({
    try: () => validateVerifiedProjectTargetSync(projectDir, relPath),
    catch: (error) =>
      error instanceof RevealPathError
        ? error
        : new RevealPathError({
            path: relPath,
            problem: error instanceof Error ? error.message : String(error),
          }),
  });
  yield* Effect.try({
    try: () => {
      if (platform === "linux") {
        const spawn =
          adapters.spawnArgv ??
          ((argv) => {
            Bun.spawn([...argv], { stdio: ["ignore", "ignore", "ignore"] });
          });
        spawn(["xdg-open", verified.isDirectory ? verified.path : dirname(verified.path)]);
        return;
      }
      adapters.showItemInFolder(verified.path);
    },
    catch: (error) =>
      new RevealPathError({
        path: verified.path,
        problem: error instanceof Error ? error.message : String(error),
      }),
  });
});

export interface FocusablePlatformWindow {
  isMinimized(): boolean;
  unminimize(): void;
  isVisible(): boolean;
  show(): void;
  activate(): void;
}

/**
 * Restores a minimized or hidden native window before activating it so existing Launcher or
 * project editor windows reliably surface and receive focus across macOS, Windows, and Linux.
 */
export function restoreAndFocusPlatformWindow(window: FocusablePlatformWindow): void {
  if (window.isMinimized()) {
    window.unminimize();
  }
  if (!window.isVisible()) {
    window.show();
  }
  window.activate();
}

/**
 * Normalizes Electron/Electrobun menu accelerators (`CmdOrCtrl+...` -> `CommandOrControl+...`)
 * for Electrobun's native `accelerator_parser.h` (`ApplicationMenu`).
 */
export function normalizeElectrobunAccelerator(accelerator: string): string {
  return accelerator
    .split("+")
    .map((part) => {
      const trimmed = part.trim();
      return /^CmdOrCtrl$/i.test(trimmed) ? "CommandOrControl" : trimmed;
    })
    .filter((part) => part.length > 0)
    .join("+");
}

/**
 * A page may ask for its token from the first of them on. The second alone is not enough: on Linux it does not come if a
 * navigation was blocked while the page was loading.
 */
export const LOADED_WEBVIEW_EVENTS = ["did-commit-navigation", "did-navigate"] as const;

export interface ElectrobunEventBus {
  on(eventName: string, listener: (...args: any[]) => void): unknown;
  once(eventName: string, listener: (...args: any[]) => void): unknown;
  off(eventName: string, listener: (...args: any[]) => void): unknown;
}

export interface ElectrobunWindowHandle extends FocusablePlatformWindow {
  showInactive(): void;
  readonly id: number;
  setTitle(title: string): void;
  requestClose(): void;
  getFrame(): Frame;
  close(): void;
  isFullScreen(): boolean;
  isMaximized(): boolean;
  minimize(): void;
  maximize(): void;
  unmaximize(): void;
  setWindowButtonPosition(x: number, y: number): void;
  setPageZoom(zoomLevel: number): void;
  getPageZoom(): number;
}

export interface ElectrobunWebviewHandle {
  readonly id: number;
  loadURL(url: string): void;
  setNavigationRules(rules: string[]): void;
  executeJavascript(script: string): void;
  on(eventName: (typeof LOADED_WEBVIEW_EVENTS)[number], listener: () => void): void;
}

export interface ElectrobunWindowBridgeOptions {
  readonly titleBarStyle?: TitleBarStyle;
  readonly canSetWindowButtonPosition?: boolean;
  readonly isAlive?: () => boolean;
  readonly startWindowDrag?: (options?: WindowDragOptions) => void;
  readonly stopWindowDrag?: () => void;
}

/**
 * Binds an Electrobun `BrowserWindow` + `BrowserView` pair and Electrobun's global `events` bus
 * (`electrobun/main/events`) to `NativeWindow` (`did-commit-navigation`, `did-navigate`, `host-message`,
 * `will-close`, `focus`, `blur`, `resize`, `close`, and window restore/activate).
 */
export function bindElectrobunWindowBridge(
  eventBus: ElectrobunEventBus,
  window: ElectrobunWindowHandle,
  view: ElectrobunWebviewHandle,
  initialFrame: Frame,
  bridgeOptions?: ElectrobunWindowBridgeOptions,
): NativeWindow {
  const closed = `close-${window.id}`;
  const willClose = `will-close-${window.id}`;
  const hostMessage = `host-message-${view.id}`;
  let open = true;
  // Where the window was when last asked: still the answer after it closed, which quitting does first.
  let lastFrame = initialFrame;
  const isNativeAlive = () => open && (bridgeOptions?.isAlive?.() ?? true);
  // `BrowserWindow` has no `once` or `off`. This is the name under which it listens.
  // Where it is after each move or resize: quitting closes the window before the shell asks, and a window that was only
  // moved has had nothing else ask in between.
  const placed = [`move-${window.id}`, `resize-${window.id}`];
  const remember = () => {
    if (open) lastFrame = window.getFrame();
  };
  for (const name of placed) eventBus.on(name, remember);
  eventBus.once(closed, () => {
    open = false;
    for (const name of placed) eventBus.off(name, remember);
  });
  const subscribeWindowEvent = (event: NativeWindowEvent, listener: () => void): (() => void) => {
    const channel = `${event}-${window.id}`;
    const handle = () => {
      if (open) listener();
    };
    eventBus.on(channel, handle);
    return () => {
      eventBus.off(channel, handle);
    };
  };
  return {
    titleBarStyle: bridgeOptions?.titleBarStyle ?? "default",
    load: (url) => {
      if (open) view.loadURL(url);
    },
    setRules: (next) => {
      if (open) view.setNavigationRules([...next]);
    },
    runScript: (script) => {
      if (open) view.executeJavascript(script);
    },
    setTitle: (nextTitle) => {
      if (open) window.setTitle(nextTitle);
    },
    focus: () => {
      if (!open) return;
      restoreAndFocusPlatformWindow(window);
    },
    showInactive: () => {
      if (isNativeAlive()) window.showInactive();
    },
    isMinimized: () => isNativeAlive() && window.isMinimized(),
    isFullScreen: () => (open ? window.isFullScreen() : false),
    isMaximized: () => (open ? window.isMaximized() : false),
    minimize: () => {
      if (isNativeAlive()) window.minimize();
    },
    maximize: () => {
      if (isNativeAlive()) window.maximize();
    },
    unmaximize: () => {
      if (isNativeAlive()) window.unmaximize();
    },
    requestClose: () => {
      if (open) window.requestClose();
    },
    setWindowButtonPosition: (x, y) => {
      if (isNativeAlive() && (bridgeOptions?.canSetWindowButtonPosition ?? true)) {
        window.setWindowButtonPosition(x, y);
      }
    },
    setPageZoom: (zoomLevel) => {
      if (open) window.setPageZoom(zoomLevel);
    },
    getPageZoom: () => (open ? window.getPageZoom() : 1),
    startWindowDrag: (dragOptions) => {
      if (open) bridgeOptions?.startWindowDrag?.(dragOptions);
    },
    stopWindowDrag: () => {
      if (open) bridgeOptions?.stopWindowDrag?.();
    },
    on: subscribeWindowEvent,
    onNavigated: (listener) => {
      for (const name of LOADED_WEBVIEW_EVENTS) view.on(name, listener);
      // `BrowserView` has no `off`. This is the name under which it listens.
      return () => {
        for (const name of LOADED_WEBVIEW_EVENTS) eventBus.off(`${name}-${view.id}`, listener);
      };
    },
    onWillClose: (listener) => {
      const handle = (event: { response?: { allow: boolean } }) => {
        if (!open) return;
        if (!listener()) event.response = { allow: false };
      };
      eventBus.on(willClose, handle);
      return () => {
        eventBus.off(willClose, handle);
      };
    },
    onFocused: (listener) => subscribeWindowEvent("focus", listener),
    onHostMessage: (listener) => {
      const handle = (event: { data?: { detail?: unknown } }) => {
        if (open) listener(event?.data?.detail);
      };
      eventBus.on(hostMessage, handle);
      return () => {
        eventBus.off(hostMessage, handle);
      };
    },
    onClosed: (listener) => {
      if (!open) listener();
      else eventBus.once(closed, listener);
    },
    frame: () => {
      if (open) lastFrame = window.getFrame();
      return lastFrame;
    },
    close: () => {
      if (open) window.close();
      open = false;
    },
  };
}

/**
 * Subscribes `Native.onMenuAction` to Electrobun's `application-menu-clicked` and `dock-menu-clicked` events.
 */
export function bindElectrobunMenuEvents(
  eventBus: ElectrobunEventBus,
  subscribeDock: (
    eventName: "dock-menu-clicked",
    handler: (event: { data?: { action?: unknown } } | undefined) => void,
  ) => () => void,
  listener: (action: string) => void,
): () => void {
  const handleMenuClicked = (event: { data?: { action?: unknown } } | undefined) => {
    const action = event?.data?.action;
    if (typeof action === "string" && action.length > 0) {
      listener(action);
    }
  };
  eventBus.on("application-menu-clicked", handleMenuClicked);
  const stopDock = subscribeDock("dock-menu-clicked", handleMenuClicked);
  return () => {
    eventBus.off("application-menu-clicked", handleMenuClicked);
    stopDock();
  };
}

/**
 * The part of Electrobun the shell uses. `lockedWindow` and `bundledWindow` are the only callers of `createWindow`:
 * every window is made by one of them.
 */
export class Native extends Context.Service<
  Native,
  {
    readonly platform: NodeJS.Platform;
    createWindow(options: WindowOptions): NativeWindow;
    /** True for `confirm`. Nothing else of the shell runs while the dialog is open. */
    ask(question: Question): Effect.Effect<boolean>;
    /** Returns the 0-based index of the clicked button (or negative if cancelled). */
    choose(question: ChoiceQuestion): Effect.Effect<number>;
    /** Native directory picker; returns the chosen folder path or `null` if cancelled. */
    chooseDirectory(startingFolder?: string): Effect.Effect<string | null>;
    /** Reveals a validated canonical directory in the OS file manager without invoking a shell. */
    revealInFolder(canonicalDir: string): Effect.Effect<void, RevealPathError>;
    /** Reveals a validated project-relative file or directory in the OS file manager without invoking a shell. */
    revealProjectPathOnPlatform(
      projectDir: string,
      relPath: string,
    ): Effect.Effect<void, RevealPathError>;
    setApplicationMenu(menu: readonly MenuItem[]): void;
    setDockMenu(menu: readonly MenuItem[]): void;
    setDockProgress(progress: number | null): void;
    onMenuAction(listener: (action: string) => void): () => void;
    onReopen(listener: () => void): () => void;
    displays(): readonly DisplayWorkArea[];
    primaryDisplay(): DisplayWorkArea;
    configDir(): string;
    /** Called before the program ends, each time something wants it to. False keeps it running. */
    onBeforeQuit(listener: () => boolean): void;
    quit(exitCode: number): void;
  }
>()("@takten/desktop/Native") {}
