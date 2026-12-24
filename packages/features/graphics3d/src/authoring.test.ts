import { expect, test } from "bun:test";
import { authoring as camera } from "@takten/camera/authoring";
import { EditSession } from "@takten/commands";
import { buildScene, ComponentRegistry, parseDocument, serializeDocument } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";

import { authoring } from "./authoring";

const registry = new ComponentRegistry({ names: { layer: ["actors"] } }).use(
  transform,
  camera,
  authoring,
);
const file = "stage.scene";
const entity = "stage/hero/body";

function open() {
  const sources = {
    "actor.prefab": {
      root: "body",
      entities: {
        body: {
          Transform3D: { x: 2 },
          Model3D: { source: "actor.glb", scene: "Hero" },
          Surface3D: { slot: "Coat", kind: "physical", color: "#113355", clearcoat: 0.25 },
          ModelAnimation3D: { clip: "Idle", clip2: "Walk", weight: 0.2 },
        },
      },
    },
    "stage.prefab": {
      root: "eye",
      entities: {
        eye: { Transform3D: {}, Camera3D: {}, Environment3D: { image: "sky.png" } },
        hero: { parent: "eye", prefab: "actor" },
      },
    },
    [file]: { entities: { stage: { prefab: "stage" } } },
  };
  const documents = new Map(
    Object.entries(sources).map(
      ([name, raw]) => [name, parseDocument(JSON.stringify(raw), name, registry)] as const,
    ),
  );
  return new EditSession({ registry, documents });
}

test("a nested model keeps its part, both selectors and visual dependencies after save and reopen", () => {
  const session = open();
  const set = (part: string, component: string, fields: Record<string, string | number>) =>
    session.run("component.set", { file, entity: part, component, fields }, "user:a");
  set(entity, "Transform3D", { x: 4 });
  set(entity, "ModelAnimation3D", { clip: "Walk", clip2: "Run", weight: 0.75 });
  set("stage/eye", "Environment3D", { image: "sun.png" });
  session.run("asset.rename", { from: "assets/sun.png", to: "assets/dawn.png" }, "user:a");
  const documents = new Map(
    [...session.documents].map(([name, doc]) => {
      const saved = serializeDocument(doc, name, registry);
      expect(saved).not.toMatch(/ModelClock3D|GlobalTransform3D|PrevTransform3D/);
      return [name, parseDocument(saved, name, registry)] as const;
    }),
  );
  const reopened = new EditSession({ registry, documents });
  const scene = buildScene(file, { registry, documents });
  const body = scene.entities.find((entry) => entry.id === entity)!;
  expect(body.components).toMatchObject({
    Transform3D: { x: 4 },
    Model3D: { source: { asset: "model3d", path: "actor.glb" }, scene: "Hero" },
    Surface3D: { slot: "Coat", color: 0x113355, kind: "physical", clearcoat: 0.25 },
    ModelAnimation3D: { clip: "Walk", clip2: "Run", weight: 0.75 },
  });
  expect(body.components["Model3D"]?.["source"]).toEqual({ asset: "model3d", path: "actor.glb" });
  const eye = scene.entities.find((entry) => entry.id === "stage/eye")!;
  expect(eye.components["Environment3D"]?.["image"]).toEqual({
    asset: "texture",
    path: "dawn.png",
  });
  reopened.run("override.revert", { file, entity }, "user:a");
  expect(reopened.resolve(file).entities.get(entity)?.components).toMatchObject({
    Transform3D: { x: 2 },
    ModelAnimation3D: { clip: "Idle", clip2: "Walk", weight: 0.2 },
  });
});

test("invalid selectors and blend weights leave the document untouched", () => {
  const session = open();
  const before = session.documents;
  for (const fields of [{ clip: "狐".repeat(86) }, { clip2: "狐".repeat(86) }, { weight: 1.1 }]) {
    expect(() =>
      session.run(
        "component.set",
        { file, entity, component: "ModelAnimation3D", fields },
        "user:a",
      ),
    ).toThrow();
  }
  expect(session.documents).toBe(before);
});

test("opening endpoints and bounds are resolved per occurrence before committing edits", () => {
  const entities = {
    room: { domain: "presentation", Transform3D: {}, Interior3D: {} },
    window: { domain: "presentation", Opening3D: { from: "room", width: 0.25, height: 0.5 } },
  };
  const document = parseDocument(JSON.stringify({ entities }), file, registry);
  const session = new EditSession({ registry, documents: new Map([[file, document]]) });
  const before = session.documents;
  for (const fields of [{ width: 0 }, { u: 0.5 }, { to: "room" }]) {
    expect(() =>
      session.run(
        "component.set",
        { file, entity: "window", component: "Opening3D", fields },
        "user:a",
      ),
    ).toThrow();
    expect(session.documents).toBe(before);
  }
  expect(() =>
    session.run("component.remove", { file, entity: "room", component: "Interior3D" }, "user:a"),
  ).toThrow(/Interior3D/);
  expect(session.documents).toBe(before);
});
