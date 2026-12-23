import { dirname, posix, relative } from "node:path";
import type { Project } from "@takten/tools-host";
import { compareKeys, SHADER_EXTENSION } from "./types";

/** Relative directory paths checked for project unified shaders (`src/shaders`, `<entryDir>/shaders`, `<assets>/shaders`). */
export function shaderSourceRoots(project: Project): readonly string[] {
  const roots = new Set<string>(["src/shaders"]);
  const assetsRel = relative(project.root, project.assetsDir).replaceAll("\\", "/");
  if (assetsRel && !assetsRel.startsWith("..") && assetsRel !== ".") {
    roots.add(posix.normalize(`${assetsRel}/shaders`));
  } else if (project.config.assets) {
    roots.add(posix.normalize(`${project.config.assets}/shaders`));
  }
  const entryDir = relative(project.root, dirname(project.entry)).replaceAll("\\", "/");
  if (entryDir && !entryDir.startsWith("..") && entryDir !== ".") {
    roots.add(posix.normalize(`${entryDir}/shaders`));
  }
  return [...roots].sort(compareKeys);
}

/** True when `relFile` is a project-relative `.shader.wgsl` path under one of the managed shader roots. */
export function isManagedShaderFile(project: Project, relFile: string): boolean {
  const normalized = posix.normalize(relFile.replaceAll("\\", "/"));
  if (!normalized.endsWith(SHADER_EXTENSION)) return false;
  return shaderSourceRoots(project).some((root) => normalized.startsWith(`${root}/`));
}
