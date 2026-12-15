import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  type BigIntStats,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { logger } from "@takten/log";

import { atExit } from "./tempDir";

const log = logger("webview");

export interface WebViewOptions {
  readonly width: number;
  readonly height: number;
  /** Default: only where the system has no WebKit for it, so everywhere but on macOS. */
  readonly chrome?: boolean;
}

/** Views that are open or about to be. */
let users = 0;
let unregisterExit: (() => void) | undefined;
/** Whether the browser of an earlier view was ended. */
let ended = false;
/** Bun starts one Chrome for all views, with the profile of the first, and never removes a profile of its own. */
let profile: string | undefined;
/** Profiles retired when views closed that have not yet been confirmed deleted (`lstatIn(dir) === undefined`). */
const pendingProfiles = new Set<string>();
/** Chrome socket folders retired when views closed that have not yet been confirmed cleaned or disowned. */
const pendingSockets = new Map<string, SocketFolder>();

function chromeProfile(): string {
  profile ??= mkdtempSync(join(tmpdir(), "engine-chrome-"));
  return profile;
}

const SOCKET = "SingletonSocket";
/** Chrome writes the same one into the profile and next to the socket. */
const COOKIE = "SingletonCookie";
/** `<host>-<pid>` of the Chrome that has the profile. */
const LOCK = "SingletonLock";

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

/** Undefined if there is nothing there. Big, so that no inode loses digits. */
function lstatIn(path: string): BigIntStats | undefined {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

/** Undefined if there is no link there. */
function linkAt(path: string): string | undefined {
  if (lstatIn(path)?.isSymbolicLink() !== true) return undefined;
  return readlinkSync(path);
}

/** Only a process that is surely gone or has ended is not alive: one of another user is. */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
    throw error;
  }
  // Chrome is a child of this process, and stays a zombie until the event loop collects it, which waiting here prevents.
  const { exitCode, stdout } = Bun.spawnSync(["/bin/ps", "-o", "stat=", "-p", String(pid)]);
  return exitCode !== 0 || !stdout.toString().trim().startsWith("Z");
}

/** Where Chrome makes its socket folders, by their real path, and how it names them there. None where unknown. */
interface ChromeTemp {
  readonly roots: readonly string[];
  readonly name: RegExp;
}

let chromeTemp: ChromeTemp | undefined;

function darwinUserTemp(): string[] {
  const { exitCode, stdout } = Bun.spawnSync(["/usr/bin/getconf", "DARWIN_USER_TEMP_DIR"]);
  const darwinDir = exitCode === 0 ? stdout.toString().trim() : "";
  const candidates = [process.env["MAC_CHROMIUM_TMPDIR"]?.trim() ?? "", darwinDir];
  return [
    ...new Set(
      candidates.filter((dir) => dir !== "" && existsSync(dir)).map((dir) => realpathSync(dir)),
    ),
  ];
}

function chromeTempRoots(): ChromeTemp {
  chromeTemp ??=
    process.platform === "darwin"
      ? {
          roots: darwinUserTemp(),
          name: /^(?:com\.google\.Chrome\.|org\.chromium\.Chromium\.)[A-Za-z0-9._-]+$/,
        }
      : process.platform === "linux"
        ? {
            roots: [
              ...new Set(
                [tmpdir(), "/tmp"].filter((dir) => existsSync(dir)).map((dir) => realpathSync(dir)),
              ),
            ],
            name: /^\.?(?:com\.google\.Chrome\.|org\.chromium\.Chromium\.)[A-Za-z0-9._-]+$/,
          }
        : { roots: [], name: /$^/ };
  return chromeTemp;
}

/**
 * The folder, if it is a real one of this user that Chrome would make: named like its socket folders, right in its
 * temporary folder.
 */
function chromeFolderAt(folder: string): BigIntStats | undefined {
  const { roots, name } = chromeTempRoots();
  const stats = lstatIn(folder);
  return name.test(basename(folder)) &&
    stats?.isDirectory() === true &&
    (process.getuid === undefined || stats.uid === BigInt(process.getuid())) &&
    roots.includes(realpathSync(dirname(folder)))
    ? stats
    : undefined;
}

/** The Chrome that holds the profile, if it runs on this computer now. */
function lockingPid(dir: string): number | undefined {
  const lock = linkAt(join(dir, LOCK));
  if (lock === undefined) return undefined;
  const [, host, digits] = /^(.+)-(\d+)$/.exec(lock) ?? [];
  const pid = Number(digits);
  return host === hostname() && pid > 0 && Number.isSafeInteger(pid) && isPidAlive(pid)
    ? pid
    : undefined;
}

