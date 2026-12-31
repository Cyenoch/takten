import { compilerInputRevision } from "@takten/build";
import { CommandError, EditSession, type DataRoot, type DataSet } from "@takten/commands";
import { compareKeys, DocumentError, type SourceDocument } from "@takten/scene";
import { FileChangedError, sha256Hex } from "@takten/tools-host";

import { assertProjectPath, refused, type BinarySelection, type StagedVersion } from "../files";
import type { Content } from "../merge";
import type { ProjectIdentity, ProjectSnapshot } from "../protocol";
import { diskTexts } from "./diskSync";
import type { ManagedOwnership } from "./ownership";
import {
  changedMeanwhile,
  isAuthoringDocument,
  isDataFile,
  parseText,
  readTextWithIdentity,
  serializeContent,
  suffixesOf,
  UNREAD,
  validatedRegistry,
  type DocumentsContext,
} from "./types";

export class StaleRevisionError extends Error {
  constructor(
    readonly currentRevision: string,
    readonly files: readonly string[],
    reason?: string,
  ) {
    const location = files.length ? ` for ${files.join(", ")}` : "";
    const detail = reason ? `: ${reason}` : "";
    super(`project revision changed${location}${detail}. Current revision: ${currentRevision}`);
  }
}

export function checkRevision(
  current: string,
  expected?: string,
  files: readonly string[] = [],
): void {
  if (expected !== undefined && current !== expected) throw new StaleRevisionError(current, files);
}

function conflict(file: string, message: string): never {
  throw new CommandError({
    code: "CONFLICT",
    message: `${file}: ${message}. Resolve the conflict or select disk`,
    issues: [{ file, path: "", message }],
  });
}

type SourceLocks = ReturnType<ManagedOwnership["sourceLockedFiles"]>;
type SourceBuffers = ReturnType<NonNullable<DocumentsContext["getLiveSourceBuffers"]>>;

function verifySource(ctx: DocumentsContext, file: string, baseHash: string) {
  const previous = ctx.bySession.get(file)?.diskRead;
  if (readTextWithIdentity(ctx.project, file, previous).rawSha256 !== baseHash) {
    conflict(file, "source buffer changed on disk");
  }
}

/** Called only under the document lock. The editor's source table is sampled synchronously. */
function selectContent(ctx: DocumentsContext, locked: SourceLocks, allowConflicts = false) {
  const { conflicts, unsaved } = ctx.getState();
  if (!allowConflicts && conflicts.length > 0) {
    throw new CommandError({
      code: "CONFLICT",
      message: `unresolved disk conflicts: ${conflicts.map(({ file }) => file).join(", ")}`,
      issues: conflicts.map(({ file, reason }) => ({ file, path: "", message: reason })),
    });
  }
  const parsed = new Map<string, Content>();
  const managed = ctx.getLiveManagedBuffers?.();
  const buffers = new Map<string, string>();
  for (const [file, buffer] of managed ?? []) {
    assertProjectPath(file);
    const lock = locked.get(file);
    if (
      lock &&
      (lock.ownerSessionId !== buffer.ownerSessionId ||
        (buffer.dirty && lock.docVersion !== buffer.version))
    ) {
      conflict(file, "source owner or version changed");
    }
    if (buffer.dirty) buffers.set(file, buffer.text);
  }
  const sources: SourceBuffers = ctx.getLiveSourceBuffers?.() ?? new Map();
  for (const [file, buffer] of sources) {
    assertProjectPath(file);
    verifySource(ctx, file, buffer.baseHash);
    const lock = locked.get(file);
    if (
      lock &&
      (lock.ownerSessionId !== buffer.ownerSessionId || lock.docVersion !== buffer.version)
    ) {
      conflict(file, "source owner or version changed");
    }
    buffers.set(file, buffer.text);
  }
  for (const file of locked.keys()) {
    if (!managed?.has(file) && !buffers.has(file)) conflict(file, "source buffer is unavailable");
  }
  for (const [file, text] of buffers) {
    assertProjectPath(file);
    if (ctx.isUnsaved(file)) conflict(file, "both source and visual edits are pending");
    if (isAuthoringDocument(ctx.authoring, file)) {
      try {
        parsed.set(file, parseText(ctx.authoring, file, text));
      } catch (cause) {
        if (!(cause instanceof DocumentError)) throw cause;
        throw new CommandError({
          code: "INVALID_DOCUMENT",
          message: `${file}: ${cause.message}`,
          issues: cause.issues,
        });
      }
    }
  }
  return { parsed, conflicts, unsaved, buffers, sources };
}

