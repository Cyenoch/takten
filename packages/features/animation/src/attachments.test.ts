import { entitySlot } from "@takten/ecs";
import { Sprite, Squash2D } from "@takten/sprite";
import { Transform2D } from "@takten/transform";
import { compileSkinSet } from "./documents";
import { setup } from "./testing";
import { expect, test } from "bun:test";
import { mat2d } from "@takten/math";
import {
  SkinSet,
  spawnBone,
  AttachmentSampler2D,
  resolveAttachment2D,
  attachmentBox2D,
} from "./index";
import { normalizeSkinSet } from "./skinSetDoc";

test("a mirrored, trimmed frame moves the held item exactly once", () => {
  const { parts } = normalizeSkinSet(
    { parts: { hand: { texture: "hand.png", sockets: { grip: { x: 4, y: 8 } } } } },
    "arm.skinset.json",
  );
  const host = {
    sockets: parts.hand!.sockets!,
    matrix: mat2d.fromTRS(mat2d.identity(), 100, 50, 0, -2, 3),
    pivotX: 20,
    pivotY: 10,
    trimX: 10,
    trimY: 4,
    visible: true,
    zIndex: 2,
  };
  const item = { id: "axe", socket: "grip", x: 1, order: -3 };
  const held = resolveAttachment2D(host, item);
  expect(held.matrix.tx).toBe(110);
  expect(held.matrix.ty).toBe(56);
  expect(held.zIndex).toBe(-1);
  const box = attachmentBox2D(held, { width: 10, height: 4 }, 0, 0);
  expect(box.left).toBeCloseTo(90);
  expect(box.top).toBeCloseTo(56);
  expect(resolveAttachment2D({ ...host, pivotX: 13, visible: false }, item)).toMatchObject({
    visible: false,
    matrix: { tx: 96 },
  });
  expect(() => resolveAttachment2D({ ...host, sockets: {} }, item)).toThrow(/axe.*grip/);
});
test("a recorded outfit follows a bone across skin switches, detach and actor slot reuse", () => {
  const { app, world, anim, entity } = setup();
  const actor = entity();
  const bone = spawnBone(world, {
    name: "hand",
    parent: actor,
    x: 10,
    y: 20,
    rotation: Math.PI / 2,
  });
  const sampler = new AttachmentSampler2D(app);
  const held = { id: "hammer", socket: "grip", order: 4 };
  const wield = () => sampler.sample(actor, "hand", 1, held);
  const equip = (x: number) =>
    anim.defineSkinSet(
      "grip" + x,
      compileSkinSet({ parts: { hand: { sockets: { grip: { x, y: 0 } } } } }, "look"),
    );
  const first = equip(10),
    next = equip(20);
  world.add(actor, SkinSet, { set: first });
  app.step();
  const before = world.snapshot();
  expect(wield().matrix.ty).toBeCloseTo(30);
  world.setField(actor, SkinSet, "set", next);
  app.step();
  expect(wield().matrix.ty).toBeCloseTo(40);
  world.setField(actor, SkinSet, "set", 0);
  app.step();
  expect(wield).toThrow("hammer");
  world.destroyImmediate(bone);
  world.destroyImmediate(actor);
  const replacement = entity();
  expect(entitySlot(replacement)).toBe(entitySlot(actor));
  expect(wield).toThrow("missing actor");
  expect(() => sampler.sample(replacement, "hand", 1, held)).toThrow("missing part");
  world.restore(before);
  expect(wield().matrix.ty).toBeCloseTo(30);
});

test("the displayed sprite drives a helmet and both hands through flip, squash and frame changes", () => {
  const { app, world, entity } = setup();
  try {
    const actor = entity();
    const body = entity(actor, "body");
    world.set(actor, Transform2D, { x: 100, y: 50, scaleX: 2, scaleY: 2 });
    world.add(actor, Squash2D, { value: 0.2, frequency: 0 });
    world.add(body, Sprite, { texture: 1, flipX: true, zIndex: 4 });
    app.step();
    const sampler = new AttachmentSampler2D(app);
    const read = (socket: string, order: number) =>
      sampler.sample(actor, "body", 1, { id: socket, socket, order }, (texture) => ({
        width: 40,
        height: 20,
        trimX: texture === 1 ? 4 : 0,
        trimY: 2,
        sockets: { head: { x: 16, y: 0 }, left: { x: 6, y: 8 }, right: { x: 26, y: 8 } },
      }));
    expect(read("head", 1).matrix.ty).toBeCloseTo(37.2);
    expect(read("left", -1).matrix.tx).toBeCloseTo(125);
    expect(read("right", 2).matrix.tx).toBeCloseTo(75);
    expect(read("right", 2).zIndex).toBe(6);
    world.set(body, Sprite, { texture: 2, anchorX: 0.25, flipX: false });
    app.step();
    expect(read("left", -1).matrix.tx).toBeCloseTo(90);
    expect(read("right", 2).matrix.tx).toBeCloseTo(140);
    world.setField(body, Sprite, "visible", false);
    expect(read("head", 1).visible).toBe(false);
  } finally {
    world.dispose();
  }
});
