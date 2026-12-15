import { randomBytes } from "node:crypto";
import { lstat, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { logger } from "@takten/log";
import { ConfigProvider, Effect, Exit, Layer, Predicate, Result, Schema, Semaphore } from "effect";

import { assertPortFreeEffect } from "../effectServer";
import { acquireLeaseScoped } from "../lease";
import type { Project, ServicesConfig } from "../project";
import { dockerExec, DockerRunner, type LocalDockerInfo, resolveLocalDaemon } from "./docker";
import {
  CustomServicesDisabledError,
  type DevServicesError,
  DockerUnavailableError,
  ServiceNotConfiguredError,
  ServicesPortAllocationError,
  ServicesResetConfirmationError,
  ServicesSecurityError,
  ServicesStateError,
} from "./errors";
import { type ServiceProber, type ServiceProbeSpec, waitForServiceReady } from "./probes";
import {
  ALLOWED_SECRET_FIELD_NAMES,
  ALLOWED_STATE_FIELD_NAMES,
  allServicesConfigHash,
  buildPresetSpecs,
  buildSafeDockerRunArgs,
  containerNameFor,
  deriveCandidatePort,
  ensureEngineDirSafe,
  ensureServicesApproved,
  type ExpectedContainerSpec,
  formatRedactedSecretSchemaIssues,
  hasOwnedLabels,
  type InspectedContainer,
  type InspectedNetwork,
  type InspectedVolume,
  LABEL_CONFIG_HASH,
  LABEL_DAEMON_ID,
  LABEL_MANAGED,
  LABEL_PROJECT_DIR,
  LABEL_PROJECT_ID,
  LABEL_SERVICE,
  type OwnershipExpectation,
  pinnedImagesOf,
  POSTGRES_INIT_SQL_CONTAINER_PATH,
  postgresVolumeTarget,
  type ProjectServiceIdentity,
  redactSecrets,
  resolveProjectIdentity,
  serviceConfigHash,
  verifyContainerForReuse,
  verifyInitSqlFile,
  verifyNetworkForReuse,
  verifyVolumeForReuse,
  volumeNameFor,
  writeEngineFileAtomic,
  writeEngineSecretFileAtomic,
} from "./security";

const STATE_FILE_NAME = "services.state.json";
const SECRETS_FILE_NAME = "services.secrets.json";
const ENV_FILE_NAME = "services.env";
const LOCK_FILE_NAME = "services.lock";
const MAX_PORT_ATTEMPTS = 8;
const POSTGRES_MINIMAL_CAPS = ["CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE"] as const;
const RUSTFS_NON_ROOT_USER = "10001:10001";

const servicesLog = logger("services");
const projectSemaphores = new Map<string, Semaphore.Semaphore>();

function getProjectSemaphore(projectId: string): Semaphore.Semaphore {
  let sem = projectSemaphores.get(projectId);
  if (sem === undefined) {
    sem = Semaphore.makeUnsafe(1);
    projectSemaphores.set(projectId, sem);
  }
  return sem;
}

function withProjectServicesLock<A, E, R>(
  identity: ProjectServiceIdentity,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | ServicesSecurityError, R> {
  const sem = getProjectSemaphore(identity.projectId);
  return sem.withPermit(
    Effect.scoped(
      Effect.gen(function* () {
        const engineDir = yield* ensureEngineDirSafe(identity.projectRealPath);
        const lockPath = join(engineDir, LOCK_FILE_NAME);
        yield* acquireLeaseScoped(lockPath, { timeoutMs: 30_000 }).pipe(
          Effect.mapError(
            (leaseErr) =>
              new ServicesSecurityError({
                reason: "symlink-path",
                target: lockPath,
                details: leaseErr.problem,
                message: `[services] failed to acquire project services lock at "${lockPath}": ${leaseErr.problem}`,
              }),
          ),
        );
        return yield* effect;
      }),
    ),
  );
}

const nonEmptySecret = Schema.String.check(Schema.isMinLength(1));

const secretsFileSchema = Schema.Struct({
  postgres: Schema.optionalKey(Schema.Struct({ password: nonEmptySecret })),
  redis: Schema.optionalKey(Schema.Struct({ password: nonEmptySecret })),
  rustfs: Schema.optionalKey(
    Schema.Struct({
      accessKey: nonEmptySecret,
      secretKey: nonEmptySecret,
    }),
  ),
});

type PersistedSecrets = typeof secretsFileSchema.Type;

const stateServiceEntrySchema = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(["postgres", "redis", "rustfs", "custom"]),
  image: Schema.String,
  containerName: Schema.String,
  volumeName: Schema.optionalKey(Schema.String),
  configHash: Schema.String,
  ports: Schema.Record(Schema.String, Schema.Int),
  envKeys: Schema.Array(Schema.String),
});

const servicesStateFileSchema = Schema.Struct({
  version: Schema.Literal(1),
  projectId: Schema.String,
  projectRealPath: Schema.String,
  daemonId: Schema.String,
  approvedEndpoint: Schema.String,
  updatedAt: Schema.String,
  services: Schema.Record(Schema.String, stateServiceEntrySchema),
});

export type ServicesStateEntry = (typeof stateServiceEntrySchema)["Type"];
export type ServicesStateFile = (typeof servicesStateFileSchema)["Type"];

/** Returns true when `takten.json` declares at least one local development service. */
export function hasConfiguredServices(services: ServicesConfig | undefined): boolean {
  if (services === undefined) return false;
  if (services.postgres !== undefined) return true;
  if (services.redis !== undefined) return true;
  if (services.rustfs !== undefined) return true;
  return services.custom !== undefined && Object.keys(services.custom).length > 0;
}

/** Lists configured service names in deterministic order. */
export function listConfiguredServiceNames(services: ServicesConfig | undefined): string[] {
  if (services === undefined) return [];
  return buildPresetSpecs(services).map((entry) => entry.name);
}

/**
 * Checks whether `<projectRealPath>/.takten/` holds any local service artifact without calling Docker.
 * Allows `status`/`down`/`reset` to clean up previously started services after `services` is removed
 * from `takten.json`, while preserving zero-Docker silence for projects that never used services.
 */
