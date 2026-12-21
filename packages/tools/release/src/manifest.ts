import { lstat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { DateTime, Effect, FileSystem, Result, Schema } from "effect";

import { errorMessage, ReleaseError } from "./errors";

export const ARCHIVE_FORMAT_VERSION = 2;

const sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const bytes = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const ReceiptSchema = Schema.Struct({
  packages: Schema.Record(Schema.String, bytes),
  url: Schema.optionalKey(Schema.String),
});

export const ManifestSchema = Schema.Struct({
  formatVersion: Schema.Literal(ARCHIVE_FORMAT_VERSION),
  project: Schema.String,
  target: Schema.Literals(["web", "native", "cloudflare", "wechat", "douyin"]),
  /** What the game knows itself as; crash reports contain it. */
  buildId: Schema.String.check(Schema.isMinLength(1)),
  /** Null outside of a Git repository. `dirty`: the sources had changes that the commit does not contain. */
  commit: Schema.NullOr(Schema.Struct({ id: Schema.String, dirty: Schema.Boolean })),
  /** Every file of the build, sorted by path. */
  files: Schema.Array(Schema.Struct({ path: Schema.String, bytes, sha256 })),
  /** What this version downloads from the game's own server. Those files have to stay there as long as it is played. */
  remote: Schema.optionalKey(
    Schema.Struct({
      url: Schema.String,
      files: Schema.Array(Schema.Struct({ name: Schema.String, asset: Schema.String, bytes })),
    }),
  ),
  /** Bytes of the main package and of each subpackage. */
  packages: Schema.Record(Schema.String, bytes),
  /** Script of the build to its source map, relative to the archive. */
  maps: Schema.Record(Schema.String, Schema.String),
  /** Packages from npm with code in the game. A null licence is not declared in the package. */
  dependencies: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      version: Schema.String,
      license: Schema.NullOr(Schema.String),
    }),
  ),
});

export type Manifest = (typeof ManifestSchema)["Type"];

export const UploadReceiptSchema = Schema.Struct({
  at: Schema.DateTimeUtcFromString,
  version: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/)),
  description: Schema.String,
  appid: Schema.String.check(Schema.isMinLength(1)),
  robot: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 })),
  packages: Schema.Record(Schema.String, bytes),
  url: Schema.optionalKey(Schema.String),
});

export type UploadReceipt = (typeof UploadReceiptSchema)["Type"];

export const manifestFile = (archive: string): string => join(archive, "manifest.json");

const decodeManifestStrict = Schema.decodeUnknownResult(ManifestSchema);
const decodeUploadReceiptStrict = Schema.decodeUnknownResult(UploadReceiptSchema);
const encodeUploadReceiptEffect = Schema.encodeEffect(UploadReceiptSchema);

