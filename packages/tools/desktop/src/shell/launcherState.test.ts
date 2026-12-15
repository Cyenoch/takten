import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
} from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tryAcquireLease } from "@takten/tools-host/lease";
import { Effect } from "effect";

import {
  assertStateFileOutsideProjects,
  detectMissingProjects,
  EMPTY_SHELL_STATE,
  MAX_STATE_FILE_BYTES,
  mutateLauncherStateLocked,
  readLauncherState,
  rebindProjectDirectory,
  removeRecentProject,
  revokeTrustedProject,
  saveShellState,
  setProjectAlias,
  setProjectTags,
  togglePinProject,
  upsertLauncherProject,
  withTrustedProject,
  withWindowFrame,
  writeLauncherState,
} from "./state";

let tmpRoot: string;

beforeAll(async () => {
  const raw = await mkdtemp(join(tmpdir(), "takten-launcher-state-"));
  tmpRoot = realpathSync(raw);
});

afterAll(() => rm(tmpRoot, { recursive: true, force: true }));

async function createTaktenProject(name: string, withConfig = true): Promise<string> {
  const dir = join(tmpRoot, name);
  await mkdir(dir, { recursive: true });
  if (withConfig) {
    await Bun.write(join(dir, "takten.json"), `${JSON.stringify({ name }, null, 2)}\n`);
  }
  return realpathSync(dir);
}

test("readLauncherState and writeLauncherState persist in config dir, upgrade legacy state.json, and fail explicitly on corrupt or excess fields", async () => {
  const configDir = join(tmpRoot, "user-config");
  const missingFile = join(configDir, "missing-state.json");
  expect(await Effect.runPromise(readLauncherState(missingFile))).toEqual(EMPTY_SHELL_STATE);

  const legacyFile = join(configDir, "legacy-state.json");
  const projectA = await createTaktenProject("legacy-a");
  const projectB = await createTaktenProject("legacy-b");
  await mkdir(configDir, { recursive: true });
  await Bun.write(
    legacyFile,
    JSON.stringify({
      trustedProjects: [projectA],
      recentProjects: [projectA, projectB],
      windowFrames: {
        [projectA]: { x: 40, y: 50, width: 1200, height: 760 },
      },
    }),
  );

  const upgraded = await Effect.runPromise(readLauncherState(legacyFile));
  expect(upgraded.trustedProjects).toEqual([projectA]);
  expect(upgraded.recentProjects).toEqual([projectA, projectB]);
  expect(upgraded.windowFrames[projectA]).toEqual({ x: 40, y: 50, width: 1200, height: 760 });
  expect(upgraded.projects.map((p) => p.canonicalDir)).toEqual([projectA, projectB]);
  expect(upgraded.projects[0]).toMatchObject({
    canonicalDir: projectA,
    alias: null,
    pinned: false,
    tags: [],
    lastOpenedAt: null,
    source: "opened",
  });

  const corruptFile = join(configDir, "corrupt.json");
  await Bun.write(corruptFile, "{bad json");
  const corruptErr = await Effect.runPromise(Effect.flip(readLauncherState(corruptFile)));
  expect(corruptErr._tag).toBe("LauncherStateError");
  expect(corruptErr.reason).toBe("CorruptJson");

  const excessFile = join(configDir, "excess.json");
  await Bun.write(
    excessFile,
    JSON.stringify({
      trustedProjects: [],
      recentProjects: [],
      windowFrames: {},
      unexpectedKey: true,
    }),
  );
  const excessErr = await Effect.runPromise(Effect.flip(readLauncherState(excessFile)));
  expect(excessErr._tag).toBe("LauncherStateError");
  expect(excessErr.reason).toBe("InvalidSchema");

  const roundtripFile = join(configDir, "roundtrip.json");
  let next = upsertLauncherProject(upgraded, {
    canonicalDir: projectA,
    name: "Legacy A",
    alias: "Main Project",
    pinned: true,
    tags: ["2d", "action", "2d"],
    lastOpenedAt: 1_700_000_000_000,
    source: "imported",
  });
  next = withWindowFrame(next, projectB, { x: 100, y: 120, width: 960, height: 640 });
  await Effect.runPromise(writeLauncherState(roundtripFile, next));

  const reloaded = await Effect.runPromise(readLauncherState(roundtripFile));
  expect(reloaded).toEqual(next);
  expect(reloaded.projects.find((p) => p.canonicalDir === projectA)?.tags).toEqual([
    "2d",
    "action",
  ]);
});

