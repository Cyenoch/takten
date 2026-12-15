import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { logger } from "@takten/log";
import type { LiveSession } from "@takten/session";
import {
  acceptSocketUpgrade,
  definePlugin,
  DockerRunner,
  hasConfiguredServices,
  installGuidanceForPlatform,
  listConfiguredServiceNames,
  minimalToolEnv,
  ProjectServiceKey,
  ServerServiceKey,
  ServiceProber,
  servicesDown,
  servicesLogs,
  servicesReset,
  servicesStatus,
  servicesUp,
  sha256Hex,
  startDaemonGuidance,
  DockerUnavailableError,
  type DevServicesError,
  type DockerRunnerShape,
  type DuplicateRegistrationError,
  type EffectSocket,
  type Project,
  type ProjectNotOpenError,
} from "@takten/tools-host";
import { wsAuthProtocols } from "@takten/tools-host/wsAuth";
import {
  Cause,
  Context,
  Effect,
  Exit,
  type Fiber,
  Layer,
  Option,
  Result,
  Schema,
  type Scope,
  Semaphore,
} from "effect";

import {
  decodeStrictJsonBody,
  DEFAULT_JSON_BODY_MAX_BYTES,
  refuseBearerRequest,
  refuseEditorWsUpgrade,
  refusePostRequest,
} from "./authGuard";

const log = logger("editor-services");

const NO_STORE = { "Cache-Control": "no-store" };

/** Subprotocol echoed by `/ws/services/logs` on upgrade; bearer token travels in the second subprotocol entry. */
export const SERVICES_WS_PROTOCOL = "takten-services-logs";

export const servicesWsProtocols = (token: string): readonly [string, string] =>
  wsAuthProtocols(SERVICES_WS_PROTOCOL, token);

export const DEFAULT_LOGS_TAIL = 100;
export const MAX_LOGS_TAIL = 10_000;
export const DEFAULT_RESET_TOKEN_TTL_MS = 30_000;
const MAX_PENDING_RESET_TOKENS = 64;
const DEFAULT_DOCKER_TIMEOUT_MS = 30_000;
const DEFAULT_FORCE_KILL_AFTER_MS = 500;
export const MAX_LOG_LINE_BYTES = 16 * 1024;
export const MAX_CONCURRENT_LOG_STREAMS = 8;
const LOG_TRUNCATED_SUFFIX = "… [truncated]";
const LOG_TRUNCATED_SUFFIX_BYTES = Buffer.byteLength(LOG_TRUNCATED_SUFFIX, "utf8");
const WS_LOG_MAX_QUEUED_MESSAGES = 1024;
const WS_LOG_MAX_QUEUED_BYTES = 4 * 1024 * 1024;

export interface BunDockerRunnerOptions {
  readonly dockerBinary?: string;
  readonly forceKillAfterMs?: number;
}

function isSpawnEnoent(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as {
    readonly code?: unknown;
    readonly errno?: unknown;
    readonly message?: unknown;
  };
  return (
    candidate.code === "ENOENT" ||
    candidate.errno === -2 ||
    (typeof candidate.message === "string" && candidate.message.includes("ENOENT"))
  );
}

function classifySpawnError(error: unknown, endpoint: string | undefined): DockerUnavailableError {
  if (isSpawnEnoent(error)) {
    const guidance = installGuidanceForPlatform();
    return new DockerUnavailableError({
      reason: "not-installed",
      ...(endpoint !== undefined ? { endpoint } : {}),
      guidance,
      message: `[services] "docker" CLI was not found in PATH.\n${guidance}`,
    });
  }
  const msg = error instanceof Error ? error.message : String(error);
  const lower = msg.toLowerCase();
  if (lower.includes("permission denied") || lower.includes("eacces")) {
    return new DockerUnavailableError({
      reason: "permission-denied",
      ...(endpoint !== undefined ? { endpoint } : {}),
      guidance: `Check permissions on ${endpoint ?? "Docker socket"} and retry.`,
      stderr: msg,
      message: `[services] Docker permission denied: ${msg}`,
    });
  }
  return new DockerUnavailableError({
    reason: "command-failed",
    ...(endpoint !== undefined ? { endpoint } : {}),
    guidance: startDaemonGuidance("default"),
    stderr: msg,
    message: `[services] Docker command failed: ${msg}`,
  });
}

