import { readdirSync, type Dirent } from "node:fs";
import { isAbsolute, join } from "node:path";
import { formatProblem, ProblemError, type Problem } from "@takten/tools-host";

export const isEffectAsset = (file: string) =>
  /\.(?:vfx|vfxlib|particle|curve|gradient)\.json$/.test(file);

export const isAnimationAsset = (file: string) =>
  isEffectAsset(file) ||
  /\.(?:(?:clip|machine|skin|skinset|timeline)\.json|voxel|glb|lod)$/i.test(file);

function skipsDirectory(name: string): boolean {
  return name.startsWith(".") || name === "node_modules" || name === "dist";
}

/** Authoring can import project code and data from siblings of src. Exclude generated and installed files. */
export function isProjectInput(file: string): boolean {
  return (
    !isAbsolute(file) &&
    !file.includes("\\") &&
    file.split("/").every((part) => part.length > 0 && !skipsDirectory(part))
  );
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
  suffix = /\.(?:json|csv|scene|prefab|messages|voxel|lod)$/,
  onUnreadable: (problems: readonly Problem[]) => void = failUnreadable,
  capture?: {
    onDirectory(path: string): void;
    inputDirectories?: readonly string[];
  },
): string[] {
  const files: string[] = [];
  const problems: Problem[] = [];
  const inputs = capture?.inputDirectories ?? [];
  const visit = (folder: string, scope: "project" | "ancestor" | "input" = "project") => {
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
        if (path === "releases" || path === "node_modules" || path === ".takten" || path === ".git")
          continue;
        // Importers scan non-hidden descendants, even a folder named dist.
        const declared = inputs.includes(path);
        const skipped = scope === "input" ? entry.name.startsWith(".") : skipsDirectory(entry.name);
        if (!declared && (scope === "ancestor" || skipped)) {
          if (inputs.some((dir) => dir.startsWith(path + "/"))) visit(path + "/", "ancestor");
          continue;
        }
        capture?.onDirectory(path);
        visit(`${path}/`, declared ? "input" : scope);
      } else if (scope !== "ancestor" && entry.isFile() && suffix.test(path)) {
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
