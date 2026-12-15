import { realpathSync } from "node:fs";
import { Cause, Context, Effect, Layer, Option, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { DockerUnavailableError } from "./errors";

/**
 * Strict allowlist of host environment variables passed to `docker` and `git` subprocesses.
 * Never reuses blacklist sanitizers and never leaks project/cloud secrets into child processes.
 */
const ALLOWED_TOOL_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "XDG_RUNTIME_DIR",
  "DOCKER_CONFIG",
] as const;

export function minimalToolEnv(
  source: Readonly<Record<string, string | undefined>> = process.env,
  extra?: Readonly<Record<string, string>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ALLOWED_TOOL_ENV_KEYS) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  if (extra !== undefined) {
    for (const [key, value] of Object.entries(extra)) {
      env[key] = value;
    }
  }
  return env;
}

export interface DockerExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface DockerExecOptions {
  readonly timeoutMs?: number;
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export interface DockerStreamLogsOptions {
  readonly tail: number;
  readonly follow: boolean;
  readonly onLine: (line: string) => void;
}

export interface LocalDockerInfo {
  readonly contextName: string;
  /** Canonical local socket endpoint passed to every subsequent `docker --host <endpoint>` call. */
  readonly approvedEndpoint: string;
  readonly daemonId: string;
}

export interface DockerRunnerShape {
  /** Executes `docker <args>` with `minimalToolEnv()` and returns captured stdout/stderr/exitCode. */
  readonly exec: (
    args: readonly string[],
    options?: DockerExecOptions,
  ) => Effect.Effect<DockerExecResult, DockerUnavailableError>;
  /** Streams `docker --host <endpoint> logs` line by line; terminates the child process on interruption. */
  readonly streamLogs: (
    approvedEndpoint: string,
    containerName: string,
    options: DockerStreamLogsOptions,
  ) => Effect.Effect<void, DockerUnavailableError>;
  /** Reads the ambient host `DOCKER_HOST` and `DOCKER_CONTEXT` solely for local-daemon validation. */
  readonly hostDockerEnv: () => Effect.Effect<{
    readonly dockerHost: string | undefined;
    readonly dockerContext: string | undefined;
  }>;
  /** Resolves a local Unix socket path via `realpath` so the approved endpoint is canonicalized. */
  readonly realSocketPath: (socketPath: string) => Effect.Effect<string>;
}

const DEFAULT_DOCKER_TIMEOUT_MS = 30_000;
const PROBE_DAEMON_TIMEOUT_MS = 5_000;

export function installGuidanceForPlatform(platform: NodeJS.Platform = process.platform): string {
  switch (platform) {
    case "darwin":
      return (
        "Install a local Docker runtime (e.g. OrbStack, Colima, or Docker Desktop for Mac), " +
        "or pass --no-services and supply your own DATABASE_URL / REDIS_URL / S3_* env vars."
      );
    case "linux":
      return (
        "Install Docker Engine (https://docs.docker.com/engine/install/), " +
        "or pass --no-services and supply your own DATABASE_URL / REDIS_URL / S3_* env vars."
      );
    case "win32":
      return (
        "Install Docker Desktop with WSL2 enabled, " +
        "or pass --no-services and supply your own DATABASE_URL / REDIS_URL / S3_* env vars."
      );
    default:
      return (
        "Install a local Docker runtime, " +
        "or pass --no-services and supply your own DATABASE_URL / REDIS_URL / S3_* env vars."
      );
  }
}

export function startDaemonGuidance(
  contextName: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const ctx = contextName || "default";
  if (ctx.toLowerCase().includes("orbstack")) {
    return `Start OrbStack ("open -a OrbStack") and retry.`;
  }
  if (ctx.toLowerCase().includes("colima")) {
    return `Start Colima ("colima start") and retry.`;
  }
  if (platform === "darwin") {
    return `Docker daemon for context "${ctx}" is not running. Start it with "open -a OrbStack", "colima start", or Docker Desktop.`;
  }
  if (platform === "linux") {
    return `Docker daemon for context "${ctx}" is not running. Start it with "sudo systemctl start docker" (or "systemctl --user start docker").`;
  }
  return `Docker daemon for context "${ctx}" is not running. Start Docker Desktop and retry.`;
}

function isLocalEndpointUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.startsWith("unix://")) return trimmed.length > "unix://".length;
  if (trimmed.startsWith("npipe://")) return trimmed.includes("pipe");
  return false;
}

