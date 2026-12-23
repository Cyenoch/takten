import { defineComponent, u16, u32 } from "@takten/ecs";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  gridNavigation,
  NavAgent,
  NavAvoidance,
  Navigation,
  navigationPlugin,
} from "@takten/navigation";
import { Collider2D, physics2dPlugin, ShapeKind } from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";

import {
  Ai,
  AiAgent,
  aiPlugin,
  defineBrain,
  knownTarget,
  perceptionPlugin,
  priority,
  Senses,
  sequence,
  Squad,
  SquadMember,
  surround,
  turn,
  walkTo,
  type NodeDoc,
} from "../src";

/** In the Arena, so that a replay has to bring it back. */
export const Fighter = defineComponent("Fighter", { strikes: u32(0), striking: u16(0) });
export const REACH = 26;
/** An area that costs more and has a layer of its own. */
export const FIRE = 5;
const STRIKE = 24;

export const brute = defineBrain({
  name: "brute",
  board: { hurt: false },
  actions: {
    surround: surround(knownTarget),
    approach: walkTo((mind) => {
      const target = knownTarget(mind);
      return target === undefined ? undefined : mind.world.get(target, Transform2D);
    }),
    strike: {
      tick({ world, entity, elapsed }) {
        if (elapsed === 0) {
          const strikes = world.getField(entity, Fighter, "strikes") + 1;
          world.set(entity, Fighter, { strikes, striking: 1 });
        }
        if (elapsed < STRIKE) return "running";
        world.setField(entity, Fighter, "striking", 0);
        return "success";
      },
      stop: ({ world, entity }) => world.setField(entity, Fighter, "striking", 0),
    },
    /** To the closest ground that is no fire. Fails where there is none to flee. */
    escape: walkTo(({ app, world, entity }) => {
      const { x, y } = world.get(entity, Transform2D);
      const nav = app.get(Navigation);
      const radius = world.getField(entity, NavAgent, "radius");
      if (nav.areaAt(x, y, radius) !== FIRE) return undefined;
      return nav.closestPoint(x, y, { radius, layers: 0b01 }) ?? undefined;
    }),
    flinch: {
      tick({ board }) {
        board.set("hurt", false);
        return "success";
      },
    },
  },
  checks: { hurt: { test: ({ board }) => board.get("hurt") } },
});
const { act } = brute;

const fight = priority(
  turn("melee", sequence(act("approach", { reach: REACH }), act("strike"))),
  act("surround"),
);

/** 60 x 60 cells of 10 with a wall right of the middle, and the target at (300, 300). */
export function squadScene(count: number, root: NodeDoc = fight, squadFields = {}) {
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true, seed: 7, maxEntities: 512 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(physics2dPlugin({ backend: box2dForTests(), settings: { gravityY: 0 } }))
      .use(
        navigationPlugin({
          backend: gridNavigation({
            cols: 60,
            rows: 60,
            cellSize: 16,
            areaOf: (col, row) => !(col === 22 && row > 12 && row < 26),
          }),
          areas: { [FIRE]: { cost: 6, layers: 0b10 } },
        }),
      )
      .use({ name: "fighter", build: (b) => void b.component(Fighter) })
      .use(perceptionPlugin())
      .use(aiPlugin({ brains: [brute] })),
  );
  const { world } = app;
  const tree = app.get(Ai).define("fight", brute, root);
  const body = (x: number, y: number, layer: number) => {
    const e = world.spawn();
    addTransform(world, e, { x, y });
    world.add(e, Collider2D, { shape: ShapeKind.Circle, radius: 6, layer });
    return e;
  };
  const target = body(300, 300, 2);
  const squad = world.spawn();
  world.add(squad, Squad, { melee: 2, ...squadFields });
  const members = Array.from({ length: count }, (_, i) => {
    const e = body(60 + (i % 5) * 20, 60 + Math.floor(i / 5) * 20, 4);
    world.add(e, NavAgent, { speed: 90, radius: 6, layers: 0b11 });
    world.add(e, NavAvoidance, { distance: 40 });
    world.add(e, Senses, { sightRange: 900, sightAngle: Math.PI });
    world.add(e, Fighter);
    world.add(e, SquadMember, { squad });
    world.add(e, AiAgent, { tree });
    return e;
  });
  const alive = () => members.filter((e) => world.isActive(e));
  const striking = () => alive().filter((e) => world.getField(e, Fighter, "striking") === 1);
  const turns = () => alive().filter((e) => world.getField(e, SquadMember, "turn") !== 0);
  return { app, world, target, squad, members, alive, striking, turns };
}
