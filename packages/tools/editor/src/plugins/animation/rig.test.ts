import { expect, test } from "bun:test";
import { authoring as animation, animationKinds } from "@takten/animation/authoring";
import { bindLayer, bindingPose, paintWeights } from "@takten/animation/editing";
import { EditSession, projectCommands, type DataRoot } from "@takten/commands";
import { authoring as render } from "@takten/render/authoring";
import { ComponentRegistry, componentsOf, entitiesOf, normalizeDocument } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";
import { createRig, updatedRig, fitRig, rigTarget } from "./rig";

const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(
  transform,
  render,
  sprite,
  animation,
);
const file = "prefabs/arm.prefab";
const skin = "arm.skin.json";
const binding = {
  width: 240,
  height: 96,
  texture: "arm.png",
  bones: {
    shoulder: { x: 20, y: 48, endX: 120, endY: 48 },
    elbow: { x: 120, y: 48, endX: 220, endY: 48, parent: "shoulder" },
  },
};
const outline = [0, 0, 120, 0, 240, 0, 240, 96, 120, 96, 0, 96];
const arm = bindLayer(binding, outline);
const bent = bindingPose(arm, { elbow: Math.PI / 3 });
const replacement = {
  ...binding,
  texture: "sleeve.png",
  layers: { cuff: { texture: "cuff.png", order: 2, x: 180, y: 14 } },
  bones: {
    ...binding.bones,
    elbow: { ...binding.bones.elbow, x: 130 },
    wrist: { parent: "elbow", x: 220, y: 48, endX: 240, endY: 48 },
  },
};

test("an edited rig and its mesh save and undo together, retaining the authored elbow angle", () => {
  const original = normalizeDocument(createRig(skin, binding, bent.frames), file, registry);
  const kinds = animationKinds({ registry });
  const session = new EditSession({
    registry,
    kinds,
    assetsDir: "assets",
    documents: new Map([[file, original]]),
    data: new Map([["assets/" + skin, arm as unknown as DataRoot]]),
    commands: projectCommands({ registry, dataKinds: kinds }),
  });
  const next = paintWeights(bindLayer(replacement, outline), ["v2"], "wrist", 0.85);
  const update = updatedRig(
    rigTarget(session.documents, skin),
    registry,
    skin,
    binding,
    replacement,
  );
  session.runBatch(
    [
      { name: "document.write", input: { file: "assets/" + skin, document: next } },
      { name: "document.write", input: { file, document: update } },
    ],
    "user:test",
  );
  const entities = entitiesOf(session.documents.get(file)!);
  expect(componentsOf(entities.rig!).SkinnedMesh2D?.texture).toBe("sleeve.png");
  expect(componentsOf(entities["joint-elbow"]!).Bone2D?.restX).toBeCloseTo(110);
  expect(componentsOf(entities["joint-elbow"]!).Transform2D?.rotation).toBeCloseTo(Math.PI / 3);
  expect(componentsOf(entities["joint-wrist"]!).AnimationPart?.id).toBe("wrist");
  expect(componentsOf(entities["art-cuff"]!).Sprite?.texture).toBe("cuff.png");
  session.undo("user:test");
  expect(session.documents.get(file)).toEqual(original);
  expect(session.data.get("assets/" + skin)).toEqual(arm as unknown as DataRoot);
});

test("rig references survive a prefab rename and identify ambiguous consumers", () => {
  const original = normalizeDocument(createRig(skin, binding, bent.frames), file, registry);
  const kinds = animationKinds({ registry });
  const session = new EditSession({
    registry,
    kinds,
    assetsDir: "assets",
    documents: new Map([[file, original]]),
    data: new Map([["assets/" + skin, arm as unknown as DataRoot]]),
    commands: projectCommands({ registry, dataKinds: kinds }),
  });
  const moved = "prefabs/sword.prefab";
  session.run("asset.rename", { from: file, to: moved }, "user:test");
  expect(rigTarget(session.documents, skin).files).toEqual([moved]);
  const updated = updatedRig(
    rigTarget(session.documents, skin),
    registry,
    skin,
    binding,
    replacement,
  )!;
  expect(componentsOf(entitiesOf(updated)["joint-wrist"]!).AnimationPart?.id).toBe("wrist");
  session.run("document.write", { file, document: original }, "user:test");
  const shared = rigTarget(session.documents, skin);
  expect(shared.files).toEqual([file, moved]);
  expect(() => updatedRig(shared, registry, skin, binding, replacement)).toThrow(
    "Multiple prefabs",
  );
  expect(
    updatedRig(shared, registry, skin, binding, { ...binding, locks: { elbow: true } }),
  ).toBeUndefined();
  const unrelated = rigTarget(session.documents, "enemy/arm.skin.json");
  expect(unrelated.existing).toBeUndefined();
  expect(unrelated.file).toBe("prefabs/arm-2.prefab");
  expect(
    updatedRig(unrelated, registry, "enemy/arm.skin.json", binding, replacement),
  ).toBeUndefined();
});

test("a user-edited or differently sourced prefab cannot be silently replaced", () => {
  const original = normalizeDocument(createRig(skin, binding, bent.frames), file, registry);
  const edit = {
    ...original,
    entities: { ...entitiesOf(original), note: { Transform2D: { x: 20 } } },
  };
  const target = rigTarget(new Map([[file, edit]]), skin);
  expect(() => updatedRig(target, registry, skin, binding, replacement)).toThrow(file);
  expect(() => updatedRig(target, registry, "other.skin.json", binding, replacement)).toThrow(file);
  expect(updatedRig(target, registry, skin, binding, binding)).toBeUndefined();
});

test("the 60 degree elbow, IK target and offset source layer remain in the viewport", () => {
  const actual = Math.max(...Object.values(bent.vertices).map((v) => v.y));
  expect(actual).toBeGreaterThan(164);
  const view = fitRig(
    240,
    96,
    Object.values(bent.vertices),
    [{ x: 300, y: -30 }],
    [{ x: -80, y: 0, width: 64, height: 96 }],
  );
  expect(view.y + view.height).toBeGreaterThan(actual);
  expect(view.y).toBeLessThan(-30);
  expect(view.x).toBeLessThan(-80);
  expect(view.x + view.width).toBeGreaterThan(300);
});