function classifyDockerFailure(
  stderr: string,
  endpoint: string | undefined,
  contextName: string | undefined,
): DockerUnavailableError {
  const lower = stderr.toLowerCase();
  if (lower.includes("permission denied") || lower.includes("eacces")) {
    const guidance =
      process.platform === "linux"
        ? `Check socket permissions on ${endpoint ?? "Docker socket"} (add your user to the "docker" group or start rootless Docker).`
        : `Check permissions on ${endpoint ?? "Docker socket"} and restart your local Docker runtime.`;
    return new DockerUnavailableError({
      reason: "permission-denied",
      ...(endpoint !== undefined ? { endpoint } : {}),
      ...(contextName !== undefined ? { contextName } : {}),
      guidance,
      stderr: stderr.trim(),
      message: `[services] Docker permission denied: ${stderr.trim()}\n${guidance}`,
    });
  }
  if (
    lower.includes("cannot connect to the docker daemon") ||
    lower.includes("is the docker daemon running") ||
    lower.includes("no such file or directory") ||
    lower.includes("connection refused") ||
    lower.includes("error during connect")
  ) {
    const guidance = startDaemonGuidance(contextName ?? "default");
    return new DockerUnavailableError({
      reason: "daemon-unreachable",
      ...(endpoint !== undefined ? { endpoint } : {}),
      ...(contextName !== undefined ? { contextName } : {}),
      guidance,
      stderr: stderr.trim(),
      message: `[services] Local Docker daemon is unreachable${endpoint ? ` (${endpoint})` : ""}.\n${guidance}`,
    });
  }
  if (
    lower.includes("pull access denied") ||
    lower.includes("manifest unknown") ||
    lower.includes("failed to resolve")
  ) {
    const guidance =
      "Check image tag spelling, network connectivity, or registry access and retry.";
    return new DockerUnavailableError({
      reason: "image-pull-failed",
      ...(endpoint !== undefined ? { endpoint } : {}),
      ...(contextName !== undefined ? { contextName } : {}),
      guidance,
      stderr: stderr.trim(),
      message: `[services] Failed to pull Docker image: ${stderr.trim()}\n${guidance}`,
    });
  }
  return new DockerUnavailableError({
    reason: "command-failed",
    ...(endpoint !== undefined ? { endpoint } : {}),
    ...(contextName !== undefined ? { contextName } : {}),
    guidance: "Inspect the Docker error output above and verify local Docker runtime health.",
    stderr: stderr.trim(),
    message: `[services] Docker command failed: ${stderr.trim() || "unknown error"}`,
  });
}

function isEnoent(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as {
    readonly code?: unknown;
    readonly cause?: unknown;
    readonly message?: unknown;
  };
  if (candidate.code === "ENOENT") return true;
  if (typeof candidate.message === "string" && candidate.message.includes("ENOENT")) return true;
  if (candidate.cause !== undefined && candidate.cause !== error) return isEnoent(candidate.cause);
  return false;
}

const collectText = (stream: Stream.Stream<Uint8Array, unknown>): Effect.Effect<string> =>
  Stream.decodeText(stream).pipe(
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
    Effect.catch(() => Effect.succeed("")),
  );

/**
 * Injectable Effect service wrapping local `docker` CLI execution via Effect `ChildProcessSpawner`.
 */