/** The socket folder of one Chrome, and the socket in it. */
interface SocketFolder {
  readonly folder: string;
  /** Of the folder, which another may take the place of. */
  readonly folderDev: bigint;
  readonly folderIno: bigint;
  /** What the profile's and the folder's `SingletonCookie` link to. */
  readonly cookie: string;
  /** Of the Chrome that made it. */
  readonly pid: number;
  readonly dev: bigint;
  readonly ino: bigint;
}

/**
 * Chrome keeps the socket of a profile in a folder of the system's temporary folder, whatever `TMPDIR` says, and only
 * removes it when it ends by itself. The profile links to the socket, and the folder has the cookie of the profile.
 * Undefined unless the profile links to a socket in a folder that Chrome makes, of this user, with that cookie, and the
 * Chrome that holds the profile runs.
 */
function socketFolderOf(dir: string): SocketFolder | undefined {
  const socket = linkAt(join(dir, SOCKET));
  if (socket === undefined || !isAbsolute(socket) || basename(socket) !== SOCKET) return undefined;
  const folder = dirname(socket);
  const folderStats = chromeFolderAt(folder);
  const socketStats = lstatIn(socket);
  if (folderStats === undefined || socketStats?.isSocket() !== true) return undefined;
  const cookie = linkAt(join(dir, COOKIE));
  if (cookie === undefined || linkAt(join(folder, COOKIE)) !== cookie) return undefined;
  const pid = lockingPid(dir);
  if (pid === undefined) return undefined;
  return {
    folder,
    folderDev: folderStats.dev,
    folderIno: folderStats.ino,
    cookie,
    pid,
    dev: socketStats.dev,
    ino: socketStats.ino,
  };
}

/**
 * Of the Chrome that runs, taken when it had started: what its profile links to later may have been changed by others,
 * and the folder it leads to is then not this Chrome's.
 */
let trackedSocket: SocketFolder | undefined;

