import { bakeDocumentMaps3D } from "@takten/build/navigation3d";
import type { AnyAppBuilder } from "@takten/core";
import { geometryDifference3D, Physics3D } from "@takten/physics3d";
import {
  buildScene,
  documentKind,
  prefabName,
  sceneEntitiesFor,
  type DocumentSet,
  type SceneData,
} from "@takten/scene";

import type { EditorService } from "./editor";
import { Store } from "./store";

/**
 * What `@project/documents` exports in the editor: the scenes and prefabs as they are being edited, not those on disk. The
 * objects stay the same, because the game's modules have imported them.
 */
export const documents: Record<string, SceneData> = {};
export let navigation3D: import("@takten/build/runtime").GameStart["navigation3D"];
export const prefabFiles: Record<string, string> = {};
export const sceneEntities: Record<string, ReturnType<typeof sceneEntitiesFor<string>>> = {};

/** Each publication replaces all four exports together, including while a preview is open. */
const publication = new Store({ documents });
export const onProjectDocumentsPublished = publication.subscribe;

/** A game module can still hold the catalog from when the page loaded. */
export function collisionOptions(
  project: EditorService["project"],
  registry: EditorService["registry"],
) {
  const shapes = registry.geometry3D?.shapes;
  return registry !== project.registry && shapes ? { collisionShapes3D: shapes } : {};
}

/** A document with errors is left out; the problems panel shows it. */
export function prepareEditDocuments(editor: EditorService, set: DocumentSet) {
  return prepareProjectDocuments(editor, set, (file) =>
    editor.problemsOf(file).every(({ severity }) => severity !== "error"),
  );
}

export function updateProjectDocuments(editor: EditorService, set: DocumentSet) {
  const compiled = prepareEditDocuments(editor, set);
  compiled.publish();
  return compiled.navigation3D;
}

/** Candidate games compile against their own set until the editor accepts the replacement. */
export function prepareProjectDocuments(
  editor: {
    registry: EditorService["registry"];
    project: Pick<EditorService["project"], "navigation3D">;
  },
  set: DocumentSet,
  isValid?: (file: string) => boolean,
) {
  const compiled: Record<string, SceneData> = {};
  const prefabs: Record<string, string> = {};
  const entities: typeof sceneEntities = {};
  const { registry } = editor;
  for (const file of [...set.keys()].sort()) {
    const kind = documentKind(file);
    if (kind === null || isValid?.(file) === false) continue;
    compiled[file] = buildScene(file, { documents: set, registry });
    if (kind === "scene") entities[file] = sceneEntitiesFor(file);
    else prefabs[prefabName(file)] = file;
  }
  const recipes = editor.project.navigation3D ?? [];
  const maps = recipes.length
    ? bakeDocumentMaps3D(recipes, set, registry, (file) => !!compiled[file])
    : undefined;
  return {
    navigation3D: maps,
    documents: compiled,
    validateBuilder(builder: AnyAppBuilder) {
      const expected = registry.geometry3D;
      const actual = builder.serviceCapabilities(Physics3D)?.geometry3D;
      if (expected && actual && geometryDifference3D(expected, actual) !== -1)
        throw new Error(
          "[editor] Physics3D registered different collision geometry for this snapshot. Forward configure options to createApp.",
        );
    },
    publish() {
      for (const object of [documents, prefabFiles, sceneEntities]) {
        for (const key of Object.keys(object)) delete object[key];
      }
      navigation3D = maps;
      Object.assign(documents, compiled);
      Object.assign(prefabFiles, prefabs);
      Object.assign(sceneEntities, entities);
      publication.set({ documents: compiled });
    },
  };
}
