import { join, resolve } from "node:path";

import { temporaryFolder } from "./tempDir";
import { problemFile, type Problem } from "./problems";
import type { Project } from "./project";

/**
 * Runs a bundle for Bun in this process. Every call is a new module: importing a file again after it changed
 * would return the old one, and one that failed to parse fails forever.
 */
export async function importCode<T>(code: Blob): Promise<T> {
  await using dir = await temporaryFolder("engine-code-");
  const file = join(dir.path, "code.mjs");
  await Bun.write(file, code);
  return (await import(file)) as T;
}

/** Errors thrown by resolve hooks have no position and name the file themselves. */
export function formatBuildLog(log: BuildMessage | ResolveMessage): string {
  const at = log.position;
  return at && at.line > 0 ? `${at.file}:${at.line}:${at.column}: ${log.message}` : log.message;
}

export function buildLogProblem(project: Project, log: BuildMessage | ResolveMessage): Problem {
  const at = log.position;
  const place =
    at && at.line > 0
      ? { file: problemFile(project, resolve(at.file)), line: at.line, column: at.column }
      : {};
  return { severity: "error", code: "bundle", message: log.message, ...place };
}
