import { join } from "node:path";
import type { Problem, Project } from "@takten/tools-host";

import { toUrl } from "./assets";
import {
  buildIdOf,
  bundleCode,
  gameEntry,
  rotationQuery,
  scriptEvidence,
  type Bundle,
  type BundleOptions,
  type ReleaseInputs,
  type ScriptEvidence,
} from "./bundle";
import { buildMark } from "./output";
import type { PublishedAssets } from "./runtime/assetPaths";
import { GAME_SCRIPT } from "./runtime/start/web";
import { resolveWebFaviconHref, startScreenAssetInputs, webStart } from "./startScreen";

const START_SCRIPT = `<script type="module">\n`;

/** Bundles the script of the start screen, which is part of the page. */
export function bundleStart(
  project: Project,
  {
    dev = false,
    ...options
  }: Pick<BundleOptions, "buildId" | "sourceMaps" | "modules"> & { dev?: boolean } = {},
): Promise<Bundle> {
  return bundleCode(project, "web", webStart(project, dev), { ...options, splitting: false });
}

function gameFrame(project: Project) {
  const { targets, viewSize } = project.config;
  if (targets.web?.fit !== "contain") return { css: "", prompt: "" };
  const { width, height } = viewSize;
  const frame = `
      body { background: #000; }
      #game {
        position: absolute; inset: 0; margin: auto;
        max-width: calc(100vh * ${width} / ${height});
        max-width: calc(100dvh * ${width} / ${height});
        max-height: calc(100vw * ${height} / ${width});
      }`;
  const query = rotationQuery(project);
  if (!query) return { css: frame, prompt: "" };
  const landscape = width > height;
  return {
    css: `${frame}
      #rotate { display: none; }
      @media ${query} {
        #game { visibility: hidden; }
        #rotate:not([hidden]) {
          display: flex; flex-direction: column; align-items: center; justify-content: center;
          height: 100%; gap: 24px; color: #eef4fb; font: 600 17px system-ui, sans-serif;
        }
        #rotate::before {
          content: ""; width: ${landscape ? 56 : 28}px; height: ${landscape ? 28 : 56}px;
          border: 3px solid currentColor; border-radius: 8px;
          background: radial-gradient(circle at ${landscape ? "12% 50%" : "50% 12%"}, currentColor 1.5px, transparent 2px);
        }
      }`,
    prompt: `
    <div id="rotate" role="status"${targets.web.minimumViewport ? " hidden" : ""}></div>
    <script>
      document.getElementById("rotate").textContent = /^zh/i.test(navigator.language)
        ? "${landscape ? "请横屏游玩" : "请竖屏游玩"}"
        : "Rotate to ${landscape ? "landscape" : "portrait"} to play";
    </script>`,
  };
}

