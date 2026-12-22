import { Context, Effect, Redacted, Schema, type Stream } from "effect";

import { sha256Hex } from "../crypto";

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
    "POINTER_CONFLICT",
    "UNKNOWN_COMMIT",
    "UNSUPPORTED_TRANSACTION",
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
        const etag = `"${sha256Hex(copy).slice(0, 32)}"`;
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
        const etag = `"part_${partNumber}_${sha256Hex(copy).slice(0, 16)}"`;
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
        const etag = `"${sha256Hex(merged).slice(0, 32)}-${sorted.length}"`;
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
