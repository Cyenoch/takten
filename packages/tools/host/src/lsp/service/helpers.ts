import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Effect, FiberMap, Predicate, Result, ScopedCache } from "effect";

import {
  checkProjectPath,
  decodeUtf8LogicalText,
  MAX_CODE_FILE_BYTES,
  readRegularFileUtf8,
  readRegularFileWithMeta,
  resolveEngineReadPath,
  type FileIdentity,
} from "../../pathPolicy";
import {
  canonicalizeFsPath,
  createTsconfigMatcher,
  discoverDiskSnapshotTsconfigs,
} from "../references";
import type { LspTransport } from "../transport";
import type { ManagedTsApiSession } from "../tsApi";
import {
  LspFileError,
  LspProtocolError,
  type CodeDiagnostic,
  type CodeHover,
  type CodeSpan,
  type CodeSymbol,
  type CodeSymbolKind,
  type CodeTextEdit,
  type LspClosedError,
  type LspCompletionItem,
  type LspCompletionResult,
  type LspDocumentSymbol,
  type LspError,
  type LspHoverResult,
  type LspPrepareRenameResult,
  type LspRenameFileEdit,
  type LspResolvedCompletion,
  type LspSignatureHelp,
  type LspWorkspaceEdit,
} from "../types";

const TS_FILE_EXT = /\.(?:[cm]?tsx?)$/;
const IGNORED_DIRS = new Set(["node_modules", "dist", ".takten", ".git", "releases"]);

export const WATCH_CHANGE_TYPE = { created: 1, changed: 2, deleted: 3 } as const;

export const DEFAULT_RESPONSE_DEADLINE_MS = 10_000;
export const DEFAULT_LOOKUP_DEADLINE_MS = 60_000;
export const DEFAULT_MAX_RESTARTS = 5;
export const DEFAULT_RESTART_WINDOW_MS = 900_000;
export const DEFAULT_RESTART_BASE_DELAY_MS = 250;
export const MAX_RESTART_DELAY_MS = 5_000;
export const DEFAULT_REFERENCE_SCAN_DEBOUNCE_MS = 120;

/** LSP preferences tuned for a game project's generated `.takten/` solution. */
export const LSP_USER_PREFERENCES = {
  // Else tsc runs `npm install` in the background; that process outlives tsc and writes into its removed folder.
  disableAutomaticTypeAcquisition: true,
  workspaceSymbols: {
    scope: "allOpenProjects",
    excludeLibrarySymbols: true,
  },
  preferences: {
    includeCompletionsForModuleExports: true,
    includeCompletionsForImportStatements: true,
    preferTypeOnlyAutoImports: true,
    autoImportFileExcludePatterns: [".takten/**", "node_modules/.cache/**", "dist/**"],
  },
} as const;

export interface RawLspRange {
  readonly start: { readonly line: number; readonly character: number };
  readonly end: { readonly line: number; readonly character: number };
}

export interface RawLspLocation {
  readonly uri: string;
  readonly range: RawLspRange;
}

export interface RawLspLocationLink {
  readonly targetUri: string;
  readonly targetSelectionRange?: RawLspRange;
  readonly targetRange: RawLspRange;
}

export interface RawLspDiagnostic {
  readonly range: RawLspRange;
  readonly severity?: number;
  readonly code?: string | number;
  readonly source?: string;
  readonly message: string;
}

export interface RawLspSymbol {
  readonly name: string;
  readonly kind: number;
  readonly containerName?: string;
  readonly location: RawLspLocation;
}

export interface RawLspHover {
  readonly contents?:
    | string
    | { readonly kind?: string; readonly value: string }
    | readonly (string | { readonly language?: string; readonly value: string })[];
}

export type DiagnosticsAnswer = Result.Result<void, LspProtocolError | LspClosedError>;

