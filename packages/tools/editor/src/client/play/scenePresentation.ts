import type { App } from "@takten/core";
import {
  buildScene,
  Library,
  findSceneData,
  refreshScenePresentation,
  resolveDocument,
  type ComponentRegistry,
  type DocumentSet,
} from "@takten/scene";

export function refreshPlayScene(app: App, documents: DocumentSet, registry: ComponentRegistry) {
  const library = app.world.getResource(Library);
  const original = library.active && findSceneData(library, library.active.hash);
  if (!original || !documents.has(original.file)) return;
  const next = buildScene(original.file, { documents, registry });
  if (refreshScenePresentation(app, next) === "restart")
    throw new Error("Simulation content changed. Restart playback to rebuild the scene.");
  return resolveDocument(documents, registry, original.file);
}
