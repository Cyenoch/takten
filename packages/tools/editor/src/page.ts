import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative } from "node:path";
import { cachedDocumentMaps3D } from "@takten/build/bakes";
import {
  assertEngineCurrent,
  assertSameImports,
  AssetsServiceKey,
  BuildServiceKey,
  bundleCode,
  captureBuildInputs,
  compileProjectMigrations,
  devRenderer,
  editorAuthoringSource,
  hashCode,
  isSpriteManifest,
  loadAuthoring,
  managedLocaleFiles,
  resolveCodeSubpackages,
  scanAssets,
  tsxAutoReactivePlugin,
  withOneAuthoring,
  type LoadedAuthoring,
  type RendererModules,
  type TypeGenTarget,
} from "@takten/build";
import { logger } from "@takten/log";
import {
  editorLoading,
  EDITOR_FAVICON_HREF,
  EDITOR_LOADING_SCRIPT,
  EDITOR_LOADING_STYLES,
  EDITOR_READY_SCRIPT,
} from "@takten/tools-host/editorLoading";
import { CONTROLLED_TSCONFIG_NAME } from "@takten/tools-host/contentMapper";
import { builtinCommands } from "@takten/commands";
import { UnsavedError, type LiveSession } from "@takten/session";
import {
  classifyTreePath,
  catchUpAfterActivity,
  ENGINE_FOLDERS,
  enginePackageFolders,
  hasConfiguredServices,
  importCode,
  isEngineSource,
  listConfiguredServiceNames,
  mergeFileChanges,
  ProjectServiceKey,
  ServerServiceKey,
  sha256Hex,
  watchFolder,
  type ChangedPaths,
  type DuplicateRegistrationError,
  type EffectSocket,
  type FileChange,
  type Problem,
  type Project,
  type ProjectNotOpenError,
} from "@takten/tools-host";
import { PageAction } from "@takten/session/desktop-protocol";
import { Effect, Result, Schema, type Scope } from "effect";

import {
  ASSET_SECURITY_HEADERS,
  CODE_WS_PROTOCOL,
  decodeStrictJsonBody,
  refuseBearerRequest,
  refuseEditorWsUpgrade,
  refuseNonLoopbackHost,
  refusePostRequest,
} from "./authGuard";
import { mountCodeRoutes, type CodeTreeDelta } from "./codeRoutes";
import type { DataRepairState, EditorContentStateResponse } from "./contentTypes";
import {
  computeProjectContentState,
  emptyProjectContentState,
  problemsFromDataError,
  type ProjectContentState,
} from "./contentRoutes";
import { productionReact } from "./react";
import { mountFileRoutes } from "./fileRoutes";
import { mountGitRoutes } from "./gitRoutes";
import { mountLspRoutes, type LspController } from "./lspRoutes";
import { externalMonacoPlugin, serveMonacoAsset } from "./monacoBundle";
import { mountSandboxRoutes, type CreateSandboxServerOptions } from "./sandboxServer";
import { mountSourceRoutes } from "./sources";
import { workerCode as buildWfcWorkerCode } from "./plugins/wfc/bundle";
import { SaveReceiptRegistry } from "./saveReceipts";
import { captureEditorPlay, playSelection, type LoadedEditorGame } from "./playSnapshot";
import { runVfxBake, vfxBakeRequest } from "./vfxBake";
import { editorStyles } from "./styles";
import { transformTsxWithJsxDebugSource } from "./uiRoutes";

const siblingFile = (rel: string): string => {
  const ts = join(import.meta.dir, rel);
  if (existsSync(ts)) return ts;
  const js = ts.replace(/\.[cm]?tsx?$/, ".js");
  return existsSync(js) ? js : ts;
};

const log = logger("editor");
const CLIENT = siblingFile("client/main.tsx");
const NO_STORE = { "Cache-Control": "no-store" };

/** Relative to the project, as the session names files. */
const assetsFolder = ({ root, assetsDir }: Project): string =>
  `${relative(root, assetsDir)}/`.replaceAll("\\", "/");

const EDITOR_AUTHORING_SPEC = "@project/editorAuthoring";

const PROJECT_EDITOR_ENTRIES = [
  "plugins/editor.tsx",
  "plugins/editor.ts",
  "plugins/editor/index.tsx",
  "plugins/editor/index.ts",
] as const;

const PROJECT_SANDBOX_ENTRIES = ["src/server/sandbox.ts", "src/server/sandbox.js"] as const;

/** Keep at least the last 2 build generations so an open page mid-reload still resolves its hashed assets. */
const MAX_CODE_GENERATIONS = 2;

function findProjectSandboxEntry(project: Project): string | null {
  const realRoot = realpathSync(project.root);
  for (const relPath of PROJECT_SANDBOX_ENTRIES) {
    const candidate = join(project.root, relPath);
    if (!existsSync(candidate)) continue;
    const stat = lstatSync(candidate, { throwIfNoEntry: false });
    if (!stat || stat.isDirectory()) continue;
    const realCandidate = realpathSync(candidate);
    const rel = relative(realRoot, realCandidate);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) continue;
    return realCandidate;
  }
  return null;
}