async function terminateProcessWithEscalation(
  proc: Bun.Subprocess<"ignore", "pipe", "pipe">,
  forceKillAfterMs: number,
): Promise<void> {
  if (proc.exitCode !== null) return;
  try {
    proc.kill("SIGTERM");
  } catch {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exited = await Promise.race([
    proc.exited.then(() => true).catch(() => true),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), Math.max(10, forceKillAfterMs));
      timer.unref?.();
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  if (!exited && proc.exitCode === null) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // Process exited concurrently.
    }
    await proc.exited.catch(() => {});
  }
}

async function readStreamLines(
  stream: ReadableStream<Uint8Array>,
  isStopped: () => boolean,
  onLine: (line: string) => void,
  maxLineBytes: number = MAX_LOG_LINE_BYTES,
  cancelCallbacks?: Set<() => void>,
): Promise<void> {
  const reader = stream.getReader();
  const cancelReader = () => {
    void reader.cancel().catch(() => {});
  };
  cancelCallbacks?.add(cancelReader);
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const lineBuf = new Uint8Array(maxLineBytes);
  let lineLen = 0;
  let discardingUntilNewline = false;

  const emitLine = (truncated: boolean) => {
    if (isStopped()) return;
    let end = lineLen;
    if (!truncated && end > 0 && lineBuf[end - 1] === 13) {
      end -= 1;
    }
    const text = decoder.decode(lineBuf.subarray(0, end));
    onLine(truncated ? `${text}${LOG_TRUNCATED_SUFFIX}` : text);
  };

  try {
    while (!isStopped()) {
      const { done, value } = await reader.read();
      if (done || isStopped()) break;
      let offset = 0;
      while (offset < value.length && !isStopped()) {
        const nl = value.indexOf(10, offset);
        if (discardingUntilNewline) {
          if (nl === -1) {
            offset = value.length;
          } else {
            emitLine(true);
            lineLen = 0;
            discardingUntilNewline = false;
            offset = nl + 1;
          }
          continue;
        }

        const segEnd = nl === -1 ? value.length : nl;
        const segLen = segEnd - offset;
        const avail = maxLineBytes - lineLen;
        if (segLen <= avail) {
          lineBuf.set(value.subarray(offset, segEnd), lineLen);
          lineLen += segLen;
          if (nl !== -1) {
            emitLine(false);
            lineLen = 0;
            offset = nl + 1;
          } else {
            offset = value.length;
          }
        } else {
          if (avail > 0) {
            lineBuf.set(value.subarray(offset, offset + avail), lineLen);
            lineLen = maxLineBytes;
          }
          if (nl !== -1) {
            emitLine(true);
            lineLen = 0;
            offset = nl + 1;
          } else {
            discardingUntilNewline = true;
            offset = value.length;
          }
        }
      }
    }
    if (!isStopped() && (discardingUntilNewline || lineLen > 0)) {
      emitLine(discardingUntilNewline);
    }
  } finally {
    cancelCallbacks?.delete(cancelReader);
    await reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {
      // Already released.
    }
  }
}

/**
 * Bun.spawn-backed `DockerRunner` implementation with strict argv execution (no shell)
 * and deterministic `SIGTERM` + `SIGKILL` escalation cleanup on interruption or `Scope` close.
 */
