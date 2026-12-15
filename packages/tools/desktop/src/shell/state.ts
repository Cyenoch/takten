import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "@takten/log";
import { Result, Schema } from "effect";

import {
  assertStateFileOutsideProjects,
  detectMissingProjects,
  EMPTY_SHELL_STATE,
  inspectProjectHealth,
  LauncherProjectEntry,
  LauncherStateError,
  LauncherStateErrorReason,
  MAX_RECENT_PROJECTS,
  MAX_STATE_FILE_BYTES,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  mutateLauncherStateLocked,
  normalizeAlias,
  normalizeShellState,
  normalizeTagList,
  ProjectSource,
  ProjectTag,
  readLauncherState,
  readStateTextSafeSync,
  rebindProjectDirectory,
  removeRecentProject,
  revokeTrustedProject,
  SavedFrame,
  setProjectAlias,
  setProjectTags,
  ShellState,
  togglePinProject,
  upsertLauncherProject,
  withLauncherFrame,
  writeLauncherState,
  writeStateFileAtomicSync,
  type MissingProjectInfo,
  type MutateLauncherStateOptions,
  type ProjectDiskInspection,
  type ProjectHealth,
  type StateStorageOptions,
  type UpsertLauncherProjectInput,
} from "./launcherState";
import type { DisplayWorkArea, Frame } from "./native";

const log = logger("desktop");

const DEFAULT_WINDOW_WIDTH = 1280;
const DEFAULT_WINDOW_HEIGHT = 800;
const DEFAULT_LAUNCHER_WIDTH = 960;
const DEFAULT_LAUNCHER_HEIGHT = 640;
const MIN_VISIBLE_OVERLAP_X = 100;
const MIN_VISIBLE_OVERLAP_Y = 60;

export {
  assertStateFileOutsideProjects,
  detectMissingProjects,
  EMPTY_SHELL_STATE,
  inspectProjectHealth,
  LauncherProjectEntry,
  LauncherStateError,
  LauncherStateErrorReason,
  MAX_RECENT_PROJECTS,
  MAX_STATE_FILE_BYTES,
  mutateLauncherStateLocked,
  normalizeAlias,
  normalizeShellState,
  normalizeTagList,
  ProjectSource,
  ProjectTag,
  readLauncherState,
  rebindProjectDirectory,
  removeRecentProject,
  revokeTrustedProject,
  SavedFrame,
  setProjectAlias,
  setProjectTags,
  ShellState,
  togglePinProject,
  upsertLauncherProject,
  withLauncherFrame,
  writeLauncherState,
  type MissingProjectInfo,
  type MutateLauncherStateOptions,
  type ProjectDiskInspection,
  type ProjectHealth,
  type StateStorageOptions,
  type UpsertLauncherProjectInput,
};

/**
 * Synchronous cold-launch `open-url` buffer used by `main.ts` so its very first executable
 * statement registers `events.on("open-url", recordColdLaunchOpenUrl)` with zero prior setup.
 */
export const coldLaunchOpenUrls: string[] = [];
let activeOpenUrlForwarder: ((url: string) => void) | null = null;

export function recordColdLaunchOpenUrl(event: {
  readonly data?: { readonly url?: unknown };
}): void {
  const url = event?.data?.url;
  if (typeof url !== "string") return;
  if (activeOpenUrlForwarder !== null) activeOpenUrlForwarder(url);
  else coldLaunchOpenUrls.push(url);
}

export function subscribeColdLaunchOpenUrl(listener: (url: string) => void): () => void {
  activeOpenUrlForwarder = listener;
  return () => {
    if (activeOpenUrlForwarder === listener) activeOpenUrlForwarder = null;
  };
}

/**
 * Collects initial project paths from CLI arguments and `TAKTEN_PROJECT_DIR` (used when macOS
 * `open -n <appBundle>` launches Electrobun whose Worker does not forward `launcher` argv).
 */
export function resolveInitialProjectPaths(
  argv: readonly string[],
  envProjectDir?: string,
): string[] {
  const fromArgs = argv.slice(2).filter((arg) => !arg.startsWith("-"));
  const fromEnv =
    envProjectDir !== undefined && envProjectDir.trim().length > 0 ? [envProjectDir] : [];
  return [...new Set([...fromArgs, ...fromEnv])];
}

/**
 * Locates the editor service entrypoint in both packaged (`Resources/app/bun/editor-service.js`)
 * and monorepo development (`../../../editor/src/service.ts`) layouts.
 */
