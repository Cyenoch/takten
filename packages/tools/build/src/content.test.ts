import { expect, test } from "bun:test";
import { readerKind, type DataKind } from "@takten/commands";
import { buildScene, ComponentRegistry, decodeDocument } from "@takten/scene";
import { presentationTransform3D } from "@takten/scene/runtime";
import { authoring } from "@takten/transform/authoring";

import { captureSimulationAssets, runContentHash } from "./content";

const file = "scenes/span.scene";
const registry = new ComponentRegistry().use(authoring);

function capture(parent: number, trim: number, source: string | null = null) {
  const document = decodeDocument(
    {
      entities: {
        deck: { domain: "presentation", parent: "frame", Transform3D: { y: 1 } },
        frame: { domain: "presentation", Transform3D: { y: parent } },
        paint: { domain: "presentation", Transform3D: { y: trim } },
      },
    },
    file,
    registry,
  );
  const documents = new Map([[file, document]]);
  const scene = buildScene(file, { documents, registry });
  const kind: DataKind = {
    ...readerKind({ suffix: ".sheet.json", read: (data) => data.number() }),
    runtimeContent: (data) => data,
    simulationAssets: {
      sources: [],
      placements(scene) {
        const index = scene.presentation!.entities.findIndex((part) => part.id === "deck");
        return [{ source, transform: { ...presentationTransform3D(scene, index) } }];
      },
    },
  };
  const simulation = captureSimulationAssets({
    data: new Map(),
    dataKinds: [kind],
    assetsFolder: "assets/",
    scenes: { [file]: scene },
  })!;
  const hash = runContentHash({
    documents,
    registry,
    simulation,
    startScene: file,
    animations: {},
  });
  return { scene, simulation, hash };
}

test("a fileless support changes recording identity and Play compatibility only with its geometry", () => {
  const initial = capture(2, 0);
  const changed = capture(3, 0);
  const repainted = capture(2, 1);
  expect(changed.hash).not.toBe(initial.hash);
  expect(initial.simulation.compatibleScene(changed.scene)).toBeFalse();
  expect(repainted.hash).toBe(initial.hash);
  expect(initial.simulation.compatibleScene(repainted.scene)).toBeTrue();
  expect(capture(2, 0).hash).toBe(initial.hash);
  expect(() => capture(2, 0, "missing.sheet.json")).toThrow("assets/missing.sheet.json");
});
