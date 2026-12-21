import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { ProblemError, type Project, type Target } from "@takten/tools-host";

/**
 * Resolves and validates a configured `server.*` entry path (`entry`, `apiEntry`, `gameEntry`, or
 * `workerEntry`), ensuring it exists as a regular file and its canonical `realpathSync` stays
 * strictly inside `project.root`.
 */
export function resolveContainedServerEntry(
  project: Project,
  field: string,
  relEntry: string,
  target?: Target,
): string {
  const targetField = target !== undefined ? { target } : {};
  const normalized = relEntry.replaceAll("\\", "/");
  const absEntry = resolve(project.root, normalized);
  const rel = relative(project.root, absEntry);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new ProblemError(`[build] server entry resolves outside project root: ${relEntry}`, [
      {
        severity: "error",
        code: "project",
        ...targetField,
        file: "takten.json",
        path: `/server/${field}`,
        message: `server.${field} resolves outside the project root`,
      },
    ]);
  }
  if (!existsSync(absEntry)) {
    throw new ProblemError(`[build] server entry not found: ${relEntry}`, [
      {
        severity: "error",
        code: "project",
        ...targetField,
        file: relEntry,
        message: `server entry does not exist: ${relEntry}`,
      },
    ]);
  }
  const rootReal = realpathSync(project.root);
  const realEntry = realpathSync(absEntry);
  if (!realEntry.startsWith(`${rootReal}${sep}`)) {
    throw new ProblemError(`[build] server entry resolves outside project root: ${relEntry}`, [
      {
        severity: "error",
        code: "project",
        ...targetField,
        file: "takten.json",
        path: `/server/${field}`,
        message: `server.${field} resolves outside the project root`,
      },
    ]);
  }
  if (!statSync(realEntry).isFile()) {
    throw new ProblemError(`[build] server entry is not a file: ${relEntry}`, [
      {
        severity: "error",
        code: "project",
        ...targetField,
        file: relEntry,
        message: `server.${field} must point to a file`,
      },
    ]);
  }
  return realEntry;
}