function hasLocalServiceArtifacts(
  projectRealPath: string,
): Effect.Effect<boolean, ServicesSecurityError> {
  return Effect.tryPromise({
    try: async () => {
      const engineDir = join(projectRealPath, ".takten");
      try {
        const dirInfo = await lstat(engineDir);
        if (dirInfo.isSymbolicLink()) {
          throw new ServicesSecurityError({
            reason: "symlink-path",
            target: engineDir,
            details: ".takten is a symbolic link",
            message: `[services] refusing to inspect symlinked ".takten" directory`,
          });
        }
        if (!dirInfo.isDirectory()) return false;
      } catch (error) {
        if (error instanceof ServicesSecurityError) throw error;
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }

      for (const fileName of [STATE_FILE_NAME, SECRETS_FILE_NAME, ENV_FILE_NAME]) {
        try {
          await lstat(join(engineDir, fileName));
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      return false;
    },
    catch: (error) =>
      error instanceof ServicesSecurityError
        ? error
        : new ServicesSecurityError({
            reason: "not-regular-file",
            target: join(projectRealPath, ".takten"),
            details: error instanceof Error ? error.message : String(error),
            message: `[services] failed to inspect .takten directory: ${error instanceof Error ? error.message : String(error)}`,
          }),
  });
}

function readEngineFileSafe(
  projectRealPath: string,
  fileName: string,
): Effect.Effect<string | undefined, ServicesSecurityError> {
  return Effect.tryPromise({
    try: async () => {
      const engineDir = join(projectRealPath, ".takten");
      try {
        const dirInfo = await lstat(engineDir);
        if (dirInfo.isSymbolicLink()) {
          throw new ServicesSecurityError({
            reason: "symlink-path",
            target: engineDir,
            details: ".takten is a symbolic link",
            message: `[services] refusing to read through symlinked ".takten" directory`,
          });
        }
      } catch (error) {
        if (error instanceof ServicesSecurityError) throw error;
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }

      const filePath = join(engineDir, fileName);
      try {
        const fileInfo = await lstat(filePath);
        if (fileInfo.isSymbolicLink()) {
          throw new ServicesSecurityError({
            reason: "symlink-path",
            target: filePath,
            details: `${fileName} is a symbolic link`,
            message: `[services] refusing to read symlink "${filePath}"`,
          });
        }
        if (!fileInfo.isFile()) {
          throw new ServicesSecurityError({
            reason: "not-regular-file",
            target: filePath,
            details: `${fileName} is not a regular file`,
            message: `[services] "${filePath}" is not a regular file`,
          });
        }
        return await readFile(filePath, "utf8");
      } catch (error) {
        if (error instanceof ServicesSecurityError) throw error;
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    catch: (error) =>
      error instanceof ServicesSecurityError
        ? error
        : new ServicesSecurityError({
            reason: "not-regular-file",
            target: join(projectRealPath, ".takten", fileName),
            details: error instanceof Error ? error.message : String(error),
            message: `[services] failed to read "${fileName}": ${error instanceof Error ? error.message : String(error)}`,
          }),
  });
}

function removeEngineFileSafe(projectRealPath: string, fileName: string): Effect.Effect<void> {
  return Effect.promise(async () => {
    const filePath = join(projectRealPath, ".takten", fileName);
    try {
      const info = await lstat(filePath);
      if (!info.isSymbolicLink()) {
        await unlink(filePath);
      }
    } catch {
      // Missing or already removed.
    }
  });
}

const LEGACY_MINIO_MIGRATION_DETAIL =
  'legacy "minio" service preset has been removed and replaced by "rustfs"; stop and remove legacy MinIO containers, migrate S3 data to RustFS, update takten.json to "services.rustfs", and reset legacy state/volumes with "takten services reset --volume --yes"';

const STRICT_SECRET_PARSE_OPTIONS = {
  errors: "all",
  onExcessProperty: "error",
  reportInput: false,
} as const;

function parseJsonStrict(raw: string, relFile: string): Effect.Effect<unknown, ServicesStateError> {
  try {
    return Effect.succeed(JSON.parse(raw));
  } catch {
    // Never include SyntaxError.message: JS engines can echo raw input tokens that contain secrets.
    return Effect.fail(
      new ServicesStateError({
        reason: "corrupt-file",
        file: relFile,
        detail: "invalid JSON syntax",
        message: `[services] "${relFile}" is corrupt: invalid JSON syntax`,
      }),
    );
  }
}

function readSecrets(
  projectRealPath: string,
): Effect.Effect<PersistedSecrets, ServicesSecurityError | ServicesStateError> {
  return Effect.gen(function* () {
    const raw = yield* readEngineFileSafe(projectRealPath, SECRETS_FILE_NAME);
    if (raw === undefined) return {};
    const relFile = `.takten/${SECRETS_FILE_NAME}`;
    const parsed = yield* parseJsonStrict(raw, relFile);

    if (Predicate.isObject(parsed) && Object.hasOwn(parsed, "minio")) {
      return yield* new ServicesStateError({
        reason: "removed-service",
        file: relFile,
        detail: LEGACY_MINIO_MIGRATION_DETAIL,
        issues: [{ path: ["minio"], code: "removed-service" }],
        message: `[services] "${relFile}" references removed service ["minio"]: ${LEGACY_MINIO_MIGRATION_DETAIL}`,
      });
    }

    const result = Schema.decodeUnknownResult(secretsFileSchema)(
      parsed,
      STRICT_SECRET_PARSE_OPTIONS,
    );
    if (Result.isFailure(result)) {
      const { issues, summary } = formatRedactedSecretSchemaIssues(
        result.failure.issue,
        ALLOWED_SECRET_FIELD_NAMES,
      );
      return yield* new ServicesStateError({
        reason: "invalid-schema",
        file: relFile,
        detail: summary,
        issues: [...issues],
        message: `[services] "${relFile}" failed strict schema validation: ${summary}`,
      });
    }

    const decoded = result.success;
    return {
      ...(decoded.postgres !== undefined
        ? { postgres: { password: decoded.postgres.password } }
        : {}),
      ...(decoded.redis !== undefined ? { redis: { password: decoded.redis.password } } : {}),
      ...(decoded.rustfs !== undefined
        ? {
            rustfs: {
              accessKey: decoded.rustfs.accessKey,
              secretKey: decoded.rustfs.secretKey,
            },
          }
        : {}),
    };
  });
}

function hasLegacyMinioState(parsed: unknown): boolean {
  if (!Predicate.isObject(parsed)) return false;
  const services = parsed.services;
  if (!Predicate.isObject(services)) return false;
  if (Object.hasOwn(services, "minio")) return true;
  for (const entry of Object.values(services)) {
    if (Predicate.isObject(entry) && entry.kind === "minio") {
      return true;
    }
  }
  return false;
}

function readState(
  projectRealPath: string,
): Effect.Effect<ServicesStateFile | undefined, ServicesSecurityError | ServicesStateError> {
  return Effect.gen(function* () {
    const raw = yield* readEngineFileSafe(projectRealPath, STATE_FILE_NAME);
    if (raw === undefined) return undefined;
    const relFile = `.takten/${STATE_FILE_NAME}`;
    const parsed = yield* parseJsonStrict(raw, relFile);

    if (hasLegacyMinioState(parsed)) {
      return yield* new ServicesStateError({
        reason: "removed-service",
        file: relFile,
        detail: LEGACY_MINIO_MIGRATION_DETAIL,
        issues: [{ path: ["services", "minio"], code: "removed-service" }],
        message: `[services] "${relFile}" references removed service ["services","minio"]: ${LEGACY_MINIO_MIGRATION_DETAIL}`,
      });
    }

    const result = Schema.decodeUnknownResult(servicesStateFileSchema)(
      parsed,
      STRICT_SECRET_PARSE_OPTIONS,
    );
    if (Result.isFailure(result)) {
      const { issues, summary } = formatRedactedSecretSchemaIssues(
        result.failure.issue,
        ALLOWED_STATE_FIELD_NAMES,
      );
      return yield* new ServicesStateError({
        reason: "invalid-schema",
        file: relFile,
        detail: summary,
        issues: [...issues],
        message: `[services] "${relFile}" failed strict schema validation: ${summary}`,
      });
    }

    return result.success;
  });
}

function generateSecretToken(bytes = 24): string {
  return randomBytes(bytes).toString("base64url");
}

function ensureSecretsForServices(
  services: ServicesConfig,
  existing: PersistedSecrets,
): PersistedSecrets {
  return {
    ...existing,
    ...(services.postgres !== undefined && existing.postgres === undefined
      ? { postgres: { password: generateSecretToken(24) } }
      : {}),
    ...(services.redis !== undefined && existing.redis === undefined
      ? { redis: { password: generateSecretToken(24) } }
      : {}),
    ...(services.rustfs !== undefined && existing.rustfs === undefined
      ? {
          rustfs: {
            accessKey: `takten_${randomBytes(8).toString("hex")}`,
            secretKey: generateSecretToken(24),
          },
        }
      : {}),
  };
}

function collectSecretValues(secrets: PersistedSecrets): string[] {
  const values: string[] = [];
  if (secrets.postgres?.password) values.push(secrets.postgres.password);
  if (secrets.redis?.password) values.push(secrets.redis.password);
  if (secrets.rustfs?.accessKey) values.push(secrets.rustfs.accessKey);
  if (secrets.rustfs?.secretKey) values.push(secrets.rustfs.secretKey);
  return values;
}

interface PortSpec {
  readonly key: string;
  readonly containerPort: number;
}

function portSpecsOf(entry: ReturnType<typeof buildPresetSpecs>[number]): readonly PortSpec[] {
  switch (entry.kind) {
    case "postgres":
      return [{ key: "pg", containerPort: 5432 }];
    case "redis":
      return [{ key: "redis", containerPort: 6379 }];
    case "rustfs":
      return [
        { key: "api", containerPort: 9000 },
        { key: "console", containerPort: 9001 },
      ];
    case "custom":
      return Object.entries(entry.config.ports)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, containerPort]) => ({ key, containerPort }));
  }
}

function expandCustomInjectValue(
  template: string,
  ports: Readonly<Record<string, number>>,
): string {
  let out = template.replaceAll("{{HOST}}", "127.0.0.1");
  for (const [key, port] of Object.entries(ports)) {
    const upperKey = key.toUpperCase().replace(/[^A-Z0-9]/g, "_");
    out = out.replaceAll(`{{PORT_${upperKey}}}`, String(port));
    out = out.replaceAll(`{{PORT_${key}}}`, String(port));
  }
  return out;
}

function computeServiceEnv(
  entry: ReturnType<typeof buildPresetSpecs>[number],
  ports: Readonly<Record<string, number>>,
  secrets: PersistedSecrets,
): Record<string, string> {
  switch (entry.kind) {
    case "postgres": {
      const password = secrets.postgres?.password ?? "";
      const port = ports.pg;
      if (port === undefined) return {};
      return {
        DATABASE_URL: `postgres://${encodeURIComponent(entry.config.user)}:${encodeURIComponent(password)}@127.0.0.1:${port}/${encodeURIComponent(entry.config.database)}`,
      };
    }
    case "redis": {
      const password = secrets.redis?.password ?? "";
      const port = ports.redis;
      if (port === undefined) return {};
      return {
        REDIS_URL: `redis://:${encodeURIComponent(password)}@127.0.0.1:${port}`,
      };
    }
    case "rustfs": {
      const apiPort = ports.api;
      if (apiPort === undefined || secrets.rustfs === undefined) return {};
      const out: Record<string, string> = {
        S3_ENDPOINT: `http://127.0.0.1:${apiPort}`,
        S3_REGION: "us-east-1",
        S3_ACCESS_KEY: secrets.rustfs.accessKey,
        S3_SECRET_KEY: secrets.rustfs.secretKey,
        S3_FORCE_PATH_STYLE: "true",
      };
      if (entry.config.buckets.length > 0) {
        out.S3_BUCKETS = entry.config.buckets.join(",");
      }
      return out;
    }
    case "custom": {
      const out: Record<string, string> = {};
      for (const [key, template] of Object.entries(entry.config.injectEnv)) {
        out[key] = expandCustomInjectValue(template, ports);
      }
      return out;
    }
  }
}

function envKeysOf(entry: ReturnType<typeof buildPresetSpecs>[number]): string[] {
  switch (entry.kind) {
    case "postgres":
      return ["DATABASE_URL"];
    case "redis":
      return ["REDIS_URL"];
    case "rustfs":
      return entry.config.buckets.length > 0
        ? [
            "S3_ENDPOINT",
            "S3_REGION",
            "S3_ACCESS_KEY",
            "S3_SECRET_KEY",
            "S3_FORCE_PATH_STYLE",
            "S3_BUCKETS",
          ]
        : ["S3_ENDPOINT", "S3_REGION", "S3_ACCESS_KEY", "S3_SECRET_KEY", "S3_FORCE_PATH_STYLE"];
    case "custom":
      return Object.keys(entry.config.injectEnv).sort();
  }
}

function formatEnvFile(envRecord: Readonly<Record<string, string>>): string {
  const lines = Object.entries(envRecord)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`);
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

function isBindConflict(stderr: string): boolean {
  const lower = stderr.toLowerCase();
  return (
    lower.includes("port is already allocated") ||
    lower.includes("address already in use") ||
    lower.includes("failed to bind host port") ||
    lower.includes("bind:")
  );
}

function inspectContainer(
  approvedEndpoint: string,
  containerName: string,
): Effect.Effect<InspectedContainer | undefined, DockerUnavailableError, DockerRunner> {
  return Effect.gen(function* () {
    const res = yield* dockerExec(approvedEndpoint, [
      "inspect",
      "--type",
      "container",
      containerName,
    ]);
    if (res.exitCode !== 0) {
      const lower = res.stderr.toLowerCase();
      if (lower.includes("no such") || lower.includes("not found")) {
        return undefined;
      }
      return yield* new DockerUnavailableError({
        reason: "command-failed",
        endpoint: approvedEndpoint,
        guidance: "Verify local Docker daemon health and retry.",
        stderr: res.stderr.trim(),
        message: `[services] docker inspect failed for container "${containerName}": ${res.stderr.trim()}`,
      });
    }
    try {
      const parsed = JSON.parse(res.stdout);
      return Array.isArray(parsed)
        ? (parsed[0] as InspectedContainer)
        : (parsed as InspectedContainer);
    } catch {
      return undefined;
    }
  });
}

function inspectVolume(
  approvedEndpoint: string,
  volumeName: string,
): Effect.Effect<InspectedVolume | undefined, DockerUnavailableError, DockerRunner> {
  return Effect.gen(function* () {
    const res = yield* dockerExec(approvedEndpoint, ["volume", "inspect", volumeName]);
    if (res.exitCode !== 0) {
      const lower = res.stderr.toLowerCase();
      if (lower.includes("no such") || lower.includes("not found")) {
        return undefined;
      }
      return yield* new DockerUnavailableError({
        reason: "command-failed",
        endpoint: approvedEndpoint,
        guidance: "Verify local Docker daemon health and retry.",
        stderr: res.stderr.trim(),
        message: `[services] docker volume inspect failed for "${volumeName}": ${res.stderr.trim()}`,
      });
    }
    try {
      const parsed = JSON.parse(res.stdout);
      return Array.isArray(parsed) ? (parsed[0] as InspectedVolume) : (parsed as InspectedVolume);
    } catch {
      return undefined;
    }
  });
}

function inspectNetwork(
  approvedEndpoint: string,
  networkName: string,
): Effect.Effect<InspectedNetwork | undefined, DockerUnavailableError, DockerRunner> {
  return Effect.gen(function* () {
    const res = yield* dockerExec(approvedEndpoint, ["network", "inspect", networkName]);
    if (res.exitCode !== 0) {
      const lower = res.stderr.toLowerCase();
      if (lower.includes("no such") || lower.includes("not found")) {
        return undefined;
      }
      return yield* new DockerUnavailableError({
        reason: "command-failed",
        endpoint: approvedEndpoint,
        guidance: "Verify local Docker daemon health and retry.",
        stderr: res.stderr.trim(),
        message: `[services] docker network inspect failed for "${networkName}": ${res.stderr.trim()}`,
      });
    }
    try {
      const parsed = JSON.parse(res.stdout);
      return Array.isArray(parsed) ? (parsed[0] as InspectedNetwork) : (parsed as InspectedNetwork);
    } catch {
      return undefined;
    }
  });
}

interface DiscoveredOwnedContainer {
  readonly name: string;
  readonly service: string;
  readonly inspected: InspectedContainer;
}

interface DiscoveredOwnedVolume {
  readonly name: string;
  readonly service: string;
  readonly inspected: InspectedVolume;
}

/** Lists all Docker containers verified by full project + daemon ownership labels. */
function listOwnedProjectContainers(
  identity: ProjectServiceIdentity,
  daemon: LocalDockerInfo,
): Effect.Effect<readonly DiscoveredOwnedContainer[], DockerUnavailableError, DockerRunner> {
  return Effect.gen(function* () {
    const res = yield* dockerExec(daemon.approvedEndpoint, [
      "ps",
      "-a",
      "--filter",
      `label=${LABEL_PROJECT_ID}=${identity.projectId}`,
      "--format",
      "{{.Names}}",
    ]);
    if (res.exitCode !== 0) return [];
    const names = res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const owned: DiscoveredOwnedContainer[] = [];
    for (const name of names) {
      const inspected = yield* inspectContainer(daemon.approvedEndpoint, name);
      if (inspected === undefined) continue;
      const labels = inspected.Config?.Labels;
      if (
        !hasOwnedLabels(labels, {
          projectId: identity.projectId,
          projectDir: identity.projectRealPath,
          daemonId: daemon.daemonId,
        })
      ) {
        continue;
      }
      const service = labels?.[LABEL_SERVICE];
      if (service !== undefined && service.length > 0) {
        owned.push({ name, service, inspected });
      }
    }
    return owned;
  });
}

/** Lists all local Docker volumes verified by full project + daemon ownership labels. */
function listOwnedProjectVolumes(
  identity: ProjectServiceIdentity,
  daemon: LocalDockerInfo,
): Effect.Effect<readonly DiscoveredOwnedVolume[], DockerUnavailableError, DockerRunner> {
  return Effect.gen(function* () {
    const res = yield* dockerExec(daemon.approvedEndpoint, [
      "volume",
      "ls",
      "--filter",
      `label=${LABEL_PROJECT_ID}=${identity.projectId}`,
      "--format",
      "{{.Name}}",
    ]);
    if (res.exitCode !== 0) return [];
    const names = res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const owned: DiscoveredOwnedVolume[] = [];
    for (const name of names) {
      const inspected = yield* inspectVolume(daemon.approvedEndpoint, name);
      if (inspected === undefined) continue;
      const labels = inspected.Labels;
      if (
        !hasOwnedLabels(labels, {
          projectId: identity.projectId,
          projectDir: identity.projectRealPath,
          daemonId: daemon.daemonId,
        })
      ) {
        continue;
      }
      const service = labels?.[LABEL_SERVICE];
      if (service !== undefined && service.length > 0) {
        owned.push({ name, service, inspected });
      }
    }
    return owned;
  });
}

function ownershipLabels(
  identity: ProjectServiceIdentity,
  daemon: LocalDockerInfo,
  extra?: { readonly service?: string; readonly configHash?: string },
): Record<string, string> {
  const labels: Record<string, string> = {
    [LABEL_MANAGED]: "true",
    [LABEL_PROJECT_ID]: identity.projectId,
    [LABEL_PROJECT_DIR]: identity.projectRealPath,
    [LABEL_DAEMON_ID]: daemon.daemonId,
  };
  if (extra?.service !== undefined) labels[LABEL_SERVICE] = extra.service;
  if (extra?.configHash !== undefined) labels[LABEL_CONFIG_HASH] = extra.configHash;
  return labels;
}

/** Ensures the project bridge network exists and is owned; returns `true` when newly created. */
function ensureOwnedNetwork(
  identity: ProjectServiceIdentity,
  daemon: LocalDockerInfo,
): Effect.Effect<boolean, DockerUnavailableError | ServicesSecurityError, DockerRunner> {
  return Effect.gen(function* () {
    const existing = yield* inspectNetwork(daemon.approvedEndpoint, identity.networkName);
    const ownership: OwnershipExpectation = {
      projectId: identity.projectId,
      projectDir: identity.projectRealPath,
      daemonId: daemon.daemonId,
    };
    if (existing !== undefined) {
      const check = verifyNetworkForReuse(existing, ownership);
      if (!check.ok) {
        return yield* new ServicesSecurityError({
          reason: "tampered-resource",
          target: identity.networkName,
          details: check.reason,
          message: `[services] refusing to reuse Docker network "${identity.networkName}": ${check.reason}`,
        });
      }
      return false;
    }
    const labels = ownershipLabels(identity, daemon);
    const args = ["network", "create", "--driver", "bridge"];
    for (const [k, v] of Object.entries(labels)) {
      args.push("--label", `${k}=${v}`);
    }
    args.push(identity.networkName);
    const created = yield* dockerExec(daemon.approvedEndpoint, args);
    if (created.exitCode !== 0) {
      return yield* new DockerUnavailableError({
        reason: "command-failed",
        endpoint: daemon.approvedEndpoint,
        guidance: "Verify local Docker networking and retry.",
        stderr: created.stderr.trim(),
        message: `[services] failed to create Docker network "${identity.networkName}": ${created.stderr.trim()}`,
      });
    }
    return true;
  });
}

function ensureOwnedVolume(
  identity: ProjectServiceIdentity,
  daemon: LocalDockerInfo,
  serviceName: string,
  volumeName: string,
): Effect.Effect<void, DockerUnavailableError | ServicesSecurityError, DockerRunner> {
  return Effect.gen(function* () {
    const existing = yield* inspectVolume(daemon.approvedEndpoint, volumeName);
    const ownership: OwnershipExpectation = {
      projectId: identity.projectId,
      projectDir: identity.projectRealPath,
      daemonId: daemon.daemonId,
      service: serviceName,
    };
    if (existing !== undefined) {
      const check = verifyVolumeForReuse(existing, ownership);
      if (!check.ok) {
        return yield* new ServicesSecurityError({
          reason: "tampered-resource",
          target: volumeName,
          details: check.reason,
          message: `[services] refusing to reuse Docker volume "${volumeName}": ${check.reason}`,
        });
      }
      return;
    }
    const labels = ownershipLabels(identity, daemon, { service: serviceName });
    const args = ["volume", "create", "--driver", "local"];
    for (const [k, v] of Object.entries(labels)) {
      args.push("--label", `${k}=${v}`);
    }
    args.push(volumeName);
    const created = yield* dockerExec(daemon.approvedEndpoint, args);
    if (created.exitCode !== 0) {
      return yield* new DockerUnavailableError({
        reason: "command-failed",
        endpoint: daemon.approvedEndpoint,
        guidance: "Verify local Docker storage driver and retry.",
        stderr: created.stderr.trim(),
        message: `[services] failed to create Docker volume "${volumeName}": ${created.stderr.trim()}`,
      });
    }
  });
}

function extractMappedPorts(
  portSpecs: readonly PortSpec[],
  inspectedPorts: Readonly<Record<string, number>>,
): Record<string, number> | undefined {
  const mapped: Record<string, number> = {};
  for (const { key, containerPort } of portSpecs) {
    const found = inspectedPorts[`${containerPort}/tcp`] ?? inspectedPorts[String(containerPort)];
    if (found === undefined) return undefined;
    mapped[key] = found;
  }
  return mapped;
}

function buildProbeSpec(
  entry: ReturnType<typeof buildPresetSpecs>[number],
  containerName: string,
  approvedEndpoint: string,
  ports: Readonly<Record<string, number>>,
  secrets: PersistedSecrets,
): ServiceProbeSpec {
  switch (entry.kind) {
    case "postgres": {
      const hostPort = ports.pg!;
      const password = secrets.postgres!.password;
      const databaseUrl = `postgres://${encodeURIComponent(entry.config.user)}:${encodeURIComponent(password)}@127.0.0.1:${hostPort}/${encodeURIComponent(entry.config.database)}`;
      return {
        kind: "postgres",
        service: entry.name,
        approvedEndpoint,
        containerName,
        hostPort,
        user: entry.config.user,
        database: entry.config.database,
        databaseUrl,
      };
    }
    case "redis":
      return {
        kind: "redis",
        service: entry.name,
        hostPort: ports.redis!,
        password: secrets.redis!.password,
      };
    case "rustfs":
      return {
        kind: "rustfs",
        service: entry.name,
        hostPort: ports.api!,
        accessKey: secrets.rustfs!.accessKey,
        secretKey: secrets.rustfs!.secretKey,
        buckets: entry.config.buckets,
      };
    case "custom": {
      const firstPort = Object.values(ports)[0] ?? 0;
      const probePort =
        entry.config.probe.kind === "exec"
          ? firstPort
          : (ports[entry.config.probe.portKey] ?? firstPort);
      return {
        kind: "custom",
        service: entry.name,
        approvedEndpoint,
        containerName,
        hostPort: probePort,
        probe: entry.config.probe,
      };
    }
  }
}

