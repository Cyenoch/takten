import { expect, test } from "bun:test";
import { defineComponent, i32 } from "@takten/ecs";
import { createApp, type App } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { inputResource } from "@takten/input";

import { actionsInput } from "./actionsInput";
import { writeSeats } from "./plugin";
import { formatSyncFault, syncTest } from "./syncTest";
import { arenaActions, arenaMachine } from "./arena.test-support";

const Score = defineComponent("SyncScore", { points: i32(0) });

function game(inWorld: boolean) {
  const app = buildTestApp(
    createApp({ rollback: true }).use({
      name: "game",
      build: (b) =>
        b.component(Score).system("update", "game.score", ({ world }) => {
          let points = 0;
          const scores = world.query(Score);
          return () => {
            scores.each((eid) => {
              if (world.tick < 20) return;
              points = inWorld ? world.getField(eid, Score, "points") + 1 : points + 1;
              world.setField(eid, Score, "points", points);
            });
          };
        }),
    }),
  );
  app.world.add(app.world.spawn(), Score);
  return app;
}

test("a counter outside the World is found with the step and the field", () => {
  expect(syncTest(game(true), { steps: 600, depth: 8 })).toBeUndefined();
  const fault = syncTest(game(false), { steps: 600, depth: 8 });
  if (!fault) throw new Error("not found");
  const start = game(false);
  while (start.world.tick < 20) start.step();
  expect(fault.step).toBe(start.stepIndex);
  expect(formatSyncFault(fault)).toContain("SyncScore.points was 1, then 2");
});

test("two players in the arena, with physics, tiles and audio, pass", () => {
  const { app, play, impacts, tiles } = arenaMachine(3);
  const { sample, write } = actionsInput(arenaActions);
  app.setStepHookEnabled("input.sample", false);
  const blocks: Uint8Array[] = [];
  const input = (_app: App, step: number) => {
    writeSeats(app, 3);
    let block = blocks[step];
    if (!block) {
      play();
      block = new Uint8Array(inputResource(arenaActions).byteLength / 2);
      sample(app, step, block);
      blocks[step] = block;
    }
    // The other player does the same, a little later.
    write(app, 0, block);
    write(app, 1, blocks[Math.max(0, step - 20)] as Uint8Array);
  };
  expect(syncTest(app, { steps: 900, depth: 8, input })).toBeUndefined();
  expect(impacts().length).toBeGreaterThan(5);
  expect(tiles().broken).toBeGreaterThan(0);
});
