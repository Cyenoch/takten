import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename, rm, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { Effect, Schema, type SchemaIssue } from "effect";

import type {
  CustomServiceConfig,
  PostgresServiceConfig,
  RedisServiceConfig,
  RustfsServiceConfig,
  ServicesConfig,
} from "../project";
import { minimalToolEnv } from "./docker";
import {
  type RedactedSchemaIssue,
  ServicesApprovalRequiredError,
  ServicesSecurityError,
} from "./errors";

export const LABEL_MANAGED = "com.takten.managed";
export const LABEL_PROJECT_ID = "com.takten.project-id";
export const LABEL_PROJECT_DIR = "com.takten.project-dir";
export const LABEL_SERVICE = "com.takten.service";
export const LABEL_DAEMON_ID = "com.takten.daemon-id";
export const LABEL_CONFIG_HASH = "com.takten.config-hash";

const PORT_BASE = 20_000;
const PORT_SPAN = 40_000; // 20000..59999 inclusive

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

export interface ProjectServiceIdentity {
  readonly projectRealPath: string;
  /** Full 64-char SHA-256 hex of `projectRealPath`. */
  readonly projectId: string;
  /** Human-readable 12-char prefix used ONLY for naming (never as sole ownership key). */
  readonly shortId: string;
  readonly networkName: string;
}

export const resolveProjectIdentity = (
  projectRoot: string,
): Effect.Effect<ProjectServiceIdentity, ServicesSecurityError> =>
  Effect.tryPromise({
    try: async () => {
      const projectRealPath = await realpath(resolve(projectRoot));
      const projectId = sha256Hex(projectRealPath);
      const shortId = projectId.slice(0, 12);
      return {
        projectRealPath,
        projectId,
        shortId,
        networkName: `takten-${shortId}`,
      };
    },
    catch: (cause) =>
      new ServicesSecurityError({
        reason: "outside-project",
        target: projectRoot,
        details: cause instanceof Error ? cause.message : String(cause),
        message: `[services] failed to resolve project root "${projectRoot}": ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });

export const containerNameFor = (identity: ProjectServiceIdentity, service: string): string =>
  `takten-${identity.shortId}-${service}`;

export const volumeNameFor = (identity: ProjectServiceIdentity, service: string): string =>
  `takten-${identity.shortId}-${service}`;

/**
 * Deterministically derives a candidate host port in `20000..59999` from `(projectId, service, portKey, attempt)`.
 */
export function deriveCandidatePort(
  projectId: string,
  service: string,
  portKey: string,
  attempt: number,
): number {
  const digest = createHash("sha256").update(`${projectId}:${service}:${portKey}`, "utf8").digest();
  const base = digest.readUInt32BE(0);
  // Step by a prime (7919) on retries to spread collisions across worktrees.
  return PORT_BASE + ((base + attempt * 7919) % PORT_SPAN);
}

/**
 * Walks every path segment from `baseRealPath` to `relPath` with `lstat`, rejecting any symlink.
 * Allows the final segment to not exist yet when `allowMissingFinal` is true.
 */
export const assertNoSymlinkSegments = (
  baseRealPath: string,
  relPath: string,
  allowMissingFinal = false,
): Effect.Effect<string, ServicesSecurityError> =>
  Effect.tryPromise({
    try: async () => {
      const segments = relPath.split("/").filter((s) => s.length > 0);
      let current = baseRealPath;
      for (let i = 0; i < segments.length; i++) {
        const segment = segments[i]!;
        if (segment === "." || segment === "..") {
          throw new ServicesSecurityError({
            reason: "outside-project",
            target: relPath,
            details: `path segment "${segment}" is not allowed`,
            message: `[services] unsafe path "${relPath}": segment "${segment}" is not allowed`,
          });
        }
        current = join(current, segment);
        try {
          const info = await lstat(current);
          if (info.isSymbolicLink()) {
            throw new ServicesSecurityError({
              reason: "symlink-path",
              target: current,
              details: `segment "${segment}" in "${relPath}" is a symbolic link`,
              message: `[services] refusing symbolic link "${current}" while accessing "${relPath}"`,
            });
          }
        } catch (error) {
          if (error instanceof ServicesSecurityError) throw error;
          if (
            (error as NodeJS.ErrnoException).code === "ENOENT" &&
            allowMissingFinal &&
            i === segments.length - 1
          ) {
            return current;
          }
          throw new ServicesSecurityError({
            reason: "not-regular-file",
            target: current,
            details: error instanceof Error ? error.message : String(error),
            message: `[services] path "${relPath}" is not accessible: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }
      return current;
    },
    catch: (error) =>
      error instanceof ServicesSecurityError
        ? error
        : new ServicesSecurityError({
            reason: "not-regular-file",
            target: relPath,
            details: error instanceof Error ? error.message : String(error),
            message: `[services] failed to verify path "${relPath}": ${error instanceof Error ? error.message : String(error)}`,
          }),
  });

export const POSTGRES_INIT_SQL_CONTAINER_PATH = "/docker-entrypoint-initdb.d/00-init.sql";

/**
 * Returns the official persistent volume mount destination for a supported Postgres tag.
 * - Postgres 15–17: `/var/lib/postgresql/data`
 * - Postgres 18+: `/var/lib/postgresql` (official `VOLUME`, keeping default `PGDATA=/var/lib/postgresql/18/docker`)
 */
export function postgresVolumeTarget(version: string): string {
  const match = /^(\d+)(?:[.-]|$)/.exec(version);
  const major = match ? Number(match[1]) : 17;
  return major >= 18 ? "/var/lib/postgresql" : "/var/lib/postgresql/data";
}

