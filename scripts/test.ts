import { spawn } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import type { Readable } from "node:stream";

interface Partition {
  readonly name: string;
  readonly cwd: string;
  readonly args: readonly string[];
}

interface PartitionResult {
  readonly name: string;
  readonly code: number;
  readonly durationMs: number;
  readonly pass: number;
  readonly fail: number;
  readonly skip: number;
  readonly empty: boolean;
}

const root = realpathSync(resolve(import.meta.dir, ".."));
const editor = "packages/tools/editor";
const effectCheck = "packages/ecs/effect-check";
const cpuCount = availableParallelism();
const isTruthyEnv = (value: string | undefined): boolean =>
  value !== undefined && value !== "" && value !== "0" && value.toLowerCase() !== "false";
const isCi = isTruthyEnv(process.env["CI"]);
const workspaceParallel = isCi
  ? Math.max(2, Math.min(4, Math.floor(cpuCount / 2)))
  : Math.max(3, Math.min(6, Math.floor(cpuCount / 2)));
const editorParallel = Math.max(2, Math.min(4, Math.floor(cpuCount / 2)));
const hasFlag = (flags: readonly string[], name: string) =>
  flags.some((flag) => flag === name || flag.startsWith(`${name}=`));
const orphanFlags = process.platform === "darwin" ? ["--no-orphans"] : [];
const CI_DEFAULT_TEST_TIMEOUT_MS = 20_000;
const DEFAULT_PARTITION_TIMEOUT_MS = isCi ? 12 * 60_000 : 0;
const DEFAULT_IDLE_TIMEOUT_MS = isCi ? 3 * 60_000 : 0;
const partitions: readonly Partition[] = [
  {
    name: "workspace",
    cwd: root,
    args: [
      `--parallel=${workspaceParallel}`,
      `--path-ignore-patterns=**/${editor}/**`,
      `--path-ignore-patterns=**/${effectCheck}/**`,
    ],
  },
  {
    name: "editor",
    cwd: realpathSync(resolve(root, editor)),
    args: ["--tsconfig-override=tsconfig.json", `--parallel=${editorParallel}`],
  },
  {
    name: "effect-check",
    cwd: realpathSync(resolve(root, effectCheck)),
    args: ["--tsconfig-override=tsconfig.json"],
  },
];

const pathFlags = new Set([
  "-r",
  "--preload",
  "--require",
  "--import",
  "-c",
  "--config",
  "--env-file",
]);

const valueFlags = new Set([
  "-t",
  "--test-name-pattern",
  "--timeout",
  "--seed",
  "--rerun-each",
  "--retry",
  "--coverage-reporter",
  "--coverage-dir",
  "--reporter",
  "--reporter-outfile",
  "--max-concurrency",
  "--path-ignore-patterns",
  "--parallel-delay",
  "--shard",
  "--timings",
  ...pathFlags,
  "--conditions",
  "--extension-order",
  "-d",
  "--define",
  "-l",
  "--loader",
  "--jsx-factory",
  "--jsx-fragment",
  "--jsx-import-source",
  "--jsx-runtime",
]);

interface ParsedArgs {
  readonly flags: readonly string[];
  readonly targets: readonly string[];
  readonly partitions: readonly string[];
  readonly partitionTimeoutMs: number;
  readonly idleTimeoutMs: number;
}

function parsePositiveMs(raw: string, flag: string): number {
  const trimmed = raw.trim();
  const value = Number(trimmed);
  if (trimmed === "" || !Number.isFinite(value) || value < 0) {
    console.error(
      `${flag} expects a non-negative millisecond duration, got ${JSON.stringify(raw)}.`,
    );
    process.exit(2);
  }
  return value;
}

function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  return parsePositiveMs(raw, name);
}

const scriptValueFlags = new Set(["--partition", "--partition-timeout", "--idle-timeout"]);

