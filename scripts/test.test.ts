import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";

import {
  balanceWorkspaceShards,
  discoverWorkspaceTestFiles,
  estimateWorkspaceTestWeightMs,
  parseShardFlag,
  runWithWatchdog,
  withCiDefaultTimeout,
} from "./test";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilDead(pid: number, timeoutMs = 1000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await Bun.sleep(10);
  }
  return !isAlive(pid);
}

test("runWithWatchdog does not hang when a grandchild keeps stdout open after child exit, and tears down the process group", async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let captured = "";
  stdout.on("data", (chunk: Buffer) => {
    captured += chunk.toString("utf8");
  });

  const childScript = `
    import { spawn } from "node:child_process";
    const grand = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "inherit" });
    console.log("GRAND_PID:" + grand.pid);
    grand.unref();
  `;

  const result = await runWithWatchdog({
    label: "grandchild-pipe",
    command: process.execPath,
    args: ["-e", childScript],
    cwd: process.cwd(),
    env: process.env,
    drainGraceMs: 100,
    stdout,
    stderr,
  });

  const match = /GRAND_PID:(\d+)/.exec(captured);
  expect(match).not.toBeNull();
  const grandPid = Number(match![1]);
  try {
    expect(result.code).toBe(0);
    expect(result.durationMs).toBeLessThan(3000);
    expect(await waitUntilDead(grandPid)).toBe(true);
  } finally {
    try {
      process.kill(grandPid, "SIGKILL");
    } catch {
      // Already terminated.
    }
  }
});

test("runWithWatchdog idle timeout kills silent child and grandchild process group cleanly", async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let capturedOut = "";
  let capturedErr = "";
  stdout.on("data", (chunk: Buffer) => {
    capturedOut += chunk.toString("utf8");
  });
  stderr.on("data", (chunk: Buffer) => {
    capturedErr += chunk.toString("utf8");
  });

  const stalledScript = `
    import { spawn } from "node:child_process";
    const grand = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "inherit" });
    console.log("STALL_GRAND:" + grand.pid);
    setTimeout(() => {}, 30000);
  `;

  const result = await runWithWatchdog({
    label: "idle-watchdog",
    command: process.execPath,
    args: ["-e", stalledScript],
    cwd: process.cwd(),
    env: process.env,
    idleTimeoutMs: 150,
    killGraceMs: 100,
    drainGraceMs: 100,
    stdout,
    stderr,
  });

  const match = /STALL_GRAND:(\d+)/.exec(capturedOut);
  expect(match).not.toBeNull();
  const grandPid = Number(match![1]);
  try {
    expect(result.code).toBe(124);
    expect(result.timedOutReason).toContain("idle output timeout exceeded");
    expect(capturedErr).toContain("ABORTED: idle output timeout exceeded");
    expect(result.durationMs).toBeLessThan(3000);
    expect(await waitUntilDead(grandPid)).toBe(true);
  } finally {
    try {
      process.kill(grandPid, "SIGKILL");
    } catch {
      // Already terminated.
    }
  }
});

test("scripts/test.ts rejects empty or missing flag values cleanly", () => {
  const runner = `${import.meta.dir}/test.ts`;
  for (const args of [
    ["--partition="],
    ["--partition=workspace,"],
    ["--partition-timeout="],
    ["--idle-timeout="],
    ["--shard="],
    ["--partition"],
  ]) {
    const proc = Bun.spawnSync([process.execPath, runner, ...args], {
      cwd: process.cwd(),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(2);
  }
});

test("withCiDefaultTimeout adds --timeout=20000 only in CI when --timeout is omitted", () => {
  expect(withCiDefaultTimeout(["--parallel=4"], [], true)).toEqual([
    "--parallel=4",
    "--timeout=20000",
  ]);
  expect(withCiDefaultTimeout(["--parallel=4"], ["--timeout=5000"], true)).toEqual([
    "--parallel=4",
  ]);
  expect(withCiDefaultTimeout(["--parallel=4"], ["--timeout", "5000"], true)).toEqual([
    "--parallel=4",
  ]);
  expect(withCiDefaultTimeout(["--parallel=4", "--timeout=9000"], [], true)).toEqual([
    "--parallel=4",
    "--timeout=9000",
  ]);
  expect(withCiDefaultTimeout(["--parallel=4"], [], false)).toEqual(["--parallel=4"]);
});

test("balanceWorkspaceShards covers 100% of workspace test files with zero duplicates or drops and spreads heavy suites", () => {
  const files = discoverWorkspaceTestFiles();
  expect(files.length).toBeGreaterThan(300);
  const shards = balanceWorkspaceShards(files, 4);
  expect(shards).toHaveLength(4);
  for (const shard of shards) {
    expect(shard.length).toBeGreaterThan(0);
  }
  const flattened = shards.flat();
  expect(new Set(flattened).size).toBe(files.length);
  expect([...flattened].sort()).toEqual([...files].sort());

  // Heavy suites must be spread across shards instead of co-locating on one shard.
  const cliCounts = shards.map(
    (shard) => shard.filter((f) => f.startsWith("packages/tools/cli/tests/")).length,
  );
  expect(Math.max(...cliCounts) - Math.min(...cliCounts)).toBeLessThanOrEqual(1);
  const lspCounts = shards.map(
    (shard) => shard.filter((f) => f.startsWith("packages/tools/host/src/lsp/")).length,
  );
  expect(Math.max(...lspCounts) - Math.min(...lspCounts)).toBeLessThanOrEqual(1);
  expect(lspCounts.every((count) => count >= 1)).toBe(true);

  // Heavy runtime suites must be spread across shards rather than stacking on one shard.
  const shardWeights = shards.map((shard) =>
    shard.reduce((sum, file) => sum + estimateWorkspaceTestWeightMs(file), 0),
  );
  const minWeight = Math.min(...shardWeights);
  const maxWeight = Math.max(...shardWeights);
  expect(maxWeight - minWeight).toBeLessThan(minWeight * 0.15);

  const slowestPerShard = shards.map((shard) => shard[0]!);
  expect(slowestPerShard).not.toEqual([undefined, undefined, undefined, undefined]);
  expect(shardWeights.every((w) => w > 0)).toBe(true);
  expect(parseShardFlag("2/4")).toEqual({ index: 2, total: 4 });
  expect(parseShardFlag("0/4")).toBeNull();
  expect(parseShardFlag("5/4")).toBeNull();
});
