import {
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { constants as osConstants } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { BuildServiceKey } from "@takten/build";
import { codeUses, CommandError, STAGED_FILES } from "@takten/commands";
import {
  ManagedInSourceEditError,
  ManagedVisualDirtyError,
  type LiveSession,
  type ManagedEditOwner,
} from "@takten/session";
import {
  checkProjectPath,
  classifyTreePath,
  configFile,
  createProjectEntryAtomic,
  createTrackedParentDirs,
  decodeUtf8LogicalText,
  definePlugin,
  ENGINE_ROOT,
  hashLogicalTextAsDiskBytes,
  hasUtf8Bom,
  MAX_CODE_FILE_BYTES,
  ProjectServiceKey,
  readRegularFileBytes,
  readRegularFileUtf8,
  readRegularFileWithMeta,
  renameAtomic,
  resolveEngineReadPath,
  ServerServiceKey,
  sha256Hex,
  validateSubtreeForWrite,
  writeProjectRegularFileAtomicAsync,
  type DuplicateRegistrationError,
  type ProjectNotOpenError,
  type RenameResult,
  type ResolvedProjectPath,
} from "@takten/tools-host";
import { Effect, Layer, Option, Result, Schema, Semaphore, type Scope } from "effect";

import {
  decodeStrictJsonBody,
  MAX_CODE_JSON_BODY_BYTES,
  refuseNonLoopbackHost,
  refusePostRequest,
} from "./authGuard";
import { previewMediaMime } from "./codeMedia";
import {
  DEFAULT_SEARCH_MAX_FILES,
  DEFAULT_SEARCH_MAX_RESULTS,
  searchProjectFiles,
} from "./codeSearch";
import { LSP_SESSION_HEADER } from "./contentTypes";
import type { LspController } from "./lspRoutes";
import { SaveReceiptRegistry, type SaveReceipt } from "./saveReceipts";
import { mountUiRoutes } from "./uiRoutes";

export { LSP_SESSION_HEADER };

const BINARY_SNIFF_BYTES = 8 * 1024;
const MAX_BINARY_PREVIEW_BYTES = 64 * 1024 * 1024;
const PROJECT_CONFIG_REL = "takten.json";

export interface CodeTreeEntry {
  readonly path: string;
  readonly name: string;
  readonly kind: "file" | "dir";
  readonly readOnly: boolean;
  readonly muted: boolean;
  readonly managed: boolean;
  readonly expandChildren?: boolean;
}

export interface CodeTreeDelta {
  readonly added: readonly string[];
  readonly changed: readonly string[];
  readonly removed: readonly string[];
}

export interface CodeReadResponse {
  readonly file: string;
  readonly text: string;
  readonly baseHash: string;
  readonly hasBom?: boolean;
  readonly readOnly: boolean;
  readonly managed: boolean;
  readonly managedOwner?: ManagedEditOwner;
  readonly binary?: boolean;
  readonly size: number;
}

const ReadBody = Schema.Struct({
  file: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
});

const SaveBody = Schema.Struct({
  file: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  text: Schema.String,
  baseHash: Schema.NullOr(Schema.String),
  hasBom: Schema.optional(Schema.Boolean),
});

const CreateBody = Schema.Struct({
  path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  kind: Schema.Literals(["file", "dir"]),
  content: Schema.optional(Schema.String),
});

const RenameBody = Schema.Struct({
  from: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  to: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
});

const DeleteBody = Schema.Struct({
  path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
});

const SearchBody = Schema.Struct({
  query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  caseSensitive: Schema.optional(Schema.Boolean),
  wholeWord: Schema.optional(Schema.Boolean),
  maxResults: Schema.optional(
    Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(DEFAULT_SEARCH_MAX_RESULTS),
    ),
  ),
  maxFiles: Schema.optional(
    Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(DEFAULT_SEARCH_MAX_FILES),
    ),
  ),
});

const hashText = sha256Hex;

function resolveUnopenedBom(
  checked: ResolvedProjectPath,
  rawText: string,
  explicitHasBom: boolean | undefined,
): { readonly hasBom: boolean; readonly logicalText: string } {
  if (explicitHasBom !== undefined) {
    return {
      hasBom: explicitHasBom,
      logicalText: rawText,
    };
  }
  if (checked.exists) {
    const peek = readRegularFileBytes(checked.absPath, MAX_CODE_FILE_BYTES, checked.canonicalPath, {
      boundaryRoot: checked.realRoot,
    });
    if (Result.isSuccess(peek) && hasUtf8Bom(peek.success)) {
      return { hasBom: true, logicalText: rawText };
    }
  }
  return { hasBom: false, logicalText: rawText };
}

function isBinaryBuffer(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.byteLength, BINARY_SNIFF_BYTES);
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

function hasDotSegment(relPath: string): boolean {
  return relPath.split("/").some((seg) => seg.startsWith("."));
}

