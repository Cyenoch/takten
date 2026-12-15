import { CryptoHasher, S3Client } from "bun";
import { Context, Effect, Redacted, Schema, type Stream } from "effect";

export class StorageError extends Schema.TaggedError<StorageError>()("StorageError", {
  operation: Schema.String,
  reason: Schema.Literals([
    "NOT_FOUND",
    "SIZE_EXCEEDED",
    "SIZE_MISMATCH",
    "INVALID_KEY",
    "MULTIPART_XML_ERROR",
    "UPSTREAM_ERROR",
    "LEASE_CONFLICT",
    "UNKNOWN_COMMIT",
  ]),
  detail: Schema.String,
}) {
  override get message(): string {
    return `[server/storage/${this.operation}] ${this.reason}: ${this.detail}`;
  }
}

export interface S3StorageConfig {
  readonly endpoint: string;
  readonly region?: string;
  readonly bucket: string;
  readonly accessKeyId: Redacted.Redacted<string> | string;
  readonly secretAccessKey: Redacted.Redacted<string> | string;
  readonly sessionToken?: Redacted.Redacted<string>;
  readonly virtualHostedStyle?: boolean;
  /** Optional fetch override for SigV4 multipart XML tests. */
  readonly fetchOverride?: typeof fetch;
}

export interface S3HeadMetadata {
  readonly etag: string;
  readonly byteLength: number;
  readonly contentType?: string;
  readonly lastModifiedMs?: number;
}

export interface S3MultipartUploadPart {
  readonly partNumber: number;
  readonly etag: string;
}

export interface S3ListedMultipartUpload {
  readonly key: string;
  readonly uploadId: string;
  readonly initiatedAtMs: number;
}

export interface S3ListedObject {
  readonly key: string;
  readonly byteLength: number;
  readonly lastModifiedMs: number;
  readonly etag?: string;
}

export interface S3StorageDriverService {
  readonly presignPutUrl: (input: {
    readonly key: string;
    readonly contentType: string;
    readonly expiresInSeconds: number;
  }) => Effect.Effect<string, StorageError>;
  readonly presignGetUrl: (input: {
    readonly key: string;
    readonly expiresInSeconds: number;
  }) => Effect.Effect<string, StorageError>;
  readonly putBytes: (input: {
    readonly key: string;
    readonly bytes: Uint8Array;
    readonly contentType: string;
  }) => Effect.Effect<{ readonly etag: string; readonly byteLength: number }, StorageError>;
  readonly headObject: (key: string) => Effect.Effect<S3HeadMetadata, StorageError>;
  readonly deleteObject: (key: string) => Effect.Effect<void, StorageError>;
  readonly createMultipartUpload: (input: {
    readonly key: string;
    readonly contentType: string;
  }) => Effect.Effect<{ readonly uploadId: string }, StorageError>;
  readonly uploadPart: (input: {
    readonly key: string;
    readonly uploadId: string;
    readonly partNumber: number;
    readonly body: Uint8Array;
  }) => Effect.Effect<S3MultipartUploadPart, StorageError>;
  readonly completeMultipartUpload: (input: {
    readonly key: string;
    readonly uploadId: string;
    readonly parts: ReadonlyArray<S3MultipartUploadPart>;
  }) => Effect.Effect<{ readonly etag: string }, StorageError>;
  readonly abortMultipartUpload: (input: {
    readonly key: string;
    readonly uploadId: string;
  }) => Effect.Effect<void, StorageError>;
  readonly listMultipartUploads: (input?: {
    readonly prefix?: string;
    readonly keyMarker?: string;
    readonly uploadIdMarker?: string;
    readonly maxUploads?: number;
  }) => Effect.Effect<
    {
      readonly uploads: ReadonlyArray<S3ListedMultipartUpload>;
      readonly isTruncated: boolean;
      readonly nextKeyMarker?: string;
      readonly nextUploadIdMarker?: string;
    },
    StorageError
  >;
  readonly listObjectsV2: (input?: {
    readonly prefix?: string;
    readonly startAfter?: string;
    readonly maxKeys?: number;
  }) => Effect.Effect<
    {
      readonly contents: ReadonlyArray<S3ListedObject>;
      readonly isTruncated: boolean;
      readonly nextStartAfter?: string;
    },
    StorageError
  >;
}

