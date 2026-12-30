import { join } from "node:path";
import type { RecordImport } from "@takten/build";
import { ProjectFiles } from "@takten/session";
import {
  assertWritable,
  ensureSafeEngineDir,
  FileChangedError,
  readRegularFileBytes,
  removeUnchanged,
  replaceFile,
  writeEngineFileAtomic,
} from "@takten/tools-host";
import { Result, Schema } from "effect";

interface Revision {
  readonly root: string;
  readonly journal: "map-recovery.json" | "aseprite-recovery.json";
  readonly accepts: (path: string) => boolean;
}

type Content = string | Uint8Array | null;
export interface Output {
  readonly path: string;
  readonly before: Content;
  readonly after: Content;
}
const Journal = Schema.Array(
  Schema.Struct({
    path: Schema.String,
    prior: Schema.NullOr(Schema.String),
    published: Schema.NullOr(Schema.String),
  }),
);
const digest = (bytes: Content) => (bytes === null ? null : Bun.SHA256.hash(bytes, "hex"));

/** No recovery entry can redirect writes through a symlink, even one to a different project file. */
function target(paths: ProjectFiles, revision: Revision, path: string) {
  if (!revision.accepts(path)) throw new Error("Invalid import output: " + path);
  const file = paths.locate(path);
  if (paths.sameName(file) !== paths.sameName(join(paths.root, path)))
    throw new Error("Import output must be a regular project file: " + path);
  return file;
}

function read(root: string, path: string) {
  const result = readRegularFileBytes(join(root, path), Number.MAX_SAFE_INTEGER, path, {
    boundaryRoot: root,
  });
  if (Result.isSuccess(result)) return result.success;
  if (result.failure.reason === "not-found") return null;
  throw result.failure;
}

/** Under the project import lock, including the first import following an interrupted process. */
export async function recoverImport(revision: Revision, record?: RecordImport) {
  const { root, journal } = revision;
  const engine = await ensureSafeEngineDir(root);
  const bytes = read(engine, journal);
  if (!bytes) return;
  const paths = await ProjectFiles.open(root);
  const entries = Schema.decodeUnknownSync(Journal)(JSON.parse(bytes.toString("utf8")));
  const restores: Output[] = [];
  for (const { path, prior, published } of entries.toReversed()) {
    target(paths, revision, path);
    const actual = read(paths.root, path);
    // A later independent save wins over rollback.
    if (digest(actual) !== published) continue;
    restores.push({
      path,
      before: actual,
      after: prior === null ? null : Buffer.from(prior, "base64"),
    });
  }
  const writes = await preflight(paths, revision, restores, record);
  await applyChanges(paths, revision, restores);
  for (const write of writes) record?.(write);
  removeUnchanged(join(engine, journal), bytes);
}

async function preflight(
  paths: ProjectFiles,
  revision: Revision,
  changes: readonly Output[],
  record?: RecordImport,
) {
  for (const { path, after } of changes) {
    await assertWritable(target(paths, revision, path), after);
  }
  const writes = changes.map(({ path, before, after }) => ({
    file: join(revision.root, path),
    content: after,
    expected: before,
  }));
  record?.preflight?.(writes);
  return writes;
}

async function applyChanges(paths: ProjectFiles, revision: Revision, changes: readonly Output[]) {
  for (const { path, before, after } of changes) {
    const file = target(paths, revision, path);
    if (after !== null) await replaceFile(file, after, { expected: before });
    else if (before !== null) removeUnchanged(file, before);
  }
}

export async function publishImport(
  revision: Revision,
  outputs: readonly Output[],
  verify: () => void,
  record?: RecordImport,
) {
  verify();
  const changes = outputs.filter(
    ({ before, after }) => before !== after && digest(before) !== digest(after),
  );
  if (!changes.length) return;
  const paths = await ProjectFiles.open(revision.root);
  const writes = await preflight(paths, revision, changes, record);
  const bytes = JSON.stringify(
    changes.map(({ path, before, after }) => ({
      path,
      prior: before === null ? null : Buffer.from(before).toString("base64"),
      published: digest(after),
    })),
  );
  const journal = await writeEngineFileAtomic(revision.root, revision.journal, bytes, {
    mode: 0o600,
  });
  try {
    await applyChanges(paths, revision, changes);
    verify();
    for (const { path, after } of outputs)
      if (digest(read(paths.root, path)) !== digest(after)) throw new FileChangedError(path);
    for (const write of writes) record?.(write);
    removeUnchanged(journal, bytes);
  } catch (cause) {
    await recoverImport(revision);
    throw cause;
  }
}
