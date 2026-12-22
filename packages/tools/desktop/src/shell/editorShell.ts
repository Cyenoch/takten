import { lstatSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { logger } from "@takten/log";
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Layer, Queue, type Scope } from "effect";

import { QuitChecks, type QuitCheck } from "./app";
import {
  makeLauncherServiceLayer,
  type CliProjectCreator,
  type ExclusivePublishFn,
  type OpenProjectOutcome,
} from "./launcherService";
import { openLauncherWindow, type LauncherWindowHandle } from "./launcherWindow";
import { Native, type MenuItem, type NativeWindow } from "./native";
import { readSafeProjectMetadata, type ScanWorkspaceOptions } from "./projectScanner";
import type { Service, ServiceError } from "./service";
import {
  clampPageZoom,
  serviceWindow,
  type LoadingWindowHandle,
  type ServiceWindowHandle,
} from "./serviceWindow";
import {
  assertStateFileOutsideProjects,
  mutateLauncherStateLocked,
  parseOpenUrlPath,
  readLauncherState,
  resolveLauncherWindowFrame,
  resolveProjectDirectory,
  resolveWindowFrame,
  upsertLauncherProject,
  withLauncherFrame,
  withTrustedProject,
  withWindowFrame,
  type MutateLauncherStateOptions,
  type ShellState,
  type StateStorageOptions,
} from "./state";

const log = logger("desktop");

export const ACTION_OPEN_LAUNCHER = "launcher:open";
export const ACTION_OPEN_PROJECT = "file:open";
export const ACTION_CLOSE_WINDOW = "file:close";
export const ACTION_QUIT = "file:quit";
export const ACTION_RECENT_PREFIX = "open-recent:";
export const ACTION_COMMAND_PREFIX = "cmd:";
export const ACTION_VIEW_ZOOM_IN = "view:zoomIn";
export const ACTION_VIEW_ZOOM_OUT = "view:zoomOut";
export const ACTION_VIEW_ZOOM_RESET = "view:zoomReset";
export const PAGE_ZOOM_STEP = 0.1;

const RECENT_MENU_ACTION_PATTERN = /^open-recent:g([1-9]\d*):i(0|[1-9]\d*)$/;

export function formatCommandMenuAction(command: string): string {
  return `${ACTION_COMMAND_PREFIX}${command}`;
}

export function parseCommandMenuAction(action: string): string | null {
  if (!action.startsWith(ACTION_COMMAND_PREFIX)) return null;
  const command = action.slice(ACTION_COMMAND_PREFIX.length);
  return command.length > 0 ? command : null;
}

/**
 * Encodes both the monotonic `menuGeneration` and item `index` directly into the native menu
 * `action` string (`open-recent:g<menuGen>:i<idx>`), never relying on `event.data` metadata.
 */
export function formatRecentMenuAction(generation: number, index: number): string {
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new Error(`invalid menu generation: ${generation}`);
  }
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new Error(`invalid recent project index: ${index}`);
  }
  return `${ACTION_RECENT_PREFIX}g${generation}:i${index}`;
}

/**
 * Strictly parses a generation-tagged recent-project menu `action`.
 * Returns `null` on missing generation, bare indices, leading zeros, or any malformed suffix.
 */
export function parseRecentMenuAction(
  action: string,
): { readonly generation: number; readonly index: number } | null {
  const match = RECENT_MENU_ACTION_PATTERN.exec(action);
  if (match === null) return null;
  const generation = Number(match[1]);
  const index = Number(match[2]);
  if (!Number.isSafeInteger(generation) || !Number.isSafeInteger(index)) return null;
  return { generation, index };
}

function formatProjectLabel(canonicalPath: string): string {
  const name = basename(canonicalPath);
  const parent = basename(dirname(canonicalPath));
  return parent ? `${name} — ${parent}` : name;
}

export interface ApplicationMenuContext {
  readonly activeTarget: "none" | "launcher" | "loading" | "editor";
  readonly menuStates?: Readonly<Record<string, boolean>>;
}

