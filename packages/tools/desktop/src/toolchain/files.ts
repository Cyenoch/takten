import { Effect, FileSystem, Schema } from "effect";

/** The SHA-256 of files by their path under one folder, with `/` between the parts. */
export type FileDigests = ReadonlyMap<string, string>;

export class DigestError extends Schema.TaggedError<DigestError>()("DigestError", {
  file: Schema.String,
  expected: Schema.String,
  actual: Schema.String,
}) {
  override get message(): string {
    return `${this.file} is not what hutch-digests.json records\n  expected ${this.expected}\n  actual   ${this.actual}`;
  }
}

export const sha256 = (bytes: Uint8Array): string =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/** Every file under `root`. A link is refused as the root and listed as a link beneath it, never followed. */
export const digestFolder = Effect.fn("digestFolder")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.lstat(root);
  if (info.type !== "Directory") {
    return yield* new DigestError({
      file: root,
      expected: "a directory",
      actual: `a ${info.type}`,
    });
  }
  const digests = new Map<string, string>();
  const folders = [""];
  for (const folder of folders) {
    for (const entry of yield* fs.readDirectoryEntries(`${root}/${folder}`)) {
      const path = folder + entry.name;
      if (entry.type === "Directory") folders.push(`${path}/`);
      else if (entry.type === "File") {
        digests.set(path, sha256(yield* fs.readFile(`${root}/${path}`)));
      } else digests.set(path, `a ${entry.type}`);
    }
  }
  return digests as FileDigests;
});

/** Fails with the first file that differs, is missing or should not be there. `where` names the folder in the error. */
export const expectFiles = (
  where: string,
  actual: FileDigests,
  expected: FileDigests,
): Effect.Effect<void, DigestError> => {
  for (const path of new Set([...expected.keys(), ...actual.keys()])) {
    const [want, have] = [expected.get(path) ?? "no such file", actual.get(path) ?? "no such file"];
    if (want !== have) {
      return Effect.fail(
        new DigestError({ file: `${where}/${path}`, expected: want, actual: have }),
      );
    }
  }
  return Effect.void;
};