test("writeLauncherState and saveShellState refuse to write state files inside any game project directory", async () => {
  const gameDir = await createTaktenProject("protected-game");
  const insideGameFile = join(gameDir, ".takten", "desktop-state.json");
  const rootGameFile = join(gameDir, "state.json");

  const err1 = await Effect.runPromise(
    Effect.flip(writeLauncherState(rootGameFile, EMPTY_SHELL_STATE)),
  );
  expect(err1.reason).toBe("ProjectDirectoryTarget");
  expect(existsSync(rootGameFile)).toBe(false);

  const err2 = await Effect.runPromise(
    Effect.flip(writeLauncherState(insideGameFile, EMPTY_SHELL_STATE)),
  );
  expect(err2.reason).toBe("ProjectDirectoryTarget");
  expect(existsSync(insideGameFile)).toBe(false);

  expect(() => saveShellState(rootGameFile, EMPTY_SHELL_STATE)).toThrow(/refusing to persist/);
  expect(await readdir(gameDir)).toEqual(["takten.json"]);
});

test("pin, tags, alias, removeRecentProject (preserving disk), revokeTrustedProject, rebindProjectDirectory, and detectMissingProjects", async () => {
  const healthyDir = await createTaktenProject("healthy-game");
  const noConfigDir = await createTaktenProject("no-config-game", false);
  const vanishedDir = join(tmpRoot, "vanished-game");
  const symlinkCfgDir = await createTaktenProject("symlink-cfg-game", false);
  const secretTarget = join(tmpRoot, "outside-secret.json");
  await Bun.write(secretTarget, JSON.stringify({ name: "secret" }));
  symlinkSync(secretTarget, join(symlinkCfgDir, "takten.json"));

  let state = EMPTY_SHELL_STATE;
  for (const dir of [healthyDir, noConfigDir, vanishedDir, symlinkCfgDir]) {
    state = upsertLauncherProject(state, {
      canonicalDir: dir,
      source: "imported",
      touchRecent: true,
    });
  }
  state = withTrustedProject(state, healthyDir);
  state = withTrustedProject(state, vanishedDir);

  state = togglePinProject(state, healthyDir);
  expect(state.projects.find((p) => p.canonicalDir === healthyDir)?.pinned).toBe(true);
  state = togglePinProject(state, healthyDir);
  expect(state.projects.find((p) => p.canonicalDir === healthyDir)?.pinned).toBe(false);
  state = togglePinProject(state, healthyDir);

  state = setProjectTags(state, healthyDir, ["  rpg ", "", "coop", "rpg"]);
  expect(state.projects.find((p) => p.canonicalDir === healthyDir)?.tags).toEqual(["rpg", "coop"]);

  state = setProjectAlias(state, healthyDir, "  Star Explorer  ");
  expect(state.projects.find((p) => p.canonicalDir === healthyDir)?.alias).toBe("Star Explorer");
  state = setProjectAlias(state, healthyDir, "   ");
  expect(state.projects.find((p) => p.canonicalDir === healthyDir)?.alias).toBeNull();

  // Revoke trust keeps project in Launcher/recent list with pin & tags intact, while clearing trust.
  state = revokeTrustedProject(state, healthyDir);
  expect(state.trustedProjects).not.toContain(healthyDir);
  expect(state.projects.find((p) => p.canonicalDir === healthyDir)?.pinned).toBe(true);
  expect(state.recentProjects).toContain(healthyDir);

  // Batch detect missing projects (missing dir, missing takten.json, and symlinked takten.json).
  const missing = detectMissingProjects(state);
  expect(missing).toEqual([
    { canonicalDir: symlinkCfgDir, reason: "config_missing" },
    { canonicalDir: vanishedDir, reason: "directory_missing" },
    { canonicalDir: noConfigDir, reason: "config_missing" },
  ]);

  // Rebind vanishedDir to a relocated valid directory preserves metadata without auto-trusting new path.
  const relocatedDir = await createTaktenProject("relocated-game");
  state = togglePinProject(state, vanishedDir);
  state = setProjectTags(state, vanishedDir, ["relocated"]);
  state = rebindProjectDirectory(state, vanishedDir, relocatedDir, "relocated-game");
  expect(state.projects.some((p) => p.canonicalDir === vanishedDir)).toBe(false);
  expect(state.projects.find((p) => p.canonicalDir === relocatedDir)).toMatchObject({
    canonicalDir: relocatedDir,
    name: "relocated-game",
    pinned: true,
    tags: ["relocated"],
  });
  expect(state.trustedProjects).not.toContain(vanishedDir);
  expect(state.trustedProjects).not.toContain(relocatedDir);

  // removeRecentProject removes ONLY the Launcher record and leaves files on disk untouched.
  state = removeRecentProject(state, healthyDir);
  expect(state.projects.some((p) => p.canonicalDir === healthyDir)).toBe(false);
  expect(state.recentProjects).not.toContain(healthyDir);
  expect(existsSync(join(healthyDir, "takten.json"))).toBe(true);
});

