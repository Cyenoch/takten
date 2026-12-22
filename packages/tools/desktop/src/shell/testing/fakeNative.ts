import { Effect } from "effect";

import {
  Native,
  restoreAndFocusPlatformWindow,
  RevealPathError,
  revealProjectPathOnPlatform,
  validateRevealDirectoryPath,
  type ChoiceQuestion,
  type DisplayWorkArea,
  type FocusablePlatformWindow,
  type Frame,
  type MenuItem,
  type NativeWindowEvent,
  type TitleBarStyle,
  type TrafficLightOffset,
  type WindowDragOptions,
  type WindowOptions,
} from "../native";

/** A window that writes down what it is told to do. */
export class FakeWindow implements FocusablePlatformWindow {
  readonly calls: string[] = [];
  readonly dragCalls: WindowDragOptions[] = [];
  readonly titleBarStyle: TitleBarStyle;
  isOpen = true;
  minimized = false;
  visible = true;
  fullScreen = false;
  maximized = false;
  pageZoom = 1;
  windowButtonPosition: TrafficLightOffset;
  title: string;
  focusedCount = 0;
  requestCloseCalls = 0;
  closeCalls = 0;
  readonly navigated = new Set<() => void>();
  private readonly willClose = new Set<() => boolean>();
  private readonly focused = new Set<() => void>();
  private readonly blurred = new Set<() => void>();
  private readonly resized = new Set<() => void>();
  private readonly hostMessages = new Set<(message: unknown) => void>();
  private readonly closed: (() => void)[] = [];

  constructor(
    readonly options: WindowOptions,
    public place: Frame = options.frame,
    readonly windowId = 1,
    titleBarStyle: TitleBarStyle = options.titleBarStyle ?? "default",
  ) {
    this.visible = options.startup !== "hidden";
    this.title = options.title;
    this.titleBarStyle = titleBarStyle;
    this.windowButtonPosition = options.trafficLightOffset ?? { x: 0, y: 0 };
  }

