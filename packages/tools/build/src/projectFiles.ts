import { readdirSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { formatProblem, ProblemError, type Problem } from "@takten/tools-host";

export const isAnimationAsset = (file: string) =>
  /\.(?:(?:clip|machine|skin|skinset)\.json|voxel|glb)$/i.test(file);

function skipsDirectory(name: string): boolean {
  return name.startsWith(".") || name === "node_modules" || name === "dist";
}

function isAdminApi(path: string): boolean {
  return path === "admin/api" || path.startsWith("admin/api/");
}

export function isAdminOnlyPath(path: string): boolean {
  return path.startsWith("admin/") && !isAdminApi(path);
}

/** Bun can place API dependencies in either the package or the workspace. */
export function isAdminDependency(path: string): boolean {
  return path.startsWith("admin/node_modules/") || path.startsWith("admin/api/node_modules/");
}

/** Project scans skip generated and installed directories even under the shared API. */
export function isSharedAdminSource(path: string): boolean {
  return isAdminApi(path) && !path.split("/").slice(2, -1).some(skipsDirectory);
}

/** Project files matching `suffix`, excluding links, generated files, and unreadable child directories. */
export function listProjectFiles(
  root: string,
  suffix = /\.(?:json|csv|scene|prefab|messages|voxel)$/,
  onUnreadable: (problems: readonly Problem[]) => void = failUnreadable,
  capture?: { onDirectory(path: string): void },
): string[] {
  const files: string[] = [];
  const problems: Problem[] = [];
  const visit = (folder: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(join(root, folder), { withFileTypes: true });
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (folder === "" || (code !== "EACCES" && code !== "EPERM")) throw error;
      problems.push({
        severity: "error",
        code: "project",
        file: folder.slice(0, -1),
        message: `Cannot read directory (${code})`,
      });
      return;
    }
    for (const entry of entries) {
      if (!capture && entry.name.startsWith(".")) continue;
      const path = folder + entry.name;
      if (isAdminOnlyPath(path)) continue;
      if (entry.isDirectory()) {
        if (path === "admin") {
          if (capture) visit("admin/");
          continue;
        }
        if (path === "releases" || skipsDirectory(entry.name)) continue;
        capture?.onDirectory(path);
        visit(`${path}/`);
      } else if (entry.isFile() && suffix.test(path)) {
        files.push(path);
      }
    }
  };
  visit("");
  if (problems.length) onUnreadable(problems.sort((a, b) => (a.file! < b.file! ? -1 : 1)));
  return files.sort();
}

function failUnreadable(problems: readonly Problem[]): never {
  throw new ProblemError(problems.map(formatProblem).join("\n"), problems);
}
