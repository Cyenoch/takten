import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import {
  checkProjectPath,
  decodeUtf8LogicalText,
  readRegularFileWithMeta,
} from "@takten/tools-host";
import { Result } from "effect";

import { compareAscii } from "./client/code/searchModel";

export const MAX_GIT_SHOW_BYTES = 1024 * 1024;
export const MAX_GIT_STATUS_BYTES = 4 * 1024 * 1024;
const MAX_GIT_STATUS_ENTRIES = 2000;
const BINARY_SNIFF_BYTES = 8 * 1024;
const SAFE_GIT_OID_RE = /^[0-9a-f]{40,64}$/;

export type GitFileStatus =
  "modified" | "added" | "deleted" | "renamed" | "copied" | "untracked" | "conflicted";

export interface GitFileEntry {
  readonly path: string;
  readonly origPath?: string;
  readonly status: GitFileStatus;
  readonly indexCode: string;
  readonly worktreeCode: string;
}

export type GitRepoState =
  | { readonly kind: "no-git-binary" }
  | { readonly kind: "not-a-repo" }
  | { readonly kind: "outside-worktree"; readonly reason: string }
  | {
      readonly kind: "error";
      readonly code: "aborted" | "config-error";
      readonly message: string;
    }
  | {
      readonly kind: "ready";
      readonly branch: string | null;
      readonly head: string | null;
      readonly staged: readonly GitFileEntry[];
      readonly unstaged: readonly GitFileEntry[];
      readonly untracked: readonly GitFileEntry[];
      readonly truncated: boolean;
    };

export type GitDiffMode = "working-vs-staged" | "working-vs-head" | "staged-vs-head";

export type GitShowOutcome =
  | {
      readonly ok: true;
      readonly file: string;
      readonly mode: GitDiffMode;
      readonly originalLabel: string;
      readonly modifiedLabel: string;
      readonly originalText: string;
      readonly modifiedText: string;
      readonly originalBinary: boolean;
      readonly modifiedBinary: boolean;
      readonly truncated: boolean;
      readonly readOnly: true;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 403 | 409;
      readonly code: string;
      readonly message: string;
    };

export interface GitRunOptions {
  readonly signal?: AbortSignal;
  readonly gitBinary?: string;
}

const ALLOWED_HOST_ENV_KEYS = ["PATH", "HOME", "USER", "TMPDIR", "SYSTEMROOT", "COMSPEC"] as const;

const GIT_SAFETY_ARGS = [
  "--no-replace-objects",
  "--literal-pathspecs",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "diff.external=",
] as const;

/**
 * Builds a strict allowlist environment for read-only Git child processes so host API keys,
 * cloud credentials, and WeChat secrets never enter `git`, while neutralizing system/global config
 * and any repository-declared `filter.*` / `diff.*` external commands.
 */
export function buildMinimalGitEnv(
  configOverrides: readonly (readonly [string, string])[] = [],
  sourceEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ALLOWED_HOST_ENV_KEYS) {
    const val = sourceEnv[key];
    if (val !== undefined) env[key] = val;
  }
  env.LC_ALL = "C";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_ATTR_NOSYSTEM = "1";

  if (configOverrides.length > 0) {
    env.GIT_CONFIG_COUNT = String(configOverrides.length);
    for (let i = 0; i < configOverrides.length; i++) {
      const [k, v] = configOverrides[i]!;
      env[`GIT_CONFIG_KEY_${i}`] = k;
      env[`GIT_CONFIG_VALUE_${i}`] = v;
    }
  }
  return env;
}

type StreamGitResult =
  | { readonly kind: "missing-binary" }
  | { readonly kind: "aborted" }
  | {
      readonly kind: "done";
      readonly exitCode: number;
      readonly stdout: Buffer;
      readonly stderr: string;
      readonly truncated: boolean;
      readonly binary: boolean;
    };

