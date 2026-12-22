import {
  buildScene,
  documentKind,
  prefabName,
  type DocumentSet,
  type SceneData,
} from "@takten/scene";

import type { EditorService } from "./editor";

/**
 * What `@project/documents` exports in the editor: the scenes and prefabs as they are being edited, not those on disk. The
 * objects stay the same, because the game's modules have imported them.
 */
export const documents: Record<string, SceneData> = {};
export const prefabFiles: Record<string, string> = {};

/** Before every start of the game's app. A document with errors is left out; the problems panel shows them. */
export function updateProjectDocuments(editor: EditorService, set: DocumentSet): void {
  prepareProjectDocuments(editor, set, (file) =>
    editor.problemsOf(file).every(({ severity }) => severity !== "error"),
  ).publish();
}

/** Candidate games compile against their own set until the editor accepts the replacement. */
export function prepareProjectDocuments(
  editor: EditorService,
  set: DocumentSet,
  isValid?: (file: string) => boolean,
) {
  const compiled: Record<string, SceneData> = {};
  const prefabs: Record<string, string> = {};
  const { registry } = editor;
  for (const file of [...set.keys()].sort()) {
    const kind = documentKind(file);
    if (kind === null || isValid?.(file) === false) continue;
    compiled[file] = buildScene(file, { documents: set, registry });
    if (kind === "prefab") prefabs[prefabName(file)] = file;
  }
  return {
    documents: compiled,
    publish() {
      for (const object of [documents, prefabFiles]) {
        for (const key of Object.keys(object)) delete object[key];
      }
      Object.assign(documents, compiled);
      Object.assign(prefabFiles, prefabs);
    },
  };
}
