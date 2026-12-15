import { existsSync, realpathSync } from "node:fs";
import { availableParallelism } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";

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
const workspaceParallel = Math.max(3, Math.min(6, Math.floor(cpuCount / 2)));
const editorParallel = Math.max(2, Math.min(4, Math.floor(cpuCount / 2)));
const hasFlag = (flags: readonly string[], name: string) =>
  flags.some((flag) => flag === name || flag.startsWith(`${name}=`));
const orphanFlags = process.platform === "darwin" ? ["--no-orphans"] : [];
const isCi = Boolean(process.env["CI"]);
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
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    console.error(
      `${flag} expects a non-negative millisecond duration, got ${JSON.stringify(raw)}.`,
    );
    process.exit(2);
  }
  return value;
}

function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return parsePositiveMs(raw, name);
}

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
    let value = equals === -1 ? undefined : arg.slice(equals + 1);
    if (
      value === undefined &&
      (flag === "--partition" ||
        flag === "--partition-timeout" ||
        flag === "--idle-timeout" ||
        valueFlags.has(flag))
    ) {
      value = args[++i];
      if (value === undefined) throw new Error(`${flag} requires a value`);
    }
    if (flag === "--partition") {
      for (const name of (value ?? "").split(",").filter(Boolean)) {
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

function selectPartitions({ flags, targets, partitions: only }: ParsedArgs): Partition[] {
  const selected = targets.map((target) => {
    const path = resolve(target);
    return { path: existsSync(path) ? realpathSync(path) : undefined, target };
  });
  const partitionPool =
    only.length > 0 ? partitions.filter((partition) => only.includes(partition.name)) : partitions;
  const userParallel = hasFlag(flags, "--parallel");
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
    return [
      {
        ...partition,
        args: [...defaultArgs, ...flags, ...(matching.length > 0 ? ["--", ...matching] : [])],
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

async function streamAndCapture(
  stream: ReadableStream<Uint8Array>,
  target: NodeJS.WriteStream,
  onChunk: () => void,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let tail = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    onChunk();
    target.write(value);
    tail += decoder.decode(value, { stream: true });
    if (tail.length > 8192) tail = tail.slice(-4096);
  }
  tail += decoder.decode();
  return tail;
}

const activeChildren = new Set<Bun.Subprocess>();

function cleanupChildren(signal: NodeJS.Signals): void {
  for (const child of activeChildren) {
    try {
      child.kill(signal);
    } catch {
      // Child already exited.
    }
  }
}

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

async function runPartition(
  partition: Partition,
  env: Record<string, string>,
  limits: { readonly partitionTimeoutMs: number; readonly idleTimeoutMs: number },
): Promise<PartitionResult> {
  const start = performance.now();
  const args = [process.execPath, "test", ...orphanFlags, ...partition.args];
  console.log(`\n=== [${partition.name}] running (${new Date().toISOString()}) ===`);
  const child = Bun.spawn(args, {
    cwd: partition.cwd,
    env,
    stdin: "inherit",
    stdout: "pipe",
    stderr: "pipe",
  });
  activeChildren.add(child);
  let lastActivityAt = performance.now();
  let lastHeartbeatAt = lastActivityAt;
  let timedOutReason: string | undefined;
  const markActivity = () => {
    lastActivityAt = performance.now();
  };
  const watchdog = setInterval(() => {
    const now = performance.now();
    const elapsedMs = now - start;
    const idleMs = now - lastActivityAt;
    if (isCi && now - lastHeartbeatAt >= 60_000) {
      lastHeartbeatAt = now;
      console.log(
        `=== [${partition.name}] still running (${(elapsedMs / 1000).toFixed(0)}s elapsed, ${(idleMs / 1000).toFixed(0)}s since last output) ===`,
      );
    }
    if (limits.partitionTimeoutMs > 0 && elapsedMs > limits.partitionTimeoutMs) {
      timedOutReason = `partition timeout exceeded (${Math.round(limits.partitionTimeoutMs / 1000)}s)`;
    } else if (limits.idleTimeoutMs > 0 && idleMs > limits.idleTimeoutMs) {
      timedOutReason = `idle output timeout exceeded (${Math.round(limits.idleTimeoutMs / 1000)}s without output)`;
    } else {
      return;
    }
    clearInterval(watchdog);
    console.error(`\n=== [${partition.name}] ABORTED: ${timedOutReason} ===`);
    try {
      child.kill("SIGTERM");
    } catch {
      // Child already exited.
    }
    setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Child already exited.
      }
    }, 3000).unref();
  }, 5000);
  watchdog.unref();

  let stdoutTail = "";
  let stderrTail = "";
  let code = 1;
  try {
    [stdoutTail, stderrTail, code] = await Promise.all([
      streamAndCapture(child.stdout, process.stdout, markActivity),
      streamAndCapture(child.stderr, process.stderr, markActivity),
      child.exited,
    ]);
  } finally {
    clearInterval(watchdog);
    activeChildren.delete(child);
  }

  const durationMs = performance.now() - start;
  const counts = parseSummaryCounts(`${stdoutTail}\n${stderrTail}`);
  const finalCode = timedOutReason ? 124 : code;
  console.log(
    `\n=== [${partition.name}] finished in ${(durationMs / 1000).toFixed(2)}s [exit ${finalCode}] ===`,
  );
  const empty =
    !timedOutReason &&
    finalCode === 1 &&
    counts.fail === 0 &&
    (/^error: regex .* matched 0 tests\. Searched \d+ files? /m.test(stderrTail) ||
      /^The following filters did not match any test files:$/m.test(stderrTail));
  return { name: partition.name, code: finalCode, durationMs, ...counts, empty };
}

const extraArgs = process.argv.slice(2);
const env = testEnv();
const selection = parseArgs(extraArgs);
const nameFiltered = selection.flags.some((flag) =>
  /^(?:--test-name-pattern=|-t(?:=|[^-]))/.test(flag),
);
{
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
