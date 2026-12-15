import { NULL_ENTITY, Read, With, type EntityId, type World } from "@takten/ecs";
import {
  defineBrain,
  knownTarget,
  lastSeen,
  Senses,
  surround,
  wake,
  walkTo,
  AiAgent,
  type Status,
} from "@takten/ai";
import { Animations, machineParameters } from "@takten/animation";
import { Assets } from "@takten/assets";
import { emitSound } from "@takten/audio";
import type { App, Plugin } from "@takten/core";
import { emitEffect } from "@takten/particles";
import { NavAgent, NavObstacle } from "@takten/navigation";
import { Transform2D } from "@takten/transform";

import { hurtHero, moveBody, towards } from "./combat";
import {
  Beat,
  Foe,
  FoeHit,
  FoeKind,
  FoePhase,
  Hero,
  HeroHurt,
  Lamp,
  Run,
  Slam,
  Stage,
  Vital,
} from "./components";
import { snuffLamp } from "./rooms";
import { DANGER, layers } from "./setup";
import { shot } from "./shots";

const DIVE = { windup: 28, attack: 25, rest: 36, back: 80, speed: 690, reach: 54, power: 620 };
const SLAM = { windup: 44, attack: 8, rest: 80, reach: 205, power: 980 };
/** Moths count from their middle, so the warning reaches that far beyond the slam. */
const WARNING = { radius: SLAM.reach + 22, carve: true, avoid: false, area: DANGER };
/** Steps before an attack in which it no longer follows the hero: the moment to step aside. */
const COMMITTED = 8;

type Body = { readonly world: World; readonly entity: EntityId };

/** Starts an attack, which `foes.move` then carries out step by step, and waits for its end. */
function attack(windup: number) {
  return {
    tick({ world, entity, elapsed }: Body & { readonly elapsed: number }): Status {
      if (elapsed > 0) {
        return world.getField(entity, Foe, "phase") === FoePhase.free ? "success" : "running";
      }
      if (world.getField(entity, Foe, "phase") !== FoePhase.free) return "failure";
      world.set(entity, Foe, { phase: FoePhase.windup, left: windup });
      return "running";
    },
  };
}

const knows = {
  test: ({ world, entity }: Body) => world.getField(entity, Senses, "known"),
};

/** Flies around the hero with the others, and dives when it has a turn. */
const moth = defineBrain({
  name: "moth",
  board: {},
  actions: {
    approach: walkTo(lastSeen),
    surround: surround(knownTarget),
    dive: attack(DIVE.windup),
  },
  checks: { knows },
});

function nearestBurningLamp({ world, entity }: Body): { x: number; y: number } | undefined {
  const from = world.get(entity, Transform2D);
  let best = Infinity;
  let found: { x: number; y: number } | undefined;
  world.query(Read(Lamp), Read(Transform2D)).each((_e, lamp, at) => {
    const { length } = towards(from.x, from.y, at.x, at.y);
    if (!lamp.lit || length >= best) return;
    best = length;
    found = { x: at.x, y: at.y };
  });
  return found;
}

const snuffer = defineBrain({
  name: "snuffer",
  board: {},
  actions: {
    chase: walkTo(lastSeen),
    goToLamp: walkTo(nearestBurningLamp),
    slam: attack(SLAM.windup),
    patrol: walkTo(({ world, entity }: Body) => {
      const { x, y } = world.get(entity, Transform2D);
      if (!world.getField(entity, Beat, "known")) {
        world.set(entity, Beat, { homeX: x, homeY: y, known: true });
      }
      const beat = world.get(entity, Beat);
      const to = beat.back ? { x: beat.homeX, y: beat.homeY } : { x: beat.toX, y: beat.toY };
      if (towards(x, y, to.x, to.y).length > 40) return to;
      world.setField(entity, Beat, "back", !beat.back);
      return beat.back ? { x: beat.toX, y: beat.toY } : { x: beat.homeX, y: beat.homeY };
    }),
  },
  checks: { knows, lampBurns: { test: (mind) => nearestBurningLamp(mind) !== undefined } },
});

/** Their trees are in `assets/*.tree.json`. */
export const brains = [moth, snuffer];

