import { realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { loadDocuments } from "@takten/scene";
import { configFile, problemFile, type Project } from "@takten/tools-host";

import { scanAssets } from "./assets";
import { loadAuthoring } from "./authoring";
import { listProjectFiles } from "./projectFiles";
import {
  compileDocuments,
  compileSceneData,
  type CompiledDocuments,
  type ExtraRunContent,
  type TextFiles,
} from "./sceneCompiler";

const filesIn = (project: Project, dir: string, paths: readonly string[]): TextFiles => ({
  folder: dir === project.root ? "" : `${problemFile(project, dir)}/`,
  paths,
  readText: (path) => Bun.file(join(dir, path)).text(),
});

/** Server bundles need authored data, independent of client asset preparation. */
export async function compileServerDocuments(
  project: Project,
  modules: ReadonlyMap<string, string>,
) {
  const paths = listProjectFiles(project.root, /\.(?:scene|prefab)$/);
  const { registry } = await loadAuthoring(project, modules);
  const { documents } = await loadDocuments(filesIn(project, project.root, paths), registry, paths);
  return compileSceneData(documents, registry);
}

/** Compiles all scenes, prefabs, animations, and managed data files as they are on disk now. */
export async function compileScenes(
  project: Project,
  extraContent: ExtraRunContent = {},
  modules?: ReadonlyMap<string, string>,
): Promise<CompiledDocuments & { readonly authoringSources: readonly string[] }> {
  const paths = listProjectFiles(project.root);
  const { startScene } = project.config;
  if (typeof startScene === "string" && !paths.includes(startScene)) {
    throw new Error(
      `[build] ${configFile(project.root)}: "startScene" is ${startScene}, but ${join(project.root, startScene)} does not exist`,
    );
  }
  const authoring = await loadAuthoring(project, modules);
  const documents = await compileDocuments(
    authoring,
    filesIn(project, project.root, paths),
    filesIn(
      project,
      project.assetsDir,
      scanAssets(project).map((asset) => asset.path),
    ),
    extraContent,
  );
  const root = realpathSync(project.root);
  const authoringSources = authoring.sources
    .map((path) => relative(root, path).replaceAll("\\", "/"))
    .filter((path) => path.startsWith("src/"));
  return { ...documents, authoringSources };
}