export interface ActiveServer {
  readonly transport: LspTransport;
  /** Project sources known to this tsc at startup or through watched-file notifications. */
  readonly projectSources: Set<string>;
  /** Whether this `tsc --lsp` instance was launched with controlled Content Mapper (`runExternalCode: true` + `customConfigFileName`). */
  readonly mapperEnabled: boolean;
  /** By file, the request for its diagnostics that tsc has not answered yet: the one asked last. */
  readonly diagnosticRequests: FiberMap.FiberMap<string, DiagnosticsAnswer>;
  /** The TS 7 API sessions of this tsc, by number: the one that takes lookups, and the one before it while `retired`. */
  readonly apiSessions: ScopedCache.ScopedCache<number, ManagedTsApiSession, LspError>;
  /**
   * `session` numbers the API session that takes lookups. After a lookup timed out on the session before it, tsc has
   * two things to make up for: `suspect` holds until a lookup succeeds on this session, and `retired` until tsc has
   * finished what timed out, which is when the session before gives up its pipe.
   */
  readonly lookups: { session: number; suspect: boolean; retired: boolean };
}

export interface ResolvedTscExecutable {
  readonly executable: string;
  readonly version: string;
  readonly source: "project" | "engine" | "custom" | "none";
}

export interface EnginePackageDirs {
  readonly i18nDirs: readonly string[];
  readonly textDirs: readonly string[];
  readonly tablesDirs: readonly string[];
}

export interface SourceWithMeta {
  readonly text: string;
  readonly hasBom: boolean;
  readonly baseHash: string;
  readonly identity: FileIdentity;
}

export interface PolicyPathResult {
  readonly canonicalFile: string;
  readonly absPath: string;
  readonly readOnly: boolean;
  readonly hasSymlink: boolean;
  readonly identity: FileIdentity | null;
  readonly boundaryRoot?: string;
}

export interface LspPathHelpers {
  readonly toDisplayFsPath: (fsPath: string) => string | null;
  readonly toDisplayPath: (uri: string) => string | null;
  readonly toAbsolutePath: (file: string) => string;
  readonly resolveContainedPath: (
    method: string,
    file: string,
  ) => Effect.Effect<string, LspProtocolError>;
  readonly uriOfFile: (file: string) => string;
  readonly readSourceWithMeta: (
    file: string,
    absPath: string,
    boundaryRoot?: string,
    expectedIdentity?: FileIdentity | null,
  ) => Effect.Effect<SourceWithMeta, LspFileError>;
  readonly readSource: (file: string, absPath: string) => Effect.Effect<string, LspFileError>;
  readonly resolvePolicyPath: (
    method: string,
    file: string,
  ) => Effect.Effect<PolicyPathResult, LspProtocolError>;
}

export const inside = (root: string, filePath: string): string | null => {
  const rel = relative(root, filePath);
  return rel.startsWith("..") || isAbsolute(rel) ? null : rel.replaceAll("\\", "/");
};

export const languageIdOf = (filePath: string): string => {
  if (filePath.endsWith(".csv")) return "csv";
  if (
    filePath.endsWith(".messages") ||
    filePath.endsWith(".scene") ||
    filePath.endsWith(".prefab")
  ) {
    return "json";
  }
  if (filePath.endsWith(".tsx")) return "typescriptreact";
  if (filePath.endsWith(".jsx")) return "javascriptreact";
  if (filePath.endsWith(".js") || filePath.endsWith(".mjs") || filePath.endsWith(".cjs")) {
    return "javascript";
  }
  return "typescript";
};

export function mapSymbolKind(kind: number): CodeSymbolKind {
  // LSP SymbolKind enum values
  switch (kind) {
    case 5:
      return "class";
    case 6:
      return "method";
    case 7:
    case 8:
      return "property";
    case 10:
      return "enum";
    case 11:
      return "interface";
    case 12:
      return "function";
    case 13:
    case 14:
      return "variable";
    case 26:
      return "type";
    default:
      return "other";
  }
}