interface ContainerRuntimeSpec {
  readonly image: string;
  readonly memoryLimit: string;
  readonly user?: string;
  readonly capAdd?: readonly string[];
  readonly volumePath?: string;
  readonly env: Readonly<Record<string, string>>;
  readonly command?: readonly string[];
}

function buildContainerEnvAndCommand(
  entry: ReturnType<typeof buildPresetSpecs>[number],
  secrets?: PersistedSecrets,
): ContainerRuntimeSpec {
  switch (entry.kind) {
    case "postgres":
      return {
        image: `postgres:${entry.config.version}`,
        memoryLimit: entry.config.memoryLimit,
        capAdd: POSTGRES_MINIMAL_CAPS,
        volumePath: postgresVolumeTarget(entry.config.version),
        env: {
          POSTGRES_USER: entry.config.user,
          POSTGRES_DB: entry.config.database,
          POSTGRES_PASSWORD: secrets?.postgres?.password ?? "",
        },
      };
    case "redis":
      return {
        image: `redis:${entry.config.version}`,
        memoryLimit: entry.config.memoryLimit,
        volumePath: "/data",
        env: {
          REDIS_PASSWORD: secrets?.redis?.password ?? "",
        },
        command: ["sh", "-c", 'exec redis-server --appendonly yes --requirepass "$REDIS_PASSWORD"'],
      };
    case "rustfs":
      return {
        image: `rustfs/rustfs:${entry.config.version}`,
        memoryLimit: entry.config.memoryLimit,
        user: RUSTFS_NON_ROOT_USER,
        volumePath: "/data",
        env: {
          RUSTFS_ACCESS_KEY: secrets?.rustfs?.accessKey ?? "",
          RUSTFS_SECRET_KEY: secrets?.rustfs?.secretKey ?? "",
          RUSTFS_ADDRESS: ":9000",
          RUSTFS_CONSOLE_ENABLE: "true",
          RUSTFS_CONSOLE_ADDRESS: ":9001",
          RUSTFS_VOLUMES: "/data",
        },
        command: ["/data"],
      };
    case "custom":
      return {
        image: entry.config.image,
        memoryLimit: entry.config.memoryLimit,
        ...(entry.config.volumePath !== undefined ? { volumePath: entry.config.volumePath } : {}),
        env: entry.config.env,
        ...(entry.config.command !== undefined ? { command: entry.config.command } : {}),
      };
  }
}