function hasUnsafeMountChars(value: string): boolean {
  if (value.includes(",") || value.includes(":")) return true;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Verifies a Postgres `initSql` path strictly:
 * 1. Lexical containment + per-segment `lstat` rejecting any symlink
 * 2. `realpath` strictly inside `projectRealPath`
 * 3. No mount option delimiter or control characters (`,`, `:`, `\n`, `\r`, `\0`)
 * 4. Target is a regular file (`isFile()`)
 */
export const verifyInitSqlFile = (
  projectRealPath: string,
  relPath: string,
): Effect.Effect<string, ServicesSecurityError> =>
  Effect.gen(function* () {
    const candidate = yield* assertNoSymlinkSegments(projectRealPath, relPath, false);
    return yield* Effect.tryPromise({
      try: async () => {
        const realTarget = await realpath(candidate);
        if (realTarget !== projectRealPath && !realTarget.startsWith(`${projectRealPath}${sep}`)) {
          throw new ServicesSecurityError({
            reason: "outside-project",
            target: relPath,
            details: `resolved path "${realTarget}" escapes project root "${projectRealPath}"`,
            message: `[services] initSql "${relPath}" resolves outside project root`,
          });
        }
        if (hasUnsafeMountChars(realTarget)) {
          throw new ServicesSecurityError({
            reason: "unsafe-mount",
            target: relPath,
            details: `resolved path "${realTarget}" contains mount delimiter or control characters`,
            message: `[services] initSql "${relPath}" cannot contain ",", ":", or control characters in its resolved host path`,
          });
        }
        const info = await stat(realTarget);
        if (!info.isFile()) {
          throw new ServicesSecurityError({
            reason: "not-regular-file",
            target: relPath,
            details: `"${realTarget}" is not a regular file`,
            message: `[services] initSql "${relPath}" must be a regular file`,
          });
        }
        return realTarget;
      },
      catch: (error) =>
        error instanceof ServicesSecurityError
          ? error
          : new ServicesSecurityError({
              reason: "not-regular-file",
              target: relPath,
              details: error instanceof Error ? error.message : String(error),
              message: `[services] failed to verify initSql "${relPath}": ${error instanceof Error ? error.message : String(error)}`,
            }),
    });
  });

/**
 * Ensures `<projectRealPath>/.takten` is a real directory inside the project (never a symlink)
 * and contains a `.gitignore` ignoring generated state/secrets.
 */
export const ensureEngineDirSafe = (
  projectRealPath: string,
): Effect.Effect<string, ServicesSecurityError> =>
  Effect.tryPromise({
    try: async () => {
      const engineDir = join(projectRealPath, ".takten");
      try {
        const info = await lstat(engineDir);
        if (info.isSymbolicLink()) {
          throw new ServicesSecurityError({
            reason: "symlink-path",
            target: engineDir,
            details: ".takten is a symbolic link",
            message: `[services] refusing to write into symlinked ".takten" directory at ${engineDir}`,
          });
        }
        if (!info.isDirectory()) {
          throw new ServicesSecurityError({
            reason: "not-regular-file",
            target: engineDir,
            details: ".takten exists and is not a directory",
            message: `[services] "${engineDir}" exists and is not a directory`,
          });
        }
      } catch (error) {
        if (error instanceof ServicesSecurityError) throw error;
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await mkdir(engineDir, { mode: 0o700 });
      }
      const realEngineDir = await realpath(engineDir);
      if (!realEngineDir.startsWith(`${projectRealPath}${sep}`)) {
        throw new ServicesSecurityError({
          reason: "outside-project",
          target: engineDir,
          details: `resolved .takten directory "${realEngineDir}" escapes project root`,
          message: `[services] ".takten" resolves outside project root`,
        });
      }
      // Ensure `.takten/.gitignore` exists (without following symlinks).
      const gitignorePath = join(realEngineDir, ".gitignore");
      try {
        const giInfo = await lstat(gitignorePath);
        if (giInfo.isSymbolicLink()) {
          throw new ServicesSecurityError({
            reason: "symlink-path",
            target: gitignorePath,
            details: ".takten/.gitignore is a symbolic link",
            message: `[services] refusing symlinked "${gitignorePath}"`,
          });
        }
      } catch (error) {
        if (error instanceof ServicesSecurityError) throw error;
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          const handle = await open(
            gitignorePath,
            fsConstants.O_WRONLY |
              fsConstants.O_CREAT |
              fsConstants.O_EXCL |
              fsConstants.O_NOFOLLOW,
            0o644,
          );
          try {
            await handle.writeFile("*\n", "utf8");
            await handle.sync();
          } finally {
            await handle.close();
          }
        }
      }
      return realEngineDir;
    },
    catch: (error) =>
      error instanceof ServicesSecurityError
        ? error
        : new ServicesSecurityError({
            reason: "symlink-path",
            target: join(projectRealPath, ".takten"),
            details: error instanceof Error ? error.message : String(error),
            message: `[services] failed to verify .takten directory: ${error instanceof Error ? error.message : String(error)}`,
          }),
  });

/**
 * Atomically writes a file inside verified `<projectRealPath>/.takten` using `O_CREAT | O_EXCL | O_NOFOLLOW`,
 * explicit `mode` (e.g. `0o600` for secrets/env), `fsync`, target symlink check, and `rename`.
 */