function hasNulByte(buf: Uint8Array, limit: number): boolean {
  const end = Math.min(buf.byteLength, limit);
  for (let i = 0; i < end; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

const MAX_GIT_STDERR_BYTES = 64 * 1024;

/** Drains stderr concurrently with stdout while capping retained stderr memory to `maxBytes`. */
async function drainBoundedStderr(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number = MAX_GIT_STDERR_BYTES,
): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (kept < maxBytes) {
        const remaining = maxBytes - kept;
        if (value.byteLength <= remaining) {
          chunks.push(value);
          kept += value.byteLength;
        } else {
          chunks.push(value.subarray(0, remaining));
          kept = maxBytes;
          truncated = true;
        }
      } else {
        truncated = true;
      }
    }
  } catch {
    // Subprocess killed/aborted while draining stderr.
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released.
    }
  }
  const text = Buffer.concat(chunks, kept).toString("utf8");
  return truncated ? `${text}\n… [stderr truncated]` : text;
}

async function runGitStreaming(
  realRoot: string,
  args: readonly string[],
  env: Record<string, string>,
  options: {
    readonly gitBinary?: string;
    readonly signal?: AbortSignal;
    readonly maxBytes: number;
    readonly checkBinary: boolean;
  },
): Promise<StreamGitResult> {
  if (options.signal?.aborted) return { kind: "aborted" };
  const binary = options.gitBinary ?? "git";

  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn([binary, "-C", realRoot, ...args], {
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch {
    return { kind: "missing-binary" };
  }

  let aborted = false;
  const onAbort = () => {
    aborted = true;
    try {
      proc.kill();
    } catch {
      // Process may have already exited.
    }
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let truncated = false;
  let isBinary = false;

  // Drain stderr concurrently BEFORE reading stdout so verbose stderr (>64 KiB pipe buffer) never deadlocks git.
  const stderrPromise = drainBoundedStderr(proc.stderr);
  const reader = proc.stdout.getReader();
  try {
    while (true) {
      if (aborted || options.signal?.aborted) {
        aborted = true;
        break;
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      if (options.checkBinary && totalBytes < BINARY_SNIFF_BYTES) {
        const sniffLen = Math.min(value.byteLength, BINARY_SNIFF_BYTES - totalBytes);
        if (hasNulByte(value, sniffLen)) {
          isBinary = true;
          try {
            proc.kill();
          } catch {
            // ignore
          }
          await reader.cancel().catch(() => {});
          break;
        }
      }

      if (totalBytes + value.byteLength > options.maxBytes) {
        truncated = true;
        try {
          proc.kill();
        } catch {
          // ignore
        }
        await reader.cancel().catch(() => {});
        break;
      }

      totalBytes += value.byteLength;
      chunks.push(Buffer.from(value));
    }

    const [stderrText, exitCode] = await Promise.all([stderrPromise, proc.exited.catch(() => 1)]);

    if (aborted || options.signal?.aborted) {
      return { kind: "aborted" };
    }

    return {
      kind: "done",
      exitCode,
      stdout: Buffer.concat(chunks, totalBytes),
      stderr: stderrText,
      truncated,
      binary: isBinary,
    };
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
    void stderrPromise;
  }
}

type FilterOverridesResult =
  | { readonly ok: true; readonly overrides: readonly (readonly [string, string])[] }
  | {
      readonly ok: false;
      readonly reason: "missing-binary" | "aborted" | "unsafe-config";
      readonly message: string;
    };

async function discoverFilterOverrides(
  realRoot: string,
  options: GitRunOptions,
): Promise<FilterOverridesResult> {
  const baseEnv = buildMinimalGitEnv();
  const res = await runGitStreaming(
    realRoot,
    [
      "--no-replace-objects",
      "--literal-pathspecs",
      "config",
      "--includes",
      "--name-only",
      "--null",
      "--get-regexp",
      "^(filter\\..*\\.(clean|smudge|process|required)|diff\\..*\\.(textconv|command))$",
    ],
    baseEnv,
    {
      gitBinary: options.gitBinary,
      signal: options.signal,
      maxBytes: 512 * 1024,
      checkBinary: false,
    },
  );
  if (res.kind === "missing-binary") {
    return { ok: false, reason: "missing-binary", message: "Git binary unavailable" };
  }
  if (res.kind === "aborted") {
    return { ok: false, reason: "aborted", message: "Git request was cancelled" };
  }
  if (res.truncated) {
    return {
      ok: false,
      reason: "unsafe-config",
      message: "Git filter/diff configuration exceeded safety inspection limit",
    };
  }
  if (res.exitCode !== 0 && res.exitCode !== 1) {
    return {
      ok: false,
      reason: "unsafe-config",
      message: "Git filter/diff configuration could not be inspected safely",
    };
  }

  const overrides: Array<readonly [string, string]> = [];
  const seen = new Set<string>();
  for (const rawKey of res.stdout.toString("utf8").split("\0")) {
    const key = rawKey.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    overrides.push([key, key.toLowerCase().endsWith(".required") ? "false" : ""]);
  }
  return { ok: true, overrides };
}

type WorktreeValidation =
  | { readonly kind: "no-git-binary" }
  | { readonly kind: "not-a-repo" }
  | { readonly kind: "outside-worktree"; readonly reason: string }
  | {
      readonly kind: "error";
      readonly code: "aborted" | "config-error";
      readonly message: string;
    }
  | { readonly kind: "ready"; readonly realRoot: string; readonly env: Record<string, string> };

async function validateGitWorktree(
  projectRoot: string,
  options: GitRunOptions = {},
): Promise<WorktreeValidation> {
  const realRoot = realpathSync.native(resolve(projectRoot));
  const baseEnv = buildMinimalGitEnv();
  const topRes = await runGitStreaming(
    realRoot,
    [...GIT_SAFETY_ARGS, "rev-parse", "--show-toplevel"],
    baseEnv,
    {
      gitBinary: options.gitBinary,
      signal: options.signal,
      maxBytes: 64 * 1024,
      checkBinary: false,
    },
  );

  if (topRes.kind === "missing-binary") return { kind: "no-git-binary" };
  if (topRes.kind === "aborted") {
    return { kind: "error", code: "aborted", message: "Git request was cancelled" };
  }
  if (topRes.truncated) {
    return { kind: "error", code: "config-error", message: "Git top-level check exceeded limit" };
  }
  if (topRes.exitCode !== 0) return { kind: "not-a-repo" };

  const topPathRaw = topRes.stdout.toString("utf8").trim();
  if (!topPathRaw) return { kind: "not-a-repo" };
  let topLevelReal: string;
  try {
    topLevelReal = realpathSync.native(topPathRaw);
  } catch {
    return { kind: "outside-worktree", reason: "Git worktree root could not be resolved" };
  }

  if (topLevelReal !== realRoot) {
    return {
      kind: "outside-worktree",
      reason: `Project directory is nested inside parent Git repository "${topLevelReal}"`,
    };
  }

  const overridesRes = await discoverFilterOverrides(realRoot, options);
  if (!overridesRes.ok) {
    if (overridesRes.reason === "missing-binary") return { kind: "no-git-binary" };
    return {
      kind: "error",
      code: overridesRes.reason === "aborted" ? "aborted" : "config-error",
      message: overridesRes.message,
    };
  }

  return {
    kind: "ready",
    realRoot,
    env: buildMinimalGitEnv(overridesRes.overrides),
  };
}

function splitFirstNFields(
  record: string,
  fieldCount: number,
): {
  readonly fields: readonly string[];
  readonly rest: string;
} | null {
  const fields: string[] = [];
  let pos = 0;
  for (let i = 0; i < fieldCount; i++) {
    const spaceIdx = record.indexOf(" ", pos);
    if (spaceIdx < 0) return null;
    fields.push(record.slice(pos, spaceIdx));
    pos = spaceIdx + 1;
  }
  return { fields, rest: record.slice(pos) };
}

function mapPorcelainCode(code: string): GitFileStatus {
  switch (code) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    default:
      return "modified";
  }
}

function isSafeExposedGitPath(realRoot: string, relPath: string): boolean {
  if (relPath === "" || relPath.startsWith("-")) return false;
  const checked = checkProjectPath(realRoot, relPath, "read");
  if (Result.isFailure(checked)) return false;
  if (checked.success.hasSymlink) return false;
  return true;
}

/** Parses `git status --porcelain=v2 -z --branch` NUL-delimited output into structured entries. */
export function parseGitStatusPorcelainV2(
  raw: Buffer,
  realRoot: string,
): Extract<GitRepoState, { readonly kind: "ready" }> {
  const tokens = raw.toString("utf8").split("\0");
  let branch: string | null = null;
  let head: string | null = null;
  const staged: GitFileEntry[] = [];
  const unstaged: GitFileEntry[] = [];
  const untracked: GitFileEntry[] = [];
  let truncated = false;

  const totalCount = () => staged.length + unstaged.length + untracked.length;

  for (let i = 0; i < tokens.length; i++) {
    const rec = tokens[i]!;
    if (rec === "") continue;

    if (rec.startsWith("# branch.oid ")) {
      const oid = rec.slice("# branch.oid ".length).trim();
      head = oid === "(initial)" ? null : oid.slice(0, 7);
      continue;
    }
    if (rec.startsWith("# branch.head ")) {
      const name = rec.slice("# branch.head ".length).trim();
      branch = name === "(detached)" ? null : name;
      continue;
    }
    if (rec.startsWith("# ")) continue;

    if (totalCount() >= MAX_GIT_STATUS_ENTRIES) {
      truncated = true;
      break;
    }

    if (rec.startsWith("? ")) {
      const path = rec.slice(2);
      if (isSafeExposedGitPath(realRoot, path)) {
        untracked.push({
          path,
          status: "untracked",
          indexCode: "?",
          worktreeCode: "?",
        });
      }
      continue;
    }

    if (rec.startsWith("1 ")) {
      const parsed = splitFirstNFields(rec, 8);
      if (!parsed) continue;
      const xy = parsed.fields[1] ?? "..";
      const path = parsed.rest;
      if (!isSafeExposedGitPath(realRoot, path)) continue;
      const x = xy[0] ?? ".";
      const y = xy[1] ?? ".";
      if (x !== ".") {
        staged.push({
          path,
          status: mapPorcelainCode(x),
          indexCode: x,
          worktreeCode: y,
        });
      }
      if (y !== ".") {
        unstaged.push({
          path,
          status: mapPorcelainCode(y),
          indexCode: x,
          worktreeCode: y,
        });
      }
      continue;
    }

    if (rec.startsWith("2 ")) {
      const parsed = splitFirstNFields(rec, 9);
      const origPath = tokens[i + 1] ?? "";
      i += 1;
      if (!parsed) continue;
      const xy = parsed.fields[1] ?? "..";
      const path = parsed.rest;
      if (!isSafeExposedGitPath(realRoot, path)) continue;
      const safeOrigPath =
        origPath !== "" && isSafeExposedGitPath(realRoot, origPath) ? origPath : undefined;
      const x = xy[0] ?? ".";
      const y = xy[1] ?? ".";
      if (x !== ".") {
        staged.push({
          path,
          ...(safeOrigPath !== undefined ? { origPath: safeOrigPath } : {}),
          status: mapPorcelainCode(x),
          indexCode: x,
          worktreeCode: y,
        });
      }
      if (y !== ".") {
        unstaged.push({
          path,
          status: mapPorcelainCode(y),
          indexCode: x,
          worktreeCode: y,
        });
      }
      continue;
    }

    if (rec.startsWith("u ")) {
      const parsed = splitFirstNFields(rec, 10);
      if (!parsed) continue;
      const xy = parsed.fields[1] ?? "UU";
      const path = parsed.rest;
      if (!isSafeExposedGitPath(realRoot, path)) continue;
      unstaged.push({
        path,
        status: "conflicted",
        indexCode: xy[0] ?? "U",
        worktreeCode: xy[1] ?? "U",
      });
    }
  }

  staged.sort((a, b) => compareAscii(a.path, b.path));
  unstaged.sort((a, b) => compareAscii(a.path, b.path));
  untracked.sort((a, b) => compareAscii(a.path, b.path));

  return {
    kind: "ready",
    branch,
    head,
    staged,
    unstaged,
    untracked,
    truncated,
  };
}

/** Returns read-only Git repository status, degrading cleanly for non-repo/missing-git/nested worktrees. */
export async function getGitStatus(
  projectRoot: string,
  options: GitRunOptions = {},
): Promise<GitRepoState> {
  const worktree = await validateGitWorktree(projectRoot, options);
  if (worktree.kind !== "ready") {
    return worktree;
  }

  const res = await runGitStreaming(
    worktree.realRoot,
    [
      ...GIT_SAFETY_ARGS,
      "status",
      "--porcelain=v2",
      "-z",
      "--branch",
      "--untracked-files=all",
      "--ignore-submodules=all",
    ],
    worktree.env,
    {
      gitBinary: options.gitBinary,
      signal: options.signal,
      maxBytes: MAX_GIT_STATUS_BYTES,
      checkBinary: false,
    },
  );

  if (res.kind === "missing-binary") return { kind: "no-git-binary" };
  if (res.kind === "aborted" || options.signal?.aborted) {
    return { kind: "error", code: "aborted", message: "Git status request was cancelled" };
  }

  // Check truncation BEFORE exitCode: killing `git` at MAX_GIT_STATUS_BYTES exits non-zero intentionally.
  if (res.truncated) {
    const lastNul = res.stdout.lastIndexOf(0);
    const completeStdout = lastNul >= 0 ? res.stdout.subarray(0, lastNul + 1) : Buffer.alloc(0);
    const parsed = parseGitStatusPorcelainV2(completeStdout, worktree.realRoot);
    return {
      ...parsed,
      truncated: true,
    };
  }

  if (res.exitCode !== 0) return { kind: "not-a-repo" };

  return parseGitStatusPorcelainV2(res.stdout, worktree.realRoot);
}

interface GitObjectEntry {
  readonly exists: boolean;
  readonly mode: string;
  readonly oid: string;
}

type GitObjectInspection =
  | { readonly kind: "ok"; readonly entry: GitObjectEntry }
  | {
      readonly kind: "forbidden";
      readonly code: "SYMLINK_FORBIDDEN" | "PATH_POLICY_FORBIDDEN";
      readonly message: string;
    }
  | { readonly kind: "unavailable"; readonly reason: "missing-binary" | "aborted" };

function isRegularBlobMode(mode: string): boolean {
  return mode === "100644" || mode === "100755";
}

function validateMatchedGitRecord(
  records: readonly string[],
  canonicalFile: string,
  parseRecord: (
    metaPart: string,
  ) => { readonly mode: string; readonly oid: string; readonly isBlob: boolean } | null,
): GitObjectInspection {
  if (records.length === 0) {
    return { kind: "ok", entry: { exists: false, mode: "", oid: "" } };
  }
  if (records.length > 1) {
    return {
      kind: "forbidden",
      code: "PATH_POLICY_FORBIDDEN",
      message: `Ambiguous or multi-entry git path "${canonicalFile}" is forbidden`,
    };
  }
  const rec = records[0]!;
  const tabIdx = rec.indexOf("\t");
  if (tabIdx < 0) {
    return {
      kind: "forbidden",
      code: "PATH_POLICY_FORBIDDEN",
      message: `Malformed git object entry for "${canonicalFile}"`,
    };
  }
  const recPath = rec.slice(tabIdx + 1);
  if (recPath !== canonicalFile) {
    return {
      kind: "forbidden",
      code: "PATH_POLICY_FORBIDDEN",
      message: `Git object path "${recPath}" does not match requested file "${canonicalFile}"`,
    };
  }
  const parsed = parseRecord(rec.slice(0, tabIdx));
  if (!parsed) {
    return {
      kind: "forbidden",
      code: "PATH_POLICY_FORBIDDEN",
      message: `Invalid git metadata for "${canonicalFile}"`,
    };
  }
  if (parsed.mode === "120000" || parsed.mode === "160000") {
    return {
      kind: "forbidden",
      code: "SYMLINK_FORBIDDEN",
      message: `Symbolic links and submodules are forbidden in git diff (${canonicalFile})`,
    };
  }
  if (!parsed.isBlob || !isRegularBlobMode(parsed.mode) || !SAFE_GIT_OID_RE.test(parsed.oid)) {
    return {
      kind: "forbidden",
      code: "PATH_POLICY_FORBIDDEN",
      message: `Non-regular git entry (${parsed.mode}) is forbidden for "${canonicalFile}"`,
    };
  }
  return { kind: "ok", entry: { exists: true, mode: parsed.mode, oid: parsed.oid } };
}

async function inspectHeadObject(
  realRoot: string,
  env: Record<string, string>,
  file: string,
  options: GitRunOptions,
): Promise<GitObjectInspection> {
  const verify = await runGitStreaming(
    realRoot,
    [...GIT_SAFETY_ARGS, "rev-parse", "--verify", "-q", "HEAD"],
    env,
    {
      gitBinary: options.gitBinary,
      signal: options.signal,
      maxBytes: 4096,
      checkBinary: false,
    },
  );
  if (verify.kind === "missing-binary") {
    return { kind: "unavailable", reason: "missing-binary" };
  }
  if (verify.kind === "aborted") {
    return { kind: "unavailable", reason: "aborted" };
  }
  if (verify.exitCode !== 0) {
    return { kind: "ok", entry: { exists: false, mode: "", oid: "" } };
  }

  const lsTree = await runGitStreaming(
    realRoot,
    [...GIT_SAFETY_ARGS, "ls-tree", "-z", "HEAD", "--", file],
    env,
    {
      gitBinary: options.gitBinary,
      signal: options.signal,
      maxBytes: 16 * 1024,
      checkBinary: false,
    },
  );
  if (lsTree.kind === "missing-binary") {
    return { kind: "unavailable", reason: "missing-binary" };
  }
  if (lsTree.kind === "aborted") {
    return { kind: "unavailable", reason: "aborted" };
  }
  if (lsTree.truncated) {
    return {
      kind: "forbidden",
      code: "PATH_POLICY_FORBIDDEN",
      message: `Too many git tree entries matched "${file}"`,
    };
  }
  if (lsTree.exitCode !== 0) {
    return { kind: "ok", entry: { exists: false, mode: "", oid: "" } };
  }

  const records = lsTree.stdout.toString("utf8").split("\0").filter(Boolean);
  return validateMatchedGitRecord(records, file, (metaPart) => {
    const meta = metaPart.trim().split(/\s+/);
    const mode = meta[0] ?? "";
    const objType = meta[1] ?? "";
    const oid = meta[2] ?? "";
    if (!mode || !objType || !oid) return null;
    return { mode, oid, isBlob: objType === "blob" };
  });
}

async function inspectIndexObject(
  realRoot: string,
  env: Record<string, string>,
  file: string,
  options: GitRunOptions,
): Promise<GitObjectInspection> {
  const lsFiles = await runGitStreaming(
    realRoot,
    [...GIT_SAFETY_ARGS, "ls-files", "-s", "-z", "--", file],
    env,
    {
      gitBinary: options.gitBinary,
      signal: options.signal,
      maxBytes: 16 * 1024,
      checkBinary: false,
    },
  );
  if (lsFiles.kind === "missing-binary") {
    return { kind: "unavailable", reason: "missing-binary" };
  }
  if (lsFiles.kind === "aborted") {
    return { kind: "unavailable", reason: "aborted" };
  }
  if (lsFiles.truncated) {
    return {
      kind: "forbidden",
      code: "PATH_POLICY_FORBIDDEN",
      message: `Too many git index entries matched "${file}"`,
    };
  }
  if (lsFiles.exitCode !== 0) {
    return { kind: "ok", entry: { exists: false, mode: "", oid: "" } };
  }

  const records = lsFiles.stdout.toString("utf8").split("\0").filter(Boolean);
  return validateMatchedGitRecord(records, file, (metaPart) => {
    const meta = metaPart.trim().split(/\s+/);
    const mode = meta[0] ?? "";
    const oid = meta[1] ?? "";
    if (!mode || !oid) return null;
    return { mode, oid, isBlob: true };
  });
}

interface BlobTextResult {
  readonly text: string;
  readonly binary: boolean;
  readonly truncated: boolean;
}

async function readGitBlobText(
  realRoot: string,
  env: Record<string, string>,
  entry: GitObjectEntry,
  options: GitRunOptions,
): Promise<BlobTextResult | "aborted" | "missing-binary"> {
  if (!entry.exists || !SAFE_GIT_OID_RE.test(entry.oid)) {
    return { text: "", binary: false, truncated: false };
  }
  const res = await runGitStreaming(
    realRoot,
    [...GIT_SAFETY_ARGS, "cat-file", "blob", entry.oid],
    env,
    {
      gitBinary: options.gitBinary,
      signal: options.signal,
      maxBytes: MAX_GIT_SHOW_BYTES,
      checkBinary: true,
    },
  );
  if (res.kind === "missing-binary") return "missing-binary";
  if (res.kind === "aborted") return "aborted";
  if (res.binary) return { text: "", binary: true, truncated: false };
  if (res.truncated) return { text: "", binary: false, truncated: true };
  if (res.exitCode !== 0) return { text: "", binary: false, truncated: false };

  try {
    const decoded = decodeUtf8LogicalText(res.stdout, { fatal: true });
    return { text: decoded.text, binary: false, truncated: false };
  } catch {
    return { text: "", binary: true, truncated: false };
  }
}

type WorkingTreeTextResult = (BlobTextResult & { readonly exists: boolean }) | "policy-error";

function readWorkingTreeText(realRoot: string, file: string): WorkingTreeTextResult {
  const checked = checkProjectPath(realRoot, file, "read");
  if (Result.isFailure(checked) || checked.success.hasSymlink) {
    return "policy-error";
  }
  if (!checked.success.exists) {
    return { exists: false, text: "", binary: false, truncated: false };
  }
  const readRes = readRegularFileWithMeta(checked.success.absPath, MAX_GIT_SHOW_BYTES, file, {
    boundaryRoot: checked.success.realRoot,
    expectedIdentity: checked.success.identity,
  });
  if (Result.isFailure(readRes)) {
    if (readRes.failure.reason === "too-large") {
      return { exists: true, text: "", binary: false, truncated: true };
    }
    if (readRes.failure.reason === "not-found") {
      return { exists: false, text: "", binary: false, truncated: false };
    }
    return "policy-error";
  }
  const { bytes } = readRes.success;
  if (hasNulByte(bytes, BINARY_SNIFF_BYTES)) {
    return { exists: true, text: "", binary: true, truncated: false };
  }
  try {
    const decoded = decodeUtf8LogicalText(bytes, { fatal: true });
    return { exists: true, text: decoded.text, binary: false, truncated: false };
  } catch {
    return { exists: true, text: "", binary: true, truncated: false };
  }
}

/**
 * Loads read-only original/modified file texts for Monaco `DiffEditor`.
 * Rejects `-` flag injection, path traversal, reserved paths, and symlinks (on disk or in Git tree/index).
 */
export async function showGitDiff(
  projectRoot: string,
  file: string,
  mode: GitDiffMode,
  options: GitRunOptions = {},
): Promise<GitShowOutcome> {
  if (file.length === 0 || file.startsWith("-")) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_GIT_PATH",
      message: `Refusing suspicious git path "${file}"`,
    };
  }

  const realRoot = realpathSync.native(resolve(projectRoot));
  const pathCheck = checkProjectPath(realRoot, file, "read");
  if (Result.isFailure(pathCheck)) {
    return {
      ok: false,
      status: 403,
      code: "PATH_POLICY_FORBIDDEN",
      message: pathCheck.failure.message,
    };
  }
  if (pathCheck.success.hasSymlink) {
    return {
      ok: false,
      status: 403,
      code: "SYMLINK_FORBIDDEN",
      message: `Symbolic links are forbidden in git diff (${file})`,
    };
  }
  const canonicalFile = pathCheck.success.canonicalPath;

  const worktree = await validateGitWorktree(realRoot, options);
  if (worktree.kind === "error") {
    return {
      ok: false,
      status: 409,
      code: worktree.code === "aborted" ? "ABORTED" : "GIT_CONFIG_UNSAFE",
      message: worktree.message,
    };
  }
  if (worktree.kind !== "ready") {
    return {
      ok: false,
      status: 409,
      code: worktree.kind,
      message:
        worktree.kind === "outside-worktree"
          ? worktree.reason
          : `Git repository unavailable (${worktree.kind})`,
    };
  }

  const EMPTY_OK: GitObjectInspection = {
    kind: "ok",
    entry: { exists: false, mode: "", oid: "" },
  };
  const [headInspect, indexInspect] = await Promise.all([
    mode === "working-vs-head" || mode === "staged-vs-head" || mode === "working-vs-staged"
      ? inspectHeadObject(worktree.realRoot, worktree.env, canonicalFile, options)
      : Promise.resolve(EMPTY_OK),
    mode === "working-vs-staged" || mode === "staged-vs-head"
      ? inspectIndexObject(worktree.realRoot, worktree.env, canonicalFile, options)
      : Promise.resolve(EMPTY_OK),
  ]);

  for (const inspected of [headInspect, indexInspect]) {
    if (inspected.kind === "unavailable") {
      return inspected.reason === "missing-binary"
        ? { ok: false, status: 409, code: "no-git-binary", message: "Git binary unavailable" }
        : { ok: false, status: 409, code: "ABORTED", message: "Git request was cancelled" };
    }
    if (inspected.kind === "forbidden") {
      return { ok: false, status: 403, code: inspected.code, message: inspected.message };
    }
  }
  if (headInspect.kind !== "ok" || indexInspect.kind !== "ok") {
    return { ok: false, status: 403, code: "PATH_POLICY_FORBIDDEN", message: "Access denied" };
  }
  const headEntry = headInspect.entry;
  const indexEntry = indexInspect.entry;

  let originalSpec: GitObjectEntry;
  let originalLabel: string;
  let modifiedLabel: string;
  let modifiedBlob: BlobTextResult;

  if (mode === "staged-vs-head") {
    if (!headEntry.exists && !indexEntry.exists) {
      return {
        ok: false,
        status: 400,
        code: "GIT_FILE_NOT_FOUND",
        message: `Git diff target "${canonicalFile}" does not exist in HEAD or index`,
      };
    }
    originalSpec = headEntry;
    originalLabel = "HEAD";
    modifiedLabel = "Staged";
    const idxRead = await readGitBlobText(worktree.realRoot, worktree.env, indexEntry, options);
    if (idxRead === "missing-binary") {
      return { ok: false, status: 409, code: "no-git-binary", message: "Git binary unavailable" };
    }
    if (idxRead === "aborted") {
      return { ok: false, status: 409, code: "ABORTED", message: "Git request was cancelled" };
    }
    modifiedBlob = idxRead;
  } else {
    if (mode === "working-vs-staged") {
      originalSpec = indexEntry.exists ? indexEntry : headEntry;
      originalLabel = indexEntry.exists ? "Staged" : headEntry.exists ? "HEAD" : "Empty";
    } else {
      originalSpec = headEntry;
      originalLabel = headEntry.exists ? "HEAD" : "Empty";
    }
    modifiedLabel = "Working Tree";
    const workRead = readWorkingTreeText(worktree.realRoot, canonicalFile);
    if (workRead === "policy-error") {
      return {
        ok: false,
        status: 403,
        code: "PATH_POLICY_FORBIDDEN",
        message: `Access denied for working tree file "${canonicalFile}"`,
      };
    }
    if (!workRead.exists && !originalSpec.exists) {
      return {
        ok: false,
        status: 400,
        code: "GIT_FILE_NOT_FOUND",
        message: `Git diff target "${canonicalFile}" does not exist in repository or working tree`,
      };
    }
    modifiedBlob = workRead;
  }

  const origRead = await readGitBlobText(worktree.realRoot, worktree.env, originalSpec, options);
  if (origRead === "missing-binary") {
    return { ok: false, status: 409, code: "no-git-binary", message: "Git binary unavailable" };
  }
  if (origRead === "aborted") {
    return { ok: false, status: 409, code: "ABORTED", message: "Git request was cancelled" };
  }

  return {
    ok: true,
    file: canonicalFile,
    mode,
    originalLabel,
    modifiedLabel,
    originalText: origRead.text,
    modifiedText: modifiedBlob.text,
    originalBinary: origRead.binary,
    modifiedBinary: modifiedBlob.binary,
    truncated: origRead.truncated || modifiedBlob.truncated,
    readOnly: true,
  };
}