/** Builds the context-aware native ApplicationMenu for the active window target and `SetMenu` state. */
export function buildApplicationMenu(
  platform: NodeJS.Platform,
  recentProjects: readonly string[],
  menuGeneration = 1,
  context: ApplicationMenuContext = { activeTarget: "none" },
): readonly MenuItem[] {
  const isEditor = context.activeTarget === "editor";
  const isLauncher = context.activeTarget === "launcher";
  const hasWindow = context.activeTarget !== "none";
  const menuStates = context.menuStates ?? {};
  const isEnabled = (command: string, fallback: boolean): boolean =>
    Object.hasOwn(menuStates, command) ? Boolean(menuStates[command]) : fallback;

  const recentSubmenu: MenuItem[] =
    recentProjects.length === 0
      ? [{ label: "No Recent Projects", enabled: false }]
      : recentProjects.map((dir, index) => ({
          label: formatProjectLabel(dir),
          action: formatRecentMenuAction(menuGeneration, index),
        }));

  const fileSubmenu: MenuItem[] = [
    {
      label: "Project Launcher...",
      action: ACTION_OPEN_LAUNCHER,
      accelerator: "CmdOrCtrl+Shift+O",
    },
    { label: "Open Project...", action: ACTION_OPEN_PROJECT, accelerator: "CmdOrCtrl+O" },
    { label: "Open Recent", submenu: recentSubmenu },
    { type: "separator" },
    {
      label: "Save",
      action: formatCommandMenuAction("save"),
      accelerator: "CmdOrCtrl+S",
      enabled: isEditor && isEnabled("save", false),
    },
    {
      label: "Quick Open...",
      action: formatCommandMenuAction("code.quickOpen"),
      accelerator: "CmdOrCtrl+P",
      enabled: isEditor,
    },
    { type: "separator" },
    {
      label: "Close Tab",
      action: formatCommandMenuAction("window.closeTabOrWindow"),
      accelerator: "CmdOrCtrl+W",
      enabled: isEditor || isLauncher,
    },
    {
      label: "Close Window",
      action: ACTION_CLOSE_WINDOW,
      accelerator: "CmdOrCtrl+Shift+W",
      enabled: hasWindow,
    },
    ...(platform !== "darwin"
      ? [
          { type: "separator" } as const,
          { label: "Quit", action: ACTION_QUIT, accelerator: "CmdOrCtrl+Q" },
        ]
      : []),
  ];

  const undoRedoItems: MenuItem[] = isEditor
    ? [
        {
          label: "Undo",
          action: formatCommandMenuAction("edit.undo"),
          accelerator: "CmdOrCtrl+Z",
          enabled: isEnabled("edit.undo", false),
        },
        {
          label: "Redo",
          action: formatCommandMenuAction("edit.redo"),
          accelerator: "CmdOrCtrl+Shift+Z",
          enabled: isEnabled("edit.redo", false),
        },
      ]
    : isLauncher
      ? [
          { label: "Undo", role: "undo" },
          { label: "Redo", role: "redo" },
        ]
      : [
          {
            label: "Undo",
            action: formatCommandMenuAction("edit.undo"),
            accelerator: "CmdOrCtrl+Z",
            enabled: false,
          },
          {
            label: "Redo",
            action: formatCommandMenuAction("edit.redo"),
            accelerator: "CmdOrCtrl+Shift+Z",
            enabled: false,
          },
        ];

  const editSubmenu: MenuItem[] = [
    ...undoRedoItems,
    { type: "separator" },
    { role: "cut" },
    { role: "copy" },
    { role: "paste" },
    { role: "selectAll" },
    { type: "separator" },
    {
      label: "Find",
      action: formatCommandMenuAction("find"),
      accelerator: "CmdOrCtrl+F",
      enabled: isEditor,
    },
    {
      label: "Find in Files...",
      action: formatCommandMenuAction("code.search"),
      accelerator: "CmdOrCtrl+Shift+F",
      enabled: isEditor,
    },
    {
      label: "Command Palette...",
      action: formatCommandMenuAction("palette"),
      accelerator: "CmdOrCtrl+K",
      enabled: isEditor,
    },
  ];

  const viewSubmenu: MenuItem[] = [
    {
      label: "Toggle Scene / Code View",
      action: formatCommandMenuAction("view.toggleCode"),
      accelerator: "CmdOrCtrl+Shift+E",
      enabled: isEditor,
    },
    { type: "separator" },
    {
      label: "Zoom In",
      action: ACTION_VIEW_ZOOM_IN,
      accelerator: "Alt+CmdOrCtrl+=",
      enabled: hasWindow,
    },
    {
      label: "Zoom Out",
      action: ACTION_VIEW_ZOOM_OUT,
      accelerator: "Alt+CmdOrCtrl+-",
      enabled: hasWindow,
    },
    {
      label: "Reset Zoom",
      action: ACTION_VIEW_ZOOM_RESET,
      accelerator: "Alt+CmdOrCtrl+0",
      enabled: hasWindow,
    },
    ...(platform === "darwin"
      ? [{ type: "separator" } as const, { role: "toggleFullScreen" }]
      : []),
  ];

  const goSubmenu: MenuItem[] = [
    {
      label: "Back",
      action: formatCommandMenuAction("navigate.back"),
      accelerator: platform === "darwin" ? "Ctrl+-" : "Alt+Left",
      enabled: isEditor && isEnabled("navigate.back", false),
    },
    {
      label: "Forward",
      action: formatCommandMenuAction("navigate.forward"),
      accelerator: platform === "darwin" ? "Ctrl+Shift+-" : "Alt+Right",
      enabled: isEditor && isEnabled("navigate.forward", false),
    },
  ];

  const playSubmenu: MenuItem[] = [
    {
      label: "Play",
      action: formatCommandMenuAction("play.toggle"),
      accelerator: "CmdOrCtrl+Enter",
      enabled: isEditor,
    },
    {
      label: "Play from Start",
      action: formatCommandMenuAction("play.fromStart"),
      accelerator: "CmdOrCtrl+Shift+Enter",
      enabled: isEditor,
    },
    { type: "separator" },
    {
      // The page routes function keys according to focus and game capture.
      label: "Play / Pause",
      action: formatCommandMenuAction("play.pause"),
      enabled: isEditor && isEnabled("play.pause", false),
    },
    {
      label: "Step Forward",
      action: formatCommandMenuAction("play.step"),
      enabled: isEditor && isEnabled("play.step", false),
    },
  ];

  const helpSubmenu: MenuItem[] = [
    {
      label: "Keyboard Shortcuts",
      action: formatCommandMenuAction("help.shortcuts"),
      enabled: isEditor,
    },
  ];

  const windowSubmenu: MenuItem[] = [
    { role: "minimize" },
    ...(platform === "darwin"
      ? [{ role: "zoom" }, { type: "separator" as const }, { role: "bringAllToFront" }]
      : []),
    { type: "separator" },
    { label: "Project Launcher...", action: ACTION_OPEN_LAUNCHER },
  ];

  return [
    ...(platform === "darwin"
      ? [
          {
            label: "Takten",
            submenu: [
              // macOS names the app in these; the role alone gives a bare "About", "Hide" and "Quit".
              { label: "About Takten", role: "about" },
              { type: "separator" as const },
              { label: "Hide Takten", role: "hide" },
              { role: "hideOthers" },
              { role: "showAll" },
              { type: "separator" as const },
              { label: "Quit Takten", role: "quit" },
            ],
          },
        ]
      : []),
    { label: "File", submenu: fileSubmenu },
    { label: "Edit", submenu: editSubmenu },
    { label: "View", submenu: viewSubmenu },
    { label: "Go", submenu: goSubmenu },
    { label: "Play", submenu: playSubmenu },
    { label: "Window", submenu: windowSubmenu },
    { label: "Help", submenu: helpSubmenu },
  ];
}

/** Builds the macOS Dock menu sharing the exact same recent project list and generation as the ApplicationMenu. */
export function buildDockMenu(
  recentProjects: readonly string[],
  menuGeneration = 1,
): readonly MenuItem[] {
  const items: MenuItem[] = recentProjects.map((dir, index) => ({
    label: formatProjectLabel(dir),
    action: formatRecentMenuAction(menuGeneration, index),
  }));
  if (items.length > 0) items.push({ type: "separator" });
  items.push({ label: "Project Launcher...", action: ACTION_OPEN_LAUNCHER });
  items.push({ label: "Open Project...", action: ACTION_OPEN_PROJECT });
  return items;
}

interface MenuSnapshot {
  readonly generation: number;
  readonly recentProjects: readonly string[];
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx]);
}

type ShellEvent =
  | { readonly _tag: "OpenLauncher" }
  | { readonly _tag: "OpenUrl"; readonly url: string }
  | { readonly _tag: "OpenPath"; readonly path: string }
  | { readonly _tag: "ChooseProject" }
  | { readonly _tag: "MenuAction"; readonly action: string }
  | { readonly _tag: "Reopen" };