export const writeEngineFileAtomic = (
  projectRealPath: string,
  fileName: string,
  content: string,
  mode: number,
): Effect.Effect<string, ServicesSecurityError> =>
  Effect.uninterruptible(
    Effect.gen(function* () {
      const engineDir = yield* ensureEngineDirSafe(projectRealPath);
      return yield* Effect.tryPromise({
        try: async () => {
          const target = join(engineDir, fileName);
          try {
            const existing = await lstat(target);
            if (existing.isSymbolicLink()) {
              throw new ServicesSecurityError({
                reason: "symlink-path",
                target,
                details: `"${fileName}" is a symbolic link`,
                message: `[services] refusing to overwrite symlink "${target}"`,
              });
            }
          } catch (error) {
            if (error instanceof ServicesSecurityError) throw error;
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }

          const tempName = `.${fileName}.${process.pid}.${crypto.randomUUID()}.tmp`;
          const tempPath = join(engineDir, tempName);
          const flags =
            fsConstants.O_WRONLY |
            fsConstants.O_CREAT |
            fsConstants.O_EXCL |
            (fsConstants.O_NOFOLLOW ?? 0);
          const handle = await open(tempPath, flags, mode);
          try {
            await handle.writeFile(content, "utf8");
            await handle.sync();
          } catch (writeError) {
            await handle.close().catch(() => {});
            await unlink(tempPath).catch(() => {});
            throw writeError;
          }
          await handle.close();

          try {
            await rename(tempPath, target);
          } catch (renameError) {
            await unlink(tempPath).catch(() => {});
            throw renameError;
          }
          return target;
        },
        catch: (error) =>
          error instanceof ServicesSecurityError
            ? error
            : new ServicesSecurityError({
                reason: "not-regular-file",
                target: join(engineDir, fileName),
                details: error instanceof Error ? error.message : String(error),
                message: `[services] failed to write "${fileName}": ${error instanceof Error ? error.message : String(error)}`,
              }),
      });
    }),
  );

/**
 * Checks whether `.takten/services.secrets.json` or `.takten/services.env` is tracked in the Git index
 * (for example via historical `git add -f`). Fails explicitly to prevent accidental secret commits.
 */
const SECRET_REL_PATHS = [".takten/services.secrets.json", ".takten/services.env"] as const;