test("state path locking rejects config-dir escapes, symlinks, FIFOs, and world-writable directories, and exclusive temp writes leave zero .tmp files", async () => {
  const trustedConfigDir = join(tmpRoot, "locked-config-dir");
  await mkdir(trustedConfigDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    chmodSync(trustedConfigDir, 0o700);
  }
  const opts = { allowedConfigRoot: trustedConfigDir };

  // 1. State file outside allowedConfigRoot is rejected.
  const escapedFile = join(tmpRoot, "escaped-outside-state.json");
  const errOutside = await Effect.runPromise(
    Effect.flip(writeLauncherState(escapedFile, EMPTY_SHELL_STATE, opts)),
  );
  expect(errOutside.reason).toBe("UntrustedConfigDirectory");
  expect(existsSync(escapedFile)).toBe(false);

  // 2. Symlinked allowedConfigRoot itself is rejected.
  const realTargetDir = join(tmpRoot, "real-config-target");
  await mkdir(realTargetDir, { recursive: true, mode: 0o700 });
  const symlinkConfigRoot = join(tmpRoot, "symlink-config-root");
  symlinkSync(realTargetDir, symlinkConfigRoot);
  const errSymlinkRoot = await Effect.runPromise(
    Effect.flip(
      writeLauncherState(join(symlinkConfigRoot, "state.json"), EMPTY_SHELL_STATE, {
        allowedConfigRoot: symlinkConfigRoot,
      }),
    ),
  );
  expect(errSymlinkRoot.reason).toBe("UntrustedConfigDirectory");

  // 3. Symlinked child segment inside allowedConfigRoot is rejected.
  const symlinkSubdir = join(trustedConfigDir, "linked-sub");
  symlinkSync(realTargetDir, symlinkSubdir);
  const errSymlinkSub = await Effect.runPromise(
    Effect.flip(writeLauncherState(join(symlinkSubdir, "state.json"), EMPTY_SHELL_STATE, opts)),
  );
  expect(errSymlinkSub.reason).toBe("UntrustedConfigDirectory");

  // 4. Symlinked state.json file target is rejected without overwriting link target.
  const victimFile = join(tmpRoot, "victim-file.txt");
  await Bun.write(victimFile, "do-not-overwrite");
  const symlinkStateFile = join(trustedConfigDir, "symlink-state.json");
  symlinkSync(victimFile, symlinkStateFile);
  const errSymlinkFile = await Effect.runPromise(
    Effect.flip(writeLauncherState(symlinkStateFile, EMPTY_SHELL_STATE, opts)),
  );
  expect(errSymlinkFile.reason).toBe("InvalidPath");
  expect(await Bun.file(victimFile).text()).toBe("do-not-overwrite");

  // 5. POSIX group/world-writable config directory & FIFO state file are rejected without blocking.
  if (process.platform !== "win32") {
    const worldWritableDir = join(tmpRoot, "world-writable-config");
    await mkdir(worldWritableDir, { recursive: true });
    chmodSync(worldWritableDir, 0o777);
    try {
      const errWritable = await Effect.runPromise(
        Effect.flip(
          writeLauncherState(join(worldWritableDir, "state.json"), EMPTY_SHELL_STATE, {
            allowedConfigRoot: worldWritableDir,
          }),
        ),
      );
      expect(errWritable.reason).toBe("UntrustedConfigDirectory");
    } finally {
      chmodSync(worldWritableDir, 0o700);
    }

    const fifoStateFile = join(trustedConfigDir, "fifo-state.json");
    expect(Bun.spawnSync(["mkfifo", fifoStateFile]).exitCode).toBe(0);
    const errFifoRead = await Effect.runPromise(
      Effect.flip(readLauncherState(fifoStateFile, opts)),
    );
    expect(errFifoRead.reason).toBe("InvalidPath");
  }

  // 6. Valid exclusive atomic write leaves zero .tmp files behind.
  const cleanDir = join(tmpRoot, "clean-exclusive-config");
  await mkdir(cleanDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(cleanDir, 0o700);
  const cleanStateFile = join(cleanDir, "state.json");
  await Effect.runPromise(
    mutateLauncherStateLocked(cleanStateFile, (s) => s, { allowedConfigRoot: cleanDir }),
  );
  const filesAfter = await readdir(cleanDir);
  expect(filesAfter.filter((f) => f.endsWith(".tmp"))).toEqual([]);
  expect(filesAfter).toContain("state.json");
});

test("multi-instance concurrent delta persistence never resurrects trust revoked by another instance", async () => {
  const sharedConfigDir = join(tmpRoot, "multi-instance-config");
  await mkdir(sharedConfigDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(sharedConfigDir, 0o700);
  const stateFile = join(sharedConfigDir, "state.json");
  const opts = { allowedConfigRoot: sharedConfigDir };

  const projA = await createTaktenProject("multi-proj-a");
  const projB = await createTaktenProject("multi-proj-b");

  // Seed initial disk state with BOTH projA and projB trusted.
  let seeded = EMPTY_SHELL_STATE;
  seeded = upsertLauncherProject(withTrustedProject(seeded, projA), {
    canonicalDir: projA,
    source: "opened",
    touchRecent: true,
  });
  seeded = upsertLauncherProject(withTrustedProject(seeded, projB), {
    canonicalDir: projB,
    source: "opened",
    touchRecent: true,
  });
  await Effect.runPromise(writeLauncherState(stateFile, seeded, opts));

  // Instance 1 loads an early snapshot in memory BEFORE Instance 2 revokes projA's trust.
  const staleSnapshot = await Effect.runPromise(readLauncherState(stateFile, opts));
  expect(staleSnapshot.trustedProjects).toEqual([projA, projB]);

  // Instance 2 revokes projA's trust on disk.
  await Effect.runPromise(
    mutateLauncherStateLocked(stateFile, (disk) => revokeTrustedProject(disk, projA), opts),
  );

  // Instance 1 concurrently persists unrelated window frame, pin, and tag deltas on projB
  // (plus 8 parallel tag updates) — MUST NOT resurrect projA in trustedProjects!
  await Promise.all([
    Effect.runPromise(
      mutateLauncherStateLocked(
        stateFile,
        (disk) => withWindowFrame(disk, projB, { x: 300, y: 180, width: 1100, height: 720 }),
        opts,
      ),
    ),
    Effect.runPromise(
      mutateLauncherStateLocked(stateFile, (disk) => togglePinProject(disk, projB), opts),
    ),
    ...Array.from({ length: 8 }, (_, idx) =>
      Effect.runPromise(
        mutateLauncherStateLocked(
          stateFile,
          (disk) => {
            const existingTags = disk.projects.find((p) => p.canonicalDir === projB)?.tags ?? [];
            return setProjectTags(disk, projB, [...existingTags, `tag-${idx}`]);
          },
          opts,
        ),
      ),
    ),
  ]);

  const finalState = await Effect.runPromise(readLauncherState(stateFile, opts));
  expect(finalState.trustedProjects).not.toContain(projA);
  expect(finalState.trustedProjects).toEqual([projB]);
  expect(finalState.windowFrames[projB]).toEqual({ x: 300, y: 180, width: 1100, height: 720 });
  const finalB = finalState.projects.find((p) => p.canonicalDir === projB);
  expect(finalB?.pinned).toBe(true);
  expect(finalB?.tags.slice().sort()).toEqual(
    Array.from({ length: 8 }, (_, idx) => `tag-${idx}`).sort(),
  );
  const leftoverTmp = (await readdir(sharedConfigDir)).filter((name) => name.endsWith(".tmp"));
  expect(leftoverTmp).toEqual([]);
});

test("upper-ancestor symlinks above allowedConfigRoot and writes exceeding MAX_STATE_FILE_BYTES are strictly rejected", async () => {
  // 1. Symlink in an UPPER ancestor above allowedConfigRoot (`.../symlink-upper/takten-config`) is rejected!
  const realParent = join(tmpRoot, "real-upper-parent");
  const realConfigDir = join(realParent, "takten-config");
  await mkdir(realConfigDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(realConfigDir, 0o700);

  const symlinkUpper = join(tmpRoot, "symlink-upper-parent");
  symlinkSync(realParent, symlinkUpper);
  const viaUpperSymlinkRoot = join(symlinkUpper, "takten-config");
  const viaUpperSymlinkState = join(viaUpperSymlinkRoot, "state.json");

  const upperWriteErr = await Effect.runPromise(
    Effect.flip(
      writeLauncherState(viaUpperSymlinkState, EMPTY_SHELL_STATE, {
        allowedConfigRoot: viaUpperSymlinkRoot,
      }),
    ),
  );
  expect(upperWriteErr.reason).toBe("UntrustedConfigDirectory");

  const upperReadErr = await Effect.runPromise(
    Effect.flip(
      readLauncherState(viaUpperSymlinkState, {
        allowedConfigRoot: viaUpperSymlinkRoot,
      }),
    ),
  );
  expect(upperReadErr.reason).toBe("UntrustedConfigDirectory");

  // 2. Write-side enforces MAX_STATE_FILE_BYTES identically to read-side, leaving existing valid state intact.
  const capConfigDir = join(tmpRoot, "byte-cap-config");
  await mkdir(capConfigDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(capConfigDir, 0o700);
  const capStateFile = join(capConfigDir, "state.json");
  const capOpts = { allowedConfigRoot: capConfigDir };

  const validSeed = withTrustedProject(EMPTY_SHELL_STATE, await createTaktenProject("seed-ok"));
  await Effect.runPromise(writeLauncherState(capStateFile, validSeed, capOpts));

  // Build an oversized ShellState (> 8 MiB serialized UTF-8) via synthetic windowFrames keys.
  const hugeFrames: Record<string, { x: number; y: number; width: number; height: number }> = {};
  const longPrefix = `/workspace/${"p".repeat(180)}-`;
  const countNeeded = Math.ceil((MAX_STATE_FILE_BYTES + 256 * 1024) / 260);
  for (let i = 0; i < countNeeded; i++) {
    hugeFrames[`${longPrefix}${i}`] = { x: 10, y: 20, width: 800, height: 600 };
  }
  const oversizedState = {
    ...validSeed,
    windowFrames: hugeFrames,
  };

  const errWriteOversized = await Effect.runPromise(
    Effect.flip(writeLauncherState(capStateFile, oversizedState, capOpts)),
  );
  expect(errWriteOversized.reason).toBe("WriteFailed");
  expect(errWriteOversized.problem).toContain(String(MAX_STATE_FILE_BYTES));

  const errMutateOversized = await Effect.runPromise(
    Effect.flip(mutateLauncherStateLocked(capStateFile, () => oversizedState, capOpts)),
  );
  expect(errMutateOversized.reason).toBe("WriteFailed");

  // Previous valid state file remains intact and readable!
  const intact = await Effect.runPromise(readLauncherState(capStateFile, capOpts));
  expect(intact.trustedProjects).toEqual(validSeed.trustedProjects);
});

test("real multi-process Bun.spawn OS flock contention merges deltas without resurrecting revoked trust", async () => {
  const mpConfigDir = join(tmpRoot, "multiprocess-flock-config");
  await mkdir(mpConfigDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(mpConfigDir, 0o700);
  const stateFile = join(mpConfigDir, "state.json");
  const opts = { allowedConfigRoot: mpConfigDir };

  const projA = await createTaktenProject("mp-proj-a");
  const projB = await createTaktenProject("mp-proj-b");

  let seeded = EMPTY_SHELL_STATE;
  seeded = upsertLauncherProject(withTrustedProject(seeded, projA), {
    canonicalDir: projA,
    source: "opened",
    touchRecent: true,
  });
  seeded = upsertLauncherProject(withTrustedProject(seeded, projB), {
    canonicalDir: projB,
    source: "opened",
    touchRecent: true,
  });
  await Effect.runPromise(writeLauncherState(stateFile, seeded, opts));

  const ready1 = join(mpConfigDir, ".ready-1");
  const ready2 = join(mpConfigDir, ".ready-2");
  const goFile = join(mpConfigDir, ".go");
  const workerScript = join(import.meta.dir, "testing", "stateWorker.ts");

  const proc1 = Bun.spawn(
    [
      process.execPath,
      "--no-install",
      workerScript,
      "revoke-and-tag",
      mpConfigDir,
      stateFile,
      projA,
      projB,
      ready1,
      goFile,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const proc2 = Bun.spawn(
    [
      process.execPath,
      "--no-install",
      workerScript,
      "frames-and-pins",
      mpConfigDir,
      stateFile,
      projA,
      projB,
      ready2,
      goFile,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  try {
    const waitReadyDeadline = Date.now() + 15_000;
    while ((!existsSync(ready1) || !existsSync(ready2)) && Date.now() < waitReadyDeadline) {
      await Bun.sleep(5);
    }
    expect(existsSync(ready1)).toBe(true);
    expect(existsSync(ready2)).toBe(true);

    // Release both independent OS processes simultaneously to contend on state.json.lock via OS flock!
    await Bun.write(goFile, "go");

    const [code1, code2, err1, err2] = await Promise.all([
      proc1.exited,
      proc2.exited,
      new Response(proc1.stderr).text(),
      new Response(proc2.stderr).text(),
    ]);
    expect({ code1, err1 }).toEqual({ code1: 0, err1: "" });
    expect({ code2, err2 }).toEqual({ code2: 0, err2: "" });
  } finally {
    proc1.kill();
    proc2.kill();
  }

  const merged = await Effect.runPromise(readLauncherState(stateFile, opts));
  // Process 1's revocation of projA MUST NOT be resurrected by Process 2's 12 concurrent RMW writes!
  expect(merged.trustedProjects).not.toContain(projA);
  expect(merged.trustedProjects).toEqual([projB]);

  const entryA = merged.projects.find((p) => p.canonicalDir === projA);
  const entryB = merged.projects.find((p) => p.canonicalDir === projB);
  expect(entryA?.tags).toHaveLength(10);
  expect(entryB?.pinned).toBe(true);
  expect(entryB?.tags).toHaveLength(12);
  expect(merged.windowFrames[projB]).toEqual({ x: 111, y: 211, width: 1200, height: 800 });

  const remainingTmp = (await readdir(mpConfigDir)).filter((f) => f.endsWith(".tmp"));
  expect(remainingTmp).toEqual([]);
});

test("openPinnedStateTargetSync closes opened dirfd on every entryKind or validation exception without descriptor leaks", async () => {
  const fdCountNow = (): number | null => {
    const fdDir =
      process.platform === "darwin"
        ? "/dev/fd"
        : process.platform === "linux"
          ? "/proc/self/fd"
          : null;
    return fdDir !== null && existsSync(fdDir) ? readdirSync(fdDir).length : null;
  };

  const leakConfigDir = join(tmpRoot, "entrykind-throw-leak-config");
  await mkdir(leakConfigDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(leakConfigDir, 0o700);
  const opts = { allowedConfigRoot: leakConfigDir };

  // Warm up lazy FFI symbols before recording baseline fd count.
  await Effect.runPromise(readLauncherState(join(leakConfigDir, "warmup.json"), opts));

  // Case 1: `ENAMETOOLONG` filename (> 255 bytes) passes `isSingleSegment` and forces `entryKind` (`openat`)
  // at `launcherState.ts:298` to throw `PinnedDirError("IoError")` AFTER `pinnedParent` is already open!
  const overlongStateFile = join(leakConfigDir, `${"s".repeat(300)}.json`);

  // Case 2 (POSIX non-root): unreadable `0o000` regular file forces `entryKind` (`openat(..., O_RDONLY)`)
  // at `launcherState.ts:298` to throw `PinnedDirError("PermissionDenied")` AFTER `pinnedParent` is open!
  const unreadableStateFile = join(leakConfigDir, "unreadable-000.json");
  await Bun.write(unreadableStateFile, "{}\n");
  if (process.platform !== "win32") chmodSync(unreadableStateFile, 0o000);

  const baselineFds = fdCountNow();

  try {
    for (let i = 0; i < 30; i++) {
      expect(() => assertStateFileOutsideProjects(overlongStateFile, undefined, opts)).toThrow();
      const readErr = await Effect.runPromise(
        Effect.flip(readLauncherState(overlongStateFile, opts)),
      );
      expect(readErr.reason).toBe("ReadFailed");

      const writeErr = await Effect.runPromise(
        Effect.flip(writeLauncherState(overlongStateFile, EMPTY_SHELL_STATE, opts)),
      );
      expect(writeErr.reason).toBe("WriteFailed");

      const mutateErr = await Effect.runPromise(
        Effect.flip(mutateLauncherStateLocked(overlongStateFile, (s) => s, opts)),
      );
      expect(mutateErr.reason).toBe("WriteFailed");

      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        const permErr = await Effect.runPromise(
          Effect.flip(readLauncherState(unreadableStateFile, opts)),
        );
        expect(permErr.reason).toBe("ReadFailed");
      }
    }
  } finally {
    if (process.platform !== "win32") chmodSync(unreadableStateFile, 0o600);
  }

  const afterFds = fdCountNow();
  if (baselineFds !== null && afterFds !== null) {
    expect(afterFds).toBe(baselineFds);
  }
});

test("mutateLauncherStateLocked executes beforeCommit inside held OS state lock right before atomic replace and aborts cleanly with zero writes on failure", async () => {
  const bcConfigDir = join(tmpRoot, "before-commit-lock-config");
  await mkdir(bcConfigDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(bcConfigDir, 0o700);
  const stateFile = join(bcConfigDir, "state.json");
  const lockFile = `${stateFile}.lock`;
  const opts = { allowedConfigRoot: bcConfigDir };

  const seedProj = await createTaktenProject("bc-seed-proj");
  const staleProj = await createTaktenProject("bc-stale-proj");
  const seeded = upsertLauncherProject(withTrustedProject(EMPTY_SHELL_STATE, seedProj), {
    canonicalDir: seedProj,
    source: "opened",
    touchRecent: true,
  });
  await Effect.runPromise(writeLauncherState(stateFile, seeded, opts));
  const initialStat = lstatSync(stateFile, { bigint: true });
  const initialRaw = readFileSync(stateFile, "utf8");

  let lockWasHeldDuringBeforeCommit = false;
  let diskStillHadSeedOnlyDuringBeforeCommit = false;

  const abortedErr = await Effect.runPromise(
    Effect.flip(
      mutateLauncherStateLocked(
        stateFile,
        (disk) =>
          upsertLauncherProject(disk, {
            canonicalDir: staleProj,
            source: "created",
            touchRecent: true,
          }),
        {
          ...opts,
          beforeCommit: async (nextState) => {
            expect(nextState.recentProjects[0]).toBe(staleProj);
            // Verify OS file lock IS HELD at the exact moment `beforeCommit` runs!
            const probeLease = await Effect.runPromise(
              tryAcquireLease(lockFile, { create: false }),
            );
            lockWasHeldDuringBeforeCommit = probeLease === undefined || probeLease === null;
            if (probeLease) await Effect.runPromise(probeLease.release);

            // Verify `state.json` on disk has NOT been replaced yet!
            const onDisk = await Effect.runPromise(readLauncherState(stateFile, opts));
            diskStillHadSeedOnlyDuringBeforeCommit =
              onDisk.recentProjects.length === 1 && onDisk.recentProjects[0] === seedProj;

            throw new Error("target directory moved while acquiring state lock");
          },
        },
      ),
    ),
  );

  expect(abortedErr.reason).toBe("AbortedBeforeCommit");
  expect(abortedErr.problem).toContain("target directory moved while acquiring state lock");
  expect(lockWasHeldDuringBeforeCommit).toBe(true);
  expect(diskStillHadSeedOnlyDuringBeforeCommit).toBe(true);

  // Zero writes occurred: exact same inode and byte-for-byte file content, and lock is released!
  const afterStat = lstatSync(stateFile, { bigint: true });
  expect({ dev: afterStat.dev, ino: afterStat.ino }).toEqual({
    dev: initialStat.dev,
    ino: initialStat.ino,
  });
  expect(readFileSync(stateFile, "utf8")).toBe(initialRaw);

  const nextCommitted = await Effect.runPromise(
    mutateLauncherStateLocked(
      stateFile,
      (disk) =>
        upsertLauncherProject(disk, {
          canonicalDir: staleProj,
          source: "created",
          touchRecent: true,
        }),
      {
        ...opts,
        beforeCommit: () => {},
      },
    ),
  );
  expect(nextCommitted.recentProjects).toEqual([staleProj, seedProj]);
});
