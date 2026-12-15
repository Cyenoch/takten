import { hashString } from "@takten/math";
import { logger } from "@takten/log";
import type { AnyToolPlugin, PluginHostService } from "@takten/tools-host/plugins";
import { Cause, Effect, Exit } from "effect";

import type { EditorService, Problem } from "./editor";

const log = logger("editor");

export interface ProjectEditorPluginValidationResult {
  readonly plugins: readonly AnyToolPlugin[];
  readonly diagnostics: readonly Problem[];
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isToolPluginCandidate(value: unknown): value is AnyToolPlugin {
  if (!isPlainRecord(value)) return false;
  if (typeof value.name !== "string" || value.name.trim().length === 0) return false;
  if (typeof value.layer !== "function") return false;
  if (value.requires !== undefined && !Array.isArray(value.requires)) return false;
  if (value.provides !== undefined && !Array.isArray(value.provides)) return false;
  return true;
}

function pluginFailureReason(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== "") return error.message;
  return String(error);
}

function makePluginProblem(sourcePath: string, message: string, pluginName?: string): Problem {
  return {
    severity: "error",
    file: sourcePath,
    path: pluginName ? `/${pluginName}` : "/",
    message,
  };
}

/**
 * Extracts and validates project-level editor plugins from either a module namespace
 * (`editorPlugins`, `plugins`, or `default` export) or an explicit plugin list.
 * Invalid entries produce explicit diagnostics without throwing or discarding valid siblings.
 */
export function validateProjectEditorPlugins(
  source: unknown,
  sourcePath = "plugins/editor.tsx",
): ProjectEditorPluginValidationResult {
  if (source === undefined || source === null) {
    return { plugins: [], diagnostics: [] };
  }

  let candidateList: unknown;
  if (Array.isArray(source)) {
    candidateList = source;
  } else if (isPlainRecord(source)) {
    if ("editorPlugins" in source) {
      candidateList = source.editorPlugins;
    } else if ("plugins" in source) {
      candidateList = source.plugins;
    } else if ("default" in source) {
      const def = source.default;
      candidateList = Array.isArray(def) ? def : def !== undefined ? [def] : [];
    } else if ("name" in source && "layer" in source) {
      candidateList = [source];
    } else {
      return {
        plugins: [],
        diagnostics: [
          makePluginProblem(
            sourcePath,
            `[editor] ${sourcePath} must export \`editorPlugins\` (or default export a ToolPlugin or ToolPlugin[])`,
          ),
        ],
      };
    }
  } else {
    return {
      plugins: [],
      diagnostics: [
        makePluginProblem(
          sourcePath,
          `[editor] ${sourcePath} has an invalid project editor plugin export (${typeof source})`,
        ),
      ],
    };
  }

  if (!Array.isArray(candidateList)) {
    return {
      plugins: [],
      diagnostics: [
        makePluginProblem(
          sourcePath,
          `[editor] ${sourcePath} expected an array of ToolPlugin definitions`,
        ),
      ],
    };
  }

  const plugins: AnyToolPlugin[] = [];
  const diagnostics: Problem[] = [];
  const seenNames = new Set<string>();

  for (let i = 0; i < candidateList.length; i++) {
    const item = candidateList[i];
    if (!isToolPluginCandidate(item)) {
      const nameHint =
        isPlainRecord(item) && typeof item.name === "string" && item.name.trim() !== ""
          ? item.name
          : `index ${i}`;
      diagnostics.push(
        makePluginProblem(
          sourcePath,
          `[editor] Invalid project editor plugin at ${nameHint} in ${sourcePath}: expected { name: string, layer: Function }`,
          typeof nameHint === "string" ? nameHint : undefined,
        ),
      );
      continue;
    }
    if (seenNames.has(item.name)) {
      diagnostics.push(
        makePluginProblem(
          sourcePath,
          `[editor] Duplicate project editor plugin "${item.name}" in ${sourcePath}`,
          item.name,
        ),
      );
      continue;
    }
    seenNames.add(item.name);
    plugins.push(item);
  }

  return { plugins, diagnostics };
}

function reportDiagnostics(editor: EditorService, diagnostics: readonly Problem[]): void {
  editor.setPluginDiagnostics(diagnostics);
  for (const problem of diagnostics) {
    log.error("Project editor plugin diagnostic ({file}): {message}", {
      file: problem.file,
      path: problem.path,
      message: problem.message,
    });
    editor.notices.add({
      id: `plugin:${hashString(`${problem.file}\0${problem.path}\0${problem.message}`)}`,
      title: `Editor plugin error (${problem.file})`,
      description: problem.message,
      type: "error",
    });
  }
}

/**
 * Validates and loads project-level editor plugins into `host` one by one so that a broken or
 * conflicting plugin rolls back cleanly and reports an explicit diagnostic instead of crashing the editor.
 */
export const loadProjectEditorPlugins = Effect.fn("loadProjectEditorPlugins")(function* (
  host: PluginHostService,
  editor: EditorService,
  source: unknown,
  options: {
    readonly sourcePath?: string;
    readonly preflightError?: string;
  } = {},
): Effect.fn.Return<readonly Problem[]> {
  const sourcePath = options.sourcePath ?? "plugins/editor.tsx";
  const diagnostics: Problem[] = [];

  if (options.preflightError !== undefined && options.preflightError.trim() !== "") {
    diagnostics.push(makePluginProblem(sourcePath, options.preflightError));
  }

  const validated = validateProjectEditorPlugins(source, sourcePath);
  diagnostics.push(...validated.diagnostics);

  for (const plugin of validated.plugins) {
    const exit = yield* Effect.exit(host.load({ plugin }));
    if (Exit.isFailure(exit)) {
      const squashed = Cause.squash(exit.cause);
      diagnostics.push(
        makePluginProblem(
          sourcePath,
          `Plugin "${plugin.name}" failed to load: ${pluginFailureReason(squashed)}`,
          plugin.name,
        ),
      );
    }
  }

  reportDiagnostics(editor, diagnostics);
  return diagnostics;
});
