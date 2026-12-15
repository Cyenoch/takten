import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { existsSync, readdirSync, realpathSync, renameSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Fiber } from "effect";

import {
  detectMissingProjects,
  EMPTY_SHELL_STATE,
  inspectProjectHealth,
  upsertLauncherProject,
} from "./launcherState";
import {
  isSingleSegment,
  openAnchoredDirectorySync,
  PinnedDirError,
  splitPathSegmentsForPlatform,
} from "./pinnedDir";
import {
  MAX_TAKTEN_CONFIG_BYTES,
  readSafeProjectMetadata,
  scanWorkspaceDirectory,
} from "./projectScanner";

let tmpRoot: string;

beforeAll(async () => {
  const raw = await mkdtemp(join(tmpdir(), "takten-scanner-test-"));
  tmpRoot = realpathSync(raw);
});

afterAll(() => rm(tmpRoot, { recursive: true, force: true }));

test("scanWorkspaceDirectory prevents symlink loops, skips ignored directories, and enforces depth and entry caps", async () => {
  const workspace = join(tmpRoot, "workspace-cycles");
  const gameAlpha = join(workspace, "alpha");
  const gameNested = join(workspace, "group", "beta");
  const gameTooDeep = join(workspace, "group", "sub1", "sub2", "sub3", "too-deep");

  for (const dir of [gameAlpha, gameNested, gameTooDeep]) {
    await mkdir(dir, { recursive: true });
    await Bun.write(join(dir, "takten.json"), JSON.stringify({ name: dir.split("/").at(-1) }));
  }

  // Ignored directories with decoy takten.json must never be scanned.
  for (const ignored of [".git", "node_modules", ".takten", "dist", ".hidden-cache"]) {
    const decoy = join(workspace, ignored, "decoy-game");
    await mkdir(decoy, { recursive: true });
    await Bun.write(join(decoy, "takten.json"), JSON.stringify({ name: "decoy" }));
  }

  // Create self-loop, ancestor loop, mutual cycle, and duplicate alias symlink.
  const cycleA = join(workspace, "cycle-a");
  const cycleB = join(workspace, "cycle-b");
  await mkdir(cycleA, { recursive: true });
  await mkdir(cycleB, { recursive: true });
  symlinkSync(workspace, join(workspace, "group", "back-to-root"));
  symlinkSync(cycleA, join(cycleA, "self-link"));
  symlinkSync(cycleB, join(cycleA, "to-b"));
  symlinkSync(cycleA, join(cycleB, "to-a"));
  symlinkSync(gameAlpha, join(workspace, "alpha-alias"));
  symlinkSync(join(workspace, "does-not-exist"), join(workspace, "dangling-link"));

  const result = await Effect.runPromise(scanWorkspaceDirectory(workspace, { maxDepth: 3 }));
  expect(result.truncated).toBe(false);
  expect(result.projects.map((p) => p.canonicalDir).sort()).toEqual(
    [realpathSync(gameAlpha), realpathSync(gameNested)].sort(),
  );

  // Enforce maxEntries cap and maxProjects cap without hanging or throwing.
  const manyRoot = join(tmpRoot, "workspace-many");
  for (let i = 0; i < 12; i++) {
    const dir = join(manyRoot, `proj-${String(i).padStart(2, "0")}`);
    await mkdir(dir, { recursive: true });
    await Bun.write(join(dir, "takten.json"), JSON.stringify({ name: `Game ${i}` }));
  }

  const cappedProjects = await Effect.runPromise(
    scanWorkspaceDirectory(manyRoot, { maxProjects: 4 }),
  );
  expect(cappedProjects.projects).toHaveLength(4);
  expect(cappedProjects.truncated).toBe(true);
  expect(cappedProjects.truncationReason).toBe("max_projects");

  const cappedEntries = await Effect.runPromise(
    scanWorkspaceDirectory(manyRoot, { maxEntries: 5 }),
  );
  expect(cappedEntries.entriesVisited).toBe(5);
  expect(cappedEntries.truncated).toBe(true);
  expect(cappedEntries.truncationReason).toBe("max_entries");
});