export class S3StorageDriver extends Context.Service<S3StorageDriver, S3StorageDriverService>()(
  "@takten/server/storage/S3StorageDriver",
) {}

const SEGMENT_SLUG_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function buildImmutableAttemptObjectKey(input: {
  readonly ownerScope: string;
  readonly logicalObjectId: string;
  readonly attemptId: string;
}): string {
  const { ownerScope, logicalObjectId, attemptId } = input;
  for (const [label, val] of [
    ["ownerScope", ownerScope],
    ["logicalObjectId", logicalObjectId],
    ["attemptId", attemptId],
  ] as const) {
    if (!SEGMENT_SLUG_RE.test(val) || val === "." || val === "..") {
      throw new StorageError({
        operation: "buildObjectKey",
        reason: "INVALID_KEY",
        detail: `Invalid ${label} segment "${val}"`,
      });
    }
  }
  return `objects/${ownerScope}/${logicalObjectId}/${attemptId}`;
}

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

function unescapeXml(str: string): string {
  return str.replace(
    /&(quot|apos|lt|gt|amp|#x[0-9a-fA-F]{1,6}|#[0-9]{1,7});/g,
    (full, ent: string) => {
      switch (ent) {
        case "quot":
          return '"';
        case "apos":
          return "'";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "amp":
          return "&";
        default: {
          const cp = ent.startsWith("#x")
            ? Number.parseInt(ent.slice(2), 16)
            : Number.parseInt(ent.slice(1), 10);
          return Number.isInteger(cp) &&
            cp >= 0x09 &&
            cp <= 0x10ffff &&
            (cp < 0xd800 || cp > 0xdfff)
            ? String.fromCodePoint(cp)
            : full;
        }
      }
    },
  );
}

function extractXmlTag(xml: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`);
  const m = re.exec(xml);
  const raw = m?.[1]?.trim();
  return raw !== undefined ? unescapeXml(raw) : undefined;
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
  const sessionToken =
    config.sessionToken !== undefined ? Redacted.value(config.sessionToken) : undefined;
  const region = config.region ?? "us-east-1";
  const endpointBase = new URL(config.endpoint);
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
      headerPairs.push(["content-type", input.contentType]);
    }
    if (sessionToken !== undefined) {
      headerPairs.push(["x-amz-security-token", sessionToken]);
    }
    headerPairs.sort((a, b) => (a[0] < b[0] ? -1 : 1));

    const canonicalHeaders = headerPairs.map(([k, v]) => `${k}:${v.trim()}\n`).join("");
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
          if (res.status < 200 || res.status >= 300 || xml.includes("<Error>")) {
            throw new StorageError({
              operation: "createMultipartUpload",
              reason: "MULTIPART_XML_ERROR",
              detail: `CreateMultipartUpload failed (HTTP ${res.status})`,
            });
          }
          const uploadId = extractXmlTag(xml, "UploadId");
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
          if (res.status < 200 || res.status >= 300 || xml.includes("<Error>")) {
            const code = extractXmlTag(xml, "Code") ?? `HTTP_${res.status}`;
            throw new StorageError({
              operation: "completeMultipartUpload",
              reason: "MULTIPART_XML_ERROR",
              detail: `CompleteMultipartUpload failed (${code})`,
            });
          }
          const etag = extractXmlTag(xml, "ETag");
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
          if (xml.includes("NoSuchUpload")) {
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
          if (res.status < 200 || res.status >= 300 || xml.includes("<Error>")) {
            throw new StorageError({
              operation: "listMultipartUploads",
              reason: "UPSTREAM_ERROR",
              detail: `ListMultipartUploads returned HTTP ${res.status}`,
            });
          }

          const uploads: Array<S3ListedMultipartUpload> = [];
          const uploadBlockRe = /<Upload>([\s\S]*?)<\/Upload>/g;
          let match: RegExpExecArray | null;
          while ((match = uploadBlockRe.exec(xml)) !== null) {
            const block = match[1]!;
            const key = extractXmlTag(block, "Key");
            const uploadId = extractXmlTag(block, "UploadId");
            const initiatedStr = extractXmlTag(block, "Initiated");
            if (key && uploadId) {
              const parsedTs = initiatedStr ? Date.parse(initiatedStr) : Date.now();
              uploads.push({
                key,
                uploadId,
                initiatedAtMs: Number.isFinite(parsedTs) ? parsedTs : Date.now(),
              });
            }
          }

          const isTruncated = extractXmlTag(xml, "IsTruncated")?.toLowerCase() === "true";
          const nextKeyMarker = extractXmlTag(xml, "NextKeyMarker");
          const nextUploadIdMarker = extractXmlTag(xml, "NextUploadIdMarker");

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

// ============================================================================
// Deterministic In-Memory S3 Driver (for unit tests without external RustFS)
// ============================================================================

export interface InMemoryS3ObjectRecord {
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly etag: string;
  readonly lastModifiedMs: number;
}

export interface InMemoryS3MultipartSession {
  readonly uploadId: string;
  readonly key: string;
  readonly contentType: string;
  readonly initiatedAtMs: number;
  readonly parts: Map<number, { readonly bytes: Uint8Array; readonly etag: string }>;
}

export function createInMemoryS3StorageDriver(options?: {
  readonly nowMs?: () => number;
  readonly failCompleteWith200XmlErrorOnce?: { value: boolean };
}): {
  readonly driver: S3StorageDriverService;
  readonly objects: Map<string, InMemoryS3ObjectRecord>;
  readonly multipartUploads: Map<string, InMemoryS3MultipartSession>;
  readonly abortedUploadIds: Array<string>;
} {
  const nowMs = options?.nowMs ?? Date.now;
  const objects = new Map<string, InMemoryS3ObjectRecord>();
  const multipartUploads = new Map<string, InMemoryS3MultipartSession>();
  const abortedUploadIds: Array<string> = [];
  let nextUploadSeq = 1;

  const driver: S3StorageDriverService = {
    presignPutUrl: ({ key, expiresInSeconds }) =>
      Effect.succeed(
        `https://s3.mock.local/put/${encodeURIComponent(key)}?exp=${expiresInSeconds}`,
      ),
    presignGetUrl: ({ key, expiresInSeconds }) =>
      Effect.succeed(
        `https://s3.mock.local/get/${encodeURIComponent(key)}?exp=${expiresInSeconds}`,
      ),
    putBytes: ({ key, bytes, contentType }) =>
      Effect.sync(() => {
        const copy = bytes.slice();
        const etag = `"${sha256HexBytes(copy).slice(0, 32)}"`;
        objects.set(key, {
          bytes: copy,
          contentType,
          etag,
          lastModifiedMs: nowMs(),
        });
        return { etag, byteLength: copy.byteLength };
      }),
    headObject: (key) =>
      Effect.suspend(() => {
        const obj = objects.get(key);
        if (!obj) {
          return Effect.fail(
            new StorageError({
              operation: "headObject",
              reason: "NOT_FOUND",
              detail: `Key "${key}" not found`,
            }),
          );
        }
        return Effect.succeed({
          etag: obj.etag,
          byteLength: obj.bytes.byteLength,
          contentType: obj.contentType,
          lastModifiedMs: obj.lastModifiedMs,
        });
      }),
    deleteObject: (key) =>
      Effect.sync(() => {
        objects.delete(key);
      }),
    createMultipartUpload: ({ key, contentType }) =>
      Effect.sync(() => {
        const uploadId = `mpu_${nextUploadSeq++}`;
        multipartUploads.set(uploadId, {
          uploadId,
          key,
          contentType,
          initiatedAtMs: nowMs(),
          parts: new Map(),
        });
        return { uploadId };
      }),
    uploadPart: ({ key, uploadId, partNumber, body }) =>
      Effect.suspend(() => {
        const mpu = multipartUploads.get(uploadId);
        if (!mpu || mpu.key !== key) {
          return Effect.fail(
            new StorageError({
              operation: "uploadPart",
              reason: "NOT_FOUND",
              detail: `Multipart upload "${uploadId}" not found`,
            }),
          );
        }
        const copy = body.slice();
        const etag = `"part_${partNumber}_${sha256HexBytes(copy).slice(0, 16)}"`;
        mpu.parts.set(partNumber, { bytes: copy, etag });
        return Effect.succeed({ partNumber, etag });
      }),
    completeMultipartUpload: ({ key, uploadId, parts }) =>
      Effect.suspend(() => {
        if (options?.failCompleteWith200XmlErrorOnce?.value) {
          options.failCompleteWith200XmlErrorOnce.value = false;
          return Effect.fail(
            new StorageError({
              operation: "completeMultipartUpload",
              reason: "MULTIPART_XML_ERROR",
              detail: "Simulated S3 200 OK <Error>InternalError</Error>",
            }),
          );
        }
        const mpu = multipartUploads.get(uploadId);
        if (!mpu || mpu.key !== key) {
          return Effect.fail(
            new StorageError({
              operation: "completeMultipartUpload",
              reason: "NOT_FOUND",
              detail: `Multipart upload "${uploadId}" not found`,
            }),
          );
        }
        const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
        let total = 0;
        const buffers: Array<Uint8Array> = [];
        for (const p of sorted) {
          const stored = mpu.parts.get(p.partNumber);
          if (!stored || stored.etag !== p.etag) {
            return Effect.fail(
              new StorageError({
                operation: "completeMultipartUpload",
                reason: "MULTIPART_XML_ERROR",
                detail: `InvalidPart #${p.partNumber}`,
              }),
            );
          }
          total += stored.bytes.byteLength;
          buffers.push(stored.bytes);
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const b of buffers) {
          merged.set(b, offset);
          offset += b.byteLength;
        }
        const etag = `"${sha256HexBytes(merged).slice(0, 32)}-${sorted.length}"`;
        objects.set(key, {
          bytes: merged,
          contentType: mpu.contentType,
          etag,
          lastModifiedMs: nowMs(),
        });
        multipartUploads.delete(uploadId);
        return Effect.succeed({ etag });
      }),
    abortMultipartUpload: ({ uploadId }) =>
      Effect.sync(() => {
        multipartUploads.delete(uploadId);
        abortedUploadIds.push(uploadId);
      }),
    listMultipartUploads: (input = {}) =>
      Effect.sync(() => {
        const maxUploads = input.maxUploads ?? 100;
        const all = Array.from(multipartUploads.values())
          .filter((u) => (input.prefix ? u.key.startsWith(input.prefix) : true))
          .sort((a, b) =>
            a.key === b.key ? (a.uploadId < b.uploadId ? -1 : 1) : a.key < b.key ? -1 : 1,
          );
        let startIdx = 0;
        if (input.keyMarker !== undefined) {
          startIdx = all.findIndex(
            (u) =>
              u.key > input.keyMarker! ||
              (u.key === input.keyMarker! &&
                (input.uploadIdMarker === undefined || u.uploadId > input.uploadIdMarker)),
          );
          if (startIdx === -1) startIdx = all.length;
        }
        const page = all.slice(startIdx, startIdx + maxUploads);
        const isTruncated = startIdx + maxUploads < all.length;
        const last = page.at(-1);
        return {
          uploads: page.map((u) => ({
            key: u.key,
            uploadId: u.uploadId,
            initiatedAtMs: u.initiatedAtMs,
          })),
          isTruncated,
          ...(isTruncated && last !== undefined
            ? { nextKeyMarker: last.key, nextUploadIdMarker: last.uploadId }
            : {}),
        };
      }),
    listObjectsV2: (input = {}) =>
      Effect.sync(() => {
        const maxKeys = input.maxKeys ?? 100;
        const keys = Array.from(objects.keys())
          .filter((k) => (input.prefix ? k.startsWith(input.prefix) : true))
          .sort();
        let startIdx = 0;
        if (input.startAfter !== undefined) {
          startIdx = keys.findIndex((k) => k > input.startAfter!);
          if (startIdx === -1) startIdx = keys.length;
        }
        const pageKeys = keys.slice(startIdx, startIdx + maxKeys);
        const isTruncated = startIdx + maxKeys < keys.length;
        const contents: Array<S3ListedObject> = pageKeys.map((k) => {
          const o = objects.get(k)!;
          return {
            key: k,
            byteLength: o.bytes.byteLength,
            lastModifiedMs: o.lastModifiedMs,
            etag: o.etag,
          };
        });
        const last = contents.at(-1);
        return {
          contents,
          isTruncated,
          ...(isTruncated && last !== undefined ? { nextStartAfter: last.key } : {}),
        };
      }),
  };

  return { driver, objects, multipartUploads, abortedUploadIds };
}

export type ByteStreamInput<E = never, R = never> = Stream.Stream<Uint8Array, E, R>;
