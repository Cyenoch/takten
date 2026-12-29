import type { RunContent } from "@takten/build/content";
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

export function refreshPlayScene(
  app: App,
  documents: DocumentSet,
  registry: ComponentRegistry,
  simulation?: RunContent["simulation"],
) {
  const library = app.world.getResource(Library);
  const original = library.active && findSceneData(library, library.active.hash);
  if (!original || !documents.has(original.file)) return;
  const next = buildScene(original.file, { documents, registry });
  if (
    (simulation && !simulation.compatibleScene(next)) ||
    refreshScenePresentation(app, next) === "restart"
  )
    throw new Error("Simulation content changed. Restart playback to rebuild the scene.");
  return resolveDocument(documents, registry, original.file);
}