async function resolveProjectSandboxOptions(
  project: Project,
  override?: CreateSandboxServerOptions<any, any, any>,
): Promise<CreateSandboxServerOptions<any, any, any> | undefined> {
  let discoveredMigrations = override?.migrations;
  if (discoveredMigrations === undefined && project.config.server !== undefined) {
    try {
      const compiled = compileProjectMigrations(project);
      if (compiled.entries.length > 0) {
        discoveredMigrations = compiled.entries;
      }
    } catch (error) {
      log.warn("failed to compile project migrations for editor sandbox: {error}", {
        error: messageOf(error),
      });
    }
  }

  let moduleOptions: CreateSandboxServerOptions<any, any, any> | undefined;
  const sandboxEntry = findProjectSandboxEntry(project);
  if (sandboxEntry !== null) {
    try {
      const bundled = await bundleCode(
        project,
        "headless",
        `import * as __sandbox from ${JSON.stringify(sandboxEntry)};\nexport default __sandbox;\n`,
        { strictModules: false },
      );
      const imported = await importCode<{ readonly default?: Record<string, unknown> }>(
        bundled.entry,
      );
      const loaded = imported.default ?? {};
      const candidate =
        (loaded.sandbox as CreateSandboxServerOptions<any, any, any> | undefined) ??
        (loaded.default as CreateSandboxServerOptions<any, any, any> | undefined) ??
        (loaded as CreateSandboxServerOptions<any, any, any>);
      if (candidate && typeof candidate === "object") {
        moduleOptions = {
          ...(candidate.migrations ? { migrations: candidate.migrations } : {}),
          ...(candidate.seed ? { seed: candidate.seed } : {}),
          ...(candidate.group ? { group: candidate.group } : {}),
          ...(candidate.handlersLayer ? { handlersLayer: candidate.handlersLayer } : {}),
          ...(candidate.handlers ? { handlers: candidate.handlers } : {}),
          ...(candidate.inspectLimits ? { inspectLimits: candidate.inspectLimits } : {}),
          ...(candidate.maxCheckpoints !== undefined
            ? { maxCheckpoints: candidate.maxCheckpoints }
            : {}),
        };
      }
    } catch (error) {
      log.warn("failed to load project sandbox module {entry}: {error}", {
        entry: sandboxEntry,
        error: messageOf(error),
      });
    }
  }

  const migrations = override?.migrations ?? moduleOptions?.migrations ?? discoveredMigrations;
  const merged: CreateSandboxServerOptions<any, any, any> = {
    ...moduleOptions,
    ...override,
    ...(migrations !== undefined ? { migrations } : {}),
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export interface ProjectEditorEntry {
  readonly relPath: string;
  readonly absPath: string;
}

/**
 * Discovers an optional project-level editor plugin entry under `plugins/`, verifying that
 * the resolved target stays strictly inside `project.root`.
 */
export function findProjectEditorEntry(project: Project): ProjectEditorEntry | null {
  const realRoot = realpathSync(project.root);
  for (const relPath of PROJECT_EDITOR_ENTRIES) {
    const candidate = join(project.root, relPath);
    if (!existsSync(candidate)) continue;
    const stat = lstatSync(candidate, { throwIfNoEntry: false });
    if (!stat || stat.isDirectory()) continue;
    const realCandidate = realpathSync(candidate);
    const rel = relative(realRoot, realCandidate);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) continue;
    return { relPath, absPath: realCandidate };
  }
  return null;
}

const PROJECT_EDITOR_MODULE = "projectEditorPlugins";

/**
 * Bundles a project's `plugins/editor.*` entry (including relative helper modules inside `plugins/`)
 * into a single ESM source string with engine/UI packages left external so `bundleCode` links them
 * against the editor page's shared singleton instances via `toolModules`.
 */
async function compileProjectEditorPluginModule(
  project: Project,
  entry: ProjectEditorEntry,
): Promise<string> {
  const realRoot = realpathSync(project.root);
  const realPluginsDir = join(realRoot, "plugins");
  const isInsidePlugins = (filePath: string): boolean => {
    const real = existsSync(filePath) ? realpathSync(filePath) : filePath;
    return real === realPluginsDir || real.startsWith(`${realPluginsDir}/`);
  };
  const prebundlePlugin: Bun.BunPlugin = {
    name: "editor-project-plugin-prebundle",
    setup(build) {
      build.onResolve({ filter: /^(?:\.\.?\/|\/)/ }, ({ path, importer }) => {
        if (!importer) return undefined;
        const resolved = Bun.resolveSync(path, dirname(importer));
        const realResolved = existsSync(resolved) ? realpathSync(resolved) : resolved;
        const rel = relative(realRoot, realResolved);
        if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
          throw new Error(`${importer}: relative import "${path}" resolves outside project root`);
        }
        return { path: realResolved };
      });
      build.onResolve({ filter: /^[^./]/ }, ({ path }) => ({
        path,
        external: true,
      }));
      build.onLoad({ filter: /\.tsx$/ }, async ({ path }) => {
        if (!isInsidePlugins(path)) return undefined;
        const text = await Bun.file(path).text();
        const contents = text.includes("@jsxImportSource")
          ? text
          : `/** @jsxImportSource react */\n${text}`;
        return { contents, loader: "tsx" };
      });
    },
  };

  const built = await Bun.build({
    entrypoints: [entry.absPath],
    format: "esm",
    target: "browser",
    define: {
      "process.env.NODE_ENV": JSON.stringify("development"),
    },
    jsx: { runtime: "automatic", importSource: "react", development: true },
    plugins: [prebundlePlugin],
    throw: false,
  });
  if (!built.success) {
    const details = built.logs.map((entryLog) => entryLog.message).join("\n");
    throw new Error(details || `Failed to compile ${entry.relPath}`);
  }
  const artifact = built.outputs.find((out) => out.kind === "entry-point") ?? built.outputs[0];
  if (!artifact) {
    throw new Error(`No output produced when compiling ${entry.relPath}`);
  }
  return artifact.text();
}

/**
 * Resolves React imports for the virtual `projectEditorPlugins` tool module from `@takten/editor`
 * so consuming projects do not need `react` installed in their own `node_modules`.
 */
function editorProjectReactPlugin(project: Project): Bun.BunPlugin {
  const virtualModule = join(project.root, ".takten", `${PROJECT_EDITOR_MODULE}.ts`);
  const realVirtualModule = existsSync(dirname(virtualModule))
    ? join(realpathSync(dirname(virtualModule)), `${PROJECT_EDITOR_MODULE}.ts`)
    : virtualModule;
  return {
    name: "editor-project-react",
    setup(build) {
      build.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, ({ path, importer }) => {
        if (importer !== virtualModule && importer !== realVirtualModule) return undefined;
        return { path: realpathSync(Bun.resolveSync(path, import.meta.dir)) };
      });
    },
  };
}

/** Both project imports share the catalogs published when the editor accepts a draft. */
const liveDocuments = JSON.stringify(siblingFile("client/projectDocuments.ts"));
const documentsSource = `
import { registry } from ${JSON.stringify(EDITOR_AUTHORING_SPEC)};
export { documents, prefabFiles, sceneEntities, navigation3D } from ${liveDocuments};
export const names = registry.nameLists;
`;

interface EntrySourceOptions {
  readonly editorEntry?: ProjectEditorEntry | null;
  readonly editorPluginError?: { readonly relPath: string; readonly message: string } | null;
}

/**
 * `commands`: those that a session of this code runs, which the page has no other way to know.
 * `codeHash`: of the game as the page gets it, see `hashCode`.
 */
function entrySource(
  project: Project,
  { commands }: LoadedAuthoring,
  codeHash: string,
  options: EntrySourceOptions = {},
): string {
  const codeEntries = Object.entries(resolveCodeSubpackages(project).entries);
  const codeLoaders =
    codeEntries.length > 0
      ? `\n  codeLoaders: {\n${codeEntries
          .map(
            ([name, entryPath]) =>
              `    ${JSON.stringify(name)}: () => import(${JSON.stringify(entryPath)}),`,
          )
          .join("\n")}\n  },`
      : "";
  const editorEntry = options.editorEntry ?? null;
  const editorError = options.editorPluginError ?? null;
  const editorSetup = editorEntry
    ? `
  let projectEditorPlugins;
  let projectEditorPluginError;
  try {
    projectEditorPlugins = await import(${JSON.stringify(`@project/${PROJECT_EDITOR_MODULE}`)});
  } catch (error) {
    // WebKit omits the error message from the stack.
    const stack = error instanceof Error ? error.stack : undefined;
    const message = String(error);
    projectEditorPluginError = stack && !stack.includes(message) ? message + "\\n" + stack : stack || message;
  }`
    : "";
  const editorFields = editorEntry
    ? `\n    editorPluginPath: ${JSON.stringify(editorEntry.relPath)},\n    editorPlugins: projectEditorPlugins,\n    editorPluginError: projectEditorPluginError,`
    : editorError
      ? `\n    editorPluginPath: ${JSON.stringify(editorError.relPath)},\n    editorPluginError: ${JSON.stringify(editorError.message)},`
      : "";
  return `
import * as authoring from ${JSON.stringify(EDITOR_AUTHORING_SPEC)};
import * as game from ${JSON.stringify(project.entry)};
import { startEditor } from ${JSON.stringify(CLIENT)};
(async () => {${editorSetup}
  await startEditor({
    name: ${JSON.stringify(project.config.name)},
    assetsFolder: ${JSON.stringify(assetsFolder(project))},
    startScene: ${JSON.stringify(project.config.startScene)},
    codeHash: ${JSON.stringify(codeHash)},
    viewSize: ${JSON.stringify(project.config.viewSize)},
    services: ${JSON.stringify(listConfiguredServiceNames(project.config.services))},
    subpackages: ${JSON.stringify(Object.keys(project.config.subpackages))},
    authoring,
    commands: ${JSON.stringify([...builtinCommands, ...commands].map(({ name }) => name))},
    game,${codeLoaders}${editorFields}
  });
})();
`;
}

const BUN_BANNER_COMMENT_RE = /^\/\/ (?:\.\.\/|\/)[^\n]*\n/gm;
const BUN_SOURCEMAP_FOOTER_RE = /\n\/\/# debugId=[^\n]*(?:\n\/\/# sourceMappingURL=[^\n]*)?\s*$/;

/**
 * Hashes the semantic JS content of a bundled entry artifact while ignoring Bun's non-deterministic
 * relative-vs-absolute module banner path comments (`// ../...` vs `// /...`) and source map footers.
 */