function walkProjectTree(
  projectRoot: string,
  isManaged: (file: string) => boolean,
): readonly CodeTreeEntry[] {
  const realRoot = realpathSync(resolve(projectRoot));
  const out: CodeTreeEntry[] = [];

  const visit = (absDir: string, relPrefix: string) => {
    let dirents;
    try {
      dirents = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((a, b) => {
      const aDir = a.isDirectory() ? 0 : 1;
      const bDir = b.isDirectory() ? 0 : 1;
      return aDir - bDir || a.name.localeCompare(b.name);
    });

    for (const entry of dirents) {
      const relPath = relPrefix === "" ? entry.name : `${relPrefix}/${entry.name}`;
      const isDir = entry.isDirectory();
      const vis = classifyTreePath(relPath, isDir);
      if (vis.kind === "hidden") continue;

      if (entry.isSymbolicLink()) {
        // Validate symlink target against pathPolicy; hide escaping/reserved/irregular symlinks.
        const checked = checkProjectPath(realRoot, relPath, "read");
        if (Result.isFailure(checked)) continue;
        let targetIsDir = false;
        try {
          const st = statSync(checked.success.absPath);
          if (!st.isFile() && !st.isDirectory()) continue;
          targetIsDir = st.isDirectory();
        } catch {
          continue;
        }
        out.push({
          path: relPath,
          name: entry.name,
          kind: targetIsDir ? "dir" : "file",
          readOnly: true,
          muted: vis.muted,
          managed: !targetIsDir && isManaged(relPath),
          expandChildren: false,
        });
        continue;
      }

      if (!isDir && !entry.isFile()) continue;

      out.push({
        path: relPath,
        name: entry.name,
        kind: isDir ? "dir" : "file",
        readOnly: vis.readOnly,
        muted: vis.muted,
        managed: !isDir && isManaged(relPath),
        ...(isDir ? { expandChildren: vis.expandChildren } : {}),
      });

      if (isDir && vis.expandChildren) {
        visit(join(absDir, entry.name), relPath);
      }
    }
  };

  visit(realRoot, "");
  return out;
}

export interface CodeRoutesOptions {
  readonly session: LiveSession;
  readonly getLsp?: () => LspController | null;
  readonly saveReceipts?: SaveReceiptRegistry;
  readonly onTreeDelta?: (delta: CodeTreeDelta) => void;
  readonly renameAtomicImpl?: typeof renameAtomic;
  readonly onBeforeSaveCommitForTest?: (file: string) => void;
}

function errorResponseFromMutation(error: unknown): Response {
  if (error instanceof ManagedInSourceEditError) {
    return Response.json({ error: error.message, code: "MANAGED_IN_SOURCE_EDIT" }, { status: 409 });
  }
  if (error instanceof ManagedVisualDirtyError) {
    return Response.json({ error: error.message, code: "MANAGED_VISUAL_DIRTY" }, { status: 409 });
  }
  if (error instanceof CommandError) {
    const status = error.code === "NOT_FOUND" ? 404 : 409;
    return Response.json(
      { error: error.message, code: error.code, issues: error.issues },
      { status },
    );
  }
  return new Response(error instanceof Error ? error.message : String(error), { status: 409 });
}

/**
 * Mounts authenticated code workspace POST routes (`/_editor/code/{tree,read,save,create,rename,delete,rmdir}`).
 * All routes enforce `authGuard` (Host + Origin + Bearer), bounded JSON parsing, `pathPolicy`,
 * non-blocking regular-file checks, `ManagedEditOwner` + reference guards, and serialized mutations.
 */
export const mountCodeRoutes = ({
  session,
  getLsp,
  saveReceipts: explicitSaveReceipts,
  onTreeDelta,
  renameAtomicImpl = renameAtomic,
  onBeforeSaveCommitForTest,
}: CodeRoutesOptions): Effect.Effect<
  void,
  ProjectNotOpenError | DuplicateRegistrationError,
  Scope.Scope | ProjectServiceKey | ServerServiceKey
> =>
  Effect.gen(function* () {
    const projectService = yield* ProjectServiceKey;
    const server = yield* ServerServiceKey;
    const buildOption = yield* Effect.serviceOption(BuildServiceKey);
    const services = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(services);
    const origin = new URL(session.url).origin;
    const auth = { origin, token: session.token };
    const owner = "code-routes";
    const saveReceipts = explicitSaveReceipts ?? new SaveReceiptRegistry();
    const mutationLock = Semaphore.makeUnsafe(1);

    const withMutationLock = <T>(fn: () => Promise<T>): Promise<T> =>
      runPromise(mutationLock.withPermit(Effect.tryPromise({ try: fn, catch: (cause) => cause })));

    const ownerOf = (file: string): string | undefined =>
      Option.isSome(buildOption) ? buildOption.value.ownerOf(file) : undefined;

    const currentRoot = async () => (await runPromise(projectService.current)).root;
    const assetsFolderOf = (root: string): string =>
      relative(root, session.project.assetsDir).replaceAll("\\", "/");
    const isWithinFolder = (folder: string, target: string): boolean =>
      folder === "" ? true : target === folder || target.startsWith(`${folder}/`);

    const post = <A>(
      path: string,
      schema: Schema.Decoder<A, never>,
      handler: (body: A, root: string, request: Request) => Promise<Response>,
      maxBodyBytes?: number,
    ) =>
      server.route(
        path,
        async (request) => {
          const refused = refusePostRequest(request, auth);
          if (refused) return refused;
          const parsed = await decodeStrictJsonBody(request, schema, maxBodyBytes);
          if (Result.isFailure(parsed)) return parsed.failure;
          const root = await currentRoot();
          return handler(parsed.success, root, request);
        },
        owner,
      );

    const TreeBody = Schema.Struct({});

    yield* post("/_editor/code/tree", TreeBody, async (_body, root) => {
      const entries = walkProjectTree(root, (file) => session.documents.isDocument(file));
      return Response.json({ entries }, { headers: { "Cache-Control": "no-store" } });
    });

    yield* post("/_editor/code/search", SearchBody, async (body, root, request) => {
      const result = await searchProjectFiles(
        root,
        {
          query: body.query,
          ...(body.caseSensitive !== undefined ? { caseSensitive: body.caseSensitive } : {}),
          ...(body.wholeWord !== undefined ? { wholeWord: body.wholeWord } : {}),
          ...(body.maxResults !== undefined ? { maxResults: body.maxResults } : {}),
          ...(body.maxFiles !== undefined ? { maxFiles: body.maxFiles } : {}),
        },
        { signal: request.signal },
      );
      if (result.cancelled) {
        return new Response("Search cancelled", { status: 499 });
      }
      return Response.json(result, { headers: { "Cache-Control": "no-store" } });
    });

    yield* server.route(
      "/_editor/code/raw",
      async (request) => {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return new Response("Use GET", { status: 405 });
        }
        const hostRefusal = refuseNonLoopbackHost(request, auth.origin);
        if (hostRefusal) return hostRefusal;
        const url = new URL(request.url);
        const file = url.searchParams.get("file");
        if (!file || file.length > 1024) {
          return new Response("Missing or invalid file query parameter", { status: 400 });
        }
        const mime = previewMediaMime(file);
        if (!mime || hasDotSegment(file)) {
          return new Response(`Unsupported binary preview file type: ${file}`, { status: 403 });
        }
        const root = await currentRoot();
        const checked = checkProjectPath(root, file, "read");
        if (Result.isFailure(checked)) {
          return new Response(checked.failure.message, { status: 403 });
        }
        if (
          hasDotSegment(checked.success.canonicalPath) ||
          classifyTreePath(checked.success.canonicalPath, false).kind === "hidden"
        ) {
          return new Response(`Hidden paths cannot be previewed: ${file}`, { status: 403 });
        }
        const canonicalMime = previewMediaMime(checked.success.canonicalPath);
        if (!canonicalMime) {
          return new Response(`Unsupported binary preview file type: ${file}`, { status: 403 });
        }
        if (!checked.success.exists) {
          return new Response(`File not found: ${file}`, { status: 404 });
        }
        const readRes = readRegularFileWithMeta(
          checked.success.absPath,
          MAX_BINARY_PREVIEW_BYTES,
          file,
          {
            boundaryRoot: checked.success.realRoot,
            expectedIdentity: checked.success.identity,
          },
        );
        if (Result.isFailure(readRes)) {
          const { reason, message } = readRes.failure;
          if (reason === "not-found")
            return new Response(`File not found: ${file}`, { status: 404 });
          if (reason === "too-large") return new Response(message, { status: 413 });
          if (reason === "not-a-file") {
            try {
              if (statSync(checked.success.absPath).isDirectory()) {
                return new Response(`Not a file: ${file}`, { status: 400 });
              }
            } catch {
              // Fall through to 403 for non-regular special nodes.
            }
          }
          return new Response(message, { status: 403 });
        }

        const { bytes } = readRes.success;
        const total = bytes.byteLength;
        const baseHeaders: Record<string, string> = {
          "Content-Type": canonicalMime,
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Cross-Origin-Resource-Policy": "same-origin",
        };
        const rangeHeader = request.headers.get("range");
        if (rangeHeader && total > 0) {
          const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
          if (!match || (match[1] === "" && match[2] === "")) {
            return new Response("Range Not Satisfiable", {
              status: 416,
              headers: { ...baseHeaders, "Content-Range": `bytes */${total}` },
            });
          }
          let start: number;
          let end: number;
          if (match[1] === "") {
            const suffix = Number(match[2]);
            if (!Number.isFinite(suffix) || suffix <= 0) {
              return new Response("Range Not Satisfiable", {
                status: 416,
                headers: { ...baseHeaders, "Content-Range": `bytes */${total}` },
              });
            }
            start = Math.max(0, total - suffix);
            end = total - 1;
          } else {
            start = Number(match[1]);
            end = match[2] === "" ? total - 1 : Math.min(total - 1, Number(match[2]));
          }
          if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
            return new Response("Range Not Satisfiable", {
              status: 416,
              headers: { ...baseHeaders, "Content-Range": `bytes */${total}` },
            });
          }
          const slice = bytes.subarray(start, end + 1);
          const body =
            slice.buffer instanceof ArrayBuffer
              ? new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength)
              : new Uint8Array(slice);
          return new Response(request.method === "HEAD" ? null : body, {
            status: 206,
            headers: {
              ...baseHeaders,
              "Content-Range": `bytes ${start}-${end}/${total}`,
              "Content-Length": String(slice.byteLength),
            },
          });
        }

        const body =
          bytes.buffer instanceof ArrayBuffer
            ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
            : new Uint8Array(bytes);
        return new Response(request.method === "HEAD" ? null : body, {
          headers: {
            ...baseHeaders,
            "Content-Length": String(body.byteLength),
          },
        });
      },
      owner,
    );

    yield* post("/_editor/code/read", ReadBody, async ({ file }, root) => {
      let absPath: string;
      let canonicalFile = file;
      let boundaryRoot: string | undefined;
      let expectedIdentity = null;
      let readOnly = false;
      if (file.startsWith("engine/")) {
        const engineChecked = resolveEngineReadPath(ENGINE_ROOT, file);
        if (Result.isFailure(engineChecked)) {
          return new Response(engineChecked.failure.message, { status: 403 });
        }
        if (!existsSync(engineChecked.success)) {
          return new Response(`File not found: ${file}`, { status: 404 });
        }
        absPath = engineChecked.success;
        boundaryRoot = ENGINE_ROOT;
        readOnly = true;
      } else {
        const checked = checkProjectPath(root, file, "read");
        if (Result.isFailure(checked)) {
          return new Response(checked.failure.message, { status: 403 });
        }
        if (!checked.success.exists) {
          return new Response(`File not found: ${file}`, { status: 404 });
        }
        absPath = checked.success.absPath;
        canonicalFile = checked.success.canonicalPath;
        boundaryRoot = checked.success.realRoot;
        expectedIdentity = checked.success.identity;
        readOnly = checked.success.readOnly;
      }

      const readRes = readRegularFileWithMeta(absPath, MAX_CODE_FILE_BYTES, file, {
        boundaryRoot,
        expectedIdentity,
      });
      if (Result.isFailure(readRes)) {
        const { reason, message } = readRes.failure;
        if (reason === "not-found") return new Response(`File not found: ${file}`, { status: 404 });
        if (reason === "too-large") return new Response(message, { status: 413 });
        if (reason === "not-a-file") {
          try {
            if (statSync(absPath).isDirectory()) {
              return new Response(`Not a file: ${file}`, { status: 400 });
            }
          } catch {
            // Fall through to 403 for non-regular special nodes.
          }
        }
        return new Response(message, { status: 403 });
      }

      const { bytes } = readRes.success;
      const managed = !file.startsWith("engine/") && session.documents.isDocument(canonicalFile);
      const managedOwner = managed ? session.documents.getManagedOwner(canonicalFile) : undefined;
      if (isBinaryBuffer(bytes)) {
        const body: CodeReadResponse = {
          file,
          text: "",
          baseHash: "",
          readOnly: true,
          managed,
          ...(managedOwner ? { managedOwner } : {}),
          binary: true,
          size: bytes.byteLength,
        };
        return Response.json(body, { headers: { "Cache-Control": "no-store" } });
      }
      let decoded: { readonly text: string; readonly hasBom: boolean; readonly rawSha256: string };
      try {
        decoded = decodeUtf8LogicalText(bytes, { fatal: true });
      } catch {
        const body: CodeReadResponse = {
          file,
          text: "",
          baseHash: "",
          readOnly: true,
          managed,
          ...(managedOwner ? { managedOwner } : {}),
          binary: true,
          size: bytes.byteLength,
        };
        return Response.json(body, { headers: { "Cache-Control": "no-store" } });
      }
      const body: CodeReadResponse = {
        file,
        text: decoded.text,
        baseHash: decoded.rawSha256,
        hasBom: decoded.hasBom,
        readOnly: readOnly || managedOwner?.mode === "visual",
        managed,
        ...(managedOwner ? { managedOwner } : {}),
        size: bytes.byteLength,
      };
      return Response.json(body, { headers: { "Cache-Control": "no-store" } });
    });

    yield* post(
      "/_editor/code/save",
      SaveBody,
      async ({ file, text, baseHash, hasBom }, root, request) => {
        if (Buffer.byteLength(text, "utf8") > MAX_CODE_FILE_BYTES) {
          return new Response(`File exceeds ${MAX_CODE_FILE_BYTES} bytes limit`, { status: 413 });
        }
        return withMutationLock(async () => {
          const initialCheck = checkProjectPath(root, file, "write");
          if (Result.isFailure(initialCheck)) {
            return new Response(initialCheck.failure.message, { status: 403 });
          }
          const initialCanonical = initialCheck.success.canonicalPath;
          const lsp = getLsp?.() ?? null;
          const withDocMutex = lsp
            ? <T>(fn: () => Promise<T>) => lsp.withDocumentLock(initialCanonical, fn)
            : <T>(fn: () => Promise<T>) => fn();

          return withDocMutex(async () => {
            const checked = checkProjectPath(root, file, "write");
            if (Result.isFailure(checked)) {
              return new Response(checked.failure.message, { status: 403 });
            }
            const canonicalFile = checked.success.canonicalPath;
            const ownedReason = ownerOf(canonicalFile);
            if (ownedReason !== undefined) {
              return new Response(
                `Cannot overwrite generated file ${canonicalFile}: ${ownedReason}`,
                { status: 403 },
              );
            }
            if (session.documents.isDocument(canonicalFile)) {
              return Response.json(
                {
                  error:
                    "Managed documents must be saved through ordered WS /_editor/lsp managedSave",
                  code: "USE_MANAGED_SAVE",
                },
                { status: 409 },
              );
            }

            const verifiedSessionId =
              lsp?.verifyHttpSession(request.headers.get(LSP_SESSION_HEADER)) ?? null;
            let authDoc: {
              readonly docId: string;
              readonly ownerSessionId: string;
              readonly matchedVersion: number;
            } | null = null;
            let effectiveHasBom = false;
            let logicalText = text;

            if (lsp) {
              const doc = await lsp.documentState(canonicalFile);
              if (doc.kind === "editor-open") {
                if (
                  doc.ownerSessionId === "" ||
                  verifiedSessionId === null ||
                  verifiedSessionId !== doc.ownerSessionId
                ) {
                  return Response.json(
                    {
                      conflict: false,
                      code: "READ_ONLY_SESSION",
                      error: `${canonicalFile} is currently owned by another editing session`,
                    },
                    { status: 409 },
                  );
                }
                effectiveHasBom = doc.hasBom;
                logicalText = text;
                const textDigest = hashLogicalTextAsDiskBytes(logicalText, effectiveHasBom);
                const matchedVersion =
                  doc.text === logicalText
                    ? doc.version
                    : doc.recentVersionsByHash?.get(textDigest);
                if (matchedVersion === undefined) {
                  return Response.json(
                    {
                      conflict: false,
                      code: "UNCONFIRMED_WS_VERSION",
                      error: `${canonicalFile} buffer version has not been confirmed over /_editor/lsp`,
                    },
                    { status: 409 },
                  );
                }
                authDoc = {
                  docId: doc.docId,
                  ownerSessionId: doc.ownerSessionId,
                  matchedVersion,
                };
              } else {
                const resolvedBom = resolveUnopenedBom(checked.success, text, hasBom);
                effectiveHasBom = resolvedBom.hasBom;
                logicalText = resolvedBom.logicalText;
              }
            } else {
              const resolvedBom = resolveUnopenedBom(checked.success, text, hasBom);
              effectiveHasBom = resolvedBom.hasBom;
              logicalText = resolvedBom.logicalText;
            }

            if (
              Buffer.byteLength(logicalText, "utf8") + (effectiveHasBom ? 3 : 0) >
              MAX_CODE_FILE_BYTES
            ) {
              return new Response(`File exceeds ${MAX_CODE_FILE_BYTES} bytes limit`, {
                status: 413,
              });
            }

            const outcome = await session.documents.inSession(() =>
              writeProjectRegularFileAtomicAsync(
                checked.success.realRoot,
                canonicalFile,
                logicalText,
                {
                  expectedHash: baseHash,
                  preserveBom: effectiveHasBom,
                  maxBytes: MAX_CODE_FILE_BYTES,
                  ...(onBeforeSaveCommitForTest
                    ? { onBeforeCommitForTest: () => onBeforeSaveCommitForTest(canonicalFile) }
                    : {}),
                },
              ),
            );

            if (outcome.kind === "invalid-target") {
              return new Response(outcome.message, { status: outcome.status });
            }
            if (outcome.kind === "conflict") {
              return Response.json(
                {
                  conflict: true,
                  file: canonicalFile,
                  diskText: outcome.diskText,
                  baseHash: outcome.baseHash,
                  ...(outcome.hasBom !== undefined ? { hasBom: outcome.hasBom } : {}),
                },
                { status: 409 },
              );
            }
            onTreeDelta?.({
              added: outcome.existed ? [] : [canonicalFile],
              changed: outcome.existed ? [canonicalFile] : [],
              removed: [],
            });
            if (lsp && !authDoc) {
              await lsp.notify([
                { file: canonicalFile, kind: outcome.existed ? "changed" : "created" },
              ]);
            }

            const saveReceipt: SaveReceipt | undefined =
              authDoc !== null
                ? saveReceipts.issue({
                    docId: authDoc.docId,
                    absPath: checked.success.absPath,
                    file: canonicalFile,
                    identity: outcome.identity,
                    ownerSessionId: authDoc.ownerSessionId,
                    version: authDoc.matchedVersion,
                    baseHash: outcome.baseHash,
                  })
                : undefined;

            return Response.json({
              file: canonicalFile,
              baseHash: outcome.baseHash,
              hasBom: effectiveHasBom,
              saved: true,
              ...(saveReceipt ? { saveReceipt } : {}),
            });
          });
        });
      },
      MAX_CODE_JSON_BODY_BYTES,
    );

    yield* post(
      "/_editor/code/create",
      CreateBody,
      async ({ path, kind, content }, root) => {
        if (content !== undefined && Buffer.byteLength(content, "utf8") > MAX_CODE_FILE_BYTES) {
          return new Response(`File exceeds ${MAX_CODE_FILE_BYTES} bytes limit`, { status: 413 });
        }
        return withMutationLock(async () => {
          const checked = checkProjectPath(root, path, "write");
          if (Result.isFailure(checked)) {
            return new Response(checked.failure.message, { status: 403 });
          }
          const normalizedPath = checked.success.canonicalPath;
          const ownedReason = ownerOf(normalizedPath);
          if (ownedReason !== undefined) {
            return new Response(`Cannot create generated path ${normalizedPath}: ${ownedReason}`, {
              status: 403,
            });
          }
          if (checked.success.exists) {
            return new Response(`Already exists: ${normalizedPath}`, { status: 409 });
          }

          if (kind === "file" && session.documents.isDocument(normalizedPath)) {
            const initialText =
              content ?? (normalizedPath.endsWith(".csv") ? "id\n" : '{"entities":{}}\n');
            try {
              const saved = await session.documents.saveManagedSource(
                normalizedPath,
                initialText,
                null,
              );
              onTreeDelta?.({ added: [normalizedPath], changed: [], removed: [] });
              await getLsp?.()?.notify([{ file: normalizedPath, kind: "created" }]);
              return Response.json({ path: normalizedPath, kind, baseHash: saved.baseHash });
            } catch (error) {
              return new Response(error instanceof Error ? error.message : String(error), {
                status: 400,
              });
            }
          }

          const created = await session.documents.inSession(() =>
            createProjectEntryAtomic(
              checked.success.realRoot,
              normalizedPath,
              kind,
              content ?? "",
              hashText,
              MAX_CODE_FILE_BYTES,
            ),
          );
          if (created.kind === "exists") {
            return new Response(`Already exists: ${normalizedPath}`, { status: 409 });
          }
          if (created.kind === "invalid-target") {
            return new Response(created.message, { status: created.status });
          }
          onTreeDelta?.({ added: [normalizedPath], changed: [], removed: [] });
          if (kind === "file") {
            await getLsp?.()?.notify([{ file: normalizedPath, kind: "created" }]);
          }
          return Response.json({ path: normalizedPath, kind, baseHash: created.baseHash });
        });
      },
      MAX_CODE_JSON_BODY_BYTES,
    );

    yield* post("/_editor/code/rename", RenameBody, async ({ from, to }, root) =>
      withMutationLock(async () => {
        const fromSubtreeRes = validateSubtreeForWrite(root, from);
        if (Result.isFailure(fromSubtreeRes)) {
          return new Response(fromSubtreeRes.failure.message, { status: 403 });
        }
        const toRootRes = checkProjectPath(root, to, "write");
        if (Result.isFailure(toRootRes)) {
          return new Response(toRootRes.failure.message, { status: 403 });
        }

        const fromSubtree = fromSubtreeRes.success;
        const toRoot = toRootRes.success;
        const fromPath = fromSubtree.root.canonicalPath;
        const toPath = toRoot.canonicalPath;

        if (!fromSubtree.root.exists) {
          return new Response(`Not found: ${fromPath}`, { status: 404 });
        }
        if (fromPath === toPath) {
          return new Response("Source and target paths are identical", { status: 400 });
        }
        if (toPath.startsWith(`${fromPath}/`) || fromPath.startsWith(`${toPath}/`)) {
          return new Response(`Cannot move "${fromPath}" into or out of overlapping "${toPath}"`, {
            status: 400,
          });
        }
        const assetsFolder = assetsFolderOf(root);
        if (fromPath === assetsFolder || toPath === assetsFolder) {
          return new Response(`Cannot rename root assets folder "${assetsFolder}"`, {
            status: 403,
          });
        }
        if (toRoot.exists) {
          return new Response(`Already exists: ${toPath}`, { status: 409 });
        }

        // Validate every mapped descendant path against `pathPolicy("write")` and non-existence.
        const mapRel = (p: string): string =>
          p === fromPath ? toPath : `${toPath}${p.slice(fromPath.length)}`;
        const mappedFiles = fromSubtree.files.map(mapRel);
        const mappedDirs = fromSubtree.dirs.map(mapRel);
        for (const candidate of [...mappedDirs, ...mappedFiles]) {
          const check = checkProjectPath(root, candidate, "write");
          if (Result.isFailure(check)) {
            return new Response(check.failure.message, { status: 403 });
          }
          if (check.success.exists) {
            return new Response(`Already exists: ${candidate}`, { status: 409 });
          }
        }

        const protectedPaths = new Set([PROJECT_CONFIG_REL, session.project.config.startScene]);
        for (const p of [fromPath, ...fromSubtree.files]) {
          if (protectedPaths.has(p)) {
            return new Response(`Cannot rename required project file "${p}"`, { status: 409 });
          }
        }
        for (const p of [fromPath, toPath, ...fromSubtree.files, ...mappedFiles]) {
          const ownedReason = ownerOf(p);
          if (ownedReason !== undefined) {
            return new Response(`Cannot rename generated file "${p}": ${ownedReason}`, {
              status: 409,
            });
          }
        }

        const cfgRead = readRegularFileUtf8(
          configFile(fromSubtree.root.realRoot),
          MAX_CODE_FILE_BYTES,
          PROJECT_CONFIG_REL,
          { boundaryRoot: fromSubtree.root.realRoot },
        );
        if (Result.isSuccess(cfgRead)) {
          for (const f of fromSubtree.files) {
            const uses = codeUses([{ file: PROJECT_CONFIG_REL, text: cfgRead.success }], f, {
              assetsDir: assetsFolder,
              isFolder: false,
            });
            if (uses.length > 0) {
              return Response.json(
                {
                  error: `Cannot rename "${f}": referenced in ${PROJECT_CONFIG_REL}`,
                  code: "NOT_ALLOWED",
                },
                { status: 409 },
              );
            }
          }
        }

        const lsp = getLsp?.() ?? null;
        for (const f of fromSubtree.files) {
          if (session.documents.isDocument(f)) {
            const ownerState = session.documents.getManagedOwner(f);
            if (ownerState.mode !== "clean") {
              return Response.json(
                {
                  error: `Cannot rename managed document "${f}" while it has unsaved edits or an active source lock`,
                  code:
                    ownerState.mode === "source"
                      ? "MANAGED_IN_SOURCE_EDIT"
                      : "MANAGED_VISUAL_DIRTY",
                },
                { status: 409 },
              );
            }
          }
          if (lsp) {
            const doc = await lsp.documentState(f);
            if (doc.kind === "editor-open" && doc.dirty) {
              return Response.json(
                {
                  error: `Save unsaved changes in "${f}" before renaming`,
                  code: "UNSAVED_FILE",
                },
                { status: 409 },
              );
            }
          }
        }

        const touchesManagedOrAssets =
          fromSubtree.files.length > 0 &&
          (fromSubtree.files.some(
            (f) => session.documents.isDocument(f) || isWithinFolder(assetsFolder, f),
          ) ||
            mappedFiles.some(
              (f) => session.documents.isDocument(f) || isWithinFolder(assetsFolder, f),
            ));

        if (touchesManagedOrAssets) {
          const allDirs = [
            ...fromSubtree.dirs,
            ...mappedDirs,
            dirname(fromPath),
            dirname(toPath),
          ].filter((d) => d !== ".");
          if (allDirs.some(hasDotSegment)) {
            return Response.json(
              {
                error: "Cannot move managed documents or assets into or out of dot-directories",
                code: "NOT_ALLOWED",
              },
              { status: 409 },
            );
          }
          try {
            await session.documents.run(
              "asset.rename",
              { from: fromPath, to: toPath },
              "user:code",
            );
          } catch (error) {
            return errorResponseFromMutation(error);
          }
          onTreeDelta?.({ added: [toPath], changed: [], removed: [fromPath] });
          await lsp?.notify([
            ...fromSubtree.files.map((f) => ({ file: f, kind: "deleted" as const })),
            ...fromSubtree.files.map((f) => ({
              file: `${toPath}${f.slice(fromPath.length)}`,
              kind: "created" as const,
            })),
          ]);
          return Response.json({ from: fromPath, to: toPath });
        }

        const moveOutcome = await session.documents.inSession(
          ():
            | { readonly ok: true; readonly result: RenameResult }
            | { readonly ok: false; readonly status: 403 | 409; readonly message: string } => {
            if (lstatSync(toRoot.absPath, { throwIfNoEntry: false }) !== undefined) {
              return { ok: false, status: 409, message: `Already exists: ${toPath}` };
            }
            const parentRel = dirname(toPath);
            const tracked = createTrackedParentDirs(
              toRoot.realRoot,
              parentRel === "." ? "" : parentRel,
            );
            if (!tracked.ok) {
              return { ok: false, status: 403, message: tracked.message };
            }
            try {
              const res = renameAtomicImpl(fromSubtree.root.absPath, toRoot.absPath, "new");
              if (res.status !== "done") {
                tracked.rollbackCreatedDirs();
              }
              return { ok: true, result: res };
            } catch (cause) {
              tracked.rollbackCreatedDirs();
              throw cause;
            }
          },
        );
        if (!moveOutcome.ok) {
          return new Response(moveOutcome.message, { status: moveOutcome.status });
        }
        const moveResult = moveOutcome.result;
        switch (moveResult.status) {
          case "done":
            onTreeDelta?.({ added: [toPath], changed: [], removed: [fromPath] });
            await lsp?.notify([
              ...fromSubtree.files.map((f) => ({ file: f, kind: "deleted" as const })),
              ...fromSubtree.files.map((f) => ({
                file: `${toPath}${f.slice(fromPath.length)}`,
                kind: "created" as const,
              })),
            ]);
            return Response.json({ from: fromPath, to: toPath });
          case "exists":
            return new Response(`Already exists: ${toPath}`, { status: 409 });
          case "refused": {
            const isMissing = moveResult.errno === osConstants.errno.ENOENT;
            return Response.json(
              {
                error: isMissing
                  ? `Not found: ${fromPath}`
                  : `Rename refused by filesystem (errno ${moveResult.errno})`,
                code: isMissing ? "NOT_FOUND" : "RENAME_REFUSED",
                errno: moveResult.errno,
              },
              { status: isMissing ? 404 : 409 },
            );
          }
          case "unsupported":
            return Response.json(
              {
                error: `Atomic rename is unsupported on this filesystem: ${moveResult.reason}`,
                code: "RENAME_UNSUPPORTED",
              },
              { status: 501 },
            );
        }
      }),
    );

    yield* post("/_editor/code/delete", DeleteBody, async ({ path }, root) =>
      withMutationLock(async () => {
        const subtreeRes = validateSubtreeForWrite(root, path);
        if (Result.isFailure(subtreeRes)) {
          return new Response(subtreeRes.failure.message, { status: 403 });
        }
        const subtree = subtreeRes.success;
        const normalizedPath = subtree.root.path;
        if (!subtree.root.exists) {
          return new Response(`Not found: ${normalizedPath}`, { status: 404 });
        }

        const assetsFolder = assetsFolderOf(root);
        if (normalizedPath === assetsFolder) {
          return new Response(`Cannot delete root assets folder "${assetsFolder}"`, {
            status: 403,
          });
        }

        const protectedPaths = new Set([PROJECT_CONFIG_REL, session.project.config.startScene]);
        for (const p of [normalizedPath, ...subtree.files]) {
          if (protectedPaths.has(p)) {
            return new Response(`Cannot delete required project file "${p}"`, { status: 409 });
          }
          const ownedReason = ownerOf(p);
          if (ownedReason !== undefined) {
            return new Response(`Cannot delete generated file "${p}": ${ownedReason}`, {
              status: 409,
            });
          }
        }

        const lsp = getLsp?.() ?? null;
        if (lsp) {
          for (const f of subtree.files) {
            const doc = await lsp.documentState(f);
            if (doc.kind === "editor-open" && doc.dirty) {
              return Response.json(
                {
                  error: `Save or discard unsaved changes in "${f}" before deleting`,
                  code: "UNSAVED_FILE",
                },
                { status: 409 },
              );
            }
          }
        }

        // Check `takten.json` references (e.g. startScene / icon / subpackages) before deleting anything.
        const cfgRead = readRegularFileUtf8(
          configFile(subtree.root.realRoot),
          MAX_CODE_FILE_BYTES,
          PROJECT_CONFIG_REL,
        );
        if (Result.isSuccess(cfgRead)) {
          for (const f of subtree.files) {
            const uses = codeUses([{ file: PROJECT_CONFIG_REL, text: cfgRead.success }], f, {
              assetsDir: assetsFolder,
              isFolder: false,
            });
            if (uses.length > 0) {
              return Response.json(
                {
                  error: `Cannot delete "${f}": referenced in ${PROJECT_CONFIG_REL}`,
                  code: "NOT_ALLOWED",
                },
                { status: 409 },
              );
            }
          }
        }

        // Full impact-set preflight across managed owners, disk/visual/source assetUses, and disk/live codeGuard!
        try {
          await session.documents.assertFilesDeletable(subtree.files);
        } catch (error) {
          return errorResponseFromMutation(error);
        }

        const managedFiles: string[] = [];
        const plainAssetFiles: string[] = [];
        const otherPlainFiles: string[] = [];
        for (const f of subtree.files) {
          if (session.documents.isDocument(f)) {
            managedFiles.push(f);
          } else if (isWithinFolder(assetsFolder, f) && !hasDotSegment(f)) {
            plainAssetFiles.push(f);
          } else {
            otherPlainFiles.push(f);
          }
        }

        try {
          if (managedFiles.length > 0) {
            await session.documents.deleteManagedFiles(managedFiles);
          }
          for (const assetFile of plainAssetFiles) {
            const stagedTo = `${STAGED_FILES}/${crypto.randomUUID()}/${basename(assetFile)}`;
            await session.documents.run(
              "asset.delete",
              { file: assetFile, to: stagedTo },
              "user:code",
            );
          }
          await session.documents.inSession(() => {
            for (const plain of otherPlainFiles) {
              const abs = resolve(subtree.root.realRoot, plain);
              if (existsSync(abs)) rmSync(abs, { force: false });
            }
            const dirsDeepFirst = [...subtree.dirs].sort(
              (a, b) => b.split("/").length - a.split("/").length || b.localeCompare(a),
            );
            for (const dirRel of dirsDeepFirst) {
              if (dirRel === assetsFolder) continue;
              const absDir = resolve(subtree.root.realRoot, dirRel);
              if (existsSync(absDir)) {
                rmdirSync(absDir);
              }
            }
          });
        } catch (error) {
          return errorResponseFromMutation(error);
        }

        onTreeDelta?.({ added: [], changed: [], removed: [normalizedPath] });
        await lsp?.notify(subtree.files.map((f) => ({ file: f, kind: "deleted" as const })));
        return Response.json({ path: normalizedPath, deleted: true });
      }),
    );

    yield* post("/_editor/code/rmdir", DeleteBody, async ({ path }, root) =>
      withMutationLock(async () => {
        const checkedRes = checkProjectPath(root, path, "write");
        if (Result.isFailure(checkedRes)) {
          return new Response(checkedRes.failure.message, { status: 403 });
        }
        const checked = checkedRes.success;
        const normalizedPath = checked.canonicalPath;
        if (!checked.exists) {
          return new Response(`Not found: ${normalizedPath}`, { status: 404 });
        }

        const assetsFolder = assetsFolderOf(root);
        if (normalizedPath === assetsFolder || normalizedPath === ".") {
          return new Response(`Cannot delete protected directory "${normalizedPath}"`, {
            status: 403,
          });
        }
        const ownedReason = ownerOf(normalizedPath);
        if (ownedReason !== undefined) {
          return new Response(
            `Cannot delete generated directory "${normalizedPath}": ${ownedReason}`,
            {
              status: 409,
            },
          );
        }

        let stat;
        try {
          stat = lstatSync(checked.absPath, { throwIfNoEntry: false });
        } catch {
          return new Response(`Cannot inspect directory: ${normalizedPath}`, { status: 403 });
        }
        if (stat === undefined) {
          return new Response(`Not found: ${normalizedPath}`, { status: 404 });
        }
        if (stat.isSymbolicLink()) {
          return new Response(`Cannot remove symbolic link via rmdir: ${normalizedPath}`, {
            status: 403,
          });
        }
        if (!stat.isDirectory()) {
          return Response.json(
            {
              error: `Path "${normalizedPath}" is not a directory`,
              code: "NOT_A_DIRECTORY",
            },
            { status: 409 },
          );
        }

        const outcome = await session.documents.inSession(
          ():
            | { readonly ok: true }
            | {
                readonly ok: false;
                readonly status: 404 | 409;
                readonly error: string;
                readonly code: string;
              } => {
            try {
              rmdirSync(checked.absPath);
              return { ok: true };
            } catch (cause) {
              const errno = (cause as NodeJS.ErrnoException).code;
              if (errno === "ENOENT") {
                return {
                  ok: false,
                  status: 404,
                  error: `Not found: ${normalizedPath}`,
                  code: "NOT_FOUND",
                };
              }
              if (errno === "ENOTEMPTY" || errno === "EEXIST") {
                return {
                  ok: false,
                  status: 409,
                  error: `Directory "${normalizedPath}" is not empty`,
                  code: "DIRECTORY_NOT_EMPTY",
                };
              }
              if (errno === "ENOTDIR") {
                return {
                  ok: false,
                  status: 409,
                  error: `Path "${normalizedPath}" is not a directory`,
                  code: "NOT_A_DIRECTORY",
                };
              }
              return {
                ok: false,
                status: 409,
                error: cause instanceof Error ? cause.message : String(cause),
                code: "RMDIR_FAILED",
              };
            }
          },
        );
        if (!outcome.ok) {
          return Response.json(
            { error: outcome.error, code: outcome.code },
            { status: outcome.status },
          );
        }

        onTreeDelta?.({ added: [], changed: [], removed: [normalizedPath] });
        return Response.json({ path: normalizedPath, deleted: true });
      }),
    );

    yield* mountUiRoutes({
      session,
      auth,
      withMutationLock,
      ownerOf,
      getLsp,
      onTreeDelta,
    });
  });

export const codeRoutes = (options: CodeRoutesOptions) =>
  definePlugin({
    name: "code-routes",
    requires: [ProjectServiceKey, ServerServiceKey],
    layer: () => Layer.effectDiscard(mountCodeRoutes(options)),
  });
