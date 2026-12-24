import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { Physics3D } from "@takten/physics3d";
import { muzzleHeight, spotted } from "./sight";
import { Soldier, relayEntity } from "./state";

test("standing close to the low barricade reveals more ground but does not clear the muzzle", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    game.platform.input.emit({ type: "keydown", code: "Enter" });
    game.frame(3);
    const { app } = game;
    const hero = app.world.get(relayEntity(app.world, "player"), Soldier);
    const physics = app.get(Physics3D);
    // The spawn barricade spans z=12..12.8 and rises 1.3 m.
    expect(spotted(physics, 1, 17, hero, 1, 5, 0.025)).toBe(false);
    expect(spotted(physics, 1, 13.4, hero, 1, 5, 0.025)).toBe(true);
    expect(spotted(physics, 1, 13.4, hero, 1, 11)).toBe(true);
    expect(spotted(physics, 1, 13.4, hero, 1, 11, muzzleHeight, muzzleHeight)).toBe(false);
    expect(spotted(physics, 5, 17, hero, 5, 7)).toBe(false);
    // Out-of-range targets beyond sight (15m) are rejected; close-quarters behind player (<= 3.25m) remain visible.
    expect(spotted(physics, 1, 17, hero, 1, 1)).toBe(false);
    expect(spotted(physics, 1, 17, hero, 1, 19.5)).toBe(true);
  } finally {
    await game.close();
  }
});
