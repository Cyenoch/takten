import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join } from "node:path";

export interface MonacoBundleAssets {
  readonly version: string;
  readonly files: ReadonlyMap<string, Blob>;
  readonly buildCount: number;
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".map": "application/json; charset=utf-8",
};

const req = createRequire(import.meta.url);

function resolveMonacoRoot(): { readonly root: string; readonly version: string } {
  const pkgPath = req.resolve("monaco-editor/package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { readonly version?: string };
  return {
    root: dirname(pkgPath),
    version: typeof pkg.version === "string" ? pkg.version : "0.58.0",
  };
}

/**
 * Generates the curated Monaco ESM entry module.
 *
 * Strictly excludes `monaco-editor/esm/vs/language/typescript/*`, `languages/features/typescript/*`,
 * and `ts.worker` so the browser runs 0 TypeScript workers; all TS/JS intelligence flows through the
 * backend singleton `ProjectLsp`.
 */
export function buildMonacoEntrySource(monacoEsmRoot: string): string {
  const p = (rel: string) => JSON.stringify(join(monacoEsmRoot, rel));
  return [
    // Eagerly evaluate all standalone editor contributions & singleton services before first editor.create()
    // so lazy jsonMode workerManager imports never register delayed singletons after StandaloneServices freezes.
    `import ${p("vs/internal/common/workers.js")};`,
    // Core editor widget & commands
    `import ${p("vs/editor/browser/coreCommands.js")};`,
    `import ${p("vs/editor/browser/widget/codeEditor/codeEditorWidget.js")};`,
    `import ${p("vs/editor/browser/widget/diffEditor/diffEditor.contribution.js")};`,
    `import ${p("vs/editor/common/standaloneStrings.js")};`,
    // Curated essential contributions
    `import ${p("vs/editor/contrib/bracketMatching/browser/bracketMatching.js")};`,
    `import ${p("vs/editor/contrib/clipboard/browser/clipboard.js")};`,
    `import ${p("vs/editor/contrib/codelens/browser/codelensController.js")};`,
    `import ${p("vs/editor/contrib/comment/browser/comment.js")};`,
    `import ${p("vs/editor/contrib/contextmenu/browser/contextmenu.js")};`,
    `import ${p("vs/editor/contrib/documentSymbols/browser/documentSymbols.js")};`,
    `import ${p("vs/editor/contrib/find/browser/findController.js")};`,
    `import ${p("vs/editor/contrib/folding/browser/folding.js")};`,
    `import ${p("vs/editor/contrib/format/browser/formatActions.js")};`,
    `import ${p("vs/editor/contrib/gotoError/browser/gotoError.js")};`,
    `import ${p("vs/editor/contrib/gotoSymbol/browser/goToCommands.js")};`,
    `import ${p("vs/editor/contrib/gotoSymbol/browser/link/goToDefinitionAtPosition.js")};`,
    `import ${p("vs/editor/contrib/hover/browser/hoverContribution.js")};`,
    `import ${p("vs/editor/contrib/indentation/browser/indentation.js")};`,
    `import ${p("vs/editor/contrib/lineSelection/browser/lineSelection.js")};`,
    `import ${p("vs/editor/contrib/linesOperations/browser/linesOperations.js")};`,
    `import ${p("vs/editor/contrib/links/browser/links.js")};`,
    `import ${p("vs/editor/contrib/multicursor/browser/multicursor.js")};`,
    `import ${p("vs/editor/contrib/parameterHints/browser/parameterHints.js")};`,
    `import ${p("vs/editor/contrib/readOnlyMessage/browser/contribution.js")};`,
    `import ${p("vs/editor/contrib/rename/browser/rename.js")};`,
    `import ${p("vs/editor/contrib/smartSelect/browser/smartSelect.js")};`,
    `import ${p("vs/editor/contrib/snippet/browser/snippetController2.js")};`,
    `import ${p("vs/editor/contrib/suggest/browser/suggestController.js")};`,
    `import ${p("vs/editor/contrib/wordHighlighter/browser/wordHighlighter.js")};`,
    `import ${p("vs/editor/contrib/wordOperations/browser/wordOperations.js")};`,
    `import ${p("vs/editor/standalone/browser/quickAccess/standaloneGotoLineQuickAccess.js")};`,
    `import ${p("vs/editor/standalone/browser/quickAccess/standaloneGotoSymbolQuickAccess.js")};`,
    `import ${p("vs/editor/standalone/browser/referenceSearch/standaloneReferenceSearch.js")};`,
    // Codicon styles
    `import ${p("vs/base/browser/ui/codicons/codicon/codicon.css")};`,
    `import ${p("vs/base/browser/ui/codicons/codicon/codicon-modifiers.css")};`,
    // Syntax-only basic language highlighters (ZERO TS/JS worker!)
    `import ${p("vs/languages/definitions/typescript/register.js")};`,
    `import ${p("vs/languages/definitions/javascript/register.js")};`,
    `import ${p("vs/languages/definitions/markdown/register.js")};`,
    `import ${p("vs/languages/definitions/css/register.js")};`,
    `import ${p("vs/languages/definitions/html/register.js")};`,
    // Lightweight JSON mode + schema validation contribution
    `export { jsonDefaults } from ${p("vs/language/json/monaco.contribution.js")};`,
    `export * from ${p("vs/editor/editor.api.js")};`,
  ].join("\n");
}

const cachedByVersion = new Map<string, Promise<MonacoBundleAssets>>();
let totalBuilds = 0;

/** Returns the count of actual Monaco bundle builds executed in this process (for cache-hit tests). */
export function monacoBundleBuildCount(): number {
  return totalBuilds;
}

/**
 * Bundles the curated Monaco runtime (`monaco.js`, `monaco.css`, fonts) and lightweight workers
 * (`editor.worker.js`, `json.worker.js`) once per installed Monaco version and caches them in memory.
 */
export function getMonacoBundle(): Promise<MonacoBundleAssets> {
  const { root, version } = resolveMonacoRoot();
  const existing = cachedByVersion.get(version);
  if (existing) return existing;

  const building = (async (): Promise<MonacoBundleAssets> => {
    const esmRoot = join(root, "esm");
    const entryPath = join(esmRoot, "__takten_monaco_entry__.js");
    const entrySource = buildMonacoEntrySource(esmRoot);

    const [mainBuild, editorWorkerBuild, jsonWorkerBuild] = await Promise.all([
      Bun.build({
        entrypoints: [entryPath],
        files: { [entryPath]: entrySource },
        target: "browser",
        format: "esm",
        minify: true,
        splitting: false,
        publicPath: "/code/monaco/",
        naming: {
          entry: "monaco.[ext]",
          asset: "[name]-[hash].[ext]",
        },
        throw: false,
      }),
      Bun.build({
        entrypoints: [join(esmRoot, "vs/editor/editor.worker.js")],
        target: "browser",
        format: "iife",
        minify: true,
        splitting: false,
        naming: { entry: "editor.worker.[ext]" },
        throw: false,
      }),
      Bun.build({
        entrypoints: [join(esmRoot, "vs/language/json/json.worker.js")],
        target: "browser",
        format: "iife",
        minify: true,
        splitting: false,
        naming: { entry: "json.worker.[ext]" },
        throw: false,
      }),
    ]);

    for (const [label, res] of [
      ["monaco.js", mainBuild],
      ["editor.worker.js", editorWorkerBuild],
      ["json.worker.js", jsonWorkerBuild],
    ] as const) {
      if (!res.success) {
        const logs = res.logs.map((l) => l.message).join("\n");
        throw new Error(`[monaco-bundle] failed to build ${label}: ${logs}`);
      }
    }

    const files = new Map<string, Blob>();
    const addOutputs = (outputs: readonly Bun.BuildArtifact[], fallbackName?: string) => {
      for (const out of outputs) {
        const clean = out.path.replace(/^\.\//, "");
        const name = clean === "" && fallbackName ? fallbackName : clean;
        const mime =
          MIME_TYPES[extname(name).toLowerCase()] ?? out.type ?? "application/octet-stream";
        files.set(name, new Blob([out], { type: mime }));
      }
    };
    addOutputs(mainBuild.outputs, "monaco.js");
    addOutputs(editorWorkerBuild.outputs, "editor.worker.js");
    addOutputs(jsonWorkerBuild.outputs, "json.worker.js");

    // Ensure monaco.css exists even if Bun named it after the entry file.
    if (!files.has("monaco.css")) {
      const cssEntry = [...files.entries()].find(([k]) => k.endsWith(".css"));
      if (cssEntry) {
        files.set("monaco.css", cssEntry[1]);
      } else {
        const fallbackCss = join(esmRoot, "vs/base/browser/ui/codicons/codicon/codicon.css");
        const content = existsSync(fallbackCss) ? readFileSync(fallbackCss) : "";
        files.set("monaco.css", new Blob([content], { type: "text/css; charset=utf-8" }));
      }
    }

    totalBuilds += 1;
    return { version, files, buildCount: totalBuilds };
  })();

  cachedByVersion.set(version, building);
  building.catch(() => {
    if (cachedByVersion.get(version) === building) {
      cachedByVersion.delete(version);
    }
  });
  return building;
}

/** Serves a `/code/monaco/*` artifact lazily from the version-keyed in-memory Monaco bundle cache. */
export async function serveMonacoAsset(assetName: string): Promise<Response> {
  const clean = assetName.replace(/^\/+/, "");
  if (clean === "" || clean.includes("..") || clean.includes("\\")) {
    return new Response("Invalid asset path", { status: 400 });
  }
  const bundle = await getMonacoBundle();
  const file = bundle.files.get(clean);
  if (!file) {
    return new Response(`Monaco asset not found: ${clean}`, { status: 404 });
  }
  return new Response(file, {
    headers: {
      "Content-Type":
        file.type || MIME_TYPES[extname(clean).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "public, max-age=3600",
    },
  });
}

/** Bun build plugin keeping `/code/monaco/*` dynamic imports external so main editor hot reloads never rebundle Monaco. */
export const externalMonacoPlugin: Bun.BunPlugin = {
  name: "external-monaco",
  setup(build) {
    build.onResolve({ filter: /^\/code\/monaco\// }, (args) => ({
      path: args.path,
      external: true,
    }));
  },
};
