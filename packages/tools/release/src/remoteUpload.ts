import { createHash, createHmac } from "node:crypto";
import { lstat } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isRemoteFile } from "@takten/build";
import { logger } from "@takten/log";
import {
  compareCodeUnit,
  encodeRfc3986,
  hasControlChar,
  signS3Request as signSigV4S3Request,
} from "@takten/tools-host";
import {
  Clock,
  Config,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Option,
  Redacted,
  Schedule,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import {
  AWS_ACCESS_KEY_ID_ENV,
  AWS_SECRET_ACCESS_KEY_ENV,
  AWS_SESSION_TOKEN_ENV,
  COS_SECRET_ID_ENV,
  COS_SECRET_KEY_ENV,
  COS_SESSION_TOKEN_ENV,
  S3_ACCESS_KEY_ID_ENV,
  S3_SECRET_ACCESS_KEY_ENV,
  S3_SESSION_TOKEN_ENV,
} from "./env";
import { errorMessage, ReleaseError } from "./errors";
import type { Manifest } from "./manifest";

export { encodeRfc3986 };

const log = logger("release");

export type RemoteStorageProvider = "s3" | "cos";

export const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
export const COS_DEFAULT_MULTIPART_THRESHOLD_BYTES = 2 * 1024 * 1024;
export const COS_MIN_MULTIPART_PART_SIZE_BYTES = 1 * 1024 * 1024;
export const S3_DEFAULT_MULTIPART_THRESHOLD_BYTES = 5 * 1024 * 1024;
export const S3_MIN_MULTIPART_PART_SIZE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_UPLOAD_CONCURRENCY = 6;

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MIN_BANDWIDTH_BYTES_PER_SEC = 64 * 1024;
const DEFAULT_MAX_RETRIES = 4;
const DEFAULT_RETRY_BASE_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 15_000;
const COS_SIGN_WINDOW_SECONDS = 600;

/** Matches the exact lower-case naming contract written by `@takten/build`'s `remoteName`. */
export const REMOTE_NAME_PATTERN = /^[0-9a-f]{8}-\d+(?:\.[0-9a-z_]+)?$/;

const BUCKET_NAME_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const RFC7230_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PROTECTED_UPLOAD_HEADERS = new Set([
  "host",
  "authorization",
  "x-amz-date",
  "x-amz-content-sha256",
  "x-amz-security-token",
  "x-cos-security-token",
]);

const S3_BUCKET_ENV = "S3_BUCKET";
const S3_REGION_ENV = "S3_REGION";
const AWS_REGION_ENV = "AWS_REGION";
const S3_ENDPOINT_ENV = "S3_ENDPOINT";
const AWS_ENDPOINT_URL_ENV = "AWS_ENDPOINT_URL";
const S3_FORCE_PATH_STYLE_ENV = "S3_FORCE_PATH_STYLE";

const COS_BUCKET_ENV = "COS_BUCKET";
const COS_REGION_ENV = "COS_REGION";
const COS_ACCELERATE_ENV = "COS_ACCELERATE";
const COS_ENDPOINT_ENV = "COS_ENDPOINT";

const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const TRANSIENT_ERROR_CODES = new Set([
  "UserNetworkTooSlow",
  "SlowDown",
  "RequestTimeout",
  "ServiceUnavailable",
  "InternalError",
  "OperationAborted",
]);

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".xml": "application/xml",
  ".ktx": "application/octet-stream",
  ".ktx2": "application/octet-stream",
  ".astc": "application/octet-stream",
  ".bin": "application/octet-stream",
  ".dat": "application/octet-stream",
};

export interface S3UploadConfig {
  readonly provider: "s3";
  readonly bucket: string;
  readonly region: string;
  readonly accessKeyId: Redacted.Redacted<string>;
  readonly secretAccessKey: Redacted.Redacted<string>;
  readonly sessionToken?: Redacted.Redacted<string>;
  readonly endpoint?: string;
  readonly forcePathStyle: boolean;
}

export interface CosUploadConfig {
  readonly provider: "cos";
  readonly bucket: string;
  readonly region: string;
  readonly secretId: Redacted.Redacted<string>;
  readonly secretKey: Redacted.Redacted<string>;
  readonly sessionToken?: Redacted.Redacted<string>;
  readonly accelerate: boolean;
  readonly endpoint?: string;
}

export type RemoteStorageConfig = S3UploadConfig | CosUploadConfig;

export interface RemoteUploadOptions {
  /** Explicit provider selection (`"s3"` or `"cos"`). Auto-detected when omitted if unambiguous. */
  readonly provider?: RemoteStorageProvider;
  /** Explicit provider configuration (skips reading environment via Effect `Config`). */
  readonly config?: RemoteStorageConfig;
  /** Override object key prefix (defaults to pathname derived from `manifest.remote.url`). */
  readonly prefix?: string;
  /** Bounded concurrent object uploads (`1..32`, default `6`). */
  readonly concurrency?: number;
  /** Object size threshold in bytes for switching to multipart upload (defaults: `5 MiB` for S3, `2 MiB` for COS). */
  readonly multipartThresholdBytes?: number;
  /** Multipart chunk size in bytes (min/default: `5 MiB` for S3, `1 MiB` for COS). */
  readonly multipartPartSizeBytes?: number;
  /** Minimum per-request timeout in milliseconds (default `30_000`). */
  readonly requestTimeoutMs?: number;
  /** Minimum expected upload throughput in bytes/sec for dynamic timeouts (default `64 KiB/s`). */
  readonly minBandwidthBytesPerSec?: number;
  /** Maximum retries on transient errors (default `4`). */
  readonly maxRetries?: number;
  /** Initial exponential backoff delay in milliseconds (default `500`). */
  readonly retryBaseDelayMs?: number;
}

export interface RemoteUploadSummary {
  readonly provider: RemoteStorageProvider;
  readonly bucket: string;
  readonly prefix: string;
  readonly target: string;
  readonly total: number;
  readonly uploaded: number;
  readonly skipped: number;
  readonly uploadedBytes: number;
  readonly totalBytes: number;
}

export interface SignedHttpRequest {
  readonly method: "HEAD" | "PUT" | "POST" | "DELETE";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

export interface S3UploadSignInput {
  readonly method: "HEAD" | "PUT" | "POST" | "DELETE";
  readonly config: S3UploadConfig;
  readonly objectKey: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
  readonly now?: Date;
}

export interface CosSignRequestInput {
  readonly method: "HEAD" | "PUT" | "POST" | "DELETE";
  readonly config: CosUploadConfig;
  readonly objectKey: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly nowSeconds?: number;
  readonly expiresSeconds?: number;
}

/** Accurate MIME type for a remote asset filename. */
export function contentTypeForRemoteFile(name: string): string {
  return CONTENT_TYPES[extname(name).toLowerCase()] ?? "application/octet-stream";
}

function sha1Hex(data: string | Uint8Array): string {
  return createHash("sha1").update(data).digest("hex");
}

function md5Digest(data: Uint8Array): Buffer {
  return createHash("md5").update(data).digest();
}

function hmacSha1Hex(key: string, data: string): string {
  return createHmac("sha1", key).update(data).digest("hex");
}

function hasDisallowedHeaderValueChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09) || code === 0x7f) return true;
  }
  return false;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]" || lower === "::1";
}

