import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { currentSceneContext } from "@takten/scene/runtime";
import { addTransform3D, Transform3D } from "@takten/transform";
import { trajectory } from "./grenades";
import { Detonated, Frag, Round, Soldier, relayEntity } from "./state";

test("a throw follows its preview and holding aim through recovery cannot fire the rifle", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { app, platform } = game;
    const { world } = app;
    const player = relayEntity(world, "player");
    const hero = () => world.get(player, Soldier);
    const grenades = world.query(Frag);
    const blasts: { x: number; z: number }[] = [];
    app.onStepEvent(Detonated, ({ x, z }) => blasts.push({ x, z }));
    const down = (code: string) => platform.input.emit({ type: "keydown", code });
    const up = (code: string) => platform.input.emit({ type: "keyup", code });
    down("Enter");
    game.frame();
    up("Enter");
    down("Digit4");
    game.frame();
    up("Digit4");

    // A short drag that returns to the stick's centre cancels the throw.
    const touch = (type: "pointerdown" | "pointermove" | "pointerup", x: number) => {
      platform.input.emit({
        type,
        x,
        y: 340,
        pointerType: "touch",
        id: 1,
        buttons: type === "pointerup" ? 0 : 1,
      });
      game.frame();
    };
    touch("pointerdown", 904);
    touch("pointermove", 944);
    expect(hero().aimX).toBeCloseTo(1);
    touch("pointermove", 904);
    touch("pointerup", 904);
    expect(hero().busy).toBe(0);
    expect(hero().grenade).toBe(2);

    down("ArrowLeft");
    game.step();
    const target = trajectory(app, world.get(player, Transform3D), hero()).at(-1)!;
    expect(target.x).toBeLessThan(-10);
    down("Space");
    game.step();
    up("ArrowLeft");
    down("ArrowRight");
    game.step(14);
    expect(hero().aimX).toBeCloseTo(-1);
    expect(hero().grenade).toBe(2);
    expect(grenades.count()).toBe(0);
    game.step();
    expect(hero().grenade).toBe(1);
    expect(grenades.count()).toBe(1);
    game.step(77);
    expect(hero().weapon).toBe("rifle");
    expect(hero().rifle).toBe(30);
    expect(blasts).toHaveLength(0);
    game.step();
    expect(blasts).toHaveLength(1);
    expect(blasts[0]!.x).toBeCloseTo(target.x, 3);
    expect(blasts[0]!.z).toBeCloseTo(target.z, 3);
    expect(grenades.count()).toBe(0);
    up("Space");
    up("ArrowRight");
    game.step();
    down("Space");
    game.step();
    expect(hero().rifle).toBe(29);
  } finally {
    await game.close();
  }
});

for (const visible of [true, false]) {
  test(`blast feedback respects each target's result and line of sight (visible=${visible})`, async () => {
    const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
    try {
      const { world } = game.app;
      const player = relayEntity(world, "player");
      game.platform.input.emit({ type: "keydown", code: "Enter" });
      game.step(4);
      const entities = currentSceneContext(world)!.instance!.entities;
      const first = entities.get("bot1")!;
      const second = entities.get("bot2")!;
      world.set(player, Transform3D, { x: 0, z: 17 });
      world.set(player, Soldier, { aimX: 0, aimZ: visible ? 1 : -1 });
      world.set(first, Transform3D, { x: 1, z: 22 });
      world.set(second, Transform3D, { x: 3.5, z: 22 });
      world.set(second, Soldier, { armor: 0 });
      const frag = world.spawn();
      addTransform3D(world, frag, { x: 0, y: 0.12, z: 22 });
      world.add(frag, Frag, { fuse: 1 });
      game.step();
      const round = world.get(player, Round);
      expect(round.lastKill).toBe(round.elapsed);
      expect(round.hit).toBe(round.elapsed);
      expect(world.get(second, Soldier).health).toBe(35);
      if (visible) {
        expect(round.hitSlot).toBe(2);
        expect(round.hitPoints).toBe(65);
        expect(round.hitKind).toBe("normal");
        expect(round.hitAt).toBe(round.elapsed);
      } else {
        expect(round.hitAt).toBe(0);
        expect(round.hitPoints).toBe(0);
      }
    } finally {
      await game.close();
    }
  });
}