export function parseHover(raw: unknown): CodeHover | null {
  if (!raw || typeof raw !== "object") return null;
  const { contents } = raw as RawLspHover;
  if (!contents) return null;
  let text = "";
  if (typeof contents === "string") {
    text = contents;
  } else if (Array.isArray(contents)) {
    text = contents
      .map((part) => (typeof part === "string" ? part : part.value))
      .filter(Boolean)
      .join("\n\n");
  } else if (typeof contents === "object" && "value" in contents) {
    text = contents.value;
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;

  // Extract fenced TypeScript signature block and optional prose documentation.
  const fence = /```(?:ts|typescript|tsx|js|javascript)?\n([\s\S]*?)```/.exec(trimmed);
  if (!fence) return { type: trimmed };
  const type = (fence[1] ?? "").trim();
  const rest = trimmed.replace(fence[0], "").trim();
  return rest.length > 0 ? { type, documentation: rest } : { type };
}

export function readPreviewLine(filePath: string, line1Based: number): string | undefined {
  const res = readRegularFileUtf8(filePath, MAX_CODE_FILE_BYTES);
  if (Result.isFailure(res)) return undefined;
  const lines = res.success.split(/\r?\n/);
  const line = lines[line1Based - 1]?.trim();
  return line && line.length > 0 ? line : undefined;
}

/** Discovers every non-generated TypeScript file belonging to the project's active tsconfig scope. */
export function discoverProjectSourceFiles(projectRoot: string): string[] {
  const canonicalRoot = canonicalizeFsPath(projectRoot);
  const files: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM" || code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        // Skip build/tooling/hidden directories (e.g. .archived, .agents, .claude, .codex, .git, .takten).
        if (!IGNORED_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
          walk(join(dir, entry.name), rel);
        }
      } else if (entry.isFile() && TS_FILE_EXT.test(entry.name)) {
        files.push(rel);
      }
    }
  };
  walk(canonicalRoot, "");
  const configs = discoverDiskSnapshotTsconfigs(canonicalRoot);
  if (configs.length === 0) return files.sort();
  const matcher = createTsconfigMatcher(canonicalRoot);
  return files
    .filter((file) => configs.some((configPath) => matcher.configIncludesFile(configPath, file)))
    .sort();
}

/**
 * Discovers one anchor file per tsconfig reachable from `.takten/tsconfig.solution.json` and root
 * `tsconfig*.json` (recursively traversing `references[]`) so TS 7's ProjectCollection loads every
 * referenced project deterministically before marking the server `ready`.
 */
export function discoverProjectAnchors(
  projectRoot: string,
  sourceFiles: readonly string[],
): string[] {
  const canonicalRoot = canonicalizeFsPath(projectRoot);
  const sourceSet = new Set(sourceFiles);
  const anchors: string[] = [];
  const seen = new Set<string>();
  const pick = (file: string | undefined): boolean => {
    if (!file) return false;
    if (!seen.has(file)) {
      seen.add(file);
      anchors.push(file);
    }
    return true;
  };

  // Prefer src/authoring.ts or src/main.ts first for the main src project.
  pick(sourceFiles.find((f) => f === "src/authoring.ts"));
  pick(sourceFiles.find((f) => f === "src/main.ts"));

  const matcher = createTsconfigMatcher(canonicalRoot);
  for (const configPath of discoverDiskSnapshotTsconfigs(canonicalRoot)) {
    matcher.pickAnchor(configPath, sourceFiles, sourceSet, pick);
  }

  // Always ensure plugins/ and scripts/ have an anchor if present.
  pick(sourceFiles.find((f) => f.startsWith("plugins/")));
  pick(sourceFiles.find((f) => f.startsWith("scripts/")));
  if (anchors.length === 0) pick(sourceFiles[0]);
  return anchors;
}

export function resolveEnginePackageDirs(gamePackages: ReadonlyMap<string, string>): {
  readonly ecsDirs: readonly string[];
  readonly engineDirs: EnginePackageDirs;
} {
  const packageDirsOf = (pkgName: string): string[] => {
    const entry = gamePackages.get(pkgName);
    const dirs: string[] = [];
    if (entry) {
      const dir = dirname(entry);
      dirs.push(dir);
      if (existsSync(dir)) {
        const realDir = realpathSync(dir);
        if (!dirs.includes(realDir)) dirs.push(realDir);
      }
    }
    return dirs;
  };
  return {
    ecsDirs: packageDirsOf("@takten/ecs"),
    engineDirs: {
      i18nDirs: packageDirsOf("@takten/i18n"),
      textDirs: packageDirsOf("@takten/text"),
      tablesDirs: packageDirsOf("@takten/tables"),
    },
  };
}

