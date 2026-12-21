import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result } from "effect";

import {
  ContainedPathError,
  ensureSafeEngineDir,
  resolveContainedFile,
  resolveContainedFileResult,
  resolveContainedServerEntry,
  writeEngineFileAtomic,
} from "./containedFs";
import { ProblemError } from "./problems";

let temp: string;
let root: string;
let outside: string;

beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), "takten-contained-fs-"));
  root = join(temp, "project");
  outside = join(temp, "outside");
  await mkdir(join(root, "src/server"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(root, "src/server/main.ts"), "export const ok = true;\n");
  await writeFile(join(outside, "secret.ts"), "export const secret = true;\n");
});

afterEach(async () => {
  await rm(temp, { recursive: true, force: true });
});

describe("resolveContainedFile & resolveContainedServerEntry", () => {
  test("resolves a normal regular file strictly inside rootDir", () => {
    const resolved = resolveContainedFile(root, "src/server/main.ts");
    expect(resolved.relPath).toBe("src/server/main.ts");
    expect(resolved.absPath.endsWith("/src/server/main.ts")).toBe(true);
    expect(resolved.realPath).toBe(resolved.absPath);
  });

  test("rejects traversal, absolute paths, control characters, directories, and symlinks by default", async () => {
    expect(Result.isFailure(resolveContainedFileResult(root, ""))).toBe(true);
    expect(Result.isFailure(resolveContainedFileResult(root, "../outside/secret.ts"))).toBe(true);
    expect(Result.isFailure(resolveContainedFileResult(root, join(outside, "secret.ts")))).toBe(
      true,
    );
    expect(Result.isFailure(resolveContainedFileResult(root, "src/server\0/main.ts"))).toBe(true);
    expect(Result.isFailure(resolveContainedFileResult(root, "src/server"))).toBe(true);

    await symlink(join(root, "src/server/main.ts"), join(root, "src/internal-link.ts"));
    const internalDefault = resolveContainedFileResult(root, "src/internal-link.ts");
    expect(Result.isFailure(internalDefault)).toBe(true);
    if (Result.isFailure(internalDefault)) {
      expect(internalDefault.failure.reason).toBe("symlink-path");
    }

    // With allowSymlinks: true, internal symlinks succeed while escaping symlinks still fail.
    const internalAllowed = resolveContainedFileResult(root, "src/internal-link.ts", {
      allowSymlinks: true,
    });
    expect(Result.isSuccess(internalAllowed)).toBe(true);

    await symlink(join(outside, "secret.ts"), join(root, "src/escape-link.ts"));
    const escapeAllowed = resolveContainedFileResult(root, "src/escape-link.ts", {
      allowSymlinks: true,
    });
    expect(Result.isFailure(escapeAllowed)).toBe(true);
    if (Result.isFailure(escapeAllowed)) {
      expect(escapeAllowed.failure.reason).toBe("outside-root");
    }
  });

  test("resolveContainedServerEntry raises ProblemError with field context on escape or missing file", async () => {
    const ok = resolveContainedServerEntry({ root }, "entry", "src/server/main.ts");
    expect(ok.endsWith("/src/server/main.ts")).toBe(true);

    await symlink(join(outside, "secret.ts"), join(root, "src/server/linked.ts"));
    expect(() => resolveContainedServerEntry({ root }, "entry", "src/server/linked.ts")).toThrow(
      ProblemError,
    );
    expect(() => resolveContainedServerEntry({ root }, "entry", "src/server/missing.ts")).toThrow(
      ProblemError,
    );
  });
});

describe("ensureSafeEngineDir & writeEngineFileAtomic", () => {
  test("creates .takten and regular .gitignore, and tolerates an existing regular .gitignore", async () => {
    const engineDir = await ensureSafeEngineDir(root);
    expect(await readFile(join(engineDir, ".gitignore"), "utf8")).toBe("*\n");

    await writeFile(join(engineDir, ".gitignore"), "# custom\n*\n");
    const again = await ensureSafeEngineDir(root);
    expect(again).toBe(engineDir);
    expect(await readFile(join(engineDir, ".gitignore"), "utf8")).toBe("# custom\n*\n");
  });

  test("refuses symlinked .takten and symlinked .takten/.gitignore without modifying symlink target", async () => {
    const targetFile = join(outside, "untouched.txt");
    await writeFile(targetFile, "original");

    // Case 1: symlinked .takten directory
    await symlink(outside, join(root, ".takten"));
    await expect(ensureSafeEngineDir(root)).rejects.toBeInstanceOf(ContainedPathError);
    expect(await readFile(targetFile, "utf8")).toBe("original");

    // Case 2: real .takten directory with symlinked .gitignore
    await rm(join(root, ".takten"));
    await mkdir(join(root, ".takten"), { recursive: true });
    await symlink(targetFile, join(root, ".takten/.gitignore"));
    await expect(ensureSafeEngineDir(root)).rejects.toBeInstanceOf(ContainedPathError);
    expect(await readFile(targetFile, "utf8")).toBe("original");
  });

  test("writeEngineFileAtomic writes with requested permissions and refuses symlink targets or separators", async () => {
    const writtenPath = await writeEngineFileAtomic(root, "state.json", '{"ok":true}\n', {
      mode: 0o600,
    });
    expect(await readFile(writtenPath, "utf8")).toBe('{"ok":true}\n');
    if (process.platform !== "win32") {
      const info = await stat(writtenPath);
      expect(info.mode & 0o777).toBe(0o600);
    }

    const victim = join(outside, "victim.json");
    await writeFile(victim, "keep-me");
    await symlink(victim, join(root, ".takten/link.json"));
    await expect(writeEngineFileAtomic(root, "link.json", "overwrite")).rejects.toBeInstanceOf(
      ContainedPathError,
    );
    expect(await readFile(victim, "utf8")).toBe("keep-me");

    await expect(writeEngineFileAtomic(root, "../escape.json", "nope")).rejects.toBeInstanceOf(
      ContainedPathError,
    );
  });
});
