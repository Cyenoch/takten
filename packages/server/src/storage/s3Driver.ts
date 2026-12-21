import { CryptoHasher, S3Client, XML } from "bun";
import { Effect, Redacted } from "effect";

import {
  type ByteStreamInput,
  type InMemoryS3MultipartSession,
  type InMemoryS3ObjectRecord,
  type S3HeadMetadata,
  type S3ListedMultipartUpload,
  type S3ListedObject,
  type S3MultipartUploadPart,
  type S3StorageConfig,
  S3StorageDriver,
  type S3StorageDriverService,
  StorageError,
  buildImmutableAttemptObjectKey,
  createInMemoryS3StorageDriver,
} from "./s3Contract";

export {
  type ByteStreamInput,
  type InMemoryS3MultipartSession,
  type InMemoryS3ObjectRecord,
  type S3HeadMetadata,
  type S3ListedMultipartUpload,
  type S3ListedObject,
  type S3MultipartUploadPart,
  type S3StorageConfig,
  S3StorageDriver,
  type S3StorageDriverService,
  StorageError,
  buildImmutableAttemptObjectKey,
  createInMemoryS3StorageDriver,
};

// ============================================================================
// AWS SigV4 Signing + Bounded XML Parsing for RustFS / S3 Multipart Operations
// ============================================================================

const MAX_XML_RESPONSE_BYTES = 65_536;

function sha256HexBytes(data: string | Uint8Array): string {
  const h = new CryptoHasher("sha256");
  h.update(data);
  return h.digest("hex");
}

function hmacSha256Raw(key: string | Uint8Array, msg: string): Uint8Array {
  const h = new CryptoHasher("sha256", key);
  h.update(msg);
  return new Uint8Array(h.digest());
}

function hmacSha256Hex(key: Uint8Array, msg: string): string {
  const h = new CryptoHasher("sha256", key);
  h.update(msg);
  return h.digest("hex");
}

