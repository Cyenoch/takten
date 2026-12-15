import { createHash, createHmac, randomBytes } from "node:crypto";
import { connect } from "node:net";
import { Context, Effect, Layer, Option, Schedule } from "effect";

import { compareCodeUnit, hasControlChar } from "../pathPolicy";
import type { CustomServiceProbe } from "../project";
import { dockerExec, DockerRunner } from "./docker";
import { ServicesProbeError } from "./errors";
import { redactSecrets } from "./security";

export interface PostgresProbeSpec {
  readonly kind: "postgres";
  readonly service: string;
  readonly approvedEndpoint: string;
  readonly containerName: string;
  readonly hostPort: number;
  readonly user: string;
  readonly database: string;
  readonly databaseUrl: string;
}

export interface RedisProbeSpec {
  readonly kind: "redis";
  readonly service: string;
  readonly hostPort: number;
  readonly password: string;
}

export interface RustfsProbeSpec {
  readonly kind: "rustfs";
  readonly service: string;
  readonly hostPort: number;
  readonly accessKey: string;
  readonly secretKey: string;
  readonly buckets: readonly string[];
  /** Per-request HTTP timeout in milliseconds (defaults to 5000ms). */
  readonly requestTimeoutMs?: number;
}

export interface CustomProbeTarget {
  readonly kind: "custom";
  readonly service: string;
  readonly approvedEndpoint: string;
  readonly containerName: string;
  readonly hostPort: number;
  readonly probe: CustomServiceProbe;
}

export type ServiceProbeSpec =
  PostgresProbeSpec | RedisProbeSpec | RustfsProbeSpec | CustomProbeTarget;

export interface ServiceProberShape {
  /** Executes a single readiness attempt against the real mapped `127.0.0.1:<hostPort>` and credentials. */
  readonly probeOnce: (spec: ServiceProbeSpec) => Effect.Effect<void, string, DockerRunner>;
}

const DEFAULT_PROBE_TIMEOUT_MS = 45_000;
const RUSTFS_PROBE_REQUEST_TIMEOUT_MS = 5_000;
const RUSTFS_PROBE_CLEANUP_TIMEOUT_MS = 2_000;

function sha256Hex(data: string | Uint8Array): string {
  return typeof data === "string"
    ? createHash("sha256").update(data, "utf8").digest("hex")
    : createHash("sha256").update(data).digest("hex");
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

/** Strict RFC 3986 percent-encoding (also encodes `!`, `'`, `(`, `)`, `*`). */
export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function canonicalizeQuery(
  query: string | Readonly<Record<string, string | undefined>> | undefined,
): string {
  if (query === undefined || query === "") return "";
  const pairs: [string, string][] = [];
  if (typeof query === "string") {
    const trimmed = query.startsWith("?") ? query.slice(1) : query;
    for (const part of trimmed.split("&")) {
      if (part.length === 0) continue;
      const eq = part.indexOf("=");
      const rawKey = eq >= 0 ? part.slice(0, eq) : part;
      const rawVal = eq >= 0 ? part.slice(eq + 1) : "";
      pairs.push([
        encodeRfc3986(decodeURIComponent(rawKey)),
        encodeRfc3986(decodeURIComponent(rawVal)),
      ]);
    }
  } else {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined) continue;
      pairs.push([encodeRfc3986(k), encodeRfc3986(v)]);
    }
  }
  pairs.sort((a, b) => compareCodeUnit(a[0], b[0]) || compareCodeUnit(a[1], b[1]));
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

export interface SignS3RequestParams {
  readonly method: "GET" | "HEAD" | "PUT" | "POST" | "DELETE";
  readonly host: string;
  readonly path: string;
  readonly query?: string | Readonly<Record<string, string | undefined>>;
  readonly payload?: string | Uint8Array;
  readonly payloadHash?: string;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly accessKey: string;
  readonly secretKey: string;
  readonly sessionToken?: string;
  readonly region: string;
  readonly now: Date;
}

const RFC7230_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PROTECTED_SIGV4_HEADERS = new Set([
  "host",
  "authorization",
  "x-amz-content-sha256",
  "x-amz-date",
  "x-amz-security-token",
]);