export function createPathHelpers(projectRoot: string, realEngineRoot: string): LspPathHelpers {
  const toDisplayFsPath = (fsPath: string): string | null => {
    const real = existsSync(fsPath) ? realpathSync(fsPath) : fsPath;
    const inProject = inside(projectRoot, real);
    if (inProject !== null) return inProject;
    const inEngine = inside(realEngineRoot, real);
    if (inEngine !== null) return `engine/${inEngine}`;
    return null;
  };

  const toDisplayPath = (uri: string): string | null => {
    let fsPath: string;
    try {
      fsPath = fileURLToPath(uri);
    } catch {
      return null;
    }
    return toDisplayFsPath(fsPath);
  };

  const toAbsolutePath = (file: string): string => {
    if (file.startsWith("engine/")) {
      return resolve(realEngineRoot, file.slice("engine/".length));
    }
    return resolve(projectRoot, file);
  };

  /**
   * Resolves a project-relative or `engine/...` path and verifies containment (including after
   * following symlinks when the file exists) before forwarding any URI to `tsc --lsp`.
   */
  const resolveContainedPath = (
    method: string,
    file: string,
  ): Effect.Effect<string, LspProtocolError> => {
    const inEngine = file.startsWith("engine/");
    const base = inEngine ? realEngineRoot : projectRoot;
    const rel = inEngine ? file.slice("engine/".length) : file;
    if (rel.length === 0 || isAbsolute(rel)) {
      return Effect.fail(
        new LspProtocolError({
          method,
          code: -32602,
          detail: `path is outside project: ${file}`,
        }),
      );
    }
    const candidate = resolve(base, rel);
    if (inside(base, candidate) === null) {
      return Effect.fail(
        new LspProtocolError({
          method,
          code: -32602,
          detail: `path is outside project: ${file}`,
        }),
      );
    }
    if (existsSync(candidate)) {
      let real: string;
      try {
        real = realpathSync(candidate);
      } catch {
        return Effect.fail(
          new LspProtocolError({
            method,
            code: -32602,
            detail: `path cannot be resolved: ${file}`,
          }),
        );
      }
      if (inside(base, real) === null) {
        return Effect.fail(
          new LspProtocolError({
            method,
            code: -32602,
            detail: `path escapes project root via symlink: ${file}`,
          }),
        );
      }
      return Effect.succeed(real);
    }
    return Effect.succeed(candidate);
  };

  const uriOfFile = (file: string): string => pathToFileURL(toAbsolutePath(file)).href;

  /**
   * The BOM-free logical UTF-16 `text`, `hasBom` metadata, raw-disk-byte SHA-256 `baseHash`
   * (including any leading `0xEF 0xBB 0xBF`), and `(dev, ino)` identity of a regular source file.
   */
  const readSourceWithMeta = (
    file: string,
    absPath: string,
    boundaryRoot?: string,
    expectedIdentity?: FileIdentity | null,
  ): Effect.Effect<SourceWithMeta, LspFileError> => {
    const readRes = readRegularFileWithMeta(absPath, MAX_CODE_FILE_BYTES, file, {
      ...(boundaryRoot !== undefined ? { boundaryRoot } : {}),
      ...(expectedIdentity !== undefined ? { expectedIdentity } : {}),
    });
    if (Result.isFailure(readRes)) {
      return Effect.fail(new LspFileError({ file, reason: readRes.failure.message }));
    }
    const decoded = decodeUtf8LogicalText(readRes.success.bytes, { fatal: false });
    return Effect.succeed({
      text: decoded.text,
      hasBom: decoded.hasBom,
      baseHash: decoded.rawSha256,
      identity: readRes.success.identity,
    });
  };

  /** The text of a regular source file that tsc is to see as open (rejects FIFOs, symlinks, directories, and >2 MiB files). */
  const readSource = (file: string, absPath: string): Effect.Effect<string, LspFileError> =>
    Effect.map(readSourceWithMeta(file, absPath), (r) => r.text);

  const resolvePolicyPath = (
    method: string,
    file: string,
  ): Effect.Effect<PolicyPathResult, LspProtocolError> => {
    if (file.startsWith("engine/")) {
      const engineCheck = resolveEngineReadPath(realEngineRoot, file);
      if (Result.isFailure(engineCheck)) {
        return Effect.fail(
          new LspProtocolError({
            method,
            code: -32602,
            detail: engineCheck.failure.message,
          }),
        );
      }
      const st = lstatSync(engineCheck.success, { bigint: true, throwIfNoEntry: false });
      const identity =
        st && !st.isSymbolicLink() && (st.isFile() || st.isDirectory())
          ? { dev: st.dev, ino: st.ino }
          : null;
      const rel = inside(realEngineRoot, engineCheck.success);
      const canonicalFile = rel !== null ? `engine/${rel.normalize("NFC")}` : file.normalize("NFC");
      return Effect.succeed({
        canonicalFile,
        absPath: engineCheck.success,
        readOnly: true,
        hasSymlink: false,
        identity,
        boundaryRoot: realEngineRoot,
      });
    }
    const checked = checkProjectPath(projectRoot, file, "read");
    if (Result.isFailure(checked)) {
      return Effect.fail(
        new LspProtocolError({
          method,
          code: -32602,
          detail: checked.failure.message,
        }),
      );
    }
    return Effect.succeed({
      canonicalFile: checked.success.canonicalPath,
      absPath: checked.success.absPath,
      readOnly: checked.success.readOnly,
      hasSymlink: checked.success.hasSymlink,
      identity: checked.success.identity,
      boundaryRoot: checked.success.realRoot,
    });
  };

  return {
    toDisplayFsPath,
    toDisplayPath,
    toAbsolutePath,
    resolveContainedPath,
    uriOfFile,
    readSourceWithMeta,
    readSource,
    resolvePolicyPath,
  };
}

