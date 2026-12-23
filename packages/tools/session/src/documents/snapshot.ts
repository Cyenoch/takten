import { compilerInputRevision } from "@takten/build";
import { CommandError, EditSession, type DataRoot } from "@takten/commands";
import { compareKeys, DocumentError, type SourceDocument } from "@takten/scene";
import { FileChangedError, sha256Hex } from "@takten/tools-host";

import { assertProjectPath, type BinarySelection, type StagedVersion } from "../files";
import type { Content } from "../merge";
import type { ProjectIdentity, ProjectSnapshot } from "../protocol";
import {
  changedMeanwhile,
  isAuthoringDocument,
  isDataFile,
  parseText,
  serializeContent,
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

/** Called only under the document lock. The editor's source table is sampled synchronously. */
export function capture(
  ctx: DocumentsContext,
  source: ProjectIdentity["source"],
  generation: string,
  locked: ReadonlyMap<string, { readonly ownerSessionId: string; readonly docVersion: number }>,
  options: {
    readonly allowConflicts?: boolean;
    readonly staged?: ReadonlyMap<string, StagedVersion>;
    readonly binary?: BinarySelection;
  } = {},
): { snapshot: ProjectSnapshot; parsed: ReadonlyMap<string, Content> } {
  const { conflicts, unsaved } = ctx.getState();
  if (!options.allowConflicts && conflicts.length > 0) {
    throw new CommandError({
      code: "CONFLICT",
      message: `unresolved disk conflicts: ${conflicts.map(({ file }) => file).join(", ")}`,
      issues: conflicts.map(({ file, reason }) => ({ file, path: "", message: reason })),
    });
  }
  const overlays = new Map<string, string>();
  const parsed = new Map<string, Content>();
  const deleted: string[] = [];
  for (const file of unsaved) {
    const content = ctx.content(file);
    const path = ctx.bySession.get(file)?.diskPath ?? file;
    if (!content) deleted.push(path);
    else
      overlays.set(path, ctx.texts.get(content) ?? serializeContent(ctx.authoring, file, content));
  }

  const buffers = new Map(ctx.getLiveManagedBuffers?.());
  const versions = [];
  for (const [file, buffer] of ctx.getLiveSourceBuffers?.() ?? []) {
    assertProjectPath(file);
    if (ctx.project.rawMetaOf(file)?.rawSha256 !== buffer.baseHash) {
      conflict(file, "source buffer changed on disk");
    }
    const lock = locked.get(file);
    if (
      lock &&
      (lock.ownerSessionId !== buffer.ownerSessionId || lock.docVersion !== buffer.version)
    ) {
      conflict(file, "source owner or version changed");
    }
    versions.push([file, buffer.ownerSessionId, buffer.version]);
    buffers.set(file, buffer.text);
  }
  for (const file of locked.keys()) {
    if (!buffers.has(file)) conflict(file, "source buffer is unavailable");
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
    overlays.set(file, text);
  }
  const accepted = new Map<string, string | null>();
  const external = [];
  for (const record of ctx.records.values()) {
    accepted.set(record.diskPath, record.text);
    if (record.externalGen)
      external.push([record.sessionPath, record.externalGen, record.resolvedExternalGen]);
  }
  let diskRevision: string;
  try {
    diskRevision = ctx.project.revision(accepted, options.staged, options.binary);
  } catch (cause) {
    if (cause instanceof FileChangedError) throw changedMeanwhile([cause.file]);
    throw cause;
  }
  const files = Object.fromEntries([...overlays].sort(([a], [b]) => compareKeys(a, b)));
  const edits = new Map<string, string | null>(overlays);
  for (const path of deleted) edits.set(path, null);
  const compilerRevision = edits.size ? compilerInputRevision(ctx.project.root, edits) : undefined;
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
            versions,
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