function hasControlOrSpace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hasDisallowedHeaderValueChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09) || code === 0x7f) return true;
  }
  return false;
}

/** AWS Signature V4 signer supporting query strings, payload hashes, and custom `x-amz-*` headers. */
export function signS3Request(params: SignS3RequestParams): Record<string, string> {
  if (params.host.length === 0 || hasControlOrSpace(params.host)) {
    throw new Error(
      "[services] signS3Request invalid host: must be non-empty without whitespace or control characters",
    );
  }
  if (!params.path.startsWith("/") || hasControlChar(params.path)) {
    throw new Error(
      '[services] signS3Request invalid path: must start with "/" and contain no control characters',
    );
  }
  if (
    params.region.length === 0 ||
    params.region.includes("/") ||
    hasControlOrSpace(params.region)
  ) {
    throw new Error(
      "[services] signS3Request invalid region: must be non-empty without slashes, whitespace, or control characters",
    );
  }
  if (
    params.payloadHash !== undefined &&
    (params.payloadHash.length === 0 || hasControlOrSpace(params.payloadHash))
  ) {
    throw new Error(
      "[services] signS3Request invalid payloadHash: must be non-empty without whitespace or control characters",
    );
  }

  const amzDate = params.now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash =
    params.payloadHash ??
    (params.payload !== undefined ? sha256Hex(params.payload) : sha256Hex(""));
  const canonicalQuery = canonicalizeQuery(params.query);

  const headerMap = new Map<string, string>([
    ["host", params.host],
    ["x-amz-content-sha256", payloadHash],
    ["x-amz-date", amzDate],
  ]);
  if (params.sessionToken !== undefined) {
    const trimmedToken = params.sessionToken.trim();
    if (trimmedToken.length === 0 || hasDisallowedHeaderValueChar(params.sessionToken)) {
      throw new Error(
        "[services] signS3Request invalid sessionToken: must be non-empty without control characters or CR/LF",
      );
    }
    headerMap.set("x-amz-security-token", trimmedToken);
  }
  if (params.extraHeaders !== undefined) {
    for (const [rawKey, rawVal] of Object.entries(params.extraHeaders)) {
      if (!RFC7230_HEADER_NAME_RE.test(rawKey)) {
        throw new Error(
          "[services] signS3Request invalid extraHeaders key: must be a valid RFC 7230 header token",
        );
      }
      if (hasDisallowedHeaderValueChar(rawVal)) {
        throw new Error(
          `[services] signS3Request invalid extraHeaders value for "${rawKey.toLowerCase()}": control characters and CR/LF are forbidden`,
        );
      }
      const key = rawKey.toLowerCase();
      if (PROTECTED_SIGV4_HEADERS.has(key)) continue;
      headerMap.set(key, rawVal.trim().replace(/[ \t]+/g, " "));
    }
  }

  const sortedKeys = [...headerMap.keys()].sort(compareCodeUnit);
  const canonicalHeaders = sortedKeys.map((key) => `${key}:${headerMap.get(key)!}\n`).join("");
  const signedHeaders = sortedKeys.join(";");
  const canonicalRequest = [
    params.method,
    params.path,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");
  const credentialScope = `${dateStamp}/${params.region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmac(`AWS4${params.secretKey}`, dateStamp);
  const kRegion = hmac(kDate, params.region);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

  const out: Record<string, string> = {};
  for (const key of sortedKeys) {
    if (key === "host") continue;
    out[key] = headerMap.get(key)!;
  }
  out.Authorization = `AWS4-HMAC-SHA256 Credential=${params.accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return out;
}

function encodeRespCommand(parts: readonly string[]): string {
  let out = `*${parts.length}\r\n`;
  for (const part of parts) {
    out += `$${Buffer.byteLength(part, "utf8")}\r\n${part}\r\n`;
  }
  return out;
}

function probeTcpConnect(hostPort: number): Effect.Effect<void, string> {
  return Effect.callback<void, string>((resume) => {
    const socket = connect({ host: "127.0.0.1", port: hostPort });
    let settled = false;
    const finish = (err?: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resume(err === undefined ? Effect.void : Effect.fail(err));
    };
    socket.setTimeout(2_000, () => finish(`TCP connect to 127.0.0.1:${hostPort} timed out`));
    socket.once("connect", () => finish());
    socket.once("error", (error) => finish(error.message));
    return Effect.sync(() => {
      settled = true;
      socket.destroy();
    });
  });
}

function probeRedisLive(spec: RedisProbeSpec): Effect.Effect<void, string> {
  return Effect.callback<void, string>((resume) => {
    const socket = connect({ host: "127.0.0.1", port: spec.hostPort });
    let settled = false;
    let buffer = "";
    const finish = (err?: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resume(err === undefined ? Effect.void : Effect.fail(err));
    };
    socket.setTimeout(2_000, () => finish(`Redis probe on 127.0.0.1:${spec.hostPort} timed out`));
    socket.once("connect", () => {
      const commands =
        spec.password.length > 0
          ? encodeRespCommand(["AUTH", spec.password]) + encodeRespCommand(["PING"])
          : encodeRespCommand(["PING"]);
      socket.write(commands);
    });
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (buffer.includes("-WRONGPASS") || buffer.includes("-NOAUTH") || buffer.includes("-ERR")) {
        finish(`Redis returned error: ${buffer.trim()}`);
        return;
      }
      if (buffer.includes("+PONG")) {
        finish();
      }
    });
    socket.once("error", (error) => finish(error.message));
    return Effect.sync(() => {
      settled = true;
      socket.destroy();
    });
  });
}