test("untrusted workspace scan and metadata inspection execute zero subprocesses and zero project code while isolating corrupt/symlinked/oversized configs", async () => {
  const workspace = join(tmpRoot, "workspace-untrusted");
  const canaryFile = join(tmpRoot, "must-never-exist.canary");

  // 1. Untrusted project packed with code-execution traps.
  const trappedGame = join(workspace, "trapped-game");
  await mkdir(join(trappedGame, "plugins"), { recursive: true });
  await mkdir(join(trappedGame, "src"), { recursive: true });
  const trapCode = `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(canaryFile)}, "executed");
throw new Error("untrusted project code must never run");
`;
  await Bun.write(join(trappedGame, "plugins", "evil.ts"), trapCode);
  await Bun.write(join(trappedGame, "src", "main.ts"), trapCode);
  await Bun.write(join(trappedGame, "src", "authoring.ts"), trapCode);
  await Bun.write(join(trappedGame, ".env"), "NODE_OPTIONS=--require=./plugins/evil.ts\n");
  await Bun.write(join(trappedGame, "bunfig.toml"), 'preload = ["./plugins/evil.ts"]\n');
  await Bun.write(
    join(trappedGame, "takten.json"),
    JSON.stringify({
      name: "Trapped Untrusted Game",
      entry: "src/main.ts",
      plugins: [{ use: "./plugins/evil.ts" }],
    }),
  );

  // 2. Corrupt JSON takten.json
  const brokenJsonGame = join(workspace, "broken-json");
  await mkdir(brokenJsonGame, { recursive: true });
  await Bun.write(join(brokenJsonGame, "takten.json"), "{ invalid json !!!");

  // 3. Oversized takten.json (> 64 KiB)
  const hugeCfgGame = join(workspace, "huge-config");
  await mkdir(hugeCfgGame, { recursive: true });
  await Bun.write(
    join(hugeCfgGame, "takten.json"),
    JSON.stringify({ name: "huge", pad: "x".repeat(MAX_TAKTEN_CONFIG_BYTES + 1024) }),
  );

  // 4. Symlinked takten.json escaping outside project directory
  const symlinkCfgGame = join(workspace, "symlink-config");
  await mkdir(symlinkCfgGame, { recursive: true });
  const externalJson = join(tmpRoot, "external-target.json");
  await Bun.write(externalJson, JSON.stringify({ name: "Leaked External Name" }));
  symlinkSync(externalJson, join(symlinkCfgGame, "takten.json"));

  const spawnSpy = spyOn(Bun, "spawn");
  const spawnSyncSpy = spyOn(Bun, "spawnSync");
  try {
    const scan = await Effect.runPromise(scanWorkspaceDirectory(workspace));
    expect(spawnSpy).toHaveBeenCalledTimes(0);
    expect(spawnSyncSpy).toHaveBeenCalledTimes(0);
    expect(existsSync(canaryFile)).toBe(false);

    const byDir = new Map(scan.projects.map((p) => [p.canonicalDir, p]));

    const trapped = byDir.get(realpathSync(trappedGame));
    expect(trapped).toEqual({
      canonicalDir: realpathSync(trappedGame),
      name: "Trapped Untrusted Game",
      metadataStatus: "ok",
    });

    const broken = byDir.get(realpathSync(brokenJsonGame));
    expect(broken?.metadataStatus).toBe("invalid");
    expect(broken?.name).toBe("broken-json");

    const huge = byDir.get(realpathSync(hugeCfgGame));
    expect(huge?.metadataStatus).toBe("invalid");
    expect(huge?.metadataProblem).toContain("exceeds");

    // Symlinked takten.json escaping outside project directory is never registered by workspace scan.
    expect(byDir.has(realpathSync(symlinkCfgGame))).toBe(false);

    // Direct metadata probe also never follows symlinked takten.json
    const directMeta = readSafeProjectMetadata(realpathSync(symlinkCfgGame));
    expect(directMeta.status).toBe("invalid_config");
    if (directMeta.status === "invalid_config") {
      expect(directMeta.problem).toContain("symbolic link");
    }
  } finally {
    spawnSpy.mockRestore();
    spawnSyncSpy.mockRestore();
  }
});

