import { afterAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import { acquireLeaseScoped, tryAcquireLease } from "./lease";
import {
  pruneReleases,
  publishOutput,
  publishRelease,
  readRelease,
  verifyOutputDestination,
  type PublishPlace,
} from "./publish";

const root = await mkdtemp(join(tmpdir(), "engine-host-publish-"));
afterAll(() => rm(root, { recursive: true, force: true }));

const MARK_FILE = ".build-mark";
const MARKER = "Built by test-publisher";
const ownedDir = { file: MARK_FILE, marker: MARKER };

const nonLockEntries = async (dir: string): Promise<string[]> =>
  (await readdir(dir)).filter((name) => !name.endsWith(".publish.lock")).sort();

const STAGING = /^\.(?:stage|.+-publish)-/;
/**
 * The staging directories in `dir` that carry the publisher's mark. A publisher that is killed before it wrote the mark
 * leaves an empty one. Nothing proves whose that is, so it stays, and it is not in here.
 */
const markedStaging = async (dir: string): Promise<string[]> => {
  const marked: string[] = [];
  for (const name of (await readdir(dir)).filter((each) => STAGING.test(each))) {
    let mark: string;
    try {
      mark = await readFile(join(dir, name, ".publish-owner"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (mark.trimEnd() === MARKER) marked.push(name);
  }
  return marked;
};

test("tryAcquireLease is exclusive even within one process and releases immediately when closed", async () => {
  const lockPath = join(root, "same-process.lease");
  const first = await Effect.runPromise(tryAcquireLease(lockPath, { create: true }));
  expect(first).toBeDefined();

  const second = await Effect.runPromise(tryAcquireLease(lockPath, { create: false }));
  expect(second).toBeUndefined();

  await Effect.runPromise(first!.release);

  const third = await Effect.runPromise(tryAcquireLease(lockPath, { create: false }));
  expect(third).toBeDefined();
  await Effect.runPromise(third!.release);
});

test("OS kernel releases flock lease immediately when the holding process is killed with SIGKILL", async () => {
  if (process.platform === "win32") return;
  const lockPath = join(root, "sigkill-child.lease");
  const readyPath = join(root, "sigkill-child.ready");
  const leaseModule = join(import.meta.dir, "lease.ts");

  const holder = spawn(
    process.execPath,
    [
      "-e",
      `import { Effect } from "effect";
import { tryAcquireLease } from ${JSON.stringify(leaseModule)};
const lease = await Effect.runPromise(tryAcquireLease(${JSON.stringify(lockPath)}, { create: true }));
if (!lease) process.exit(2);
await Bun.write(${JSON.stringify(readyPath)}, "locked");
await Bun.sleep(60_000);`,
    ],
    { stdio: "ignore" },
  );
  const holderExited = new Promise<void>((done) => holder.once("exit", () => done()));

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !(await Bun.file(readyPath).exists())) {
    await Bun.sleep(10);
  }
  expect(await Bun.file(readyPath).exists()).toBe(true);

  expect(await Effect.runPromise(tryAcquireLease(lockPath, { create: false }))).toBeUndefined();

  holder.kill("SIGKILL");
  await holderExited;

  const reclaimed = await Effect.runPromise(tryAcquireLease(lockPath, { create: false }));
  expect(reclaimed).toBeDefined();
  await Effect.runPromise(reclaimed!.release);
});

test("tryAcquireLease refuses a symlinked lock file", async () => {
  const target = join(root, "real-lock-target");
  const link = join(root, "symlink-lock");
  await Bun.write(target, "keep");
  await symlink(target, link);

  const error = await Effect.runPromise(Effect.flip(tryAcquireLease(link, { create: true })));
  expect(error._tag).toBe("LeaseError");
  expect(error.problem).toContain("symbolic link");
});

test("publishOutput refuses a symlinked output parent before staging and leaves sibling untouched", async () => {
  const project = join(root, "symlink-parent-project");
  const sibling = join(root, "symlink-parent-sibling");
  const src = join(root, "symlink-parent-src");
  await mkdir(project, { recursive: true });
  await mkdir(join(sibling, "dev-channel"), { recursive: true });
  await mkdir(src, { recursive: true });
  await Bun.write(join(sibling, "dev-channel", "precious.txt"), "do-not-replace");
  await Bun.write(join(sibling, "dev-channel", MARK_FILE), `${MARKER}\n`);
  await Bun.write(join(src, "new.txt"), "new-build");
  await symlink(sibling, join(project, "dist"));

  const preflightError = await Effect.runPromise(
    Effect.flip(
      verifyOutputDestination(join(project, "dist", "dev-channel"), ownedDir, {
        boundaryRoot: project,
      }),
    ),
  );
  expect(preflightError._tag).toBe("PublishPathError");

  const error = await Effect.runPromise(
    Effect.flip(
      publishOutput(
        { from: src, to: join(project, "dist", "dev-channel"), ownership: ownedDir },
        { boundaryRoot: project },
      ),
    ),
  );
  expect(error._tag).toBe("PublishPathError");
  expect(error.message).toContain("symbolic link");
  expect(await Bun.file(join(sibling, "dev-channel", "precious.txt")).text()).toBe(
    "do-not-replace",
  );
  expect(await readdir(sibling)).toEqual(["dev-channel"]);
});

test("publishOutput refuses paths escaping boundaryRoot and non-empty unowned destinations", async () => {
  const project = join(root, "boundary-project");
  const outside = join(root, "outside-dest");
  const unowned = join(project, "build", "dev-channel");
  const src = join(root, "boundary-src");
  await mkdir(unowned, { recursive: true });
  await mkdir(src, { recursive: true });
  await Bun.write(join(unowned, "user-file.txt"), "keep-me");
  await Bun.write(join(src, "app.txt"), "new");

  const escapeError = await Effect.runPromise(
    Effect.flip(
      publishOutput({ from: src, to: outside, ownership: ownedDir }, { boundaryRoot: project }),
    ),
  );
  expect(escapeError._tag).toBe("PublishPathError");
  expect(escapeError.message).toContain("strictly inside");

  const ownershipError = await Effect.runPromise(
    Effect.flip(
      publishOutput({ from: src, to: unowned, ownership: ownedDir }, { boundaryRoot: project }),
    ),
  );
  expect(ownershipError._tag).toBe("PublishOwnershipError");
  expect(await Bun.file(join(unowned, "user-file.txt")).text()).toBe("keep-me");
});

test("a parent directory that is replaced by a link while a publish runs leaves the link's target as it is", async () => {
  const project = join(root, "swap-project");
  const dist = join(project, "dist");
  const moved = join(project, "dist-moved");
  const outside = join(root, "swap-outside");
  const src = join(root, "swap-src");
  await mkdir(dist, { recursive: true });
  await Bun.write(join(outside, "dev-channel", "precious.txt"), "do-not-touch");
  await Bun.write(join(outside, "dev-channel", MARK_FILE), `${MARKER}\n`);
  await Bun.write(join(src, "new.txt"), "new-build");

  let bystander = "";
  let isSwapped = false;
  // Runs once the publish has its directories open and its staging directory in `dist`.
  const swap = ({ staging }: PublishPlace) =>
    Effect.sync(() => {
      // What a cleanup by name would remove behind the link.
      bystander = join(outside, basename(staging.path), "bystander.txt");
      mkdirSync(dirname(bystander));
      writeFileSync(bystander, "do-not-delete");
      try {
        renameSync(dist, moved);
      } catch (error) {
        // Windows may refuse to rename a directory that a publish has open, and then the swap ends here.
        const { code = "" } = error as NodeJS.ErrnoException;
        if (process.platform === "win32" && ["EBUSY", "EPERM", "EACCES"].includes(code)) return;
        throw error;
      }
      symlinkSync(outside, dist);
      isSwapped = true;
    });
  await Effect.runPromise(
    publishOutput(
      { from: src, to: join(dist, "dev-channel"), ownership: ownedDir },
      { boundaryRoot: project, beforeCommit: swap },
    ),
  );

  // Swapped or not, nothing outside changes.
  expect(await Bun.file(bystander).text()).toBe("do-not-delete");
  expect((await readdir(outside)).sort()).toEqual(
    ["dev-channel", basename(dirname(bystander))].sort(),
  );
  expect((await readdir(join(outside, "dev-channel"))).sort()).toEqual(
    [MARK_FILE, "precious.txt"].sort(),
  );
  expect(await Bun.file(join(outside, "dev-channel", "precious.txt")).text()).toBe("do-not-touch");
  // The build is in the directory that the publish had open, wherever that is by now.
  const published = join(isSwapped ? moved : dist, "dev-channel");
  expect(await Bun.file(join(published, "new.txt")).text()).toBe("new-build");
});

test("repro #2 (single target): readers never observe missing destination during commits or after SIGKILL mid-commit", async () => {
  if (process.platform === "win32") return;
  const project = join(root, "repro2-single-sigkill");
  const dst = join(project, "build", "dev-channel");
  const initSrc = join(root, "repro2-src-v0");
  await mkdir(project, { recursive: true });
  await mkdir(initSrc, { recursive: true });
  await Bun.write(join(initSrc, "version.txt"), "v0");
  await Bun.write(join(initSrc, MARK_FILE), MARKER);
  await Effect.runPromise(
    publishOutput(
      { from: initSrc, to: dst, ownership: ownedDir, moveSource: false },
      { boundaryRoot: project },
    ),
  );

  const publishModule = join(import.meta.dir, "publish.ts");
  const startedFile = join(root, "repro2-single.started");
  const child = spawn(
    process.execPath,
    [
      "-e",
      `import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { publishOutput } from ${JSON.stringify(publishModule)};
const root = ${JSON.stringify(root)};
const project = ${JSON.stringify(project)};
const dst = ${JSON.stringify(dst)};
const ownedDir = ${JSON.stringify(ownedDir)};
await Bun.write(${JSON.stringify(startedFile)}, "1");
for (let i = 1; i <= 200; i++) {
  const src = join(root, "repro2-loop-" + i);
  await mkdir(src, { recursive: true });
  await Bun.write(join(src, "version.txt"), "v" + i);
  await Bun.write(join(src, ${JSON.stringify(MARK_FILE)}), ${JSON.stringify(MARKER)});
  await Effect.runPromise(publishOutput({ from: src, to: dst, ownership: ownedDir }, { boundaryRoot: project }));
}`,
    ],
    { stdio: "ignore" },
  );
  const childExited = new Promise<void>((done) => child.once("exit", () => done()));

  const bootDeadline = Date.now() + 15_000;
  while (Date.now() < bootDeadline && !(await Bun.file(startedFile).exists())) {
    await Bun.sleep(5);
  }
  expect(await Bun.file(startedFile).exists()).toBe(true);

  let missingReads = 0;
  let validReads = 0;
  const stopAt = Date.now() + 120;
  while (Date.now() < stopAt) {
    try {
      const text = readFileSync(join(dst, "version.txt"), "utf8");
      if (/^v\d+$/.test(text)) validReads++;
      else missingReads++;
    } catch {
      missingReads++;
    }
  }
  child.kill("SIGKILL");
  await childExited;

  const afterKill = await Bun.file(join(dst, "version.txt"))
    .text()
    .catch(() => "MISSING");
  expect(validReads).toBeGreaterThan(0);
  expect(missingReads).toBe(0);
  expect(afterKill).toMatch(/^v\d+$/);

  // The next publish recovers cleanly and removes every marked `.dev-channel-publish-*` that the killed one left.
  const recoverySrc = join(root, "repro2-recovery");
  await mkdir(recoverySrc, { recursive: true });
  await Bun.write(join(recoverySrc, "version.txt"), "v-recovered");
  await Bun.write(join(recoverySrc, MARK_FILE), MARKER);
  await Effect.runPromise(
    publishOutput({ from: recoverySrc, to: dst, ownership: ownedDir }, { boundaryRoot: project }),
  );
  expect(await Bun.file(join(dst, "version.txt")).text()).toBe("v-recovered");
  expect(await markedStaging(join(project, "build"))).toEqual([]);
});

test("SIGKILL mid-release never exposes mixed versions; crash leftovers go, published generations stay until pruned", async () => {
  if (process.platform === "win32") return;
  const project = join(root, "release-sigkill");
  const stream = { directory: join(project, "build", "stable-channel"), marker: MARKER };
  await mkdir(project, { recursive: true });
  const publish = (content: Parameters<typeof publishRelease>[1]) =>
    Effect.runPromise(publishRelease(stream, content, { boundaryRoot: project }));
  const read = () => Effect.runPromise(readRelease(stream, { boundaryRoot: project }));

  const makeSources = async (tag: string) => {
    const appSrc = join(root, `gen-app-${tag}`);
    const dmgSrc = join(root, `gen-dmg-${tag}`, "app.dmg");
    await Bun.write(join(appSrc, "version.txt"), `app-${tag}`);
    await Bun.write(dmgSrc, `dmg-${tag}`);
    return { bundle: appSrc, artifacts: [dmgSrc] };
  };
  await publish(await makeSources("v0"));

  const publishModule = join(import.meta.dir, "publish.ts");
  const startedFile = join(root, "release-sigkill.started");
  const child = spawn(
    process.execPath,
    [
      "-e",
      `import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { publishRelease } from ${JSON.stringify(publishModule)};
const root = ${JSON.stringify(root)};
const stream = ${JSON.stringify(stream)};
for (let i = 1; process.ppid === ${process.pid}; i++) {
  const tag = "v" + i;
  const appSrc = join(root, "gen-loop-app-" + i);
  const dmgSrc = join(root, "gen-loop-dmg-" + i, "app.dmg");
  await mkdir(appSrc, { recursive: true });
  for (let f = 0; f < 8; f++) await Bun.write(join(appSrc, "asset-" + f + ".txt"), tag);
  await Bun.write(join(appSrc, "version.txt"), "app-" + tag);
  await Bun.write(dmgSrc, "dmg-" + tag);
  await Effect.runPromise(
    publishRelease(
      stream,
      { bundle: appSrc, artifacts: [dmgSrc] },
      { boundaryRoot: ${JSON.stringify(project)} },
    ),
  );
  if (i === 2) await Bun.write(${JSON.stringify(startedFile)}, tag);
}`,
    ],
    { stdio: "ignore" },
  );
  const childExited = new Promise<NodeJS.Signals | null>((done) =>
    child.once("exit", (_, signal) => done(signal)),
  );
  try {
    await expect
      .poll(() => Bun.file(startedFile).exists(), {
        interval: 5,
        timeout: 15_000,
        message: "publisher committed two generations",
      })
      .toBe(true);
  } finally {
    child.kill("SIGKILL");
    await childExited;
  }
  expect(await childExited).toBe("SIGKILL");

  const afterKill = await read();
  const app = await Bun.file(join(afterKill.bundle, "version.txt")).text();
  const tag = /^app-(v\d+)$/.exec(app)?.[1];
  expect(tag).toBeDefined();
  expect(afterKill.artifacts).toEqual([join(afterKill.directory, "artifacts", "app.dmg")]);
  expect(await Bun.file(afterKill.artifacts[0]!).text()).toBe(`dmg-${tag}`);

  // A publish that fails on an artifact leaves the current generation and no staged copy.
  const brokenApp = join(root, "gen-broken-app");
  await mkdir(brokenApp, { recursive: true });
  await Bun.write(join(brokenApp, "version.txt"), "app-broken");
  const failure = await Effect.runPromise(
    Effect.flip(
      publishRelease(
        stream,
        { bundle: brokenApp, artifacts: [join(root, "missing", "app.dmg")] },
        { boundaryRoot: project },
      ),
    ),
  );
  expect(failure._tag).toBe("PublishStageError");
  expect((await read()).generation).toBe(afterKill.generation);

  // A kill can also land between publishes. Exercise recovery from an unfinished generation every time.
  const abandoned = join(stream.directory, `.stage-${crypto.randomUUID()}`);
  await Bun.write(join(abandoned, ".publish-owner"), `${MARKER}\n`);
  await Bun.write(join(abandoned, "incomplete"), "partial");
  const final = await publish(await makeSources("final"));
  expect(await Bun.file(join(abandoned, "incomplete")).exists()).toBe(false);
  expect(await markedStaging(stream.directory)).toEqual([]);
  expect(await readdir(stream.directory)).toContain(afterKill.generation);

  // An unmarked look-alike of a generation is not ours and survives pruning.
  const stranger = join(stream.directory, crypto.randomUUID());
  await mkdir(stranger);
  await Bun.write(join(stranger, "notes.txt"), "keep");
  await Bun.write(join(stream.directory, "notes.txt"), "keep");
  await Effect.runPromise(pruneReleases(stream, { boundaryRoot: project }));
  expect(
    (await nonLockEntries(stream.directory)).filter(
      (name) => name !== ".publish-owner" && !STAGING.test(name),
    ),
  ).toEqual(
    [
      afterKill.generation,
      final.generation,
      "notes.txt",
      "release.json",
      basename(stranger),
    ].sort(),
  );
  const resolved = await read();
  expect(await Bun.file(join(resolved.bundle, "version.txt")).text()).toBe("app-final");
  expect(resolved.artifacts).toEqual([join(resolved.directory, "artifacts", "app.dmg")]);
  expect(await Bun.file(resolved.artifacts[0]!).text()).toBe("dmg-final");
});

test("publishOutput keeps previous build and cleans staging via Scope on mid-copy failure", async () => {
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const project = join(root, "stage-fail-project");
  const src = join(root, "stage-fail-src");
  const dst = join(project, "build", "dev-channel");
  await mkdir(src, { recursive: true });
  await mkdir(dst, { recursive: true });
  await Bun.write(join(src, "a.bin"), "aaa");
  await Bun.write(join(src, "b.bin"), "bbb");
  await chmod(join(src, "b.bin"), 0o000);
  await Bun.write(join(dst, "old.txt"), "previous-good");
  await Bun.write(join(dst, MARK_FILE), `${MARKER}\n`);

  try {
    const error = await Effect.runPromise(
      Effect.flip(
        publishOutput(
          { from: src, to: dst, ownership: ownedDir, moveSource: false },
          { boundaryRoot: project },
        ),
      ),
    );
    expect(error._tag).toBe("PublishStageError");
    expect(await Bun.file(join(dst, "old.txt")).text()).toBe("previous-good");
    expect(await nonLockEntries(join(project, "build"))).toEqual(["dev-channel"]);
  } finally {
    await chmod(join(src, "b.bin"), 0o644).catch(() => undefined);
  }
});

test("repro #4: acquireLeaseScoped wait is immediately interruptible, advances on TestClock, and staging interruption cleans up via Scope", async () => {
  const lockPath = join(root, "repro4-interrupt.lock");
  const held = await Effect.runPromise(tryAcquireLease(lockPath, { create: true }));
  expect(held).toBeDefined();
  try {
    const start = performance.now();
    await Effect.runPromise(
      Effect.gen(function* () {
        const waiter = yield* Effect.forkChild(
          Effect.scoped(acquireLeaseScoped(lockPath, { timeoutMs: 4_000 })),
        );
        yield* Effect.sleep("40 millis");
        yield* Fiber.interrupt(waiter);
      }),
    );
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(2_000);

    // Timeout is Schedule/Clock-driven (deterministic under TestClock without sleeping real wall-clock time).
    const timeoutErr = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          Effect.scoped(Effect.flip(acquireLeaseScoped(lockPath, { timeoutMs: 1_000 }))),
        );
        yield* TestClock.adjust("1 second");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(timeoutErr._tag).toBe("LeaseError");
    expect(timeoutErr.problem).toContain("timed out after 1000 ms");
  } finally {
    await Effect.runPromise(held!.release);
  }

  // Interrupting `publishOutput` mid-staging cleans up `.dev-channel-publish-*` via Scope finalizer.
  const project = join(root, "repro4-stage-cancel");
  const src = join(root, "repro4-stage-src");
  const dst = join(project, "build", "dev-channel");
  await mkdir(src, { recursive: true });
  await mkdir(dst, { recursive: true });
  await Bun.write(join(dst, "old.txt"), "intact");
  await Bun.write(join(dst, MARK_FILE), `${MARKER}\n`);
  const chunk = new Uint8Array(64 * 1024);
  for (let i = 0; i < 120; i++) {
    await Bun.write(join(src, `blob-${i}.bin`), chunk);
  }

  await Effect.runPromise(
    Effect.gen(function* () {
      const pubFiber = yield* Effect.forkChild(
        publishOutput(
          { from: src, to: dst, ownership: ownedDir, moveSource: false },
          { boundaryRoot: project },
        ),
      );
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(pubFiber);
    }),
  );
  expect(await Bun.file(join(dst, "old.txt")).text()).toBe("intact");
  expect(await nonLockEntries(join(project, "build"))).toEqual(["dev-channel"]);
});

test("concurrent publishes serialize via stable OS leases (lock file preserved with identical inode, no unlink race)", async () => {
  const project = join(root, "concurrent-project");
  const dst = join(project, "build", "dev-channel");
  await mkdir(project, { recursive: true });

  const runOne = async (label: string) => {
    const src = join(root, `concurrent-src-${label}`);
    await mkdir(src, { recursive: true });
    for (let i = 0; i < 20; i++) {
      await Bun.write(join(src, `part-${i}.txt`), `${label}-${i}`);
    }
    await Bun.write(join(src, "id.txt"), label);
    await Bun.write(join(src, MARK_FILE), MARKER);
    await Effect.runPromise(
      publishOutput(
        { from: src, to: dst, ownership: ownedDir, moveSource: false },
        { boundaryRoot: project },
      ),
    );
  };

  await Promise.all(["A", "B", "C", "D"].map((id) => runOne(id)));
  const lockFile = join(project, "build", ".dev-channel.publish.lock");
  const lockStatBefore = await lstat(lockFile, { bigint: true });

  await runOne("E");
  const lockStatAfter = await lstat(lockFile, { bigint: true });
  expect(lockStatAfter.ino).toBe(lockStatBefore.ino);

  const finalId = await Bun.file(join(dst, "id.txt")).text();
  expect(finalId).toBe("E");
  expect(await Bun.file(join(dst, "part-19.txt")).text()).toBe("E-19");
  expect(await nonLockEntries(join(project, "build"))).toEqual(["dev-channel"]);
});

test("a reader that resolved a release keeps every artifact of it after the next publish", async () => {
  const project = join(root, "reader-project");
  const stream = { directory: join(project, "build", "stable"), marker: MARKER };
  await mkdir(project, { recursive: true });
  const publish = async (label: string) => {
    const dir = join(root, `reader-src-${label}`);
    await mkdir(dir, { recursive: true });
    await Bun.write(join(dir, "one.txt"), `${label}1`);
    await Bun.write(join(dir, "two.txt"), `${label}2`);
    await Effect.runPromise(
      publishRelease(
        stream,
        { bundle: join(dir, "one.txt"), artifacts: [join(dir, "two.txt")] },
        { boundaryRoot: project },
      ),
    );
  };
  await publish("A");
  const a = await Effect.runPromise(readRelease(stream, { boundaryRoot: project }));
  expect(await Bun.file(a.bundle).text()).toBe("A1");
  await publish("B");
  expect(a.artifacts).toEqual([join(a.directory, "artifacts", "two.txt")]);
  expect(await Bun.file(a.artifacts[0]!).text()).toBe("A2");
});

test("a failing cross-volume copy closes every directory descriptor it opened", async () => {
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const project = join(root, "repro4-fd-project");
  const src = join(root, "repro4-fd-src");
  await mkdir(project, { recursive: true });
  for (let i = 0; i < 40; i++)
    await mkdir(join(src, `d${String(i).padStart(2, "0")}`), { recursive: true });
  await Bun.write(join(src, "unreadable.bin"), "x");
  await chmod(join(src, "unreadable.bin"), 0o000);
  const openFds = () => readdirSync("/dev/fd").length;
  try {
    const before = openFds();
    const error = await Effect.runPromise(
      Effect.flip(
        publishOutput(
          {
            from: src,
            to: join(project, "dist", "web"),
            ownership: ownedDir,
            moveSource: false,
          },
          { boundaryRoot: project },
        ),
      ),
    );
    expect(error._tag).toBe("PublishStageError");
    expect(openFds()).toBe(before);
  } finally {
    await chmod(join(src, "unreadable.bin"), 0o644);
  }
});

test("a publish removes staging directories of crashed ones, and nothing that only has such a name", async () => {
  const dist = join(root, "leftovers");
  const crashed = join(dist, `.web-publish-${crypto.randomUUID()}`);
  const stranger = join(dist, `.web-publish-${crypto.randomUUID()}`);
  const src = join(root, "leftovers-src");
  await Bun.write(join(crashed, ".publish-owner"), `${MARKER}\n`);
  await Bun.write(join(crashed, "next", "half.txt"), "half");
  await Bun.write(join(stranger, "notes.txt"), "keep");
  await Bun.write(join(src, MARK_FILE), MARKER);
  await Effect.runPromise(
    publishOutput(
      { from: src, to: join(dist, "web"), ownership: ownedDir },
      { boundaryRoot: root },
    ),
  );
  expect(await nonLockEntries(dist)).toEqual([basename(stranger), "web"].sort());
  expect(await Bun.file(join(stranger, "notes.txt")).text()).toBe("keep");
});

test("markedStaging treats only ENOENT as absent and propagates non-ENOENT marker read errors", async () => {
  const probe = join(root, "marked-staging-probe");
  const absentMark = join(probe, `.stage-${crypto.randomUUID()}`);
  await mkdir(absentMark, { recursive: true });
  expect(await markedStaging(probe)).toEqual([]);

  const dirMark = join(probe, `.stage-${crypto.randomUUID()}`, ".publish-owner");
  await mkdir(dirMark, { recursive: true });
  await expect(markedStaging(probe)).rejects.toThrow();
});
