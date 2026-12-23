import type { EntityId } from "@takten/ecs";
import { assetsPlugin } from "@takten/assets";
import { createApp, type App, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { createRng, detHypot } from "@takten/math";
import { Collider2D, physics2dPlugin, ShapeKind } from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";

import {
  Ai,
  AiAgent,
  aiPlugin,
  cooldown,
  defineBrain,
  makeNoise,
  option,
  perceptionPlugin,
  priority,
  Senses,
  sequence,
  utility,
} from "../src";

const SIZE = 2000;

export const hunter = defineBrain({
  name: "hunter",
  board: { goal: { x: 0, y: 0 }, energy: 1 },
  actions: {
    chase: {
      params: { reach: 24 },
      tick({ world, entity, board }, { reach }) {
        const { known, lastX, lastY } = world.get(entity, Senses);
        if (!known) return "failure";
        board.set("goal", { x: lastX, y: lastY });
        const { x, y } = world.get(entity, Transform2D);
        return detHypot(lastX - x, lastY - y) < reach ? "success" : "running";
      },
    },
    bite: {
      tick({ world, entity, board }) {
        const { x, y } = world.get(entity, Transform2D);
        makeNoise(world, x, y, 150, entity);
        board.set("energy", Math.max(0, board.get("energy") - 0.4));
        return "success";
      },
    },
    wander: {
      tick({ world, board, elapsed }) {
        if (elapsed === 0) {
          board.set("goal", { x: world.rng.nextRange(0, SIZE), y: world.rng.nextRange(0, SIZE) });
        }
        return elapsed > 90 ? "success" : "running";
      },
    },
    rest: {
      tick({ world, entity, board }) {
        const { x, y } = world.get(entity, Transform2D);
        board.set("goal", { x, y });
        board.set("energy", Math.min(1, board.get("energy") + 0.05));
        return board.get("energy") >= 1 ? "success" : "running";
      },
    },
  },
  checks: { knows: { test: ({ world, entity }) => world.getField(entity, Senses, "known") } },
  scores: { energy: { value: ({ board }) => board.get("energy") } },
});

const root = priority(
  cooldown(60, sequence(hunter.check("knows"), hunter.act("chase"), hunter.act("bite"))),
  utility(
    0.2,
    option(hunter.act("wander"), [hunter.consider("energy", 0, 1)]),
    option(hunter.act("rest"), [hunter.consider("energy", 1, 0, { curve: "root" })]),
  ),
);

/** Walks every agent towards its goal. */
const movement: Plugin = {
  name: "movement",
  requires: ["ai"],
  build(b) {
    b.system("update", "movement", (app) => {
      const ai = app.get(Ai);
      const query = app.world.query(Transform2D, AiAgent);
      const [t, agent] = query.cursors;
      return (_world, dt) => {
        for (let i = 0, n = query.count(); i < n; i++) {
          const e = query.seek(i);
          if (agent.running === 0) continue;
          const goal = ai.board(e, hunter).get("goal");
          const dx = goal.x - t.x;
          const dy = goal.y - t.y;
          const distance = detHypot(dx, dy);
          if (distance < 1) continue;
          const travel = Math.min(distance, 60 * dt);
          t.x += (dx / distance) * travel;
          t.y += (dy / distance) * travel;
        }
      };
    });
  },
};

/** Hunters among pillars, looking for a few prey. */
export function buildScenario(agents: number, every = 6): App {
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true, seed: 5, maxEntities: 2048 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(physics2dPlugin({ backend: box2dForTests(), settings: { gravityY: 0 } }))
      .use(perceptionPlugin())
      .use(aiPlugin({ brains: [hunter] }))
      .use(movement),
  );
  const { world } = app;
  const rng = createRng(3);
  const tree = app.get(Ai).define("hunter", hunter, root);
  const spawn = (layer: number, radius: number): EntityId => {
    const e = world.spawn();
    addTransform(world, e, { x: rng() * SIZE, y: rng() * SIZE, rotation: rng() * 6 });
    world.add(e, Collider2D, { shape: ShapeKind.Circle, radius, layer });
    return e;
  };
  for (let i = 0; i < 60; i++) spawn(1, 30);
  for (let i = 0; i < 20; i++) spawn(2, 8);
  for (let i = 0; i < agents; i++) {
    const e = spawn(4, 8);
    world.add(e, Senses, { every, sightAngle: 2 });
    world.add(e, AiAgent, { tree, every });
  }
  return app;
}
