import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { addTransform, Transform2D } from "@takten/transform";
import { Tide, Phase, Foe, Bolt } from "../src/game";
import { route } from "./route";

test("two lethal shots in one step award one bounty and leave the second shot flying", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { world } = game.app;
    game.hold("swap");
    game.step();
    const foe = game.entities(Foe)[0]!;
    const { x, y } = world.get(foe, Transform2D);
    world.setField(foe, Foe, "hp", 1);
    for (let i = 0; i < 2; i++) {
      const shot = world.spawn();
      addTransform(world, shot, { x: x - 1, y });
      world.add(shot, Bolt, { damage: 1, vx: 1 });
    }
    game.step();
    expect(world.resource(Tide).pearls).toBe(2);
    expect(game.entities(Bolt)).toHaveLength(1);
  } finally {
    await game.close();
  }
});

test("two local divers defeat the king through cover and restart without old shots", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    for (const [steps, actions] of route) {
      game.holdActions(actions);
      game.step(steps);
    }
    const state = game.app.world.resource(Tide);
    expect(state.phase).toBe(Phase.Won);
    expect(state.partner).toBe(true);
    expect(state.blocks).toBeGreaterThan(0);
    expect(state.pearls).toBe(34);
    game.hold("retry");
    game.step();
    expect(state.phase).toBe(Phase.Ready);
    expect(game.entities(Bolt)).toHaveLength(0);
    expect(game.entities(Foe)).toHaveLength(0);
  } finally {
    await game.close();
  }
});

test("standing in the open loses and retry clears the wave", async () => {
  const g = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    for (let i = 0; i < 3; i++) {
      g.hold("swap");
      g.step();
      g.hold("swap", false);
      g.step(1100);
      const state = g.app.world.resource(Tide);
      expect(state.phase).toBe(Phase.Lost);
      g.hold("retry");
      g.step();
      expect(g.entities(Foe)).toHaveLength(0);
      expect(g.entities(Bolt)).toHaveLength(0);
      expect(state.pearls).toBe(0);
      g.hold("retry", false);
    }
  } finally {
    await g.close();
  }
});
