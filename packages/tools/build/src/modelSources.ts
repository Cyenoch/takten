import { join, relative } from "node:path";
import { motionKind, type MotionDocument } from "@takten/animation/motion";
import { parseData } from "@takten/commands";
import { DocumentError } from "@takten/scene";
import type { Project } from "@takten/tools-host";
import { isInsideAnyDir, overrideExcludedDirs } from "./overrides";
import { listProjectFiles } from "./projectFiles";

export const hasModelTools = (project: Project) =>
  project.config.plugins.some(({ use }) => use === "@takten/media/models");

export function indexMotions(
  motions: ReadonlyMap<string, MotionDocument>,
  folder: string,
  sources: ReadonlyMap<string, string>,
) {
  const owners = new Map<string, { file: string; motion: MotionDocument }>();
  for (const [file, motion] of motions) {
    const { model } = motion;
    const other = owners.get(model);
    const error = (message: string) =>
      new DocumentError({ issues: [{ file, path: "/model", message }] });
    if (file.startsWith(folder)) throw error("Store motion documents outside the assets folder");
    if (other) throw error(`${model} already has an action document at ${other.file}`);
    if (!sources.has(model)) throw error(`Missing model ${model}`);
    owners.set(model, { file, motion });
  }
  return owners;
}

/** Direct importer calls before a document build need the same motion ownership checks. */
export async function diskMotions(project: Project, sources: ReadonlyMap<string, string>) {
  const folder = relative(project.root, project.assetsDir).replaceAll("\\", "/") + "/";
  const motions = new Map<string, MotionDocument>();
  const overrides = overrideExcludedDirs(project);
  for (const file of listProjectFiles(project.root, /\.motion3d\.json$/)) {
    const path = join(project.root, file);
    if (isInsideAnyDir(path, overrides)) continue;
    motions.set(file, parseData(motionKind, await Bun.file(path).text(), file) as MotionDocument);
  }
  return indexMotions(motions, folder, sources);
}