export async function bundleScriptDigest(entry: Pick<Bun.BuildArtifact, "text">): Promise<string> {
  const raw = await entry.text();
  const normalized = raw.replace(BUN_SOURCEMAP_FOOTER_RE, "").replace(BUN_BANNER_COMMENT_RE, "");
  return Bun.hash(normalized).toString(36);
}

interface Code {
  readonly buildId: string;
  readonly script: string;
  readonly scriptDigest: string;
  readonly styles: string;
  /** JSON with the names of what the game loads from `code/`. */
  readonly files: string;
}

const pixiUnsafeEvalPlugin: Bun.BunPlugin = {
  name: "editor-pixi-unsafe-eval",
  setup(build) {
    build.onLoad({ filter: /[/\\]pixi\.js[/\\]lib[/\\]index\.mjs$/ }, async ({ path }) => ({
      contents: `${await Bun.file(path).text()}\nimport "./unsafe-eval/init.mjs";\n`,
      loader: "js",
    }));
    build.onLoad({ filter: /[/\\]pixi\.js[/\\]lib[/\\].*[/\\]unsafeEvalSupported\.mjs$/ }, () => ({
      contents: "export const unsafeEvalSupported = () => false;",
      loader: "js",
    }));
  },
};

let cachedWfcWorkerCode: string | undefined;

/**
 * Inlines the compiled WFC web worker script during browser bundling without relying on Bun
 * `with { type: "macro" }`, which Bun rejects inside `node_modules`.
 */
export const wfcWorkerPlugin: Bun.BunPlugin = {
  name: "editor-wfc-worker",
  setup(build) {
    build.onLoad({ filter: /[/\\]plugins[/\\]wfc[/\\]bundle\.[jt]s$/ }, () => {
      cachedWfcWorkerCode ??= buildWfcWorkerCode();
      return {
        contents: `export const workerCode = () => ${JSON.stringify(cachedWfcWorkerCode)};`,
        loader: "js",
      };
    });
  },
};

/**
 * Builds the strict Content-Security-Policy for the editor page and failure/repair pages.
 * Forbids inline scripts and `eval` (`script-src 'self' 'wasm-unsafe-eval'`), compatible with
 * Electrobun `sandbox: true` `lockedWindow`, PixiJS `unsafe-eval` static shaders, and zero-TS-worker Monaco.
 */
export function buildEditorCsp(origin: string): {
  readonly meta: string;
  readonly header: string;
} {
  const wsOrigin = origin.replace(/^http/i, "ws");
  const directives = [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' data: blob:",
    `connect-src 'self' ${wsOrigin} data: blob:`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-src 'none'",
  ];
  const meta = directives.join("; ");
  return {
    meta,
    header: `${meta}; frame-ancestors 'none'`,
  };
}

const FAILURE_CSS = `body { margin: 0; padding: 16px; }\n#failure-message { white-space: pre-wrap; margin: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }\n`;

const FAILURE_JS = `(() => {
  ${EDITOR_READY_SCRIPT}
  const protocol = ${JSON.stringify(CODE_WS_PROTOCOL)};
  let connected = false;
  function connect(tok) {
    if (!tok || connected) return;
    connected = true;
    const ws = new WebSocket(
      new URL("/_editor/code", location.href.replace(/^http/i, "ws")),
      [protocol, "token." + tok],
    );
    ws.onmessage = (ev) => {
      if (ev.data === '"reload"') location.reload();
    };
  }
  const tok =
    location.hash.length > 1
      ? location.hash.slice(1)
      : sessionStorage.getItem("takten-editor.token") ||
        (globalThis.engineToken && globalThis.engineToken.value) ||
        "";
  if (tok) {
    connect(tok);
  } else {
    const slot = (globalThis.engineToken = globalThis.engineToken || {});
    const prev = slot.arrived;
    slot.arrived = (t) => {
      if (prev) prev(t);
      connect(t);
    };
  }
})();
`;

const POPOUT_JS = `setInterval(() => {
  try {
    if (!opener || opener.closed || opener.origin !== origin) close();
  } catch {
    close();
  }
}, 500);
`;

const EmptyBody = Schema.Struct({}).check(
  Schema.makeFilter((body) => Object.keys(body).length === 0),
);