export const isRawLspPos = (
  value: unknown,
): value is { readonly line: number; readonly character: number } =>
  Predicate.isObject(value) &&
  typeof value["line"] === "number" &&
  typeof value["character"] === "number";

export const isRawLspRange = (value: unknown): value is RawLspRange =>
  Predicate.isObject(value) && isRawLspPos(value["start"]) && isRawLspPos(value["end"]);

export const rawSpanToCodeSpan = (range: RawLspRange): CodeSpan => ({
  startLine: range.start.line + 1,
  startColumn: range.start.character + 1,
  endLine: range.end.line + 1,
  endColumn: range.end.character + 1,
});

export const extractMarkup = (raw: unknown): string | undefined => {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Array.isArray(raw)) {
    const joined = raw
      .map((part) => {
        if (typeof part === "string") return part;
        if (Predicate.isObject(part) && "value" in part && typeof part.value === "string") {
          const lang = "language" in part && typeof part.language === "string" ? part.language : "";
          return lang ? `\`\`\`${lang}\n${part.value}\n\`\`\`` : part.value;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n\n")
      .trim();
    return joined.length > 0 ? joined : undefined;
  }
  if (Predicate.isObject(raw) && "value" in raw && typeof raw.value === "string") {
    const trimmed = raw.value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
};

export const mapTextEdits = (raw: unknown): readonly CodeTextEdit[] | undefined => {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: CodeTextEdit[] = [];
  for (const edit of raw) {
    if (
      Predicate.isObject(edit) &&
      isRawLspRange(edit["range"]) &&
      typeof edit["newText"] === "string"
    ) {
      out.push({
        range: rawSpanToCodeSpan(edit["range"]),
        newText: edit["newText"],
      });
    }
  }
  return out.length > 0 ? out : undefined;
};

export const parseDiagnosticsItems = (file: string, raw: unknown): readonly CodeDiagnostic[] => {
  const items =
    Predicate.isObject(raw) && "items" in raw && Array.isArray(raw.items)
      ? (raw.items as readonly RawLspDiagnostic[])
      : [];
  return items
    .filter((d) => (d.severity ?? 1) <= 2)
    .map((d) => ({
      file,
      line: d.range.start.line + 1,
      column: d.range.start.character + 1,
      endLine: d.range.end.line + 1,
      endColumn: d.range.end.character + 1,
      severity: d.severity === 2 ? ("warning" as const) : ("error" as const),
      ...(d.code !== undefined && {
        code: d.source !== undefined && d.source !== "ts" ? String(d.code) : `TS${d.code}`,
      }),
      ...(d.source !== undefined && { source: d.source }),
      message: d.message,
    }));
};

export const parseWorkspaceSymbols = (
  raw: unknown,
  toDisplayPath: (uri: string) => string | null,
  toAbsolutePath: (file: string) => string,
): readonly CodeSymbol[] => {
  if (!Array.isArray(raw)) return [];
  const symbols: CodeSymbol[] = [];
  for (const entry of raw as readonly RawLspSymbol[]) {
    const file = toDisplayPath(entry.location.uri);
    if (file === null || file.startsWith(".takten/") || file.includes("/node_modules/")) {
      continue;
    }
    const line = entry.location.range.start.line + 1;
    const column = entry.location.range.start.character + 1;
    const preview = readPreviewLine(toAbsolutePath(file), line);
    const isComponent =
      preview !== undefined && /\bdefine(?:Component|Tag|Relation)\s*\(/.test(preview);
    symbols.push({
      name: entry.name,
      kind: isComponent ? "component" : mapSymbolKind(entry.kind),
      ...(entry.containerName ? { container: entry.containerName } : {}),
      file,
      line,
      column,
    });
  }
  return symbols;
};

export const parseCompletionResult = (raw: unknown): LspCompletionResult => {
  const isIncomplete =
    Predicate.isObject(raw) && "isIncomplete" in raw ? Boolean(raw.isIncomplete) : false;
  const rawItems: readonly unknown[] = Array.isArray(raw)
    ? raw
    : Predicate.isObject(raw) && "items" in raw && Array.isArray(raw.items)
      ? raw.items
      : [];
  const items: LspCompletionItem[] = [];
  for (const entry of rawItems) {
    if (!Predicate.isObject(entry) || typeof entry["label"] !== "string") continue;
    const labelDetails = Predicate.isObject(entry["labelDetails"])
      ? (entry["labelDetails"] as Record<string, unknown>)
      : undefined;
    const rawEdit = Predicate.isObject(entry["textEdit"])
      ? (entry["textEdit"] as Record<string, unknown>)
      : undefined;
    let textEdit: LspCompletionItem["textEdit"];
    if (rawEdit && typeof rawEdit["newText"] === "string") {
      if (isRawLspRange(rawEdit["insert"]) && isRawLspRange(rawEdit["replace"])) {
        textEdit = {
          insert: rawSpanToCodeSpan(rawEdit["insert"]),
          replace: rawSpanToCodeSpan(rawEdit["replace"]),
          newText: rawEdit["newText"],
        };
      } else if (isRawLspRange(rawEdit["range"])) {
        const span = rawSpanToCodeSpan(rawEdit["range"]);
        textEdit = { insert: span, replace: span, newText: rawEdit["newText"] };
      }
    }
    const tags = Array.isArray(entry["tags"]) ? entry["tags"] : [];
    const deprecated = Boolean(entry["deprecated"]) || tags.includes(1);
    const documentation = extractMarkup(entry["documentation"]);
    const additionalTextEdits = mapTextEdits(entry["additionalTextEdits"]);
    items.push({
      label: entry["label"],
      ...(typeof labelDetails?.["detail"] === "string"
        ? { labelDetail: labelDetails["detail"] }
        : {}),
      ...(typeof labelDetails?.["description"] === "string"
        ? { labelDescription: labelDetails["description"] }
        : {}),
      kind: typeof entry["kind"] === "number" ? entry["kind"] : 1,
      ...(typeof entry["detail"] === "string" ? { detail: entry["detail"] } : {}),
      ...(documentation !== undefined ? { documentation } : {}),
      ...(typeof entry["sortText"] === "string" ? { sortText: entry["sortText"] } : {}),
      ...(typeof entry["filterText"] === "string" ? { filterText: entry["filterText"] } : {}),
      ...(typeof entry["insertText"] === "string" ? { insertText: entry["insertText"] } : {}),
      ...(entry["insertTextFormat"] === 1 || entry["insertTextFormat"] === 2
        ? { insertTextFormat: entry["insertTextFormat"] }
        : {}),
      ...(entry["preselect"] === true ? { preselect: true } : {}),
      ...(deprecated ? { deprecated: true } : {}),
      ...(Array.isArray(entry["commitCharacters"])
        ? {
            commitCharacters: entry["commitCharacters"].filter(
              (c): c is string => typeof c === "string",
            ),
          }
        : {}),
      ...(textEdit !== undefined ? { textEdit } : {}),
      ...(additionalTextEdits !== undefined ? { additionalTextEdits } : {}),
      raw: entry,
    });
  }
  return { isIncomplete, items };
};

export const parseCompletionResolve = (resolvedItem: unknown): LspResolvedCompletion => {
  const obj = Predicate.isObject(resolvedItem) ? (resolvedItem as Record<string, unknown>) : {};
  const documentation = extractMarkup(obj["documentation"]);
  const additionalTextEdits = mapTextEdits(obj["additionalTextEdits"]);
  return {
    ...(typeof obj["detail"] === "string" ? { detail: obj["detail"] } : {}),
    ...(documentation !== undefined ? { documentation } : {}),
    ...(additionalTextEdits !== undefined ? { additionalTextEdits } : {}),
  };
};

export const parseSignatureHelp = (raw: unknown): LspSignatureHelp | null => {
  if (!Predicate.isObject(raw) || !Array.isArray(raw["signatures"])) return null;
  const signatures = (raw["signatures"] as readonly unknown[])
    .filter(Predicate.isObject)
    .map((sig) => {
      const params = Array.isArray(sig["parameters"])
        ? (sig["parameters"] as readonly unknown[]).filter(Predicate.isObject).map((param) => {
            const rawLabel = param["label"];
            const label: string | readonly [number, number] =
              Array.isArray(rawLabel) &&
              rawLabel.length === 2 &&
              typeof rawLabel[0] === "number" &&
              typeof rawLabel[1] === "number"
                ? [rawLabel[0], rawLabel[1]]
                : typeof rawLabel === "string"
                  ? rawLabel
                  : "";
            const doc = extractMarkup(param["documentation"]);
            return { label, ...(doc !== undefined ? { documentation: doc } : {}) };
          })
        : [];
      const doc = extractMarkup(sig["documentation"]);
      return {
        label: typeof sig["label"] === "string" ? sig["label"] : "",
        ...(doc !== undefined ? { documentation: doc } : {}),
        parameters: params,
        ...(typeof sig["activeParameter"] === "number"
          ? { activeParameter: sig["activeParameter"] }
          : {}),
      };
    });
  if (signatures.length === 0) return null;
  return {
    signatures,
    activeSignature: typeof raw["activeSignature"] === "number" ? raw["activeSignature"] : 0,
    activeParameter: typeof raw["activeParameter"] === "number" ? raw["activeParameter"] : 0,
  };
};

export const parseHoverInteractive = (raw: unknown): LspHoverResult | null => {
  if (!Predicate.isObject(raw)) return null;
  const contents = extractMarkup(raw["contents"]);
  if (!contents) return null;
  const range = isRawLspRange(raw["range"]) ? rawSpanToCodeSpan(raw["range"]) : undefined;
  return { contents, ...(range !== undefined ? { range } : {}) };
};

export const mapDocumentSymbols = (raw: unknown): readonly LspDocumentSymbol[] => {
  if (!Array.isArray(raw)) return [];
  const out: LspDocumentSymbol[] = [];
  for (const item of raw) {
    if (!Predicate.isObject(item) || typeof item["name"] !== "string") continue;
    if (isRawLspRange(item["range"]) && isRawLspRange(item["selectionRange"])) {
      const children = Array.isArray(item["children"])
        ? mapDocumentSymbols(item["children"])
        : undefined;
      out.push({
        name: item["name"],
        ...(typeof item["detail"] === "string" && item["detail"].length > 0
          ? { detail: item["detail"] }
          : {}),
        kind: typeof item["kind"] === "number" ? item["kind"] : 13,
        range: rawSpanToCodeSpan(item["range"]),
        selectionRange: rawSpanToCodeSpan(item["selectionRange"]),
        ...(children && children.length > 0 ? { children } : {}),
      });
    } else if (
      Predicate.isObject(item["location"]) &&
      isRawLspRange((item["location"] as Record<string, unknown>)["range"])
    ) {
      const span = rawSpanToCodeSpan(
        (item["location"] as Record<string, unknown>)["range"] as RawLspRange,
      );
      out.push({
        name: item["name"],
        kind: typeof item["kind"] === "number" ? item["kind"] : 13,
        range: span,
        selectionRange: span,
      });
    }
  }
  return out;
};

export const parsePrepareRename = (raw: unknown): LspPrepareRenameResult | null => {
  if (!Predicate.isObject(raw)) return null;
  if (isRawLspRange(raw["range"])) {
    const range = rawSpanToCodeSpan(raw["range"]);
    const placeholder = typeof raw["placeholder"] === "string" ? raw["placeholder"] : "";
    return { range, placeholder };
  }
  if (isRawLspRange(raw)) {
    const range = rawSpanToCodeSpan(raw);
    return { range, placeholder: "" };
  }
  return null;
};

export const parseRenameWorkspaceEdit = (
  raw: unknown,
  projectRoot: string,
  toDisplayPath: (uri: string) => string | null,
): LspWorkspaceEdit | null => {
  if (!Predicate.isObject(raw)) return null;
  const byUri = new Map<string, CodeTextEdit[]>();
  const pushEdits = (targetUri: string, edits: readonly CodeTextEdit[] | undefined) => {
    if (!edits || edits.length === 0) return;
    const list = byUri.get(targetUri) ?? [];
    list.push(...edits);
    byUri.set(targetUri, list);
  };
  if (Predicate.isObject(raw["changes"])) {
    for (const [targetUri, rawEdits] of Object.entries(raw["changes"] as Record<string, unknown>)) {
      pushEdits(targetUri, mapTextEdits(rawEdits));
    }
  }
  if (Array.isArray(raw["documentChanges"])) {
    for (const change of raw["documentChanges"]) {
      if (
        Predicate.isObject(change) &&
        Predicate.isObject(change["textDocument"]) &&
        typeof (change["textDocument"] as Record<string, unknown>)["uri"] === "string"
      ) {
        pushEdits(
          (change["textDocument"] as Record<string, unknown>)["uri"] as string,
          mapTextEdits(change["edits"]),
        );
      }
    }
  }
  if (byUri.size === 0) return null;
  const files: LspRenameFileEdit[] = [];
  for (const [targetUri, edits] of byUri) {
    const display = toDisplayPath(targetUri);
    if (display === null) {
      files.push({ file: targetUri, externalOrProtected: true, edits });
      continue;
    }
    if (display.startsWith("engine/")) {
      files.push({ file: display, externalOrProtected: true, edits });
      continue;
    }
    const writeCheck = checkProjectPath(projectRoot, display, "write");
    files.push({
      file: display,
      externalOrProtected: Result.isFailure(writeCheck),
      edits,
    });
  }
  return { files };
};
