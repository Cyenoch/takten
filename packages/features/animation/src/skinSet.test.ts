import { expect, test } from "bun:test";
import { Sprite } from "@takten/sprite";
import { Transform2D } from "@takten/transform";

import {
  compileAnimations,
  compileSkin,
  compileSkinSet,
  parseSkinSet,
  skinSetConflicts,
} from "./documents";
import { AnimationPlayer, SkinnedMesh2D, SkinSet } from "./index";
import { clip, schema, setup, trace } from "./testing";

const set = (doc: Parameters<typeof compileSkinSet>[0]) => compileSkinSet(doc, "test.skinset.json");

function knight() {
  const s = setup();
  const { world, anim, assets, entity } = s;
  const walk = clip({
    loop: "loop",
    tracks: { "Transform2D.x": { keys: { 0: 0, 1: 60 } } },
    events: { step: { event: "Hit", keys: { 0.5: { damage: 1 } } } },
  });
  const e = entity();
  const [hat, cape] = [entity(e, "hat"), entity(e, "cape")];
  world.add(hat, Sprite);
  world.add(cape, SkinnedMesh2D);
  world.add(e, AnimationPlayer, { clip: anim.defineClip("walk", walk) });
  for (const [name, width] of [
    ["long", 20],
    ["short", 10],
  ] as const) {
    const corner = (x: number, y: number) => ({ x, y, u: 0, v: 0, bones: { hat: 1 } });
    const vertices = { a: corner(0, 0), b: corner(width, 0), c: corner(0, width) };
    anim.defineSkin(name, compileSkin({ vertices, triangles: { t: "a b c" } }, name));
  }
  anim.defineSkinSet(
    "iron",
    set({
      parts: {
        hat: { texture: "helmet.png", anchorY: 1 },
        cape: { skin: "long", texture: "cape.png" },
        sword: { texture: "sword.png" },
      },
    }),
  );
  anim.defineSkinSet("bare", set({ parts: { hat: { texture: null }, cape: { skin: "short" } } }));
  world.add(e, SkinSet, { set: anim.skinSet("iron") });
  const wear = (name: string) => world.setField(e, SkinSet, "set", anim.skinSet(name));
  const look = () => {
    const { texture, anchorX, anchorY } = world.get(hat, Sprite);
    const mesh = world.get(cape, SkinnedMesh2D);
    const name = (handle: number) => (handle === 0 ? "" : assets.nameOf(handle));
    return [name(texture), anchorX, anchorY, name(mesh.skin), name(mesh.texture)];
  };
  return { ...s, e, hat, wear, look };
}

const IRON = ["helmet.png", 0.5, 1, "long", "cape.png"];
// The cape's texture is not named, so it stays.
const BARE = ["", 0.5, 0.5, "short", "cape.png"];

test("another set changes the parts and not what plays, and a rollback brings the old look back", () => {
  const [plain, changed] = [knight(), knight()];
  const { app, world, look, wear } = changed;
  app.stepN(20);
  plain.app.stepN(20);
  expect(look()).toEqual(IRON);
  const before = world.snapshot();
  wear("bare");
  const x = () => [plain.x(plain.e), changed.x(changed.e)];
  const played: string[] = [];
  for (let i = 0; i < 30; i++) {
    const [a, b] = [trace(plain.app, 1), trace(app, 1)].map((t) =>
      (t[0] as string).split(" ").slice(1),
    );
    expect(b).toEqual(a as string[]);
    played.push(...(b as string[]));
    const [ours, theirs] = x();
    expect(theirs).toBe(ours as number);
    expect(look()).toEqual(BARE);
  }
  expect(played).toContain("1:hit");
  const after = world.stateHash();
  world.restore(before);
  expect(look()).toEqual(IRON);
  app.step();
  expect(look()).toEqual(IRON);
  world.restore(before);
  wear("bare");
  app.stepN(30);
  expect(world.stateHash()).toBe(after);
});

test("a part added later is dressed on request, and an edited set reaches everyone who wears it", () => {
  const { app, world, anim, assets, entity, e, look } = knight();
  app.step();
  const sword = entity(e, "sword");
  world.add(sword, Sprite);
  world.setField(e, SkinSet, "shown", 0);
  app.step();
  expect(assets.nameOf(world.getField(sword, Sprite, "texture"))).toBe("sword.png");
  anim.replaceSkinSet("iron", set({ parts: { hat: { texture: "crown.png" } } }));
  app.step();
  expect(look().slice(0, 3)).toEqual(["crown.png", 0.5, 0.5]);
});

test("a clip that writes the same texture wins while it plays, and the compiler names both files", async () => {
  const { app, world, anim, assets, e, hat, wear } = knight();
  const blink = { tracks: { "hat:Sprite.texture": { keys: { 0: "open.png", 0.1: "shut.png" } } } };
  app.step();
  world.setField(e, AnimationPlayer, "clip", anim.defineClip("blink", clip(blink as never)));
  app.step();
  wear("bare");
  app.step();
  expect(assets.nameOf(world.getField(hat, Sprite, "texture"))).toBe("open.png");
  expect(world.getField(hat, Transform2D, "x")).toBe(0);

  const files: Record<string, string> = {
    "blink.clip.json": JSON.stringify(blink),
    "iron.skinset.json": JSON.stringify({ parts: { hat: { texture: "a.png" } } }),
    "other.skinset.json": JSON.stringify({ parts: { head: { texture: "b.png" } } }),
  };
  const read = async (path: string) => files[path] as string;
  const conflicts = skinSetConflicts(await compileAnimations(schema, read, Object.keys(files)));
  expect(conflicts).toHaveLength(1);
  expect(conflicts[0]).toMatchObject({
    file: "blink.clip.json",
    path: "/tracks/hat:Sprite.texture",
  });
  expect(conflicts[0]?.message).toContain("iron.skinset.json");
});

test("a set with an anchor and no texture, or an empty part, is rejected with its place", () => {
  const parse = (parts: object) => () => parseSkinSet(JSON.stringify({ parts }), "bad");
  expect(parse({ hat: { anchorX: 0 } })).toThrow("#/parts/hat/anchorX: belongs to the texture");
  expect(parse({ hat: {} })).toThrow("#/parts/hat/texture: expected a texture");
  expect(parse({})).toThrow("#/parts: must not be empty");
});
