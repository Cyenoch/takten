import { Effect, FileSystem, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import type { Archive } from "./digests";
import { DigestError, sha256, type FileDigests } from "@takten/tools-host/fileDigests";

export class NoArchiveError extends Schema.TaggedError<NoArchiveError>()("NoArchiveError", {
  file: Schema.String,
}) {
  override get message(): string {
    return `${this.file} is missing. Run once, with a network: bun run --cwd packages/tools/desktop hutch setup`;
  }
}

export class DownloadError extends Schema.TaggedError<DownloadError>()("DownloadError", {
  url: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `${this.url} is not in the cache and could not be downloaded`;
  }
}

const verify = (file: string, bytes: Uint8Array, archive: Archive) => {
  const describe = (size: number, digest: string) => `${digest} (${size} bytes)`;
  const expected = describe(archive.bytes, archive.sha256);
  const actual = describe(bytes.length, sha256(bytes));
  return expected === actual
    ? Effect.succeed(bytes)
    : Effect.fail(new DigestError({ file, expected, actual }));
};

const download = (url: string) =>
  HttpClient.get(url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.arrayBuffer),
    Effect.map((buffer) => new Uint8Array(buffer)),
    Effect.mapError((cause) => new DownloadError({ url, cause })),
  );

const fileOf = (archive: Archive, cache: string) =>
  `${cache}/archives/${archive.url.slice(archive.url.lastIndexOf("/") + 1)}`;

/** The bytes of an archive in `cache`, compared with the recorded digest every time. Never goes online. */
export const readArchive = Effect.fn("readArchive")(function* (archive: Archive, cache: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = fileOf(archive, cache);
  if (!(yield* fs.exists(file))) return yield* new NoArchiveError({ file });
  return yield* verify(file, yield* fs.readFile(file), archive);
});

/** `readArchive` that downloads what is missing. Only for the setup and the type check. */
export const fetchArchive = Effect.fn("fetchArchive")(function* (archive: Archive, cache: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = fileOf(archive, cache);
  if (yield* fs.exists(file)) return yield* readArchive(archive, cache);
  const bytes = yield* verify(archive.url, yield* download(archive.url), archive);
  yield* fs.makeDirectory(`${cache}/archives`, { recursive: true });
  // Another `bun run check` may be reading the same name.
  const partial = `${file}.${crypto.randomUUID()}`;
  yield* fs.writeFile(partial, bytes);
  yield* fs.rename(partial, file);
  return bytes;
});

/** The files in an archive, without unpacking it. */
export const digestArchive = (bytes: Uint8Array): Effect.Effect<FileDigests> =>
  Effect.promise(async () => {
    const digests = new Map<string, string>();
    for (const [path, file] of await new Bun.Archive(bytes).files()) {
      digests.set(path.replace(/^\.\//, ""), sha256(await file.bytes()));
    }
    return digests;
  });

export const unpackArchive = (
  bytes: Uint8Array,
  folder: string,
  only?: readonly string[],
): Effect.Effect<void> =>
  Effect.promise(() => new Bun.Archive(bytes).extract(folder, only && { glob: [...only] }));