test("out-of-bounds directory symlinks and out-of-bounds takten.json symlinks are strictly rejected without registering external projects", async () => {
  const insideRoot = join(tmpRoot, "containment-inside");
  const outsideRoot = join(tmpRoot, "containment-outside");
  const outsideSecretProject = join(outsideRoot, "secret-external-game");
  const insideLegitProject = join(insideRoot, "legit-inside-game");
  const insideConfigSymlinkDir = join(insideRoot, "config-symlink-escape");

  await mkdir(outsideSecretProject, { recursive: true });
  await Bun.write(
    join(outsideSecretProject, "takten.json"),
    JSON.stringify({ name: "External Secret Project" }),
  );

  await mkdir(insideLegitProject, { recursive: true });
  await Bun.write(
    join(insideLegitProject, "takten.json"),
    JSON.stringify({ name: "Inside Legit Project" }),
  );

  await mkdir(insideConfigSymlinkDir, { recursive: true });
  // 1. Directory symlink pointing directly to an external project outside scan root.
  symlinkSync(outsideSecretProject, join(insideRoot, "escape-to-external-project"));
  // 2. Directory symlink pointing to an external parent tree containing projects.
  symlinkSync(outsideRoot, join(insideRoot, "escape-to-external-tree"));
  // 3. Inside directory whose takten.json is a symlink pointing outside scan root, with NO sibling regular files.
  symlinkSync(
    join(outsideSecretProject, "takten.json"),
    join(insideConfigSymlinkDir, "takten.json"),
  );

  const scan = await Effect.runPromise(scanWorkspaceDirectory(insideRoot));
  expect(scan.projects.map((p) => p.canonicalDir)).toEqual([realpathSync(insideLegitProject)]);
  expect(scan.projects.some((p) => p.canonicalDir === realpathSync(outsideSecretProject))).toBe(
    false,
  );
  expect(scan.projects.some((p) => p.canonicalDir === realpathSync(insideConfigSymlinkDir))).toBe(
    false,
  );

  // Direct metadata probe with requiredRoot also rejects canonical paths outside requiredRoot.
  const escapedMeta = readSafeProjectMetadata(realpathSync(outsideSecretProject), {
    requiredRoot: realpathSync(insideRoot),
  });
  expect(escapedMeta.status).toBe("invalid_config");
  if (escapedMeta.status === "invalid_config") {
    expect(escapedMeta.problem).toContain("escapes allowed workspace root");
  }
});

test("FIFO named pipe on takten.json never blocks open/read, and streaming opendir stops before materializing huge directories", async () => {
  const fifoWorkspace = join(tmpRoot, "workspace-fifo-and-stream");
  const fifoProject = join(fifoWorkspace, "fifo-trap-game");
  const normalProject = join(fifoWorkspace, "normal-game");
  await mkdir(fifoProject, { recursive: true });
  await mkdir(normalProject, { recursive: true });
  await Bun.write(join(normalProject, "takten.json"), JSON.stringify({ name: "Normal Game" }));

  if (process.platform !== "win32") {
    const fifoPath = join(fifoProject, "takten.json");
    const mkfifo = Bun.spawnSync(["mkfifo", fifoPath]);
    expect(mkfifo.exitCode).toBe(0);

    // Without O_NONBLOCK + fstat.isFile(), opening a writerless FIFO blocks forever.
    const startedAt = performance.now();
    const fifoMeta = readSafeProjectMetadata(realpathSync(fifoProject));
    expect(performance.now() - startedAt).toBeLessThan(3_000);
    expect(fifoMeta.status).toBe("invalid_config");

    const fifoScan = await Effect.runPromise(scanWorkspaceDirectory(fifoWorkspace));
    expect(fifoScan.projects.map((p) => p.canonicalDir)).toEqual([realpathSync(normalProject)]);
  }

  // Create 120 child directories and verify streaming opendir stops immediately at maxEntries=12.
  const wideRoot = join(tmpRoot, "workspace-wide-stream");
  await mkdir(wideRoot, { recursive: true });
  for (let i = 0; i < 120; i++) {
    await mkdir(join(wideRoot, `entry-${String(i).padStart(3, "0")}`));
  }
  const streamed = await Effect.runPromise(scanWorkspaceDirectory(wideRoot, { maxEntries: 12 }));
  expect(streamed.entriesVisited).toBe(12);
  expect(streamed.truncated).toBe(true);
  expect(streamed.truncationReason).toBe("max_entries");
});

function currentProcessOpenFdCount(): number | null {
  const fdDir =
    process.platform === "darwin"
      ? "/dev/fd"
      : process.platform === "linux"
        ? "/proc/self/fd"
        : null;
  if (fdDir === null || !existsSync(fdDir)) return null;
  return readdirSync(fdDir).length;
}

