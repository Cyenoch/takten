import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { Physics3D } from "@takten/physics3d";
import { currentSceneContext } from "@takten/scene/runtime";
import { Transform3D } from "@takten/transform";
import { muzzleHeight, spotted } from "./sight";
import { Shot, Soldier, relayEntity } from "./state";

test("standing close to the low barricade reveals more ground but does not clear the muzzle", async () => {
  const game = await createTestGame(import.meta.dir, {
    scene: "scenes/relay.scene",
    seed: 42,
    record: false,
  });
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

test("weapon shots pass through an eliminated soldier in front of a live target and replay identically", async () => {
  async function runShot() {
    const game = await createTestGame(import.meta.dir, {
      scene: "scenes/relay.scene",
      seed: 42,
      record: false,
    });
    try {
      const { app, platform } = game;
      const { world } = app;
      const player = relayEntity(world, "player");
      platform.input.emit({ type: "keydown", code: "Enter" });
      game.step(3);
      const entities = currentSceneContext(world)!.instance!.entities;
      const fallen = entities.get("bot1")!;
      const target = entities.get("bot2")!;
      const physics = app.get(Physics3D);

      // Align player -> fallen (health = 0, collider still committed) -> live target in open snow.
      physics.teleport(player, { x: 0, y: 0.85, z: 22 }, "clear");
      physics.teleport(fallen, { x: 3, y: 0.85, z: 22 }, "clear");
      physics.teleport(target, { x: 6, y: 0.85, z: 22 }, "clear");
      game.step();

      world.set(fallen, Soldier, { health: 0 });
      world.set(target, Soldier, { health: 100, armor: 0 });
      world.set(player, Soldier, { aimX: 1, aimZ: 0, heat: 0, cooldown: 0, weapon: "rifle" });

      const shots: { victim: number; damage: number; distance: number }[] = [];
      app.onStepEvent(Shot, (ev) => {
        if (ev.owner === player) {
          shots.push({ victim: ev.victim, damage: ev.damage, distance: ev.distance });
        }
      });

      platform.input.emit({ type: "keydown", code: "Space" });
      game.step();
      platform.input.emit({ type: "keyup", code: "Space" });

      return {
        shots,
        targetHealth: world.getField(target, Soldier, "health"),
        targetX: world.getField(target, Transform3D, "x"),
        hash: world.stateHash(),
      };
    } finally {
      await game.close();
    }
  }

  const first = await runShot();
  const second = await runShot();
  expect(first.shots.length).toBeGreaterThan(0);
  expect(first.shots[0]!.damage).toBeGreaterThan(0);
  expect(first.targetHealth).toBeLessThan(100);
  expect(second).toEqual(first);
});
