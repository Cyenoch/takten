import { expect, test } from "bun:test";
import { Read, type EntityId } from "@takten/ecs";
import { inputResource } from "@takten/input";
import { formatSyncFault, syncTest } from "@takten/net/synctest";
import { Velocity2D } from "@takten/physics2d";
import { Transform2D } from "@takten/transform";
import { uiKey } from "@takten/ui";

import { actions } from "./actions";
import { Hit, Phase, Puck, Weight } from "./components";
import { Lobby } from "./lobby";
import { WINS } from "./match";
import { createBot, matchOf, openGame } from "./game.test-support";

/** Two people at one keyboard play until somebody has won. Returns the input of every step. */
async function playMatch() {
  const game = await openGame();
  const { app, press } = game;
  app.get(Lobby).playLocal();
  const bots = [0, 1].map((seat) => createBot(app, press, { seat, seed: 120 + seat }));
  const inputs: Uint8Array[] = [];
  const hurt = [0, 0];
  app.onStepEvent(Hit, ({ seat }) => void (hurt[seat] = (hurt[seat] ?? 0) + 1));
  while (!matchOf(app).over && app.stepIndex < 60 * 600) {
    for (const bot of bots) bot();
    app.step();
    inputs.push(app.world.rawResource(inputResource(actions)).slice());
  }
  return { ...game, inputs, hurt, hash: app.world.stateHash() };
}

test("a match of two on one keyboard ends with a winner, and a rematch starts from zero", async () => {
  const { app, press, hurt } = await playMatch();
  const { winner, score, phase } = matchOf(app);
  expect(phase).toBe(Phase.MatchOver);
  expect(score[winner]).toBe(WINS);
  expect(Math.min(...hurt)).toBeGreaterThan(0);

  press(uiKey("rematch"), true);
  app.stepN(60);
  expect(matchOf(app)).toMatchObject({ phase: Phase.Countdown, round: 1, score: [0, 0] });
});

test("a whole match computes the same when every step runs again after a rollback", async () => {
  const { inputs, hash } = await playMatch();
  const { app } = await openGame();
  app.get(Lobby).playLocal();
  app.setStepHookEnabled("input.sample", false);
  const fault = syncTest(app, {
    steps: inputs.length,
    depth: 12,
    input: (_app, step) =>
      app.world.rawResource(inputResource(actions)).set(inputs[step] as Uint8Array),
  });
  expect(fault && formatSyncFault(fault)).toBeUndefined();
  expect(app.world.stateHash()).toBe(hash);
}, 120_000);

test("a rope that is reeled in across a post does not shoot the weight off", async () => {
  for (const beside of [0, 1, 3, 6]) {
    const { app, press } = await openGame();
    const { world } = app;
    app.get(Lobby).playLocal();
    while (matchOf(app).phase !== Phase.Fight) app.step();
    const post = { x: -110, y: -70 };
    world.query(Read(Puck)).each((eid, { seat }) => {
      if (seat === 0) world.set(eid, Transform2D, { x: post.x - 33, y: post.y });
    });
    const weights: EntityId[] = [];
    world.query(Read(Weight)).each((eid, { seat }) => {
      if (seat !== 0) return;
      world.set(eid, Transform2D, { x: post.x + 31, y: post.y + beside });
      weights.push(eid);
    });
    press("Space", true);
    let fastest = 0;
    for (let step = 0; step < 60; step++) {
      app.step();
      const { vx, vy } = world.get(weights[0] as EntityId, Velocity2D);
      fastest = Math.max(fastest, Math.hypot(vx, vy));
    }
    // Swung by hand it reaches about 400, and more than 1100 when the rope stores up the force.
    expect(fastest).toBeLessThan(500);
  }
});
