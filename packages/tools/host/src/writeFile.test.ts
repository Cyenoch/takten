import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import * as nodeFs from "node:fs";
import {
  chmodSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";

import {
  assertWritable,
  AtomicExchangeUnsupportedError,
  exchangeFile,
  FileChangedError,
  isRecoveryBackupFileName,
  makeRecoveryBackupName,
  removeUnchanged,
  replaceFile,
  sweepStaleTempParts,
  UnverifiedRollbackError,
  writeFileAtomic,
  writeIfChanged,
} from "./index";
import * as renames from "./renames";

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-write-test-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

/** Saves a higher number again and again, and counts how often the one before is gone. */
const SAVER = `
import { readFileSync, renameSync, writeFileSync } from "node:fs";
const [file, ms] = process.argv.slice(2);
let last = 0;
let lost = 0;
const end = Date.now() + Number(ms);
while (Date.now() < end) {
  const doc = JSON.parse(readFileSync(file, "utf8"));
  if (doc.saved !== last) lost++;
  doc.saved = ++last;
  writeFileSync(file + ".part", JSON.stringify(doc));
  renameSync(file + ".part", file);
  await Bun.sleep(1);
}
console.log(JSON.stringify({ last, lost }));
`;

test("what another process saves at the same moment is not overwritten", async () => {
  const dir = join(temp, "concurrent-saver");
  nodeFs.mkdirSync(dir, { recursive: true });
  const file = join(dir, "shared.json");
  const script = join(dir, "saver.ts");
  writeFileSync(file, JSON.stringify({ saved: 0, fill: "x".repeat(100_000) }));
  writeFileSync(script, SAVER);
  const saver = Bun.spawn([process.execPath, script, file, "2000"], { stdout: "pipe" });
  let written = 0;
  let refused = 0;
  const preservedPaths = new Set<string>();
  try {
    while (saver.exitCode === null) {
      const text = readFileSync(file, "utf8");
      try {
        await replaceFile(file, JSON.stringify({ ...JSON.parse(text), written }), {
          expected: text,
        });
        written++;
      } catch (error) {
        if (!(error instanceof FileChangedError)) throw error;
        if (error.recoveryBackupPath !== undefined) {
          preservedPaths.add(error.recoveryBackupPath);
        }
        refused++;
      }
      await Bun.sleep(1);
    }
    const { last, lost } = await new Response(saver.stdout).json();
    expect([last, written, refused].every((count) => count > 20)).toBe(true);
    // Comparing first and renaming then loses one in five here. What is left needs this process to be interrupted between
    // two system calls.
    expect(lost).toBeLessThan(last / 50);
    expect(
      readdirSync(dir).filter((name) => name.startsWith(".") && !isRecoveryBackupFileName(name)),
    ).toEqual([]);
    for (const backupPath of preservedPaths) {
      expect(lstatSync(backupPath, { throwIfNoEntry: false })?.isFile()).toBe(true);
    }
  } finally {
    saver.kill();
    await saver.exited.catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);

test("a file that appears, changes or goes meanwhile is neither replaced nor deleted", async () => {
  const file = join(temp, "a.json");
  await expect(replaceFile(file, "new", { expected: "old" })).rejects.toThrow(FileChangedError);
  await replaceFile(file, "new", { expected: null });
  await expect(replaceFile(file, "newer", { expected: null })).rejects.toThrow(FileChangedError);
  expect(() => removeUnchanged(file, "old")).toThrow(FileChangedError);
  expect(readFileSync(file, "utf8")).toBe("new");
  removeUnchanged(file, "new");
  expect(await Bun.file(file).exists()).toBe(false);
});

test("links and permissions stay, a read-only or dangling link is an error, and writeFileAtomic preserves mode", async () => {
  const real = join(temp, "real.json");
  const link = join(temp, "link.json");
  const dangling = join(temp, "dangling.json");
  writeFileSync(real, "old");
  chmodSync(real, 0o640);
  symlinkSync(real, link);
  symlinkSync(join(temp, "missing-target.json"), dangling);

  await expect(replaceFile(dangling, "new")).rejects.toThrow(
    "dangling.json is a link to a file that does not exist",
  );

  await replaceFile(link, "new", { expected: "old" });
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect([readFileSync(real, "utf8"), statSync(real).mode & 0o777]).toEqual(["new", 0o640]);

  await Effect.runPromise(
    writeFileAtomic(link, "via-effect").pipe(Effect.provide(BunServices.layer)),
  );
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect([readFileSync(real, "utf8"), statSync(real).mode & 0o777]).toEqual(["via-effect", 0o640]);

  chmodSync(real, 0o440);
  await expect(replaceFile(link, "newer")).rejects.toThrow("link.json is read-only");
  await expect(assertWritable(link, "newer")).rejects.toThrow("link.json is read-only");
  expect(() => removeUnchanged(real, "via-effect")).toThrow("real.json is read-only");
  expect(readFileSync(real, "utf8")).toBe("via-effect");
});

test("exclusive staging uses 0o600 permissions and cleans up .takten-tmp-* when beforeSwap fails", async () => {
  const dir = join(temp, "exclusive-staging");
  const newFile = join(dir, "fresh.json");

  let observedTempModes: number[] = [];
  await expect(
    replaceFile(newFile, "aborted", {
      beforeSwap: () => {
        const temps = readdirSync(dir).filter((name) => name.startsWith(".takten-tmp-"));
        expect(temps.length).toBe(1);
        observedTempModes = temps.map((name) => statSync(join(dir, name)).mode & 0o777);
        throw new Error("abort-before-swap");
      },
    }),
  ).rejects.toThrow("abort-before-swap");

  expect(observedTempModes).toEqual([0o600]);
  expect(readdirSync(dir)).toEqual([]);
});

test("dead-PID temp files are swept while live-PID temps and .takten-recovery-* backups stay", async () => {
  const gone = Bun.spawn([process.execPath, "--version"], { stdout: "ignore" });
  await gone.exited;
  const dir = join(temp, "left");
  const deadTmp = `.takten-tmp-${gone.pid}-${crypto.randomUUID()}`;
  const deadLegacy = `.takten-${gone.pid}-${crypto.randomUUID()}`;
  const runningTmp = `.takten-tmp-${process.ppid}-${crypto.randomUUID()}`;
  const recovery = makeRecoveryBackupName(gone.pid);

  for (const name of [deadTmp, deadLegacy, runningTmp, recovery, "a.json"]) {
    await Bun.write(join(dir, name), "half");
  }

  expect(await writeIfChanged(join(dir, "a.json"), "half")).toBe("unchanged");
  expect(await writeIfChanged(join(dir, "a.json"), "whole")).toBe("changed");
  expect(await writeIfChanged(join(dir, "b.json"), "fresh")).toBe("created");
  sweepStaleTempParts(dir);

  expect(readdirSync(dir).sort()).toEqual([recovery, runningTmp, "a.json", "b.json"].sort());
  expect(readFileSync(join(dir, recovery), "utf8")).toBe("half");
});

test("conditional expected updates fail closed on refused or unsupported atomic rename without overwriting target, while unconditional replaceFile still works", async () => {
  const dir = join(temp, "refused-or-unsupported");
  const file = join(dir, "refused.json");
  await Bun.write(file, "first");
  const spy = spyOn(renames, "renameAtomic").mockReturnValue({
    status: "refused",
    errno: constants.errno.EINVAL,
    path: file,
  });
  try {
    await expect(replaceFile(file, "second", { expected: "first" })).rejects.toThrow(
      /errno|cannot replace/,
    );
    expect(readFileSync(file, "utf8")).toBe("first");
  } finally {
    spy.mockRestore();
  }

  const parts = join(dir, "parts");
  let injectConcurrentAtUnsupported = true;
  const spyUnsupported = spyOn(renames, "renameAtomic").mockImplementation(() => {
    if (injectConcurrentAtUnsupported) {
      injectConcurrentAtUnsupported = false;
      writeFileSync(file, "concurrent-save-after-precheck");
    }
    return { status: "unsupported", reason: "exFAT" };
  });
  try {
    await expect(replaceFile(file, "would-clobber", { expected: "first" })).rejects.toBeInstanceOf(
      AtomicExchangeUnsupportedError,
    );
    expect(readFileSync(file, "utf8")).toBe("concurrent-save-after-precheck");

    writeFileSync(file, "first");
    await expect(replaceFile(file, "second", { expected: "first" })).rejects.toBeInstanceOf(
      AtomicExchangeUnsupportedError,
    );
    await expect(
      replaceFile(join(dir, "created.json"), "fresh", { expected: null }),
    ).rejects.toBeInstanceOf(AtomicExchangeUnsupportedError);
    expect(await Bun.file(join(dir, "created.json")).exists()).toBe(false);

    await expect(
      exchangeFile(file, "second", { expected: "first", partsIn: parts }),
    ).rejects.toBeInstanceOf(AtomicExchangeUnsupportedError);
    expect(readdirSync(parts)).toEqual([]);

    expect(() => removeUnchanged(file, "first")).toThrow(AtomicExchangeUnsupportedError);
    expect(readFileSync(file, "utf8")).toBe("first");
    expect(readdirSync(dir).sort()).toEqual(["parts", "refused.json"]);

    // Unconditional write (`expected === undefined`) continues to use exclusive staging + standard rename:
    await replaceFile(file, "unconditional-second");
    expect(readFileSync(file, "utf8")).toBe("unconditional-second");
  } finally {
    spyUnsupported.mockRestore();
  }
});

test("the old file comes back without another write, but not over what somebody else wrote since", async () => {
  const [dir, parts] = [join(temp, "back-swap"), join(temp, "back-swap/parts")];
  const file = join(dir, "a.json");
  await Bun.write(file, "old");
  chmodSync(file, 0o640);
  const exchange = () => exchangeFile(file, "new", { expected: "old", partsIn: parts });

  const first = await exchange();
  expect(first.isUnchanged()).toBe(true);
  expect(readFileSync(file, "utf8")).toBe("new");
  {
    using _full = spyOn(Bun, "write").mockRejectedValue(new Error("ENOSPC"));
    await first.restore();
  }
  expect([readFileSync(file, "utf8"), statSync(file).mode & 0o777]).toEqual(["old", 0o640]);
  expect(readdirSync(parts)).toEqual([]);

  const second = await exchange();
  writeFileSync(file, "theirs");
  expect(second.isUnchanged()).toBe(false);
  await expect(second.restore()).rejects.toBeInstanceOf(FileChangedError);
  await second.discard();
  expect([readFileSync(file, "utf8"), readdirSync(parts)]).toEqual(["theirs", []]);

  writeFileSync(file, "other");
  await expect(exchange()).rejects.toBeInstanceOf(FileChangedError);
  expect([readFileSync(file, "utf8"), readdirSync(parts)]).toEqual(["other", []]);
});

test("post-swap read failure preserves displaced old file in .takten-recovery-* across replaceFile and exchangeFile", async () => {
  const origOpen = nodeFs.openSync;
  const origRename = renames.renameAtomic;

  // 1. `replaceFile`: swap succeeds, then opening the displaced `.takten-recovery-*` slot throws `EIO` ->
  //    `finally` MUST NOT delete the displaced original file, and startup sweep must also skip it!
  const dir1 = join(temp, "post-swap-read-fail-replace");
  const file1 = join(dir1, "doc.json");
  await Bun.write(file1, "precious-old-replace-v0");
  const realFile1 = realpathSync(file1);
  const realDir1 = realpathSync(dir1);

  let swappedSlot1 = "";
  const spySwap1 = spyOn(renames, "renameAtomic").mockImplementation((from, to, mode) => {
    const res = origRename(from, to, mode);
    if (mode === "swap" && to === realFile1 && res.status === "done") {
      swappedSlot1 = from;
    }
    return res;
  });
  const spyOpen1 = spyOn(nodeFs, "openSync").mockImplementation(((
    pathArg: nodeFs.PathLike,
    flags: nodeFs.OpenMode,
    mode?: nodeFs.Mode | null,
  ) => {
    if (swappedSlot1 !== "" && String(pathArg) === swappedSlot1) {
      const err = new Error(`EIO: i/o error, open '${swappedSlot1}'`) as NodeJS.ErrnoException;
      err.code = "EIO";
      throw err;
    }
    return origOpen(pathArg, flags, mode);
  }) as typeof nodeFs.openSync);

  let caught1: unknown;
  try {
    await replaceFile(file1, "published-v1", { expected: "precious-old-replace-v0" });
  } catch (error) {
    caught1 = error;
  } finally {
    spyOpen1.mockRestore();
    spySwap1.mockRestore();
  }

  expect(isRecoveryBackupFileName(swappedSlot1.split("/").pop()!)).toBe(true);
  expect(caught1).toBeInstanceOf(UnverifiedRollbackError);
  expect((caught1 as Error).message).toContain(swappedSlot1);
  expect(readFileSync(swappedSlot1, "utf8")).toBe("precious-old-replace-v0");
  sweepStaleTempParts(realDir1);
  expect(readFileSync(swappedSlot1, "utf8")).toBe("precious-old-replace-v0");

  // 2. `exchangeFile`: swap succeeds, then opening the displaced `.takten-recovery-*` slot throws `EIO` ->
  //    `catch -> discard()` MUST NOT delete the displaced original file!
  const dir2 = join(temp, "post-swap-read-fail-exchange");
  const parts2 = join(dir2, "parts");
  const file2 = join(dir2, "scene.json");
  await Bun.write(file2, "precious-old-exchange-v0");
  const realFile2 = realpathSync(file2);

  let swappedSlot2 = "";
  const spySwap2 = spyOn(renames, "renameAtomic").mockImplementation((from, to, mode) => {
    const res = origRename(from, to, mode);
    if (mode === "swap" && to === realFile2 && res.status === "done") {
      swappedSlot2 = from;
    }
    return res;
  });
  const spyOpen2 = spyOn(nodeFs, "openSync").mockImplementation(((
    pathArg: nodeFs.PathLike,
    flags: nodeFs.OpenMode,
    mode?: nodeFs.Mode | null,
  ) => {
    if (swappedSlot2 !== "" && String(pathArg) === swappedSlot2) {
      const err = new Error(`EIO: i/o error, open '${swappedSlot2}'`) as NodeJS.ErrnoException;
      err.code = "EIO";
      throw err;
    }
    return origOpen(pathArg, flags, mode);
  }) as typeof nodeFs.openSync);

  let caught2: unknown;
  try {
    await exchangeFile(file2, "published-exchange-v1", {
      expected: "precious-old-exchange-v0",
      partsIn: parts2,
    });
  } catch (error) {
    caught2 = error;
  } finally {
    spyOpen2.mockRestore();
    spySwap2.mockRestore();
  }

  expect(isRecoveryBackupFileName(swappedSlot2.split("/").pop()!)).toBe(true);
  expect(caught2).toBeInstanceOf(UnverifiedRollbackError);
  expect((caught2 as Error).message).toContain(swappedSlot2);
  expect(readFileSync(swappedSlot2, "utf8")).toBe("precious-old-exchange-v0");
  sweepStaleTempParts(parts2);
  expect(readFileSync(swappedSlot2, "utf8")).toBe("precious-old-exchange-v0");

  // 3. `removeUnchanged`: move to `.takten-recovery-*` succeeds, then opening the moved slot throws `EIO` ->
  //    preserves displaced original file in `.takten-recovery-*`!
  const dir3 = join(temp, "post-move-read-fail-remove");
  const file3 = join(dir3, "del.json");
  await Bun.write(file3, "precious-old-remove-v0");
  const realFile3 = realpathSync(file3);

  let movedSlot3 = "";
  const spyMove3 = spyOn(renames, "renameAtomic").mockImplementation((from, to, mode) => {
    const res = origRename(from, to, mode);
    if (mode === "new" && from === realFile3 && res.status === "done") {
      movedSlot3 = to;
    }
    return res;
  });
  const spyOpen3 = spyOn(nodeFs, "openSync").mockImplementation(((
    pathArg: nodeFs.PathLike,
    flags: nodeFs.OpenMode,
    mode?: nodeFs.Mode | null,
  ) => {
    if (movedSlot3 !== "" && String(pathArg) === movedSlot3) {
      const err = new Error(`EIO: i/o error, open '${movedSlot3}'`) as NodeJS.ErrnoException;
      err.code = "EIO";
      throw err;
    }
    return origOpen(pathArg, flags, mode);
  }) as typeof nodeFs.openSync);

  let caught3: unknown;
  try {
    removeUnchanged(realFile3, "precious-old-remove-v0");
  } catch (error) {
    caught3 = error;
  } finally {
    spyOpen3.mockRestore();
    spyMove3.mockRestore();
  }

  expect(isRecoveryBackupFileName(movedSlot3.split("/").pop()!)).toBe(true);
  expect(caught3).toBeInstanceOf(UnverifiedRollbackError);
  expect((caught3 as Error).message).toContain(movedSlot3);
  expect(readFileSync(movedSlot3, "utf8")).toBe("precious-old-remove-v0");
  sweepStaleTempParts(dir3);
  expect(readFileSync(movedSlot3, "utf8")).toBe("precious-old-remove-v0");
});

test("non-blocking O_NOFOLLOW | O_NONBLOCK verification rejects FIFOs and symlinks without blocking or following", async () => {
  const dir = join(temp, "special-files");
  nodeFs.mkdirSync(dir, { recursive: true });
  const realDir = realpathSync(dir);

  // 1. Direct FIFO passed to writer/verifier rejects immediately without blocking:
  const fifo = join(realDir, "pipe.fifo");
  expect(Bun.spawnSync(["/usr/bin/mkfifo", fifo]).exitCode).toBe(0);
  const t0 = performance.now();
  await expect(replaceFile(fifo, "never-block")).rejects.toThrow(/not a regular file/);
  await expect(writeIfChanged(fifo, "never-block")).rejects.toThrow(/not a regular file/);
  await expect(assertWritable(fifo, "never-block")).rejects.toThrow(/not a regular file/);
  expect(() => removeUnchanged(fifo, "never-block")).toThrow(/not a regular file/);
  expect(performance.now() - t0).toBeLessThan(3_000);

  // 2. Direct symlink passed to `removeUnchanged`, or swapped onto resolved target during `beforeSwap`, rejects with ELOOP:
  const target = join(realDir, "target.json");
  const decoy = join(realDir, "decoy.json");
  const link = join(realDir, "direct-link.json");
  writeFileSync(target, "expected-v0");
  writeFileSync(decoy, "expected-v0");
  symlinkSync(decoy, link);

  expect(() => removeUnchanged(link, "expected-v0")).toThrow(/symbolic link \(ELOOP\)/);
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(readFileSync(decoy, "utf8")).toBe("expected-v0");

  await expect(
    replaceFile(target, "attempted-v1", {
      expected: "expected-v0",
      beforeSwap: () => {
        nodeFs.unlinkSync(target);
        symlinkSync(decoy, target);
      },
    }),
  ).rejects.toThrow(/symbolic link \(ELOOP\)/);
  expect(readFileSync(decoy, "utf8")).toBe("expected-v0");

  // 3. `removeUnchanged` reuses its already-opened regular fd via `pread` and never blocks if target becomes a FIFO mid-check:
  const raceFile = join(realDir, "race.json");
  writeFileSync(raceFile, "expected-bytes");
  const origOpen = nodeFs.openSync;
  let swappedToFifo = false;
  const openSpy = spyOn(nodeFs, "openSync").mockImplementation(((
    pathArg: nodeFs.PathLike,
    flags: nodeFs.OpenMode,
    mode?: nodeFs.Mode | null,
  ) => {
    const fd = origOpen(pathArg, flags, mode);
    if (!swappedToFifo && String(pathArg) === raceFile) {
      swappedToFifo = true;
      nodeFs.unlinkSync(raceFile);
      expect(Bun.spawnSync(["/usr/bin/mkfifo", raceFile]).exitCode).toBe(0);
    }
    return fd;
  }) as typeof nodeFs.openSync);

  const tRace = performance.now();
  try {
    expect(() => removeUnchanged(raceFile, "expected-bytes")).toThrow(/not a regular file/);
  } finally {
    openSpy.mockRestore();
  }
  expect(swappedToFifo).toBe(true);
  expect(performance.now() - tRace).toBeLessThan(3_000);
  expect(lstatSync(raceFile).isFIFO()).toBe(true);
});

test("linearized CAS succeeds when swap matched expected despite immediate superseding write, and dual-write conflict preserves newer target plus .takten-recovery-* backup", async () => {
  const origRename = renames.renameAtomic;

  // 1. Displaced file matched `expected` at the atomic swap point, then another writer immediately replaces `targetPath` ->
  //    CAS succeeded cleanly: returns without error, leaves newer `"superseding-v2"` on `targetPath`, and deletes own temp backup.
  const dirOk = join(temp, "cas-linearized-success");
  const fileOk = join(dirOk, "doc.json");
  await Bun.write(fileOk, "expected-v0");
  const realFileOk = realpathSync(fileOk);

  const spyOk = spyOn(renames, "renameAtomic").mockImplementation((from, to, mode) => {
    const res = origRename(from, to, mode);
    if (mode === "swap" && to === realFileOk && res.status === "done") {
      const extTmp = join(dirOk, "ext.tmp");
      writeFileSync(extTmp, "superseding-v2");
      renameSync(extTmp, realFileOk);
    }
    return res;
  });
  try {
    await replaceFile(fileOk, "published-v1", { expected: "expected-v0" });
  } finally {
    spyOk.mockRestore();
  }
  expect(readFileSync(fileOk, "utf8")).toBe("superseding-v2");
  expect(readdirSync(dirOk)).toEqual(["doc.json"]);

  // 2. Dual-write mismatch on `replaceFile`: `"concurrent-v1"` landed right before swap AND `"newer-v2"` replaced `targetPath`
  //    before rollback -> `"newer-v2"` is NOT overwritten, `"concurrent-v1"` is kept in `.takten-recovery-*`, and `FileChangedError` is thrown.
  const dirConflict = join(temp, "cas-dual-write-conflict");
  const fileConflict = join(dirConflict, "doc.json");
  await Bun.write(fileConflict, "stale-expected-v0");
  const realFileConflict = realpathSync(fileConflict);

  let swapCalls = 0;
  const spyConflict = spyOn(renames, "renameAtomic").mockImplementation((from, to, mode) => {
    if (mode === "swap" && to === realFileConflict) {
      swapCalls++;
      const v1Tmp = join(dirConflict, "v1.tmp");
      writeFileSync(v1Tmp, "concurrent-v1");
      renameSync(v1Tmp, realFileConflict);
      const res = origRename(from, to, mode);
      const v2Tmp = join(dirConflict, "v2.tmp");
      writeFileSync(v2Tmp, "newer-v2");
      renameSync(v2Tmp, realFileConflict);
      return res;
    }
    return origRename(from, to, mode);
  });

  let caughtReplace: unknown;
  try {
    await replaceFile(fileConflict, "our-attempt", { expected: "stale-expected-v0" });
  } catch (error) {
    caughtReplace = error;
  } finally {
    spyConflict.mockRestore();
  }

  expect(swapCalls).toBe(1);
  expect(caughtReplace).toBeInstanceOf(FileChangedError);
  const replaceErr = caughtReplace as FileChangedError;
  expect(replaceErr.recoveryBackupPath).toBeDefined();
  expect(isRecoveryBackupFileName(replaceErr.recoveryBackupPath!.split("/").pop()!)).toBe(true);
  expect(readFileSync(fileConflict, "utf8")).toBe("newer-v2");
  expect(readFileSync(replaceErr.recoveryBackupPath!, "utf8")).toBe("concurrent-v1");
  sweepStaleTempParts(dirConflict);
  expect(readFileSync(replaceErr.recoveryBackupPath!, "utf8")).toBe("concurrent-v1");

  // 3. Dual-write collision on `removeUnchanged`: `"concurrent-unsaved"` landed before `renameSync(file, part)` AND `"collider"`
  //    appeared at `file` before restore -> `"collider"` stays at `file` and `"concurrent-unsaved"` is kept in `.takten-recovery-*`.
  const dirRemove = join(temp, "remove-dual-write-conflict");
  const fileRemove = join(dirRemove, "collide.json");
  await Bun.write(fileRemove, "stale-expected");

  const origRenameMove = renames.renameAtomic;
  let injectedBeforeMove = false;
  const spyRemoveRestore = spyOn(renames, "renameAtomic").mockImplementation((from, to, mode) => {
    if (!injectedBeforeMove && from === fileRemove && mode === "new") {
      injectedBeforeMove = true;
      const concurrentTmp = join(dirRemove, "concurrent.tmp");
      writeFileSync(concurrentTmp, "concurrent-unsaved");
      renameSync(concurrentTmp, fileRemove);
    }
    if (to === fileRemove && mode === "new") {
      writeFileSync(to, "collider-at-target");
    }
    return origRenameMove(from, to, mode);
  });

  let caughtRemove: unknown;
  try {
    removeUnchanged(fileRemove, "stale-expected");
  } catch (error) {
    caughtRemove = error;
  } finally {
    spyRemoveRestore.mockRestore();
  }

  expect(injectedBeforeMove).toBe(true);
  expect(caughtRemove).toBeInstanceOf(FileChangedError);
  const removeErr = caughtRemove as FileChangedError;
  expect(removeErr.recoveryBackupPath).toBeDefined();
  expect(readFileSync(fileRemove, "utf8")).toBe("collider-at-target");
  expect(readFileSync(removeErr.recoveryBackupPath!, "utf8")).toBe("concurrent-unsaved");
  sweepStaleTempParts(dirRemove);
  expect(readFileSync(removeErr.recoveryBackupPath!, "utf8")).toBe("concurrent-unsaved");
});