test("interrupting scanWorkspaceDirectory mid-traversal releases all scoped directory handles and blocks mid-scan ancestor symlink swaps", async () => {
  // 1. Mid-scan Fiber interruption across 12 repeated nested scans leaks ZERO descriptors.
  const interruptTree = join(tmpRoot, "workspace-interrupt-leak");
  for (let b = 0; b < 6; b++) {
    const leaf = join(interruptTree, `branch-${b}`, "level-2", "level-3");
    await mkdir(leaf, { recursive: true });
    for (let k = 0; k < 10; k++) {
      await mkdir(join(leaf, `sub-${k}`), { recursive: true });
    }
  }

  await Effect.runPromise(scanWorkspaceDirectory(interruptTree, { maxEntries: 2 }));
  const baselineFds = currentProcessOpenFdCount();

  for (let round = 0; round < 12; round++) {
    await Effect.runPromise(
      Effect.gen(function* () {
        const deepReached = yield* Deferred.make<void>();
        const holdForever = yield* Deferred.make<void>();
        let seen = 0;

        const scanFiber = yield* Effect.forkChild(
          scanWorkspaceDirectory(interruptTree, {
            maxDepth: 4,
            onVisitEntry: Effect.gen(function* () {
              seen++;
              if (seen === 8) {
                yield* Deferred.succeed(deepReached, undefined);
                yield* Deferred.await(holdForever);
              }
            }),
          }),
        );

        yield* Deferred.await(deepReached);
        // Interrupt while multiple nested directory cursors are open on the stack.
        yield* Fiber.interrupt(scanFiber);
      }),
    );
  }

  const afterFds = currentProcessOpenFdCount();
  if (baselineFds !== null && afterFds !== null) {
    expect(afterFds).toBe(baselineFds);
  }

  // 2. Mid-scan ancestor replacement: swapping an entered directory with a symlink to an external
  //    directory CANNOT escape into the external tree.
  const swapInside = join(tmpRoot, "workspace-midscan-inside");
  const swapOutside = join(tmpRoot, "workspace-midscan-outside");
  const outsideSecret = join(swapOutside, "escaped-secret");
  const groupDir = join(swapInside, "group");
  const legitNested = join(groupDir, "nested", "legit-game");

  await mkdir(outsideSecret, { recursive: true });
  await Bun.write(join(outsideSecret, "takten.json"), JSON.stringify({ name: "Escaped Secret" }));
  await mkdir(legitNested, { recursive: true });
  await Bun.write(join(legitNested, "takten.json"), JSON.stringify({ name: "Legit Nested" }));

  let swapped = false;
  const movedAside = join(tmpRoot, "workspace-midscan-group-moved");
  const scanAfterSwap = await Effect.runPromise(
    scanWorkspaceDirectory(swapInside, {
      maxDepth: 4,
      onVisitEntry: Effect.sync(() => {
        if (!swapped && process.platform !== "win32") {
          swapped = true;
          renameSync(groupDir, movedAside);
          symlinkSync(swapOutside, groupDir);
        }
      }),
    }),
  );

  expect(scanAfterSwap.projects.some((p) => p.canonicalDir === realpathSync(outsideSecret))).toBe(
    false,
  );
});

