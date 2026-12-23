import { expect, test } from "bun:test";
import { perceptionStats3D } from "@takten/ai/spatial";
import { createTestGame } from "@takten/build/testing";
import { NavAgent3D, Navigation3D } from "@takten/navigation/spatial";
import { CharacterMotor3D } from "@takten/physics3d";
import { Transform3D } from "@takten/transform";

test("the harbor dispatches 32 motor-driven workers and resumes a queued patrol on the same steps", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { world } = game.app;
    const agents = world.query(NavAgent3D);
    const nav = game.app.get(Navigation3D);
    game.platform.input.emit({ type: "keydown", code: "KeyP" });
    game.step();
    game.platform.input.emit({ type: "keyup", code: "KeyP" });
    game.step();
    expect(agents.count()).toBe(32);
    const checkpoint = world.snapshot();
    const ids = Array.from({ length: 32 }, (_, i) => agents.seek(i));
    const starts = ids.map((id) => world.getField(id, Transform3D, "x"));
    function move() {
      const trace = [];
      for (let i = 0; i < 48; i++) {
        game.step();
        const { starts, expanded } = nav.stats;
        expect(starts).toBeLessThanOrEqual(8);
        expect(expanded).toBeLessThanOrEqual(32);
        expect(perceptionStats3D(world).rays).toBeLessThanOrEqual(8);
        trace.push(game.stateHash);
      }
      return trace;
    }
    const uninterrupted = move();
    for (const [i, id] of ids.entries()) {
      expect(Math.abs(world.getField(id, Transform3D, "x") - starts[i]!)).toBeGreaterThan(0.03);
      expect(world.getField(id, CharacterMotor3D, "step")).toBe(game.stepIndex);
    }
    world.restore(checkpoint);
    expect(move()).toEqual(uninterrupted);
  } finally {
    await game.close();
  }
});