function encodeObjectPath(key: string): string {
  return key.split("/").map(encodeRfc3986).join("/");
}

function validateBucketName(bucket: string, label = "bucket"): string | undefined {
  if (!BUCKET_NAME_RE.test(bucket) || bucket.includes("..")) {
    return `${label} "${bucket}" must match /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/ and cannot contain ".."`;
  }
  return undefined;
}

function validateRegionName(region: string, label = "region"): string | undefined {
  if (!REGION_NAME_RE.test(region)) {
    return `${label} "${region}" must match /^[a-z0-9][a-z0-9-]{0,62}$/`;
  }
  return undefined;
}

function validateSecretField(secret: Redacted.Redacted<string>, label: string): string | undefined {
  const raw = Redacted.value(secret);
  if (raw.trim().length === 0 || hasDisallowedHeaderValueChar(raw)) {
    return `${label} must be non-empty without control characters or CR/LF`;
  }
  return undefined;
}

interface ParsedEndpoint {
  readonly origin: string;
  readonly protocol: string;
  readonly host: string;
  readonly rawBasePath: string;
  readonly encodedBasePath: string;
}

function parseValidatedEndpoint(
  raw: string,
  label: string,
):
  | { readonly ok: true; readonly value: ParsedEndpoint }
  | { readonly ok: false; readonly reason: string } {
  if (
    raw.length === 0 ||
    hasControlChar(raw) ||
    /\s/.test(raw) ||
    raw.includes("\\") ||
    /[?#]/.test(raw)
  ) {
    return {
      ok: false,
      reason: `${label} cannot contain whitespace, control characters, backslashes, "?" or "#"`,
    };
  }
  const schemeIdx = raw.indexOf("://");
  if (schemeIdx <= 0) {
    return { ok: false, reason: `${label} must be a valid https:// URL` };
  }
  const slashAfterAuth = raw.indexOf("/", schemeIdx + 3);
  if (slashAfterAuth >= 0) {
    const rawPath = raw.slice(slashAfterAuth);
    for (const seg of rawPath.split("/")) {
      if (seg === "." || seg === "..") {
        return { ok: false, reason: `${label} pathname cannot contain "." or ".." segments` };
      }
      let decodedSeg: string;
      try {
        decodedSeg = decodeURIComponent(seg);
      } catch {
        return { ok: false, reason: `${label} has invalid percent-encoding in pathname` };
      }
      if (
        decodedSeg === "." ||
        decodedSeg === ".." ||
        decodedSeg.includes("/") ||
        decodedSeg.includes("\\") ||
        hasControlChar(decodedSeg)
      ) {
        return {
          ok: false,
          reason: `${label} pathname cannot contain ".", "..", slashes, backslashes, or control characters`,
        };
      }
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, reason: `${label} must be a valid https:// URL` };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, reason: `${label} cannot contain userinfo ("@")` };
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    return { ok: false, reason: `${label} cannot contain query or fragment` };
  }
  if (parsed.protocol === "http:") {
    if (!isLoopbackHost(parsed.hostname)) {
      return {
        ok: false,
        reason: `${label} must use https:// (http:// is only allowed for localhost, 127.0.0.1, or [::1])`,
      };
    }
  } else if (parsed.protocol !== "https:") {
    return { ok: false, reason: `${label} must use https://` };
  }

  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  const decodedSegments: string[] = [];
  if (trimmedPath.length > 0) {
    for (const seg of trimmedPath.slice(1).split("/")) {
      if (seg === "") {
        return { ok: false, reason: `${label} pathname cannot contain empty segments` };
      }
      let decodedSeg: string;
      try {
        decodedSeg = decodeURIComponent(seg);
      } catch {
        return { ok: false, reason: `${label} has invalid percent-encoding in pathname` };
      }
      if (
        decodedSeg === "." ||
        decodedSeg === ".." ||
        decodedSeg.includes("/") ||
        decodedSeg.includes("\\") ||
        hasControlChar(decodedSeg)
      ) {
        return {
          ok: false,
          reason: `${label} pathname cannot contain ".", "..", slashes, backslashes, or control characters`,
        };
      }
      decodedSegments.push(decodedSeg);
    }
  }

  const rawBasePath = decodedSegments.length === 0 ? "" : `/${decodedSegments.join("/")}`;
  const encodedBasePath =
    decodedSegments.length === 0 ? "" : `/${decodedSegments.map(encodeRfc3986).join("/")}`;
  return {
    ok: true,
    value: {
      origin: parsed.origin,
      protocol: parsed.protocol,
      host: parsed.host,
      rawBasePath,
      encodedBasePath,
    },
  };
}

function validateConfigSync(config: RemoteStorageConfig): string | undefined {
  const bucketErr = validateBucketName(
    config.bucket,
    config.provider === "s3" ? S3_BUCKET_ENV : COS_BUCKET_ENV,
  );
  if (bucketErr !== undefined) return bucketErr;
  const regionErr = validateRegionName(
    config.region,
    config.provider === "s3" ? S3_REGION_ENV : COS_REGION_ENV,
  );
  if (regionErr !== undefined) return regionErr;
  if (config.endpoint !== undefined) {
    const ep = parseValidatedEndpoint(
      config.endpoint,
      config.provider === "s3" ? S3_ENDPOINT_ENV : COS_ENDPOINT_ENV,
    );
    if (!ep.ok) return ep.reason;
  }
  if (config.provider === "s3") {
    const akErr = validateSecretField(config.accessKeyId, S3_ACCESS_KEY_ID_ENV);
    if (akErr !== undefined) return akErr;
    const skErr = validateSecretField(config.secretAccessKey, S3_SECRET_ACCESS_KEY_ENV);
    if (skErr !== undefined) return skErr;
    if (config.sessionToken !== undefined) {
      const tokErr = validateSecretField(config.sessionToken, S3_SESSION_TOKEN_ENV);
      if (tokErr !== undefined) return tokErr;
    }
  } else {
    const idErr = validateSecretField(config.secretId, COS_SECRET_ID_ENV);
    if (idErr !== undefined) return idErr;
    const keyErr = validateSecretField(config.secretKey, COS_SECRET_KEY_ENV);
    if (keyErr !== undefined) return keyErr;
    if (config.sessionToken !== undefined) {
      const tokErr = validateSecretField(config.sessionToken, COS_SESSION_TOKEN_ENV);
      if (tokErr !== undefined) return tokErr;
    }
  }
  return undefined;
}

/** Validates a `RemoteStorageConfig` in the typed `ReleaseError` channel (never throws defects). */
export const validateRemoteStorageConfig = (
  config: RemoteStorageConfig,
): Effect.Effect<RemoteStorageConfig, ReleaseError> => {
  const err = validateConfigSync(config);
  return err !== undefined
    ? Effect.fail(new ReleaseError({ reason: err }))
    : Effect.succeed(config);
};

function validateCallerHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const validated: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    if (!RFC7230_HEADER_NAME_RE.test(rawKey)) {
      throw new ReleaseError({
        reason: `invalid header name "${rawKey}": must be a valid RFC 7230 token`,
      });
    }
    if (hasDisallowedHeaderValueChar(rawVal)) {
      throw new ReleaseError({
        reason: `invalid header value for "${rawKey.toLowerCase()}": control characters and CR/LF are forbidden`,
      });
    }
    const lower = rawKey.toLowerCase();
    if (PROTECTED_UPLOAD_HEADERS.has(lower)) {
      throw new ReleaseError({
        reason: `cannot override protected request header "${lower}"`,
      });
    }
    validated[lower] = rawVal.trim().replace(/[ \t]+/g, " ");
  }
  return validated;
}

function normalizeAndValidatePrefix(raw: string, label: string): string {
  if (
    hasControlChar(raw) ||
    /\s/.test(raw) ||
    raw.includes("@") ||
    raw.includes("\\") ||
    /[?#]/.test(raw)
  ) {
    throw new ReleaseError({
      reason: `${label} "${raw}" cannot contain whitespace, "@", backslashes, query/fragment, or control characters`,
    });
  }
  const trimmed = raw.replace(/^\/+|\/+$/g, "");
  if (trimmed === "") return "";
  const segments = trimmed.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new ReleaseError({
      reason: `${label} "${raw}" cannot contain empty, "." or ".." path segments`,
    });
  }
  return trimmed;
}

/** Derives and validates the object key prefix from `manifest.remote.url` or an explicit `--prefix`. */
export function deriveRemotePrefix(remoteUrl: string, explicitPrefix?: string): string {
  if (explicitPrefix !== undefined) {
    return normalizeAndValidatePrefix(explicitPrefix, "--prefix");
  }
  let parsed: URL;
  try {
    parsed = new URL(remoteUrl);
  } catch (cause) {
    throw new ReleaseError({
      reason: `manifest.remote.url "${remoteUrl}" is not a valid URL`,
      cause,
    });
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch (cause) {
    throw new ReleaseError({
      reason: `manifest.remote.url "${remoteUrl}" has an invalid percent-encoded path`,
      cause,
    });
  }
  return normalizeAndValidatePrefix(decodedPath, "manifest.remote.url path");
}

function buildS3Target(
  config: S3UploadConfig,
  objectKey: string,
): { readonly origin: string; readonly host: string; readonly canonicalUri: string } {
  const err = validateConfigSync(config);
  if (err !== undefined) throw new ReleaseError({ reason: err });
  const encodedKey = encodeObjectPath(objectKey);
  if (config.endpoint !== undefined) {
    const epRes = parseValidatedEndpoint(config.endpoint, S3_ENDPOINT_ENV);
    if (!epRes.ok) throw new ReleaseError({ reason: epRes.reason });
    const ep = epRes.value;
    if (config.forcePathStyle) {
      return {
        origin: ep.origin,
        host: ep.host,
        canonicalUri: `${ep.encodedBasePath}/${encodeRfc3986(config.bucket)}/${encodedKey}`,
      };
    }
    const host = `${config.bucket}.${ep.host}`;
    return {
      origin: `${ep.protocol}//${host}`,
      host,
      canonicalUri: `${ep.encodedBasePath}/${encodedKey}`,
    };
  }
  if (config.forcePathStyle) {
    const host = `s3.${config.region}.amazonaws.com`;
    return {
      origin: `https://${host}`,
      host,
      canonicalUri: `/${encodeRfc3986(config.bucket)}/${encodedKey}`,
    };
  }
  const host = `${config.bucket}.s3.${config.region}.amazonaws.com`;
  return {
    origin: `https://${host}`,
    host,
    canonicalUri: `/${encodedKey}`,
  };
}

function buildCosTarget(
  config: CosUploadConfig,
  objectKey: string,
): {
  readonly origin: string;
  readonly host: string;
  readonly rawPathname: string;
  readonly encodedPathname: string;
} {
  const err = validateConfigSync(config);
  if (err !== undefined) throw new ReleaseError({ reason: err });
  const encodedKey = encodeObjectPath(objectKey);
  if (config.endpoint !== undefined) {
    const epRes = parseValidatedEndpoint(config.endpoint, COS_ENDPOINT_ENV);
    if (!epRes.ok) throw new ReleaseError({ reason: epRes.reason });
    const ep = epRes.value;
    return {
      origin: ep.origin,
      host: ep.host,
      rawPathname: `${ep.rawBasePath}/${objectKey}`,
      encodedPathname: `${ep.encodedBasePath}/${encodedKey}`,
    };
  }
  const host = config.accelerate
    ? `${config.bucket}.cos.accelerate.myqcloud.com`
    : `${config.bucket}.cos.${config.region}.myqcloud.com`;
  return {
    origin: `https://${host}`,
    host,
    rawPathname: `/${objectKey}`,
    encodedPathname: `/${encodedKey}`,
  };
}

/**
 * Signs an S3-compatible object storage upload request by delegating AWS SigV4 signing to
 * `@takten/tools-host`'s hardened `signS3Request` primitive.
 */
export function signS3UploadRequest(input: S3UploadSignInput): SignedHttpRequest {
  const { method, config, objectKey, query = {}, headers = {}, body = new Uint8Array(0) } = input;
  const now = input.now ?? new Date();
  const safeHeaders = validateCallerHeaders(headers);
  const { origin, host, canonicalUri } = buildS3Target(config, objectKey);

  const queryPairs = Object.entries(query)
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort((a, b) => compareCodeUnit(a[0], b[0]) || compareCodeUnit(a[1], b[1]));
  const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join("&");

  const signedRaw = signSigV4S3Request({
    method,
    host,
    path: canonicalUri,
    query,
    payload: body,
    extraHeaders: safeHeaders,
    accessKey: Redacted.value(config.accessKeyId),
    secretKey: Redacted.value(config.secretAccessKey),
    ...(config.sessionToken !== undefined
      ? { sessionToken: Redacted.value(config.sessionToken) }
      : {}),
    region: config.region,
    now,
  });

  const outHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(signedRaw)) {
    outHeaders[k.toLowerCase()] = v;
  }
  const url = `${origin}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ""}`;
  return { method, url, headers: outHeaders };
}