// Keep the loader above the workspace while React mounts and the first scene draws.
export function editorPage(
  name: string,
  page: Code | Pick<Code, "script" | "styles">,
  cspMeta: string,
): string {
  const workspace = "buildId" in page;
  const data = workspace
    ? ` data-files="${Bun.escapeHTML(page.files)}" data-build-id="${Bun.escapeHTML(page.buildId)}"`
    : "";
  const status = workspace ? "Loading editor…" : "Loading data repair…";
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta http-equiv="Content-Security-Policy" content="${Bun.escapeHTML(cspMeta)}" />
    <title>${Bun.escapeHTML(name)}${workspace ? "" : " — Data Repair Mode"}</title>
    <link rel="icon" href="${EDITOR_FAVICON_HREF}" />
    <style>${EDITOR_LOADING_STYLES}</style>
  </head>
  <body>
    <div id="editor"${data}></div>
    ${editorLoading(name, status)}
    <script src="/_editor/loading.js"></script>
    <link rel="stylesheet" href="/code/${page.styles}" />
    <script type="module" src="/code/${page.script}"></script>
  </body>
</html>
`;
}

export function loadingScriptResponse(): Response {
  return new Response(EDITOR_LOADING_SCRIPT, {
    headers: {
      ...NO_STORE,
      "Content-Type": "text/javascript; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
  });
}

const failurePage = (error: string, cspMeta: string) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="${Bun.escapeHTML(cspMeta)}" />
    <title>Build failed</title>
    <link rel="icon" href="${EDITOR_FAVICON_HREF}" />
    <link rel="stylesheet" href="/_editor/failure.css" />
  </head>
  <body>
    <pre id="failure-message">${Bun.escapeHTML(error)}</pre>
    <script type="module" src="/_editor/failure.js"></script>
  </body>
</html>
`;

/** To the pages: they get build handshake, reload, content hot-refresh, tree deltas, errors, refused imports, or desktop menu commands. */
export type CodeMessage =
  | "reload"
  | { readonly buildId: string; readonly clearError?: boolean; readonly desktop?: true }
  | { readonly contentUpdated: true; readonly buildId: string; readonly clearError?: true }
  | { readonly treeChanges: CodeTreeDelta }
  | { readonly error: string | null }
  | { readonly refused: readonly Problem[] }
  | { readonly type: "desktopMenu"; readonly command: string };

/** Optional desktop bridge injected only by the desktop editor service (never exposed in Web mode). */
export interface EditorDesktopBridge {
  onPageAction(action: PageAction): void;
  subscribeMenuCommand(listener: (command: string) => void): () => void;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function isManagedContentFile(project: Project, path: string): boolean {
  const normalized = posix.normalize(path.replaceAll("\\", "/").replace(/^\.\//, ""));
  if (managedLocaleFiles(project).includes(normalized)) return true;
  const tables = project.config.tables;
  if (tables) {
    const dir = tables.dir.replace(/^\/+|\/+$/g, "");
    if (
      normalized.startsWith(`${dir}/`) &&
      normalized.endsWith(".csv") &&
      !normalized.slice(dir.length + 1).includes("/")
    ) {
      return true;
    }
  }
  return false;
}

const NON_TAKTEN_JSX_PRAGMA_RE = /@jsxImportSource\s+(?!@takten\/ui\b)\S+|@jsx\s+\S+/;
const OTHER_JSX_FRAMEWORK_RE = /\bfrom\s+["'](?:react|preact|solid-js|vue)(?:\/[^"']*)?["']/;

/**
 * Instruments project `.tsx` files during Editor Play dev builds with `jsxDEV` `debugSource`
 * (`fileName`, `lineNumber`, `columnNumber`) after running `@takten/build`'s hot-mount and
 * auto-reactive transforms so live Play Mode UI nodes support `.tsx` AST writeback.
 */
function editorPlayJsxDebugSourcePlugin(
  project: Project,
  files: ReadonlyMap<string, Uint8Array>,
): Bun.BunPlugin {
  const safeReal = (p: string) => (existsSync(p) ? realpathSync(p) : p);
  const realRoot = safeReal(project.root);
  const realNodeModules = safeReal(join(project.root, "node_modules"));
  const realTakten = safeReal(join(project.root, ".takten"));
  const isInside = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);
  const given = Object.fromEntries(files);

  const autoReactive = tsxAutoReactivePlugin({
    project,
    hotMountMode: "dev",
    platform: "web",
    given,
  });
  let autoReactiveLoad:
    | ((args: {
        path: string;
        loader: Bun.Loader;
      }) => Promise<Bun.OnLoadResult | undefined> | Bun.OnLoadResult | undefined)
    | undefined;
  autoReactive.setup({
    onLoad(_constraints: unknown, cb: unknown) {
      autoReactiveLoad = cb as typeof autoReactiveLoad;
    },
  } as unknown as Bun.PluginBuilder);

  return {
    name: "editor-play-jsx-debug-source",
    setup(build) {
      build.onLoad({ filter: /\.tsx$/i }, async ({ path, loader }) => {
        const realPath = safeReal(path);
        if (
          !isInside(realPath, realRoot) ||
          isInside(realPath, realNodeModules) ||
          isInside(realPath, realTakten)
        ) {
          return undefined;
        }

        const known = given[path] ?? given[realPath];
        const rawText =
          known !== undefined ? new TextDecoder().decode(known) : await Bun.file(path).text();

        const autoResult = autoReactiveLoad ? await autoReactiveLoad({ path, loader }) : undefined;
        const sourceForJsx =
          autoResult &&
          typeof autoResult === "object" &&
          "contents" in autoResult &&
          typeof autoResult.contents === "string"
            ? autoResult.contents
            : rawText;

        if (
          !sourceForJsx.includes("<") ||
          NON_TAKTEN_JSX_PRAGMA_RE.test(rawText) ||
          OTHER_JSX_FRAMEWORK_RE.test(rawText)
        ) {
          return autoResult;
        }

        const relFile = relative(realRoot, realPath).replaceAll("\\", "/");
        const contents = transformTsxWithJsxDebugSource(
          sourceForJsx,
          relFile,
          sourceForJsx !== rawText ? rawText : undefined,
        );
        return { contents, loader: "ts" };
      });
    },
  };
}

export async function buildEditorPageBundle(
  project: Project,
  authoring: LoadedAuthoring,
  game: { readonly hash: string; readonly files: ReadonlyMap<string, Uint8Array> },
  stylesPlugin: Bun.BunPlugin,
  renderer?: RendererModules,
  repairModules?: ReadonlyMap<string, string>,
) {
  const editorEntry = findProjectEditorEntry(project);
  const editorAuthoring = editorAuthoringSource(project, authoring.discovered);
  const modules = new Map<string, string>([
    ...(repairModules ?? []),
    ["documents", documentsSource],
    ["prefabs", `export { prefabFiles, sceneEntities } from ${liveDocuments};`],
    ["editorAuthoring", editorAuthoring],
  ]);
  const pageModules = ["documents", "prefabs", "editorAuthoring"];
  const toolModules = new Set(pageModules);
  let compiledEntry: ProjectEditorEntry | null = null;
  let pluginCompileError: { readonly relPath: string; readonly message: string } | null = null;

  if (editorEntry) {
    try {
      const compiledPluginSource = await compileProjectEditorPluginModule(project, editorEntry);
      modules.set(PROJECT_EDITOR_MODULE, compiledPluginSource);
      toolModules.add(PROJECT_EDITOR_MODULE);
      compiledEntry = editorEntry;
    } catch (error) {
      pluginCompileError = { relPath: editorEntry.relPath, message: messageOf(error) };
    }
  }

  const bundleFiles = new Map([...authoring.files, ...game.files]);
  const bundleOptions = {
    ...renderer,
    files: bundleFiles,
    // The page offers what the session takes: the code that describes the project imports there what it
    // imports in the session, which runs it without a browser, also where the web has a file of its own.
    imports: authoring.imports,
    modules,
    toolModules,
    strictModules: repairModules !== undefined,
    plugins: [
      // Keep dynamic workspaces and their workers out of the initial editor download.
      {
        name: "editor-chunks",
        setup(build: Bun.PluginBuilder) {
          build.config.splitting = true;
          // WebKit decodes a cached script again after suspension. Keep debug data out of that path.
          build.config.sourcemap = "linked";
        },
      },
      wfcWorkerPlugin,
      editorProjectReactPlugin(project),
      editorPlayJsxDebugSourcePlugin(project, bundleFiles),
      stylesPlugin,
      productionReact,
      externalMonacoPlugin,
      pixiUnsafeEvalPlugin,
    ],
  };
  const entry = entrySource(project, authoring, game.hash, {
    editorEntry: compiledEntry,
    editorPluginError: pluginCompileError,
  });
  try {
    return await bundleCode(project, "web-dev", entry, bundleOptions);
  } catch (error) {
    if (!compiledEntry) throw error;
    // Isolate link/bundle errors inside the project's editor plugin entry so the core editor still boots.
    const fallbackModules = new Map(modules);
    fallbackModules.delete(PROJECT_EDITOR_MODULE);
    const fallbackEntry = entrySource(project, authoring, game.hash, {
      editorPluginError: { relPath: compiledEntry.relPath, message: messageOf(error) },
    });
    return await bundleCode(project, "web-dev", fallbackEntry, {
      ...bundleOptions,
      modules: fallbackModules,
      toolModules: new Set(pageModules),
    });
  }
}

export interface EditorPageOptions {
  readonly session: LiveSession<LoadedAuthoring>;
  readonly onLspReady?: (controller: LspController) => void;
  readonly onInitialBuild?: (
    result: { readonly ok: true } | { readonly ok: false; readonly error: string },
  ) => void;
  readonly desktopBridge?: EditorDesktopBridge;
  readonly sandboxServer?: CreateSandboxServerOptions<any, any, any>;
}

/** Mounts the editor page routes, watchers, and LSP inside the caller's `Scope`. */
export const mountEditorPage = ({
  session,
  onLspReady,
  onInitialBuild,
  desktopBridge,
  sandboxServer,
}: EditorPageOptions): Effect.Effect<
  void,
  ProjectNotOpenError | DuplicateRegistrationError | Error,
  Scope.Scope | AssetsServiceKey | BuildServiceKey | ProjectServiceKey | ServerServiceKey
> =>
  Effect.gen(function* () {
    const assetsService = yield* AssetsServiceKey;
    const buildService = yield* BuildServiceKey;
    const projectService = yield* ProjectServiceKey;
    const server = yield* ServerServiceKey;
    const services = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(services);
    const currentProject = () => runPromise(projectService.current);
    const owner = "editor-page";
    const sessionOrigin = new URL(session.url).origin;

    yield* server.route(
      "/assets/*",
      async (request, path) => {
        const hostRefusal = refuseNonLoopbackHost(request, sessionOrigin);
        if (hostRefusal) return hostRefusal;
        const { searchParams } = new URL(request.url);
        const version = searchParams.get("snapshot");
        const mode = version === null && searchParams.has("preview") ? "preview" : "runtime";
        const content = await assetsService.read(session.project, path, mode);
        if (!content) return new Response(`Not found: ${path}`, { status: 404 });
        if (version !== null) {
          const bytes = new Uint8Array(await content.arrayBuffer());
          if (sha256Hex(bytes) !== version) {
            return new Response(`[play] stale asset: ${path}`, { status: 409, headers: NO_STORE });
          }
          return new Response(new Blob([bytes], { type: content.type }), {
            headers: ASSET_SECURITY_HEADERS,
          });
        }
        return new Response(content, { headers: ASSET_SECURITY_HEADERS });
      },
      owner,
    );

    const pages = new Set<EffectSocket<null>>();
    const styles = editorStyles();
    let shown: Code | null = null;
    /**
     * What the pages show instead of the latest code: why it does not build or, with null, that it waits until the
     * unsaved edits, which may not fit it, are saved.
     */
    let told: { readonly error: string | null } | null = null;
    /** Kept by name across the last `MAX_CODE_GENERATIONS` builds so reloading pages still find their files. */
    const code = new Map<string, Blob>();
    const codeGenerations: Set<string>[] = [];
    let queue: Promise<void> = Promise.resolve();
    let closed = false;

    let refused: readonly Problem[] = [];
    const initialProject = yield* projectService.current;
    let contentState: ProjectContentState = emptyProjectContentState(initialProject);
    let contentVersion = 0;
    let loadedGame: LoadedEditorGame | null = null;
    let lastBridgeContractHash: string | null = null;
    let shownBridgeContractHash: string | null = null;
    let lastRefScanCtxKey = "";

    const send = (message: CodeMessage) => {
      for (const socket of pages) socket.send(JSON.stringify(message));
    };
    const tell = (message: NonNullable<typeof told>) => {
      told = message;
      send(message);
    };
    const publishRefused = (problems: readonly Problem[]) => {
      refused = problems;
      const refusedKey = JSON.stringify(problems);
      if (refusedKey !== lastRefusedKey) {
        lastRefusedKey = refusedKey;
        send({ refused });
      }
    };
    let assets = "";
    /** Documents in the assets folder only count when they appear or go: their content comes by the session. */
    const publishAssets = (contentChanged: boolean) =>
      runPromise(
        session.updateAssets(() => {
          const paths = scanAssets(session.project).map(({ path }) => path);
          if (!contentChanged && paths.join("\n") === assets) return null;
          assets = paths.join("\n");
          return paths;
        }),
      );

    let lsp: LspController | null = null;
    const syncRefScanContext = async (state: ProjectContentState) => {
      if (!lsp) return;
      const nextKey = JSON.stringify(state.referenceScanContext);
      if (nextKey === lastRefScanCtxKey) return;
      await lsp.setReferenceScanContext(state.referenceScanContext);
      lastRefScanCtxKey = nextKey;
    };

    let lastRefusedKey = "";
    let repairModules: ReadonlyMap<string, string> | undefined;

    // The build generator owns `.takten/` outputs: reconciling compares bytes and rewrites only what differs,
    // so writes that already match on the next watcher event are no-ops with no loop by construction.
    // Forward the surviving changes after the build releases its publication lease, even on failure.
    const syncTypes = async (
      targets: ReadonlySet<TypeGenTarget> | undefined,
      onWritten: (change: FileChange) => void,
    ): Promise<void> => {
      // Keep the in-memory authoring view current until the repaired documents can publish.
      if (repairModules && targets?.has("modules")) targets = new Set([...targets, "documents"]);
      const problems: Problem[] = [];
      let candidate: ReadonlyMap<string, string> | undefined;
      await runPromise(
        buildService.ensureTypes(
          (found) => problems.push(...found),
          targets,
          onWritten,
          (_, modules) => {
            candidate = modules;
          },
        ),
      );
      if (targets === undefined || targets.has("documents")) repairModules = candidate;
      if (targets === undefined || targets.has("modules") || problems.length > 0) {
        publishRefused(problems);
      }
    };

    const build = async (
      observedChanges: readonly FileChange[] = [],
      typeTargets?: ReadonlySet<TypeGenTarget>,
    ) => {
      let pendingForLsp: readonly FileChange[] = observedChanges;
      try {
        const project = await currentProject();
        // Forward pure source additions/edits to LSP immediately so newly created TS files join
        // the configured tsconfig before type regeneration completes (avoiding transient inferred-project errors).
        if (shown !== null && pendingForLsp.length > 0) {
          await lsp?.notify(pendingForLsp);
          pendingForLsp = [];
        }
        const effectiveTargets = shown !== null ? typeTargets : undefined;
        if (effectiveTargets === undefined || effectiveTargets.size > 0) {
          await syncTypes(effectiveTargets, (written) => {
            pendingForLsp = mergeFileChanges(pendingForLsp, [written]);
          });
        }
        if (pendingForLsp.length > 0) {
          await lsp?.notify(pendingForLsp);
          pendingForLsp = [];
        }
        // The code as it is read now: the page is made of these files and of nothing that is read again.
        const next = await loadAuthoring(project, repairModules);
        const nextContent = await computeProjectContentState(project, { authoring: next });
        const isOther =
          next.codeHash !== session.authoring.codeHash ||
          project.assetsDir !== session.project.assetsDir ||
          JSON.stringify(project.config.startScene) !==
            JSON.stringify(session.project.config.startScene);
        const bridgeChanged =
          shownBridgeContractHash !== null &&
          nextContent.bridgeContractHash !== shownBridgeContractHash;
        const { files: generatedFiles } = buildService.files.publish(
          { files: {}, regions: {} },
          (path) => path,
        );
        // The game as it is read now, once: the hash that its recordings get is of these files, and so is the page.
        const game = await hashCode(project, next.files, repairModules);
        // The renderer probe runs game.configure, which can require a map before registering graphics.
        const recipes = next.navigation3D;
        const geometry3D = next.registry.geometry3D;
        const spatial =
          !repairModules && recipes?.length
            ? {
                navigation3D: await cachedDocumentMaps3D(
                  project.root,
                  recipes,
                  session.documents.session.documents,
                  next.registry,
                ),
                ...(geometry3D && { geometry3D }),
              }
            : undefined;
        const renderer = await devRenderer(project, assetsService, game.files, repairModules, {
          documents: spatial,
          onConfigurationFailure: (failure) => log.warn("{failure}", { failure }),
        });
        const bundle = await buildEditorPageBundle(
          project,
          next,
          game,
          styles.plugin,
          renderer,
          repairModules,
        );
        assertSameImports(next, bundle);
        // The page runs the engine next to this process, which checks what the page sends.
        assertEngineCurrent(project, bundle.inputs);
        const nameOf = (file: Bun.BuildArtifact) => file.path.replace(/^\.\//, "");
        const texts = await runPromise(
          buildService.files.contents({
            project,
            target: "dev",
            modules: bundle.modules,
          }),
        );
        const css = await styles.css();
        const prev = shown;
        const script = nameOf(bundle.entry);
        const scriptDigest = await bundleScriptDigest(bundle.entry);
        const stylesName = `styles-${Bun.hash(css).toString(36)}.css`;
        const filesJson = JSON.stringify([...Object.keys(generatedFiles), ...bundle.wasm.keys()]);
        const recoveredFromInitialFailure = prev === null && told !== null;
        const bundleChanged =
          prev !== null &&
          (prev.scriptDigest !== scriptDigest ||
            prev.styles !== stylesName ||
            prev.files !== filesJson ||
            bridgeChanged);
        const clearedSameBuildBanner = prev !== null && !isOther && !bundleChanged && told !== null;
        const willReload = bundleChanged || isOther || recoveredFromInitialFailure;
        const now: Code = {
          buildId: prev !== null && !bundleChanged && !isOther ? prev.buildId : crypto.randomUUID(),
          script,
          scriptDigest,
          styles: stylesName,
          files: filesJson,
        };
        // Decide reload gating at the publish point so independent game code, `@project/*`, or
        // bridge contract changes never reload away unsaved edits; wait until saved instead.
        // Reverting back to the already-shown bundle (`!isOther && !bundleChanged`) clears a stale
        // banner (`told !== null`) in place without reloading or disrupting active gestures.
        if ((isOther || bundleChanged) && session.documents.state.unsaved.length > 0) {
          return tell({ error: null });
        }
        // Nothing below fails halfway: the session and the pages get the other code together, or neither does.
        if (isOther) {
          try {
            await runPromise(session.restart(next, project));
          } catch (error) {
            if (!(error instanceof UnsavedError)) throw error;
            return tell({ error: null });
          }
          assets = scanAssets(session.project)
            .map(({ path }) => path)
            .join("\n");
          followSaves();
        }
        const generation = new Set<string>();
        const putCode = (name: string, blob: Blob) => {
          code.set(name, blob);
          generation.add(name);
        };
        for (const file of bundle.files) putCode(nameOf(file), file);
        for (const map of bundle.sourceMaps.values()) putCode(nameOf(map), map);
        for (const [path, text] of texts) putCode(path, new Blob([text]));
        for (const [path, file] of bundle.wasm) {
          const bytes = new Uint8Array(bundle.read.get(file)!);
          putCode(`${game.hash}/${path}`, new Blob([bytes], { type: "application/wasm" }));
        }
        putCode(now.styles, new Blob([css], { type: "text/css" }));
        codeGenerations.push(generation);
        while (codeGenerations.length > MAX_CODE_GENERATIONS) {
          const expired = codeGenerations.shift()!;
          for (const key of expired) {
            if (!codeGenerations.some((gen) => gen.has(key))) {
              code.delete(key);
            }
          }
        }
        const prevContent = contentState;
        shown = now;
        told = null;
        contentState = nextContent;
        contentVersion += 1;
        loadedGame = {
          hash: game.hash,
          graphics3D: renderer.graphics3D === true,
          // Re-exports may emit no code. The resolved inputs include them and lazy game modules.
          documentModule: (["documents", "prefabs"] as const).find((name) =>
            bundle.inputs.includes(join(project.root, ".takten", name + ".ts")),
          ),
        };
        lastBridgeContractHash = nextContent.bridgeContractHash;
        shownBridgeContractHash = nextContent.bridgeContractHash;
        await syncRefScanContext(nextContent);
        if (willReload) send("reload");
        else if (
          clearedSameBuildBanner ||
          (prev !== null &&
            JSON.stringify(nextContent.snapshot) !== JSON.stringify(prevContent.snapshot))
        ) {
          send({ contentUpdated: true, buildId: now.buildId, clearError: true });
        }
      } finally {
        if (pendingForLsp.length > 0) {
          await lsp?.notify(pendingForLsp);
        }
      }
    };
    /**
     * Builds and reloaded plugins do not bear another one beside them, and the editor waits for them when it closes.
     * Each is a piece of work of its own on the project's code, which is then read once for all of it. Code that the
     * session has loaded already does not run again.
     */
    const inOrder = (
      work: () => Promise<void>,
      options: { readonly acquireTicket?: boolean } = {},
    ): Promise<void> => {
      // Acquire the scoped LSP sync-batch ticket BEFORE waiting on `queue` so coverage turns stale
      // immediately and stays stale through the entire refresh -> syncTypes -> notify -> build cycle.
      const ticketPromise =
        options.acquireTicket && !closed && lsp ? lsp.acquireSyncBatch().catch(() => null) : null;
      queue = queue
        .then(async () => {
          try {
            if (!closed) {
              const project = await currentProject();
              await withOneAuthoring(work, { project, authoring: session.authoring });
            }
          } finally {
            // A build or a change it took in writes files, and what is saved next must not wait on a silent stream.
            catchUpAfterActivity();
            const release = await ticketPromise;
            if (release) await release();
          }
        })
        .catch((error: unknown) => {
          const failure = messageOf(error);
          log.error("{failure}", { failure });
          tell({ error: failure });
        });
      return queue;
    };
    let stopFollowing = () => {};
    const followSaves = () => {
      stopFollowing();
      let prevUnsaved = new Set<string>(session.documents.state.unsaved);
      const stopEdits = session.documents.session.subscribe(() => {
        prevUnsaved = new Set<string>(session.documents.state.unsaved);
      });
      const stopDisk = session.documents.onDiskChange(() => {
        catchUpAfterActivity();
        const nowUnsaved = new Set<string>(session.documents.state.unsaved);
        const savedFiles = [...prevUnsaved].filter((file) => !nowUnsaved.has(file));
        prevUnsaved = nowUnsaved;
        const waits = told?.error === null;
        if (waits && nowUnsaved.size === 0) {
          void inOrder(() => build(), { acquireTicket: true });
          return;
        }
        // Only files actually written to disk trigger sync + ticket acquisition (empty saves acquire nothing).
        if (savedFiles.length > 0) {
          const savedPaths = new Set<string>(savedFiles);
          const fileChanges: FileChange[] = savedFiles.map((file) => ({ file, kind: "changed" }));
          void inOrder(() => changed(savedPaths, fileChanges), { acquireTicket: true });
        }
      });
      stopFollowing = () => {
        stopEdits();
        stopDisk();
      };
    };

    const isEnginePath = (path: string) => path === ".takten" || path.startsWith(".takten/");
    const changed = async (paths: ChangedPaths, fileChanges: readonly FileChange[]) => {
      const projectPaths = new Set([...paths].filter((path) => !isEnginePath(path)));
      const projectChanges = fileChanges.filter((change) => !isEnginePath(change.file));

      if (fileChanges.length > 0) {
        const added: string[] = [];
        const removed: string[] = [];
        for (const change of fileChanges) {
          if (change.file === "" || classifyTreePath(change.file, false).kind === "hidden") {
            continue;
          }
          if (change.kind === "created") added.push(change.file);
          else if (change.kind === "deleted") removed.push(change.file);
        }
        if (added.length > 0 || removed.length > 0) {
          send({ treeChanges: { added, changed: [], removed } });
        }
      }

      if (projectPaths.size > 0) await runPromise(projectService.refresh(projectPaths));
      const project = await currentProject();
      const folder = assetsFolder(project);
      const { documents } = session;
      const isAsset = (path: string) =>
        isSpriteManifest(path) || (`${path}/`.startsWith(folder) && !documents.isDocument(path));
      const prevAssets = assets;
      const hasAsset = [...projectPaths].some((path) => path === "" || isAsset(path));
      if (projectPaths.size > 0) await publishAssets(hasAsset);
      const assetPathsChanged = assets !== prevAssets;
      const isManagedContent = (path: string) => isManagedContentFile(project, path);
      const hasManagedContent =
        [...projectPaths].some(isManagedContent) ||
        projectChanges.some((change) => isManagedContent(change.file));
      const isCode = (path: string) =>
        path === "" ||
        (path !== CONTROLLED_TSCONFIG_NAME &&
          !isAsset(path) &&
          !documents.isDocument(path) &&
          !isManagedContent(path) &&
          /\.[a-z]+$/.test(path));
      const targets = buildService.typeTargetsFor({
        paths,
        fileChanges,
        assetsFolder: folder,
        isDocument: (path) => documents.isDocument(path),
      });
      if ([...projectPaths].some(isCode) || projectChanges.some((change) => isCode(change.file))) {
        await build(fileChanges, targets);
        return;
      }
      const repairingNavigation = !!repairModules && !!session.authoring.navigation3D?.length;
      let needsFullReload = false;
      let reloadChanges: readonly FileChange[] = [];
      let pendingForLsp: readonly FileChange[] = fileChanges;

      try {
        if (targets.size > 0) {
          try {
            await syncTypes(targets, (written) => {
              pendingForLsp = mergeFileChanges(pendingForLsp, [written]);
            });
          } catch (error) {
            const dataProblems = shown !== null ? problemsFromDataError(error) : null;
            if (!dataProblems) throw error;
            // Keep the live workbench alive and surface data validation errors in ProblemsPanel.
            publishRefused(dataProblems);
            return;
          }
        }

        const hasSubpackageAssets =
          assetPathsChanged && Object.keys(project.config.subpackages).length > 0;
        const restoredNavigation = repairingNavigation && !repairModules;
        const needsCodeHashCheck =
          restoredNavigation || hasManagedContent || targets.has("modules");
        if (needsCodeHashCheck || hasSubpackageAssets) {
          let nextContent: ProjectContentState;
          try {
            nextContent = await computeProjectContentState(project, {
              authoring: session.authoring,
            });
          } catch (error) {
            const dataProblems = shown !== null ? problemsFromDataError(error) : null;
            if (!dataProblems) throw error;
            publishRefused(dataProblems);
            return;
          }

          const nextCode = needsCodeHashCheck
            ? await hashCode(project, session.authoring.files, repairModules)
            : null;
          const contractChanged =
            (shownBridgeContractHash !== null &&
              nextContent.bridgeContractHash !== shownBridgeContractHash) ||
            (lastBridgeContractHash !== null &&
              nextContent.bridgeContractHash !== lastBridgeContractHash);
          const codeChanged =
            nextCode !== null && loadedGame !== null && nextCode.hash !== loadedGame.hash;

          if (restoredNavigation || contractChanged || codeChanged) {
            needsFullReload = true;
            reloadChanges = pendingForLsp;
            pendingForLsp = [];
          } else {
            const prevContent = contentState;
            contentState = nextContent;
            contentVersion += 1;
            lastBridgeContractHash = nextContent.bridgeContractHash;
            await syncRefScanContext(nextContent);
            if (pendingForLsp.length > 0) {
              await lsp?.notify(pendingForLsp);
              pendingForLsp = [];
            }
            const contentChanged =
              JSON.stringify(nextContent.snapshot) !== JSON.stringify(prevContent.snapshot) ||
              JSON.stringify(nextContent.meta) !== JSON.stringify(prevContent.meta);
            if (needsCodeHashCheck && (contentChanged || told !== null)) {
              // Pure cell value / display text change: hot-refresh in-memory snapshot and clear any stale error banner.
              told = null;
              send({ contentUpdated: true, buildId: shown?.buildId ?? "", clearError: true });
            } else if (contentChanged) {
              send({ contentUpdated: true, buildId: shown?.buildId ?? "" });
            }
          }
        }
      } finally {
        if (pendingForLsp.length > 0) {
          await lsp?.notify(pendingForLsp);
        }
      }

      if (needsFullReload) {
        await build(reloadChanges);
      }
    };

    const auth = { origin: sessionOrigin, token: session.token };
    const csp = buildEditorCsp(sessionOrigin);
    const saveReceipts = new SaveReceiptRegistry();

    yield* server.route(
      "/_editor/loading.js",
      (request) => refuseNonLoopbackHost(request, sessionOrigin) ?? loadingScriptResponse(),
      owner,
    );
    yield* server.route(
      "/_editor/failure.css",
      (request) => {
        const hostRefusal = refuseNonLoopbackHost(request, sessionOrigin);
        if (hostRefusal) return hostRefusal;
        return new Response(FAILURE_CSS, {
          headers: {
            ...NO_STORE,
            "Content-Type": "text/css; charset=utf-8",
            "X-Content-Type-Options": "nosniff",
            "Cross-Origin-Resource-Policy": "same-origin",
          },
        });
      },
      owner,
    );
    yield* server.route(
      "/_editor/failure.js",
      (request) => {
        const hostRefusal = refuseNonLoopbackHost(request, sessionOrigin);
        if (hostRefusal) return hostRefusal;
        return new Response(FAILURE_JS, {
          headers: {
            ...NO_STORE,
            "Content-Type": "text/javascript; charset=utf-8",
            "X-Content-Type-Options": "nosniff",
            "Cross-Origin-Resource-Policy": "same-origin",
          },
        });
      },
      owner,
    );
    yield* server.route(
      "/_editor/popout.js",
      (request) => {
        const hostRefusal = refuseNonLoopbackHost(request, sessionOrigin);
        if (hostRefusal) return hostRefusal;
        return new Response(POPOUT_JS, {
          headers: {
            ...NO_STORE,
            "Content-Type": "text/javascript; charset=utf-8",
            "X-Content-Type-Options": "nosniff",
            "Cross-Origin-Resource-Policy": "same-origin",
          },
        });
      },
      owner,
    );

    type RebuildOutcome =
      | { readonly kind: "closed" }
      | { readonly kind: "error"; readonly error: string }
      | { readonly kind: "ok"; readonly pendingSave: boolean };

    let inFlightRebuild: Promise<RebuildOutcome> | null = null;
    const executeManualRebuild = async (): Promise<RebuildOutcome> => {
      if (closed) return { kind: "closed" };
      await inOrder(
        async () => {
          await runPromise(projectService.refresh(new Set([""])));
          await build();
        },
        { acquireTicket: true },
      );
      if (closed) return { kind: "closed" };
      if (told !== null && told.error !== null) {
        return { kind: "error", error: told.error };
      }
      return { kind: "ok", pendingSave: told !== null && told.error === null };
    };

    yield* server.route(
      "/_editor/code/rebuild",
      async (request) => {
        const refusedResponse = refusePostRequest(request, auth);
        if (refusedResponse) {
          refusedResponse.headers.set("Cache-Control", "no-store");
          return refusedResponse;
        }
        const parsed = await decodeStrictJsonBody(request, EmptyBody);
        if (Result.isFailure(parsed)) {
          parsed.failure.headers.set("Cache-Control", "no-store");
          return parsed.failure;
        }
        if (closed) {
          return new Response("Editor page closed", { status: 503, headers: NO_STORE });
        }
        let current = inFlightRebuild;
        if (current === null) {
          current = executeManualRebuild().finally(() => {
            if (inFlightRebuild === current) inFlightRebuild = null;
          });
          inFlightRebuild = current;
        }
        const outcome = await current;
        switch (outcome.kind) {
          case "closed":
            return new Response("Editor page closed", { status: 503, headers: NO_STORE });
          case "error":
            return Response.json(
              { ok: false, error: outcome.error },
              { status: 500, headers: NO_STORE },
            );
          case "ok":
            return Response.json(
              { ok: true, pendingSave: outcome.pendingSave },
              { headers: NO_STORE },
            );
        }
      },
      owner,
    );

    yield* server.socket<null>(
      "/_editor/code",
      {
        protocol: CODE_WS_PROTOCOL,
        maxQueuedMessages: 256,
        maxQueuedBytes: 4 * 1024 * 1024,
        // Errors and tree deltas quote project paths/code; require loopback Host + exact Origin + Bearer subprotocol.
        upgrade: (request) =>
          refuseEditorWsUpgrade(request, {
            origin: sessionOrigin,
            protocol: CODE_WS_PROTOCOL,
            token: session.token,
          }) ?? null,
        open(socket) {
          pages.add(socket);
          if (shown !== null) {
            socket.send(
              JSON.stringify({
                buildId: shown.buildId,
                clearError: told === null,
                ...(desktopBridge ? { desktop: true } : {}),
              }),
            );
          }
          socket.send(JSON.stringify({ refused }));
          // A page that loads now shows the last code that was built, and has to say why that is not the latest.
          if (told) socket.send(JSON.stringify(told));
        },
        close: (socket) => void pages.delete(socket),
      },
      owner,
    );
    if (desktopBridge) {
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          desktopBridge.subscribeMenuCommand((command) => {
            if (!closed) {
              send({ type: "desktopMenu", command });
            }
          }),
        ),
        (unsubscribe) => Effect.sync(unsubscribe),
      );
      yield* server.route(
        "/_editor/desktop/action",
        async (request) => {
          const refusedResponse = refusePostRequest(request, auth);
          if (refusedResponse) {
            refusedResponse.headers.set("Cache-Control", "no-store");
            return refusedResponse;
          }
          const parsed = await decodeStrictJsonBody(request, PageAction);
          if (Result.isFailure(parsed)) {
            parsed.failure.headers.set("Cache-Control", "no-store");
            return parsed.failure;
          }
          if (closed) {
            return new Response("Editor page closed", { status: 503, headers: NO_STORE });
          }
          desktopBridge.onPageAction(parsed.success);
          return Response.json({ ok: true }, { headers: NO_STORE });
        },
        owner,
      );
    }
    yield* server.route(
      "/",
      async (request) => {
        const hostRefusal = refuseNonLoopbackHost(request, sessionOrigin);
        if (hostRefusal) return hostRefusal;
        const headers = {
          ...NO_STORE,
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": csp.header,
          "X-Content-Type-Options": "nosniff",
          "Cross-Origin-Resource-Policy": "same-origin",
        };
        if (shown === null) {
          return new Response(failurePage(told?.error ?? "", csp.meta), { status: 500, headers });
        }
        const project = await currentProject();
        return new Response(editorPage(project.config.name, shown, csp.meta), { headers });
      },
      owner,
    );
    yield* mountFileRoutes({ session });
    yield* mountCodeRoutes({
      session,
      getLsp: () => lsp,
      saveReceipts,
      onTreeDelta: (treeChanges) => send({ treeChanges }),
    });
    yield* mountGitRoutes({ session });
    const resolvedSandboxOptions = yield* Effect.promise(() =>
      resolveProjectSandboxOptions(initialProject, sandboxServer),
    );
    yield* mountSandboxRoutes({
      session,
      ...(resolvedSandboxOptions !== undefined ? { serverOptions: resolvedSandboxOptions } : {}),
    });
    if (hasConfiguredServices(initialProject.config.services)) {
      const { mountServicesRoutes } = yield* Effect.promise(() => import("./servicesRoutes"));
      yield* mountServicesRoutes({ session });
    }
    yield* mountSourceRoutes({
      origin: sessionOrigin,
      token: session.token,
      code: (name) => code.get(name),
    });
    yield* server.route(
      "/code/*",
      (request, name) => {
        const hostRefusal = refuseNonLoopbackHost(request, sessionOrigin);
        if (hostRefusal) return hostRefusal;
        if (name.startsWith("monaco/")) {
          return serveMonacoAsset(name.slice("monaco/".length));
        }
        const file = code.get(name);
        return file
          ? new Response(file, {
              headers: {
                ...NO_STORE,
                "X-Content-Type-Options": "nosniff",
                "Cross-Origin-Resource-Policy": "same-origin",
              },
            })
          : new Response(`Not found: ${name}`, { status: 404 });
      },
      owner,
    );

    const authOnly = (request: Request): Response | null => refuseBearerRequest(request, auth);

    yield* server.route(
      "/api/content/vfx-bake",
      async (request) => {
        const refused = refusePostRequest(request, auth);
        if (refused) return refused;
        const parsed = await decodeStrictJsonBody(request, vfxBakeRequest);
        if (Result.isFailure(parsed)) return parsed.failure;
        const { root } = session.project;
        const { documents } = session;
        const input = parsed.success;
        const result = await runPromise(
          Effect.result(
            runVfxBake(root, input, {
              source: "session",
              snapshot: captureBuildInputs(
                root,
                Effect.tryPromise({
                  try: () => documents.snapshot(input.expectedRevision),
                  catch: (cause) => cause,
                }),
              ),
              verify: (revision) =>
                Effect.tryPromise({
                  try: () => documents.list(revision),
                  catch: (cause) => cause,
                }),
              publish: (publication) =>
                Effect.tryPromise({
                  try: (signal) => documents.publishBake(publication, signal),
                  catch: (cause) => cause,
                }),
            }),
          ),
          { signal: request.signal },
        );
        if (Result.isFailure(result))
          return new Response(String(result.failure), { status: 409, headers: NO_STORE });
        return Response.json(result.success, { headers: NO_STORE });
      },
      owner,
    );

    yield* server.route(
      "/api/content/play",
      async (request) => {
        const refused = refusePostRequest(request, auth);
        if (refused) return refused;
        const selection = await decodeStrictJsonBody(request, playSelection);
        if (Result.isFailure(selection)) return selection.failure;
        const result = await runPromise(
          Effect.result(captureEditorPlay(session, selection.success, loadedGame)),
          { signal: request.signal },
        );
        if (Result.isFailure(result)) {
          return new Response(String(result.failure), { status: 409, headers: NO_STORE });
        }
        return Response.json(result.success, { headers: NO_STORE });
      },
      owner,
    );
    yield* server.route(
      "/api/content/state",
      (request) => {
        const refusedResponse = authOnly(request);
        if (refusedResponse) return refusedResponse;
        const body: EditorContentStateResponse = {
          buildId: shown?.buildId ?? "",
          version: contentVersion,
          meta: contentState.meta,
          snapshot: contentState.snapshot,
        };
        return Response.json(body, { headers: NO_STORE });
      },
      owner,
    );
    yield* server.route(
      "/api/content/meta",
      (request) => {
        const refusedResponse = authOnly(request);
        if (refusedResponse) return refusedResponse;
        return Response.json(contentState.meta, { headers: NO_STORE });
      },
      owner,
    );
    yield* server.route(
      "/api/content/snapshot",
      (request) => {
        const refusedResponse = authOnly(request);
        if (refusedResponse) return refusedResponse;
        return Response.json(contentState.snapshot, { headers: NO_STORE });
      },
      owner,
    );
    yield* server.route(
      "/api/repair/state",
      (request) => {
        const refusedResponse = authOnly(request);
        if (refusedResponse) return refusedResponse;
        const state: DataRepairState = { active: false, reason: "", files: [] };
        return Response.json(state, { headers: NO_STORE });
      },
      owner,
    );

    followSaves();
    // The project's own files are watched before anything is read for the first page: what is saved from here on is
    // followed, and what was saved since the session loaded the code is found by the first build, which reads the
    // files again.
    yield* projectService.watch(({ paths, changes }) => {
      const hasChanges = paths.size > 0 || changes.length > 0;
      void inOrder(() => changed(paths, changes), { acquireTicket: hasChanges });
    }, owner);
    yield* Effect.promise(() => publishAssets(true));
    yield* Effect.promise(() => inOrder(() => build()));
    const initialError = (told as { readonly error: string | null } | null)?.error;
    onInitialBuild?.(
      shown !== null ? { ok: true } : { ok: false, error: initialError ?? "initial build failed" },
    );
    // Start watching `.takten/` after the initial build so the files created during startup are part of the
    // watcher's baseline and don't trigger spurious `.takten/tsconfig.*` reload events into the fresh LSP.
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        watchFolder(
          initialProject.root,
          (paths, fileChanges) => {
            const generated = new Set([...paths].filter(isEnginePath));
            if (generated.size === 0) return;
            const changes = fileChanges.filter((change) => isEnginePath(change.file));
            void inOrder(() => changed(generated, changes), { acquireTicket: true });
          },
          { includeDirs: [".takten"] },
        ),
      ),
      (stop) => Effect.sync(stop),
    );
    // This process and the page share the engine as it was when the tools started: a build says what has changed.
    // Projects below the engine's folder, this one too, are no code of the engine.
    for (const folder of ENGINE_FOLDERS.map((each) => realpathSync(each))) {
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          watchFolder(folder, (paths) => {
            const packages = enginePackageFolders();
            if (
              [...paths].some((path) => path === "" || isEngineSource(join(folder, path), packages))
            ) {
              void inOrder(() => build());
            }
          }),
        ),
        (stop) => Effect.sync(stop),
      );
    }
    // Start the project TypeScript 7 LSP once `.takten/` tsconfigs are generated.
    yield* mountLspRoutes({
      token: session.token,
      origin: sessionOrigin,
      session,
      saveReceipts,
      lspOptions: {
        referenceScanContext: contentState.referenceScanContext,
      },
      onReady: (controller) => {
        lsp = controller;
        lastRefScanCtxKey = JSON.stringify(contentState.referenceScanContext);
        onLspReady?.(controller);
      },
    });
    // Registered LAST so LIFO scope close stops scheduling new builds and drains `queue`
    // BEFORE watchers, LSP, and HTTP/WS routes tear down.
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        closed = true;
        stopFollowing();
        await queue;
      }),
    );
  });