function expectedContainerSpecFor(params: {
  readonly entry: ReturnType<typeof buildPresetSpecs>[number];
  readonly identity: ProjectServiceIdentity;
  readonly daemon: LocalDockerInfo;
  readonly runtimeSpec: ContainerRuntimeSpec;
  readonly cfgHash: string;
  readonly portSpecs: readonly PortSpec[];
  readonly verifiedInitSqlPath?: string;
}): ExpectedContainerSpec {
  const { entry, identity, daemon, runtimeSpec, cfgHash, portSpecs, verifiedInitSqlPath } = params;
  const containerName = containerNameFor(identity, entry.name);
  const volumeName =
    runtimeSpec.volumePath !== undefined ? volumeNameFor(identity, entry.name) : undefined;
  return {
    containerName,
    image: runtimeSpec.image,
    networkName: identity.networkName,
    projectRealPath: identity.projectRealPath,
    expectedCapAdd: runtimeSpec.capAdd ?? [],
    ...(runtimeSpec.user !== undefined ? { expectedUser: runtimeSpec.user } : {}),
    expectedContainerPorts: portSpecs.map((p) => p.containerPort),
    ...(volumeName !== undefined && runtimeSpec.volumePath !== undefined
      ? { volumeName, volumeDestination: runtimeSpec.volumePath }
      : {}),
    ...(entry.kind === "postgres" && verifiedInitSqlPath !== undefined
      ? {
          initSqlHostPath: verifiedInitSqlPath,
          initSqlContainerPath: POSTGRES_INIT_SQL_CONTAINER_PATH,
        }
      : {}),
    ownership: {
      projectId: identity.projectId,
      projectDir: identity.projectRealPath,
      daemonId: daemon.daemonId,
      service: entry.name,
    },
    configHash: cfgHash,
  };
}

function removeNetworkIfUnused(
  identity: ProjectServiceIdentity,
  daemon: LocalDockerInfo,
): Effect.Effect<boolean, DockerUnavailableError | ServicesSecurityError, DockerRunner> {
  return Effect.gen(function* () {
    const ps = yield* dockerExec(daemon.approvedEndpoint, [
      "ps",
      "-a",
      "--filter",
      `label=${LABEL_PROJECT_ID}=${identity.projectId}`,
      "--format",
      "{{.Names}}",
    ]);
    if (ps.exitCode === 0 && ps.stdout.trim().length > 0) {
      return false;
    }
    const existingNet = yield* inspectNetwork(daemon.approvedEndpoint, identity.networkName);
    if (existingNet === undefined) return false;
    const netCheck = verifyNetworkForReuse(existingNet, {
      projectId: identity.projectId,
      projectDir: identity.projectRealPath,
      daemonId: daemon.daemonId,
    });
    if (!netCheck.ok) {
      return yield* new ServicesSecurityError({
        reason: "tampered-resource",
        target: identity.networkName,
        details: netCheck.reason,
        message: `[services] refusing to remove unowned Docker network "${identity.networkName}": ${netCheck.reason}`,
      });
    }
    const rmRes = yield* dockerExec(daemon.approvedEndpoint, [
      "network",
      "rm",
      identity.networkName,
    ]);
    return rmRes.exitCode === 0;
  });
}

/**
 * Atomically publishes `.takten/services.env` (via Git + `0o600` guard) and `.takten/services.state.json`
 * from the exact same remaining active service set, or removes both when none remain.
 */
function publishRemainingStateAndEnv(
  identity: ProjectServiceIdentity,
  existingState: ServicesStateFile | undefined,
  remainingServices: Readonly<Record<string, ServicesStateEntry>>,
  allSpecs: ReturnType<typeof buildPresetSpecs>,
  secrets: PersistedSecrets,
): Effect.Effect<void, ServicesSecurityError> {
  return Effect.gen(function* () {
    if (Object.keys(remainingServices).length === 0) {
      yield* removeEngineFileSafe(identity.projectRealPath, STATE_FILE_NAME);
      yield* removeEngineFileSafe(identity.projectRealPath, ENV_FILE_NAME);
      return;
    }
    if (existingState === undefined) return;
    const devEnv: Record<string, string> = {};
    for (const entry of allSpecs) {
      const stateEntry = remainingServices[entry.name];
      if (stateEntry !== undefined) {
        Object.assign(devEnv, computeServiceEnv(entry, stateEntry.ports, secrets));
      }
    }
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const previousEnv = yield* readEngineFileSafe(identity.projectRealPath, ENV_FILE_NAME);
        yield* writeEngineSecretFileAtomic(
          identity.projectRealPath,
          ENV_FILE_NAME,
          formatEnvFile(devEnv),
        );
        yield* writeEngineFileAtomic(
          identity.projectRealPath,
          STATE_FILE_NAME,
          `${JSON.stringify(
            {
              ...existingState,
              updatedAt: new Date().toISOString(),
              services: remainingServices,
            },
            null,
            2,
          )}\n`,
          0o644,
        ).pipe(
          Effect.onExit((exit) =>
            Exit.isSuccess(exit)
              ? Effect.void
              : previousEnv === undefined
                ? removeEngineFileSafe(identity.projectRealPath, ENV_FILE_NAME)
                : writeEngineSecretFileAtomic(
                    identity.projectRealPath,
                    ENV_FILE_NAME,
                    previousEnv,
                  ).pipe(
                    Effect.catch((err) => {
                      servicesLog.warn("rollback failed to restore {file}: {error}", {
                        file: ENV_FILE_NAME,
                        error: err.message,
                      });
                      return Effect.void;
                    }),
                  ),
          ),
        );
      }),
    );
  });
}

export interface ServicesUpOptions {
  readonly service?: string;
  readonly approve?: boolean;
  readonly allowCustomServices?: boolean;
  readonly approvalFile?: string;
  readonly probeTimeoutMs?: number;
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
}

export interface ServicesUpServiceSummary {
  readonly name: string;
  readonly kind: "postgres" | "redis" | "rustfs" | "custom";
  readonly image: string;
  readonly containerName: string;
  readonly volumeName?: string;
  readonly ports: Readonly<Record<string, number>>;
  readonly envKeys: readonly string[];
  readonly action: "reused" | "started" | "created" | "recreated";
}

export interface ServicesUpReport {
  readonly configured: boolean;
  readonly projectId?: string;
  readonly daemonId?: string;
  readonly approvedEndpoint?: string;
  readonly services: readonly ServicesUpServiceSummary[];
  /** Keys from `hostEnv` / `process.env` that override local dev service values (names only, never values). */
  readonly overriddenEnvKeys: readonly string[];
  readonly stateFile?: string;
  readonly envFile?: string;
}

/**
 * Starts declared local development services with explicit approval, local-daemon enforcement,
 * credential-first atomic persistence, deterministic port allocation with bind-conflict retry,
 * real host-port & credential readiness probes, and interrupt/defect-safe container rollback.
 *
 * Projects with no configured services succeed silently with zero Docker calls.
 */