function awsUriEncode(str: string, encodeSlash: boolean): string {
  const bytes = new TextEncoder().encode(str);
  let out = "";
  for (const b of bytes) {
    const ch = String.fromCharCode(b);
    if (
      (b >= 0x41 && b <= 0x5a) ||
      (b >= 0x61 && b <= 0x7a) ||
      (b >= 0x30 && b <= 0x39) ||
      ch === "_" ||
      ch === "-" ||
      ch === "~" ||
      ch === "."
    ) {
      out += ch;
    } else if (ch === "/" && !encodeSlash) {
      out += "/";
    } else {
      out += `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

function escapeXml(str: string): string {
  return str
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function xmlText(node: unknown): string | undefined {
  if (typeof node === "string") {
    const trimmed = node.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof node === "number" || typeof node === "boolean") {
    return String(node);
  }
  if (isRecord(node) && typeof node["#text"] === "string") {
    const trimmed = node["#text"].trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function parseS3Xml(xml: string, operation: string): Record<string, unknown> {
  const trimmed = xml.trim();
  if (trimmed.length === 0) {
    throw new StorageError({
      operation,
      reason: "MULTIPART_XML_ERROR",
      detail: "Empty S3 XML response",
    });
  }
  try {
    const parsed: unknown = XML.parse(trimmed);
    if (!isRecord(parsed)) {
      throw new StorageError({
        operation,
        reason: "MULTIPART_XML_ERROR",
        detail: "Unexpected S3 XML root structure",
      });
    }
    return parsed;
  } catch (err) {
    if (err instanceof StorageError) throw err;
    throw new StorageError({
      operation,
      reason: "MULTIPART_XML_ERROR",
      detail: `Failed to parse S3 XML response: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

function tryParseS3Xml(xml: string): Record<string, unknown> | undefined {
  const trimmed = xml.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const parsed: unknown = XML.parse(trimmed);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function extractS3ErrorCode(parsed: Record<string, unknown> | undefined): string | undefined {
  if (parsed === undefined) return undefined;
  const errNode = parsed.Error;
  if (!isRecord(errNode)) return undefined;
  return xmlText(errNode.Code);
}

function assertValidSigV4Config(input: {
  readonly region: string;
  readonly accessKeyId: string;
  readonly host: string;
  readonly sessionToken: string | undefined;
}): void {
  if (input.host.length === 0 || hasControlOrSpace(input.host)) {
    throw new StorageError({
      operation: "createBunS3StorageDriver",
      reason: "INVALID_KEY",
      detail:
        "Invalid S3 endpoint host: must be non-empty without whitespace or control characters",
    });
  }
  if (input.region.length === 0 || input.region.includes("/") || hasControlOrSpace(input.region)) {
    throw new StorageError({
      operation: "createBunS3StorageDriver",
      reason: "INVALID_KEY",
      detail:
        "Invalid S3 region: must be non-empty without slashes, whitespace, or control characters",
    });
  }
  if (
    input.accessKeyId.length === 0 ||
    input.accessKeyId.includes("/") ||
    hasControlOrSpace(input.accessKeyId)
  ) {
    throw new StorageError({
      operation: "createBunS3StorageDriver",
      reason: "INVALID_KEY",
      detail:
        "Invalid S3 accessKeyId: must be non-empty without slashes, whitespace, or control characters",
    });
  }
  if (input.sessionToken !== undefined) {
    if (
      input.sessionToken.trim().length === 0 ||
      hasDisallowedHeaderValueChar(input.sessionToken)
    ) {
      throw new StorageError({
        operation: "createBunS3StorageDriver",
        reason: "INVALID_KEY",
        detail: "Invalid S3 sessionToken: must be non-empty without CR/LF or control characters",
      });
    }
  }
}

const VALID_S3_BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const IPV4_BUCKET_RE = /^\d+\.\d+\.\d+\.\d+$/;

function assertValidS3BucketName(bucket: string): void {
  if (
    !VALID_S3_BUCKET_RE.test(bucket) ||
    bucket.includes("..") ||
    bucket.includes(".-") ||
    bucket.includes("-.") ||
    IPV4_BUCKET_RE.test(bucket)
  ) {
    throw new StorageError({
      operation: "createBunS3StorageDriver",
      reason: "INVALID_KEY",
      detail: `Invalid S3 bucket name "${bucket}"`,
    });
  }
}

async function readBoundedXmlText(res: Response, operation: string): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_XML_RESPONSE_BYTES) {
        await reader.cancel();
        throw new StorageError({
          operation,
          reason: "MULTIPART_XML_ERROR",
          detail: `S3 XML response exceeded ${MAX_XML_RESPONSE_BYTES} bytes`,
        });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

/**
 * Production S3 / RustFS driver backed by `Bun.S3Client` + explicit SigV4 Multipart REST calls.
 * Never calls `S3File.writer().end(err)` so partial streams can never accidentally commit!
 */
export function createBunS3StorageDriver(config: S3StorageConfig): S3StorageDriverService {
  assertValidS3BucketName(config.bucket);
  const accessKeyId = Redacted.isRedacted(config.accessKeyId)
    ? Redacted.value(config.accessKeyId)
    : config.accessKeyId;
  const secretAccessKey = Redacted.isRedacted(config.secretAccessKey)
    ? Redacted.value(config.secretAccessKey)
    : config.secretAccessKey;
  const rawSessionToken =
    config.sessionToken !== undefined ? Redacted.value(config.sessionToken) : undefined;
  const region = config.region ?? "us-east-1";
  const endpointBase = new URL(config.endpoint);
  assertValidSigV4Config({
    region,
    accessKeyId,
    host: endpointBase.host,
    sessionToken: rawSessionToken,
  });
  const sessionToken = rawSessionToken?.trim();
  const fetchFn = config.fetchOverride ?? fetch;

  const s3 = new S3Client({
    endpoint: config.endpoint,
    region,
    bucket: config.bucket,
    accessKeyId,
    secretAccessKey,
    ...(sessionToken !== undefined && { sessionToken }),
    virtualHostedStyle: config.virtualHostedStyle ?? false,
  });

  const signedS3Request = async (input: {
    readonly operation: string;
    readonly method: "GET" | "POST" | "PUT" | "DELETE";
    readonly objectKey?: string;
    readonly query?: ReadonlyArray<readonly [string, string]>;
    readonly contentType?: string;
    readonly body?: Uint8Array | string;
    readonly timeoutMs?: number;
  }): Promise<Response> => {
    const now = new Date();
    const isoBasic = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = isoBasic.slice(0, 8);

    const basePath = endpointBase.pathname.replace(/\/$/, "");
    const encodedKey =
      input.objectKey !== undefined ? `/${awsUriEncode(input.objectKey, false)}` : "";
    const canonicalUri = config.virtualHostedStyle
      ? `${basePath}${encodedKey || "/"}`
      : `${basePath}/${awsUriEncode(config.bucket, true)}${encodedKey}`;
    const hostHeader = config.virtualHostedStyle
      ? `${config.bucket}.${endpointBase.host}`
      : endpointBase.host;

    const sortedQuery = [...(input.query ?? [])].sort((a, b) =>
      a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1,
    );
    const canonicalQueryString = sortedQuery
      .map(([k, v]) => `${awsUriEncode(k, true)}=${awsUriEncode(v, true)}`)
      .join("&");

    const bodyBytes =
      input.body === undefined
        ? new Uint8Array(0)
        : typeof input.body === "string"
          ? new TextEncoder().encode(input.body)
          : input.body;
    const payloadHash = sha256HexBytes(bodyBytes);

    const headerPairs: Array<[string, string]> = [
      ["host", hostHeader],
      ["x-amz-content-sha256", payloadHash],
      ["x-amz-date", isoBasic],
    ];
    if (input.contentType !== undefined) {
      if (
        input.contentType.trim().length === 0 ||
        hasDisallowedHeaderValueChar(input.contentType)
      ) {
        throw new StorageError({
          operation: input.operation,
          reason: "INVALID_KEY",
          detail: "Invalid S3 contentType: must be non-empty without CR/LF or control characters",
        });
      }
      headerPairs.push(["content-type", input.contentType.trim().replace(/[ \t]+/g, " ")]);
    }
    if (sessionToken !== undefined) {
      headerPairs.push(["x-amz-security-token", sessionToken.replace(/[ \t]+/g, " ")]);
    }
    headerPairs.sort((a, b) => (a[0] < b[0] ? -1 : 1));

    const canonicalHeaders = headerPairs
      .map(([k, v]) => `${k}:${v.trim().replace(/[ \t]+/g, " ")}\n`)
      .join("");
    const signedHeaders = headerPairs.map(([k]) => k).join(";");

    const canonicalRequest = [
      input.method,
      canonicalUri,
      canonicalQueryString,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      isoBasic,
      credentialScope,
      sha256HexBytes(canonicalRequest),
    ].join("\n");

    const kDate = hmacSha256Raw(`AWS4${secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256Raw(kDate, region);
    const kService = hmacSha256Raw(kRegion, "s3");
    const kSigning = hmacSha256Raw(kService, "aws4_request");
    const signature = hmacSha256Hex(kSigning, stringToSign);

    const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const reqUrl = `${endpointBase.protocol}//${hostHeader}${canonicalUri}${
      canonicalQueryString ? `?${canonicalQueryString}` : ""
    }`;

    const headersInit: Record<string, string> = {
      authorization,
    };
    for (const [k, v] of headerPairs) {
      if (k !== "host") {
        headersInit[k] = v;
      }
    }

    return await fetchFn(reqUrl, {
      method: input.method,
      headers: headersInit,
      ...(bodyBytes.byteLength > 0 && { body: bodyBytes as Uint8Array<ArrayBuffer> }),
      signal: AbortSignal.timeout(input.timeoutMs ?? 15_000),
    });
  };

  return {
    presignPutUrl: ({ key, contentType, expiresInSeconds }) =>
      Effect.try({
        try: () =>
          s3.presign(key, {
            method: "PUT",
            type: contentType,
            expiresIn: expiresInSeconds,
          }),
        catch: (err) =>
          new StorageError({
            operation: "presignPutUrl",
            reason: "UPSTREAM_ERROR",
            detail: err instanceof Error ? err.message : String(err),
          }),
      }),

    presignGetUrl: ({ key, expiresInSeconds }) =>
      Effect.try({
        try: () =>
          s3.presign(key, {
            method: "GET",
            expiresIn: expiresInSeconds,
          }),
        catch: (err) =>
          new StorageError({
            operation: "presignGetUrl",
            reason: "UPSTREAM_ERROR",
            detail: err instanceof Error ? err.message : String(err),
          }),
      }),

    putBytes: ({ key, bytes, contentType }) =>
      Effect.tryPromise({
        try: async () => {
          await s3.write(key, bytes, { type: contentType });
          const stat = await s3.stat(key);
          return {
            etag: stat.etag,
            byteLength: stat.size,
          };
        },
        catch: (err) =>
          new StorageError({
            operation: "putBytes",
            reason: "UPSTREAM_ERROR",
            detail: err instanceof Error ? err.message : String(err),
          }),
      }),

    headObject: (key) =>
      Effect.tryPromise({
        try: async () => {
          const stat = await s3.stat(key);
          return {
            etag: stat.etag,
            byteLength: stat.size,
            contentType: stat.type,
            lastModifiedMs: stat.lastModified.getTime(),
          };
        },
        catch: (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          const isNotFound = /404|not\s*found|nosuchkey/i.test(msg);
          return new StorageError({
            operation: "headObject",
            reason: isNotFound ? "NOT_FOUND" : "UPSTREAM_ERROR",
            detail: msg,
          });
        },
      }),

    deleteObject: (key) =>
      Effect.tryPromise({
        try: async () => {
          await s3.delete(key);
        },
        catch: (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (/404|not\s*found|nosuchkey/i.test(msg)) {
            return new StorageError({
              operation: "deleteObject",
              reason: "NOT_FOUND",
              detail: msg,
            });
          }
          return new StorageError({
            operation: "deleteObject",
            reason: "UPSTREAM_ERROR",
            detail: msg,
          });
        },
      }).pipe(
        // S3 DELETE is idempotent: 404 counts as deleted!
        Effect.catchIf(
          (e) => e.reason === "NOT_FOUND",
          () => Effect.void,
        ),
      ),

    createMultipartUpload: ({ key, contentType }) =>
      Effect.tryPromise({
        try: async () => {
          const res = await signedS3Request({
            operation: "createMultipartUpload",
            method: "POST",
            objectKey: key,
            query: [["uploads", ""]],
            contentType,
          });
          const xml = await readBoundedXmlText(res, "createMultipartUpload");
          if (res.status < 200 || res.status >= 300) {
            throw new StorageError({
              operation: "createMultipartUpload",
              reason: "MULTIPART_XML_ERROR",
              detail: `CreateMultipartUpload failed (HTTP ${res.status})`,
            });
          }
          const parsed = parseS3Xml(xml, "createMultipartUpload");
          if (parsed.Error !== undefined) {
            const code = extractS3ErrorCode(parsed) ?? `HTTP_${res.status}`;
            throw new StorageError({
              operation: "createMultipartUpload",
              reason: "MULTIPART_XML_ERROR",
              detail: `CreateMultipartUpload failed (${code})`,
            });
          }
          const resultNode = isRecord(parsed.InitiateMultipartUploadResult)
            ? parsed.InitiateMultipartUploadResult
            : parsed;
          const uploadId = xmlText(resultNode.UploadId);
          if (!uploadId) {
            throw new StorageError({
              operation: "createMultipartUpload",
              reason: "MULTIPART_XML_ERROR",
              detail: "CreateMultipartUpload XML missing <UploadId>",
            });
          }
          return { uploadId };
        },
        catch: (err) =>
          err instanceof StorageError
            ? err
            : new StorageError({
                operation: "createMultipartUpload",
                reason: "UPSTREAM_ERROR",
                detail: err instanceof Error ? err.message : String(err),
              }),
      }),

    uploadPart: ({ key, uploadId, partNumber, body }) =>
      Effect.tryPromise({
        try: async () => {
          const res = await signedS3Request({
            operation: "uploadPart",
            method: "PUT",
            objectKey: key,
            query: [
              ["partNumber", String(partNumber)],
              ["uploadId", uploadId],
            ],
            body,
            timeoutMs: 30_000,
          });
          if (res.status < 200 || res.status >= 300) {
            await readBoundedXmlText(res, "uploadPart");
            throw new StorageError({
              operation: "uploadPart",
              reason: "UPSTREAM_ERROR",
              detail: `UploadPart #${partNumber} returned HTTP ${res.status}`,
            });
          }
          const etag = res.headers.get("etag")?.trim();
          if (!etag) {
            throw new StorageError({
              operation: "uploadPart",
              reason: "MULTIPART_XML_ERROR",
              detail: `UploadPart #${partNumber} response missing ETag header`,
            });
          }
          return { partNumber, etag };
        },
        catch: (err) =>
          err instanceof StorageError
            ? err
            : new StorageError({
                operation: "uploadPart",
                reason: "UPSTREAM_ERROR",
                detail: err instanceof Error ? err.message : String(err),
              }),
      }),

    completeMultipartUpload: ({ key, uploadId, parts }) =>
      Effect.tryPromise({
        try: async () => {
          const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
          const xmlPayload = `<CompleteMultipartUpload>${sorted
            .map(
              (p) =>
                `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`,
            )
            .join("")}</CompleteMultipartUpload>`;

          const res = await signedS3Request({
            operation: "completeMultipartUpload",
            method: "POST",
            objectKey: key,
            query: [["uploadId", uploadId]],
            contentType: "application/xml",
            body: xmlPayload,
            timeoutMs: 30_000,
          });
          // Critical S3/RustFS contract: CompleteMultipartUpload can return HTTP 200 OK with `<Error>` in XML body!
          const xml = await readBoundedXmlText(res, "completeMultipartUpload");
          const parsed =
            res.status >= 200 && res.status < 300
              ? parseS3Xml(xml, "completeMultipartUpload")
              : tryParseS3Xml(xml);
          if (res.status < 200 || res.status >= 300 || parsed?.Error !== undefined) {
            const code = extractS3ErrorCode(parsed) ?? `HTTP_${res.status}`;
            throw new StorageError({
              operation: "completeMultipartUpload",
              reason: "MULTIPART_XML_ERROR",
              detail: `CompleteMultipartUpload failed (${code})`,
            });
          }
          const resultNode = isRecord(parsed?.CompleteMultipartUploadResult)
            ? parsed.CompleteMultipartUploadResult
            : parsed;
          const etag = resultNode !== undefined ? xmlText(resultNode.ETag) : undefined;
          if (!etag) {
            throw new StorageError({
              operation: "completeMultipartUpload",
              reason: "MULTIPART_XML_ERROR",
              detail: "CompleteMultipartUpload XML missing <ETag>",
            });
          }
          return { etag };
        },
        catch: (err) =>
          err instanceof StorageError
            ? err
            : new StorageError({
                operation: "completeMultipartUpload",
                reason: "UPSTREAM_ERROR",
                detail: err instanceof Error ? err.message : String(err),
              }),
      }),

    abortMultipartUpload: ({ key, uploadId }) =>
      Effect.tryPromise({
        try: async () => {
          const res = await signedS3Request({
            operation: "abortMultipartUpload",
            method: "DELETE",
            objectKey: key,
            query: [["uploadId", uploadId]],
          });
          // 204 No Content or 404 NoSuchUpload both mean the multipart upload is gone
          if (res.status === 404 || (res.status >= 200 && res.status < 300)) {
            return;
          }
          const xml = await readBoundedXmlText(res, "abortMultipartUpload");
          const parsed = tryParseS3Xml(xml);
          if (extractS3ErrorCode(parsed) === "NoSuchUpload") {
            return;
          }
          throw new StorageError({
            operation: "abortMultipartUpload",
            reason: "UPSTREAM_ERROR",
            detail: `AbortMultipartUpload returned HTTP ${res.status}`,
          });
        },
        catch: (err) =>
          err instanceof StorageError
            ? err
            : new StorageError({
                operation: "abortMultipartUpload",
                reason: "UPSTREAM_ERROR",
                detail: err instanceof Error ? err.message : String(err),
              }),
      }),

    listMultipartUploads: (input = {}) =>
      Effect.tryPromise({
        try: async () => {
          const query: Array<[string, string]> = [["uploads", ""]];
          if (input.prefix !== undefined) query.push(["prefix", input.prefix]);
          if (input.keyMarker !== undefined) query.push(["key-marker", input.keyMarker]);
          if (input.uploadIdMarker !== undefined) {
            query.push(["upload-id-marker", input.uploadIdMarker]);
          }
          if (input.maxUploads !== undefined) {
            query.push(["max-uploads", String(input.maxUploads)]);
          }

          const res = await signedS3Request({
            operation: "listMultipartUploads",
            method: "GET",
            query,
          });
          const xml = await readBoundedXmlText(res, "listMultipartUploads");
          if (res.status < 200 || res.status >= 300) {
            throw new StorageError({
              operation: "listMultipartUploads",
              reason: "UPSTREAM_ERROR",
              detail: `ListMultipartUploads returned HTTP ${res.status}`,
            });
          }
          const parsed = parseS3Xml(xml, "listMultipartUploads");
          if (parsed.Error !== undefined) {
            const code = extractS3ErrorCode(parsed) ?? `HTTP_${res.status}`;
            throw new StorageError({
              operation: "listMultipartUploads",
              reason: "UPSTREAM_ERROR",
              detail: `ListMultipartUploads failed (${code})`,
            });
          }

          const resultNode = isRecord(parsed.ListMultipartUploadsResult)
            ? parsed.ListMultipartUploadsResult
            : parsed;
          const rawUploads = resultNode.Upload;
          const uploadNodes = Array.isArray(rawUploads)
            ? rawUploads
            : rawUploads !== undefined
              ? [rawUploads]
              : [];

          const uploads: Array<S3ListedMultipartUpload> = [];
          for (const node of uploadNodes) {
            if (!isRecord(node)) continue;
            const key = xmlText(node.Key);
            const uploadId = xmlText(node.UploadId);
            const initiatedStr = xmlText(node.Initiated);
            if (key && uploadId) {
              const parsedTs = initiatedStr ? Date.parse(initiatedStr) : Date.now();
              uploads.push({
                key,
                uploadId,
                initiatedAtMs: Number.isFinite(parsedTs) ? parsedTs : Date.now(),
              });
            }
          }

          const isTruncated = xmlText(resultNode.IsTruncated)?.toLowerCase() === "true";
          const nextKeyMarker = xmlText(resultNode.NextKeyMarker);
          const nextUploadIdMarker = xmlText(resultNode.NextUploadIdMarker);

          return {
            uploads,
            isTruncated,
            ...(nextKeyMarker ? { nextKeyMarker } : {}),
            ...(nextUploadIdMarker ? { nextUploadIdMarker } : {}),
          };
        },
        catch: (err) =>
          err instanceof StorageError
            ? err
            : new StorageError({
                operation: "listMultipartUploads",
                reason: "UPSTREAM_ERROR",
                detail: err instanceof Error ? err.message : String(err),
              }),
      }),

    listObjectsV2: (input = {}) =>
      Effect.tryPromise({
        try: async () => {
          const listRes = await s3.list({
            ...(input.prefix !== undefined && { prefix: input.prefix }),
            ...(input.startAfter !== undefined && { startAfter: input.startAfter }),
            ...(input.maxKeys !== undefined && { maxKeys: input.maxKeys }),
          });
          const contents: Array<S3ListedObject> = (listRes.contents ?? []).map((item) => ({
            key: item.key,
            byteLength: item.size ?? 0,
            lastModifiedMs: item.lastModified ? Date.parse(item.lastModified) : Date.now(),
            ...(item.eTag !== undefined && { etag: item.eTag }),
          }));
          const lastKey = contents.at(-1)?.key;
          return {
            contents,
            isTruncated: listRes.isTruncated === true,
            ...(listRes.isTruncated && lastKey !== undefined ? { nextStartAfter: lastKey } : {}),
          };
        },
        catch: (err) =>
          new StorageError({
            operation: "listObjectsV2",
            reason: "UPSTREAM_ERROR",
            detail: err instanceof Error ? err.message : String(err),
          }),
      }),
  };
}