async function runGit(
  cwd: string,
  args: readonly string[],
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const proc = Bun.spawn(["git", "-C", cwd, ...args], {
    env: minimalToolEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

/**
 * Verifies that when `projectRealPath` lies inside a Git worktree:
 * 1. Git itself runs cleanly (fails closed on non-zero exit / corrupted Git metadata)
 * 2. Neither `.takten/services.secrets.json` nor `.takten/services.env` is tracked in the Git index
 * 3. Both files match an active `.gitignore` rule (`git check-ignore -q`), so plain `git add .` cannot stage them.
 */
export const assertSecretsNotGitTracked = (
  projectRealPath: string,
): Effect.Effect<void, ServicesSecurityError> =>
  Effect.tryPromise({
    try: async () => {
      // Only run git checks if projectRealPath lies inside a Git worktree.
      let hasGit = false;
      for (let dir = projectRealPath; ; dir = dirname(dir)) {
        try {
          await lstat(join(dir, ".git"));
          hasGit = true;
          break;
        } catch {
          const parent = dirname(dir);
          if (parent === dir) break;
        }
      }
      if (!hasGit) return;

      const ls = await runGit(projectRealPath, ["ls-files", "--", ...SECRET_REL_PATHS]);
      if (ls.exitCode !== 0) {
        throw new ServicesSecurityError({
          reason: "git-tracked-secrets",
          target: projectRealPath,
          details: `git ls-files exited ${ls.exitCode}: ${ls.stderr.trim() || "unknown error"}`,
          message:
            `[services] refusing to write credentials because Git index verification failed (exit ${ls.exitCode}): ` +
            `${ls.stderr.trim() || "check repository .git metadata"}`,
        });
      }
      const tracked = ls.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (tracked.length > 0) {
        throw new ServicesSecurityError({
          reason: "git-tracked-secrets",
          target: tracked.join(", "),
          details: `secret file(s) are tracked by Git: ${tracked.join(", ")}`,
          message:
            `[services] refusing to write credentials because Git is tracking: ${tracked.join(", ")}.\n` +
            `Run: git rm --cached ${tracked.join(" ")}`,
        });
      }

      for (const relPath of SECRET_REL_PATHS) {
        const ign = await runGit(projectRealPath, ["check-ignore", "-q", "--", relPath]);
        if (ign.exitCode === 0) continue;
        if (ign.exitCode === 1) {
          throw new ServicesSecurityError({
            reason: "git-tracked-secrets",
            target: relPath,
            details: `${relPath} is not ignored by Git (.takten/.gitignore may be empty or overridden by a negation rule)`,
            message:
              `[services] refusing to write credentials because "${relPath}" is not ignored by Git.\n` +
              `Ensure ".takten/.gitignore" ignores generated service files (e.g. "*").`,
          });
        }
        throw new ServicesSecurityError({
          reason: "git-tracked-secrets",
          target: relPath,
          details: `git check-ignore exited ${ign.exitCode}: ${ign.stderr.trim() || "unknown error"}`,
          message:
            `[services] refusing to write credentials because Git ignore verification failed (exit ${ign.exitCode}): ` +
            `${ign.stderr.trim() || "check repository .git metadata"}`,
        });
      }
    },
    catch: (error) =>
      error instanceof ServicesSecurityError
        ? error
        : new ServicesSecurityError({
            reason: "git-tracked-secrets",
            target: projectRealPath,
            details: error instanceof Error ? error.message : String(error),
            message: `[services] failed to check Git index for tracked secret files: ${error instanceof Error ? error.message : String(error)}`,
          }),
  });

/**
 * Unified guarded write for sensitive `.takten/` files (`services.secrets.json`, `services.env`):
 * verifies `.takten` safety, enforces Git untracked + ignored invariants, and writes atomically with `0o600` + `O_NOFOLLOW`.
 */
export const writeEngineSecretFileAtomic = (
  projectRealPath: string,
  fileName: string,
  content: string,
): Effect.Effect<string, ServicesSecurityError> =>
  Effect.gen(function* () {
    yield* ensureEngineDirSafe(projectRealPath);
    yield* assertSecretsNotGitTracked(projectRealPath);
    return yield* writeEngineFileAtomic(projectRealPath, fileName, content, 0o600);
  });

const approvalRecordSchema = Schema.Struct({
  projectRealPath: Schema.String,
  daemonId: Schema.String,
  approvedEndpoint: Schema.String,
  servicesConfigHash: Schema.String,
  pinnedImages: Schema.Record(Schema.String, Schema.String),
  allowCustomServices: Schema.Boolean,
  approvedAt: Schema.String,
});

export type ApprovalRecord = (typeof approvalRecordSchema)["Type"];

const approvalStoreSchema = Schema.Record(Schema.String, approvalRecordSchema);

export function defaultApprovalFilePath(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && xdg.length > 0 ? xdg : join(homedir(), ".config");
  return join(base, "takten", "services-approvals.json");
}

function approvalMatches(
  existing: ApprovalRecord | undefined,
  expected: Omit<ApprovalRecord, "approvedAt">,
): boolean {
  if (existing === undefined) return false;
  return (
    existing.projectRealPath === expected.projectRealPath &&
    existing.daemonId === expected.daemonId &&
    existing.approvedEndpoint === expected.approvedEndpoint &&
    existing.servicesConfigHash === expected.servicesConfigHash &&
    existing.allowCustomServices === expected.allowCustomServices &&
    stableJson(existing.pinnedImages) === stableJson(expected.pinnedImages)
  );
}

async function readApprovalStore(filePath: string): Promise<Record<string, ApprovalRecord>> {
  try {
    const raw = await readFile(filePath, "utf8");
    return { ...Schema.decodeUnknownSync(approvalStoreSchema)(JSON.parse(raw)) };
  } catch {
    return {};
  }
}

async function writeApprovalStore(
  filePath: string,
  store: Record<string, ApprovalRecord>,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await open(tempPath, flags, 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(store, null, 2)}\n`, "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
  await handle.close();
  await rename(tempPath, filePath);
}

export interface ApprovalCheckInput {
  readonly projectRealPath: string;
  readonly daemonId: string;
  readonly approvedEndpoint: string;
  readonly servicesConfigHash: string;
  readonly pinnedImages: Readonly<Record<string, string>>;
  readonly volumes: readonly string[];
  readonly initSqlPaths: readonly string[];
  readonly hasCustomServices: boolean;
  readonly approve: boolean;
  readonly approvalFile?: string;
}

/**
 * Verifies or persists first-run explicit approval bound to
 * `(projectRealPath, daemonId, approvedEndpoint, servicesConfigHash, pinnedImages, allowCustomServices)`.
 */
export const ensureServicesApproved = (
  input: ApprovalCheckInput,
): Effect.Effect<void, ServicesApprovalRequiredError> =>
  Effect.gen(function* () {
    const filePath = input.approvalFile ?? defaultApprovalFilePath();
    const store = yield* Effect.promise(() => readApprovalStore(filePath));
    const expected: Omit<ApprovalRecord, "approvedAt"> = {
      projectRealPath: input.projectRealPath,
      daemonId: input.daemonId,
      approvedEndpoint: input.approvedEndpoint,
      servicesConfigHash: input.servicesConfigHash,
      pinnedImages: { ...input.pinnedImages },
      allowCustomServices: input.hasCustomServices,
    };

    if (approvalMatches(store[input.projectRealPath], expected)) {
      return;
    }

    if (!input.approve) {
      const imageList = Object.entries(input.pinnedImages)
        .map(([name, img]) => `  - ${name}: ${img}`)
        .join("\n");
      const customNote = input.hasCustomServices
        ? "\n  WARNING: custom services run arbitrary containers and have the same trust level as running trusted code."
        : "";
      return yield* new ServicesApprovalRequiredError({
        projectRoot: input.projectRealPath,
        daemonId: input.daemonId,
        approvedEndpoint: input.approvedEndpoint,
        servicesConfigHash: input.servicesConfigHash,
        pinnedImages: { ...input.pinnedImages },
        volumes: [...input.volumes],
        initSqlPaths: [...input.initSqlPaths],
        hasCustomServices: input.hasCustomServices,
        message:
          `[services] Explicit approval is required before starting local Docker services for "${input.projectRealPath}".\n` +
          `  Docker endpoint: ${input.approvedEndpoint} (daemon ${input.daemonId})\n` +
          `  Images:\n${imageList}\n` +
          `  Volumes: ${input.volumes.join(", ") || "(none)"}\n` +
          (input.initSqlPaths.length > 0
            ? `  initSql (:ro): ${input.initSqlPaths.join(", ")}\n`
            : "") +
          customNote +
          `\nRe-run with --approve (or --approve-services) to approve this exact service configuration.`,
      });
    }

    store[input.projectRealPath] = {
      ...expected,
      approvedAt: new Date().toISOString(),
    };
    yield* Effect.promise(() => writeApprovalStore(filePath, store));
  });

/** Computes pinned Docker images for all configured services in `services`. */
export function pinnedImagesOf(services: ServicesConfig): Record<string, string> {
  const images: Record<string, string> = {};
  if (services.postgres !== undefined) {
    images.postgres = `postgres:${services.postgres.version}`;
  }
  if (services.redis !== undefined) {
    images.redis = `redis:${services.redis.version}`;
  }
  if (services.rustfs !== undefined) {
    images.rustfs = `rustfs/rustfs:${services.rustfs.version}`;
  }
  if (services.custom !== undefined) {
    for (const [name, cfg] of Object.entries(services.custom)) {
      images[name] = cfg.image;
    }
  }
  return images;
}

export function serviceConfigHash(name: string, config: unknown): string {
  return sha256Hex(`${name}:${stableJson(config)}`);
}

export function allServicesConfigHash(services: ServicesConfig): string {
  return sha256Hex(stableJson(services));
}

export interface OwnershipExpectation {
  readonly projectId: string;
  readonly projectDir: string;
  readonly daemonId: string;
  readonly service?: string;
}

export function hasOwnedLabels(
  labels: Readonly<Record<string, string>> | null | undefined,
  expected: OwnershipExpectation,
): boolean {
  if (!labels) return false;
  if (labels[LABEL_MANAGED] !== "true") return false;
  if (labels[LABEL_PROJECT_ID] !== expected.projectId) return false;
  if (labels[LABEL_PROJECT_DIR] !== expected.projectDir) return false;
  if (labels[LABEL_DAEMON_ID] !== expected.daemonId) return false;
  if (expected.service !== undefined && labels[LABEL_SERVICE] !== expected.service) return false;
  return true;
}

export interface InspectedContainer {
  readonly Id?: string;
  readonly Name?: string;
  readonly State?: {
    readonly Running?: boolean;
    readonly Status?: string;
  };
  readonly Config?: {
    readonly Image?: string;
    readonly User?: string;
    readonly Labels?: Record<string, string> | null;
  };
  readonly HostConfig?: {
    readonly Privileged?: boolean;
    readonly NetworkMode?: string;
    readonly PidMode?: string;
    readonly IpcMode?: string;
    readonly UTSMode?: string;
    readonly UsernsMode?: string;
    readonly CapDrop?: readonly string[] | null;
    readonly CapAdd?: readonly string[] | null;
    readonly SecurityOpt?: readonly string[] | null;
    readonly Devices?: readonly unknown[] | null;
    readonly PidsLimit?: number | null;
    readonly PortBindings?: Record<
      string,
      readonly { readonly HostIp?: string; readonly HostPort?: string }[] | null
    > | null;
  };
  readonly Mounts?:
    | readonly {
        readonly Type?: string;
        readonly Name?: string;
        readonly Source?: string;
        readonly Destination?: string;
        readonly RW?: boolean;
      }[]
    | null;
  readonly NetworkSettings?: {
    readonly Ports?: Record<
      string,
      readonly { readonly HostIp?: string; readonly HostPort?: string }[] | null
    > | null;
  };
}

export interface ExpectedContainerSpec {
  readonly containerName: string;
  readonly image: string;
  readonly networkName: string;
  readonly projectRealPath: string;
  readonly expectedCapAdd: readonly string[];
  readonly expectedUser?: string;
  readonly expectedContainerPorts: readonly number[];
  readonly volumeName?: string;
  readonly volumeDestination?: string;
  readonly initSqlHostPath?: string;
  readonly initSqlContainerPath?: string;
  readonly ownership: OwnershipExpectation;
  readonly configHash: string;
}

export type ContainerVerificationResult =
  | {
      readonly status: "valid";
      readonly running: boolean;
      readonly ports: Readonly<Record<string, number>>;
    }
  | { readonly status: "config_drifted"; readonly running: boolean }
  | { readonly status: "tampered"; readonly reason: string };

function normalizeCap(cap: string): string {
  const upper = cap.trim().toUpperCase();
  return upper.startsWith("CAP_") ? upper.slice(4) : upper;
}

function isStrictNoNewPrivileges(opt: string): boolean {
  const normalized = opt.trim().toLowerCase();
  return normalized === "no-new-privileges:true" || normalized === "no-new-privileges";
}

function parseContainerPortNumber(containerPortSpec: string): number | undefined {
  const [portPart, proto] = containerPortSpec.split("/");
  if (proto !== undefined && proto !== "tcp") return undefined;
  const num = Number(portPart);
  return Number.isInteger(num) && num > 0 && num <= 65535 ? num : undefined;
}

function isDisallowedNamespaceMode(mode: string | undefined): boolean {
  if (mode === undefined) return false;
  const trimmed = mode.trim().toLowerCase();
  // Docker defaults: "" (empty) or "private" for IPC on newer daemons.
  return trimmed !== "" && trimmed !== "private";
}

/**
 * Verifies an existing container before reuse via `docker inspect` output:
 * - Full ownership labels (`managed`, 64-char `project-id`, `project-dir`, `daemon-id`, `service`)
 * - Security posture (`!Privileged`, no host/shared PID/IPC/UTS/Userns modes, no `Devices`,
 *   `CapDrop` includes `ALL`, `CapAdd` subset of expected minimal caps, exact `no-new-privileges:true`,
 *   all configured and runtime ports strictly bound to `127.0.0.1` for expected container ports,
 *   network matches project network, mounts strictly verified)
 * - Distinguishes `config_drifted` (owned + safe, but `config-hash`, `image`, Postgres volume destination,
 *   or verified read-only in-project `initSql` changed) from `tampered`.
 */
export function verifyContainerForReuse(
  inspected: InspectedContainer,
  expected: ExpectedContainerSpec,
): ContainerVerificationResult {
  const labels = inspected.Config?.Labels;
  if (!hasOwnedLabels(labels, expected.ownership)) {
    return {
      status: "tampered",
      reason: "container ownership labels do not match this project and daemon",
    };
  }
  const hostConfig = inspected.HostConfig;
  if (hostConfig?.Privileged === true) {
    return { status: "tampered", reason: "container is running in privileged mode" };
  }
  if (hostConfig?.NetworkMode !== expected.networkName) {
    return {
      status: "tampered",
      reason: `container network "${hostConfig?.NetworkMode ?? ""}" does not match "${expected.networkName}"`,
    };
  }
  if (isDisallowedNamespaceMode(hostConfig?.PidMode)) {
    return {
      status: "tampered",
      reason: `container uses disallowed PidMode "${hostConfig?.PidMode}"`,
    };
  }
  if (isDisallowedNamespaceMode(hostConfig?.IpcMode)) {
    return {
      status: "tampered",
      reason: `container uses disallowed IpcMode "${hostConfig?.IpcMode}"`,
    };
  }
  if (isDisallowedNamespaceMode(hostConfig?.UTSMode)) {
    return {
      status: "tampered",
      reason: `container uses disallowed UTSMode "${hostConfig?.UTSMode}"`,
    };
  }
  if (isDisallowedNamespaceMode(hostConfig?.UsernsMode)) {
    return {
      status: "tampered",
      reason: `container uses disallowed UsernsMode "${hostConfig?.UsernsMode}"`,
    };
  }
  if ((hostConfig?.Devices?.length ?? 0) > 0) {
    return { status: "tampered", reason: "container maps host devices" };
  }
  const capDrop = hostConfig?.CapDrop ?? [];
  if (!capDrop.some((cap) => normalizeCap(cap) === "ALL")) {
    return { status: "tampered", reason: "container is missing --cap-drop=ALL" };
  }
  const allowedCaps = new Set(expected.expectedCapAdd.map(normalizeCap));
  for (const cap of hostConfig?.CapAdd ?? []) {
    const normalized = normalizeCap(cap);
    if (!allowedCaps.has(normalized)) {
      return {
        status: "tampered",
        reason: `container grants unexpected Linux capability "${cap}"`,
      };
    }
  }
  const secOpt = hostConfig?.SecurityOpt ?? [];
  if (!secOpt.some(isStrictNoNewPrivileges)) {
    return {
      status: "tampered",
      reason: "container is missing strict no-new-privileges:true security option",
    };
  }
  if (expected.expectedUser !== undefined && inspected.Config?.User !== expected.expectedUser) {
    return {
      status: "tampered",
      reason: `container user "${inspected.Config?.User ?? ""}" does not match required non-root user "${expected.expectedUser}"`,
    };
  }

  const running = inspected.State?.Running === true;
  const configChanged =
    labels?.[LABEL_CONFIG_HASH] !== expected.configHash ||
    inspected.Config?.Image !== expected.image;
  const allowedPorts = new Set(expected.expectedContainerPorts);

  const inspectPortMap = (
    map:
      | Readonly<
          Record<string, readonly { readonly HostIp?: string; readonly HostPort?: string }[] | null>
        >
      | null
      | undefined,
    sourceName: string,
  ):
    | { readonly ok: true; readonly ports: Record<string, number> }
    | { readonly ok: false; readonly reason: string } => {
    const out: Record<string, number> = {};
    for (const [containerPortSpec, list] of Object.entries(map ?? {})) {
      if (!list || list.length === 0) continue;
      const containerPort = parseContainerPortNumber(containerPortSpec);
      if (containerPort === undefined || (!configChanged && !allowedPorts.has(containerPort))) {
        return {
          ok: false,
          reason: `${sourceName} exposes unexpected container port "${containerPortSpec}"`,
        };
      }
      if (list.length !== 1) {
        return {
          ok: false,
          reason: `${sourceName} has multiple host bindings for port "${containerPortSpec}"`,
        };
      }
      const binding = list[0]!;
      if (binding.HostIp !== "127.0.0.1") {
        return {
          ok: false,
          reason: `${sourceName} port ${containerPortSpec} is bound to "${binding.HostIp ?? ""}" instead of 127.0.0.1`,
        };
      }
      const parsedPort = Number(binding.HostPort);
      if (!Number.isInteger(parsedPort) || parsedPort <= 0 || parsedPort > 65535) {
        return {
          ok: false,
          reason: `${sourceName} port ${containerPortSpec} has invalid HostPort "${binding.HostPort ?? ""}"`,
        };
      }
      out[containerPortSpec] = parsedPort;
    }
    return { ok: true, ports: out };
  };

  const configuredPortsRes = inspectPortMap(hostConfig?.PortBindings, "HostConfig.PortBindings");
  if (!configuredPortsRes.ok) {
    return { status: "tampered", reason: configuredPortsRes.reason };
  }
  const ports = configuredPortsRes.ports;

  if (running && inspected.NetworkSettings?.Ports !== undefined) {
    const runtimePortsRes = inspectPortMap(
      inspected.NetworkSettings.Ports,
      "NetworkSettings.Ports",
    );
    if (!runtimePortsRes.ok) {
      return { status: "tampered", reason: runtimePortsRes.reason };
    }
    for (const [specKey, hostPort] of Object.entries(runtimePortsRes.ports)) {
      if (ports[specKey] !== undefined && ports[specKey] !== hostPort) {
        return {
          status: "tampered",
          reason: `runtime port ${specKey} (${hostPort}) does not match configured binding (${ports[specKey]})`,
        };
      }
      ports[specKey] = hostPort;
    }
  }

  // Every mount MUST be strictly the declared named volume or a verified `:ro` in-project initSql file.
  const initSqlTarget = expected.initSqlContainerPath ?? POSTGRES_INIT_SQL_CONTAINER_PATH;
  let seenExpectedVolume = false;
  let seenExpectedInitSql = false;
  let mountDrifted = false;

  for (const mount of inspected.Mounts ?? []) {
    if (mount.Source?.includes("docker.sock") || mount.Destination?.includes("docker.sock")) {
      return { status: "tampered", reason: "container mounts docker.sock" };
    }
    if (mount.Type === "volume") {
      if (expected.volumeName === undefined || mount.Name !== expected.volumeName) {
        return {
          status: "tampered",
          reason: `unexpected volume mount "${mount.Name ?? ""}" (expected "${expected.volumeName ?? "none"}")`,
        };
      }
      if (
        expected.volumeDestination !== undefined &&
        mount.Destination !== expected.volumeDestination
      ) {
        if (configChanged) {
          mountDrifted = true;
        } else {
          return {
            status: "tampered",
            reason: `volume "${mount.Name}" mounted at "${mount.Destination ?? ""}" instead of "${expected.volumeDestination}"`,
          };
        }
      } else {
        seenExpectedVolume = true;
      }
      continue;
    }
    if (mount.Type === "bind") {
      if (mount.RW !== false) {
        return {
          status: "tampered",
          reason: `unexpected read-write host bind mount "${mount.Source ?? ""}"`,
        };
      }
      const inProject =
        mount.Source !== undefined && mount.Source.startsWith(`${expected.projectRealPath}${sep}`);
      if (!inProject) {
        return {
          status: "tampered",
          reason: `host bind mount "${mount.Source ?? ""}" escapes project root`,
        };
      }
      if (
        expected.initSqlHostPath !== undefined &&
        mount.Source === expected.initSqlHostPath &&
        mount.Destination === initSqlTarget
      ) {
        seenExpectedInitSql = true;
        continue;
      }
      // Owned container with changed config whose previous read-only initSql mount changed or was removed.
      if (configChanged && mount.Destination === initSqlTarget) {
        mountDrifted = true;
        continue;
      }
      return {
        status: "tampered",
        reason: `unexpected host bind mount "${mount.Source ?? ""}" -> "${mount.Destination ?? ""}"`,
      };
    }
    return { status: "tampered", reason: `unsupported mount type "${mount.Type ?? ""}"` };
  }

  if (expected.volumeName !== undefined && !seenExpectedVolume) {
    if (configChanged) {
      mountDrifted = true;
    } else {
      return {
        status: "tampered",
        reason: `expected volume mount "${expected.volumeName}" is missing`,
      };
    }
  }
  if (expected.initSqlHostPath !== undefined && !seenExpectedInitSql) {
    if (configChanged) {
      mountDrifted = true;
    } else {
      return {
        status: "tampered",
        reason: `expected initSql bind mount "${expected.initSqlHostPath}" is missing`,
      };
    }
  }

  if (configChanged || mountDrifted) {
    return { status: "config_drifted", running };
  }

  for (const containerPort of expected.expectedContainerPorts) {
    if (ports[`${containerPort}/tcp`] === undefined && ports[String(containerPort)] === undefined) {
      return {
        status: "tampered",
        reason: `expected container port ${containerPort}/tcp is not bound on 127.0.0.1`,
      };
    }
  }

  return { status: "valid", running, ports };
}

export interface InspectedVolume {
  readonly Name?: string;
  readonly Driver?: string;
  readonly Labels?: Record<string, string> | null;
  readonly Options?: Record<string, string> | null;
}

export function verifyVolumeForReuse(
  inspected: InspectedVolume,
  expected: OwnershipExpectation,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (!hasOwnedLabels(inspected.Labels, expected)) {
    return { ok: false, reason: "volume ownership labels do not match this project and daemon" };
  }
  if (inspected.Driver !== "local") {
    return { ok: false, reason: `volume driver "${inspected.Driver ?? ""}" is not "local"` };
  }
  const options = inspected.Options;
  if (options !== null && options !== undefined && Object.keys(options).length > 0) {
    return {
      ok: false,
      reason: `volume has external mount/device options: ${Object.keys(options).join(", ")}`,
    };
  }
  return { ok: true };
}

export interface InspectedNetwork {
  readonly Name?: string;
  readonly Driver?: string;
  readonly Labels?: Record<string, string> | null;
}

export function verifyNetworkForReuse(
  inspected: InspectedNetwork,
  expected: OwnershipExpectation,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (!hasOwnedLabels(inspected.Labels, expected)) {
    return { ok: false, reason: "network ownership labels do not match this project and daemon" };
  }
  if (inspected.Driver !== "bridge") {
    return { ok: false, reason: `network driver "${inspected.Driver ?? ""}" is not "bridge"` };
  }
  return { ok: true };
}

export interface SafeRunSpec {
  readonly containerName: string;
  readonly image: string;
  readonly networkName: string;
  readonly memoryLimit: string;
  readonly user?: string;
  readonly capAdd?: readonly string[];
  readonly labels: Readonly<Record<string, string>>;
  readonly ports: readonly { readonly hostPort: number; readonly containerPort: number }[];
  readonly volume?: { readonly name: string; readonly containerPath: string };
  readonly initSql?: { readonly hostPath: string; readonly containerPath: string };
  readonly env: Readonly<Record<string, string>>;
  readonly command?: readonly string[];
}

/**
 * Constructs hardened `docker run` arguments enforcing `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`,
 * `--pids-limit=256`, `127.0.0.1` loopback port binding, structured `--mount` arguments, `--` option termination
 * before the image reference, and zero privileged / host namespace / docker.sock flags.
 */
export function buildSafeDockerRunArgs(spec: SafeRunSpec): string[] {
  if (spec.image.startsWith("-") || /\s/.test(spec.image)) {
    throw new Error(`[services] unsafe Docker image reference "${spec.image}"`);
  }
  const args: string[] = [
    "run",
    "-d",
    "--name",
    spec.containerName,
    "--network",
    spec.networkName,
    "--security-opt=no-new-privileges:true",
    "--cap-drop=ALL",
    "--pids-limit=256",
    "--memory",
    spec.memoryLimit,
  ];
  for (const cap of spec.capAdd ?? []) {
    args.push("--cap-add", cap);
  }
  if (spec.user !== undefined) {
    if (spec.user.startsWith("-") || /\s/.test(spec.user) || spec.user.length === 0) {
      throw new Error(`[services] unsafe Docker user specification "${spec.user}"`);
    }
    args.push("--user", spec.user);
  }
  for (const [key, value] of Object.entries(spec.labels)) {
    args.push("--label", `${key}=${value}`);
  }
  for (const { hostPort, containerPort } of spec.ports) {
    args.push("-p", `127.0.0.1:${hostPort}:${containerPort}`);
  }
  if (spec.volume !== undefined) {
    if (hasUnsafeMountChars(spec.volume.name) || hasUnsafeMountChars(spec.volume.containerPath)) {
      throw new Error(`[services] unsafe Docker volume mount specification`);
    }
    args.push(
      "--mount",
      `type=volume,source=${spec.volume.name},target=${spec.volume.containerPath}`,
    );
  }
  if (spec.initSql !== undefined) {
    if (
      hasUnsafeMountChars(spec.initSql.hostPath) ||
      hasUnsafeMountChars(spec.initSql.containerPath)
    ) {
      throw new Error(`[services] unsafe Docker bind mount specification`);
    }
    args.push(
      "--mount",
      `type=bind,source=${spec.initSql.hostPath},target=${spec.initSql.containerPath},readonly`,
    );
  }
  for (const [key, value] of Object.entries(spec.env)) {
    args.push("-e", `${key}=${value}`);
  }
  // Terminate option parsing before IMAGE [COMMAND] [ARG...] so image/command cannot inject `docker run` flags.
  args.push("--", spec.image);
  if (spec.command !== undefined && spec.command.length > 0) {
    args.push(...spec.command);
  }
  return args;
}

export function buildPresetSpecs(
  services: ServicesConfig,
): Array<
  | { readonly name: "postgres"; readonly kind: "postgres"; readonly config: PostgresServiceConfig }
  | { readonly name: "redis"; readonly kind: "redis"; readonly config: RedisServiceConfig }
  | { readonly name: "rustfs"; readonly kind: "rustfs"; readonly config: RustfsServiceConfig }
  | { readonly name: string; readonly kind: "custom"; readonly config: CustomServiceConfig }
> {
  const list: Array<
    | {
        readonly name: "postgres";
        readonly kind: "postgres";
        readonly config: PostgresServiceConfig;
      }
    | { readonly name: "redis"; readonly kind: "redis"; readonly config: RedisServiceConfig }
    | { readonly name: "rustfs"; readonly kind: "rustfs"; readonly config: RustfsServiceConfig }
    | { readonly name: string; readonly kind: "custom"; readonly config: CustomServiceConfig }
  > = [];
  if (services.postgres !== undefined) {
    list.push({ name: "postgres", kind: "postgres", config: services.postgres });
  }
  if (services.redis !== undefined) {
    list.push({ name: "redis", kind: "redis", config: services.redis });
  }
  if (services.rustfs !== undefined) {
    list.push({ name: "rustfs", kind: "rustfs", config: services.rustfs });
  }
  if (services.custom !== undefined) {
    for (const [name, config] of Object.entries(services.custom).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      list.push({ name, kind: "custom", config });
    }
  }
  return list;
}

export const REDACTED_EXCESS_KEY = "<redacted-excess-key>";

/** Static compile-time allowlist of safe field names for `.takten/services.secrets.json` diagnostics. */
export const ALLOWED_SECRET_FIELD_NAMES: ReadonlySet<string> = new Set([
  "postgres",
  "redis",
  "rustfs",
  "password",
  "accessKey",
  "secretKey",
  "endpoint",
  "bucket",
  "region",
]);

/** Static compile-time allowlist of safe field names for `.takten/services.state.json` diagnostics. */
export const ALLOWED_STATE_FIELD_NAMES: ReadonlySet<string> = new Set([
  "version",
  "projectId",
  "projectRealPath",
  "daemonId",
  "approvedEndpoint",
  "updatedAt",
  "services",
  "name",
  "kind",
  "image",
  "containerName",
  "volumeName",
  "configHash",
  "ports",
  "envKeys",
  "postgres",
  "redis",
  "rustfs",
]);

function sanitizeSchemaPath(
  rawPath: readonly PropertyKey[],
  isUnexpectedKey: boolean,
  allowedFieldNames: ReadonlySet<string>,
): (string | number)[] {
  return rawPath.map((seg, index) => {
    if (isUnexpectedKey && index === rawPath.length - 1) {
      return REDACTED_EXCESS_KEY;
    }
    if (typeof seg === "number" && Number.isInteger(seg) && seg >= 0) {
      return seg;
    }
    if (typeof seg === "string" && allowedFieldNames.has(seg)) {
      return seg;
    }
    return REDACTED_EXCESS_KEY;
  });
}

/**
 * Walks an Effect `SchemaIssue.Issue` tree and extracts strictly redacted `{ path, code }` entries:
 * - Never reads `issue.input` or serializes raw input values;
 * - Keeps only non-negative integer array indices and statically allowlisted field names;
 * - Unconditionally replaces any unknown/excess property key (including all `UnexpectedKey` leaves)
 *   with `"<redacted-excess-key>"`.
 */
export function formatRedactedSecretSchemaIssues(
  issue: SchemaIssue.Issue,
  allowedFieldNames: ReadonlySet<string> = ALLOWED_SECRET_FIELD_NAMES,
): {
  readonly issues: readonly RedactedSchemaIssue[];
  readonly summary: string;
} {
  const out: RedactedSchemaIssue[] = [];

  const visit = (node: SchemaIssue.Issue, path: readonly PropertyKey[]): void => {
    switch (node._tag) {
      case "Pointer":
        visit(node.issue, [...path, ...node.path]);
        return;
      case "Composite":
        for (const child of node.issues) {
          visit(child, path);
        }
        return;
      case "AnyOf":
        if (node.issues.length === 0) {
          out.push({ path: sanitizeSchemaPath(path, false, allowedFieldNames), code: "AnyOf" });
        } else {
          for (const child of node.issues) {
            visit(child, path);
          }
        }
        return;
      case "Filter":
        visit(node.issue, path);
        return;
      case "Encoding":
        visit(node.issue, path);
        return;
      case "UnexpectedKey":
        out.push({
          path: sanitizeSchemaPath(path, true, allowedFieldNames),
          code: "UnexpectedKey",
        });
        return;
      case "InvalidType":
      case "InvalidValue":
      case "MissingKey":
      case "Forbidden":
      case "OneOf":
        out.push({
          path: sanitizeSchemaPath(path, false, allowedFieldNames),
          code: node._tag,
        });
        return;
    }
  };

  visit(issue, []);
  const summary = out.map((item) => `${JSON.stringify(item.path)} (${item.code})`).join("; ");
  return { issues: out, summary };
}

/** Strips generated secret values and inline URL credentials from logs and error text. */
export function redactSecrets(text: string, secretValues: readonly string[]): string {
  let out = text.replace(/:\/\/([^:@/\s]+):([^@/\s]+)@/g, "://$1:<redacted>@");
  for (const secret of secretValues) {
    if (secret.length >= 6) {
      out = out.replaceAll(secret, "<redacted>");
    }
  }
  return out;
}