export function createBunDockerRunnerLayer(
  options: BunDockerRunnerOptions = {},
): Layer.Layer<DockerRunner> {
  const dockerBinary = options.dockerBinary ?? "docker";
  const forceKillAfterMs = options.forceKillAfterMs ?? DEFAULT_FORCE_KILL_AFTER_MS;

  const spawnDocker = (
    args: readonly string[],
    env: Record<string, string>,
    endpoint?: string,
  ): Effect.Effect<Bun.Subprocess<"ignore", "pipe", "pipe">, DockerUnavailableError, Scope.Scope> =>
    Effect.acquireRelease(
      Effect.try({
        try: () =>
          Bun.spawn([dockerBinary, ...args], {
            env,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          }),
        catch: (error) => classifySpawnError(error, endpoint),
      }),
      (proc) => Effect.promise(() => terminateProcessWithEscalation(proc, forceKillAfterMs)),
    );

  const runner: DockerRunnerShape = {
    exec: (args, execOptions) => {
      const timeoutMs = execOptions?.timeoutMs ?? DEFAULT_DOCKER_TIMEOUT_MS;
      const env = minimalToolEnv(process.env, execOptions?.extraEnv);
      return Effect.scoped(
        Effect.gen(function* () {
          const proc = yield* spawnDocker(args, env);
          const [stdout, stderr, exitCode] = yield* Effect.tryPromise({
            try: () =>
              Promise.all([
                new Response(proc.stdout).text(),
                new Response(proc.stderr).text(),
                proc.exited,
              ]),
            catch: (cause) => classifySpawnError(cause, undefined),
          });
          return { exitCode, stdout, stderr };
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
    },

    streamLogs: (approvedEndpoint, containerName, streamOptions) => {
      const args = [
        "--host",
        approvedEndpoint,
        "logs",
        "--tail",
        String(streamOptions.tail),
        ...(streamOptions.follow ? ["-f"] : []),
        containerName,
      ];
      const env = minimalToolEnv(process.env);
      return Effect.scoped(
        Effect.gen(function* () {
          const proc = yield* spawnDocker(args, env, approvedEndpoint);
          let stopped = false;
          const cancelReaders = new Set<() => void>();
          // Registered AFTER spawnDocker so LIFO scope exit stops & cancels readers before SIGTERM/SIGKILL wait.
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              stopped = true;
              for (const cancel of cancelReaders) {
                cancel();
              }
            }),
          );
          const [, , exitCode] = yield* Effect.tryPromise({
            try: () =>
              Promise.all([
                readStreamLines(
                  proc.stdout,
                  () => stopped,
                  streamOptions.onLine,
                  MAX_LOG_LINE_BYTES,
                  cancelReaders,
                ),
                readStreamLines(
                  proc.stderr,
                  () => stopped,
                  streamOptions.onLine,
                  MAX_LOG_LINE_BYTES,
                  cancelReaders,
                ),
                proc.exited,
              ]),
            catch: (cause) => classifySpawnError(cause, approvedEndpoint),
          });
          if (!stopped && exitCode !== 0) {
            return yield* classifySpawnError(
              new Error(`docker logs exited with code ${exitCode}`),
              approvedEndpoint,
            );
          }
        }),
      );
    },

    hostDockerEnv: () =>
      Effect.sync(() => ({
        dockerHost: process.env.DOCKER_HOST,
        dockerContext: process.env.DOCKER_CONTEXT,
      })),

    realSocketPath: (socketPath) =>
      Effect.sync(() => {
        try {
          return realpathSync(socketPath);
        } catch {
          return socketPath;
        }
      }),
  };

  return Layer.succeed(DockerRunner, runner);
}

/** Default live layer combining `createBunDockerRunnerLayer()` with `ServiceProber.live`. */
export const createDefaultServicesLayer = (
  options?: BunDockerRunnerOptions,
): Layer.Layer<DockerRunner | ServiceProber> =>
  Layer.mergeAll(createBunDockerRunnerLayer(options), ServiceProber.live);

const ServiceNameSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));

const StartServiceBodySchema = Schema.Struct({
  service: Schema.optional(ServiceNameSchema),
  approve: Schema.optional(Schema.Boolean),
  allowCustomServices: Schema.optional(Schema.Boolean),
});

const StopServiceBodySchema = Schema.Struct({
  service: Schema.optional(ServiceNameSchema),
});

const ResetConfirmBodySchema = Schema.Struct({
  service: Schema.optional(ServiceNameSchema),
  volume: Schema.optional(Schema.Boolean),
});

const ResetExecuteBodySchema = Schema.Struct({
  service: Schema.optional(ServiceNameSchema),
  volume: Schema.optional(Schema.Boolean),
  confirmToken: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
});

const LogsQuerySchema = Schema.Struct({
  service: ServiceNameSchema,
  tail: Schema.optional(Schema.String.check(Schema.isPattern(/^[1-9]\d{0,4}$/))),
  follow: Schema.optional(Schema.Literals(["true", "false"])),
});

interface PendingResetToken {
  readonly service: string | null;
  readonly volume: boolean;
  readonly expiresAtMs: number;
}

class ResetTokenStore {
  private readonly tokens = new Map<string, PendingResetToken>();

