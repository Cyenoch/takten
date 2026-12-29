import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Result } from "effect";

import {
  checkProjectPath,
  classifyTreePath,
  decodeUtf8LogicalText,
  deleteProjectRegularFileAtomicAsync,
  isCaseInsensitiveRoot,
  MAX_CODE_FILE_BYTES,
  readRegularFileUtf8,
  readRegularFileWithMeta,
  TAKTEN_READONLY_ALLOWLIST,
  validateProjectPath,
  validateSubtreeForWrite,
  writeProjectRegularFileAtomicAsync,
} from "./pathPolicy";
import { withRenameAtomicAtOverride } from "./pathPolicyRenameHook";
import { renameAtomicAt } from "./renames";
import { FileChangedError, isRecoveryBackupFileName, UnverifiedRollbackError } from "./writeFile";
import { hasWsAuthToken, timingSafeTokenEqual, wsAuthProtocols } from "./wsAuth";

let tempRoot: string;
let projectRoot: string;
let outsideDir: string;

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "takten-path-policy-"));
  projectRoot = join(tempRoot, "project");
  outsideDir = join(tempRoot, "outside");
  mkdirSync(join(projectRoot, "src"), { recursive: true });
  mkdirSync(join(projectRoot, ".git"), { recursive: true });
  mkdirSync(join(projectRoot, ".takten/files"), { recursive: true });
  mkdirSync(join(projectRoot, "node_modules/pkg"), { recursive: true });
  mkdirSync(join(projectRoot, "releases/v1"), { recursive: true });
  mkdirSync(join(projectRoot, "dist"), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  writeFileSync(join(projectRoot, "src/main.ts"), "export const x = 1;\n");
  writeFileSync(join(projectRoot, ".git/config"), "[core]\n");
  writeFileSync(join(projectRoot, ".takten/services.env"), "PG_PASSWORD=secret\n");
  writeFileSync(join(projectRoot, ".takten/session.json"), '{"token":"secret"}\n');
  writeFileSync(join(projectRoot, ".takten/tables.data.ts"), "export const mainTableData = {};\n");
  for (const allowed of TAKTEN_READONLY_ALLOWLIST) {
    writeFileSync(join(projectRoot, ".takten", allowed), `// ${allowed}\n`);
  }
  writeFileSync(join(projectRoot, "node_modules/pkg/index.js"), "module.exports = 1;\n");
  writeFileSync(join(projectRoot, "releases/v1/game.zip"), "zip");
  writeFileSync(join(projectRoot, "dist/bundle.js"), "// dist\n");
  writeFileSync(join(outsideDir, "secret.txt"), "outside secret\n");

  // Symlinks inside src pointing to outside, reserved zones, and an in-project file.
  symlinkSync(join(outsideDir, "secret.txt"), join(projectRoot, "src/link-outside.ts"));
  symlinkSync(outsideDir, join(projectRoot, "src/dir-outside"));
  symlinkSync(join(projectRoot, ".takten/services.env"), join(projectRoot, "src/link-env.ts"));
  symlinkSync(join(projectRoot, ".git/config"), join(projectRoot, "src/link-git.ts"));
  symlinkSync(join(projectRoot, "node_modules/pkg/index.js"), join(projectRoot, "src/link-nm.ts"));
  symlinkSync(join(projectRoot, "src/main.ts"), join(projectRoot, "src/link-internal.ts"));
  mkdirSync(join(projectRoot, "src/real-dir"), { recursive: true });
  writeFileSync(join(projectRoot, "src/real-dir/a.ts"), "export const a = 1;\n");
  symlinkSync(join(projectRoot, "src/real-dir"), join(projectRoot, "src/link-dir"));
});

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("pathPolicy", () => {
  test("a conditional read opens the file and detects an equal-size rewrite even with restored mtime", () => {
    const file = "src/versioned.ts";
    const path = join(projectRoot, file);
    const write = (text: string) => {
      writeFileSync(path, text);
      utimesSync(path, 1, 1);
    };
    write("a");
    const original = readRegularFileWithMeta(path, 1, file, { boundaryRoot: projectRoot });
    if (Result.isFailure(original)) throw original.failure;
    const read = () =>
      readRegularFileWithMeta(
        path,
        1,
        file,
        { boundaryRoot: projectRoot },
        original.success.version,
      );
    expect(read()).toEqual(Result.succeed(null));
    write("b");
    const changed = read();
    if (Result.isFailure(changed)) throw changed.failure;
    expect(changed.success?.bytes.toString()).toBe("b");
    renameSync(path, path + ".old");
    symlinkSync(path + ".old", path);
    expect(read()).toMatchObject({ failure: { reason: "symlink-forbidden" } });
  });

  test("allows reading and writing normal project source files and non-existent new paths", async () => {
    const readRes = await Effect.runPromise(
      validateProjectPath(projectRoot, "src/main.ts", "read"),
    );
    expect(readRes.exists).toBe(true);
    expect(readRes.readOnly).toBe(false);
    expect(readRes.hasSymlink).toBe(false);

    const writeNew = await Effect.runPromise(
      validateProjectPath(projectRoot, "src/newFolder/created.ts", "write"),
    );
    expect(writeNew.exists).toBe(false);
    expect(writeNew.readOnly).toBe(false);
  });

  test("rejects lexical traversal, absolute paths, backslashes, NUL bytes, and drive prefixes", () => {
    const badPaths = [
      "",
      "/etc/passwd",
      "../outside/secret.txt",
      "src/../../outside/secret.txt",
      "src/./main.ts",
      "src//main.ts",
      "src\\main.ts",
      "src/main.ts\0.json",
      "C:src/main.ts",
      "src/",
    ];
    for (const p of badPaths) {
      expect(Result.isFailure(checkProjectPath(projectRoot, p, "read"))).toBe(true);
      expect(Result.isFailure(checkProjectPath(projectRoot, p, "write"))).toBe(true);
    }
  });

  test("enforces .takten allowlist as strictly read-only and blocks services.env, session.json, and case/NFC tricks", () => {
    for (const allowed of TAKTEN_READONLY_ALLOWLIST) {
      const readAllowed = checkProjectPath(projectRoot, `.takten/${allowed}`, "read");
      expect(Result.isSuccess(readAllowed)).toBe(true);
      if (Result.isSuccess(readAllowed)) {
        expect(readAllowed.success.readOnly).toBe(true);
      }
      const writeAllowed = checkProjectPath(projectRoot, `.takten/${allowed}`, "write");
      expect(Result.isFailure(writeAllowed)).toBe(true);
      if (Result.isFailure(writeAllowed)) {
        expect(writeAllowed.failure.reason).toBe("read-only");
      }
    }

    const forbiddenTakten = [
      ".takten",
      ".takten/services.env",
      ".takten/session.json",
      ".takten/tables.data.ts",
      ".takten/files/staged.png",
      ".TAKTEN/services.env",
      ".TAKTEN/tables.ts",
      ".takten/TABLES.TS",
      ".takten/SHADERS.GEN.TS",
    ];
    for (const blocked of forbiddenTakten) {
      const r = checkProjectPath(projectRoot, blocked, "read");
      expect(Result.isFailure(r)).toBe(true);
      if (Result.isFailure(r)) {
        expect(r.failure.reason).toBe("reserved-path");
      }
    }

    expect(TAKTEN_READONLY_ALLOWLIST.has("shaders.gen.ts")).toBe(true);
    const readShaderGen = checkProjectPath(projectRoot, ".takten/shaders.gen.ts", "read");
    expect(Result.isSuccess(readShaderGen)).toBe(true);
    if (Result.isSuccess(readShaderGen)) {
      expect(readShaderGen.success.readOnly).toBe(true);
    }
    const writeShaderGen = checkProjectPath(projectRoot, ".takten/shaders.gen.ts", "write");
    expect(Result.isFailure(writeShaderGen)).toBe(true);
    if (Result.isFailure(writeShaderGen)) {
      expect(writeShaderGen.failure.reason).toBe("read-only");
    }
  });

  test("blocks .git, node_modules, and releases in any case for both read and write", () => {
    const reserved = [
      ".git/config",
      ".GIT/HEAD",
      "sub/.git/config",
      "node_modules/pkg/index.js",
      "NODE_MODULES/pkg/index.js",
      "packages/sub/node_modules/x.js",
      "releases/v1/game.zip",
      "RELEASES/v1/game.zip",
    ];
    for (const p of reserved) {
      expect(Result.isFailure(checkProjectPath(projectRoot, p, "read"))).toBe(true);
      expect(Result.isFailure(checkProjectPath(projectRoot, p, "write"))).toBe(true);
    }

    // dist/ is read-only: readable with readOnly=true, writable refused.
    const distRead = checkProjectPath(projectRoot, "dist/bundle.js", "read");
    expect(Result.isSuccess(distRead)).toBe(true);
    if (Result.isSuccess(distRead)) expect(distRead.success.readOnly).toBe(true);
    expect(Result.isFailure(checkProjectPath(projectRoot, "dist/bundle.js", "write"))).toBe(true);
  });

  test("blocks symlinks escaping project root or targeting reserved zones, and blocks all symlinks on writes", () => {
    expect(Result.isFailure(checkProjectPath(projectRoot, "src/link-outside.ts", "read"))).toBe(
      true,
    );
    expect(
      Result.isFailure(checkProjectPath(projectRoot, "src/dir-outside/secret.txt", "read")),
    ).toBe(true);
    expect(Result.isFailure(checkProjectPath(projectRoot, "src/link-env.ts", "read"))).toBe(true);
    expect(Result.isFailure(checkProjectPath(projectRoot, "src/link-git.ts", "read"))).toBe(true);
    expect(Result.isFailure(checkProjectPath(projectRoot, "src/link-nm.ts", "read"))).toBe(true);

    // Internal symlink to allowed file is read-only for read, and strictly forbidden for write (both target and parent dir).
    const internalRead = checkProjectPath(projectRoot, "src/link-internal.ts", "read");
    expect(Result.isSuccess(internalRead)).toBe(true);
    if (Result.isSuccess(internalRead)) {
      expect(internalRead.success.readOnly).toBe(true);
      expect(internalRead.success.hasSymlink).toBe(true);
    }

    const internalWrite = checkProjectPath(projectRoot, "src/link-internal.ts", "write");
    expect(Result.isFailure(internalWrite)).toBe(true);
    if (Result.isFailure(internalWrite)) {
      expect(internalWrite.failure.reason).toBe("symlink-write-forbidden");
    }

    const parentLinkWrite = checkProjectPath(projectRoot, "src/link-dir/new.ts", "write");
    expect(Result.isFailure(parentLinkWrite)).toBe(true);
    if (Result.isFailure(parentLinkWrite)) {
      expect(parentLinkWrite.failure.reason).toBe("symlink-write-forbidden");
    }

    // Hardlink to .takten/services.env is also blocked.
    const hardlinkPath = join(projectRoot, "src/hardlink-env.txt");
    linkSync(join(projectRoot, ".takten/services.env"), hardlinkPath);
    try {
      const hardlinkRead = checkProjectPath(projectRoot, "src/hardlink-env.txt", "read");
      expect(Result.isFailure(hardlinkRead)).toBe(true);
    } finally {
      rmSync(hardlinkPath, { force: true });
    }
  });

  test("classifyTreePath hides .git, editor noise, hidden tool dirs, and non-allowlisted .takten while marking allowlisted .takten, node_modules, dist, and releases read-only muted", () => {
    expect(classifyTreePath(".git", true)).toEqual({ kind: "hidden" });
    expect(classifyTreePath(".DS_Store", false)).toEqual({ kind: "hidden" });
    expect(classifyTreePath("src/.DS_Store", false)).toEqual({ kind: "hidden" });
    expect(classifyTreePath("Thumbs.db", false)).toEqual({ kind: "hidden" });
    expect(classifyTreePath(".archived", true)).toEqual({ kind: "hidden" });
    expect(classifyTreePath(".archived/E6-2ecf108/src/main.ts", false)).toEqual({ kind: "hidden" });
    expect(classifyTreePath(".agents", true)).toEqual({ kind: "hidden" });
    expect(classifyTreePath(".agents/plugins/wechat-devtools/mcp_config.json", false)).toEqual({
      kind: "hidden",
    });
    expect(classifyTreePath(".claude", true)).toEqual({ kind: "hidden" });
    expect(classifyTreePath(".codex/config.toml", false)).toEqual({ kind: "hidden" });
    expect(classifyTreePath(".cursor/rules.mdc", false)).toEqual({ kind: "hidden" });
    expect(classifyTreePath(".vscode/settings.json", false)).toEqual({ kind: "hidden" });
    expect(classifyTreePath(".idea/workspace.xml", false)).toEqual({ kind: "hidden" });
    expect(classifyTreePath(".github/workflows/ci.yml", false)).toEqual({ kind: "hidden" });
    expect(classifyTreePath(".gitignore", false)).toEqual({
      kind: "visible",
      readOnly: false,
      muted: false,
      expandChildren: false,
    });
    expect(classifyTreePath("tsconfig.engine-lsp.json", false)).toEqual({ kind: "hidden" });
    expect(classifyTreePath("tsconfig.engine-lsp.json", true)).toEqual({ kind: "hidden" });
    expect(classifyTreePath(".takten/services.env", false)).toEqual({ kind: "hidden" });
    expect(classifyTreePath(".takten/session.json", false)).toEqual({ kind: "hidden" });
    expect(classifyTreePath(".takten", true)).toEqual({
      kind: "visible",
      readOnly: true,
      muted: true,
      expandChildren: true,
    });
    expect(classifyTreePath(".takten/tables.ts", false)).toEqual({
      kind: "visible",
      readOnly: true,
      muted: true,
      expandChildren: false,
    });
    expect(classifyTreePath(".takten/shaders.gen.ts", false)).toEqual({
      kind: "visible",
      readOnly: true,
      muted: true,
      expandChildren: false,
    });
    expect(classifyTreePath("node_modules", true)).toEqual({
      kind: "visible",
      readOnly: true,
      muted: true,
      expandChildren: false,
    });
    expect(classifyTreePath("releases", true)).toEqual({
      kind: "visible",
      readOnly: true,
      muted: true,
      expandChildren: false,
    });
    expect(classifyTreePath("dist/main.js", false)).toEqual({
      kind: "visible",
      readOnly: true,
      muted: true,
      expandChildren: false,
    });
    expect(classifyTreePath("src/main.ts", false)).toEqual({
      kind: "visible",
      readOnly: false,
      muted: false,
      expandChildren: false,
    });
  });

  test("rejects FIFOs without blocking, caps regular file byte size, and validates directory subtrees recursively", () => {
    const fifoPath = join(projectRoot, "src/fifo-pipe.ts");
    const subPipeDir = join(projectRoot, "src/dir-with-pipe");
    const subLinkDir = join(projectRoot, "src/dir-with-link");
    const subGitDir = join(projectRoot, "src/dir-with-git/.git");
    const subSwapDir = join(projectRoot, "src/dir-with-swap");
    mkdirSync(subPipeDir, { recursive: true });
    mkdirSync(subLinkDir, { recursive: true });
    mkdirSync(subGitDir, { recursive: true });
    mkdirSync(subSwapDir, { recursive: true });

    expect(Bun.spawnSync(["mkfifo", fifoPath]).exitCode).toBe(0);
    expect(Bun.spawnSync(["mkfifo", join(subPipeDir, "nested.pipe")]).exitCode).toBe(0);
    symlinkSync(join(projectRoot, "src/main.ts"), join(subLinkDir, "sym.ts"));
    writeFileSync(join(subGitDir, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(subSwapDir, ".takten-12345-0123abcd"), "swap");

    const fifoRead = checkProjectPath(projectRoot, "src/fifo-pipe.ts", "read");
    expect(Result.isFailure(fifoRead)).toBe(true);
    if (Result.isFailure(fifoRead)) expect(fifoRead.failure.reason).toBe("irregular-file");

    const fifoWrite = checkProjectPath(projectRoot, "src/fifo-pipe.ts", "write");
    expect(Result.isFailure(fifoWrite)).toBe(true);
    if (Result.isFailure(fifoWrite)) expect(fifoWrite.failure.reason).toBe("irregular-file");

    // O_NONBLOCK read on a writerless FIFO fails immediately instead of hanging forever.
    const startedAt = Date.now();
    const rawFifoRead = readRegularFileUtf8(fifoPath, MAX_CODE_FILE_BYTES);
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(Result.isFailure(rawFifoRead)).toBe(true);
    if (Result.isFailure(rawFifoRead)) expect(rawFifoRead.failure.reason).toBe("not-a-file");

    // Byte cap enforced on regular file read.
    const cappedRead = readRegularFileUtf8(join(projectRoot, "src/main.ts"), 4);
    expect(Result.isFailure(cappedRead)).toBe(true);
    if (Result.isFailure(cappedRead)) expect(cappedRead.failure.reason).toBe("too-large");

    // Subtree validation catches nested FIFO, symlink, .git, and swap file, while allowing clean subtree.
    expect(Result.isFailure(validateSubtreeForWrite(projectRoot, "src/dir-with-pipe"))).toBe(true);
    expect(Result.isFailure(validateSubtreeForWrite(projectRoot, "src/dir-with-link"))).toBe(true);
    expect(Result.isFailure(validateSubtreeForWrite(projectRoot, "src/dir-with-git"))).toBe(true);
    expect(Result.isFailure(validateSubtreeForWrite(projectRoot, "src/dir-with-swap"))).toBe(true);

    const cleanSubtree = validateSubtreeForWrite(projectRoot, "src/real-dir");
    expect(Result.isSuccess(cleanSubtree)).toBe(true);
    if (Result.isSuccess(cleanSubtree)) {
      expect(cleanSubtree.success.isDir).toBe(true);
      expect(cleanSubtree.success.files).toEqual(["src/real-dir/a.ts"]);
    }
  });

  test("unifies canonical physical file identity across case variants, symlinks, and hardlinks, and blocks O_NOFOLLOW / mid-write TOCTOU symlink swaps", async () => {
    const hashSha256 = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
    const canon = checkProjectPath(projectRoot, "src/main.ts", "read");
    expect(Result.isSuccess(canon)).toBe(true);
    if (Result.isFailure(canon)) throw new Error("expected canon ok");
    expect(canon.success.canonicalPath).toBe("src/main.ts");
    expect(canon.success.identity).not.toBeNull();
    expect(canon.success.identityKey.startsWith("ino:")).toBe(true);

    // 1. Symlink and hardlink to `src/main.ts` resolve to the exact same `ino:<dev>:<ino>` identityKey.
    const viaSymlink = checkProjectPath(projectRoot, "src/link-internal.ts", "read");
    expect(Result.isSuccess(viaSymlink)).toBe(true);
    if (Result.isSuccess(viaSymlink)) {
      expect(viaSymlink.success.canonicalPath).toBe("src/main.ts");
      expect(viaSymlink.success.identityKey).toBe(canon.success.identityKey);
    }

    const hardlinkRel = "src/hardlink-main.ts";
    linkSync(join(projectRoot, "src/main.ts"), join(projectRoot, hardlinkRel));
    try {
      const viaHardlink = checkProjectPath(projectRoot, hardlinkRel, "write");
      expect(Result.isSuccess(viaHardlink)).toBe(true);
      if (Result.isSuccess(viaHardlink)) {
        expect(viaHardlink.success.identityKey).toBe(canon.success.identityKey);
      }
    } finally {
      rmSync(join(projectRoot, hardlinkRel), { force: true });
    }

    // 2. Case-insensitive filesystem variant ("src/MAIN.TS") resolves to canonical "src/main.ts" & same inode key.
    if (isCaseInsensitiveRoot(projectRoot)) {
      const viaUpper = checkProjectPath(projectRoot, "src/MAIN.TS", "write");
      expect(Result.isSuccess(viaUpper)).toBe(true);
      if (Result.isSuccess(viaUpper)) {
        expect(viaUpper.success.canonicalPath).toBe("src/main.ts");
        expect(viaUpper.success.path).toBe("src/main.ts");
        expect(viaUpper.success.identityKey).toBe(canon.success.identityKey);
      }
    }

    // 3. `readRegularFileWithMeta` opens with `O_NOFOLLOW` (rejecting symlinks directly) and catches inode swaps!
    const directSymRead = readRegularFileWithMeta(
      join(projectRoot, "src/link-internal.ts"),
      MAX_CODE_FILE_BYTES,
      "src/link-internal.ts",
      { boundaryRoot: projectRoot },
    );
    expect(Result.isFailure(directSymRead)).toBe(true);
    if (Result.isFailure(directSymRead)) {
      expect(directSymRead.failure.reason).toBe("symlink-forbidden");
    }

    const mismatchedInodeRead = readRegularFileWithMeta(
      join(projectRoot, "src/main.ts"),
      MAX_CODE_FILE_BYTES,
      "src/main.ts",
      {
        boundaryRoot: projectRoot,
        expectedIdentity: {
          dev: canon.success.identity!.dev,
          ino: canon.success.identity!.ino + 999999n,
        },
      },
    );
    expect(Result.isFailure(mismatchedInodeRead)).toBe(true);
    if (Result.isFailure(mismatchedInodeRead)) {
      expect(mismatchedInodeRead.failure.reason).toBe("identity-changed");
    }

    // 4. `writeProjectRegularFileAtomic` catches & rolls back a mid-write TOCTOU symlink swap (`beforeSwap`)!
    const swapTarget = join(projectRoot, "src/toctou-target.ts");
    const initialContent = "export const safe = 1;\n";
    writeFileSync(swapTarget, initialContent);
    const outsideVictim = join(outsideDir, "secret.txt");
    try {
      const swappedOutcome = await writeProjectRegularFileAtomicAsync(
        projectRoot,
        "src/toctou-target.ts",
        "export const pwned = 2;\n",
        {
          expectedHash: hashSha256(initialContent),
          hashText: hashSha256,
          maxBytes: MAX_CODE_FILE_BYTES,
          beforeSwap: () => {
            rmSync(swapTarget, { force: true });
            symlinkSync(outsideVictim, swapTarget);
          },
        },
      );
      expect(swappedOutcome.kind).toBe("invalid-target");
      if (swappedOutcome.kind === "invalid-target") {
        expect(swappedOutcome.status).toBe(403);
      }
      // Outside secret file MUST remain untouched!
      expect(readRegularFileUtf8(outsideVictim, 1024)).toEqual(Result.succeed("outside secret\n"));
    } finally {
      rmSync(swapTarget, { force: true });
    }

    // 5. Full-chain `(dev, ino)` verification aborts when an intermediate parent directory is moved/detached before commit!
    const movingParent = join(projectRoot, "src/moving-parent");
    const movedOutsideParent = join(outsideDir, "moved-parent");
    mkdirSync(movingParent, { recursive: true });
    const movingOrig = "export const stayed = 1;\n";
    writeFileSync(join(movingParent, "file.ts"), movingOrig);
    try {
      const movedParentOutcome = await writeProjectRegularFileAtomicAsync(
        projectRoot,
        "src/moving-parent/file.ts",
        "export const escapedOutside = 2;\n",
        {
          expectedHash: hashSha256(movingOrig),
          hashText: hashSha256,
          maxBytes: MAX_CODE_FILE_BYTES,
          beforeSwap: () => {
            renameSync(movingParent, movedOutsideParent);
          },
        },
      );
      expect(movedParentOutcome.kind).toBe("invalid-target");
      if (movedParentOutcome.kind === "invalid-target") {
        expect(movedParentOutcome.status).toBe(403);
        expect(movedParentOutcome.reason).toBe("parent-moved");
      }
      // File inside the detached outside directory MUST NOT be overwritten!
      expect(readRegularFileUtf8(join(movedOutsideParent, "file.ts"), 1024)).toEqual(
        Result.succeed(movingOrig),
      );
    } finally {
      rmSync(movingParent, { recursive: true, force: true });
      rmSync(movedOutsideParent, { recursive: true, force: true });
    }

    // 6. Failed rollback NEVER deletes `.takten/<temp>` backup and throws explicit backup path!
    if (process.platform !== "win32") {
      const rbTarget = join(projectRoot, "src/rb-target.ts");
      const rbOrig = 'export const v = "initial";\n';
      const rbConcurrent = 'export const v = "precious-concurrent-write";\n';
      writeFileSync(rbTarget, rbOrig);
      let swapCalls = 0;
      let rbErr: unknown;
      try {
        await withRenameAtomicAtOverride(
          (fromFd, fromName, toFd, toName, mode, reportPath) => {
            swapCalls += 1;
            if (swapCalls === 1) {
              return renameAtomicAt(fromFd, fromName, toFd, toName, mode, reportPath);
            }
            return { status: "refused", errno: 13, path: reportPath ?? toName };
          },
          () =>
            writeProjectRegularFileAtomicAsync(
              projectRoot,
              "src/rb-target.ts",
              'export const v = "ours";\n',
              {
                expectedHash: hashSha256(rbOrig),
                hashText: hashSha256,
                maxBytes: MAX_CODE_FILE_BYTES,
                beforeSwap: () => {
                  writeFileSync(rbTarget, rbConcurrent);
                },
              },
            ),
        );
      } catch (error) {
        rbErr = error;
      } finally {
        if (rbErr instanceof Error) {
          const match = /\.takten\/\.takten-recovery-[^\s]+/.exec(rbErr.message);
          expect(match).not.toBeNull();
          if (match) {
            const preservedBackupAbs = join(projectRoot, match[0]);
            expect(readFileSync(preservedBackupAbs, "utf8")).toBe(rbConcurrent);
            rmSync(preservedBackupAbs, { force: true });
          }
        }
        rmSync(rbTarget, { force: true });
      }
      expect(rbErr).toBeInstanceOf(Error);
      expect((rbErr as Error).message).toContain("backup preserved at .takten/.takten-recovery-");
    }
  });

  test("preserves leading U+FEFF on double-BOM round-trip, enforces MAX_CODE_FILE_BYTES and expectedHash CAS conflicts, and conditionally deletes", async () => {
    // 1. Double UTF-8 BOM (`EF BB BF EF BB BF`) strips at most 1 BOM on decode and writes back both BOMs on save.
    const doubleBomRel = "src/r5-double-bom.ts";
    const doubleBomAbs = join(projectRoot, doubleBomRel);
    const bom3 = Buffer.from([0xef, 0xbb, 0xbf]);
    const rawInitial = Buffer.concat([
      bom3,
      bom3,
      Buffer.from("export const bomVal = 1;\n", "utf8"),
    ]);
    writeFileSync(doubleBomAbs, rawInitial);
    try {
      const readMeta = readRegularFileWithMeta(doubleBomAbs, MAX_CODE_FILE_BYTES, doubleBomRel);
      expect(Result.isSuccess(readMeta)).toBe(true);
      if (!Result.isSuccess(readMeta)) throw new Error("expected success");
      const decodedMeta = decodeUtf8LogicalText(readMeta.success.bytes);
      expect(decodedMeta.hasBom).toBe(true);
      expect(decodedMeta.text).toBe("\uFEFFexport const bomVal = 1;\n");

      const saveDouble = await writeProjectRegularFileAtomicAsync(
        projectRoot,
        doubleBomRel,
        "\uFEFFexport const bomVal = 2;\n",
        {
          expectedHash: decodedMeta.rawSha256,
          preserveBom: true,
        },
      );
      expect(saveDouble.kind).toBe("saved");
      const savedBytes = readFileSync(doubleBomAbs);
      expect([...savedBytes.subarray(0, 6)]).toEqual([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]);
      expect(savedBytes.subarray(6).toString("utf8")).toBe("export const bomVal = 2;\n");
    } finally {
      rmSync(doubleBomAbs, { force: true });
    }

    // 2. Enforces `MAX_CODE_FILE_BYTES` ceiling on write and optimistic `expectedHash` CAS (`conflict`).
    const oversized = "a".repeat(MAX_CODE_FILE_BYTES + 1);
    const tooLargeOutcome = await writeProjectRegularFileAtomicAsync(
      projectRoot,
      "src/oversized.ts",
      oversized,
      { expectedHash: null },
    );
    expect(tooLargeOutcome).toMatchObject({
      kind: "invalid-target",
      status: 413,
      reason: "too-large",
    });
    expect(existsSync(join(projectRoot, "src/oversized.ts"))).toBe(false);

    const casRel = "src/cas-target.ts";
    const casAbs = join(projectRoot, casRel);
    const casInitial = "export const cas = 1;\n";
    writeFileSync(casAbs, casInitial);
    try {
      const staleHashOutcome = await writeProjectRegularFileAtomicAsync(
        projectRoot,
        casRel,
        "export const cas = 2;\n",
        { expectedHash: "0".repeat(64) },
      );
      expect(staleHashOutcome.kind).toBe("conflict");
      if (staleHashOutcome.kind === "conflict") {
        expect(staleHashOutcome.diskText).toBe(casInitial);
      }

      const createExistingOutcome = await writeProjectRegularFileAtomicAsync(
        projectRoot,
        casRel,
        "export const cas = 3;\n",
        { expectedHash: null },
      );
      expect(createExistingOutcome.kind).toBe("conflict");
      expect(readFileSync(casAbs, "utf8")).toBe(casInitial);

      // Concurrent edit during `beforeSwap` aborts delete with `FileChangedError` and preserves disk content.
      const casConcurrent = "export const cas = 99;\n";
      await expect(
        deleteProjectRegularFileAtomicAsync(projectRoot, casRel, Buffer.from(casInitial, "utf8"), {
          beforeSwap: () => {
            writeFileSync(casAbs, casConcurrent);
          },
        }),
      ).rejects.toBeInstanceOf(FileChangedError);
      expect(readFileSync(casAbs, "utf8")).toBe(casConcurrent);

      await deleteProjectRegularFileAtomicAsync(
        projectRoot,
        casRel,
        Buffer.from(casConcurrent, "utf8"),
      );
      expect(existsSync(casAbs)).toBe(false);
    } finally {
      rmSync(casAbs, { force: true });
    }
  });

  test("deleteProjectRegularFileAtomicAsync preserves .takten-recovery-* on target collision (FileChangedError) and hard restore failure (UnverifiedRollbackError)", async () => {
    // 1. Target collision during restore throws `FileChangedError` and preserves `.takten/.takten-recovery-*`.
    const collideRel = "src/del-collide.ts";
    const collideAbs = join(projectRoot, collideRel);
    const delInitial = "export const v0 = 0;\n";
    const delConcurrent = "export const concurrent = 1;\n";
    const delCollider = "export const collider = 2;\n";
    writeFileSync(collideAbs, delInitial);
    let collideErr: unknown;
    let preservedCollideAbs: string | null = null;
    try {
      await withRenameAtomicAtOverride(
        (fromFd, fromName, toFd, toName, mode, reportPath) => {
          const res = renameAtomicAt(fromFd, fromName, toFd, toName, mode, reportPath);
          if (isRecoveryBackupFileName(toName) && res.status === "done") {
            writeFileSync(collideAbs, delCollider);
          }
          return res;
        },
        () =>
          deleteProjectRegularFileAtomicAsync(
            projectRoot,
            collideRel,
            Buffer.from(delInitial, "utf8"),
            {
              beforeSwap: () => {
                writeFileSync(collideAbs, delConcurrent);
              },
            },
          ),
      );
    } catch (err) {
      collideErr = err;
    } finally {
      try {
        expect(collideErr).toBeInstanceOf(FileChangedError);
        const recoveryPath = (collideErr as FileChangedError).recoveryBackupPath;
        expect(recoveryPath).toBeDefined();
        expect(isRecoveryBackupFileName(recoveryPath!.split("/").pop()!)).toBe(true);
        preservedCollideAbs = join(projectRoot, recoveryPath!);
        expect(readFileSync(preservedCollideAbs, "utf8")).toBe(delConcurrent);
        expect(readFileSync(collideAbs, "utf8")).toBe(delCollider);
      } finally {
        if (preservedCollideAbs) rmSync(preservedCollideAbs, { force: true });
        rmSync(collideAbs, { force: true });
      }
    }

    // 2. Hard rollback failure (`refused`) throws `UnverifiedRollbackError` and preserves `.takten/.takten-recovery-*`.
    const hardRel = "src/del-hard-fail.ts";
    const hardAbs = join(projectRoot, hardRel);
    writeFileSync(hardAbs, delInitial);
    let hardErr: unknown;
    let preservedHardAbs: string | null = null;
    try {
      await withRenameAtomicAtOverride(
        (fromFd, fromName, toFd, toName, mode, reportPath) => {
          if (isRecoveryBackupFileName(fromName)) {
            return { status: "refused", errno: 13, path: reportPath ?? toName };
          }
          return renameAtomicAt(fromFd, fromName, toFd, toName, mode, reportPath);
        },
        () =>
          deleteProjectRegularFileAtomicAsync(
            projectRoot,
            hardRel,
            Buffer.from(delInitial, "utf8"),
            {
              beforeSwap: () => {
                writeFileSync(hardAbs, delConcurrent);
              },
            },
          ),
      );
    } catch (err) {
      hardErr = err;
    } finally {
      try {
        expect(hardErr).toBeInstanceOf(UnverifiedRollbackError);
        const match = /\.takten\/\.takten-recovery-[^\s]+/.exec(
          String((hardErr as Error)?.message),
        );
        expect(match).not.toBeNull();
        preservedHardAbs = join(projectRoot, match![0]);
        expect(readFileSync(preservedHardAbs, "utf8")).toBe(delConcurrent);
      } finally {
        if (preservedHardAbs) rmSync(preservedHardAbs, { force: true });
        rmSync(hardAbs, { force: true });
      }
    }

    // 3. Write post-rollback verification refuses to unlink when a second writer replaced target between swaps.
    if (process.platform !== "win32") {
      const hashSha256 = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
      const raceRel = "src/write-rb-race.ts";
      const raceAbs = join(projectRoot, raceRel);
      const v0 = "export const v = 0;\n";
      const v1 = "export const v = 1;\n";
      const v2 = "export const v = 2;\n";
      writeFileSync(raceAbs, v0);
      let swapCount = 0;
      let raceErr: unknown;
      let preservedRaceAbs: string | null = null;
      try {
        await withRenameAtomicAtOverride(
          (fromFd, fromName, toFd, toName, mode, reportPath) => {
            const res = renameAtomicAt(fromFd, fromName, toFd, toName, mode, reportPath);
            swapCount += 1;
            if (swapCount === 1 && res.status === "done") {
              rmSync(raceAbs, { force: true });
              writeFileSync(raceAbs, v2);
            }
            return res;
          },
          () =>
            writeProjectRegularFileAtomicAsync(projectRoot, raceRel, "export const v = 9;\n", {
              expectedHash: hashSha256(v0),
              beforeSwap: () => {
                writeFileSync(raceAbs, v1);
              },
            }),
        );
      } catch (err) {
        raceErr = err;
      } finally {
        try {
          expect(raceErr).toBeInstanceOf(UnverifiedRollbackError);
          const match = /\.takten\/\.takten-recovery-[^\s]+/.exec(
            String((raceErr as Error)?.message),
          );
          expect(match).not.toBeNull();
          preservedRaceAbs = join(projectRoot, match![0]);
          expect(readFileSync(preservedRaceAbs, "utf8")).toBe(v2);
          expect(readFileSync(raceAbs, "utf8")).toBe(v1);
        } finally {
          if (preservedRaceAbs) rmSync(preservedRaceAbs, { force: true });
          rmSync(raceAbs, { force: true });
        }
      }

      // 4. Reused-inode rollback guard: overwriting target in-place (preserving `(dev, ino)` while
      //    changing content, matching ext4 inode reuse after unlink+creat) still fails verification
      //    and preserves recovery backup instead of silently unlinking someone else's file.
      const reuseRel = "src/write-rb-inode-reuse.ts";
      const reuseAbs = join(projectRoot, reuseRel);
      writeFileSync(reuseAbs, v0);
      let reuseSwapCount = 0;
      let reuseErr: unknown;
      let preservedReuseAbs: string | null = null;
      try {
        await withRenameAtomicAtOverride(
          (fromFd, fromName, toFd, toName, mode, reportPath) => {
            const res = renameAtomicAt(fromFd, fromName, toFd, toName, mode, reportPath);
            reuseSwapCount += 1;
            if (reuseSwapCount === 1 && res.status === "done") {
              // Overwrite in place so `(dev, ino)` stays identical to `writtenIdentity` while bytes change.
              writeFileSync(reuseAbs, v2);
            }
            return res;
          },
          () =>
            writeProjectRegularFileAtomicAsync(projectRoot, reuseRel, "export const v = 9;\n", {
              expectedHash: hashSha256(v0),
              beforeSwap: () => {
                writeFileSync(reuseAbs, v1);
              },
            }),
        );
      } catch (err) {
        reuseErr = err;
      } finally {
        try {
          expect(reuseErr).toBeInstanceOf(UnverifiedRollbackError);
          const match = /\.takten\/\.takten-recovery-[^\s]+/.exec(
            String((reuseErr as Error)?.message),
          );
          expect(match).not.toBeNull();
          preservedReuseAbs = join(projectRoot, match![0]);
          expect(readFileSync(preservedReuseAbs, "utf8")).toBe(v2);
          expect(readFileSync(reuseAbs, "utf8")).toBe(v1);
        } finally {
          if (preservedReuseAbs) rmSync(preservedReuseAbs, { force: true });
          rmSync(reuseAbs, { force: true });
        }
      }
    }
  });
});

describe("wsAuth", () => {
  test("compares tokens in constant time and rejects duplicate or malformed WebSocket subprotocols", () => {
    expect(timingSafeTokenEqual("tok-abc-123", "tok-abc-123")).toBe(true);
    expect(timingSafeTokenEqual("tok-abc-123", "tok-abc-124")).toBe(false);
    expect(timingSafeTokenEqual("tok-abc-123", "short")).toBe(false);
    expect(timingSafeTokenEqual("", "")).toBe(false);

    const reqWithProtocols = (header?: string) =>
      new Request(
        "http://localhost:4310/_editor/code",
        header === undefined ? undefined : { headers: { "sec-websocket-protocol": header } },
      );

    const okHeader = wsAuthProtocols("engine-code", "tok-secret").join(", ");
    expect(hasWsAuthToken(reqWithProtocols(okHeader), "engine-code", "tok-secret")).toBe(true);
    expect(hasWsAuthToken(reqWithProtocols(okHeader), "engine-code", "tok-wrong")).toBe(false);
    expect(hasWsAuthToken(reqWithProtocols(undefined), "engine-code", "tok-secret")).toBe(false);
    expect(hasWsAuthToken(reqWithProtocols("engine-code"), "engine-code", "tok-secret")).toBe(
      false,
    );
    expect(
      hasWsAuthToken(
        reqWithProtocols("engine-code, token.tok-secret, token.other"),
        "engine-code",
        "tok-secret",
      ),
    ).toBe(false);
    expect(
      hasWsAuthToken(
        reqWithProtocols("engine-code, token.other, token.tok-secret"),
        "engine-code",
        "tok-secret",
      ),
    ).toBe(false);
  });
});

describe("browser-safe host subpaths", () => {
  test("bundle cleanly for target: browser without pulling in bun:ffi or node:* modules", async () => {
    const built = await Bun.build({
      entrypoints: [
        join(import.meta.dir, "pure.ts"),
        join(import.meta.dir, "jsonc.ts"),
        join(import.meta.dir, "wsAuth.ts"),
        join(import.meta.dir, "effectPlugins.ts"),
        join(import.meta.dir, "contentMapper", "protocol.ts"),
      ],
      target: "browser",
      format: "esm",
    });
    expect(built.success).toBe(true);
    expect(built.logs.filter((l) => l.level === "error")).toEqual([]);
    expect(built.outputs.length).toBe(5);
    for (const output of built.outputs) {
      const code = await output.text();
      expect(code).not.toContain("bun:ffi");
      expect(code).not.toMatch(/\bfrom\s+["'](?:bun|node):/);
    }
  });
});