export function servicesUp(
  project: Project,
  options: ServicesUpOptions = {},
): Effect.Effect<ServicesUpReport, DevServicesError, DockerRunner | ServiceProber> {
  return Effect.gen(function* () {
    const services = project.config.services;
    if (!hasConfiguredServices(services) || services === undefined) {
      return {
        configured: false,
        services: [],
        overriddenEnvKeys: [],
      };
    }

    const allSpecs = buildPresetSpecs(services);
    const customNames = allSpecs.filter((s) => s.kind === "custom").map((s) => s.name);
    if (customNames.length > 0 && !options.allowCustomServices) {
      return yield* new CustomServicesDisabledError({
        services: customNames,
        message:
          `[services] Custom service(s) (${customNames.join(", ")}) require explicit opt-in via --allow-custom-services.\n` +
          `Custom containers run arbitrary images with the same trust level as executing project code.`,
      });
    }

    const targets =
      options.service !== undefined ? allSpecs.filter((s) => s.name === options.service) : allSpecs;
    if (options.service !== undefined && targets.length === 0) {
      return yield* new ServiceNotConfiguredError({
        service: options.service,
        configured: allSpecs.map((s) => s.name),
        message: `[services] Service "${options.service}" is not declared in takten.json (configured: ${allSpecs.map((s) => s.name).join(", ")}).`,
      });
    }

    const identity = yield* resolveProjectIdentity(project.root);

    // Validate `postgres.initSql` strictly BEFORE approval & Docker calls.
    let verifiedInitSqlPath: string | undefined;
    const initSqlPaths: string[] = [];
    if (services.postgres?.initSql !== undefined) {
      verifiedInitSqlPath = yield* verifyInitSqlFile(
        identity.projectRealPath,
        services.postgres.initSql,
      );
      initSqlPaths.push(services.postgres.initSql);
    }

    const daemon = yield* resolveLocalDaemon();
    const pinnedImages = pinnedImagesOf(services);
    const expectedVolumes = allSpecs
      .filter((s) => s.kind !== "custom" || s.config.volumePath !== undefined)
      .map((s) => volumeNameFor(identity, s.name));

    yield* ensureServicesApproved({
      projectRealPath: identity.projectRealPath,
      daemonId: daemon.daemonId,
      approvedEndpoint: daemon.approvedEndpoint,
      servicesConfigHash: allServicesConfigHash(services),
      pinnedImages,
      volumes: expectedVolumes,
      initSqlPaths,
      hasCustomServices: customNames.length > 0,
      approve: options.approve === true,
      ...(options.approvalFile !== undefined ? { approvalFile: options.approvalFile } : {}),
    });

    return yield* withProjectServicesLock(
      identity,
      Effect.gen(function* () {
        // 1. Validate existing secrets & state BEFORE writing credentials or touching Docker resources.
        const existingSecrets = yield* readSecrets(identity.projectRealPath);
        const existingState = yield* readState(identity.projectRealPath);
        const secrets = ensureSecretsForServices(services, existingSecrets);
        const secretValues = collectSecretValues(secrets);
        yield* writeEngineSecretFileAtomic(
          identity.projectRealPath,
          SECRETS_FILE_NAME,
          `${JSON.stringify(secrets, null, 2)}\n`,
        );

        let committed = false;
        let createdNetwork = false;
        let envWritten = false;
        let stateWritten = false;
        let previousEnv: string | undefined;
        let previousStateRaw: string | undefined;
        const pendingNewContainers = new Set<string>();

        const rollbackPending = Effect.uninterruptible(
          Effect.gen(function* () {
            if (stateWritten) {
              if (previousStateRaw === undefined) {
                yield* removeEngineFileSafe(identity.projectRealPath, STATE_FILE_NAME);
              } else {
                yield* writeEngineFileAtomic(
                  identity.projectRealPath,
                  STATE_FILE_NAME,
                  previousStateRaw,
                  0o644,
                ).pipe(
                  Effect.catch((err) => {
                    servicesLog.warn("rollback failed to restore {file}: {error}", {
                      file: STATE_FILE_NAME,
                      error: err.message,
                    });
                    return Effect.void;
                  }),
                );
              }
            }

            if (envWritten) {
              if (previousEnv === undefined) {
                yield* removeEngineFileSafe(identity.projectRealPath, ENV_FILE_NAME);
              } else {
                yield* writeEngineSecretFileAtomic(
                  identity.projectRealPath,
                  ENV_FILE_NAME,
                  previousEnv,
                ).pipe(
                  Effect.catch((err) => {
                    servicesLog.warn("rollback failed to restore {file}: {error}", {
                      file: ENV_FILE_NAME,
                      error: err.message,
                    });
                    return Effect.void;
                  }),
                );
              }
            }

            for (const containerName of pendingNewContainers) {
              const inspected = yield* inspectContainer(
                daemon.approvedEndpoint,
                containerName,
              ).pipe(
                Effect.catch((err) => {
                  servicesLog.warn("rollback inspect failed for {container}: {error}", {
                    container: containerName,
                    error: err.message,
                  });
                  return Effect.succeed(undefined);
                }),
              );
              if (inspected === undefined) continue;
              if (
                !hasOwnedLabels(inspected.Config?.Labels, {
                  projectId: identity.projectId,
                  projectDir: identity.projectRealPath,
                  daemonId: daemon.daemonId,
                })
              ) {
                servicesLog.warn("rollback skipped unowned container {container}", {
                  container: containerName,
                });
                continue;
              }
              const rmRes = yield* dockerExec(daemon.approvedEndpoint, [
                "rm",
                "-f",
                containerName,
              ]).pipe(
                Effect.catch((err) => {
                  servicesLog.warn("rollback failed to remove container {container}: {error}", {
                    container: containerName,
                    error: err.message,
                  });
                  return Effect.succeed({ exitCode: 1, stdout: "", stderr: err.message });
                }),
              );
              if (rmRes.exitCode !== 0) {
                servicesLog.warn("rollback docker rm exited {code} for {container}: {stderr}", {
                  code: rmRes.exitCode,
                  container: containerName,
                  stderr: redactSecrets(rmRes.stderr.trim(), secretValues),
                });
              }
            }

            if (createdNetwork) {
              yield* removeNetworkIfUnused(identity, daemon).pipe(
                Effect.catch((err) => {
                  servicesLog.warn("rollback failed to remove network {network}: {error}", {
                    network: identity.networkName,
                    error: err.message,
                  });
                  return Effect.void;
                }),
              );
            }
          }),
        );

        return yield* Effect.gen(function* () {
          // 2. Ensure owned project bridge network.
          createdNetwork = yield* ensureOwnedNetwork(identity, daemon);

          const nextStateServices: Record<string, ServicesStateEntry> = {
            ...existingState?.services,
          };
          const usedPorts = new Set<number>();
          const summaries: ServicesUpServiceSummary[] = [];

          for (const entry of targets) {
            const containerName = containerNameFor(identity, entry.name);
            const runtimeSpec = buildContainerEnvAndCommand(entry, secrets);
            const volumeName =
              runtimeSpec.volumePath !== undefined
                ? volumeNameFor(identity, entry.name)
                : undefined;
            const cfgHash = serviceConfigHash(entry.name, entry.config);
            const portSpecs = portSpecsOf(entry);
            const expectedSpec = expectedContainerSpecFor({
              entry,
              identity,
              daemon,
              runtimeSpec,
              cfgHash,
              portSpecs,
              ...(verifiedInitSqlPath !== undefined ? { verifiedInitSqlPath } : {}),
            });

            if (volumeName !== undefined) {
              yield* ensureOwnedVolume(identity, daemon, entry.name, volumeName);
            }

            const existingContainer = yield* inspectContainer(
              daemon.approvedEndpoint,
              containerName,
            );

            let ports: Record<string, number> | undefined;
            let action: ServicesUpServiceSummary["action"] = "created";

            if (existingContainer !== undefined) {
              const verification = verifyContainerForReuse(existingContainer, expectedSpec);

              if (verification.status === "tampered") {
                return yield* new ServicesSecurityError({
                  reason: "tampered-resource",
                  target: containerName,
                  details: verification.reason,
                  message: `[services] refusing to reuse Docker container "${containerName}": ${verification.reason}`,
                });
              }

              if (verification.status === "config_drifted") {
                const rmRes = yield* dockerExec(daemon.approvedEndpoint, [
                  "rm",
                  "-f",
                  containerName,
                ]);
                if (rmRes.exitCode !== 0) {
                  return yield* new DockerUnavailableError({
                    reason: "command-failed",
                    endpoint: daemon.approvedEndpoint,
                    guidance: "Verify local Docker daemon health and retry.",
                    stderr: rmRes.stderr.trim(),
                    message: `[services] failed to replace drifted container "${containerName}": ${rmRes.stderr.trim()}`,
                  });
                }
                action = "recreated";
              } else if (verification.running) {
                const extracted = extractMappedPorts(portSpecs, verification.ports);
                if (extracted !== undefined) {
                  ports = extracted;
                  action = "reused";
                }
              } else {
                // Valid owned stopped container: attempt `docker start`, recreate if bind conflict.
                const startRes = yield* dockerExec(daemon.approvedEndpoint, [
                  "start",
                  containerName,
                ]);
                if (startRes.exitCode === 0) {
                  const reInspected = yield* inspectContainer(
                    daemon.approvedEndpoint,
                    containerName,
                  );
                  const reCheck =
                    reInspected !== undefined
                      ? verifyContainerForReuse(reInspected, expectedSpec)
                      : undefined;
                  if (reCheck?.status === "tampered") {
                    return yield* new ServicesSecurityError({
                      reason: "tampered-resource",
                      target: containerName,
                      details: reCheck.reason,
                      message: `[services] container "${containerName}" failed post-start verification: ${reCheck.reason}`,
                    });
                  }
                  if (reCheck?.status === "valid") {
                    const extracted = extractMappedPorts(portSpecs, reCheck.ports);
                    if (extracted !== undefined) {
                      ports = extracted;
                      action = "started";
                    }
                  }
                } else if (isBindConflict(startRes.stderr)) {
                  yield* dockerExec(daemon.approvedEndpoint, ["rm", "-f", containerName]);
                  action = "recreated";
                } else {
                  return yield* new DockerUnavailableError({
                    reason: "command-failed",
                    endpoint: daemon.approvedEndpoint,
                    guidance: "Inspect Docker container logs or run `takten services reset`.",
                    stderr: redactSecrets(startRes.stderr.trim(), secretValues),
                    message: `[services] failed to start container "${containerName}": ${redactSecrets(startRes.stderr.trim(), secretValues)}`,
                  });
                }
              }
            }

            if (ports === undefined) {
              // Create container with deterministic port derivation + up to 8 bind-conflict retries.
              const labels = ownershipLabels(identity, daemon, {
                service: entry.name,
                configHash: cfgHash,
              });
              let allocatedPorts: Record<string, number> | undefined;

              for (let attempt = 0; attempt < MAX_PORT_ATTEMPTS; attempt++) {
                const candidateMap: Record<string, number> = {};
                const candidatePairs: {
                  readonly hostPort: number;
                  readonly containerPort: number;
                }[] = [];
                let portAvailable = true;

                for (const { key, containerPort } of portSpecs) {
                  const candidate = deriveCandidatePort(
                    identity.projectId,
                    entry.name,
                    key,
                    attempt,
                  );
                  if (usedPorts.has(candidate) || Object.values(candidateMap).includes(candidate)) {
                    portAvailable = false;
                    break;
                  }
                  const free = yield* assertPortFreeEffect({
                    port: candidate,
                    hostname: "127.0.0.1",
                  }).pipe(
                    Effect.as(true),
                    Effect.catch(() => Effect.succeed(false)),
                  );
                  if (!free) {
                    portAvailable = false;
                    break;
                  }
                  candidateMap[key] = candidate;
                  candidatePairs.push({ hostPort: candidate, containerPort });
                }

                if (!portAvailable) continue;

                const runArgs = buildSafeDockerRunArgs({
                  containerName,
                  image: runtimeSpec.image,
                  networkName: identity.networkName,
                  memoryLimit: runtimeSpec.memoryLimit,
                  ...(runtimeSpec.user !== undefined ? { user: runtimeSpec.user } : {}),
                  ...(runtimeSpec.capAdd !== undefined ? { capAdd: runtimeSpec.capAdd } : {}),
                  labels,
                  ports: candidatePairs,
                  ...(volumeName !== undefined && runtimeSpec.volumePath !== undefined
                    ? { volume: { name: volumeName, containerPath: runtimeSpec.volumePath } }
                    : {}),
                  ...(entry.kind === "postgres" && verifiedInitSqlPath !== undefined
                    ? {
                        initSql: {
                          hostPath: verifiedInitSqlPath,
                          containerPath: POSTGRES_INIT_SQL_CONTAINER_PATH,
                        },
                      }
                    : {}),
                  env: runtimeSpec.env,
                  ...(runtimeSpec.command !== undefined ? { command: runtimeSpec.command } : {}),
                });

                // Register BEFORE invoking `docker run` so even an interrupt/timeout mid-run is rolled back.
                pendingNewContainers.add(containerName);

                const runRes = yield* dockerExec(daemon.approvedEndpoint, runArgs, {
                  timeoutMs: 120_000,
                });

                if (runRes.exitCode === 0) {
                  allocatedPorts = candidateMap;
                  break;
                }

                if (isBindConflict(runRes.stderr)) {
                  // Clean up half-created container before trying the next deterministic port.
                  yield* dockerExec(daemon.approvedEndpoint, ["rm", "-f", containerName]).pipe(
                    Effect.catch(() => Effect.void),
                  );
                  continue;
                }

                const cleanStderr = redactSecrets(runRes.stderr.trim(), secretValues);
                const lower = cleanStderr.toLowerCase();
                const reason =
                  lower.includes("pull access denied") ||
                  lower.includes("manifest unknown") ||
                  lower.includes("failed to resolve")
                    ? "image-pull-failed"
                    : "command-failed";
                return yield* new DockerUnavailableError({
                  reason,
                  endpoint: daemon.approvedEndpoint,
                  guidance:
                    reason === "image-pull-failed"
                      ? `Unable to pull "${runtimeSpec.image}". Check network/registry access or tag spelling.`
                      : "Inspect the Docker error output above and verify local Docker daemon health.",
                  stderr: cleanStderr,
                  message: `[services] failed to start "${entry.name}" (${runtimeSpec.image}): ${cleanStderr}`,
                });
              }

              if (allocatedPorts === undefined) {
                return yield* new ServicesPortAllocationError({
                  service: entry.name,
                  attempts: MAX_PORT_ATTEMPTS,
                  message: `[services] failed to allocate a free 127.0.0.1 port for "${entry.name}" after ${MAX_PORT_ATTEMPTS} attempts.`,
                });
              }
              ports = allocatedPorts;
            }

            for (const p of Object.values(ports)) {
              usedPorts.add(p);
            }

            // Real mapped host-port + real credential readiness probe.
            const probeSpec = buildProbeSpec(
              entry,
              containerName,
              daemon.approvedEndpoint,
              ports,
              secrets,
            );
            yield* waitForServiceReady(probeSpec, {
              approvedEndpoint: daemon.approvedEndpoint,
              containerName,
              secretValues,
              ...(options.probeTimeoutMs !== undefined
                ? { timeoutMs: options.probeTimeoutMs }
                : {}),
            });

            const keys = envKeysOf(entry);
            nextStateServices[entry.name] = {
              name: entry.name,
              kind: entry.kind,
              image: runtimeSpec.image,
              containerName,
              ...(volumeName !== undefined ? { volumeName } : {}),
              configHash: cfgHash,
              ports,
              envKeys: keys,
            };

            summaries.push({
              name: entry.name,
              kind: entry.kind,
              image: runtimeSpec.image,
              containerName,
              ...(volumeName !== undefined ? { volumeName } : {}),
              ports,
              envKeys: keys,
              action,
            });
          }

          // 3. Recompute full devEnv from all active entries in state and atomically publish
          //    `.takten/services.env` (Git guard + 0o600) and `.takten/services.state.json` (0o644, ZERO secrets).
          const devEnv: Record<string, string> = {};
          for (const entry of allSpecs) {
            const stateEntry = nextStateServices[entry.name];
            if (stateEntry === undefined) continue;
            Object.assign(devEnv, computeServiceEnv(entry, stateEntry.ports, secrets));
          }

          const hostEnv = options.hostEnv ?? process.env;
          const overriddenEnvKeys = Object.keys(devEnv)
            .filter((key) => hostEnv[key] !== undefined)
            .sort();

          const { envFile, stateFile } = yield* Effect.uninterruptible(
            Effect.gen(function* () {
              previousEnv = yield* readEngineFileSafe(identity.projectRealPath, ENV_FILE_NAME);
              previousStateRaw = yield* readEngineFileSafe(
                identity.projectRealPath,
                STATE_FILE_NAME,
              );
              const nextEnvFile = yield* writeEngineSecretFileAtomic(
                identity.projectRealPath,
                ENV_FILE_NAME,
                formatEnvFile(devEnv),
              );
              envWritten = true;

              const statePayload: ServicesStateFile = {
                version: 1,
                projectId: identity.projectId,
                projectRealPath: identity.projectRealPath,
                daemonId: daemon.daemonId,
                approvedEndpoint: daemon.approvedEndpoint,
                updatedAt: new Date().toISOString(),
                services: nextStateServices,
              };
              const nextStateFile = yield* writeEngineFileAtomic(
                identity.projectRealPath,
                STATE_FILE_NAME,
                `${JSON.stringify(statePayload, null, 2)}\n`,
                0o644,
              );
              stateWritten = true;
              committed = true;
              return { envFile: nextEnvFile, stateFile: nextStateFile };
            }),
          );

          return {
            configured: true,
            projectId: identity.projectId,
            daemonId: daemon.daemonId,
            approvedEndpoint: daemon.approvedEndpoint,
            services: summaries,
            overriddenEnvKeys,
            stateFile,
            envFile,
          };
        }).pipe(
          Effect.onExit((exit) =>
            committed && Exit.isSuccess(exit) ? Effect.void : rollbackPending,
          ),
        );
      }),
    );
  });
}

