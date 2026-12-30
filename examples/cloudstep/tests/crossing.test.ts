import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { CharacterMotor2D, CharacterController2D } from "@takten/physics2d";
import { Transform2D } from "@takten/transform";
import { Run } from "../src/game";
import { route } from "./route";

test("grace, buffered jump, attack and lift reproduce through a corrected landing", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42 });
  try {
    const world = game.app.world;
    const hero = game.entities(CharacterMotor2D)[0]!;
    const landings: number[] = [],
      jumps: number[] = [];
    for (const [steps, actions] of route) {
      game.holdActions(actions);
      for (let n = 0; n < steps; n++) {
        game.step();
        const motor = world.get(hero, CharacterMotor2D);
        if (motor.landed) landings.push(game.stepIndex);
        if (motor.takeoff) jumps.push(game.stepIndex);
        if (game.stepIndex === 89)
          expect(world.getField(hero, CharacterController2D, "grounded")).toBe(false);
        if (game.stepIndex === 129) {
          expect(motor.buffered).toBeGreaterThan(0);
          const landing = game.stateHash;
          game.goTo(121);
          game.hold("jump", false);
          game.step(8);
          expect(game.stateHash).not.toBe(landing);
          expect(game.app.world.getField(hero, CharacterMotor2D, "buffered")).toBe(0);
          game.goTo(121);
          game.step(3);
          game.hold("jump");
          game.step(5);
          expect(game.stateHash).toBe(landing);
        }
        if (game.stepIndex === 238) expect(motor.carryY).toBeCloseTo(-1);
      }
    }
    expect(landings).toEqual([3, 129, 169, 234, 302]);
    expect(jumps).toEqual([90, 130, 202, 261]);
    expect(world.resource(Run).won).toBe(true);
  } finally {
    await game.close();
  }
});

test("the hornet sends the runner to the flag and a new run clears progress", async () => {
  const g = await createTestGame(import.meta.dir, { seed: 42 });
  try {
    const hero = g.entities(CharacterMotor2D)[0]!;
    for (let attempt = 0; attempt < 3; attempt++) {
      g.hold("restart", false);
      for (const [steps, actions] of route) {
        if (actions.strike) break;
        g.holdActions(actions);
        g.step(steps);
      }
      for (let i = 0; i < 30 && !g.app.world.resource(Run).falls; i++) g.step();
      const state = g.app.world.resource(Run);
      expect(state.falls).toBe(1);
      expect(state.checkpoint).toBe(true);
      expect(g.app.world.getField(hero, Transform2D, "x")).toBeCloseTo(395.2);
      g.hold("move.right", false);
      g.hold("restart");
      g.step();
      expect(state.checkpoint).toBe(false);
      expect(state.falls).toBe(0);
      expect(g.entities(CharacterMotor2D)).toHaveLength(1);
    }
  } finally {
    await g.close();
  }
});