export function resolveEditorServiceEntry(
  baseUrl: string | URL,
  options: {
    readonly envOverride?: string | undefined;
    readonly exists?: (path: string) => boolean;
  } = {},
): string {
  const exists = options.exists ?? existsSync;
  const candidates: string[] = [];
  if (options.envOverride && options.envOverride.length > 0) {
    candidates.push(options.envOverride);
  }
  candidates.push(
    fileURLToPath(new URL("./editor-service.js", baseUrl)),
    fileURLToPath(new URL("../editor-service.js", baseUrl)),
    fileURLToPath(new URL("../../../editor/src/service.ts", baseUrl)),
  );
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  throw new Error(
    `editor service entrypoint not found; searched:\n${candidates.map((p) => `  - ${p}`).join("\n")}`,
  );
}

/**
 * Locates `@takten/cli`'s `newProject.ts` module in both monorepo development and packaged editor
 * layouts without modifying `packages/tools/cli/**`.
 */
export function resolveCliNewProjectEntry(
  baseUrl: string | URL,
  options: {
    readonly envOverride?: string | undefined;
    readonly exists?: (path: string) => boolean;
    readonly readText?: (path: string) => string;
  } = {},
): string {
  const exists = options.exists ?? existsSync;
  const readText = options.readText ?? ((path: string) => readFileSync(path, "utf8"));
  const candidates: string[] = [];
  if (options.envOverride && options.envOverride.length > 0) {
    candidates.push(options.envOverride);
  }
  candidates.push(fileURLToPath(new URL("../../../cli/src/newProject.ts", baseUrl)));

  for (const rel of ["./editor-service.js", "../editor-service.js"]) {
    const launcherPath = fileURLToPath(new URL(rel, baseUrl));
    if (!exists(launcherPath)) continue;
    try {
      const content = readText(launcherPath);
      const match = /from\s+("(?:[^"\\]|\\.)*")/.exec(content);
      if (match?.[1] !== undefined) {
        const editorServiceSource = JSON.parse(match[1]) as string;
        candidates.push(resolve(editorServiceSource, "../../../cli/src/newProject.ts"));
      }
    } catch {
      // Fall through to remaining candidates.
    }
  }

  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  throw new Error(
    `cli newProject module not found; searched:\n${candidates.map((p) => `  - ${p}`).join("\n")}`,
  );
}

const decodeShellState = Schema.decodeUnknownResult(ShellState);

/** Loads persisted shell preferences from the user config directory (never inside any project). */
export function loadShellState(stateFile: string, options?: StateStorageOptions): ShellState {
  let raw: string | null;
  try {
    raw = readStateTextSafeSync(stateFile, options);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return EMPTY_SHELL_STATE;
    log.warn("could not read desktop state file {stateFile}: {error}", {
      stateFile,
      error: error instanceof Error ? error.message : String(error),
    });
    return EMPTY_SHELL_STATE;
  }
  if (raw === null) return EMPTY_SHELL_STATE;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    log.warn("ignoring corrupt JSON in desktop state file {stateFile}", { stateFile });
    return EMPTY_SHELL_STATE;
  }

  const decoded = decodeShellState(parsed);
  if (Result.isFailure(decoded)) {
    log.warn("ignoring invalid schema in desktop state file {stateFile}", { stateFile });
    return EMPTY_SHELL_STATE;
  }
  return normalizeShellState(decoded.success);
}

/** Atomically persists shell preferences into the user config directory. */
export function saveShellState(
  stateFile: string,
  state: ShellState,
  options?: StateStorageOptions,
): void {
  const normalized = normalizeShellState(state);
  writeStateFileAtomicSync(stateFile, normalized, options);
}

export function withTrustedProject(state: ShellState, canonicalDir: string): ShellState {
  if (state.trustedProjects.includes(canonicalDir)) return state;
  return {
    ...state,
    trustedProjects: [...state.trustedProjects, canonicalDir],
  };
}

export function withRecentProject(
  state: ShellState,
  canonicalDir: string,
  lastOpenedAt: number | null = Date.now(),
): ShellState {
  return upsertLauncherProject(state, {
    canonicalDir,
    lastOpenedAt,
    source: "opened",
    touchRecent: true,
  });
}

export function withWindowFrame(state: ShellState, canonicalDir: string, frame: Frame): ShellState {
  if (
    typeof frame.x !== "number" ||
    typeof frame.y !== "number" ||
    !Number.isFinite(frame.x) ||
    !Number.isFinite(frame.y) ||
    !Number.isFinite(frame.width) ||
    !Number.isFinite(frame.height) ||
    frame.width < MIN_WINDOW_WIDTH ||
    frame.height < MIN_WINDOW_HEIGHT
  ) {
    return state;
  }
  return {
    ...state,
    windowFrames: {
      ...state.windowFrames,
      [canonicalDir]: {
        x: Math.round(frame.x),
        y: Math.round(frame.y),
        width: Math.round(frame.width),
        height: Math.round(frame.height),
      },
    },
  };
}