export interface ServicesDownOptions {
  readonly service?: string;
}

export interface ServicesDownReport {
  readonly configured: boolean;
  readonly removedContainers: readonly string[];
  readonly networkRemoved: boolean;
}

/**
 * Stops and removes owned service containers (including leftover owned containers whose services
 * were removed from `takten.json`) while preserving named data volumes.
 * Removes the project bridge network only when no owned containers remain.
 */
export function servicesDown(
  project: Project,
  options: ServicesDownOptions = {},
): Effect.Effect<
  ServicesDownReport,
  DockerUnavailableError | ServicesSecurityError | ServicesStateError | ServiceNotConfiguredError,
  DockerRunner
> {
  return Effect.gen(function* () {
    const services = project.config.services;
    const configured = hasConfiguredServices(services) && services !== undefined;
    const identity = yield* resolveProjectIdentity(project.root);

    if (!configured) {
      const hasArtifacts = yield* hasLocalServiceArtifacts(identity.projectRealPath);
      if (!hasArtifacts) {
        return { configured: false, removedContainers: [], networkRemoved: false };
      }
    }

    const allSpecs = configured ? buildPresetSpecs(services) : [];
    const configuredNames = new Set(allSpecs.map((s) => s.name));
    const daemon = yield* resolveLocalDaemon();

    return yield* withProjectServicesLock(
      identity,
      Effect.gen(function* () {
        const ownedContainers = yield* listOwnedProjectContainers(identity, daemon);
        const ownedByService = new Map(ownedContainers.map((item) => [item.service, item]));

        let targetServices: string[];
        if (options.service !== undefined) {
          if (!configuredNames.has(options.service) && !ownedByService.has(options.service)) {
            return yield* new ServiceNotConfiguredError({
              service: options.service,
              configured: [...new Set([...allSpecs.map((s) => s.name), ...ownedByService.keys()])],
              message: `[services] Service "${options.service}" is not declared in takten.json or running for this project.`,
            });
          }
          targetServices = [options.service];
        } else {
          targetServices = [...new Set([...allSpecs.map((s) => s.name), ...ownedByService.keys()])];
        }

        const removedContainers: string[] = [];
        const existingState = yield* readState(identity.projectRealPath);
        const remainingStateServices: Record<string, ServicesStateEntry> = {
          ...existingState?.services,
        };
        const plannedRemainingServices: Record<string, ServicesStateEntry> = {
          ...existingState?.services,
        };
        for (const serviceName of targetServices) {
          delete plannedRemainingServices[serviceName];
        }
        // Only validate secrets before container removal when remaining services will require republishing `.takten/services.env`.
        const secrets: PersistedSecrets =
          Object.keys(plannedRemainingServices).length > 0
            ? yield* readSecrets(identity.projectRealPath)
            : {};

        for (const serviceName of targetServices) {
          const containerName =
            ownedByService.get(serviceName)?.name ?? containerNameFor(identity, serviceName);
          const inspected = yield* inspectContainer(daemon.approvedEndpoint, containerName);
          if (inspected === undefined) {
            delete remainingStateServices[serviceName];
            continue;
          }
          const owned = hasOwnedLabels(inspected.Config?.Labels, {
            projectId: identity.projectId,
            projectDir: identity.projectRealPath,
            daemonId: daemon.daemonId,
            service: serviceName,
          });
          if (!owned) {
            return yield* new ServicesSecurityError({
              reason: "tampered-resource",
              target: containerName,
              details: "container ownership labels do not match this project and daemon",
              message: `[services] refusing to stop/remove unowned container "${containerName}"`,
            });
          }
          const rmRes = yield* dockerExec(daemon.approvedEndpoint, ["rm", "-f", containerName]);
          if (rmRes.exitCode !== 0) {
            return yield* new DockerUnavailableError({
              reason: "command-failed",
              endpoint: daemon.approvedEndpoint,
              guidance: "Verify local Docker daemon health and retry.",
              stderr: rmRes.stderr.trim(),
              message: `[services] failed to remove container "${containerName}": ${rmRes.stderr.trim()}`,
            });
          }
          removedContainers.push(containerName);
          delete remainingStateServices[serviceName];
        }

        const networkRemoved = yield* removeNetworkIfUnused(identity, daemon);
        yield* publishRemainingStateAndEnv(
          identity,
          existingState,
          remainingStateServices,
          allSpecs,
          secrets,
        );

        return {
          configured,
          removedContainers,
          networkRemoved,
        };
      }),
    );
  });
}