  constructor(
    private readonly nowMs: () => number,
    private readonly ttlMs: number,
  ) {}

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.tokens) {
      if (now > entry.expiresAtMs) this.tokens.delete(key);
    }
  }

  issue(
    service: string | null,
    volume: boolean,
  ): { readonly confirmToken: string; readonly expiresAtMs: number; readonly ttlMs: number } {
    const now = this.nowMs();
    this.pruneExpired(now);
    while (this.tokens.size >= MAX_PENDING_RESET_TOKENS) {
      const oldest = this.tokens.keys().next();
      if (oldest.done) break;
      this.tokens.delete(oldest.value);
    }
    const rawToken = randomBytes(32).toString("base64url");
    const expiresAtMs = now + this.ttlMs;
    this.tokens.set(sha256Hex(rawToken), { service, volume, expiresAtMs });
    return { confirmToken: rawToken, expiresAtMs, ttlMs: this.ttlMs };
  }

  consume(
    rawToken: string,
    service: string | null,
    volume: boolean,
  ):
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly code: "INVALID_RESET_TOKEN" | "RESET_TOKEN_EXPIRED" | "RESET_TOKEN_MISMATCH";
        readonly message: string;
      } {
    const key = sha256Hex(rawToken);
    const entry = this.tokens.get(key);
    if (entry === undefined) {
      return {
        ok: false,
        code: "INVALID_RESET_TOKEN",
        message: "Missing, invalid, or already used reset confirmation token",
      };
    }
    // Single-use atomic consumption before expiry/binding checks.
    this.tokens.delete(key);
    if (this.nowMs() > entry.expiresAtMs) {
      return {
        ok: false,
        code: "RESET_TOKEN_EXPIRED",
        message: "Reset confirmation token has expired",
      };
    }
    if (entry.service !== service || entry.volume !== volume) {
      return {
        ok: false,
        code: "RESET_TOKEN_MISMATCH",
        message: "Reset confirmation token does not match requested service or operation",
      };
    }
    return { ok: true };
  }

  clear(): void {
    this.tokens.clear();
  }
}

function truncateLogLine(line: string): string {
  const bytes = Buffer.byteLength(line, "utf8");
  if (bytes <= MAX_LOG_LINE_BYTES) return line;
  if (
    line.endsWith(LOG_TRUNCATED_SUFFIX) &&
    bytes <= MAX_LOG_LINE_BYTES + LOG_TRUNCATED_SUFFIX_BYTES + 2
  ) {
    return line;
  }
  return `${Buffer.from(line, "utf8").subarray(0, MAX_LOG_LINE_BYTES).toString("utf8")}${LOG_TRUNCATED_SUFFIX}`;
}

function extractTypedError(cause: Cause.Cause<unknown>): unknown {
  const failOpt = Cause.findErrorOption(cause);
  return Option.isSome(failOpt) ? failOpt.value : Cause.squash(cause);
}

function describeServicesFailure(error: unknown): {
  readonly status: number;
  readonly body: Record<string, unknown>;
} {
  const tagged = error as Partial<DevServicesError> & {
    readonly _tag?: string;
    readonly message?: string;
  };
  const tag = typeof tagged?._tag === "string" ? tagged._tag : "InternalError";
  const message =
    typeof tagged?.message === "string"
      ? tagged.message
      : error instanceof Error
        ? error.message
        : String(error);

  switch (tag) {
    case "ServiceNotConfiguredError":
      return {
        status: 404,
        body: {
          ok: false,
          errorTag: tag,
          service: (tagged as { service?: string }).service,
          message,
        },
      };
    case "ServicesResetConfirmationError":
      return { status: 403, body: { ok: false, errorTag: tag, message } };
    case "ServicesSecurityError": {
      const sec = tagged as { reason?: string; target?: string };
      return {
        status: 403,
        body: { ok: false, errorTag: tag, reason: sec.reason, target: sec.target, message },
      };
    }
    case "ServicesApprovalRequiredError": {
      const appr = tagged as {
        pinnedImages?: Record<string, string>;
        volumes?: readonly string[];
        initSqlPaths?: readonly string[];
        hasCustomServices?: boolean;
        approvedEndpoint?: string;
      };
      return {
        status: 409,
        body: {
          ok: false,
          errorTag: tag,
          message,
          approval: {
            pinnedImages: appr.pinnedImages ?? {},
            volumes: appr.volumes ?? [],
            initSqlPaths: appr.initSqlPaths ?? [],
            hasCustomServices: Boolean(appr.hasCustomServices),
            approvedEndpoint: appr.approvedEndpoint ?? "",
          },
        },
      };
    }
    case "CustomServicesDisabledError":
      return {
        status: 409,
        body: {
          ok: false,
          errorTag: tag,
          services: (tagged as { services?: readonly string[] }).services ?? [],
          message,
        },
      };
    case "ServicesStateError": {
      const st = tagged as { reason?: string; file?: string; detail?: string };
      return {
        status: 409,
        body: {
          ok: false,
          errorTag: tag,
          reason: st.reason,
          file: st.file,
          detail: st.detail,
          message,
        },
      };
    }
    case "DockerUnavailableError": {
      const du = tagged as { reason?: string; guidance?: string };
      return {
        status: 503,
        body: { ok: false, errorTag: tag, reason: du.reason, guidance: du.guidance, message },
      };
    }
    case "ServicesPortAllocationError":
    case "ServicesProbeError":
      return { status: 503, body: { ok: false, errorTag: tag, message } };
    default:
      return { status: 500, body: { ok: false, errorTag: tag, message } };
  }
}