export const foesPlugin: Plugin = {
  name: "lampwright.foes",
  requires: ["ai", "navigation", "animation", "lampwright.rooms"],
  build(b) {
    b.component(Foe, Beat).event(FoeHit, HeroHurt, Slam);

    b.system("update", "foes.move", (app) => {
      const { world } = app;
      const foes = world.query(Read(Foe), Read(Vital));
      const heroes = world.query(With(Hero));
      const animations = app.get(Animations);
      const motions = (["moth.machine.json", "snuffer.machine.json"] as const).map((file) =>
        machineParameters(app, animations.machine(file)),
      );
      const puff = shot(app, "smoke");

      return () => {
        const hero = heroes.first();
        const run = world.resource(Run);
        if (hero === NULL_ENTITY) return;
        const target = world.get(hero, Transform2D);
        const goal = { x: target.x, y: target.y };
        for (const e of entities(foes)) {
          const foe = { ...world.get(e, Foe) };
          const { hp } = world.get(e, Vital);
          const { x, y } = world.get(e, Transform2D);
          const way = towards(x, y, goal.x, goal.y);
          const isMoth = foe.kind === FoeKind.moth;
          let vx = 0;
          let vy = 0;

          if (foe.phase === FoePhase.free) {
            if (run.stage !== Stage.title && hp > 0) {
              vx = world.getField(e, NavAgent, "vx");
              vy = world.getField(e, NavAgent, "vy");
            }
            const { known, lastX, lastY } = world.get(e, Senses);
            const look = known ? towards(x, y, lastX, lastY) : towards(0, 0, vx, vy);
            if (look.x !== 0 || look.y !== 0) {
              foe.aimX = look.x;
              foe.aimY = look.y;
            }
          } else {
            foe.left--;
            if (foe.phase === FoePhase.windup) {
              if (foe.left > COMMITTED) {
                foe.aimX = way.x;
                foe.aimY = way.y;
              }
              if (isMoth) {
                vx = -foe.aimX * DIVE.back;
                vy = -foe.aimY * DIVE.back;
              }
              if (foe.left <= 0) {
                foe.phase = FoePhase.attack;
                foe.left = isMoth ? DIVE.attack : SLAM.attack;
                if (!isMoth) slam(app, e, x, y);
              }
            } else if (foe.phase === FoePhase.attack) {
              if (isMoth) {
                vx = foe.aimX * DIVE.speed;
                vy = foe.aimY * DIVE.speed;
                if (way.length < DIVE.reach) hurtHero(app, hero, foe.aimX, foe.aimY, DIVE.power);
              }
              if (foe.left <= 0) {
                foe.phase = FoePhase.rest;
                foe.left = isMoth ? DIVE.rest : SLAM.rest;
              }
            } else if (foe.left <= 0) {
              foe.phase = FoePhase.free;
              if (hp === 0) {
                emitEffect(world, puff, { x, y: y - 46, layer: layers.index("actors"), key: e });
                world.commands.destroy(e);
                continue;
              }
              if (world.has(e, AiAgent)) wake(world, e);
            }
          }
          world.set(e, Foe, foe);
          // Moths keep out of a slam that is coming, unless there is no other way.
          const warns = !isMoth && foe.phase === FoePhase.windup;
          if (warns !== world.has(e, NavObstacle)) {
            if (warns) world.commands.add(e, NavObstacle, WARNING);
            else world.commands.remove(e, NavObstacle);
          }
          world.set(e, Senses, { lookX: foe.aimX, lookY: foe.aimY });
          moveBody(app, e, vx, vy);
          const motion = motions[foe.kind];
          motion?.set(e, "phase", foe.phase);
          motion?.set(e, "speed", towards(0, 0, vx, vy).length > 20 ? 1 : 0);
        }
      };
    });
  },
};

/** Puts out what burns near it, the hero's flame included. */
function slam(app: App, e: EntityId, x: number, y: number): void {
  const { world } = app;
  const assets = app.get(Assets);
  emitSound(world, assets.asset("sound", "slam.wav"), { at: { x, y }, priority: 1 });
  emitEffect(world, shot(app, "slam"), {
    x,
    y,
    layer: layers.index("ground"),
    zIndex: 5,
    key: e,
  });
  world.events.emit(Slam, (ev) => {
    ev.entity = e;
    ev.x = x;
    ev.y = y;
  });
  world.query(With(Lamp), Read(Transform2D)).each((lamp, at) => {
    if (towards(x, y, at.x, at.y).length < SLAM.reach) snuffLamp(app, lamp);
  });
  const hero = world.query(With(Hero)).first();
  if (hero === NULL_ENTITY) return;
  const at = world.get(hero, Transform2D);
  const way = towards(x, y, at.x, at.y);
  if (way.length < SLAM.reach) hurtHero(app, hero, way.x, way.y, SLAM.power);
}

/** The entities of a query, so that the loop may read other components of them. */
function* entities(query: { count(): number; seek(i: number): EntityId }): Generator<EntityId> {
  for (let i = 0, n = query.count(); i < n; i++) yield query.seek(i);
}