function parseArgs(args: readonly string[]): ParsedArgs {
  const flags: string[] = [];
  const targets: string[] = [];
  const selectedPartitions: string[] = [];
  let partitionTimeoutMs = envMs("TAKTEN_TEST_PARTITION_TIMEOUT_MS", DEFAULT_PARTITION_TIMEOUT_MS);
  let idleTimeoutMs = envMs("TAKTEN_TEST_IDLE_TIMEOUT_MS", DEFAULT_IDLE_TIMEOUT_MS);
  const validPartitions = new Set(partitions.map((p) => p.name));

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      targets.push(...args.slice(i + 1));
      break;
    }
    if (arg === "-" || !arg.startsWith("-")) {
      targets.push(arg);
      continue;
    }
    const equals = arg.indexOf("=");
    const flag = equals === -1 ? arg : arg.slice(0, equals);
    if (flag === "--cwd" || flag === "--tsconfig-override") {
      console.error(`${flag} conflicts with partition settings. Run bun test directly to use it.`);
      process.exit(2);
    }
    const requiresValue = scriptValueFlags.has(flag) || valueFlags.has(flag);
    let value = equals === -1 ? undefined : arg.slice(equals + 1);
    if (value === undefined && requiresValue) {
      value = args[++i];
      if (value === undefined) {
        console.error(`${flag} requires a value.`);
        process.exit(2);
      }
    }
    if (
      value !== undefined &&
      value.trim() === "" &&
      (requiresValue || flag === "--bail" || flag === "--parallel")
    ) {
      console.error(`${flag} requires a non-empty value.`);
      process.exit(2);
    }
    if (flag === "--partition") {
      const names = (value ?? "").split(",");
      if (names.some((name) => name.trim() === "")) {
        console.error(
          `--partition requires non-empty partition name(s). Valid partitions: ${[...validPartitions].join(", ")}.`,
        );
        process.exit(2);
      }
      for (const name of names) {
        if (!validPartitions.has(name)) {
          console.error(
            `Unknown partition ${JSON.stringify(name)}. Valid partitions: ${[...validPartitions].join(", ")}.`,
          );
          process.exit(2);
        }
        if (!selectedPartitions.includes(name)) selectedPartitions.push(name);
      }
      continue;
    }
    if (flag === "--partition-timeout") {
      partitionTimeoutMs = parsePositiveMs(value ?? "", flag);
      continue;
    }
    if (flag === "--idle-timeout") {
      idleTimeoutMs = parsePositiveMs(value ?? "", flag);
      continue;
    }
    // Bun accepts an optional number for these flags in the equals form.
    if (value === undefined && (flag === "--bail" || flag === "--parallel")) {
      const next = args[i + 1];
      if (next !== undefined && /^\d+$/.test(next)) {
        value = next;
        i++;
      }
    }
    if (value && pathFlags.has(flag)) {
      const path = resolve(value);
      // Bare preload specifiers can also name packages.
      if (
        flag === "-c" ||
        flag === "--config" ||
        flag === "--env-file" ||
        value.startsWith(".") ||
        existsSync(path)
      ) {
        value = path;
      }
    }
    flags.push(value === undefined ? flag : `${flag}=${value}`);
  }
  return { flags, targets, partitions: selectedPartitions, partitionTimeoutMs, idleTimeoutMs };
}

function containsPath(dir: string, path: string): boolean {
  const fromDir = relative(dir, path);
  return (
    fromDir !== ".." &&
    !fromDir.startsWith("../") &&
    !fromDir.startsWith("..\\") &&
    !isAbsolute(fromDir)
  );
}

export function parseShardFlag(
  raw: string,
): { readonly index: number; readonly total: number } | null {
  const match = /^(\d+)\/(\d+)$/.exec(raw.trim());
  if (!match) return null;
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (
    !Number.isSafeInteger(index) ||
    !Number.isSafeInteger(total) ||
    total < 1 ||
    index < 1 ||
    index > total
  ) {
    return null;
  }
  return { index, total };
}

const WORKSPACE_TEST_GLOB = new Bun.Glob("**/*{.test.,.spec.,_test.,_spec.}{ts,tsx,js,jsx}");
const HEAVY_WORKSPACE_PREFIXES = [
  "packages/tools/cli/tests/",
  "packages/tools/host/src/lsp/",
  "packages/tools/cli/src/",
  "packages/tools/desktop/",
  "packages/tools/host/src/",
  "packages/tools/media/tests/",
  "packages/tools/build/",
  "examples/",
] as const;

export function discoverWorkspaceTestFiles(workspaceRoot: string = root): string[] {
  const files: string[] = [];
  for (const rawPath of WORKSPACE_TEST_GLOB.scanSync({ cwd: workspaceRoot })) {
    const file = rawPath.replaceAll("\\", "/");
    if (
      file.startsWith(".git/") ||
      file.includes("/.git/") ||
      file === "node_modules" ||
      file.includes("node_modules/") ||
      file.includes("/.takten/") ||
      file.includes("/dist/") ||
      file.startsWith(`${editor}/`) ||
      file.startsWith(`${effectCheck}/`)
    ) {
      continue;
    }
    files.push(file);
  }
  files.sort();
  return files;
}

/**
 * Distributes workspace test files across `total` shards cleanly and deterministically using
 * tier-grouped size-descending snake-draft ordering so heavy subprocess/browser/LSP suites never pile onto one shard.
 */
