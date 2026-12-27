import { realpathSync } from "node:fs";
import { platformOf, problemFile, type Project, type Target } from "@takten/tools-host";

import type { AssetsServiceShape } from "./assets";
import type { RendererModules } from "./bundle";
import { configureGame, formatPlace, type CodePlace, type ConfiguredGame } from "./configuredGame";
import { looseFiles } from "./headless";
import type { CompiledDocuments } from "./sceneCompiler";

/** Scene transforms can run independently of the renderer and its assets. */
export function rendererModules(configured: ConfiguredGame): Required<RendererModules> {
  return {
    transform3D: configured.transform3D === true,
    graphics3D: configured.graphics3D === true,
    webGPU: configured.pixiRender.some(({ backend }) => backend === "webgpu"),
    ssr: configured.pixiRender.some(({ ssr }) => ssr === true),
    fxaa: configured.pixiRender.some(({ aa }) => aa === "fxaa" || aa === "auto"),
    smaa: configured.pixiRender.some(({ aa }) => aa === "smaa" || aa === "auto"),
  };
}

/** Use the browser's actual platform overrides and development defines for Play and dev. */
export async function devRenderer(
  project: Project,
  assets: AssetsServiceShape,
  files: ReadonlyMap<string, Uint8Array>,
  modules?: ReadonlyMap<string, string>,
  {
    signal,
    documents,
    onConfigurationFailure,
  }: {
    signal?: AbortSignal;
    documents?: Partial<Pick<CompiledDocuments, "geometry3D" | "navigation3D" | "models">>;
    /** An editor can still open the workbench to repair an invalid game. */
    onConfigurationFailure?: (message: string) => void;
  } = {},
): Promise<RendererModules & { modelLayers: boolean }> {
  const configured = await configureGame(
    project,
    "web",
    (bundle) => looseFiles({ assets }, project, bundle),
    modules,
    signal,
    documents,
    files,
  );
  if (configured.failure) {
    const failure = configured.failure;
    const message = `[build] ${formatPlace(failure)}: ${failure.message}`;
    if (!onConfigurationFailure) throw new Error(message);
    onConfigurationFailure(message);
  }
  // A game can consume a model clip through its animator without rendering a 3D view.
  return {
    ...rendererModules(configured),
    modelLayers: !!(
      configured.graphics3D ||
      (configured.animation && documents?.models?.animations.size)
    ),
  };
}

export interface RenderChoice {
  /** The `pixiRender` call that asks for WebGPU. Undefined: the game draws with WebGL2 or without a GPU. */
  readonly webGPU: CodePlace | undefined;
  /** A file that says "webgpu" although no `pixiRender` call asked for it here. */
  readonly unused: string | undefined;
  /** What `defineShader` was given without `wgsl` while the game was loaded and configured. */
  readonly withoutWgsl: readonly (CodePlace & { readonly name: string })[];
}

const PROJECT_CODE = /\.(?:ts|tsx|js|mjs|json)$/;

const loaderOf = (path: string) => (path.endsWith("x") ? "tsx" : "ts");

function ownCode(project: Project): (path: string) => boolean {
  // Bun names files by their real path.
  const own = `${realpathSync(project.root)}/`;
  return (path) =>
    PROJECT_CODE.test(path) &&
    path.startsWith(own) &&
    !/\/(?:node_modules|\.takten)\//.test(path.slice(own.length - 1));
}

/** A file of the project's code that says "webgpu" once `import.meta.env.PLATFORM` is `target`. */
async function mentionOfWebGPU(
  project: Project,
  target: Target,
  inputs: readonly string[],
): Promise<string | undefined> {
  const define = { "import.meta.env.PLATFORM": JSON.stringify(platformOf(target)) };
  const isOwn = ownCode(project);
  for (const path of inputs.filter(isOwn)) {
    const text = await Bun.file(path).text();
    if (!text.includes("webgpu")) continue;
    if (path.endsWith(".json")) {
      // A whole value, and no name of one.
      if (/"webgpu"(?!\s*:)/.test(text)) return problemFile(project, path);
      continue;
    }
    // Drops comments, and what is for other platforms.
    const transpiler = new Bun.Transpiler({
      loader: loaderOf(path),
      define,
      minifyWhitespace: true,
    });
    if (/(["'`])webgpu\1/.test(transpiler.transformSync(text))) return problemFile(project, path);
  }
  return undefined;
}

/**
 * Finds out what the game draws with on `target`. `inputs` are the files of its code there. Fails if it asks `pixiRender`
 * for different backends.
 */
export async function renderChoice(
  project: Project,
  target: Target,
  inputs: readonly string[],
  { pixiRender, defineShader }: ConfiguredGame,
): Promise<RenderChoice> {
  const [first, ...others] = pixiRender;
  const other = first && others.find(({ backend }) => backend !== first.backend);
  if (first && other) {
    throw new Error(
      `[build] pixiRender() is given backend "${first.backend}" at ${formatPlace(first)} and "${other.backend}" at ${formatPlace(other)} for ${target}; give one`,
    );
  }
  const webGPU = first?.backend === "webgpu" ? first : undefined;
  return {
    webGPU,
    unused: webGPU ? undefined : await mentionOfWebGPU(project, target, inputs),
    withoutWgsl: defineShader.filter(({ hasWgsl }) => !hasWgsl),
  };
}
