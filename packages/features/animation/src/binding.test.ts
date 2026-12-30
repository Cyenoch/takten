import { Transform2D } from "@takten/transform";
import { spawnBone, SkinnedMesh2D, skinVertices } from "./index";
import { setup } from "./testing";
import { expect, test } from "bun:test";
import { bindLayer, paintWeights, bindingPose, remapLayer } from "./editing";
import { compileSkin, parseSkin, serializeSkin } from "./documents";

const arm = {
  texture: "arm.png",
  width: 120,
  height: 40,
  bones: {
    shoulder: { x: 0, y: 20, endX: 60, endY: 20 },
    elbow: { parent: "shoulder", x: 60, y: 20, endX: 120, endY: 20 },
  },
};
const outline = [0, 0, 60, 0, 120, 0, 120, 40, 60, 40, 0, 40];
test("the sleeve keeps its cutout and the bone rest pose across save and reopen", () => {
  const skin = bindLayer(arm, outline, [[40, 10, 50, 10, 50, 30, 40, 30]]);
  const saved = parseSkin(serializeSkin(skin, "arm.skin.json"), "arm.skin.json");
  const pose = bindingPose(saved, {}).vertices;
  let area = 0;
  for (const tri of Object.values(saved.triangles)) {
    const [a, b, c] = tri.split(" ").map((id) => pose[id]!);
    area += ((b!.x - a!.x) * (c!.y - a!.y) - (c!.x - a!.x) * (b!.y - a!.y)) / 2;
  }
  expect(area).toBeCloseTo(4600);
  for (const [id, v] of Object.entries(saved.vertices)) {
    expect(pose[id]!.x).toBeCloseTo(v.x);
    expect(pose[id]!.y).toBeCloseTo(v.y);
  }
  const bent = bindingPose(saved, { elbow: Math.PI / 2 }).vertices;
  expect(bent.v2!.y).toBeGreaterThan(70);
});
test("a brush preserves locked weights and rejects an unbound stroke", () => {
  const skin = bindLayer(arm, outline);
  const painted = paintWeights(skin, ["v0"], "elbow", 0.8);
  expect(painted.vertices.v0!.bones.elbow).toBeCloseTo(0.8);
  const locked = { ...painted, binding: { ...arm, locks: { shoulder: true as const } } };
  const smooth = paintWeights(locked, ["v0"], "elbow", "smooth");
  expect(smooth.vertices.v0!.bones.shoulder).toBe(painted.vertices.v0!.bones.shoulder);
  expect(() => paintWeights(locked, ["v0"], "elbow", 1)).toThrow("v0");
  expect(painted.vertices.v0!.bones.elbow).toBeCloseTo(0.8);
  const next = remapLayer(
    painted,
    bindLayer({ ...arm, texture: "new.png" }, [0, 0, 120, 0, 120, 40, 0, 40]),
  );
  expect(next.removed).toContain("v1");
  expect(next.doc.vertices.v0!.bones).toEqual(painted.vertices.v0!.bones);
});
test("the saved skin bends in Play like the keyed preview, with spring and IK sampled in isolation", () => {
  const original = bindLayer(arm, outline);
  const saved = parseSkin(serializeSkin(original, "arm.skin.json"), "arm.skin.json");
  const { app, anim, world, entity } = setup();
  try {
    const root = entity();
    const first = spawnBone(world, { name: "shoulder", parent: root, x: 0, y: 20, length: 60 });
    const elbow = spawnBone(world, { name: "elbow", parent: first, x: 60, length: 60 });
    const skin = anim.defineSkin("arm", compileSkin(saved, "arm.skin.json"));
    world.add(root, SkinnedMesh2D, { skin });
    world.setField(elbow, Transform2D, "rotation", Math.PI / 2);
    app.step();
    const before = world.stateHash();
    const keyed = (id: string, seconds: number) =>
      id === "elbow" && seconds >= 0.1 ? Math.PI / 2 : 0;
    const preview = bindingPose(saved, {}, { keyed, steps: 6 });
    const positions = skinVertices(app, root);
    Object.keys(saved.vertices)
      .sort()
      .forEach((id, i) => {
        expect(Math.abs(positions[i * 2]! - preview.vertices[id]!.x)).toBeLessThan(1);
        expect(Math.abs(positions[i * 2 + 1]! - preview.vertices[id]!.y)).toBeLessThan(1);
      });
    const held = bindingPose(saved, {}, { keyed, steps: 6, spring: "elbow" });
    expect(held.vertices.v2!.y).toBeLessThan(preview.vertices.v2!.y);
    const ik = bindingPose(saved, {}, { target: { tip: "elbow", x: 60, y: 80 } });
    expect(ik.frames.elbow!.ty + ik.frames.elbow!.b * 60).toBeCloseTo(80);
    expect(world.stateHash()).toBe(before);
    const lost = remapLayer(saved, {
      ...saved,
      binding: { ...arm, bones: { shoulder: arm.bones.shoulder } },
    });
    expect(lost.missing).toEqual(["elbow"]);
    expect(lost.changed).toContain("v2");
    expect(saved.vertices.v2!.bones.elbow).toBeGreaterThan(0);
  } finally {
    world.dispose();
  }
});
test("smoothing across six segments keeps at most four nonnegative contributions with unit sum", () => {
  const bones = Object.fromEntries(
    Array.from({ length: 6 }, (_, i) => ["bone" + i, { x: i * 20, y: 0, endX: i * 20, endY: 40 }]),
  );
  const skin = bindLayer({ ...arm, bones }, outline);
  const smooth = paintWeights(skin, Object.keys(skin.vertices), "bone2", "smooth");
  for (const v of Object.values(smooth.vertices)) {
    const weights = Object.values(v.bones);
    expect(weights.length).toBeLessThanOrEqual(4);
    expect(weights.every((w) => w >= 0)).toBe(true);
    expect(weights.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
  }
});

test("remapping a resized image matches UVs across coincident pixels and preserves locks", () => {
  const original = paintWeights(bindLayer(arm, outline), ["v1"], "elbow", 0.6);
  const locked = { ...original, binding: { ...arm, locks: { shoulder: true as const } } };
  const scaled = bindLayer(
    { ...arm, width: 240 },
    outline.map((v, i) => (i % 2 ? v : v * 2)),
  );
  const next = remapLayer(locked, scaled);
  expect(next.doc.vertices.v1!.bones).toEqual(locked.vertices.v1!.bones);
  expect(next.doc.binding!.locks).toEqual(locked.binding.locks);
  expect(next.removed).toEqual([]);
  expect(next.changed).toEqual([]);
});

test("a stroke can reduce a fully painted vertex by returning weight to another free segment", () => {
  const full = paintWeights(bindLayer(arm, outline), ["v1"], "elbow", 1);
  const reduced = paintWeights(full, ["v1"], "elbow", 0.3);
  expect(reduced.vertices.v1!.bones.shoulder).toBeCloseTo(0.7);
  expect(reduced.vertices.v1!.bones.elbow).toBeCloseTo(0.3);
});