  load(url: string): void {
    this.calls.push(`load ${url}`);
  }
  setRules(rules: readonly string[]): void {
    this.calls.push(`rules ${rules.join(" ")}`);
  }
  runScript(script: string): void {
    this.calls.push(`script ${script}`);
  }
  setTitle(title: string): void {
    this.title = title;
    this.calls.push(`title ${title}`);
  }
  isMinimized(): boolean {
    return this.minimized;
  }
  minimize(): void {
    if (!this.isOpen) return;
    this.minimized = true;
    this.calls.push("minimize");
    this.simulateBlur();
  }
  unminimize(): void {
    if (!this.isOpen) return;
    this.minimized = false;
    this.calls.push("unminimize");
  }
  isFullScreen(): boolean {
    return this.fullScreen;
  }
  setFullScreen(value: boolean): void {
    this.fullScreen = value;
    this.calls.push(`fullScreen ${value}`);
    this.simulateResize();
  }
  isMaximized(): boolean {
    return this.maximized;
  }
  maximize(): void {
    if (!this.isOpen) return;
    this.maximized = true;
    this.calls.push("maximize");
    this.simulateResize();
  }
  unmaximize(): void {
    if (!this.isOpen) return;
    this.maximized = false;
    this.calls.push("unmaximize");
    this.simulateResize();
  }
  setWindowButtonPosition(x: number, y: number): void {
    if (!this.isOpen) return;
    this.windowButtonPosition = { x, y };
    this.calls.push(`windowButtonPosition ${x},${y}`);
  }
  setPageZoom(zoomLevel: number): void {
    if (!this.isOpen) return;
    this.pageZoom = zoomLevel;
    this.calls.push(`pageZoom ${zoomLevel}`);
  }
  getPageZoom(): number {
    return this.pageZoom;
  }
  startWindowDrag(dragOptions?: WindowDragOptions): void {
    if (!this.isOpen) return;
    this.dragCalls.push(dragOptions ?? {});
    this.calls.push("startWindowDrag");
  }
  stopWindowDrag(): void {
    if (!this.isOpen) return;
    this.calls.push("stopWindowDrag");
  }
  isVisible(): boolean {
    return this.visible;
  }
  hide(): void {
    if (!this.isOpen) return;
    this.visible = false;
    this.calls.push("hide");
    this.simulateBlur();
  }
  show(): void {
    if (!this.isOpen) return;
    this.visible = true;
    this.calls.push("show");
  }
  showInactive(): void {
    this.show();
  }
  activate(): void {
    if (!this.isOpen) return;
    this.calls.push("activate");
  }
  focus(): void {
    if (!this.isOpen) return;
    restoreAndFocusPlatformWindow(this);
    this.focusedCount++;
    this.calls.push("focus");
    this.simulateFocus();
  }
  /** Simulates the OS/user bringing this window to the foreground. */
  simulateFocus(): void {
    if (!this.isOpen) return;
    for (const listener of this.focused) listener();
  }
  /** Simulates the window losing focus to another window/application. */
  simulateBlur(): void {
    for (const listener of this.blurred) listener();
  }
  /** Simulates a native window resize / fullscreen / maximize state transition. */
  simulateResize(): void {
    if (!this.isOpen) return;
    for (const listener of this.resized) listener();
  }
  on(event: NativeWindowEvent, listener: () => void): () => void {
    if (event === "focus") return this.onFocused(listener);
    if (event === "blur") return this.onBlurred(listener);
    this.resized.add(listener);
    return () => this.resized.delete(listener);
  }
  onBlurred(listener: () => void): () => void {
    this.blurred.add(listener);
    return () => this.blurred.delete(listener);
  }
  requestClose(): void {
    if (!this.isOpen) return;
    this.requestCloseCalls++;
    for (const listener of this.willClose) {
      if (!listener()) return;
    }
    this.close();
  }
  onNavigated(listener: () => void): () => void {
    this.navigated.add(listener);
    return () => this.navigated.delete(listener);
  }
  onWillClose(listener: () => boolean): () => void {
    this.willClose.add(listener);
    return () => this.willClose.delete(listener);
  }
  onFocused(listener: () => void): () => void {
    this.focused.add(listener);
    return () => this.focused.delete(listener);
  }
  onHostMessage(listener: (message: unknown) => void): () => void {
    this.hostMessages.add(listener);
    return () => this.hostMessages.delete(listener);
  }
  /** Simulates Electrobun's sandboxed preload `__electrobunSendToHost` delivering a host-message event. */
  emitHostMessage(message: unknown): void {
    if (!this.isOpen) return;
    for (const listener of this.hostMessages) listener(message);
  }
  onClosed(listener: () => void): void {
    this.closed.push(listener);
  }
  frame(): Frame {
    return this.place;
  }
  close(): void {
    if (!this.isOpen) return;
    this.closeCalls++;
    this.isOpen = false;
    this.simulateBlur();
    for (const listener of this.closed) listener();
  }

  /** What the page or the system does, or what the page claims. */
  navigate(): void {
    for (const listener of this.navigated) listener();
  }
  scripts(): string[] {
    return this.calls.filter((call) => call.startsWith("script ")).map((call) => call.slice(7));
  }
}

export interface FakeNativeOptions {
  readonly platform?: NodeJS.Platform;
  readonly macDragAvailable?: boolean;
  readonly ask?: (windows: readonly FakeWindow[], message: string) => boolean;
  readonly choose?: (question: ChoiceQuestion, windows: readonly FakeWindow[]) => number;
  readonly chooseDirectory?: (startingFolder?: string) => string | null;
  readonly revealInFolder?: (canonicalDir: string) => void;
  readonly spawnArgv?: (argv: readonly [string, ...string[]]) => void;
  readonly setDockProgress?: (progress: number | null) => void;
  readonly displays?: () => readonly DisplayWorkArea[];
  readonly primaryDisplay?: () => DisplayWorkArea;
  readonly configDir?: string;
}

const DEFAULT_DISPLAY: DisplayWorkArea = { x: 0, y: 0, width: 1440, height: 900 };