function validateDeclaredService(
  project: Project,
  service: string | undefined,
): { readonly configuredNames: readonly string[]; readonly refusal?: Response } {
  const configuredNames = listConfiguredServiceNames(project.config.services);
  if (service !== undefined && !configuredNames.includes(service)) {
    return {
      configuredNames,
      refusal: Response.json(
        {
          ok: false,
          errorTag: "ServiceNotConfiguredError",
          service,
          configured: configuredNames,
          message: `Service "${service}" is not declared in takten.json`,
        },
        { status: 400, headers: NO_STORE },
      ),
    };
  }
  return { configuredNames };
}

function parseLogsQuery(
  request: Request,
  project: Project,
): Result.Result<
  { readonly service: string; readonly tail: number; readonly follow: boolean },
  Response
> {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return Result.fail(new Response("Malformed URL", { status: 400 }));
  }
  if (
    url.searchParams.has("token") ||
    url.searchParams.has("access_token") ||
    url.searchParams.has("authorization")
  ) {
    return Result.fail(new Response("Credentials must not appear in URL query", { status: 403 }));
  }

  const rawParams = Object.create(null) as Record<string, string>;
  for (const key of url.searchParams.keys()) {
    const values = url.searchParams.getAll(key);
    if (values.length !== 1) {
      return Result.fail(new Response(`Duplicate query parameter "${key}"`, { status: 400 }));
    }
    rawParams[key] = values[0]!;
  }

  const decoded = Schema.decodeUnknownResult(LogsQuerySchema, { onExcessProperty: "error" })(
    rawParams,
  );
  if (Result.isFailure(decoded)) {
    return Result.fail(new Response(String(decoded.failure), { status: 400 }));
  }

  const { configuredNames, refusal } = validateDeclaredService(project, decoded.success.service);
  if (refusal) return Result.fail(refusal);
  if (!configuredNames.includes(decoded.success.service)) {
    return Result.fail(new Response("Unknown service", { status: 400 }));
  }

  const tail =
    decoded.success.tail !== undefined ? Number(decoded.success.tail) : DEFAULT_LOGS_TAIL;
  if (!Number.isInteger(tail) || tail < 1 || tail > MAX_LOGS_TAIL) {
    return Result.fail(
      new Response(`Invalid tail "${decoded.success.tail}": expected 1..${MAX_LOGS_TAIL}`, {
        status: 400,
      }),
    );
  }
  const follow = decoded.success.follow !== "false";
  return Result.succeed({ service: decoded.success.service, tail, follow });
}

interface LogsSocketData {
  readonly service: string;
  readonly tail: number;
  readonly follow: boolean;
  readonly releaseSlot: () => void;
}

interface ActiveLogSession {
  closed: boolean;
  fiber: Fiber.Fiber<unknown, unknown> | undefined;
  readonly done: Promise<void>;
}

export interface ServicesRoutesOptions {
  readonly session: Pick<LiveSession, "url" | "token" | "project">;
  readonly servicesLayer?: Layer.Layer<DockerRunner | ServiceProber>;
  readonly approvalFile?: string;
  readonly nowMs?: () => number;
  readonly resetTokenTtlMs?: number;
}

/**
 * Mounts authenticated local Docker services routes (`/api/services/*` and `/ws/services/logs`)
 * strictly behind `authGuard` ONLY when `takten.json` declares `services`.
 * Unconfigured projects mount zero routes and perform zero Docker calls.
 */
export const mountServicesRoutes = ({
  session,
  servicesLayer,
  approvalFile,
  nowMs = () => Date.now(),
  resetTokenTtlMs = DEFAULT_RESET_TOKEN_TTL_MS,
}: ServicesRoutesOptions): Effect.Effect<
  void,
  ProjectNotOpenError | DuplicateRegistrationError,
  Scope.Scope | ProjectServiceKey | ServerServiceKey
