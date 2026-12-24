import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { currentSceneContext } from "@takten/scene/runtime";
import { addTransform3D, Transform3D } from "@takten/transform";
import { uiKey, UiApi, type UiNode } from "@takten/ui";
import { trajectory } from "./grenades";
import { Detonated, Frag, Round, Soldier, Supply, relayEntity } from "./state";

test("a throw follows its preview and holding aim through recovery cannot fire the rifle", async () => {
  const game = await createTestGame(import.meta.dir, {
    scene: "scenes/relay.scene",
    seed: 42,
    record: false,
  });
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
    const game = await createTestGame(import.meta.dir, {
      scene: "scenes/relay.scene",
      seed: 42,
      record: false,
    });
    try {
      const { world } = game.app;
      const player = relayEntity(world, "player");
      game.platform.input.emit({ type: "keydown", code: "Enter" });
      game.step(4);
      const entities = currentSceneContext(world)!.instance!.entities;
      const first = entities.get("bot1")!;
      const second = entities.get("bot2")!;
      world.set(player, Transform3D, { x: 0, z: 17 });
      world.set(player, Soldier, { aimX: 0, aimZ: visible ? -1 : 1 });
      game.step();
      game.app.frame(0);
      world.set(player, Soldier, { aimX: 0, aimZ: visible ? 1 : -1 });
      world.set(first, Transform3D, { x: 1, z: 22 });
      world.set(second, Transform3D, { x: 3.5, z: 22 });
      world.set(second, Soldier, { armor: 0 });
      const frag = world.spawn();
      addTransform3D(world, frag, { x: 0, y: 0.12, z: 22 });
      world.add(frag, Frag, { fuse: 1 });
      game.step();
      const round = world.get(world.query(Round).first(), Round);
      game.step();
      game.app.frame(0);
      const feedback = (node: UiNode): number[] =>
        node.name === "FloatingNumbers"
          ? (node.labels?.items ?? [])
              .filter((item) => item.visible)
              .map((item) => Number(item.text))
          : node.children.flatMap(feedback);
      expect(feedback(game.app.get(UiApi).root).sort((a, b) => a - b)).toEqual(
        visible ? [65, 150] : [],
      );
      expect(round.lastKill).toBe(round.elapsed);
      expect(round.hit).toBe(round.elapsed);
      expect(world.get(second, Soldier).health).toBe(35);
      if (visible) {
        // Kill marker on bot1 (slot 1, 150 dealt) must not be overwritten by bot2's normal wound in the same step.
        expect(round.hitSlot).toBe(1);
        expect(round.hitPoints).toBe(150);
        expect(round.hitKind).toBe("killed");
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

test("live grenades finish cleanly after round end instead of freezing mid-air", async () => {
  const game = await createTestGame(import.meta.dir, {
    scene: "scenes/relay.scene",
    seed: 42,
    record: false,
  });
  try {
    const { world } = game.app;
    game.platform.input.emit({ type: "keydown", code: "Enter" });
    game.step(4);
    const frag = world.spawn();
    addTransform3D(world, frag, { x: 0, y: 1.5, z: 10 });
    world.add(frag, Frag, { vx: 4, vy: 2, vz: 0, fuse: 5 });
    world.setField(world.query(Round).first(), Round, "phase", "victory");
    const startX = world.getField(frag, Transform3D, "x");
    game.step(2);
    expect(world.getField(frag, Transform3D, "x")).toBeGreaterThan(startX);
    game.step(4);
    expect(world.query(Frag).count()).toBe(0);
  } finally {
    await game.close();
  }
});

test("bot elimination drops loot, smart auto-pickup stows minor-scratch medkits, and buffered dash fires on cooldown", async () => {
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
    game.step(4);
    platform.input.emit({ type: "keyup", code: "Enter" });

    // Bot elimination via grenade spawns a nearby Supply drop.
    const entities = currentSceneContext(world)!.instance!.entities;
    const targetBot = entities.get("bot1")!;
    world.set(targetBot, Transform3D, { x: 0, z: 22 });
    const suppliesBefore = world.query(Supply).count();
    const frag = world.spawn();
    addTransform3D(world, frag, { x: 0, y: 0.12, z: 22 });
    world.add(frag, Frag, { fuse: 1 });
    game.step();
    expect(world.query(Supply).count()).toBe(suppliesBefore + 1);

    // At 96 HP with bag room, walking over a medkit stows it instead of wasting 45 HP for +4 HP.
    const px = world.getField(player, Transform3D, "x");
    const pz = world.getField(player, Transform3D, "z");
    world.set(player, Soldier, { health: 96, medic: 1 });
    const med = world.spawn();
    addTransform3D(world, med, { x: px, z: pz });
    world.add(med, Supply, { kind: "medic", dropped: false });
    game.step();
    expect(world.getField(player, Soldier, "health")).toBe(96);
    expect(world.getField(player, Soldier, "medic")).toBe(2);

    // Pressing dash 3 ticks before dashWait expires buffers and triggers on recovery.
    world.setField(player, Soldier, "dashWait", 4);
    platform.input.emit({ type: "keydown", code: "ShiftLeft" });
    game.step();
    platform.input.emit({ type: "keyup", code: "ShiftLeft" });
    expect(world.getField(player, Soldier, "dash")).toBe(0);
    game.step(4);
    expect(world.getField(player, Soldier, "dash")).toBeGreaterThan(0);
  } finally {
    await game.close();
  }
});

test("bots have weapon variety, evade nearby live grenades, and restart/title actions work deterministically", async () => {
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
    game.step(4);
    platform.input.emit({ type: "keyup", code: "Enter" });

    // Bots equip varied archetypes (rifle, scatter, marksman).
    const botWeapons = new Set<string>();
    world.query(Soldier).each((id, s) => {
      if (id !== player) botWeapons.add(s.weapon);
    });
    expect(botWeapons.has("rifle")).toBe(true);
    expect(botWeapons.has("scatter")).toBe(true);
    expect(botWeapons.has("marksman")).toBe(true);

    // Bots evade a live Frag placed right next to them.
    const entities = currentSceneContext(world)!.instance!.entities;
    const evader = entities.get("bot2")!;
    const bx = world.getField(evader, Transform3D, "x");
    const bz = world.getField(evader, Transform3D, "z");
    const liveFrag = world.spawn();
    addTransform3D(world, liveFrag, { x: bx + 1.2, y: 0.12, z: bz });
    world.add(liveFrag, Frag, { fuse: 40 });
    game.step(20);
    expect(world.getField(evader, Transform3D, "x")).toBeLessThan(bx - 0.3);

    // Pause menu UI actions: "restart" reloads straight into active, "title" returns to menu.
    platform.input.emit({ type: "keydown", code: uiKey("restart") });
    game.step(2);
    platform.input.emit({ type: "keyup", code: uiKey("restart") });
    game.step(2);
    expect(world.getField(world.query(Round).first(), Round, "phase")).toBe("active");

    platform.input.emit({ type: "keydown", code: uiKey("title") });
    game.step(2);
    platform.input.emit({ type: "keyup", code: uiKey("title") });
    game.step(2);
    expect(world.getField(world.query(Round).first(), Round, "phase")).toBe("menu");
  } finally {
    await game.close();
  }
});

test("combat simulation remains bitwise deterministic across runs with the same seed", async () => {
  async function runSeed() {
    const game = await createTestGame(import.meta.dir, {
      scene: "scenes/relay.scene",
      seed: 77,
      record: false,
    });
    try {
      const { platform } = game;
      platform.input.emit({ type: "keydown", code: "Enter" });
      game.step(2);
      platform.input.emit({ type: "keyup", code: "Enter" });
      platform.input.emit({ type: "keydown", code: "KeyW" });
      platform.input.emit({ type: "keydown", code: "Space" });
      game.step(25);
      platform.input.emit({ type: "keydown", code: "ShiftLeft" });
      game.step(15);
      platform.input.emit({ type: "keyup", code: "ShiftLeft" });
      platform.input.emit({ type: "keyup", code: "Space" });
      platform.input.emit({ type: "keyup", code: "KeyW" });
      game.step(20);
      return game.stateHash;
    } finally {
      await game.close();
    }
  }
  const [first, second] = [await runSeed(), await runSeed()];
  expect(first).toBe(second);
});