const isStrictlyInside = (parent: string, child: string): boolean => {
  const rel = relative(parent, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

const lstatOrUndefined = (targetPath: string) =>
  Effect.tryPromise({
    try: () => lstat(targetPath),
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((cause) =>
      (cause as NodeJS.ErrnoException).code === "ENOENT"
        ? Effect.succeed(undefined)
        : Effect.fail(
            new ReleaseError({
              reason: `cannot inspect ${targetPath}: ${errorMessage(cause)}`,
              cause,
            }),
          ),
    ),
  );

const readJsonFile = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const raw = yield* fs
      .readFileString(file)
      .pipe(
        Effect.mapError(
          (cause) =>
            new ReleaseError({ reason: `cannot read ${file}: ${errorMessage(cause)}`, cause }),
        ),
      );
    return yield* Effect.try({
      try: () => JSON.parse(raw) as unknown,
      catch: (cause) =>
        new ReleaseError({ reason: `cannot read ${file}: ${errorMessage(cause)}`, cause }),
    });
  });

const decodeManifest = (file: string, json: unknown): Effect.Effect<Manifest, ReleaseError> => {
  const parsed = decodeManifestStrict(json, {
    errors: "all",
    onExcessProperty: "error",
  });
  if (Result.isFailure(parsed)) {
    return Effect.fail(
      new ReleaseError({ reason: `${file} is invalid:\n${parsed.failure.message}` }),
    );
  }
  return Effect.succeed(parsed.success);
};

export const readManifest: (
  archive: string,
) => Effect.Effect<Manifest, ReleaseError, FileSystem.FileSystem> = Effect.fn(
  "Release.readManifest",
)(function* (archive: string) {
  const file = manifestFile(archive);
  const json = yield* readJsonFile(file);
  return yield* decodeManifest(file, json);
});

/** Returns null for archives written in an earlier `formatVersion`, so `listArchives` ignores them without reading them. */
export const readCurrentManifest: (
  archive: string,
) => Effect.Effect<Manifest | null, ReleaseError, FileSystem.FileSystem> = Effect.fn(
  "Release.readCurrentManifest",
)(function* (archive: string) {
  const file = manifestFile(archive);
  const json = yield* readJsonFile(file);
  if (typeof json === "object" && json !== null && !Array.isArray(json)) {
    const version = (json as { formatVersion?: unknown }).formatVersion;
    if (
      typeof version === "number" &&
      Number.isInteger(version) &&
      version >= 1 &&
      version < ARCHIVE_FORMAT_VERSION
    ) {
      return null;
    }
  }
  return yield* decodeManifest(file, json);
});

export const formatUploadReceiptFilename = (version: string, at: DateTime.Utc): string =>
  `${version}-${DateTime.formatIso(at).replace(/[:.]/g, "-")}.json`;

export const writeUploadReceipt: (
  archive: string,
  receipt: UploadReceipt,
) => Effect.Effect<string, ReleaseError, FileSystem.FileSystem> = Effect.fn(
  "Release.writeUploadReceipt",
)(function* (archive: string, receipt: UploadReceipt) {
  const fs = yield* FileSystem.FileSystem;

  // Validate receipt fields and encode via Effect Schema BEFORE touching disk.
  const encoded = yield* encodeUploadReceiptEffect(receipt, {
    errors: "all",
    onExcessProperty: "error",
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ReleaseError({
          reason: `upload receipt is invalid:\n${cause.message}`,
          cause,
        }),
    ),
  );
  const verified = decodeUploadReceiptStrict(encoded, {
    errors: "all",
    onExcessProperty: "error",
  });
  if (Result.isFailure(verified)) {
    return yield* new ReleaseError({
      reason: `upload receipt is invalid:\n${verified.failure.message}`,
    });
  }

  // Ensure archive root exists and is not a symlink, then verify `uploads/` stays strictly within real archive root.
  const archiveBefore = yield* lstatOrUndefined(archive);
  if (archiveBefore?.isSymbolicLink()) {
    return yield* new ReleaseError({
      reason: `refusing symbolic link for archive folder: ${archive}`,
    });
  }
  if (!archiveBefore) {
    yield* fs
      .makeDirectory(archive, { recursive: true })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ReleaseError({ reason: `cannot create ${archive}: ${errorMessage(cause)}`, cause }),
        ),
      );
  }
  const archiveAfter = yield* lstatOrUndefined(archive);
  if (!archiveAfter || archiveAfter.isSymbolicLink() || !archiveAfter.isDirectory()) {
    return yield* new ReleaseError({
      reason: `refusing symbolic link or non-directory for archive folder: ${archive}`,
    });
  }
  const realArchive = yield* fs
    .realPath(archive)
    .pipe(
      Effect.mapError(
        (cause) =>
          new ReleaseError({ reason: `cannot inspect ${archive}: ${errorMessage(cause)}`, cause }),
      ),
    );

  const uploadsDir = join(archive, "uploads");
  const uploadsBefore = yield* lstatOrUndefined(uploadsDir);
  if (uploadsBefore && (uploadsBefore.isSymbolicLink() || !uploadsBefore.isDirectory())) {
    return yield* new ReleaseError({
      reason: `refusing symbolic link or non-directory for uploads folder: ${uploadsDir}`,
    });
  }
  yield* fs.makeDirectory(uploadsDir, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new ReleaseError({
          reason: `cannot create ${uploadsDir}: ${errorMessage(cause)}`,
          cause,
        }),
    ),
  );
  const uploadsAfter = yield* lstatOrUndefined(uploadsDir);
  if (!uploadsAfter || uploadsAfter.isSymbolicLink() || !uploadsAfter.isDirectory()) {
    return yield* new ReleaseError({
      reason: `refusing symbolic link or non-directory for uploads folder: ${uploadsDir}`,
    });
  }
  const realUploads = yield* fs.realPath(uploadsDir).pipe(
    Effect.mapError(
      (cause) =>
        new ReleaseError({
          reason: `cannot inspect ${uploadsDir}: ${errorMessage(cause)}`,
          cause,
        }),
    ),
  );
  if (!isStrictlyInside(realArchive, realUploads)) {
    return yield* new ReleaseError({
      reason: `uploads folder ${uploadsDir} escapes archive ${archive}`,
    });
  }

  const file = join(uploadsDir, formatUploadReceiptFilename(receipt.version, receipt.at));
  const fileInfo = yield* lstatOrUndefined(file);
  if (fileInfo?.isSymbolicLink()) {
    return yield* new ReleaseError({
      reason: `refusing symbolic link for upload receipt: ${file}`,
    });
  }

  // Atomic 0o600 `wx` temp write + uninterruptible rename; clean up temp file on any error/interruption.
  const tmpFile = join(uploadsDir, `.${crypto.randomUUID()}.tmp`);
  const payload = `${JSON.stringify(encoded, null, 2)}\n`;
  yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      let committed = false;
      yield* restore(
        fs
          .writeFileString(tmpFile, payload, { flag: "wx", mode: 0o600 })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ReleaseError({ reason: `cannot write ${file}: ${errorMessage(cause)}`, cause }),
            ),
          ),
      ).pipe(
        Effect.andThen(
          fs.rename(tmpFile, file).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                committed = true;
              }),
            ),
            Effect.mapError(
              (cause) =>
                new ReleaseError({ reason: `cannot write ${file}: ${errorMessage(cause)}`, cause }),
            ),
          ),
        ),
        Effect.onExit(() =>
          committed ? Effect.void : fs.remove(tmpFile, { force: true }).pipe(Effect.ignore),
        ),
      );
    }),
  );
  return file;
});

export const readUploadReceipt: (
  file: string,
) => Effect.Effect<UploadReceipt, ReleaseError, FileSystem.FileSystem> = Effect.fn(
  "Release.readUploadReceipt",
)(function* (file: string) {
  const json = yield* readJsonFile(file);
  const parsed = decodeUploadReceiptStrict(json, {
    errors: "all",
    onExcessProperty: "error",
  });
  if (Result.isFailure(parsed)) {
    return yield* new ReleaseError({ reason: `${file} is invalid:\n${parsed.failure.message}` });
  }
  return parsed.success;
});