/** A newly arrived managed file must never be paired with a selection that did not see it. */
function verifyDocuments(
  ctx: DocumentsContext,
  sources: SourceBuffers,
  staged?: ReadonlyMap<string, StagedVersion>,
) {
  const { files, closed } = ctx.project.scan(suffixesOf(ctx.authoring));
  if (closed.length) throw refused(closed[0]!, "may not be read");
  const remaining = new Set(files.filter((path) => isAuthoringDocument(ctx.authoring, path)));
  for (const record of ctx.bySession.values()) {
    const { diskPath, text, diskRead } = record;
    const present = remaining.delete(diskPath);
    if (staged?.has(diskPath)) continue;
    if (present !== (text !== null)) throw changedMeanwhile([diskPath]);
    if (!present) continue;
    const live = readTextWithIdentity(ctx.project, diskPath, diskRead);
    if (live.text !== text || live.text?.startsWith(UNREAD)) throw changedMeanwhile([diskPath]);
  }
  for (const path of remaining) if (!staged?.has(path)) throw changedMeanwhile([path]);
  for (const [file, buffer] of sources) verifySource(ctx, file, buffer.baseHash);
}

export function inspectionData<T>(
  ctx: DocumentsContext,
  locked: SourceLocks,
  read: (data: DataSet) => T,
): T {
  const { parsed, sources } = selectContent(ctx, locked);
  const result = read(inspectionSession(ctx, parsed).data);
  verifyDocuments(ctx, sources);
  return result;
}

export function capture(
  ctx: DocumentsContext,
  source: ProjectIdentity["source"],
  generation: string,
  locked: SourceLocks,
  options: {
    readonly allowConflicts?: boolean;
    readonly staged?: ReadonlyMap<string, StagedVersion>;
    readonly binary?: (session: EditSession) => Iterable<string>;
  } = {},
): {
  snapshot: ProjectSnapshot;
  parsed: ReadonlyMap<string, Content>;
  view?: EditSession;
  binaries?: BinarySelection;
} {
  const { parsed, conflicts, unsaved, buffers, sources } = selectContent(
    ctx,
    locked,
    options.allowConflicts,
  );
  const overlays = new Map<string, string>();
  const deleted: string[] = [];
  for (const file of unsaved) {
    const content = ctx.content(file);
    const path = ctx.bySession.get(file)?.diskPath ?? file;
    if (!content) deleted.push(path);
    else
      overlays.set(path, ctx.texts.get(content) ?? serializeContent(ctx.authoring, file, content));
  }
  for (const [file, text] of buffers) overlays.set(file, text);
  const external = [];
  for (const record of ctx.bySession.values()) {
    if (record.externalGen)
      external.push([record.sessionPath, record.externalGen, record.resolvedExternalGen]);
  }
  let view: EditSession | undefined;
  let binaries: BinarySelection | undefined;
  if (options.binary) {
    view = inspectionSession(ctx, parsed);
    binaries = new Map();
    for (const path of options.binary(view)) binaries.set(path, undefined);
  }
  let diskRevision: string;
  try {
    diskRevision = ctx.project.revision(diskTexts(ctx), options.staged, binaries);
  } catch (cause) {
    if (cause instanceof FileChangedError) throw changedMeanwhile([cause.file]);
    throw cause;
  }
  const files = Object.fromEntries([...overlays].sort(([a], [b]) => compareKeys(a, b)));
  const edits = new Map<string, string | null>(overlays);
  for (const path of deleted) edits.set(path, null);
  const compilerRevision = edits.size ? compilerInputRevision(ctx.project.root, edits) : undefined;
  verifyDocuments(ctx, sources, options.staged);
  const revision =
    source === "disk" && !overlays.size && !deleted.length
      ? diskRevision
      : sha256Hex(
          JSON.stringify([
            diskRevision,
            compilerRevision,
            generation,
            external,
            [...locked],
            [...sources].map(([file, buffer]) => [file, buffer.ownerSessionId, buffer.version]),
            files,
            deleted,
            conflicts.map((c) => c.version),
          ]),
        );
  return {
    snapshot: {
      source,
      revision,
      diskRevision,
      ...(compilerRevision && { compilerRevision }),
      files,
      deleted,
    },
    parsed,
    view,
    binaries,
  };
}

/** Use the active registry and command set even if project authoring code has changed on disk. */
export function inspectionSession(
  ctx: DocumentsContext,
  parsed: ReadonlyMap<string, Content>,
): EditSession {
  if (!parsed.size) return ctx.session;
  const documents = new Map(ctx.session.documents);
  const data = new Map(ctx.session.data);
  for (const [file, content] of parsed) {
    if (isDataFile(ctx.authoring, file)) data.set(file, content as DataRoot);
    else documents.set(file, content as SourceDocument);
  }
  validatedRegistry(ctx.authoring, data);
  const session = new EditSession({
    registry: ctx.authoring.registry,
    commands: ctx.authoring.commands,
    kinds: ctx.authoring.dataKinds,
    assetsDir: ctx.assetsDir,
    disk: ctx.sessionDisk,
    targetGuard: ctx.targetGuard,
    documents,
    data,
  });
  for (const file of parsed.keys()) {
    if (!documents.has(file)) continue;
    const issues = session.resolve(file).diagnostics.filter((issue) => issue.severity === "error");
    if (issues.length)
      throw new CommandError({
        code: "INVALID_DOCUMENT",
        message: `${file}: ${issues[0]!.message}`,
        issues,
      });
  }
  return session;
}