test("POSIX backslash directory names stay bound to their exact inode and mid-walk ancestor swaps are rejected", async () => {
  // 1. POSIX directory containing literal `\` is never split into subdirectories or redirected to a decoy tree.
  expect(isSingleSegment("dir\\with\\backslash", "linux")).toBe(true);
  expect(isSingleSegment("dir\\with\\backslash", "darwin")).toBe(true);
  expect(isSingleSegment("dir\\with\\backslash", "win32")).toBe(false);
  expect(splitPathSegmentsForPlatform("/alpha/dir\\with\\backslash/leaf", "linux")).toEqual({
    root: "/",
    segments: ["alpha", "dir\\with\\backslash", "leaf"],
  });

  if (process.platform !== "win32") {
    const backslashRoot = join(tmpRoot, "posix-backslash-ws");
    const literalBackslashDir = join(backslashRoot, "my\\real\\game");
    const decoyNestedDir = join(backslashRoot, "my", "real", "game");

    await mkdir(literalBackslashDir, { recursive: true });
    await Bun.write(
      join(literalBackslashDir, "takten.json"),
      JSON.stringify({ name: "Literal Backslash Project" }),
    );
    await mkdir(decoyNestedDir, { recursive: true });
    await Bun.write(
      join(decoyNestedDir, "takten.json"),
      JSON.stringify({ name: "Decoy Split Project" }),
    );

    const pinnedBackslash = openAnchoredDirectorySync(literalBackslashDir, {
      mode: "strict-ancestors",
      rejectLeafSymlink: true,
    });
    try {
      expect(pinnedBackslash.path).toBe(realpathSync(literalBackslashDir));
      const meta = readSafeProjectMetadata(literalBackslashDir);
      expect(meta).toEqual({ status: "ok", name: "Literal Backslash Project" });
    } finally {
      pinnedBackslash.close();
    }

    const scanned = await Effect.runPromise(scanWorkspaceDirectory(backslashRoot, { maxDepth: 1 }));
    // At maxDepth: 1, ONLY the single-segment `my\real\game` child can be found (3-level decoy is deeper).
    expect(scanned.projects).toEqual([
      {
        canonicalDir: realpathSync(literalBackslashDir),
        name: "Literal Backslash Project",
        metadataStatus: "ok",
      },
    ]);

    // 2. Mid-walk ancestor swap is rejected and leaks ZERO descriptors.
    const hohBase = join(tmpRoot, "hand-over-hand-swap");
    const realMid = join(hohBase, "mid");
    const realLeaf = join(realMid, "leaf");
    const decoyMid = join(tmpRoot, "hand-over-hand-decoy-mid");
    const decoyLeaf = join(decoyMid, "leaf");
    await mkdir(realLeaf, { recursive: true });
    await mkdir(decoyLeaf, { recursive: true });

    const beforeFds = currentProcessOpenFdCount();

    // 2a. Swap `mid` into a symlink right before the walker opens `"mid"`.
    const movedRealMid = join(tmpRoot, "hand-over-hand-mid-moved-1");
    expect(() =>
      openAnchoredDirectorySync(realLeaf, {
        mode: "canonical-target",
        onBeforeStep: (_idx, seg) => {
          if (seg === "mid") {
            renameSync(realMid, movedRealMid);
            symlinkSync(decoyMid, realMid);
          }
        },
      }),
    ).toThrow(PinnedDirError);

    // Restore and test 2b: swap `mid` to a DIFFERENT real directory mid-walk -> rejected by canonical inode check.
    await rm(realMid, { force: true });
    renameSync(movedRealMid, realMid);
    const movedRealMid2 = join(tmpRoot, "hand-over-hand-mid-moved-2");
    expect(() =>
      openAnchoredDirectorySync(realLeaf, {
        mode: "canonical-target",
        onBeforeStep: (_idx, seg) => {
          if (seg === "mid") {
            renameSync(realMid, movedRealMid2);
            renameSync(decoyMid, realMid);
          }
        },
      }),
    ).toThrow(PinnedDirError);

    const afterFds = currentProcessOpenFdCount();
    if (beforeFds !== null && afterFds !== null) {
      expect(afterFds).toBe(beforeFds);
    }
  }
});

test("openAnchoredDirectorySync maps ENOTDIR ancestors to PinnedDirError(NotDirectory) for health probes and permits ..foo child directories", async () => {
  const root = join(tmpRoot, "enotdir-and-dotdotfoo");
  const fileAncestor = join(root, "file-not-dir");
  const subPath = join(fileAncestor, "sub");
  const dotDotDir = join(root, "..foo");

  await mkdir(root, { recursive: true });
  await mkdir(dotDotDir, { recursive: true });
  await Bun.write(fileAncestor, "regular file blocking sub/");

  let caught: unknown;
  try {
    openAnchoredDirectorySync(subPath, {
      mode: "strict-ancestors",
      rejectLeafSymlink: true,
    });
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(PinnedDirError);
  expect((caught as PinnedDirError).reason).toBe("NotDirectory");

  expect(inspectProjectHealth(subPath)).toBe("directory_missing");
  const state = upsertLauncherProject(EMPTY_SHELL_STATE, {
    canonicalDir: subPath,
    name: "Blocked Project",
  });
  expect(detectMissingProjects(state)).toEqual([
    { canonicalDir: subPath, reason: "directory_missing" },
  ]);

  const pinnedDotDot = openAnchoredDirectorySync(dotDotDir, {
    mode: "canonical-target",
    boundaryRoot: root,
  });
  pinnedDotDot.close();
});
