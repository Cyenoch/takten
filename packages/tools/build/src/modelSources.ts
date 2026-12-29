import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { motionKind, type MotionDocument } from "@takten/animation/motion";
import { parseData } from "@takten/commands";
import { DocumentError } from "@takten/scene";
import type { Project } from "@takten/tools-host";
import { listDocumentInputs } from "./overrides";
import { listProjectFiles } from "./projectFiles";

export const hasModelTools = (project: Project) =>
  project.config.plugins.some(({ use }) => use === "@takten/media/models");

/** A generated level may reference only a rigid model in this target's asset scan. */
export function levelSourceReader(
  sources: ReadonlyMap<string, string>,
  motions: ReadonlyMap<string, unknown>,
  read: (file: string) => Promise<Uint8Array>,
) {
  return (path: string) => {
    const file = sources.get(path);
    if (!file) throw new Error(`source: missing model "${path}"`);
    if (motions.has(path)) throw new Error(`source: "${path}" has an action document`);
    return read(file);
  };
}

export const hasCollisionTools = (project: Project) =>
  project.config.plugins.some(({ use }) => use === "@takten/media/collision");

/** Recipe paths are project-relative. Only follow regular files found by the project scan. */
export function collisionInputs(project: Project): Set<string> {
  const inputs = new Set<string>();
  if (!hasCollisionTools(project)) return inputs;
  const files = new Set(listProjectFiles(project.root, /.*/));
  for (const file of files) {
    if (!file.endsWith(".collision.json")) continue;
    inputs.add(file);
    const text = readFileSync(join(project.root, file), "utf8");
    try {
      const recipe = JSON.parse(text);
      if (files.has(recipe?.source)) inputs.add(recipe.source);
    } catch (error) {
      // A malformed edit still invalidates the prior manifest. The compiler reports its location.
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return inputs;
}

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
  for (const file of listDocumentInputs(project, /\.motion3d\.json$/)) {
    const path = join(project.root, file);
    motions.set(file, parseData(motionKind, await Bun.file(path).text(), file) as MotionDocument);
  }
  return indexMotions(motions, folder, sources);
}