export function balanceWorkspaceShards(
  files: readonly string[],
  total: number,
  workspaceRoot: string = root,
): string[][] {
  const shards: string[][] = Array.from({ length: total }, () => []);
  const ranked = files.map((file) => {
    const tier = HEAVY_WORKSPACE_PREFIXES.findIndex((prefix) => file.startsWith(prefix));
    let size = 0;
    try {
      size = statSync(resolve(workspaceRoot, file)).size;
    } catch {
      size = 0;
    }
    return {
      file,
      tier: tier === -1 ? HEAVY_WORKSPACE_PREFIXES.length : tier,
      size,
    };
  });
  ranked.sort(
    (a, b) =>
      a.tier - b.tier || b.size - a.size || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0),
  );
  for (let i = 0; i < ranked.length; i++) {
    const row = Math.floor(i / total);
    const col = i % total;
    const bucket = row % 2 === 0 ? col : total - 1 - col;
    shards[bucket]!.push(ranked[i]!.file);
  }
  for (const shard of shards) shard.sort();
  return shards;
}

export function withCiDefaultTimeout(
  args: readonly string[],
  flags: readonly string[],
  ci: boolean = isCi,
): string[] {
  if (!ci || hasFlag(flags, "--timeout") || hasFlag(args, "--timeout")) {
    return [...args];
  }
  return [...args, `--timeout=${CI_DEFAULT_TEST_TIMEOUT_MS}`];
}

function selectPartitions({ flags, targets, partitions: only }: ParsedArgs): Partition[] {
  const selected = targets.map((target) => {
    const path = resolve(target);
    return { path: existsSync(path) ? realpathSync(path) : undefined, target };
  });
  const partitionPool =
    only.length > 0 ? partitions.filter((partition) => only.includes(partition.name)) : partitions;
  const userParallel = hasFlag(flags, "--parallel");
  const shardFlag = flags.find((flag) => flag.startsWith("--shard="));
  const parsedShard = shardFlag ? parseShardFlag(shardFlag.slice("--shard=".length)) : null;
  if (shardFlag && parsedShard === null) {
    console.error(`--shard expects <index>/<total> with 1 <= index <= total, got ${shardFlag}.`);
    process.exit(2);
  }
  return partitionPool.flatMap((partition) => {
    const matching = selected.flatMap(({ path, target }) => {
      if (path === undefined) return [target];
      const owner = partitions.slice(1).find((candidate) => containsPath(candidate.cwd, path));
      if (owner) return owner === partition ? [path] : [];
      if (partition.name === "workspace") return [path];
      return containsPath(path, partition.cwd) ? [partition.cwd] : [];
    });
    if (selected.length > 0 && matching.length === 0) return [];
    const defaultArgs = userParallel
      ? partition.args.filter((arg) => !arg.startsWith("--parallel"))
      : partition.args;
    if (partition.name === "workspace" && matching.length === 0 && parsedShard !== null) {
      const shardFiles =
        balanceWorkspaceShards(discoverWorkspaceTestFiles(root), parsedShard.total, root)[
          parsedShard.index - 1
        ] ?? [];
      const nonShardFlags = flags.filter((flag) => !flag.startsWith("--shard="));
      return [
        {
          ...partition,
          args: [
            ...withCiDefaultTimeout([...defaultArgs, ...nonShardFlags], nonShardFlags),
            ...(shardFiles.length > 0 ? ["--", ...shardFiles] : ["--pass-with-no-tests"]),
          ],
        },
      ];
    }
    return [
      {
        ...partition,
        args: [
          ...withCiDefaultTimeout([...defaultArgs, ...flags], flags),
          ...(matching.length > 0 ? ["--", ...matching] : []),
        ],
      },
    ];
  });
}

function testEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== "FORCE_COLOR") env[key] = value;
  }
  env.NO_COLOR = "1";
  return env;
}

function parseSummaryCounts(text: string): { pass: number; fail: number; skip: number } {
  const tail = text.slice(-2048);
  const matchCount = (label: string) => {
    const matches = [...tail.matchAll(new RegExp(`(\\d+)\\s+${label}\\b`, "g"))];
    const last = matches.at(-1);
    return last ? Number(last[1]) : 0;
  };
  return {
    pass: matchCount("pass"),
    fail: matchCount("fail"),
    skip: matchCount("skip"),
  };
}

const DEFAULT_DRAIN_GRACE_MS = 250;
const DEFAULT_KILL_GRACE_MS = 3000;

interface StreamCapture {
  readonly done: Promise<void>;
  readonly abort: () => void;
  readonly isSettled: () => boolean;
  readonly getTail: () => string;
}