> =>
  Effect.gen(function* () {
    const projectService = yield* ProjectServiceKey;
    const server = yield* ServerServiceKey;
    const initialProject = yield* projectService.current;

    if (!hasConfiguredServices(initialProject.config.services)) {
      return;
    }

    const scope = yield* Effect.scope;
    const services = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(services);
    const runPromiseExit = Effect.runPromiseExitWith(services);
    const origin = new URL(session.url).origin;
    const auth = { origin, token: session.token };
    const owner = "services-routes";
    const mutationLock = Semaphore.makeUnsafe(1);
    const resetTokens = new ResetTokenStore(nowMs, resetTokenTtlMs);
    const activeLogSessions = new Map<EffectSocket<LogsSocketData>, ActiveLogSession>();
    const pendingLogCleanups = new Set<Promise<void>>();
    let reservedLogSlots = 0;

    let cachedLayerEnv: Context.Context<DockerRunner | ServiceProber> | undefined;
    let buildingLayerEnv: Promise<Context.Context<DockerRunner | ServiceProber>> | undefined;
    const getLayerEnv = async (): Promise<Context.Context<DockerRunner | ServiceProber>> => {
      if (cachedLayerEnv !== undefined) return cachedLayerEnv;
      if (buildingLayerEnv !== undefined) return buildingLayerEnv;
      const targetLayer = servicesLayer ?? createDefaultServicesLayer();
      const pending = runPromise(Layer.buildWithScope(targetLayer, scope)).then(
        (built) => {
          cachedLayerEnv = built;
          if (buildingLayerEnv === pending) {
            buildingLayerEnv = undefined;
          }
          return built;
        },
        (error) => {
          if (buildingLayerEnv === pending) {
            buildingLayerEnv = undefined;
          }
          throw error;
        },
      );
      buildingLayerEnv = pending;
      return pending;
    };

    const runWithDocker = async <A, E>(
      effect: Effect.Effect<A, E, DockerRunner | ServiceProber>,
    ): Promise<Exit.Exit<A, E>> => {
      const env = await getLayerEnv();
      return runPromiseExit(effect.pipe(Effect.provideContext(env)));
    };

    const currentProject = () => runPromise(projectService.current);

    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        resetTokens.clear();
        const sessions = [...activeLogSessions.values()];
        activeLogSessions.clear();
        for (const entry of sessions) {
          entry.closed = true;
          entry.fiber?.interruptUnsafe();
        }
        await Promise.allSettled(pendingLogCleanups);
      }),
    );

    const post = <A>(
      path: string,
      schema: Schema.Decoder<A, never>,
      handler: (body: A, project: Project) => Promise<Response>,
    ) =>
      server.route(
        path,
        async (request) => {
          const refused = refusePostRequest(request, auth);
          if (refused) return refused;
          const parsed = await decodeStrictJsonBody(request, schema, DEFAULT_JSON_BODY_MAX_BYTES);
          if (Result.isFailure(parsed)) return parsed.failure;
          const project = await currentProject();
          return handler(parsed.success, project);
        },
        owner,
      );

    yield* server.route(
      "/api/services/status",
      async (request) => {
        if (request.method !== "GET") return new Response("Use GET", { status: 405 });
        const refused = refuseBearerRequest(request, auth);
        if (refused) return refused;
        const originHeader = request.headers.get("origin");
        if (originHeader !== null && (originHeader.includes(",") || originHeader !== auth.origin)) {
          return new Response("This origin may not use the editor", { status: 403 });
        }
        const project = await currentProject();
        if (!hasConfiguredServices(project.config.services)) {
          return new Response("No services configured", { status: 404 });
        }
        const declared = new Set(listConfiguredServiceNames(project.config.services));
        const exit = await runWithDocker(servicesStatus(project));
        if (Exit.isFailure(exit)) {
          const err = extractTypedError(exit.cause);
          log.error("servicesStatus failed: {error}", { error: String(err) });
          const mapped = describeServicesFailure(err);
          return Response.json(mapped.body, { status: mapped.status, headers: NO_STORE });
        }
        const report = exit.value;
        return Response.json(
          {
            ok: true,
            configured: report.configured,
            ...(report.projectId !== undefined ? { projectId: report.projectId } : {}),
            ...(report.daemonId !== undefined ? { daemonId: report.daemonId } : {}),
            ...(report.approvedEndpoint !== undefined
              ? { approvedEndpoint: report.approvedEndpoint }
              : {}),
            services: report.services.filter((entry) => declared.has(entry.name)),
          },
          { headers: NO_STORE },
        );
      },
      owner,
    );

    yield* post("/api/services/start", StartServiceBodySchema, async (body, project) => {
      const { refusal } = validateDeclaredService(project, body.service);
      if (refusal) return refusal;
      return runPromise(
        mutationLock.withPermit(
          Effect.promise(async () => {
            const exit = await runWithDocker(
              servicesUp(project, {
                ...(body.service !== undefined ? { service: body.service } : {}),
                ...(body.approve !== undefined ? { approve: body.approve } : {}),
                ...(body.allowCustomServices !== undefined
                  ? { allowCustomServices: body.allowCustomServices }
                  : {}),
                ...(approvalFile !== undefined ? { approvalFile } : {}),
              }),
            );
            if (Exit.isFailure(exit)) {
              const err = extractTypedError(exit.cause);
              log.warn("servicesUp failed: {error}", { error: String(err) });
              const mapped = describeServicesFailure(err);
              return Response.json(mapped.body, { status: mapped.status, headers: NO_STORE });
            }
            return Response.json({ ok: true, report: exit.value }, { headers: NO_STORE });
          }),
        ),
      );
    });

    yield* post("/api/services/stop", StopServiceBodySchema, async (body, project) => {
      const { configuredNames, refusal } = validateDeclaredService(project, body.service);
      if (refusal) return refusal;
      const targets = body.service !== undefined ? [body.service] : configuredNames;
      return runPromise(
        mutationLock.withPermit(
          Effect.promise(async () => {
            const removedContainers: string[] = [];
            let networkRemoved = false;
            for (const name of targets) {
              const exit = await runWithDocker(servicesDown(project, { service: name }));
              if (Exit.isFailure(exit)) {
                const err = extractTypedError(exit.cause);
                log.warn("servicesDown failed for {service}: {error}", {
                  service: name,
                  error: String(err),
                });
                const mapped = describeServicesFailure(err);
                return Response.json(mapped.body, { status: mapped.status, headers: NO_STORE });
              }
              removedContainers.push(...exit.value.removedContainers);
              networkRemoved = networkRemoved || exit.value.networkRemoved;
            }
            return Response.json(
              { ok: true, report: { configured: true, removedContainers, networkRemoved } },
              { headers: NO_STORE },
            );
          }),
        ),
      );
    });

    yield* post("/api/services/reset/confirm", ResetConfirmBodySchema, async (body, project) => {
      const { refusal } = validateDeclaredService(project, body.service);
      if (refusal) return refusal;
      const targetService = body.service ?? null;
      const volume = body.volume ?? true;
      const issued = resetTokens.issue(targetService, volume);
      return Response.json(
        {
          ok: true,
          service: targetService,
          volume,
          confirmToken: issued.confirmToken,
          expiresAtMs: issued.expiresAtMs,
          ttlMs: issued.ttlMs,
        },
        { headers: NO_STORE },
      );
    });

    yield* post("/api/services/reset", ResetExecuteBodySchema, async (body, project) => {
      const { configuredNames, refusal } = validateDeclaredService(project, body.service);
      if (refusal) return refusal;
      const targetService = body.service ?? null;
      const volume = body.volume ?? true;

      // Guardrail 1: Two-phase one-time confirmation token bound to exact service & volume flag.
      const tokenCheck = resetTokens.consume(body.confirmToken, targetService, volume);
      if (!tokenCheck.ok) {
        return Response.json(
          {
            ok: false,
            errorTag: "ResetConfirmationError",
            code: tokenCheck.code,
            message: tokenCheck.message,
          },
          { status: 403, headers: NO_STORE },
        );
      }

      // Guardrail 2: Scope strictly to declared services + verify container/volume ownership labels via servicesReset.
      const targets = body.service !== undefined ? [body.service] : configuredNames;
      return runPromise(
        mutationLock.withPermit(
          Effect.promise(async () => {
            const removedContainers: string[] = [];
            const removedVolumes: string[] = [];
            let networkRemoved = false;
            for (const name of targets) {
              const exit = await runWithDocker(
                servicesReset(project, { service: name, volume, yes: true }),
              );
              if (Exit.isFailure(exit)) {
                const err = extractTypedError(exit.cause);
                log.warn("servicesReset failed for {service}: {error}", {
                  service: name,
                  error: String(err),
                });
                const mapped = describeServicesFailure(err);
                return Response.json(mapped.body, { status: mapped.status, headers: NO_STORE });
              }
              removedContainers.push(...exit.value.removedContainers);
              removedVolumes.push(...exit.value.removedVolumes);
              networkRemoved = networkRemoved || exit.value.networkRemoved;
            }
            return Response.json(
              {
                ok: true,
                report: { configured: true, removedContainers, removedVolumes, networkRemoved },
              },
              { headers: NO_STORE },
            );
          }),
        ),
      );
    });

    yield* server.socket<LogsSocketData>(
      "/ws/services/logs",
      {
        protocol: SERVICES_WS_PROTOCOL,
        maxQueuedMessages: WS_LOG_MAX_QUEUED_MESSAGES,
        maxQueuedBytes: WS_LOG_MAX_QUEUED_BYTES,
        upgrade: async (request) => {
          const refused = refuseEditorWsUpgrade(request, {
            origin,
            protocol: SERVICES_WS_PROTOCOL,
            token: session.token,
          });
          if (refused) return refused;
          const project = await currentProject();
          const parsed = parseLogsQuery(request, project);
          if (Result.isFailure(parsed)) return parsed.failure;
          if (reservedLogSlots >= MAX_CONCURRENT_LOG_STREAMS) {
            return new Response("Too many concurrent log streams", {
              status: 429,
              headers: NO_STORE,
            });
          }
          reservedLogSlots += 1;
          let released = false;
          const releaseSlot = () => {
            if (released) return;
            released = true;
            reservedLogSlots = Math.max(0, reservedLogSlots - 1);
          };
          return acceptSocketUpgrade(
            { ...parsed.success, releaseSlot },
            { protocol: SERVICES_WS_PROTOCOL },
          );
        },
        abortUpgrade: (data) => {
          data.releaseSlot();
        },
        open: (socket) => {
          const { service, tail, follow, releaseSlot } = socket.data;
          try {
            let resolveDone!: () => void;
            const done = new Promise<void>((resolve) => {
              resolveDone = resolve;
            });
            pendingLogCleanups.add(done);
            void done.finally(() => {
              pendingLogCleanups.delete(done);
            });
            const entry: ActiveLogSession = {
              closed: false,
              fiber: undefined,
              done,
            };
            activeLogSessions.set(socket, entry);

            const streamEffect = Effect.gen(function* () {
              if (entry.closed) return;
              const project = yield* projectService.current;
              const env = yield* Effect.promise(() => getLayerEnv());
              if (entry.closed) return;

              const exit = yield* Effect.exit(
                servicesLogs(project, service, {
                  tail,
                  follow,
                  onLine: (line) => {
                    if (entry.closed) return;
                    socket.send(JSON.stringify({ type: "line", line: truncateLogLine(line) }));
                  },
                }).pipe(Effect.provideContext(env)),
              );

              if (entry.closed) return;
              if (Exit.isSuccess(exit)) {
                socket.send(JSON.stringify({ type: "end" }));
                socket.close(1000, "stream ended");
              } else if (!Cause.hasInterruptsOnly(exit.cause)) {
                const err = extractTypedError(exit.cause);
                const mapped = describeServicesFailure(err);
                const errorTag =
                  typeof mapped.body.errorTag === "string" ? mapped.body.errorTag : "LogsError";
                const message =
                  typeof mapped.body.message === "string" ? mapped.body.message : String(err);
                log.warn("servicesLogs failed for {service}: {error}", { service, error: message });
                socket.send(JSON.stringify({ type: "error", errorTag, message }));
                socket.close(1011, "services logs failed");
              }
            });

            void runPromiseExit(
              Effect.withFiber((fiber) => {
                entry.fiber = fiber;
                if (entry.closed) {
                  fiber.interruptUnsafe();
                }
                return streamEffect;
              }).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    activeLogSessions.delete(socket);
                    releaseSlot();
                    resolveDone();
                  }),
                ),
              ),
            );
          } catch (error) {
            releaseSlot();
            throw error;
          }
        },
        close: (socket) => {
          const entry = activeLogSessions.get(socket);
          if (!entry) return;
          entry.closed = true;
          activeLogSessions.delete(socket);
          entry.fiber?.interruptUnsafe();
        },
      },
      owner,
    );
  });

export const servicesRoutes = (options: ServicesRoutesOptions) =>
  definePlugin({
    name: "services-routes",
    requires: [ProjectServiceKey, ServerServiceKey],
    layer: () => Layer.effectDiscard(mountServicesRoutes(options)),
  });