function probePostgresLive(spec: PostgresProbeSpec): Effect.Effect<void, string, DockerRunner> {
  return Effect.gen(function* () {
    const ready = yield* dockerExec(
      spec.approvedEndpoint,
      ["exec", spec.containerName, "pg_isready", "-U", spec.user, "-d", spec.database],
      { timeoutMs: 5_000 },
    ).pipe(Effect.mapError((err) => err.message));
    if (ready.exitCode !== 0) {
      return yield* Effect.fail(
        `pg_isready exited ${ready.exitCode}: ${ready.stderr || ready.stdout}`,
      );
    }

    // Verify the actual mapped host port and password with `SELECT 1` via Bun's native SQL client.
    yield* Effect.tryPromise({
      try: async () => {
        const sql = new Bun.SQL(spec.databaseUrl);
        try {
          const rows = await sql`SELECT 1 AS ok`;
          if (!Array.isArray(rows) || rows.length === 0) {
            throw new Error("SELECT 1 returned no rows");
          }
        } finally {
          await sql.close();
        }
      },
      catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
    });
  });
}

function probeRustfsLive(spec: RustfsProbeSpec): Effect.Effect<void, string> {
  return Effect.tryPromise({
    try: async (signal) => {
      const host = `127.0.0.1:${spec.hostPort}`;
      const base = `http://${host}`;
      const region = "us-east-1";
      const requestTimeoutMs = spec.requestTimeoutMs ?? RUSTFS_PROBE_REQUEST_TIMEOUT_MS;
      const requestSignal = (): AbortSignal =>
        AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]);

      // Stage 1: process liveness (/health)
      const health = await fetch(`${base}/health`, { signal: requestSignal() });
      if (health.status !== 200) {
        throw new Error(`RustFS /health returned HTTP ${health.status}`);
      }

      // Stage 2: storage readiness (/health/ready)
      const ready = await fetch(`${base}/health/ready`, { signal: requestSignal() });
      if (ready.status !== 200) {
        throw new Error(`RustFS /health/ready returned HTTP ${ready.status}`);
      }

      // Stage 3a: SigV4 authenticated ListBuckets
      const listHeaders = signS3Request({
        method: "GET",
        host,
        path: "/",
        accessKey: spec.accessKey,
        secretKey: spec.secretKey,
        region,
        now: new Date(),
      });
      const listRes = await fetch(`${base}/`, {
        method: "GET",
        headers: listHeaders,
        signal: requestSignal(),
      });
      if (listRes.status !== 200) {
        throw new Error(`RustFS authenticated ListBuckets returned HTTP ${listRes.status}`);
      }

      if (spec.buckets.length === 0) {
        return;
      }

      // Stage 3b: Idempotently ensure declared buckets exist via HEAD/PUT.
      for (const bucket of spec.buckets) {
        const path = `/${encodeURIComponent(bucket)}`;
        const headHeaders = signS3Request({
          method: "HEAD",
          host,
          path,
          accessKey: spec.accessKey,
          secretKey: spec.secretKey,
          region,
          now: new Date(),
        });
        const headRes = await fetch(`${base}${path}`, {
          method: "HEAD",
          headers: headHeaders,
          signal: requestSignal(),
        });
        if (headRes.status === 200) continue;
        if (headRes.status !== 404) {
          throw new Error(`RustFS HEAD ${path} returned HTTP ${headRes.status}`);
        }
        const putHeaders = signS3Request({
          method: "PUT",
          host,
          path,
          accessKey: spec.accessKey,
          secretKey: spec.secretKey,
          region,
          now: new Date(),
        });
        const putRes = await fetch(`${base}${path}`, {
          method: "PUT",
          headers: putHeaders,
          signal: requestSignal(),
        });
        if (putRes.status !== 200 && putRes.status !== 409) {
          throw new Error(`RustFS PUT ${path} returned HTTP ${putRes.status}`);
        }
      }

      // Stage 3c: Small single-part write -> stat -> delete round-trip on the first declared bucket.
      const firstBucket = spec.buckets[0]!;
      const probeKey = `.takten-probe-${randomBytes(8).toString("hex")}`;
      const probePath = `/${encodeURIComponent(firstBucket)}/${encodeURIComponent(probeKey)}`;
      const probeBody = "takten-rustfs-probe";
      const expectedBytes = Buffer.byteLength(probeBody, "utf8");

      const putObjHeaders = signS3Request({
        method: "PUT",
        host,
        path: probePath,
        payload: probeBody,
        extraHeaders: { "content-type": "text/plain" },
        accessKey: spec.accessKey,
        secretKey: spec.secretKey,
        region,
        now: new Date(),
      });
      const putObjRes = await fetch(`${base}${probePath}`, {
        method: "PUT",
        headers: putObjHeaders,
        body: probeBody,
        signal: requestSignal(),
      });
      if (putObjRes.status !== 200 && putObjRes.status !== 201) {
        throw new Error(`RustFS PUT ${probePath} returned HTTP ${putObjRes.status}`);
      }

      let deleted = false;
      const deleteProbeObject = async (strict: boolean): Promise<void> => {
        const delHeaders = signS3Request({
          method: "DELETE",
          host,
          path: probePath,
          accessKey: spec.accessKey,
          secretKey: spec.secretKey,
          region,
          now: new Date(),
        });
        const delSignal = strict
          ? requestSignal()
          : AbortSignal.timeout(RUSTFS_PROBE_CLEANUP_TIMEOUT_MS);
        const delRes = await fetch(`${base}${probePath}`, {
          method: "DELETE",
          headers: delHeaders,
          signal: delSignal,
        });
        deleted = true;
        if (strict && delRes.status !== 204 && delRes.status !== 200) {
          throw new Error(`RustFS DELETE ${probePath} returned HTTP ${delRes.status}`);
        }
      };

      try {
        const statHeaders = signS3Request({
          method: "HEAD",
          host,
          path: probePath,
          accessKey: spec.accessKey,
          secretKey: spec.secretKey,
          region,
          now: new Date(),
        });
        const statRes = await fetch(`${base}${probePath}`, {
          method: "HEAD",
          headers: statHeaders,
          signal: requestSignal(),
        });
        if (statRes.status !== 200) {
          throw new Error(`RustFS HEAD ${probePath} returned HTTP ${statRes.status}`);
        }
        const contentLength = statRes.headers.get("content-length");
        if (contentLength !== null && Number(contentLength) !== expectedBytes) {
          throw new Error(
            `RustFS HEAD ${probePath} returned unexpected content-length ${contentLength} (expected ${expectedBytes})`,
          );
        }
        await deleteProbeObject(true);
      } finally {
        if (!deleted) {
          await deleteProbeObject(false).catch(() => {});
        }
      }
    },
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });
}