function captureStream(
  stream: Readable,
  target: { write(chunk: Uint8Array | string): unknown },
  onChunk: () => void,
): StreamCapture {
  let tail = "";
  let settled = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolveReady) => {
    resolveDone = resolveReady;
  });
  const onData = (chunk: Buffer | string) => {
    onChunk();
    target.write(chunk);
    tail += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (tail.length > 8192) tail = tail.slice(-4096);
  };
  const finish = () => {
    if (settled) return;
    settled = true;
    stream.off("data", onData);
    stream.off("end", finish);
    stream.off("close", finish);
    resolveDone();
  };
  stream.on("data", onData);
  stream.once("end", finish);
  stream.once("close", finish);
  return {
    done,
    abort() {
      if (!settled) stream.destroy();
      finish();
    },
    isSettled: () => settled,
    getTail: () => tail,
  };
}

const activePids = new Set<number>();

function killProcessTree(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Process group already exited or is not a group leader; fall back to direct pid.
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Process already exited.
  }
}

function cleanupChildren(signal: NodeJS.Signals): void {
  for (const pid of activePids) {
    killProcessTree(pid, signal);
  }
}

export interface WatchdogRunOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string | undefined>;
  readonly label: string;
  readonly partitionTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly drainGraceMs?: number;
  readonly killGraceMs?: number;
  readonly stdout?: { write(chunk: Uint8Array | string): unknown };
  readonly stderr?: { write(chunk: Uint8Array | string): unknown };
}

export interface WatchdogRunResult {
  readonly code: number;
  readonly durationMs: number;
  readonly stdoutTail: string;
  readonly stderrTail: string;
  readonly timedOutReason: string | undefined;
}

/**
 * Spawns a command in its own POSIX process group, watches for partition/idle hangs,
 * tears down the entire process tree on abort or completion, and bounds stdio pipe drain
 * so surviving grandchildren holding fds open cannot stall completion.
 */