/** Signs a Tencent Cloud COS XML API HTTP request with COS V5 HMAC-SHA1. */
export function signCosRequest(input: CosSignRequestInput): SignedHttpRequest {
  const { method, config, objectKey, query = {}, headers = {} } = input;
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const expiresSeconds = input.expiresSeconds ?? COS_SIGN_WINDOW_SECONDS;
  const keyTime = `${nowSeconds};${nowSeconds + expiresSeconds}`;
  const safeHeaders = validateCallerHeaders(headers);
  const { origin, host, rawPathname, encodedPathname } = buildCosTarget(config, objectKey);

  const queryPairs = Object.entries(query)
    .map(([k, v]) => ({
      rawKey: k,
      rawVal: v,
      lowerKey: encodeRfc3986(k).toLowerCase(),
      encodedVal: encodeRfc3986(v),
    }))
    .sort(
      (a, b) =>
        compareCodeUnit(a.lowerKey, b.lowerKey) || compareCodeUnit(a.encodedVal, b.encodedVal),
    );
  const urlParamList = queryPairs.map((item) => item.lowerKey).join(";");
  const httpParameters = queryPairs.map((item) => `${item.lowerKey}=${item.encodedVal}`).join("&");

  const headerMap = new Map<string, string>(Object.entries(safeHeaders));
  headerMap.set("host", host);
  if (config.sessionToken !== undefined) {
    headerMap.set("x-cos-security-token", Redacted.value(config.sessionToken).trim());
  }

  const signedHeaderPairs = [...headerMap.entries()]
    .map(([k, v]) => [encodeRfc3986(k).toLowerCase(), encodeRfc3986(v), k, v] as const)
    .sort((a, b) => compareCodeUnit(a[0], b[0]));
  const headerList = signedHeaderPairs.map(([ek]) => ek).join(";");
  const httpHeaders = signedHeaderPairs.map(([ek, ev]) => `${ek}=${ev}`).join("&");

  const httpString = `${method.toLowerCase()}\n${rawPathname}\n${httpParameters}\n${httpHeaders}\n`;
  const stringToSign = `sha1\n${keyTime}\n${sha1Hex(httpString)}\n`;
  const signKey = hmacSha1Hex(Redacted.value(config.secretKey), keyTime);
  const signature = hmacSha1Hex(signKey, stringToSign);

  const authorization = [
    "q-sign-algorithm=sha1",
    `q-ak=${Redacted.value(config.secretId)}`,
    `q-sign-time=${keyTime}`,
    `q-key-time=${keyTime}`,
    `q-header-list=${headerList}`,
    `q-url-param-list=${urlParamList}`,
    `q-signature=${signature}`,
  ].join("&");

  const outHeaders: Record<string, string> = {};
  for (const [, , k, v] of signedHeaderPairs) {
    if (k !== "host") outHeaders[k] = v;
  }
  outHeaders.authorization = authorization;

  const urlQuery = queryPairs
    .map((item) => `${encodeRfc3986(item.rawKey)}=${encodeRfc3986(item.rawVal)}`)
    .join("&");
  const url = `${origin}${encodedPathname}${urlQuery ? `?${urlQuery}` : ""}`;
  return { method, url, headers: outHeaders };
}

const readOptionalString = (key: string) =>
  Effect.gen(function* () {
    const opt = yield* Config.option(Config.String(key)).pipe(
      Effect.mapError(
        (cause) => new ReleaseError({ reason: `invalid ${key}: ${errorMessage(cause)}`, cause }),
      ),
    );
    if (Option.isNone(opt)) return undefined;
    return opt.value.length > 0 ? opt.value : undefined;
  });

const readOptionalRedacted = (key: string) =>
  Effect.gen(function* () {
    const opt = yield* Config.option(Config.Redacted(key)).pipe(
      Effect.mapError(
        (cause) => new ReleaseError({ reason: `invalid ${key}: ${errorMessage(cause)}` }),
      ),
    );
    if (Option.isNone(opt)) return undefined;
    const raw = Redacted.value(opt.value);
    return raw.length > 0 ? Redacted.make(raw) : undefined;
  });

const readOptionalBoolean = (key: string) =>
  Config.option(Config.Boolean(key)).pipe(
    Effect.map((opt) => Option.getOrUndefined(opt)),
    Effect.mapError(
      (cause) => new ReleaseError({ reason: `invalid ${key}: ${errorMessage(cause)}`, cause }),
    ),
  );

/**
 * Resolves S3 or Tencent Cloud COS storage configuration through Effect `Config` (`Config.Redacted` for all secrets).
 * Refuses ambiguous, incomplete, or unsafe provider configuration in the typed `ReleaseError` channel.
 */
export const resolveRemoteStorageConfig: (
  provider?: RemoteStorageProvider,
) => Effect.Effect<RemoteStorageConfig, ReleaseError> = Effect.fn(
  "Release.resolveRemoteStorageConfig",
)(function* (explicitProvider?: RemoteStorageProvider) {
  const s3Bucket = yield* readOptionalString(S3_BUCKET_ENV);
  const s3Region =
    (yield* readOptionalString(S3_REGION_ENV)) ?? (yield* readOptionalString(AWS_REGION_ENV));
  const s3Endpoint =
    (yield* readOptionalString(S3_ENDPOINT_ENV)) ??
    (yield* readOptionalString(AWS_ENDPOINT_URL_ENV));
  const s3ForcePathStyle = yield* readOptionalBoolean(S3_FORCE_PATH_STYLE_ENV);
  const s3DirectAccessKeyId = yield* readOptionalRedacted(S3_ACCESS_KEY_ID_ENV);
  const s3DirectSecretAccessKey = yield* readOptionalRedacted(S3_SECRET_ACCESS_KEY_ENV);
  const s3AccessKeyId = s3DirectAccessKeyId ?? (yield* readOptionalRedacted(AWS_ACCESS_KEY_ID_ENV));
  const s3SecretAccessKey =
    s3DirectSecretAccessKey ?? (yield* readOptionalRedacted(AWS_SECRET_ACCESS_KEY_ENV));
  const s3SessionToken =
    (yield* readOptionalRedacted(S3_SESSION_TOKEN_ENV)) ??
    (yield* readOptionalRedacted(AWS_SESSION_TOKEN_ENV));

  const cosBucket = yield* readOptionalString(COS_BUCKET_ENV);
  const cosRegion = yield* readOptionalString(COS_REGION_ENV);
  const cosAccelerate = (yield* readOptionalBoolean(COS_ACCELERATE_ENV)) ?? false;
  const cosEndpoint = yield* readOptionalString(COS_ENDPOINT_ENV);
  const cosSecretId = yield* readOptionalRedacted(COS_SECRET_ID_ENV);
  const cosSecretKey = yield* readOptionalRedacted(COS_SECRET_KEY_ENV);
  const cosSessionToken = yield* readOptionalRedacted(COS_SESSION_TOKEN_ENV);

  const hasS3 =
    s3Bucket !== undefined ||
    s3Endpoint !== undefined ||
    s3DirectAccessKeyId !== undefined ||
    s3DirectSecretAccessKey !== undefined;
  const hasCos =
    cosBucket !== undefined ||
    cosRegion !== undefined ||
    cosSecretId !== undefined ||
    cosSecretKey !== undefined ||
    cosEndpoint !== undefined;

  let chosen = explicitProvider;
  if (chosen === undefined) {
    if (hasS3 && hasCos) {
      return yield* new ReleaseError({
        reason:
          "both S3 and COS environment variables are set; pass --provider s3 or --provider cos to choose one",
      });
    }
    if (hasCos) chosen = "cos";
    else if (hasS3) chosen = "s3";
    else {
      return yield* new ReleaseError({
        reason: `no remote storage provider configured; set COS (${COS_BUCKET_ENV}, ${COS_REGION_ENV}, ${COS_SECRET_ID_ENV}, ${COS_SECRET_KEY_ENV}) or S3 (${S3_BUCKET_ENV}, ${S3_REGION_ENV}, ${S3_ACCESS_KEY_ID_ENV}, ${S3_SECRET_ACCESS_KEY_ENV}) environment variables, or pass --provider s3|cos`,
      });
    }
  }

  if (chosen === "cos") {
    const missing: string[] = [];
    if (cosBucket === undefined) missing.push(COS_BUCKET_ENV);
    if (cosRegion === undefined) missing.push(COS_REGION_ENV);
    if (cosSecretId === undefined) missing.push(COS_SECRET_ID_ENV);
    if (cosSecretKey === undefined) missing.push(COS_SECRET_KEY_ENV);
    if (missing.length > 0) {
      return yield* new ReleaseError({
        reason: `COS remote upload is missing required configuration: ${missing.join(", ")}`,
      });
    }
    return yield* validateRemoteStorageConfig({
      provider: "cos",
      bucket: cosBucket!,
      region: cosRegion!,
      secretId: cosSecretId!,
      secretKey: cosSecretKey!,
      ...(cosSessionToken !== undefined ? { sessionToken: cosSessionToken } : {}),
      accelerate: cosAccelerate,
      ...(cosEndpoint !== undefined ? { endpoint: cosEndpoint } : {}),
    });
  }

  const missing: string[] = [];
  if (s3Bucket === undefined) missing.push(S3_BUCKET_ENV);
  if (s3AccessKeyId === undefined) missing.push(`${S3_ACCESS_KEY_ID_ENV}/${AWS_ACCESS_KEY_ID_ENV}`);
  if (s3SecretAccessKey === undefined) {
    missing.push(`${S3_SECRET_ACCESS_KEY_ENV}/${AWS_SECRET_ACCESS_KEY_ENV}`);
  }
  const effectiveRegion = s3Region ?? (s3Endpoint !== undefined ? "us-east-1" : undefined);
  if (effectiveRegion === undefined) missing.push(`${S3_REGION_ENV}/${AWS_REGION_ENV}`);
  if (missing.length > 0) {
    return yield* new ReleaseError({
      reason: `S3 remote upload is missing required configuration: ${missing.join(", ")}`,
    });
  }
  return yield* validateRemoteStorageConfig({
    provider: "s3",
    bucket: s3Bucket!,
    region: effectiveRegion!,
    accessKeyId: s3AccessKeyId!,
    secretAccessKey: s3SecretAccessKey!,
    ...(s3SessionToken !== undefined ? { sessionToken: s3SessionToken } : {}),
    ...(s3Endpoint !== undefined ? { endpoint: s3Endpoint } : {}),
    forcePathStyle: s3ForcePathStyle ?? s3Endpoint !== undefined,
  });
});