export interface EditorShellOptions {
  /** URLs received synchronously during cold launch before `runEditorShell` started. */
  readonly pendingOpenUrls: string[];
  /** Subscribes to live `open-url` events after startup. */
  readonly onOpenUrl?: (listener: (url: string) => void) => () => void;
  /** Project paths passed via command-line arguments. */
  readonly initialPaths?: readonly string[];
  /** Starts the isolated editor service child process for a trusted project directory. */
  readonly startProjectService: (
    canonicalDir: string,
  ) => Effect.Effect<Service, ServiceError, Scope.Scope>;
  /** Override path for persisted shell state JSON (defaults to `<configDir>/state.json`). */
  readonly stateFile?: string;
  /** Optional override for Launcher POSIX staging root (`null` forces cross-filesystem fallback in tests). */
  readonly stateDir?: string | null;
  /** Override unsaved-close save timeout (defaults to 10s). */
  readonly saveTimeout?: Duration.Duration;
  /** Optional CLI project creator override (defaults to `@takten/cli`'s `createProject`). */
  readonly cliCreator?: CliProjectCreator;
  /** Optional default workspace scan limits. */
  readonly defaultScanOptions?: ScanWorkspaceOptions;
  /** Optional hook invoked right before atomic project creation commit (for TOCTOU verification). */
  readonly beforeCommitCreate?: (targetDir: string) => Promise<void> | void;
  /** Optional override for exclusive atomic directory publish (used to test unsupported-filesystem refusal). */
  readonly exclusivePublish?: ExclusivePublishFn;
  /** Optional Launcher loopback `/rpc` body read timeout in milliseconds. */
  readonly launcherBodyReadTimeoutMs?: number;
  /** Optional Launcher loopback `/rpc` max concurrent/queued requests. */
  readonly launcherMaxPendingRpcs?: number;
  /** Optional Launcher loopback HTTP idle timeout in seconds. */
  readonly launcherIdleTimeoutSeconds?: number;
  /** Optional fallback poll interval in milliseconds for cross-instance live trust revocation checks. */
  readonly trustWatchIntervalMs?: number;
}

const DEFAULT_TRUST_WATCH_INTERVAL_MS = 100;

type InternalOpenOutcome = OpenProjectOutcome | "leader_interrupted";

/**
 * Explicit lifecycle state machine for a single project's editor window + child service session:
 * - `opening`: reserved synchronously BEFORE any async disk lock or trust prompt so concurrent opens coalesce;
 * - `open`: live mounted `ServiceWindowHandle` and running child service fiber;
 * - `stopping`: trust revoked / shutting down; blocks re-entry until `done` resolves after the service process exits.
 */
type ProjectWindowSlot =
  | {
      readonly status: "opening";
      readonly ready: Deferred.Deferred<InternalOpenOutcome>;
      readonly done: Deferred.Deferred<void>;
      fiber: Fiber.Fiber<void, never> | null;
      loadingHandle: LoadingWindowHandle | null;
      focusedAt: number;
      pendingFocus: boolean;
      revoked: boolean;
      trustVerified: boolean;
    }
  | {
      readonly status: "open";
      readonly handle: ServiceWindowHandle;
      readonly done: Deferred.Deferred<void>;
      readonly fiber: Fiber.Fiber<void, never>;
      menuStates: Readonly<Record<string, boolean>>;
      menuSynced: boolean;
      focusedAt: number;
    }
  | {
      readonly status: "stopping";
      readonly done: Deferred.Deferred<void>;
      readonly fiber: Fiber.Fiber<void, never> | null;
      focusedAt: number;
    };

interface OpenLauncherEntry {
  handle: LauncherWindowHandle | null;
  nativeWindow: NativeWindow | null;
  focusedAt: number;
  pendingFocus: boolean;
}

type ActiveWindowTarget =
  | { readonly kind: "project"; readonly slot: ProjectWindowSlot }
  | { readonly kind: "launcher"; readonly entry: OpenLauncherEntry };

/**
 * Coordinates the desktop editor shell: Launcher window, trust gate, per-project window frame persistence,
 * menus and macOS Dock integration, cold-launch/live `open-url`, and window lifecycle.
 */