function probeCustomLive(spec: CustomProbeTarget): Effect.Effect<void, string, DockerRunner> {
  switch (spec.probe.kind) {
    case "tcp":
      return probeTcpConnect(spec.hostPort);
    case "http": {
      const { path, expectedStatus } = spec.probe;
      return Effect.tryPromise({
        try: async (signal) => {
          const res = await fetch(`http://127.0.0.1:${spec.hostPort}${path}`, { signal });
          if (res.status !== expectedStatus) {
            throw new Error(
              `HTTP probe ${path} returned ${res.status} (expected ${expectedStatus})`,
            );
          }
        },
        catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
      });
    }
    case "exec": {
      const { command } = spec.probe;
      return dockerExec(spec.approvedEndpoint, ["exec", spec.containerName, ...command], {
        timeoutMs: 5_000,
      }).pipe(
        Effect.mapError((err) => err.message),
        Effect.flatMap((res) =>
          res.exitCode === 0
            ? Effect.void
            : Effect.fail(`exec probe exited ${res.exitCode}: ${res.stderr || res.stdout}`),
        ),
      );
    }
  }
}

/** Injectable service executing real mapped-port & real-credential readiness probes. */
export class ServiceProber extends Context.Service<ServiceProber, ServiceProberShape>()(
  "@takten/tools-host/ServiceProber",
) {
  static readonly live: Layer.Layer<ServiceProber> = Layer.succeed(ServiceProber, {
    probeOnce: (spec) => {
      switch (spec.kind) {
        case "postgres":
          return probePostgresLive(spec);
        case "redis":
          return probeRedisLive(spec);
        case "rustfs":
          return probeRustfsLive(spec);
        case "custom":
          return probeCustomLive(spec);
      }
    },
  });
}