function collectSecrets(config: RemoteStorageConfig): readonly string[] {
  const raw =
    config.provider === "s3"
      ? [
          Redacted.value(config.accessKeyId),
          Redacted.value(config.secretAccessKey),
          ...(config.sessionToken !== undefined ? [Redacted.value(config.sessionToken)] : []),
        ]
      : [
          Redacted.value(config.secretId),
          Redacted.value(config.secretKey),
          ...(config.sessionToken !== undefined ? [Redacted.value(config.sessionToken)] : []),
        ];
  const expanded = new Set<string>();
  for (const item of raw) {
    const trimmed = item.trim();
    if (trimmed.length >= 4) {
      expanded.add(trimmed);
      expanded.add(encodeRfc3986(trimmed));
      expanded.add(encodeURIComponent(trimmed));
    }
  }
  return [...expanded];
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = secrets.reduce((acc, secret) => acc.replaceAll(secret, "[redacted]"), text);
  out = out
    .replace(/(Credential=)[^,\s"']+/gi, "$1[redacted]")
    .replace(/(Signature=)[0-9a-fA-F]+/gi, "$1[redacted]")
    .replace(/(q-ak=)[^&\s"']+/gi, "$1[redacted]")
    .replace(/(q-signature=)[0-9a-fA-F]+/gi, "$1[redacted]")
    .replace(/(x-(?:amz|cos)-security-token["']?\s*[:=]\s*["']?)[^\s"',;}\]]+/gi, "$1[redacted]")
    .replace(
      /(authorization["']?\s*[:=]\s*["']?)(?:AWS4-HMAC-SHA256[^"'\r\n]+|q-sign-algorithm=[^"'\r\n]+)/gi,
      "$1[redacted]",
    );
  return out;
}

/** Extracts a header-free diagnostic summary from an `HttpClientError` without retaining request headers. */
function describeHttpTransportError(cause: unknown, secrets: readonly string[]): string {
  if (typeof cause === "object" && cause !== null && "reason" in cause) {
    const reason = (cause as { readonly reason?: unknown }).reason;
    if (typeof reason === "object" && reason !== null) {
      const tag =
        typeof (reason as { readonly _tag?: unknown })._tag === "string"
          ? (reason as { readonly _tag: string })._tag
          : "TransportError";
      const nested = (reason as { readonly cause?: unknown }).cause;
      const detail =
        nested instanceof Error
          ? nested.message
          : typeof (reason as { readonly description?: unknown }).description === "string"
            ? (reason as { readonly description: string }).description
            : typeof (reason as { readonly message?: unknown }).message === "string"
              ? (reason as { readonly message: string }).message
              : "";
      return redactSecrets(detail ? `${tag}: ${detail}` : tag, secrets);
    }
  }
  return redactSecrets(errorMessage(cause), secrets);
}

interface HttpAttemptError {
  readonly transient: boolean;
  readonly reason: string;
}

const cancelResponseBody = (response: HttpClientResponse.HttpClientResponse) => {
  const web = HttpClientResponse.toWeb(response);
  if (Option.isNone(web)) return Effect.void;
  return Effect.tryPromise(() => web.value.body?.cancel() ?? Promise.resolve()).pipe(Effect.ignore);
};

function parseXmlError(
  body: string,
): { readonly code: string; readonly message?: string } | undefined {
  const match =
    /<Error>[\s\S]*?<Code>\s*([^<\s]+)\s*<\/Code>(?:[\s\S]*?<Message>([\s\S]*?)<\/Message>)?/i.exec(
      body,
    );
  if (!match?.[1]) return undefined;
  return { code: match[1].trim(), ...(match[2] ? { message: match[2].trim() } : {}) };
}

function parseUploadId(body: string): string | undefined {
  return /<UploadId>\s*([^<\s]+)\s*<\/UploadId>/i.exec(body)?.[1]?.trim();
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/** Parses a strong ETag only; returns `undefined` for absent or weak (`W/`) ETags. */
function parseStrongEtag(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  let value = raw.trim();
  if (value.startsWith("W/") || value.startsWith("w/")) return undefined;
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    value = value.slice(1, -1);
  }
  return value.length > 0 ? value : undefined;
}

function computeExpectedMultipartEtag(content: Uint8Array, partSize: number): string {
  const partMd5s: Buffer[] = [];
  for (let offset = 0; offset < content.byteLength; offset += partSize) {
    partMd5s.push(
      md5Digest(content.subarray(offset, Math.min(offset + partSize, content.byteLength))),
    );
  }
  const combined = md5Digest(Buffer.concat(partMd5s)).toString("hex");
  return `${combined}-${partMd5s.length}`;
}

/**
 * Fail-closed idempotency check for `HEAD`: returns `true` ONLY when `Content-Length` matches AND a strong ETag
 * matches either single-part MD5 or exact same-part-count multipart ETag.
 */
function matchesRemoteHead(
  content: Uint8Array,
  contentLengthHeader: string | undefined,
  etagHeader: string | undefined,
  multipartPartSizeBytes: number,
): boolean {
  if (contentLengthHeader === undefined) return false;
  const remoteLength = Number(contentLengthHeader.trim());
  if (!Number.isInteger(remoteLength) || remoteLength !== content.byteLength) return false;
  const etag = parseStrongEtag(etagHeader);
  if (etag === undefined) return false;
  if (/^[0-9a-f]{32}$/i.test(etag)) {
    return etag.toLowerCase() === md5Digest(content).toString("hex");
  }
  const multiMatch = /^([0-9a-f]{32})-(\d+)$/i.exec(etag);
  if (multiMatch) {
    const remoteParts = Number(multiMatch[2]);
    const expectedParts =
      content.byteLength === 0 ? 0 : Math.ceil(content.byteLength / multipartPartSizeBytes);
    return (
      remoteParts > 0 &&
      remoteParts === expectedParts &&
      etag.toLowerCase() === computeExpectedMultipartEtag(content, multipartPartSizeBytes)
    );
  }
  return false;
}

function isStrictlyInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

const lstatChecked = (targetPath: string, label: string) =>
  Effect.tryPromise({
    try: () => lstat(targetPath),
    catch: (cause) =>
      new ReleaseError({
        reason: `cannot inspect ${label} (${targetPath}): ${errorMessage(cause)}`,
        cause,
      }),
  });

interface VerifiedLocalRemoteFile {
  readonly name: string;
  readonly asset: string;
  readonly content: Uint8Array;
}

const readAndVerifyLocalRemoteFiles = Effect.fnUntraced(function* (
  manifest: Manifest,
  remoteDir: string,
): Effect.fn.Return<readonly VerifiedLocalRemoteFile[], ReleaseError, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const remote = manifest.remote;
  if (!remote || remote.files.length === 0) return [];

  const resolvedRemoteDir = resolve(remoteDir);
  const dirStat = yield* lstatChecked(resolvedRemoteDir, "remote folder");
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return yield* new ReleaseError({
      reason: `refusing symbolic link or non-directory for remote folder: ${remoteDir}`,
    });
  }
  const realRemoteDir = yield* fs.realPath(resolvedRemoteDir).pipe(
    Effect.mapError(
      (cause) =>
        new ReleaseError({
          reason: `cannot resolve remote folder ${remoteDir}: ${errorMessage(cause)}`,
          cause,
        }),
    ),
  );

  // Deduplicate by `name` (multiple assets with identical bytes share one remote object).
  const uniqueEntries = new Map<string, (typeof remote.files)[number]>();
  for (const entry of remote.files) {
    if (!REMOTE_NAME_PATTERN.test(entry.name)) {
      return yield* new ReleaseError({
        reason: `invalid remote file name "${entry.name}" for asset "${entry.asset}" (must match ${REMOTE_NAME_PATTERN.source})`,
      });
    }
    const prev = uniqueEntries.get(entry.name);
    if (prev !== undefined && prev.bytes !== entry.bytes) {
      return yield* new ReleaseError({
        reason: `manifest has conflicting byte sizes for remote file "${entry.name}"`,
      });
    }
    if (!prev) uniqueEntries.set(entry.name, entry);
  }

  const verified: VerifiedLocalRemoteFile[] = [];
  for (const entry of uniqueEntries.values()) {
    const filePath = join(resolvedRemoteDir, entry.name);
    if (!isStrictlyInside(resolvedRemoteDir, filePath) || dirname(filePath) !== resolvedRemoteDir) {
      return yield* new ReleaseError({
        reason: `remote file "${entry.name}" escapes remote folder ${remoteDir}`,
      });
    }
    const stat = yield* lstatChecked(filePath, `remote file ${entry.name}`);
    if (stat.isSymbolicLink()) {
      return yield* new ReleaseError({
        reason: `refusing symbolic link in remote folder: ${filePath}`,
      });
    }
    if (!stat.isFile()) {
      return yield* new ReleaseError({
        reason: `remote entry is not a regular file: ${filePath}`,
      });
    }
    const realFile = yield* fs.realPath(filePath).pipe(
      Effect.mapError(
        (cause) =>
          new ReleaseError({
            reason: `cannot resolve ${filePath}: ${errorMessage(cause)}`,
            cause,
          }),
      ),
    );
    if (!isStrictlyInside(realRemoteDir, realFile) || dirname(realFile) !== realRemoteDir) {
      return yield* new ReleaseError({
        reason: `remote file ${filePath} resolves outside ${realRemoteDir}`,
      });
    }
    const content = yield* fs.readFile(filePath).pipe(
      Effect.mapError(
        (cause) =>
          new ReleaseError({
            reason: `cannot read ${filePath}: ${errorMessage(cause)}`,
            cause,
          }),
      ),
    );
    if (content.byteLength !== entry.bytes || !isRemoteFile(entry.name, content)) {
      return yield* new ReleaseError({
        reason: `local remote file ${filePath} (${entry.asset}) does not match its content hash "${entry.name}" (expected ${entry.bytes} bytes, got ${content.byteLength})`,
      });
    }
    verified.push({ name: entry.name, asset: entry.asset, content });
  }
  return verified;
});

function computeTimeoutMs(
  payloadBytes: number,
  requestTimeoutMs: number,
  minBandwidthBytesPerSec: number,
): number {
  if (payloadBytes <= 0) return requestTimeoutMs;
  const transferMs = Math.ceil((payloadBytes / minBandwidthBytesPerSec) * 1000);
  return Math.max(requestTimeoutMs, requestTimeoutMs + transferMs);
}

/**
 * Uploads all files listed in `manifest.remote` from `remoteDir` to S3-compatible storage or Tencent Cloud COS.
 * Validates storage configuration, local filenames, symlink/path safety, and content hashes before touching the network;
 * performs fail-closed idempotent `HEAD` checks, sets immutable `Cache-Control`, retries transient errors with
 * exponential backoff, and uses provider-compliant multipart upload (`>= 5 MiB` / `>= 5 MiB` parts on S3,
 * `>= 2 MiB` / `>= 1 MiB` parts on COS).
 */
export const uploadRemoteFiles: (
  manifest: Manifest,
  remoteDir: string,
  options?: RemoteUploadOptions,
) => Effect.Effect<
  RemoteUploadSummary,
  ReleaseError,
  HttpClient.HttpClient | FileSystem.FileSystem
> = Effect.fn("Release.uploadRemoteFiles")(function* (
  manifest: Manifest,
  remoteDir: string,
  options: RemoteUploadOptions = {},
) {
  const concurrency = options.concurrency ?? DEFAULT_UPLOAD_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    return yield* new ReleaseError({
      reason: `concurrency must be an integer from 1 to 32 (got ${String(concurrency)})`,
    });
  }

  if (options.config !== undefined) {
    yield* validateRemoteStorageConfig(options.config);
  }

  const remote = manifest.remote;
  if (!remote || remote.files.length === 0) {
    return {
      provider: options.config?.provider ?? options.provider ?? "s3",
      bucket: options.config?.bucket ?? "",
      prefix: "",
      target: "",
      total: 0,
      uploaded: 0,
      skipped: 0,
      uploadedBytes: 0,
      totalBytes: 0,
    };
  }

  const prefix = yield* Effect.try({
    try: () => deriveRemotePrefix(remote.url, options.prefix),
    catch: (cause) =>
      cause instanceof ReleaseError
        ? cause
        : new ReleaseError({ reason: errorMessage(cause), cause }),
  });

  const config =
    options.config !== undefined
      ? yield* validateRemoteStorageConfig(options.config)
      : yield* resolveRemoteStorageConfig(options.provider);
  const secrets = collectSecrets(config);

  const minPartSizeBytes =
    config.provider === "s3" ? S3_MIN_MULTIPART_PART_SIZE_BYTES : COS_MIN_MULTIPART_PART_SIZE_BYTES;
  const multipartThresholdBytes =
    options.multipartThresholdBytes ??
    (config.provider === "s3"
      ? S3_DEFAULT_MULTIPART_THRESHOLD_BYTES
      : COS_DEFAULT_MULTIPART_THRESHOLD_BYTES);
  const multipartPartSizeBytes = options.multipartPartSizeBytes ?? minPartSizeBytes;

  if (!Number.isInteger(multipartPartSizeBytes) || multipartPartSizeBytes < minPartSizeBytes) {
    return yield* new ReleaseError({
      reason: `${config.provider.toUpperCase()} multipartPartSizeBytes must be an integer >= ${minPartSizeBytes} (${minPartSizeBytes / (1024 * 1024)} MiB)`,
    });
  }
  if (!Number.isInteger(multipartThresholdBytes) || multipartThresholdBytes < 1) {
    return yield* new ReleaseError({
      reason: "multipartThresholdBytes must be a positive integer",
    });
  }

  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const minBandwidthBytesPerSec =
    options.minBandwidthBytesPerSec ?? DEFAULT_MIN_BANDWIDTH_BYTES_PER_SEC;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
  const client = yield* HttpClient.HttpClient;

  // Validate and read every local file BEFORE issuing any network request.
  const verifiedFiles = yield* readAndVerifyLocalRemoteFiles(manifest, remoteDir);

  const retrySchedule = Schedule.exponential(Duration.millis(retryBaseDelayMs)).pipe(
    Schedule.modifyDelay(({ duration }) =>
      Effect.succeed(Duration.min(duration, Duration.millis(MAX_RETRY_DELAY_MS))),
    ),
    Schedule.jittered,
    Schedule.upTo({ times: maxRetries }),
  );

  const signRequest = (
    method: "HEAD" | "PUT" | "POST" | "DELETE",
    objectKey: string,
    opts: {
      readonly query?: Readonly<Record<string, string>>;
      readonly headers?: Readonly<Record<string, string>>;
      readonly body?: Uint8Array;
    } = {},
  ): Effect.Effect<SignedHttpRequest, ReleaseError> =>
    Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
      Effect.try({
        try: () =>
          config.provider === "s3"
            ? signS3UploadRequest({
                method,
                config,
                objectKey,
                query: opts.query,
                headers: opts.headers,
                body: opts.body,
                now: new Date(nowMs),
              })
            : signCosRequest({
                method,
                config,
                objectKey,
                query: opts.query,
                headers: opts.headers,
                nowSeconds: Math.floor(nowMs / 1000),
              }),
        catch: (cause) =>
          cause instanceof ReleaseError
            ? new ReleaseError({ reason: redactSecrets(cause.reason, secrets) })
            : new ReleaseError({ reason: redactSecrets(errorMessage(cause), secrets) }),
      }),
    );

  const executeSigned = (
    label: string,
    method: "HEAD" | "PUT" | "POST" | "DELETE",
    objectKey: string,
    opts: {
      readonly query?: Readonly<Record<string, string>>;
      readonly headers?: Readonly<Record<string, string>>;
      readonly body?: Uint8Array;
      readonly readText?: boolean;
      readonly acceptStatuses?: readonly number[];
    } = {},
  ): Effect.Effect<
    {
      readonly status: number;
      readonly headers: Readonly<Record<string, string>>;
      readonly text: string;
    },
    ReleaseError
  > => {
    const payloadBytes = opts.body?.byteLength ?? 0;
    const timeoutMs = computeTimeoutMs(payloadBytes, requestTimeoutMs, minBandwidthBytesPerSec);
    const acceptStatuses = opts.acceptStatuses ?? [200];

    const attempt: Effect.Effect<
      {
        readonly status: number;
        readonly headers: Readonly<Record<string, string>>;
        readonly text: string;
      },
      HttpAttemptError
    > = Effect.gen(function* () {
      const signed = yield* signRequest(method, objectKey, opts).pipe(
        Effect.mapError((err): HttpAttemptError => ({
          transient: false,
          reason: redactSecrets(err.reason, secrets),
        })),
      );
      let req = HttpClientRequest.make(signed.method)(signed.url);
      for (const [k, v] of Object.entries(signed.headers)) {
        req = HttpClientRequest.setHeader(req, k, v);
      }
      if (opts.body !== undefined && opts.body.byteLength > 0) {
        req = HttpClientRequest.bodyUint8Array(req, opts.body, signed.headers["content-type"]);
      }

      const responseOpt = yield* client.execute(req).pipe(
        Effect.mapError((cause): HttpAttemptError => ({
          transient: true,
          reason: `${label}: ${describeHttpTransportError(cause, secrets)}`,
        })),
        Effect.timeoutOption(Duration.millis(timeoutMs)),
      );
      if (Option.isNone(responseOpt)) {
        return yield* Effect.fail<HttpAttemptError>({
          transient: true,
          reason: `${label}: timed out after ${timeoutMs} ms`,
        });
      }
      const response = responseOpt.value;
      const respHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(response.headers)) {
        if (typeof v === "string") respHeaders[k.toLowerCase()] = v;
      }

      const shouldReadBody =
        method !== "HEAD" && (opts.readText || !acceptStatuses.includes(response.status));
      let text = "";
      if (shouldReadBody) {
        const textOpt = yield* response.text.pipe(
          Effect.mapError((cause): HttpAttemptError => ({
            transient: true,
            reason: `${label}: failed to read response: ${describeHttpTransportError(cause, secrets)}`,
          })),
          Effect.timeoutOption(Duration.millis(timeoutMs)),
          Effect.onInterrupt(() => cancelResponseBody(response)),
        );
        if (Option.isNone(textOpt)) {
          yield* cancelResponseBody(response);
          return yield* Effect.fail<HttpAttemptError>({
            transient: true,
            reason: `${label}: response body timed out after ${timeoutMs} ms`,
          });
        }
        text = textOpt.value;
      } else {
        yield* cancelResponseBody(response);
      }

      if (acceptStatuses.includes(response.status)) {
        // S3 and COS can return HTTP 200 with an XML `<Error>` body on CompleteMultipartUpload.
        if (opts.readText) {
          const xmlErr = parseXmlError(text);
          if (xmlErr !== undefined) {
            const snippet = xmlErr.message ? `${xmlErr.code}: ${xmlErr.message}` : xmlErr.code;
            return yield* Effect.fail<HttpAttemptError>({
              transient: TRANSIENT_ERROR_CODES.has(xmlErr.code),
              reason: redactSecrets(`${label}: ${snippet}`, secrets),
            });
          }
        }
        return { status: response.status, headers: respHeaders, text };
      }

      const xmlErr = parseXmlError(text);
      const transient =
        TRANSIENT_HTTP_STATUSES.has(response.status) ||
        (xmlErr !== undefined && TRANSIENT_ERROR_CODES.has(xmlErr.code)) ||
        text.includes("UserNetworkTooSlow") ||
        text.includes("SlowDown");
      const detail =
        xmlErr !== undefined
          ? xmlErr.message
            ? `${xmlErr.code} (${xmlErr.message})`
            : xmlErr.code
          : text.trim().slice(0, 200);
      return yield* Effect.fail<HttpAttemptError>({
        transient,
        reason: redactSecrets(
          `${label}: HTTP ${response.status}${detail ? ` - ${detail}` : ""}`,
          secrets,
        ),
      });
    });

    return attempt.pipe(
      Effect.retry({
        schedule: retrySchedule,
        while: (err) => err.transient,
      }),
      // Never attach raw `HttpClientError` to `cause` because it retains signed `Authorization` / token headers.
      Effect.mapError((err) => new ReleaseError({ reason: redactSecrets(err.reason, secrets) })),
    );
  };

  const uploadSingle = (
    file: VerifiedLocalRemoteFile,
    objectKey: string,
    contentType: string,
  ): Effect.Effect<void, ReleaseError> =>
    executeSigned(`PUT ${objectKey} (${file.asset})`, "PUT", objectKey, {
      headers: {
        "content-type": contentType,
        "cache-control": IMMUTABLE_CACHE_CONTROL,
        "content-md5": md5Digest(file.content).toString("base64"),
      },
      body: file.content,
      acceptStatuses: [200, 201],
    }).pipe(Effect.asVoid);

  const uploadMultipart = (
    file: VerifiedLocalRemoteFile,
    objectKey: string,
    contentType: string,
  ): Effect.Effect<void, ReleaseError> =>
    Effect.gen(function* () {
      const init = yield* executeSigned(
        `POST ${objectKey}?uploads (${file.asset})`,
        "POST",
        objectKey,
        {
          query: { uploads: "" },
          headers: {
            "content-type": contentType,
            "cache-control": IMMUTABLE_CACHE_CONTROL,
          },
          readText: true,
        },
      );
      const uploadId = parseUploadId(init.text);
      if (!uploadId) {
        return yield* new ReleaseError({
          reason: redactSecrets(
            `POST ${objectKey}?uploads (${file.asset}): missing <UploadId> in response`,
            secrets,
          ),
        });
      }

      const parts: { readonly partNumber: number; readonly chunk: Uint8Array }[] = [];
      for (
        let offset = 0, partNumber = 1;
        offset < file.content.byteLength;
        offset += multipartPartSizeBytes, partNumber++
      ) {
        parts.push({
          partNumber,
          chunk: file.content.subarray(
            offset,
            Math.min(offset + multipartPartSizeBytes, file.content.byteLength),
          ),
        });
      }

      let completed = false;
      const abortBestEffort = executeSigned(`DELETE ${objectKey}?uploadId`, "DELETE", objectKey, {
        query: { uploadId },
        acceptStatuses: [200, 204, 404],
      }).pipe(Effect.ignore);

      yield* Effect.gen(function* () {
        const uploadedParts = yield* Effect.forEach(
          parts,
          ({ partNumber, chunk }) =>
            executeSigned(
              `PUT ${objectKey} part ${partNumber}/${parts.length} (${file.asset})`,
              "PUT",
              objectKey,
              {
                query: { partNumber: String(partNumber), uploadId },
                headers: {
                  "content-md5": md5Digest(chunk).toString("base64"),
                },
                body: chunk,
                acceptStatuses: [200],
              },
            ).pipe(
              Effect.flatMap(({ headers }) => {
                const clean = parseStrongEtag(headers.etag);
                if (!clean) {
                  return Effect.fail(
                    new ReleaseError({
                      reason: `PUT ${objectKey} part ${partNumber} (${file.asset}): missing strong ETag header`,
                    }),
                  );
                }
                return Effect.succeed({ partNumber, etag: `"${clean}"` });
              }),
            ),
          { concurrency: Math.min(4, concurrency) },
        );

        const sorted = [...uploadedParts].sort((a, b) => a.partNumber - b.partNumber);
        const completeXml = [
          "<CompleteMultipartUpload>",
          ...sorted.map(
            (p) =>
              `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`,
          ),
          "</CompleteMultipartUpload>",
        ].join("");
        const xmlBytes = new TextEncoder().encode(completeXml);

        yield* executeSigned(
          `POST ${objectKey}?uploadId (complete ${file.asset})`,
          "POST",
          objectKey,
          {
            query: { uploadId },
            headers: { "content-type": "application/xml" },
            body: xmlBytes,
            readText: true,
            acceptStatuses: [200],
          },
        );
        completed = true;
      }).pipe(
        Effect.onExit((exit) =>
          Exit.isFailure(exit) && !completed ? abortBestEffort : Effect.void,
        ),
      );
    });

  const uploadOne = (
    file: VerifiedLocalRemoteFile,
  ): Effect.Effect<{ readonly uploaded: boolean; readonly bytes: number }, ReleaseError> =>
    Effect.gen(function* () {
      const objectKey = prefix === "" ? file.name : `${prefix}/${file.name}`;
      const head = yield* executeSigned(`HEAD ${objectKey} (${file.asset})`, "HEAD", objectKey, {
        acceptStatuses: [200, 404],
      });
      if (
        head.status === 200 &&
        matchesRemoteHead(
          file.content,
          head.headers["content-length"],
          head.headers.etag,
          multipartPartSizeBytes,
        )
      ) {
        return { uploaded: false, bytes: file.content.byteLength };
      }
      const contentType = contentTypeForRemoteFile(file.name);
      if (file.content.byteLength >= multipartThresholdBytes) {
        yield* uploadMultipart(file, objectKey, contentType);
      } else {
        yield* uploadSingle(file, objectKey, contentType);
      }
      return { uploaded: true, bytes: file.content.byteLength };
    });

  const outcomes = yield* Effect.forEach(verifiedFiles, uploadOne, { concurrency });
  let uploaded = 0;
  let skipped = 0;
  let uploadedBytes = 0;
  let totalBytes = 0;
  for (const item of outcomes) {
    totalBytes += item.bytes;
    if (item.uploaded) {
      uploaded += 1;
      uploadedBytes += item.bytes;
    } else {
      skipped += 1;
    }
  }

  const sampleTarget = yield* Effect.try({
    try: () => {
      const keyPrefix = prefix === "" ? "" : `${prefix}/`;
      if (config.provider === "s3") {
        const t = buildS3Target(config, keyPrefix);
        return t.origin + t.canonicalUri;
      }
      const t = buildCosTarget(config, keyPrefix);
      return t.origin + t.encodedPathname;
    },
    catch: (cause) =>
      cause instanceof ReleaseError
        ? cause
        : new ReleaseError({ reason: redactSecrets(errorMessage(cause), secrets) }),
  });

  log.info(
    "remote upload ({provider}): {uploaded} uploaded, {skipped} skipped ({uploadedBytes}/{totalBytes} bytes)",
    {
      provider: config.provider,
      bucket: config.bucket,
      prefix,
      uploaded,
      skipped,
      uploadedBytes,
      totalBytes,
    },
  );

  return {
    provider: config.provider,
    bucket: config.bucket,
    prefix,
    target: sampleTarget,
    total: outcomes.length,
    uploaded,
    skipped,
    uploadedBytes,
    totalBytes,
  };
});