export async function runWithWatchdog(options: WatchdogRunOptions): Promise<WatchdogRunResult> {
  const start = performance.now();
  const partitionTimeoutMs = options.partitionTimeoutMs ?? 0;
  const idleTimeoutMs = options.idleTimeoutMs ?? 0;
  const drainGraceMs = options.drainGraceMs ?? DEFAULT_DRAIN_GRACE_MS;
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const out = options.stdout ?? process.stdout;
  const err = options.stderr ?? process.stderr;

  const child = spawn(options.command, [...options.args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ["inherit", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  const childPid = child.pid;
  if (childPid !== undefined) activePids.add(childPid);

  let lastActivityAt = performance.now();
  let lastHeartbeatAt = lastActivityAt;
  let timedOutReason: string | undefined;
  const markActivity = () => {
    lastActivityAt = performance.now();
  };

  const stdoutCap = captureStream(child.stdout, out, markActivity);
  const stderrCap = captureStream(child.stderr, err, markActivity);
  let killEscalationTimer: ReturnType<typeof setTimeout> | undefined;

  const positiveLimits = [partitionTimeoutMs, idleTimeoutMs].filter((ms) => ms > 0);
  const pollMs =
    positiveLimits.length > 0
      ? Math.max(25, Math.min(5000, Math.min(...positiveLimits) / 4))
      : 5000;
  const watchdog = setInterval(() => {
    const now = performance.now();
    const elapsedMs = now - start;
    const idleMs = now - lastActivityAt;
    if (isCi && now - lastHeartbeatAt >= 60_000) {
      lastHeartbeatAt = now;
      out.write(
        `=== [${options.label}] still running (${(elapsedMs / 1000).toFixed(0)}s elapsed, ${(idleMs / 1000).toFixed(0)}s since last output) ===\n`,
      );
    }
    if (partitionTimeoutMs > 0 && elapsedMs > partitionTimeoutMs) {
      timedOutReason = `partition timeout exceeded (${Math.round(partitionTimeoutMs / 1000)}s)`;
    } else if (idleTimeoutMs > 0 && idleMs > idleTimeoutMs) {
      timedOutReason = `idle output timeout exceeded (${Math.round(idleTimeoutMs / 1000)}s without output)`;
    } else {
      return;
    }
    clearInterval(watchdog);
    err.write(`\n=== [${options.label}] ABORTED: ${timedOutReason} ===\n`);
    killProcessTree(childPid, "SIGTERM");
    killEscalationTimer = setTimeout(() => killProcessTree(childPid, "SIGKILL"), killGraceMs);
    killEscalationTimer.unref?.();
  }, pollMs);
  watchdog.unref?.();

  const exited = new Promise<number>((resolveExit) => {
    child.once("exit", (code, signal) => {
      if (code !== null) resolveExit(code);
      else resolveExit(signal === "SIGKILL" ? 137 : 143);
    });
    child.once("error", (spawnError) => {
      err.write(`Failed to start ${options.command}: ${spawnError.message}\n`);
      resolveExit(1);
    });
  });

  let rawCode = 1;
  try {
    rawCode = await exited;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all([stdoutCap.done, stderrCap.done]),
      new Promise<void>((resolveDrain) => {
        drainTimer = setTimeout(resolveDrain, drainGraceMs);
        drainTimer.unref?.();
      }),
    ]);
    if (drainTimer !== undefined) clearTimeout(drainTimer);
  } finally {
    clearInterval(watchdog);
    if (killEscalationTimer !== undefined) clearTimeout(killEscalationTimer);
    if (!stdoutCap.isSettled() || !stderrCap.isSettled() || timedOutReason !== undefined) {
      killProcessTree(childPid, "SIGKILL");
    }
    stdoutCap.abort();
    stderrCap.abort();
    if (childPid !== undefined) activePids.delete(childPid);
  }

  return {
    code: timedOutReason ? 124 : rawCode,
    durationMs: performance.now() - start,
    stdoutTail: stdoutCap.getTail(),
    stderrTail: stderrCap.getTail(),
    timedOutReason,
  };
}

async function runPartition(
  partition: Partition,
  env: Record<string, string>,
  limits: { readonly partitionTimeoutMs: number; readonly idleTimeoutMs: number },
): Promise<PartitionResult> {
  console.log(`\n=== [${partition.name}] running (${new Date().toISOString()}) ===`);
  const outcome = await runWithWatchdog({
    label: partition.name,
    command: process.execPath,
    args: ["test", ...orphanFlags, ...partition.args],
    cwd: partition.cwd,
    env,
    partitionTimeoutMs: limits.partitionTimeoutMs,
    idleTimeoutMs: limits.idleTimeoutMs,
  });
  const counts = parseSummaryCounts(`${outcome.stdoutTail}\n${outcome.stderrTail}`);
  console.log(
    `\n=== [${partition.name}] finished in ${(outcome.durationMs / 1000).toFixed(2)}s [exit ${outcome.code}] ===`,
  );
  const empty =
    outcome.timedOutReason === undefined &&
    outcome.code === 1 &&
    counts.fail === 0 &&
    (/^error: regex .* matched 0 tests\. Searched \d+ files? /m.test(outcome.stderrTail) ||
      /^The following filters did not match any test files:$/m.test(outcome.stderrTail));
  return {
    name: partition.name,
    code: outcome.code,
    durationMs: outcome.durationMs,
    ...counts,
    empty,
  };
}

if (import.meta.main) {
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const) {
    process.on(signal, () => {
      cleanupChildren(signal);
      process.exit(code);
    });
  }

  const extraArgs = process.argv.slice(2);
  const env = testEnv();
  const selection = parseArgs(extraArgs);
  const nameFiltered = selection.flags.some((flag) =>
    /^(?:--test-name-pattern=|-t(?:=|[^-]))/.test(flag),
  );
  const results: PartitionResult[] = [];
  const totalStart = performance.now();
  for (const partition of selectPartitions(selection)) {
    const result = await runPartition(partition, env, selection);
    results.push(result);
  }
  const totalSec = ((performance.now() - totalStart) / 1000).toFixed(2);

  console.log("\n=== Takten Test Summary ===");
  let totalPass = 0;
  let totalFail = 0;
  let totalSkip = 0;
  let exitCode = 0;
  for (const r of results) {
    totalPass += r.pass;
    totalFail += r.fail;
    totalSkip += r.skip;
    if (r.code !== 0 && !r.empty) exitCode = r.code;
    console.log(
      `  ${r.name.padEnd(14)} ${r.pass} pass, ${r.fail} fail, ${r.skip} skip (${(r.durationMs / 1000).toFixed(2)}s) [exit ${r.code}]`,
    );
  }
  console.log(
    `  TOTAL          ${totalPass} pass, ${totalFail} fail, ${totalSkip} skip (${totalSec}s)`,
  );
  // Bun can report unconditional skips even when a name filter matches nothing.
  if (
    exitCode === 0 &&
    !selection.flags.includes("--pass-with-no-tests") &&
    totalPass + (nameFiltered ? 0 : totalSkip) === 0
  ) {
    console.error("No tests matched in any selected partition.");
    exitCode = 1;
  }
  process.exitCode = exitCode;
}
