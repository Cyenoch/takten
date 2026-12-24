import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { Transform3D } from "@takten/transform";
import { Round, Soldier, relayEntity } from "./state";

test("two thumbs can walk, aim while moving, push through the fire ring and pull back to track silently", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { app, platform } = game;
    platform.setViewport({ width: 693, height: 390, devicePixelRatio: 2 });
    const player = relayEntity(app.world, "player");
    const hero = () => app.world.get(player, Soldier);
    const z = () => app.world.getField(player, Transform3D, "z");
    const touch = (
      type: "pointerdown" | "pointermove" | "pointerup",
      id: number,
      x: number,
      y: number,
    ) =>
      platform.input.emit({
        type,
        pointerType: "touch",
        id,
        x,
        y,
        buttons: type === "pointerup" ? 0 : 1,
      });
    platform.input.emit({ type: "keydown", code: "Enter" });
    game.frame(3);
    platform.input.emit({ type: "keyup", code: "Enter" });
    const start = z();
    touch("pointerdown", 1, 83, 294);
    touch("pointerdown", 2, 611, 294);
    game.frame();
    touch("pointermove", 1, 83, 248);
    touch("pointermove", 2, 602, 294);
    game.frame(8);
    expect(hero().rifle).toBe(30);
    touch("pointermove", 2, 601, 294);
    game.frame();
    expect(hero().aimX).toBeLessThan(-0.8);
    touch("pointermove", 2, 611, 258);
    game.frame(10);
    expect(hero().aimZ).toBeLessThan(-0.8);
    expect(hero().rifle).toBe(30);
    touch("pointermove", 2, 569, 294);
    game.frame();
    expect(hero().rifle).toBe(29);
    touch("pointermove", 2, 575, 294);
    game.frame(10);
    expect(hero().rifle).toBeLessThan(29);
    expect(z()).toBeLessThan(start);
    touch("pointermove", 2, 542, 294);
    game.frame(10);
    expect(app.world.getField(player, Round, "heading")).toBe(0);
    expect(hero().weapon).toBe("rifle");
    const remaining = hero().rifle;
    expect(remaining).toBeLessThan(29);
    touch("pointermove", 2, 611, 324);
    game.frame(12);
    expect(hero().aimZ).toBeGreaterThan(0.8);
    expect(hero().rifle).toBe(remaining);
    touch("pointermove", 2, 575, 294);
    game.frame(8);
    expect(hero().rifle).toBe(remaining);
    touch("pointermove", 2, 542, 294);
    game.frame();
    expect(hero().rifle).toBe(remaining - 1);
    touch("pointermove", 1, 83, 340);
    const beforeRelease = z();
    touch("pointerup", 2, 542, 294);
    game.frame(10);
    expect(hero().rifle).toBe(remaining - 1);
    expect(z()).toBeGreaterThan(beforeRelease);
    touch("pointerup", 1, 83, 340);
    platform.input.emit({ type: "keydown", code: "Digit4" });
    game.frame();
    platform.input.emit({ type: "keyup", code: "Digit4" });
    touch("pointerdown", 3, 611, 294);
    touch("pointermove", 3, 620, 294);
    game.frame();
    expect(hero().aimX).toBeLessThan(0);
    touch("pointerup", 3, 620, 294);
    game.frame();
    expect(hero().busy).toBe(0);
    touch("pointerdown", 4, 611, 294);
    touch("pointermove", 4, 621, 294);
    game.frame();
    expect(hero().aimX).toBeCloseTo(1);
    touch("pointerup", 4, 621, 294);
    game.frame();
    expect(hero().busy).toBeGreaterThan(0);
  } finally {
    await game.close();
  }
});