export function fakeNative(
  answerOrOptions: ((windows: readonly FakeWindow[]) => boolean) | FakeNativeOptions = () => false,
) {
  const options: FakeNativeOptions =
    typeof answerOrOptions === "function" ? { ask: answerOrOptions } : answerOrOptions;

  const platform = options.platform ?? "darwin";
  const macDragAvailable = options.macDragAvailable ?? true;
  const windows: FakeWindow[] = [];
  const splashes: FakeWindow[] = [];
  const questions: string[] = [];
  const choices: ChoiceQuestion[] = [];
  const revealedPaths: string[] = [];
  const applicationMenus: (readonly MenuItem[])[] = [];
  const dockMenus: (readonly MenuItem[])[] = [];
  const dockProgresses: (number | null)[] = [];
  let chooseDirectoryCalls = 0;
  let nextWindowId = 1;
  const menuListeners = new Set<(action: string) => void>();
  const reopenListeners = new Set<() => void>();
  const beforeQuit: (() => boolean)[] = [];
  const exitCodes: number[] = [];

  const quit = (exitCode: number) => {
    if (beforeQuit.every((listener) => listener())) exitCodes.push(exitCode);
  };

  const native = Native.of({
    platform,
    createWindow: (windowOptions) => {
      const effectiveStyle: TitleBarStyle =
        windowOptions.titleBarStyle === "hiddenInset"
          ? platform === "linux" || (platform === "darwin" && !macDragAvailable)
            ? "default"
            : "hiddenInset"
          : "default";
      const window = new FakeWindow(
        windowOptions,
        windowOptions.frame,
        nextWindowId++,
        effectiveStyle,
      );
      (windowOptions.startup === "splash" ? splashes : windows).push(window);
      return window;
    },
    ask: ({ message }) =>
      Effect.sync(() => {
        questions.push(message);
        return options.ask ? options.ask(windows, message) : false;
      }),
    choose: (question) =>
      Effect.sync(() => {
        choices.push(question);
        return options.choose ? options.choose(question, windows) : (question.cancelIndex ?? -1);
      }),
    chooseDirectory: (startingFolder) =>
      Effect.sync(() => {
        chooseDirectoryCalls++;
        return options.chooseDirectory ? options.chooseDirectory(startingFolder) : null;
      }),
    revealInFolder: (canonicalDir) =>
      validateRevealDirectoryPath(canonicalDir).pipe(
        Effect.andThen((verified) =>
          Effect.try({
            try: () => {
              options.revealInFolder?.(verified);
              revealedPaths.push(verified);
            },
            catch: (error) =>
              error instanceof RevealPathError
                ? error
                : new RevealPathError({
                    path: verified,
                    problem: error instanceof Error ? error.message : String(error),
                  }),
          }),
        ),
      ),
    revealProjectPathOnPlatform: (projectDir, relPath) =>
      revealProjectPathOnPlatform(platform, projectDir, relPath, {
        showItemInFolder: (verified) => {
          options.revealInFolder?.(verified);
          revealedPaths.push(verified);
        },
        ...(options.spawnArgv !== undefined && { spawnArgv: options.spawnArgv }),
      }),
    setApplicationMenu: (menu) => {
      applicationMenus.push(menu);
    },
    setDockMenu: (menu) => {
      dockMenus.push(menu);
    },
    setDockProgress: (progress) => {
      options.setDockProgress?.(progress);
      dockProgresses.push(progress);
    },
    onMenuAction: (listener) => {
      menuListeners.add(listener);
      return () => menuListeners.delete(listener);
    },
    onReopen: (listener) => {
      reopenListeners.add(listener);
      return () => reopenListeners.delete(listener);
    },
    displays: () => (options.displays ? options.displays() : [DEFAULT_DISPLAY]),
    primaryDisplay: () => (options.primaryDisplay ? options.primaryDisplay() : DEFAULT_DISPLAY),
    configDir: () => options.configDir ?? "/tmp/takten-desktop-fake-config",
    onBeforeQuit: (listener) => void beforeQuit.push(listener),
    quit,
  });

  return {
    native,
    windows,
    splashes,
    questions,
    choices,
    revealedPaths,
    applicationMenus,
    dockMenus,
    dockProgresses,
    get chooseDirectoryCalls() {
      return chooseDirectoryCalls;
    },
    triggerMenu: (action: string) => {
      for (const listener of menuListeners) listener(action);
    },
    triggerReopen: () => {
      for (const listener of reopenListeners) listener();
    },
    /** Simulates an OS-level quit request (e.g. macOS Cmd+Q / `before-quit`). */
    triggerBeforeQuit: () => quit(0),
    exitCodes,
  };
}