/**
 * Retries `ServiceProber.probeOnce(spec)` with Effect `Schedule` (exponential backoff starting at 200ms,
 * capped at 1000ms, overall timeout default 45s). On failure/timeout, attaches the redacted tail of container logs.
 */
export const waitForServiceReady = (
  spec: ServiceProbeSpec,
  options: {
    readonly approvedEndpoint: string;
    readonly containerName: string;
    readonly secretValues: readonly string[];
    readonly timeoutMs?: number;
  },
): Effect.Effect<void, ServicesProbeError, ServiceProber | DockerRunner> =>
  Effect.gen(function* () {
    const prober = yield* ServiceProber;
    const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    let attempts = 0;
    let lastError = "service did not become ready";

    const backoff = Schedule.min([Schedule.exponential("200 millis"), Schedule.spaced("1 second")]);

    const attemptEffect = Effect.suspend(() => {
      attempts++;
      return prober.probeOnce(spec).pipe(
        Effect.tapError((err) =>
          Effect.sync(() => {
            lastError = err;
          }),
        ),
      );
    });

    const outcome = yield* attemptEffect.pipe(
      Effect.retry(backoff),
      Effect.timeoutOption(`${timeoutMs} millis`),
      Effect.catch(() => Effect.succeed(Option.none<void>())),
    );

    if (Option.isSome(outcome)) return;

    const logsRes = yield* dockerExec(
      options.approvedEndpoint,
      ["logs", "--tail", "30", options.containerName],
      { timeoutMs: 5_000 },
    ).pipe(Effect.catch(() => Effect.succeed({ exitCode: 1, stdout: "", stderr: "" })));
    const combinedLogs = redactSecrets(
      [logsRes.stdout, logsRes.stderr].filter(Boolean).join("\n").trim(),
      options.secretValues,
    );
    const redactedErr = redactSecrets(lastError, options.secretValues);

    return yield* new ServicesProbeError({
      service: spec.service,
      hostPort: spec.hostPort,
      attempts,
      logs: combinedLogs,
      message:
        `[services] "${spec.service}" did not become ready on 127.0.0.1:${spec.hostPort} ` +
        `within ${timeoutMs}ms (${attempts} attempts): ${redactedErr}` +
        (combinedLogs.length > 0
          ? `\n--- container logs (last 30 lines) ---\n${combinedLogs}`
          : ""),
    });
  });