/** Centered default frame on the primary display work area. */
export function centeredDefaultFrame(
  primary: DisplayWorkArea,
  preferred: { readonly width: number; readonly height: number } = {
    width: DEFAULT_WINDOW_WIDTH,
    height: DEFAULT_WINDOW_HEIGHT,
  },
): SavedFrame {
  const width = Math.min(preferred.width, Math.max(MIN_WINDOW_WIDTH, primary.width));
  const height = Math.min(preferred.height, Math.max(MIN_WINDOW_HEIGHT, primary.height));
  return {
    x: primary.x + Math.round((primary.width - width) / 2),
    y: primary.y + Math.round((primary.height - height) / 2),
    width,
    height,
  };
}

export function centeredLauncherFrame(primary: DisplayWorkArea): SavedFrame {
  return centeredDefaultFrame(primary, {
    width: DEFAULT_LAUNCHER_WIDTH,
    height: DEFAULT_LAUNCHER_HEIGHT,
  });
}

function overlapsDisplay(frame: SavedFrame, display: DisplayWorkArea): boolean {
  const overlapX =
    Math.min(frame.x + frame.width, display.x + display.width) - Math.max(frame.x, display.x);
  const overlapY =
    Math.min(frame.y + frame.height, display.y + display.height) - Math.max(frame.y, display.y);
  const minX = Math.min(MIN_VISIBLE_OVERLAP_X, frame.width);
  const minY = Math.min(MIN_VISIBLE_OVERLAP_Y, frame.height);
  return overlapX >= minX && overlapY >= minY;
}

/**
 * Returns `saved` if it meaningfully overlaps at least one active display's workArea;
 * otherwise falls back to a centered frame on the primary display.
 */
export function resolveWindowFrame(
  saved: SavedFrame | undefined,
  displays: readonly DisplayWorkArea[],
  primary: DisplayWorkArea,
): SavedFrame {
  if (saved !== undefined && displays.some((display) => overlapsDisplay(saved, display))) {
    return saved;
  }
  return centeredDefaultFrame(primary);
}

export function resolveLauncherWindowFrame(
  saved: SavedFrame | undefined,
  displays: readonly DisplayWorkArea[],
  primary: DisplayWorkArea,
): SavedFrame {
  if (saved !== undefined && displays.some((display) => overlapsDisplay(saved, display))) {
    return saved;
  }
  return centeredLauncherFrame(primary);
}

/**
 * Resolves an existing directory path to its canonical realpath without reading any file inside it.
 * Returns `null` ONLY on benign missing/non-directory/symlink-loop/permission/invalid-path outcomes,
 * and rethrows real kernel I/O errors (`EIO`, `EBADF`, `EMFILE`, `ERROR_IO_DEVICE`, etc.).
 */
export function resolveProjectDirectory(dirPath: string): string | null {
  if (dirPath.length === 0 || dirPath.includes("\0")) return null;
  try {
    const canonical = realpathSync(dirPath);
    return statSync(canonical).isDirectory() ? canonical : null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (
      code === "ENOENT" ||
      code === "ENOTDIR" ||
      code === "ELOOP" ||
      code === "EACCES" ||
      code === "EPERM" ||
      code === "EINVAL" ||
      code === "ENAMETOOLONG"
    ) {
      return null;
    }
    throw err;
  }
}

/**
 * Validates an `open-url` payload from the OS/Dock: accepts ONLY canonical local `file://` URLs
 * without query (`?`) or fragment (`#`) pointing to an existing directory, returning its realpath or `null`.
 */
export function parseOpenUrlPath(rawUrl: string): string | null {
  if (!rawUrl.startsWith("file://") || rawUrl.includes("\0")) return null;
  if (rawUrl.includes("?") || rawUrl.includes("#")) return null;
  const parsed = URL.parse(rawUrl);
  if (parsed === null || parsed.protocol !== "file:") return null;
  if (parsed.search !== "" || parsed.hash !== "") return null;
  if (parsed.hostname !== "" && parsed.hostname !== "localhost") return null;
  let fsPath: string;
  try {
    fsPath = fileURLToPath(parsed);
  } catch {
    return null;
  }
  return resolveProjectDirectory(fsPath);
}
