import { readdirSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { formatProblem, ProblemError, type Problem } from "@takten/tools-host";

/** Only the shared API can be a project server dependency. */
export function isAdminOnlyPath(path: string): boolean {
  return path.startsWith("admin/") && path !== "admin/api" && !path.startsWith("admin/api/");
}

/** Project files matching `suffix`, excluding links, generated files, and unreadable child directories. */
export function listProjectFiles(
  root: string,
  suffix = /\.(?:json|csv|scene|prefab|messages)$/,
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
      if (entry.name.startsWith(".") && (!capture || entry.isDirectory())) continue;
      const path = folder + entry.name;
      if (isAdminOnlyPath(path)) continue;
      if (entry.isDirectory()) {
        if (path === "admin") {
          if (capture) visit("admin/");
          continue;
        }
        if (path === "releases" || entry.name === "node_modules" || entry.name === "dist") continue;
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