export class DockerRunner extends Context.Service<DockerRunner, DockerRunnerShape>()(
  "@takten/tools-host/DockerRunner",
) {
  static readonly live: Layer.Layer<DockerRunner, never, ChildProcessSpawner.ChildProcessSpawner> =
    Layer.effect(
      DockerRunner,
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

        const exec: DockerRunnerShape["exec"] = (args, options) => {
          const timeoutMs = options?.timeoutMs ?? DEFAULT_DOCKER_TIMEOUT_MS;
          const cmd = ChildProcess.make("docker", [...args], {
            env: minimalToolEnv(process.env, options?.extraEnv),
          });
          return Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* spawner.spawn(cmd).pipe(
                Effect.mapError((cause) => {
                  if (isEnoent(cause)) {
                    const guidance = installGuidanceForPlatform();
                    return new DockerUnavailableError({
                      reason: "not-installed",
                      guidance,
                      message: `[services] "docker" CLI was not found in PATH.\n${guidance}`,
                    });
                  }
                  return classifyDockerFailure(String(cause), undefined, undefined);
                }),
              );
              const [stdout, stderr, exitCode] = yield* Effect.all(
                [collectText(handle.stdout), collectText(handle.stderr), handle.exitCode],
                { concurrency: "unbounded" },
              ).pipe(
                Effect.mapError((cause) =>
                  classifyDockerFailure(String(cause), undefined, undefined),
                ),
              );
              return { exitCode: Number(exitCode), stdout, stderr };
            }),
          ).pipe(
            Effect.timeoutOption(`${timeoutMs} millis`),
            Effect.flatMap((result) =>
              Option.isSome(result)
                ? Effect.succeed(result.value)
                : Effect.fail(
                    new DockerUnavailableError({
                      reason: "daemon-unreachable",
                      guidance: startDaemonGuidance("default"),
                      message: `[services] docker ${args[0] ?? ""} timed out after ${timeoutMs}ms.\n${startDaemonGuidance("default")}`,
                    }),
                  ),
            ),
          );
        };

        const streamLogs: DockerRunnerShape["streamLogs"] = (
          approvedEndpoint,
          containerName,
          options,
        ) => {
          const args = [
            "--host",
            approvedEndpoint,
            "logs",
            "--tail",
            String(options.tail),
            ...(options.follow ? ["-f"] : []),
            containerName,
          ];
          const cmd = ChildProcess.make("docker", args, {
            env: minimalToolEnv(process.env),
          });
          return Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* spawner.spawn(cmd).pipe(
                Effect.mapError((cause) =>
                  isEnoent(cause)
                    ? new DockerUnavailableError({
                        reason: "not-installed",
                        guidance: installGuidanceForPlatform(),
                        message: `[services] "docker" CLI was not found in PATH.\n${installGuidanceForPlatform()}`,
                      })
                    : classifyDockerFailure(String(cause), approvedEndpoint, undefined),
                ),
              );
              const emitStream = (stream: Stream.Stream<Uint8Array, unknown>) =>
                Stream.decodeText(stream).pipe(
                  Stream.splitLines,
                  Stream.runForEach((line) => Effect.sync(() => options.onLine(line))),
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.void,
                  ),
                );
              const [, , exitCode] = yield* Effect.all(
                [emitStream(handle.stdout), emitStream(handle.stderr), handle.exitCode],
                { concurrency: "unbounded" },
              ).pipe(
                Effect.mapError((cause) =>
                  classifyDockerFailure(String(cause), approvedEndpoint, undefined),
                ),
              );
              if (Number(exitCode) !== 0) {
                return yield* classifyDockerFailure(
                  `docker logs exited with code ${exitCode}`,
                  approvedEndpoint,
                  undefined,
                );
              }
            }),
          );
        };

        const hostDockerEnv: DockerRunnerShape["hostDockerEnv"] = () =>
          Effect.sync(() => ({
            dockerHost: process.env.DOCKER_HOST,
            dockerContext: process.env.DOCKER_CONTEXT,
          }));

        const realSocketPath: DockerRunnerShape["realSocketPath"] = (socketPath) =>
          Effect.sync(() => {
            try {
              return realpathSync(socketPath);
            } catch {
              return socketPath;
            }
          });

        return DockerRunner.of({
          exec,
          streamLogs,
          hostDockerEnv,
          realSocketPath,
        });
      }),
    );
}

/**
 * Validates that the active Docker daemon is strictly local (rejects remote `DOCKER_HOST` / `DOCKER_CONTEXT`),
 * canonicalizes its local socket endpoint, and verifies daemon reachability within 5 seconds.
 */
export const resolveLocalDaemon = (): Effect.Effect<
  LocalDockerInfo,
  DockerUnavailableError,
  DockerRunner
