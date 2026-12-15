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
const workspaceParallel = Math.max(4, Math.min(6, Math.floor(cpuCount / 2)));
const editorParallel = Math.max(3, Math.min(4, Math.floor(cpuCount / 4)));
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

function parseArgs(args: readonly string[]) {
  const flags: string[] = [];
  const targets: string[] = [];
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
    if (value === undefined && valueFlags.has(flag)) {
      value = args[++i];
      if (value === undefined) throw new Error(`${flag} requires a value`);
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
  return { flags, targets };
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

function selectPartitions({ flags, targets }: ReturnType<typeof parseArgs>): Partition[] {
  const selected = targets.map((target) => {
    const path = resolve(target);
    return { path: existsSync(path) ? realpathSync(path) : undefined, target };
  });
  return partitions.flatMap((partition) => {
    const matching = selected.flatMap(({ path, target }) => {
      if (path === undefined) return [target];
      const owner = partitions.slice(1).find((candidate) => containsPath(candidate.cwd, path));
      if (owner) return owner === partition ? [path] : [];
      if (partition.name === "workspace") return [path];
      return containsPath(path, partition.cwd) ? [partition.cwd] : [];
    });
    if (selected.length > 0 && matching.length === 0) return [];
    return [
      {
        ...partition,
        args: [...flags, ...partition.args, ...(matching.length > 0 ? ["--", ...matching] : [])],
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
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let tail = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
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
): Promise<PartitionResult> {
  const start = performance.now();
  const args = [process.execPath, "test", "--no-orphans", ...partition.args];
  console.log(`\n=== [${partition.name}] running ===`);
  const child = Bun.spawn(args, {
    cwd: partition.cwd,
    env,
    stdin: "inherit",
    stdout: "pipe",
    stderr: "pipe",
  });
  activeChildren.add(child);

  const [stdoutTail, stderrTail, code] = await Promise.all([
    streamAndCapture(child.stdout, process.stdout),
    streamAndCapture(child.stderr, process.stderr),
    child.exited,
  ]);
  activeChildren.delete(child);

  const durationMs = performance.now() - start;
  const counts = parseSummaryCounts(`${stdoutTail}\n${stderrTail}`);
  const empty =
    code === 1 &&
    counts.fail === 0 &&
    (/^error: regex .* matched 0 tests\. Searched \d+ files? /m.test(stderrTail) ||
      /^The following filters did not match any test files:$/m.test(stderrTail));
  return { name: partition.name, code, durationMs, ...counts, empty };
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
    const result = await runPartition(partition, env);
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
