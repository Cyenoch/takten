import { documentKind } from "@takten/scene";

import { compareAscii } from "../../code/searchModel";
import { COMMAND_DIALOG_MESSAGES } from "../messages";
import type {
  CommandActionOutcome,
  CommandActionRunContext,
  CommandDialogDataSource,
  CommandDialogHostActions,
  CommandItem,
} from "../types";

function signalOption(ctx?: CommandActionRunContext): { readonly signal: AbortSignal } | undefined {
  return ctx?.signal ? { signal: ctx.signal } : undefined;
}

/**
 * Runs a visual-mode navigation/action helper after ensuring visual mode succeeded,
 * preserving synchronous outcomes and chaining async promises cleanly (M4).
 */
export function runWithVisualMode(
  actions: CommandDialogHostActions,
  next: () => CommandActionOutcome,
): CommandActionOutcome {
  const switched = actions.switchEditorMode("visual");
  if (switched === false) return false;
  if (
    switched !== null &&
    typeof switched === "object" &&
    "then" in switched &&
    typeof switched.then === "function"
  ) {
    return Promise.resolve(switched).then((res) => (res === false ? false : next()));
  }
  return next();
}

function stripDocSuffix(file: string, kind: "scene" | "prefab"): string {
  const suffix = kind === "scene" ? ".scene" : ".prefab";
  return file.endsWith(suffix) ? file.slice(0, -suffix.length) : file;
}

function parentDirOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(0, idx) : "";
}

/** Builds CommandItems for project `.scene` and `.prefab` documents. */
export function buildDocumentsItems(
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
): readonly CommandItem[] {
  const m = COMMAND_DIALOG_MESSAGES;
  const files = [...source.documents.keys()].sort(compareAscii);
  const scenes: CommandItem[] = [];
  const prefabs: CommandItem[] = [];
  const activeOpenFile = source.openDocument.kind === "ok" ? source.openDocument.file : null;

  for (const file of files) {
    const kind = documentKind(file);
    if (kind === null) continue;
    const title = stripDocSuffix(file, kind);
    const dir = parentDirOf(file);
    const isEntry = kind === "scene" && file === source.startScene;
    const dirty = source.unsavedFiles.has(file);

    const item: CommandItem = {
      id: `doc:${file}`,
      domain: kind,
      title,
      ...(dir !== "" ? { subtitle: dir } : {}),
      path: file,
      keywords:
        kind === "scene" ? `${file} scene${isEntry ? " entry start" : ""}` : `${file} prefab`,
      section: kind === "scene" ? m.sections.scenes : m.sections.prefabs,
      icon: kind,
      fileIconPath: file,
      dirty,
      ...(isEntry ? { badge: m.badges.entry, badgeTone: "accent" as const } : {}),
      primaryAction: {
        label: m.actions.openVisual,
        transfersFocus: true,
        run: (ctx) =>
          runWithVisualMode(actions, () => actions.openDocument(file, signalOption(ctx))),
      },
      ...(kind === "prefab"
        ? source.canInstantiatePrefab && activeOpenFile !== file
          ? {
              secondaryAction: {
                label: m.actions.instantiatePrefab,
                run: () => actions.instantiatePrefab(file),
              },
            }
          : {}
        : {
            secondaryAction: {
              label: m.actions.revealInAssets,
              run: () => actions.focusAsset(file),
            },
          }),
    };

    if (kind === "scene") scenes.push(item);
    else prefabs.push(item);
  }

  return [...scenes, ...prefabs];
}