> =>
  Effect.gen(function* () {
    const runner = yield* DockerRunner;
    const { dockerHost, dockerContext } = yield* runner.hostDockerEnv();

    let contextName = dockerContext ?? "default";
    let rawEndpoint: string | undefined;

    if (dockerHost !== undefined && dockerHost.trim().length > 0) {
      rawEndpoint = dockerHost.trim();
      contextName = "DOCKER_HOST";
      if (!isLocalEndpointUrl(rawEndpoint)) {
        const guidance =
          'Unset DOCKER_HOST or switch to a local Docker context (e.g. "docker context use default") before running local dev services.';
        return yield* new DockerUnavailableError({
          reason: "remote-daemon",
          endpoint: rawEndpoint,
          contextName,
          guidance,
          message: `[services] Refusing remote DOCKER_HOST "${rawEndpoint}": takten dev services only run against a local Docker daemon.\n${guidance}`,
        });
      }
    } else {
      const inspectArgs =
        dockerContext !== undefined && dockerContext.trim().length > 0
          ? ["context", "inspect", dockerContext.trim()]
          : ["context", "inspect"];
      const ctxRes = yield* runner.exec(inspectArgs, {
        timeoutMs: PROBE_DAEMON_TIMEOUT_MS,
      });
      if (ctxRes.exitCode !== 0) {
        return yield* classifyDockerFailure(ctxRes.stderr || ctxRes.stdout, undefined, contextName);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(ctxRes.stdout);
      } catch {
        return yield* classifyDockerFailure(
          `docker context inspect returned invalid JSON: ${ctxRes.stdout.slice(0, 200)}`,
          undefined,
          contextName,
        );
      }
      const first = Array.isArray(parsed) ? parsed[0] : parsed;
      const entry = first as
        | {
            readonly Name?: string;
            readonly Endpoints?: { readonly docker?: { readonly Host?: string } };
          }
        | undefined;
      contextName = entry?.Name ?? contextName;
      rawEndpoint = entry?.Endpoints?.docker?.Host?.trim();
      if (!rawEndpoint) {
        return yield* classifyDockerFailure(
          `docker context "${contextName}" has no docker endpoint`,
          undefined,
          contextName,
        );
      }
      if (!isLocalEndpointUrl(rawEndpoint)) {
        const guidance = `Switch back to a local Docker context (e.g. "docker context use default" or "docker context use orbstack") before running local dev services.`;
        return yield* new DockerUnavailableError({
          reason: "remote-daemon",
          endpoint: rawEndpoint,
          contextName,
          guidance,
          message: `[services] Refusing remote Docker context "${contextName}" (${rawEndpoint}): takten dev services only run against a local Docker daemon.\n${guidance}`,
        });
      }
    }

    let approvedEndpoint = rawEndpoint;
    if (rawEndpoint.startsWith("unix://")) {
      const socketPath = rawEndpoint.slice("unix://".length);
      const resolvedSocket = yield* runner.realSocketPath(socketPath);
      approvedEndpoint = `unix://${resolvedSocket}`;
    }

    // Verify daemon reachability and fetch its stable daemon ID using explicit `--host`.
    const infoRes = yield* runner.exec(
      ["--host", approvedEndpoint, "info", "--format", "{{.ID}}"],
      { timeoutMs: PROBE_DAEMON_TIMEOUT_MS },
    );
    if (infoRes.exitCode !== 0) {
      return yield* classifyDockerFailure(
        infoRes.stderr || infoRes.stdout,
        approvedEndpoint,
        contextName,
      );
    }
    const daemonId = infoRes.stdout.trim();
    if (daemonId.length === 0) {
      return yield* classifyDockerFailure(
        "docker info returned an empty daemon ID",
        approvedEndpoint,
        contextName,
      );
    }

    return {
      contextName,
      approvedEndpoint,
      daemonId,
    };
  });

/** Runs a `docker` command pinned explicitly to `approvedEndpoint` via `--host`. */
export const dockerExec = (
  approvedEndpoint: string,
  args: readonly string[],
  options?: DockerExecOptions,
): Effect.Effect<DockerExecResult, DockerUnavailableError, DockerRunner> =>
  Effect.gen(function* () {
    const runner = yield* DockerRunner;
    return yield* runner.exec(["--host", approvedEndpoint, ...args], options);
  });