export const runEditorShell = Effect.fn("runEditorShell")(function* (options: EditorShellOptions) {
  const native = yield* Native;
  const quitChecks = yield* QuitChecks;
  const shellScope = yield* Effect.scope;
  const stateStorageOptions: StateStorageOptions = {
    allowedConfigRoot: native.configDir(),
  };
  const stateFile = options.stateFile ?? join(native.configDir(), "state.json");
  const resolvedStateFile = resolve(stateFile);
  yield* Effect.try({
    try: () => assertStateFileOutsideProjects(stateFile, undefined, stateStorageOptions),
    catch: (error) => error,
  });

  const readStateFileStampSync = (): string => {
    try {
      const info = lstatSync(resolvedStateFile, { bigint: true, throwIfNoEntry: false });
      if (info === undefined) return "missing";
      return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
    } catch {
      return "error";
    }
  };

  const openWindows = new Map<string, ProjectWindowSlot>();
  const activeDockProgress = new Map<string, number>();
  const setOwnedDockProgress = (owner: string, progress: number | null) => {
    if (progress === null) {
      if (!activeDockProgress.has(owner)) {
        if (activeDockProgress.size === 0) native.setDockProgress(null);
        return;
      }
      activeDockProgress.delete(owner);
      let latest: number | null = null;
      for (const value of activeDockProgress.values()) latest = value;
      native.setDockProgress(latest);
      return;
    }
    activeDockProgress.delete(owner);
    activeDockProgress.set(owner, progress);
    native.setDockProgress(progress);
  };
  const trustCheckSignals = yield* Queue.sliding<void>(1);

  let state: ShellState = yield* readLauncherState(stateFile, stateStorageOptions);
  // Strictly tracks ONLY the `stateFile` stamp for which ALL active project sessions have ALREADY
  // completed live trust reconciliation & teardown. Normal reads/writes NEVER advance this stamp!
  let reconciledStateStamp: string | null = null;
  let activeMenuSnapshot: MenuSnapshot = { generation: 0, recentProjects: [] };
  let lastAppliedMenuKey = "";
  let launcherWindow: OpenLauncherEntry | null = null;
  let focusCounter = 0;
  let confirmingQuit = false;

  const mostRecentActiveWindow = (): ActiveWindowTarget | undefined => {
    let best: ActiveWindowTarget | undefined;
    const focusedAtOf = (target: ActiveWindowTarget): number =>
      target.kind === "project" ? target.slot.focusedAt : target.entry.focusedAt;

    for (const slot of openWindows.values()) {
      if (slot.status === "stopping") continue;
      if (best === undefined || slot.focusedAt > focusedAtOf(best)) {
        best = { kind: "project", slot };
      }
    }
    if (
      launcherWindow !== null &&
      (best === undefined || launcherWindow.focusedAt > focusedAtOf(best))
    ) {
      best = { kind: "launcher", entry: launcherWindow };
    }
    return best;
  };

  const resolveApplicationMenuContext = (): ApplicationMenuContext => {
    const active = mostRecentActiveWindow();
    if (active === undefined) return { activeTarget: "none" };
    if (active.kind === "launcher") return { activeTarget: "launcher" };
    if (active.slot.status === "open") {
      return { activeTarget: "editor", menuStates: active.slot.menuStates };
    }
    if (active.slot.status === "opening") {
      return { activeTarget: "loading" };
    }
    return { activeTarget: "none" };
  };

  const syncApplicationMenu = (force = false) => {
    if (activeMenuSnapshot.generation < 1) return;
    const context = resolveApplicationMenuContext();
    const sortedMenuEntries = context.menuStates
      ? Object.entries(context.menuStates).sort(([a], [b]) => a.localeCompare(b))
      : [];
    const nextKey = `${activeMenuSnapshot.generation}:${context.activeTarget}:${JSON.stringify(sortedMenuEntries)}`;
    if (!force && nextKey === lastAppliedMenuKey) return;
    lastAppliedMenuKey = nextKey;
    native.setApplicationMenu(
      buildApplicationMenu(
        native.platform,
        activeMenuSnapshot.recentProjects,
        activeMenuSnapshot.generation,
        context,
      ),
    );
  };

  const hasUntrustedMonitoredSession = (trustedProjects: readonly string[]): boolean => {
    if (openWindows.size === 0) return false;
    const trustedSet = new Set(trustedProjects);
    for (const [dir, slot] of openWindows.entries()) {
      const requiresTrust =
        slot.status === "open" || (slot.status === "opening" && slot.trustVerified);
      if (requiresTrust && !trustedSet.has(dir)) {
        return true;
      }
    }
    return false;
  };

  const syncStateAndMenus = (next: ShellState, forceMenuRefresh = false) => {
    state = next;
    if (
      forceMenuRefresh ||
      !sameStringArray(activeMenuSnapshot.recentProjects, next.recentProjects)
    ) {
      const nextGeneration = activeMenuSnapshot.generation + 1;
      activeMenuSnapshot = {
        generation: nextGeneration,
        recentProjects: [...next.recentProjects],
      };
      syncApplicationMenu(true);
      if (native.platform === "darwin") {
        native.setDockMenu(buildDockMenu(activeMenuSnapshot.recentProjects, nextGeneration));
      }
    }
    // If a preemptive normal read or write observes that any running session lost trust,
    // immediately signal the trust reconciler without advancing `reconciledStateStamp`!
    if (hasUntrustedMonitoredSession(next.trustedProjects)) {
      Queue.offerUnsafe(trustCheckSignals, undefined);
    }
  };

  const readLiveState = readLauncherState(stateFile, stateStorageOptions).pipe(
    Effect.tap((live) =>
      Effect.sync(() => {
        syncStateAndMenus(live);
      }),
    ),
  );

  const mutateStateStrict = (
    delta: (diskState: ShellState) => ShellState,
    mutateOptions?: Pick<MutateLauncherStateOptions, "beforeCommit" | "onCommitted">,
  ) =>
    mutateLauncherStateLocked(stateFile, delta, {
      ...stateStorageOptions,
      ...(mutateOptions?.beforeCommit !== undefined && {
        beforeCommit: mutateOptions.beforeCommit,
      }),
      ...(mutateOptions?.onCommitted !== undefined && {
        onCommitted: mutateOptions.onCommitted,
      }),
    }).pipe(
      Effect.tap((next) =>
        Effect.sync(() => {
          syncStateAndMenus(next);
        }),
      ),
    );

  const persistStateDelta = (delta: (diskState: ShellState) => ShellState): Effect.Effect<void> =>
    mutateStateStrict(delta).pipe(
      Effect.asVoid,
      Effect.catch((error) =>
        Effect.sync(() => {
          log.error("failed to save desktop state to {stateFile}: {error}", {
            stateFile,
            error: error.message,
          });
        }),
      ),
    );

  const isProjectCurrentlyTrusted = (canonicalDir: string): Effect.Effect<boolean> =>
    readLiveState.pipe(
      Effect.map((live) => live.trustedProjects.includes(canonicalDir)),
      Effect.catch((error) => {
        log.error("failed to verify live project trust in {stateFile}: {error}", {
          stateFile,
          error: error.message,
        });
        return Effect.succeed(false);
      }),
    );

  syncStateAndMenus(state, true);

  const events = yield* Queue.unbounded<ShellEvent>();
  const stopMenu = native.onMenuAction((action) => {
    Queue.offerUnsafe(events, {
      _tag: "MenuAction",
      action,
    });
  });
  const stopReopen = native.onReopen(() => {
    Queue.offerUnsafe(events, { _tag: "Reopen" });
  });
  const stopOpenUrl = options.onOpenUrl?.((url) => {
    Queue.offerUnsafe(events, { _tag: "OpenUrl", url });
  });

  const hasAnyOpenWindow = (): boolean => {
    for (const slot of openWindows.values()) {
      if (slot.status !== "stopping") return true;
    }
    return launcherWindow !== null;
  };

  const maybeQuitWhenNoWindowsRemain = (interrupted: boolean) => {
    if (!interrupted && !confirmingQuit && !hasAnyOpenWindow()) {
      native.quit(0);
    }
  };

  const confirmQuit: QuitCheck = Effect.gen(function* () {
    confirmingQuit = true;
    try {
      // Phase 1: confirm (and save if chosen) every open window WITHOUT closing any yet.
      // Record each window's `dirtyEpoch` at approval; if any window becomes newly dirty (or a new
      // window opens) while another window's dialog/save is in flight, re-confirm before Phase 2.
      const approvedEpochs = new Map<ServiceWindowHandle, number>();
      while (true) {
        for (const slot of Array.from(openWindows.values())) {
          if (slot.status !== "open") continue;
          const handle = slot.handle;
          const previousEpoch = approvedEpochs.get(handle);
          if (previousEpoch !== undefined && handle.dirtyEpoch() === previousEpoch) continue;
          const approved = yield* handle.confirmClose();
          if (!approved) return false;
          approvedEpochs.set(handle, handle.dirtyEpoch());
        }
        const needsRecheck = Array.from(openWindows.values()).some((slot) => {
          if (slot.status !== "open") return false;
          const epoch = approvedEpochs.get(slot.handle);
          return epoch === undefined || slot.handle.dirtyEpoch() !== epoch;
        });
        if (!needsRecheck) break;
      }
      // Phase 2: every open window is synchronously verified at its approved `dirtyEpoch` — close all.
      for (const slot of Array.from(openWindows.values())) {
        if (slot.status === "open") slot.handle.closeApproved();
        else if (slot.status === "opening") slot.loadingHandle?.close();
      }
      launcherWindow?.handle?.close();
      return true;
    } finally {
      confirmingQuit = false;
    }
  });

  quitChecks.add(confirmQuit);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      quitChecks.delete(confirmQuit);
      stopMenu();
      stopReopen();
      stopOpenUrl?.();
    }),
  );

  /**
   * Transitions an active or starting project session to `stopping`, triggers immediate window unload + service teardown,
   * and awaits `Deferred.await(slot.done)` until the child editor service process has completely exited.
   */
  const terminateUntrustedProject = Effect.fnUntraced(function* (canonicalDir: string) {
    const slot = openWindows.get(canonicalDir);
    if (slot === undefined) return;
    if (slot.status === "stopping") {
      yield* Deferred.await(slot.done);
      return;
    }

    const stoppingSlot: Extract<ProjectWindowSlot, { readonly status: "stopping" }> = {
      status: "stopping",
      done: slot.done,
      fiber: slot.fiber,
      focusedAt: slot.focusedAt,
    };
    openWindows.set(canonicalDir, stoppingSlot);

    if (slot.status === "open") {
      slot.handle.revokeTrust();
    } else {
      slot.revoked = true;
      Deferred.doneUnsafe(slot.ready, Effect.succeed("cancelled" as const));
      if (slot.fiber !== null) {
        yield* Fiber.interrupt(slot.fiber);
      }
    }

    yield* Deferred.await(slot.done);
    if (openWindows.get(canonicalDir) === stoppingSlot) {
      openWindows.delete(canonicalDir);
    }
  });

  /**
   * Trust gate runs BEFORE reading any file inside `canonicalDir` or spawning any service.
   * Reserves `{ status: "opening" }` synchronously BEFORE awaiting disk state locks or dialogs
   * so concurrent requests for the same `canonicalDir` coalesce onto a single session, and uses
   * `Effect.acquireUseRelease` so fiber interruption at ANY stage removes `opening` and reaps
   * any half-started service/window resource.
   */
  const openTrustedProject = Effect.fnUntraced(function* (
    canonicalDir: string,
  ): Effect.fn.Return<OpenProjectOutcome> {
    while (true) {
      const existing = openWindows.get(canonicalDir);
      if (existing?.status === "stopping") {
        yield* Deferred.await(existing.done);
        continue;
      }
      if (existing?.status === "opening") {
        existing.focusedAt = ++focusCounter;
        if (existing.loadingHandle !== null) {
          existing.loadingHandle.focus();
          syncApplicationMenu();
        } else {
          existing.pendingFocus = true;
        }
        const firstOutcome = yield* Deferred.await(existing.ready);
        if (firstOutcome === "leader_interrupted") {
          continue;
        }
        return firstOutcome === "opened" || firstOutcome === "focused" ? "focused" : firstOutcome;
      }
      if (existing?.status === "open") {
        const stillTrusted = yield* isProjectCurrentlyTrusted(canonicalDir);
        if (stillTrusted) {
          existing.focusedAt = ++focusCounter;
          existing.handle.focus();
          syncApplicationMenu();
          return "focused";
        }
        yield* terminateUntrustedProject(canonicalDir);
        continue;
      }

      const outcome = yield* Effect.acquireUseRelease(
        // Acquire: synchronously claim the `opening` slot BEFORE any async `yield*`!
        Effect.sync(() => {
          const ready = Deferred.makeUnsafe<InternalOpenOutcome>();
          const done = Deferred.makeUnsafe<void>();
          const slot: Extract<ProjectWindowSlot, { readonly status: "opening" }> = {
            status: "opening",
            ready,
            done,
            fiber: null,
            loadingHandle: null,
            focusedAt: ++focusCounter,
            pendingFocus: false,
            revoked: false,
            trustVerified: false,
          };
          openWindows.set(canonicalDir, slot);
          return slot;
        }),
        // Use: verify/persist trust, fork `serviceWindow` into `shellScope`, and await `ready` (`onOpened`).
        (openingSlot) =>
          Effect.gen(function* () {
            const { ready, done } = openingSlot;
            const cancelOpening = (): InternalOpenOutcome => {
              if (openWindows.get(canonicalDir)?.done === done) {
                openWindows.delete(canonicalDir);
              }
              Deferred.doneUnsafe(ready, Effect.succeed("cancelled" as const));
              Deferred.doneUnsafe(done, Effect.void);
              return "cancelled";
            };

            const trustedNow = yield* isProjectCurrentlyTrusted(canonicalDir);
            if (openingSlot.revoked) {
              return cancelOpening();
            }

            let knownName: string | undefined;
            if (trustedNow) {
              openingSlot.trustVerified = true;
              const meta = readSafeProjectMetadata(canonicalDir);
              knownName = meta.status === "ok" ? meta.name : undefined;
              const openedAt = Date.now();
              yield* persistStateDelta((disk) =>
                upsertLauncherProject(disk, {
                  canonicalDir,
                  ...(knownName !== undefined && { name: knownName }),
                  lastOpenedAt: openedAt,
                  source: "opened",
                  touchRecent: true,
                }),
              );
            } else {
              const approved = yield* native.ask({
                message: `Trust and open project folder?\n${canonicalDir}\n\nOpening it will run the editor and build code inside this project.`,
                confirm: "Trust & Open",
                cancel: "Cancel",
              });
              if (!approved || openingSlot.revoked) {
                return cancelOpening();
              }
              const meta = readSafeProjectMetadata(canonicalDir);
              knownName = meta.status === "ok" ? meta.name : undefined;
              const openedAt = Date.now();
              const persisted = yield* mutateStateStrict((disk) =>
                upsertLauncherProject(withTrustedProject(disk, canonicalDir), {
                  canonicalDir,
                  ...(knownName !== undefined && { name: knownName }),
                  lastOpenedAt: openedAt,
                  source: "opened",
                  touchRecent: true,
                }),
              ).pipe(
                Effect.map((saved) => saved.trustedProjects.includes(canonicalDir)),
                Effect.catch((error) => {
                  log.error("failed to persist project trust to {stateFile}: {error}", {
                    stateFile,
                    error: error.message,
                  });
                  return Effect.succeed(false);
                }),
              );
              if (!persisted || openingSlot.revoked) {
                return cancelOpening();
              }
              openingSlot.trustVerified = true;
            }

            if (openingSlot.revoked || !(yield* isProjectCurrentlyTrusted(canonicalDir))) {
              return cancelOpening();
            }

            const frame = resolveWindowFrame(
              state.windowFrames[canonicalDir],
              native.displays(),
              native.primaryDisplay(),
            );

            yield* Effect.uninterruptible(
              Effect.gen(function* () {
                if (openingSlot.revoked) {
                  cancelOpening();
                  return;
                }
                const fiber = yield* Effect.forkIn(
                  serviceWindow({
                    title: basename(canonicalDir),
                    ...(knownName !== undefined && { projectName: knownName }),
                    frame,
                    projectKey: canonicalDir,
                    projectDir: canonicalDir,
                    start: options.startProjectService(canonicalDir),
                    ensureTrusted: isProjectCurrentlyTrusted(canonicalDir),
                    ...(options.saveTimeout !== undefined && { saveTimeout: options.saveTimeout }),
                    onLoadingOpened: (loadingHandle) => {
                      const currentSlot = openWindows.get(canonicalDir);
                      if (
                        openingSlot.revoked ||
                        currentSlot === undefined ||
                        currentSlot.done !== done ||
                        currentSlot.status === "stopping"
                      ) {
                        loadingHandle.close();
                        return;
                      }
                      // Restart reuses the trusted session after the editor has taken focus.
                      openingSlot.focusedAt = currentSlot.focusedAt;
                      openingSlot.loadingHandle = loadingHandle;
                      openWindows.set(canonicalDir, openingSlot);
                      if (openingSlot.pendingFocus) {
                        openingSlot.pendingFocus = false;
                        loadingHandle.focus();
                      }
                      syncApplicationMenu();
                    },
                    onOpened: (handle) => {
                      const currentSlot = openWindows.get(canonicalDir);
                      if (
                        openingSlot.revoked ||
                        currentSlot === undefined ||
                        currentSlot.done !== done ||
                        currentSlot.status === "stopping"
                      ) {
                        handle.revokeTrust();
                        return;
                      }
                      const openSlot: Extract<ProjectWindowSlot, { readonly status: "open" }> = {
                        status: "open",
                        handle,
                        done,
                        fiber: openingSlot.fiber!,
                        menuStates: {},
                        menuSynced: false,
                        focusedAt: openingSlot.focusedAt,
                      };
                      openWindows.set(canonicalDir, openSlot);
                      if (openingSlot.pendingFocus) {
                        openingSlot.pendingFocus = false;
                        handle.focus();
                      }
                      syncApplicationMenu();
                      Deferred.doneUnsafe(ready, Effect.succeed("opened" as const));
                    },
                    onFocused: () => {
                      const currentSlot = openWindows.get(canonicalDir);
                      if (currentSlot !== undefined && currentSlot.done === done) {
                        currentSlot.focusedAt = ++focusCounter;
                        syncApplicationMenu();
                      }
                    },
                    onMenuChange: (menuStates) => {
                      const currentSlot = openWindows.get(canonicalDir);
                      if (currentSlot?.status === "open" && currentSlot.done === done) {
                        currentSlot.menuStates = menuStates;
                        currentSlot.menuSynced = true;
                        syncApplicationMenu();
                      }
                    },
                    onFrameSave: (finalFrame) =>
                      persistStateDelta((disk) => withWindowFrame(disk, canonicalDir, finalFrame)),
                    setDockProgress: (progress) => setOwnedDockProgress(canonicalDir, progress),
                    onAction: (action) => {
                      if (action._tag === "OpenLauncher") {
                        Queue.offerUnsafe(events, { _tag: "OpenLauncher" });
                      } else if (action._tag === "OpenProject") {
                        Queue.offerUnsafe(events, { _tag: "ChooseProject" });
                      } else if (
                        action._tag === "OpenRecent" &&
                        activeMenuSnapshot.generation >= 1 &&
                        Number.isSafeInteger(action.index) &&
                        action.index >= 0
                      ) {
                        Queue.offerUnsafe(events, {
                          _tag: "MenuAction",
                          action: formatRecentMenuAction(
                            activeMenuSnapshot.generation,
                            action.index,
                          ),
                        });
                      }
                    },
                  }).pipe(
                    Effect.onExit((exit) =>
                      Effect.sync(() => {
                        const currentSlot = openWindows.get(canonicalDir);
                        if (currentSlot !== undefined && currentSlot.done === done) {
                          openWindows.delete(canonicalDir);
                        }
                        Deferred.doneUnsafe(ready, Effect.succeed("cancelled" as const));
                        Deferred.doneUnsafe(done, Effect.void);
                        const interrupted =
                          Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);
                        if (Exit.isFailure(exit) && !interrupted) {
                          log.error("editor window failed for {dir}: {cause}", {
                            dir: canonicalDir,
                            cause: exit.cause,
                          });
                        }
                        syncApplicationMenu();
                        maybeQuitWhenNoWindowsRemain(interrupted);
                      }),
                    ),
                    Effect.provideService(Native, native),
                    Effect.ignore,
                  ),
                  shellScope,
                );
                openingSlot.fiber = fiber;
                // Transition `openSlot.fiber` if `onOpened` already ran synchronously during `Effect.forkIn`.
                const postForkSlot = openWindows.get(canonicalDir);
                if (postForkSlot?.status === "open" && postForkSlot.done === done) {
                  openWindows.set(canonicalDir, { ...postForkSlot, fiber });
                }
              }),
            );

            return yield* Deferred.await(ready);
          }),
        // Release: if exited/interrupted BEFORE transitioning to `"open"`, interrupt any half-started
        // service fiber and clear the `"opening"` slot so subsequent opens never deadlock.
        (openingSlot, exit) =>
          Effect.gen(function* () {
            const currentSlot = openWindows.get(canonicalDir);
            if (currentSlot === undefined || currentSlot.done !== openingSlot.done) {
              return;
            }
            if (currentSlot.status === "open" || currentSlot.status === "stopping") {
              return;
            }
            if (openingSlot.fiber !== null) {
              yield* Fiber.interrupt(openingSlot.fiber);
            }
            if (openWindows.get(canonicalDir)?.done === openingSlot.done) {
              openWindows.delete(canonicalDir);
            }
            const interrupted =
              Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) && !openingSlot.revoked;
            Deferred.doneUnsafe(
              openingSlot.ready,
              Effect.succeed(
                interrupted ? ("leader_interrupted" as const) : ("cancelled" as const),
              ),
            );
            Deferred.doneUnsafe(openingSlot.done, Effect.void);
          }),
      );

      if (outcome === "leader_interrupted") {
        continue;
      }
      return outcome;
    }
  });

  // Cross-instance live trust revocation monitor:
  // Polls a lightweight `lstatSync` metadata stamp (`dev:ino:size:mtimeNs:ctimeNs`) on `resolvedStateFile`
  // only while a project session is live (`hasMonitoredProjectSession()`), avoiding macOS CoreServices
  // `FSEventStreamStop` teardowns while immediately reading & revoking untrusted sessions on external edits.
  const hasMonitoredProjectSession = (): boolean => {
    for (const slot of openWindows.values()) {
      if (slot.status === "open" || (slot.status === "opening" && slot.trustVerified)) {
        return true;
      }
    }
    return false;
  };

  const watchPollMs = Math.max(20, options.trustWatchIntervalMs ?? DEFAULT_TRUST_WATCH_INTERVAL_MS);
  const trustPollTimer = setInterval(() => {
    if (!hasMonitoredProjectSession()) return;
    const currentStamp = readStateFileStampSync();
    if (currentStamp !== reconciledStateStamp || currentStamp === "error") {
      Queue.offerUnsafe(trustCheckSignals, undefined);
    }
  }, watchPollMs);
  trustPollTimer.unref?.();

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      clearInterval(trustPollTimer);
    }),
  );

  yield* Effect.forkIn(
    Effect.forever(
      Effect.gen(function* () {
        yield* Queue.take(trustCheckSignals);
        const stampBeforeRead = readStateFileStampSync();
        const readOutcome = yield* readLiveState.pipe(
          Effect.map((live) => ({ ok: true as const, trustedSet: new Set(live.trustedProjects) })),
          Effect.catch((error) => {
            log.error("failed to read live state during cross-instance state sync: {error}", {
              error: error.message,
            });
            return Effect.succeed({ ok: false as const, trustedSet: new Set<string>() });
          }),
        );
        for (const [dir, slot] of Array.from(openWindows.entries())) {
          const requiresTrust =
            slot.status === "open" || (slot.status === "opening" && slot.trustVerified);
          if (requiresTrust && !readOutcome.trustedSet.has(dir)) {
            log.warn("detected external trust revocation for {dir}; terminating editor session", {
              dir,
            });
            yield* terminateUntrustedProject(dir);
          }
        }
        // Advance `reconciledStateStamp` ONLY AFTER all affected running sessions have completed
        // full teardown AND `resolvedStateFile` still has the exact `stampBeforeRead`!
        if (
          readOutcome.ok &&
          stampBeforeRead !== "error" &&
          readStateFileStampSync() === stampBeforeRead
        ) {
          reconciledStateStamp = stampBeforeRead;
        }
      }),
    ),
    shellScope,
  );

  const launcherLayer = makeLauncherServiceLayer({
    bridge: {
      getState: () => readLiveState,
      updateState: mutateStateStrict,
      isProjectOpen: (canonicalDir) => {
        const slot = openWindows.get(canonicalDir);
        return slot !== undefined && slot.status !== "stopping";
      },
      openProjectWindow: openTrustedProject,
      terminateUntrustedProject,
    },
    stateDir: options.stateDir !== undefined ? options.stateDir : dirname(resolvedStateFile),
    ...(options.cliCreator !== undefined && { cliCreator: options.cliCreator }),
    ...(options.defaultScanOptions !== undefined && {
      defaultScanOptions: options.defaultScanOptions,
    }),
    ...(options.beforeCommitCreate !== undefined && {
      beforeCommitCreate: options.beforeCommitCreate,
    }),
    ...(options.exclusivePublish !== undefined && {
      exclusivePublish: options.exclusivePublish,
    }),
  }).pipe(Layer.provide(Layer.succeed(Native, native)));

  const openOrFocusLauncher = Effect.fnUntraced(function* () {
    if (launcherWindow !== null) {
      launcherWindow.focusedAt = ++focusCounter;
      if (launcherWindow.handle !== null) launcherWindow.handle.focus();
      else launcherWindow.pendingFocus = true;
      syncApplicationMenu();
      return;
    }

    const liveState = yield* readLiveState.pipe(Effect.catch(() => Effect.succeed(state)));
    const frame = resolveLauncherWindowFrame(
      liveState.launcherFrame,
      native.displays(),
      native.primaryDisplay(),
    );
    const entry: OpenLauncherEntry = {
      handle: null,
      nativeWindow: null,
      focusedAt: ++focusCounter,
      pendingFocus: false,
    };
    launcherWindow = entry;

    const launcherNative = Native.of({
      ...native,
      createWindow: (windowOptions) => {
        const win = native.createWindow(windowOptions);
        entry.nativeWindow = win;
        return win;
      },
    });

    yield* Effect.forkIn(
      openLauncherWindow({
        frame,
        ...(options.launcherBodyReadTimeoutMs !== undefined && {
          bodyReadTimeoutMs: options.launcherBodyReadTimeoutMs,
        }),
        ...(options.launcherMaxPendingRpcs !== undefined && {
          maxPendingRpcs: options.launcherMaxPendingRpcs,
        }),
        ...(options.launcherIdleTimeoutSeconds !== undefined && {
          idleTimeoutSeconds: options.launcherIdleTimeoutSeconds,
        }),
        onOpened: (handle) => {
          entry.handle = handle;
          if (entry.pendingFocus) {
            entry.pendingFocus = false;
            handle.focus();
          }
          syncApplicationMenu();
        },
        onFocused: () => {
          entry.focusedAt = ++focusCounter;
          syncApplicationMenu();
        },
        setDockProgress: (progress) => setOwnedDockProgress("launcher", progress),
        onFrameSave: (finalFrame) =>
          persistStateDelta((disk) => withLauncherFrame(disk, finalFrame)),
      }).pipe(
        Effect.provide(launcherLayer),
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (launcherWindow === entry) {
              launcherWindow = null;
            }
            const interrupted = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);
            if (Exit.isFailure(exit) && !interrupted) {
              log.error("launcher window failed: {cause}", { cause: exit.cause });
            }
            syncApplicationMenu();
            maybeQuitWhenNoWindowsRemain(interrupted);
          }),
        ),
        Effect.provideService(Native, launcherNative),
        Effect.ignore,
      ),
      shellScope,
    );
  });

  const resolveDirOrLogIo = (
    rawInput: string,
    resolveFn: () => string | null,
  ):
    | { readonly status: "ok"; readonly canonical: string | null }
    | { readonly status: "io_error" } => {
    try {
      return { status: "ok", canonical: resolveFn() };
    } catch (error) {
      log.error("failed to resolve project directory {target}: {error}", {
        target: rawInput,
        error: error instanceof Error ? error.message : String(error),
      });
      return { status: "io_error" };
    }
  };

  const chooseAndOpen = Effect.fnUntraced(function* () {
    const picked = yield* native.chooseDirectory();
    if (picked === null) return;
    const resolved = resolveDirOrLogIo(picked, () => resolveProjectDirectory(picked));
    if (resolved.status === "io_error") return;
    if (resolved.canonical === null) {
      log.warn("selected path is not an accessible directory: {picked}", { picked });
      return;
    }
    yield* openTrustedProject(resolved.canonical);
  });

  // Drain synchronously buffered cold-launch `open-url` events first, then CLI args.
  const bufferedUrls = options.pendingOpenUrls.splice(0);
  const initialPaths = options.initialPaths ?? [];
  for (const url of bufferedUrls) {
    Queue.offerUnsafe(events, { _tag: "OpenUrl", url });
  }
  for (const path of initialPaths) {
    Queue.offerUnsafe(events, { _tag: "OpenPath", path });
  }
  if (bufferedUrls.length === 0 && initialPaths.length === 0) {
    Queue.offerUnsafe(events, { _tag: "OpenLauncher" });
  }

  const requestCloseActiveWindow = () => {
    const active = mostRecentActiveWindow();
    if (active?.kind === "project") {
      if (active.slot.status === "open") active.slot.handle.requestClose();
      else if (active.slot.status === "opening") active.slot.loadingHandle?.requestClose();
    } else if (active?.kind === "launcher") {
      active.entry.handle?.requestClose();
    }
  };

  const applyActiveZoom = (mode: "in" | "out" | "reset") => {
    const active = mostRecentActiveWindow();
    const target =
      active?.kind === "project"
        ? active.slot.status === "open"
          ? active.slot.handle
          : active.slot.status === "opening"
            ? active.slot.loadingHandle
            : null
        : active?.kind === "launcher"
          ? active.entry.nativeWindow
          : null;
    if (!target) return;
    if (mode === "reset") {
      target.setPageZoom(1);
      return;
    }
    const currentZoom = target.getPageZoom();
    const delta = mode === "in" ? PAGE_ZOOM_STEP : -PAGE_ZOOM_STEP;
    target.setPageZoom(clampPageZoom(currentZoom + delta));
  };

  yield* Effect.forever(
    Effect.gen(function* () {
      const event = yield* Queue.take(events);
      switch (event._tag) {
        case "OpenLauncher":
          yield* openOrFocusLauncher();
          break;
        case "OpenUrl": {
          const resolved = resolveDirOrLogIo(event.url, () => parseOpenUrlPath(event.url));
          if (resolved.status === "io_error") break;
          if (resolved.canonical === null) {
            log.warn("invalid or missing open-url target, falling back to folder picker: {url}", {
              url: event.url,
            });
            yield* chooseAndOpen();
            break;
          }
          yield* openTrustedProject(resolved.canonical);
          break;
        }
        case "OpenPath": {
          const resolved = resolveDirOrLogIo(event.path, () => resolveProjectDirectory(event.path));
          if (resolved.status === "io_error") break;
          if (resolved.canonical === null) {
            log.warn("project path not found, falling back to folder picker: {path}", {
              path: event.path,
            });
            yield* chooseAndOpen();
            break;
          }
          yield* openTrustedProject(resolved.canonical);
          break;
        }
        case "ChooseProject":
          yield* chooseAndOpen();
          break;
        case "Reopen": {
          const active = mostRecentActiveWindow();
          if (active !== undefined) {
            if (active.kind === "project") {
              active.slot.focusedAt = ++focusCounter;
              if (active.slot.status === "open") active.slot.handle.focus();
              else if (active.slot.status === "opening") {
                if (active.slot.loadingHandle !== null) active.slot.loadingHandle.focus();
                else active.slot.pendingFocus = true;
              }
            } else {
              active.entry.focusedAt = ++focusCounter;
              if (active.entry.handle !== null) active.entry.handle.focus();
              else active.entry.pendingFocus = true;
            }
            syncApplicationMenu();
          } else {
            yield* openOrFocusLauncher();
          }
          break;
        }
        case "MenuAction": {
          if (event.action === ACTION_OPEN_LAUNCHER) {
            yield* openOrFocusLauncher();
          } else if (event.action === ACTION_OPEN_PROJECT) {
            yield* chooseAndOpen();
          } else if (event.action === ACTION_CLOSE_WINDOW) {
            requestCloseActiveWindow();
          } else if (event.action === ACTION_VIEW_ZOOM_IN) {
            applyActiveZoom("in");
          } else if (event.action === ACTION_VIEW_ZOOM_OUT) {
            applyActiveZoom("out");
          } else if (event.action === ACTION_VIEW_ZOOM_RESET) {
            applyActiveZoom("reset");
          } else if (event.action === ACTION_QUIT) {
            const approved = yield* confirmQuit;
            if (approved) native.quit(0);
          } else {
            const command = parseCommandMenuAction(event.action);
            if (command !== null) {
              if (command === "window.closeWindow") {
                requestCloseActiveWindow();
              } else if (command === "window.closeTabOrWindow") {
                const active = mostRecentActiveWindow();
                if (active?.kind === "launcher") {
                  requestCloseActiveWindow();
                } else if (
                  active?.kind === "project" &&
                  active.slot.status === "open" &&
                  active.slot.menuSynced
                ) {
                  active.slot.handle.sendMenuCommand(command);
                }
              } else {
                const active = mostRecentActiveWindow();
                if (active?.kind === "project" && active.slot.status === "open") {
                  active.slot.handle.sendMenuCommand(command);
                }
              }
              break;
            }
            const parsed = parseRecentMenuAction(event.action);
            if (parsed === null || parsed.generation !== activeMenuSnapshot.generation) {
              break;
            }
            const target = activeMenuSnapshot.recentProjects[parsed.index];
            if (target === undefined) break;
            const resolved = resolveDirOrLogIo(target, () => resolveProjectDirectory(target));
            if (resolved.status === "io_error") break;
            if (resolved.canonical === null) {
              log.warn("recent project no longer exists, falling back to folder picker: {target}", {
                target,
              });
              yield* chooseAndOpen();
            } else {
              yield* openTrustedProject(resolved.canonical);
            }
          }
          break;
        }
      }
    }),
  );
});