export type ServiceRuntimeState = "running" | "stopped" | "missing" | "config_drifted" | "tampered";

export interface ServiceStatusEntry {
  readonly name: string;
  readonly kind: "postgres" | "redis" | "rustfs" | "custom";
  readonly status: ServiceRuntimeState;
  readonly image: string;
  readonly containerName: string;
  readonly volumeName?: string;
  readonly volumePresent: boolean;
  readonly ports: Readonly<Record<string, number>>;
  /** Environment variable key names exported when running (never values). */
  readonly envKeys: readonly string[];
  readonly reason?: string;
}

export interface ServicesStatusReport {
  readonly configured: boolean;
  readonly projectId?: string;
  readonly daemonId?: string;
  readonly approvedEndpoint?: string;
  readonly services: readonly ServiceStatusEntry[];
  /** Owned volumes belonging to services no longer declared in `takten.json`. */
  readonly orphanVolumes: readonly string[];
}

/**
 * Inspects declared local services and any leftover owned project resources (ZERO plaintext secrets).
 * Projects with no configured services and no local artifacts return silently with zero Docker calls.
 */
export function servicesStatus(
  project: Project,
): Effect.Effect<
  ServicesStatusReport,
  DockerUnavailableError | ServicesSecurityError,
  DockerRunner
> {
  return Effect.gen(function* () {
    const services = project.config.services;
    const configured = hasConfiguredServices(services) && services !== undefined;
    const identity = yield* resolveProjectIdentity(project.root);

    if (!configured) {
      const hasArtifacts = yield* hasLocalServiceArtifacts(identity.projectRealPath);
      if (!hasArtifacts) {
        return {
          configured: false,
          services: [],
          orphanVolumes: [],
        };
      }
    }

    const daemon = yield* resolveLocalDaemon();
    const allSpecs = configured ? buildPresetSpecs(services) : [];
    const configuredNames = new Set(allSpecs.map((s) => s.name));

    let verifiedInitSqlPath: string | undefined;
    if (configured && services.postgres?.initSql !== undefined) {
      verifiedInitSqlPath = yield* verifyInitSqlFile(
        identity.projectRealPath,
        services.postgres.initSql,
      ).pipe(Effect.catch(() => Effect.succeed(undefined)));
    }

    const entries: ServiceStatusEntry[] = [];
    for (const entry of allSpecs) {
      const containerName = containerNameFor(identity, entry.name);
      const runtimeSpec = buildContainerEnvAndCommand(entry);
      const volumeName =
        runtimeSpec.volumePath !== undefined ? volumeNameFor(identity, entry.name) : undefined;
      const image = runtimeSpec.image;
      const cfgHash = serviceConfigHash(entry.name, entry.config);
      const portSpecs = portSpecsOf(entry);
      const expectedSpec = expectedContainerSpecFor({
        entry,
        identity,
        daemon,
        runtimeSpec,
        cfgHash,
        portSpecs,
        ...(verifiedInitSqlPath !== undefined ? { verifiedInitSqlPath } : {}),
      });

      const volInfo =
        volumeName !== undefined
          ? yield* inspectVolume(daemon.approvedEndpoint, volumeName)
          : undefined;
      const volumePresent = volInfo !== undefined;

      const inspected = yield* inspectContainer(daemon.approvedEndpoint, containerName);
      if (inspected === undefined) {
        entries.push({
          name: entry.name,
          kind: entry.kind,
          status: "missing",
          image,
          containerName,
          ...(volumeName !== undefined ? { volumeName } : {}),
          volumePresent,
          ports: {},
          envKeys: envKeysOf(entry),
        });
        continue;
      }

      const check = verifyContainerForReuse(inspected, expectedSpec);

      if (check.status === "tampered") {
        entries.push({
          name: entry.name,
          kind: entry.kind,
          status: "tampered",
          image,
          containerName,
          ...(volumeName !== undefined ? { volumeName } : {}),
          volumePresent,
          ports: {},
          envKeys: envKeysOf(entry),
          reason: check.reason,
        });
      } else if (check.status === "config_drifted") {
        entries.push({
          name: entry.name,
          kind: entry.kind,
          status: "config_drifted",
          image,
          containerName,
          ...(volumeName !== undefined ? { volumeName } : {}),
          volumePresent,
          ports: {},
          envKeys: envKeysOf(entry),
          reason: "service configuration or image tag changed in takten.json",
        });
      } else {
        const extracted = extractMappedPorts(portSpecs, check.ports) ?? {};
        entries.push({
          name: entry.name,
          kind: entry.kind,
          status: check.running ? "running" : "stopped",
          image,
          containerName,
          ...(volumeName !== undefined ? { volumeName } : {}),
          volumePresent,
          ports: extracted,
          envKeys: envKeysOf(entry),
        });
      }
    }

    // Detect leftover owned containers & orphan volumes belonging to services removed from takten.json.
    const ownedVolumes = yield* listOwnedProjectVolumes(identity, daemon);
    const ownedVolumeByService = new Map(ownedVolumes.map((v) => [v.service, v.name]));
    const orphanVolumes = ownedVolumes
      .filter((vol) => !configuredNames.has(vol.service))
      .map((vol) => vol.name);

    const ownedContainers = yield* listOwnedProjectContainers(identity, daemon);
    for (const item of ownedContainers) {
      if (configuredNames.has(item.service)) continue;
      const volName = ownedVolumeByService.get(item.service);
      const kind: ServiceStatusEntry["kind"] =
        item.service === "postgres" || item.service === "redis" || item.service === "rustfs"
          ? item.service
          : "custom";
      entries.push({
        name: item.service,
        kind,
        status: item.inspected.State?.Running === true ? "running" : "stopped",
        image: item.inspected.Config?.Image ?? "",
        containerName: item.name,
        ...(volName !== undefined ? { volumeName: volName } : {}),
        volumePresent: volName !== undefined,
        ports: {},
        envKeys: [],
        reason: "service removed from takten.json",
      });
    }

    return {
      configured,
      projectId: identity.projectId,
      daemonId: daemon.daemonId,
      approvedEndpoint: daemon.approvedEndpoint,
      services: entries,
      orphanVolumes,
    };
  });
}

export interface ServicesLogsOptions {
  readonly tail?: number;
  readonly follow?: boolean;
  readonly onLine: (line: string) => void;
}

/**
 * Streams redacted logs from an owned service container, verifying ownership labels first.
 */
export function servicesLogs(
  project: Project,
  serviceName: string,
  options: ServicesLogsOptions,
): Effect.Effect<
  void,
  DockerUnavailableError | ServicesSecurityError | ServicesStateError | ServiceNotConfiguredError,
  DockerRunner
> {
  return Effect.gen(function* () {
    const services = project.config.services;
    const configured = listConfiguredServiceNames(services);
    if (!configured.includes(serviceName)) {
      return yield* new ServiceNotConfiguredError({
        service: serviceName,
        configured,
        message: `[services] Service "${serviceName}" is not declared in takten.json${configured.length > 0 ? ` (configured: ${configured.join(", ")})` : ""}.`,
      });
    }

    const identity = yield* resolveProjectIdentity(project.root);
    const daemon = yield* resolveLocalDaemon();
    const containerName = containerNameFor(identity, serviceName);
    const inspected = yield* inspectContainer(daemon.approvedEndpoint, containerName);
    if (inspected === undefined) {
      return yield* new DockerUnavailableError({
        reason: "command-failed",
        endpoint: daemon.approvedEndpoint,
        guidance: `Run "takten services up" before viewing logs for "${serviceName}".`,
        message: `[services] Container "${containerName}" does not exist.`,
      });
    }
    const owned = hasOwnedLabels(inspected.Config?.Labels, {
      projectId: identity.projectId,
      projectDir: identity.projectRealPath,
      daemonId: daemon.daemonId,
      service: serviceName,
    });
    if (!owned) {
      return yield* new ServicesSecurityError({
        reason: "tampered-resource",
        target: containerName,
        details: "container ownership labels do not match this project and daemon",
        message: `[services] refusing to read logs from unowned container "${containerName}"`,
      });
    }

    const secrets = yield* readSecrets(identity.projectRealPath);
    const secretValues = collectSecretValues(secrets);
    const runner = yield* DockerRunner;
    yield* runner.streamLogs(daemon.approvedEndpoint, containerName, {
      tail: options.tail ?? 100,
      follow: options.follow ?? false,
      onLine: (line) => options.onLine(redactSecrets(line, secretValues)),
    });
  });
}

export interface ServicesResetOptions {
  readonly service?: string;
  readonly volume?: boolean;
  readonly yes?: boolean;
}

export interface ServicesResetReport {
  readonly configured: boolean;
  readonly removedContainers: readonly string[];
  readonly removedVolumes: readonly string[];
  readonly networkRemoved: boolean;
}

/**
 * Resets owned service containers and optionally deletes owned local named volumes
 * (including leftover containers/orphan volumes from services removed from `takten.json`).
 * Deleting volumes (`volume: true`) strictly requires explicit `yes: true` confirmation.
 */