/** `start` is what `bundleStart` made. */
export async function webPage(
  project: Project,
  scriptUrl: string,
  start: Bundle,
  head = "",
): Promise<string> {
  // The only way for a script to end early.
  const startCode = (await start.entry.text()).replaceAll(/<\/(?=script)/gi, "<\\/");
  const faviconHref = resolveWebFaviconHref(project);
  const frame = gameFrame(project);
  // Browsers can fetch a script with src before the inline startup module runs.
  const source = project.config.targets.web?.minimumViewport ? "data-src" : "src";
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <meta name="theme-color" content="${project.config.startScreen.background}" />
    <meta name="generator" content="${buildMark("web")}" />
    <link rel="icon" href="${faviconHref}" />
    <title>${Bun.escapeHTML(project.config.name)}</title>
    <style>
      html, body, #game { width: 100%; height: 100%; margin: 0; overflow: hidden; background: ${project.config.startScreen.background}; }${frame.css}
    </style>
    ${head}
  </head>
  <body>
    <div id="game"></div>${frame.prompt}
    ${START_SCRIPT}${startCode}</script>
    <script type="module" ${source}="${Bun.escapeHTML(scriptUrl)}" id="${GAME_SCRIPT}"></script>
  </body>
</html>
`;
}

/** The source map of a page, from that of the start script in it. */
async function pageMap(page: string, start: Bundle): Promise<string> {
  const map = start.sourceMaps.get(start.entry.path);
  if (!map) throw new Error("[build] the start screen was bundled without a source map");
  const [before = ""] = page.split(START_SCRIPT);
  const lines = `${before}${START_SCRIPT}`.split("\n").length - 1;
  const { mappings, ...rest } = JSON.parse(await map.text()) as { mappings: string };
  return JSON.stringify({ ...rest, mappings: ";".repeat(lines) + mappings });
}

/** Encodes the file names, which are paths so far. */
export function withUrls({ files, ...rest }: PublishedAssets): PublishedAssets {
  return {
    ...rest,
    files: Object.fromEntries(Object.entries(files).map(([path, file]) => [path, toUrl(file)])),
  };
}

/** Merges two bundle import maps without mutating either input. */
export function mergeBundleImports(a: Bundle["imports"], b: Bundle["imports"]): Bundle["imports"] {
  const out = new Map<string, Map<string, string>>();
  for (const [importer, specs] of a) out.set(importer, new Map(specs));
  for (const [importer, specs] of b) {
    const target = out.get(importer) ?? new Map<string, string>();
    for (const [spec, resolved] of specs) target.set(spec, resolved);
    out.set(importer, target);
  }
  return out;
}

/** The code of a release. */
export interface PackagedCode {
  /** Absolute paths of the source files in it. */
  readonly modules: readonly string[];
  /** Absolute paths of all inputs read while bundling every entry script (even if tree-shaken). */
  readonly inputs: readonly string[];
  /** Combined per-file resolved import map across every entry script. */
  readonly imports: Bundle["imports"];
  readonly warnings: readonly Problem[];
  /** `import.meta.env.BUILD_ID` of the game. */
  readonly buildId: string;
  /** Output path of each script, and of the page with one, to its source map. They are not part of the output. */
  readonly sourceMaps: Readonly<Record<string, string>>;
  readonly scripts?: ReadonlyMap<string, ScriptEvidence>;
}

/** A static folder. Every URL is relative, so it can be hosted below any path. */
export async function packageWeb(
  project: Project,
  dir: string,
  assets: PublishedAssets,
  renderer: ReleaseInputs,
  batchModules?: ReadonlyMap<string, string>,
  workerId?: string,
): Promise<PackagedCode> {
  const source = gameEntry(project, "web", withUrls(assets));
  const buildId = await buildIdOf(
    project,
    "web",
    [source, webStart(project)],
    renderer,
    batchModules,
    workerId,
  );
  const options = {
    buildId,
    sourceMaps: true,
    ...renderer,
    ...(batchModules !== undefined && { modules: batchModules }),
  };
  const bundle = await bundleCode(project, "web", source, options);
  const { entry, files, modules, inputs, imports, sourceMaps: maps, warnings } = bundle;
  const scripts = new Map<string, ScriptEvidence>();
  const sourceMaps: Record<string, string> = {};
  for (const file of files) {
    const path = join("code", file.path).replaceAll("\\", "/");
    await Bun.write(join(dir, path), file);
    scripts.set(path, scriptEvidence(project, bundle, [file.path]));
    const map = maps.get(file.path);
    if (!map) throw new Error(`[build] ${path} was bundled without a source map`);
    sourceMaps[path] = await map.text();
  }
  const start = await bundleStart(project, {
    buildId,
    sourceMaps: true,
    ...(batchModules !== undefined && { modules: batchModules }),
  });
  const page = await webPage(project, `./${join("code", entry.path)}`, start);
  await Bun.write(join(dir, "index.html"), page);
  sourceMaps["index.html"] = await pageMap(page, start);
  scripts.set("index.html", scriptEvidence(project, start, [start.entry.path]));
  return {
    scripts,
    modules: [...new Set([...modules, ...start.modules])],
    inputs: [...new Set([...inputs, ...start.inputs, ...startScreenAssetInputs(project)])],
    imports: mergeBundleImports(imports, start.imports),
    warnings: [...warnings, ...start.warnings],
    buildId,
    sourceMaps,
  };
}
