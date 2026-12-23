import { expect, test } from "bun:test";
import { ComponentRegistry, parseDocument, serializeDocument } from "@takten/scene";
import { authoring as transforms } from "@takten/transform/authoring";
import { physics3dAuthoring } from "@takten/physics3d/authoring";
import { prepareProjectDocuments, navigation3D } from "./projectDocuments";

test("a draft map stays private until accepted and survives saving with identical bytes", () => {
  const registry = new ComponentRegistry({ names: { physics3d: ["world"] } }).use(
    transforms,
    physics3dAuthoring(),
  );
  const scene = "scenes/bridge.scene";
  const profile = {
    cellSize: 0.2,
    cellHeight: 0.1,
    radius: 0.4,
    height: 1.8,
    climb: 0.3,
    slope: 45,
  };
  const editor = { registry, project: { navigation3D: [{ scene, profile }] } };
  function document(y: number) {
    return JSON.stringify({
      entities: {
        floor: {
          Transform3D: { y },
          RigidBody3D: { type: "fixed" },
          Collider3D: { hx: 5, hy: 0.25, hz: 5 },
        },
      },
    });
  }
  function prepare(contents: string) {
    return prepareProjectDocuments(
      editor,
      new Map([[scene, parseDocument(contents, scene, registry)]]),
    );
  }
  const disk = prepare(document(0));
  disk.publish();
  try {
    const draft = prepare(document(4));
    expect(draft.navigation3D![scene]!.digest).not.toBe(disk.navigation3D![scene]!.digest);
    expect(navigation3D).toEqual(disk.navigation3D);
    draft.publish();
    const saved = prepare(
      serializeDocument(parseDocument(document(4), scene, registry), scene, registry),
    );
    expect(saved.navigation3D).toEqual(navigation3D);
    expect(() => prepare(document(Number.NaN))).toThrow();
    expect(navigation3D).toEqual(draft.navigation3D);
  } finally {
    prepareProjectDocuments({ registry, project: {} }, new Map()).publish();
  }
});