export function servicesReset(
  project: Project,
  options: ServicesResetOptions = {},
): Effect.Effect<
  ServicesResetReport,
  | DockerUnavailableError
  | ServicesSecurityError
  | ServicesStateError
  | ServicesResetConfirmationError
  | ServiceNotConfiguredError,
  DockerRunner
> {
  return Effect.gen(function* () {
    const services = project.config.services;
    const configured = hasConfiguredServices(services) && services !== undefined;
    const identity = yield* resolveProjectIdentity(project.root);

    if (!configured) {
      const hasArtifacts = yield* hasLocalServiceArtifacts(identity.projectRealPath);
      if (!hasArtifacts) {
        return {
          configured: false,
          removedContainers: [],
          removedVolumes: [],
          networkRemoved: false,
        };
      }
    }

    if (options.volume && !options.yes) {
      return yield* new ServicesResetConfirmationError({
        message:
          "[services] Refusing to delete service data volumes without explicit confirmation. Re-run with --volume --yes.",
      });
    }

    const allSpecs = configured ? buildPresetSpecs(services) : [];
    const specByName = new Map(allSpecs.map((s) => [s.name, s]));
    const daemon = yield* resolveLocalDaemon();

    return yield* withProjectServicesLock(
      identity,
      Effect.gen(function* () {
        const ownedContainers = yield* listOwnedProjectContainers(identity, daemon);
        const ownedVolumes = yield* listOwnedProjectVolumes(identity, daemon);
        const ownedContainerByService = new Map(ownedContainers.map((c) => [c.service, c]));
        const ownedVolumeByService = new Map(ownedVolumes.map((v) => [v.service, v]));

        let targetServices: string[];
        if (options.service !== undefined) {
          const isKnown =
            specByName.has(options.service) ||
            ownedContainerByService.has(options.service) ||
            ownedVolumeByService.has(options.service);
          if (!isKnown) {
            const knownNames = [
              ...new Set([
                ...allSpecs.map((s) => s.name),
                ...ownedContainerByService.keys(),
                ...ownedVolumeByService.keys(),
              ]),
            ];
            return yield* new ServiceNotConfiguredError({
              service: options.service,
              configured: knownNames,
              message: `[services] Service "${options.service}" is not declared in takten.json or owned by this project (known: ${knownNames.join(", ") || "none"}).`,
            });
          }
          targetServices = [options.service];
        } else {
          targetServices = [
            ...new Set([
              ...allSpecs.map((s) => s.name),
              ...ownedContainerByService.keys(),
              ...ownedVolumeByService.keys(),
            ]),
          ];
        }

        // Validate secrets & state BEFORE any destructive container/volume removal during selective reset.
        let existingSecrets: PersistedSecrets | undefined;
        let existingState: ServicesStateFile | undefined;
        if (options.service !== undefined) {
          existingSecrets = yield* readSecrets(identity.projectRealPath);
          existingState = yield* readState(identity.projectRealPath);
        }

        const removedContainers: string[] = [];
        const removedVolumes: string[] = [];

        for (const serviceName of targetServices) {
          const spec = specByName.get(serviceName);
          const containerName =
            ownedContainerByService.get(serviceName)?.name ??
            containerNameFor(identity, serviceName);
          const inspected = yield* inspectContainer(daemon.approvedEndpoint, containerName);
          if (inspected !== undefined) {
            const owned = hasOwnedLabels(inspected.Config?.Labels, {
              projectId: identity.projectId,
              projectDir: identity.projectRealPath,
              daemonId: daemon.daemonId,
              service: serviceName,
            });
            if (!owned) {
              return yield* new ServicesSecurityError({
                reason: "tampered-resource",
                target: containerName,
                details: "container ownership labels do not match this project and daemon",
                message: `[services] refusing to remove unowned container "${containerName}"`,
              });
            }
            const rmRes = yield* dockerExec(daemon.approvedEndpoint, ["rm", "-f", containerName]);
            if (rmRes.exitCode !== 0) {
              return yield* new DockerUnavailableError({
                reason: "command-failed",
                endpoint: daemon.approvedEndpoint,
                guidance: "Verify local Docker daemon health and retry.",
                stderr: rmRes.stderr.trim(),
                message: `[services] failed to remove container "${containerName}": ${rmRes.stderr.trim()}`,
              });
            }
            removedContainers.push(containerName);
          }

          if (options.volume) {
            const hasConfiguredVol =
              spec !== undefined &&
              (spec.kind !== "custom" || spec.config.volumePath !== undefined);
            const discoveredVol = ownedVolumeByService.get(serviceName);
            const volumeName =
              discoveredVol?.name ??
              (hasConfiguredVol ? volumeNameFor(identity, serviceName) : undefined);

            if (volumeName !== undefined) {
              const inspectedVol = yield* inspectVolume(daemon.approvedEndpoint, volumeName);
              if (inspectedVol !== undefined) {
                const volCheck = verifyVolumeForReuse(inspectedVol, {
                  projectId: identity.projectId,
                  projectDir: identity.projectRealPath,
                  daemonId: daemon.daemonId,
                  service: serviceName,
                });
                if (!volCheck.ok) {
                  return yield* new ServicesSecurityError({
                    reason: "tampered-resource",
                    target: volumeName,
                    details: volCheck.reason,
                    message: `[services] refusing to delete volume "${volumeName}": ${volCheck.reason}`,
                  });
                }
                const volRm = yield* dockerExec(daemon.approvedEndpoint, [
                  "volume",
                  "rm",
                  volumeName,
                ]);
                if (volRm.exitCode !== 0) {
                  return yield* new DockerUnavailableError({
                    reason: "command-failed",
                    endpoint: daemon.approvedEndpoint,
                    guidance: "Ensure no other container is using this volume and retry.",
                    stderr: volRm.stderr.trim(),
                    message: `[services] failed to remove volume "${volumeName}": ${volRm.stderr.trim()}`,
                  });
                }
                removedVolumes.push(volumeName);
              }
            }
          }
        }

        const networkRemoved = yield* removeNetworkIfUnused(identity, daemon);

        if (options.service === undefined) {
          yield* removeEngineFileSafe(identity.projectRealPath, STATE_FILE_NAME);
          yield* removeEngineFileSafe(identity.projectRealPath, ENV_FILE_NAME);
          if (options.volume) {
            yield* removeEngineFileSafe(identity.projectRealPath, SECRETS_FILE_NAME);
          }
        } else {
          // Update secrets & synchronously republish BOTH state.json and services.env from the remaining set.
          const currentSecrets = existingSecrets ?? {};
          let nextSecrets: PersistedSecrets = currentSecrets;
          if (options.volume) {
            nextSecrets = {
              ...(options.service !== "postgres" && currentSecrets.postgres !== undefined
                ? { postgres: currentSecrets.postgres }
                : {}),
              ...(options.service !== "redis" && currentSecrets.redis !== undefined
                ? { redis: currentSecrets.redis }
                : {}),
              ...(options.service !== "rustfs" && currentSecrets.rustfs !== undefined
                ? { rustfs: currentSecrets.rustfs }
                : {}),
            };
            if (Object.keys(nextSecrets).length === 0) {
              yield* removeEngineFileSafe(identity.projectRealPath, SECRETS_FILE_NAME);
            } else {
              yield* writeEngineSecretFileAtomic(
                identity.projectRealPath,
                SECRETS_FILE_NAME,
                `${JSON.stringify(nextSecrets, null, 2)}\n`,
              );
            }
          }
          const remainingServices: Record<string, ServicesStateEntry> = {
            ...existingState?.services,
          };
          delete remainingServices[options.service];
          yield* publishRemainingStateAndEnv(
            identity,
            existingState,
            remainingServices,
            allSpecs,
            nextSecrets,
          );
        }

        return {
          configured,
          removedContainers,
          removedVolumes,
          networkRemoved,
        };
      }),
    );
  });
}

export interface ServicesConfigProviderOptions {
  /** Override host environment record (defaults to `process.env`). */
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
}

/**
 * Reads persisted `.takten/services.state.json` and `.takten/services.secrets.json` (with symlink checks)
 * and builds the local development environment key/value map. Returns `{}` when services are unconfigured or not started.
 */
export function readServicesEnv(
  project: Project,
): Effect.Effect<Record<string, string>, ServicesSecurityError | ServicesStateError> {
  return Effect.gen(function* () {
    const services = project.config.services;
    if (!hasConfiguredServices(services) || services === undefined) {
      return {};
    }
    const identity = yield* resolveProjectIdentity(project.root);
    const state = yield* readState(identity.projectRealPath);
    if (state === undefined) return {};
    const secrets = yield* readSecrets(identity.projectRealPath);
    const devEnv: Record<string, string> = {};
    for (const entry of buildPresetSpecs(services)) {
      const stateEntry = state.services[entry.name];
      if (stateEntry === undefined) continue;
      Object.assign(devEnv, computeServiceEnv(entry, stateEntry.ports, secrets));
    }
    return devEnv;
  });
}

/**
 * Builds an Effect `ConfigProvider` that resolves host environment variables first
 * (`process.env` / `options.hostEnv`) and falls back to local development service bindings
 * (`DATABASE_URL`, `REDIS_URL`, `S3_*`, `custom.injectEnv`).
 * Compatible with `Config.Redacted("DATABASE_URL")`, `Config.String(...)`, etc.
 */
export function servicesConfigProvider(
  project: Project,
  options: ServicesConfigProviderOptions = {},
): Effect.Effect<ConfigProvider.ConfigProvider, ServicesSecurityError | ServicesStateError> {
  return Effect.gen(function* () {
    const hostProvider =
      options.hostEnv !== undefined
        ? ConfigProvider.fromEnvRecord({ ...options.hostEnv })
        : ConfigProvider.fromEnv();
    const devEnv = yield* readServicesEnv(project);
    if (Object.keys(devEnv).length === 0) {
      return hostProvider;
    }
    return ConfigProvider.orElse(hostProvider, ConfigProvider.fromEnvRecord(devEnv));
  });
}

/**
 * Convenience Effect `Layer` installing `servicesConfigProvider(project, options)` as the active `ConfigProvider`.
 */
export function servicesConfigLayer(
  project: Project,
  options: ServicesConfigProviderOptions = {},
): Layer.Layer<never, ServicesSecurityError | ServicesStateError> {
  return ConfigProvider.layer(servicesConfigProvider(project, options));
}
