import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { detHypot } from "@takten/math";
import { NavAgent3D, setDestination3D } from "@takten/navigation/spatial";
import { CharacterMotor3D, Physics3D, claimMotor3D, driveMotor3D } from "@takten/physics3d";
import { currentSceneContext } from "@takten/scene/runtime";
import { Transform3D } from "@takten/transform";
import { relayEntity } from "./state";

// A cold test process builds the full relay navigation surface and authored assets.
test("a Frostline dash replays from the authored capsule and leaves both actors' navigation settings intact", async () => {
  const game = await createTestGame(import.meta.dir, {
    scene: "scenes/relay.scene",
    seed: 42,
    record: false,
  });
  try {
    const { app, platform } = game;
    const { world } = app;
    const hero = relayEntity(world, "player");
    const bot = currentSceneContext(world)!.instance!.entities.get("bot1")!;
    const physics = app.get(Physics3D);
    world.setField(hero, CharacterMotor3D, "acceleration", 27);
    world.setField(bot, CharacterMotor3D, "acceleration", 18);
    platform.input.emit({ type: "keydown", code: "Enter" });
    game.step(3);
    const motor = physics.staticMotor(hero);
    const start = motor.checkpoint();
    expect(motor.acceleration).toBe(27);
    platform.input.emit({ type: "keydown", code: "KeyW" });
    platform.input.emit({ type: "keydown", code: "ShiftLeft" });
    let state = start;
    for (let step = 0; step < 24; step++) {
      game.step();
      const m = world.get(hero, CharacterMotor3D);
      expect(m.acceleration).toBe(27);
      expect(m.intentAcceleration).toBe(step < 12 ? 0 : 27);
      expect(world.getField(bot, CharacterMotor3D, "acceleration")).toBe(18);
      state = motor.advance(state, m.desiredX, m.desiredZ, m.intentAcceleration, app.stepDt);
      expect(state).toEqual(motor.checkpoint());
      expect(state.center.z).toBe(world.getField(hero, Transform3D, "z"));
      if (step === 12) expect(m.vz).toBeCloseTo(-14 + 27 / 60, 6);
    }
    expect(state.center.z).toBeCloseTo(12.8 + 0.44 + 0.016, 2);
    app.setSystemEnabled("update", "frostline.battle", false);
    physics.teleport(hero, { x: 0, y: 0.84, z: 22 }, "clear");
    physics.teleport(bot, { x: 5, y: 0.84, z: 22 }, "clear");
    game.step(3);
    world.add(hero, NavAgent3D, { drive: true, speed: 3, footOffset: 0.84 });
    for (const id of [hero, bot]) {
      const at = world.get(id, Transform3D);
      setDestination3D(world, id, [at.x + 3, 0, at.z]);
    }
    game.step(3);
    expect(world.getField(hero, NavAgent3D, "status")).toBe("walking");
    expect(world.getField(bot, NavAgent3D, "status")).toBe("walking");
    const before = world.get(bot, CharacterMotor3D);
    for (const id of [hero, bot]) {
      const route = world.getField(id, NavAgent3D, "motor");
      expect(route).toBeGreaterThan(0);
      const manual = claimMotor3D(world, id, 1);
      expect(driveMotor3D(world, id, route, { x: 0, z: 0 })).toBe(false);
      expect(
        driveMotor3D(world, id, manual, { x: 14, z: 0, acceleration: id === hero ? 0 : undefined }),
      ).toBe(true);
    }
    game.step();
    expect(world.getField(hero, CharacterMotor3D, "vx")).toBe(14);
    const after = world.get(bot, CharacterMotor3D);
    expect(detHypot(after.vx - before.vx, after.vz - before.vz)).toBeCloseTo(18 / 60, 8);
    for (const id of [hero, bot]) {
      expect(world.getField(id, NavAgent3D, "motor")).toBe(0);
      const at = world.get(id, Transform3D);
      setDestination3D(world, id, [at.x - 3, 0, at.z]);
    }
    game.step(3);
    expect(world.get(hero, CharacterMotor3D)).toMatchObject({
      owner: 2,
      acceleration: 27,
      intentAcceleration: 27,
    });
    expect(world.get(bot, CharacterMotor3D)).toMatchObject({
      owner: 2,
      acceleration: 18,
      intentAcceleration: 18,
    });
  } finally {
    await game.close();
  }
}, 30_000);