/** Removes the file if it is still what `is` says. */
function unlinkIf(path: string, is: (stats: BigIntStats) => boolean): void {
  const stats = lstatIn(path);
  if (stats === undefined || !is(stats)) return;
  try {
    unlinkSync(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

/**
 * Removes the socket and cookie of the Chrome that has ended, and the folder once nothing else is in it: anything else
 * is not Chrome's. Nothing at all unless the folder, and the socket and cookie that are left, are still what they were.
 */
function removeSocketFolder(target: SocketFolder): "done" | "retry" {
  const { folder, folderDev, folderIno, cookie, pid, dev, ino } = target;
  if (lstatIn(folder) === undefined) return "done";
  if (isPidAlive(pid)) {
    log.warn("kept {folder}: its Chrome {pid} still runs", { folder, pid });
    return "retry";
  }
  const folderStats = chromeFolderAt(folder);
  const socketFile = join(folder, SOCKET);
  const socketStats = lstatIn(socketFile);
  const cookieFile = join(folder, COOKIE);
  if (
    folderStats?.dev !== folderDev ||
    folderStats.ino !== folderIno ||
    (socketStats !== undefined &&
      (!socketStats.isSocket() || socketStats.dev !== dev || socketStats.ino !== ino)) ||
    (lstatIn(cookieFile) !== undefined && linkAt(cookieFile) !== cookie)
  ) {
    log.warn("kept {folder}: it is no longer the socket folder of this Chrome", { folder });
    return "done";
  }
  unlinkIf(socketFile, (stats) => stats.isSocket() && stats.dev === dev && stats.ino === ino);
  unlinkIf(cookieFile, (stats) => stats.isSymbolicLink() && readlinkSync(cookieFile) === cookie);
  try {
    rmdirSync(folder);
  } catch (error) {
    if (isMissing(error)) return "done";
    if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error;
    log.warn("kept {folder}: there is more in it than the socket of Chrome", { folder });
  }
  return "done";
}

function hasPendingCleanup(): boolean {
  return (
    users > 0 ||
    profile !== undefined ||
    trackedSocket !== undefined ||
    pendingProfiles.size > 0 ||
    pendingSockets.size > 0
  );
}

function releaseExitHookIfClean(): void {
  if (!hasPendingCleanup() && unregisterExit !== undefined) {
    const forget = unregisterExit;
    unregisterExit = undefined;
    forget();
  }
}

function matchesTrackedProfile(args: string, profiles: ReadonlySet<string>): boolean {
  for (const dir of profiles) {
    for (const flag of [`--user-data-dir=${dir}`, `--database=${dir}`]) {
      const idx = args.indexOf(flag);
      if (idx === -1) continue;
      const next = args[idx + flag.length];
      if (next === undefined || next === "/" || next === " " || next === "\t") return true;
    }
  }
  return false;
}

/**
 * Returns live (non-zombie) PIDs belonging strictly to `pendingSockets` (its main PID and descendant subtree)
 * or `pendingProfiles` (processes carrying an exact `pendingProfiles` directory flag).
 */
function runningTrackedBrowserPids(): number[] {
  const roots = new Set<number>();
  for (const s of pendingSockets.values()) {
    if (isPidAlive(s.pid)) roots.add(s.pid);
  }
  if (
    (process.platform !== "linux" && process.platform !== "darwin") ||
    (pendingSockets.size === 0 && pendingProfiles.size === 0)
  ) {
    return [...roots];
  }
  let psOutput = "";
  try {
    const res = Bun.spawnSync(["/bin/ps", "-eww", "-o", "pid=,ppid=,stat=,args="]);
    if (res.exitCode !== 0) return [...roots];
    psOutput = res.stdout.toString();
  } catch {
    return [...roots];
  }

  const trackedRoots = new Set<number>([...pendingSockets.values()].map((s) => s.pid));
  const childrenByParent = new Map<number, number[]>();
  const rows: Array<{ readonly pid: number; readonly stat: string; readonly args: string }> = [];
  for (const raw of psOutput.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(raw);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const stat = match[3]!;
    const args = match[4]!;
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue;
    rows.push({ pid, stat, args });
    let list = childrenByParent.get(ppid);
    if (!list) {
      list = [];
      childrenByParent.set(ppid, list);
    }
    list.push(pid);
  }

  const matched = new Set<number>(roots);
  const queue = [...trackedRoots];
  const seenTree = new Set<number>(trackedRoots);
  const liveByPid = new Map(rows.map((r) => [r.pid, r]));
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const child of childrenByParent.get(parent) ?? []) {
      if (seenTree.has(child)) continue;
      seenTree.add(child);
      queue.push(child);
      const info = liveByPid.get(child);
      if (info && !info.stat.startsWith("Z")) matched.add(child);
    }
  }
  if (pendingProfiles.size > 0) {
    for (const row of rows) {
      if (!row.stat.startsWith("Z") && matchesTrackedProfile(row.args, pendingProfiles)) {
        matched.add(row.pid);
      }
    }
  }
  return [...matched];
}

function endBrowsers(mode: "close-active" | "retry-only" | "exit"): void {
  let firstError: unknown;

  if (mode !== "retry-only") {
    if (profile !== undefined && trackedSocket === undefined) {
      try {
        trackedSocket = socketFolderOf(profile);
      } catch (err) {
        firstError ??= err;
      }
    }
    if (profile !== undefined) {
      pendingProfiles.add(profile);
      profile = undefined;
    }
    if (trackedSocket !== undefined) {
      pendingSockets.set(trackedSocket.folder, trackedSocket);
      trackedSocket = undefined;
    }
    try {
      // Also ends pages in an endless loop. Those of WebKit outlive their view, and Bun cannot end a single one.
      Bun.WebView.closeAll();
    } catch (err) {
      firstError ??= err;
    }
  }

  // Wait for Chrome and its helper children (crashpad/utility) to exit BEFORE deleting profiles,
  // so no reparented child writes to or recreates `dir` right after `rmSync`.
  try {
    for (let i = 0; i < 100; i++) {
      const pids = runningTrackedBrowserPids();
      if (pids.length === 0) break;
      if (i === 40 || i === 60) {
        const sig = i === 40 ? "SIGTERM" : "SIGKILL";
        for (const pid of pids) {
          try {
            process.kill(pid, sig);
          } catch {
            // Exited between snapshot and signal.
          }
        }
      }
      Bun.sleepSync(50);
    }
  } catch (err) {
    firstError ??= err;
  }

  for (const dir of pendingProfiles) {
    try {
      for (let i = 0; i < 10; i++) {
        try {
          rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
          break;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (i < 9 && (code === "ENOTEMPTY" || code === "EBUSY")) {
            Bun.sleepSync(50);
            continue;
          }
          throw err;
        }
      }
      if (lstatIn(dir) === undefined) {
        pendingProfiles.delete(dir);
      }
    } catch (err) {
      firstError ??= err;
    }
  }

  for (const [folder, target] of pendingSockets) {
    try {
      if (removeSocketFolder(target) === "done") {
        pendingSockets.delete(folder);
      }
    } catch (err) {
      firstError ??= err;
    }
  }

  releaseExitHookIfClean();

  if (firstError !== undefined) throw firstError;
}

export interface WebViewCleanupSnapshot {
  readonly pendingProfiles: readonly string[];
  readonly pendingSocketFolders: readonly string[];
  readonly exitHookRegistered: boolean;
}

export function getWebViewCleanupSnapshot(): WebViewCleanupSnapshot {
  return {
    pendingProfiles: [...pendingProfiles],
    pendingSocketFolders: [...pendingSockets.keys()],
    exitHookRegistered: unregisterExit !== undefined,
  };
}

export function retryWebViewCleanup(): void {
  endBrowsers("retry-only");
}

function defaultChromeNoSandbox(): boolean {
  if (process.platform !== "linux") return false;
  if (process.getuid?.() === 0 || Boolean(process.env["CI"])) return true;
  try {
    return (
      readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim() === "1"
    );
  } catch {
    return false;
  }
}

function chromeSize(options: WebViewOptions): { readonly width: number; readonly height: number } {
  // Headless Chrome reports height < 100 as hidden (0px window) and suspends requestAnimationFrame.
  const scale = options.height > 0 && options.height < 100 ? Math.ceil(100 / options.height) : 1;
  return { width: options.width * scale, height: options.height * scale };
}

function create(
  { width, height, chrome = process.platform !== "darwin" }: WebViewOptions,
  noSandbox: boolean,
) {
  if (!chrome) return new Bun.WebView({ width, height, backend: "webkit" });
  const size = chromeSize({ width, height, chrome });
  return new Bun.WebView({
    width: size.width,
    height: size.height,
    // `--disable-gpu` is among the default flags, and WebGL then needs the software renderer.
    // Views have no window, so nobody is there to hear a game they play.
    backend: {
      type: "chrome",
      url: false,
      argv: [
        "--enable-unsafe-swiftshader",
        "--mute-audio",
        "--autoplay-policy=no-user-gesture-required",
        ...(noSandbox ? ["--no-sandbox"] : []),
      ],
    },
    dataStore: { directory: chromeProfile() },
  });
}

/** Bun takes a moment to notice that its browser has ended, and a view made meanwhile fails. */
const ATTEMPTS = 20;

async function createBlank(options: WebViewOptions): Promise<Bun.WebView> {
  const chrome = options.chrome ?? process.platform !== "darwin";
  const targetSize = chrome ? chromeSize(options) : options;
  let noSandbox = defaultChromeNoSandbox();
  for (let attempt = 1; ; attempt++) {
    try {
      const view = create(options, noSandbox);
      await view.navigate("about:blank");
      // Chrome counts its window frame in the size, and can only resize a view that has a page.
      await view.resize(targetSize.width, targetSize.height);
      // Before anybody gets the view, who could change what the profile links to.
      if (profile !== undefined && trackedSocket === undefined)
        trackedSocket = socketFolderOf(profile);
      return view;
    } catch (error) {
      const sandboxRetry =
        process.platform === "linux" &&
        chrome &&
        !noSandbox &&
        /closed the pipe|sandbox/i.test(error instanceof Error ? error.message : String(error));
      if (sandboxRetry) {
        noSandbox = true;
      }
      if (attempt === ATTEMPTS || (!ended && !sandboxRetry)) throw error;
      await Bun.sleep(50);
    }
  }
}

/**
 * A blank page without a window. Browser and profile are gone once the last view is closed, or when the process ends,
 * also by a signal. `bun test` ends without telling anybody, so tests have to close theirs.
 */
export async function openWebView(options: WebViewOptions): Promise<Bun.WebView> {
  unregisterExit ??= atExit(() => endBrowsers("exit"));
  users++;
  const leave = () => {
    if (--users > 0) return;
    ended = true;
    endBrowsers("close-active");
  };
  try {
    const view = await createBlank(options);
    const close = view.close.bind(view);
    let closed = false;
    const closeOnce = () => {
      if (closed) return;
      closed = true;
      try {
        close();
      } finally {
        leave();
      }
    };
    return Object.defineProperties(view, {
      close: { value: closeOnce },
      [Symbol.dispose]: { value: closeOnce },
      [Symbol.asyncDispose]: { value: async () => closeOnce() },
    });
  } catch (error) {
    leave();
    throw error;
  }
}
