import { NULL_ENTITY, Read, With, type EntityId, type SlotIndex, type World } from "@takten/ecs";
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
import { detHypot } from "@takten/math";
import { emitEffect } from "@takten/particles";
import { NavAgent, NavObstacle } from "@takten/navigation";
import { CharacterMotor2D } from "@takten/physics2d";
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
      const x = world.getField(entity, Transform2D, "x");
      const y = world.getField(entity, Transform2D, "y");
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
      const mothMotion = machineParameters(app, animations.machine("moth.machine.json"));
      const snufferMotion = machineParameters(app, animations.machine("snuffer.machine.json"));
      const puff = shot(app, "smoke");
      const actorsLayer = layers.index("actors");

      const fc = world.columns(Foe);
      const fKind = fc.kind;
      const fPhase = fc.phase;
      const fLeft = fc.left;
      const fAimX = fc.aimX;
      const fAimY = fc.aimY;
      const vc = world.columns(Vital);
      const vHp = vc.hp;
      const tc = world.columns(Transform2D);
      const tx = tc.x;
      const ty = tc.y;
      const sc = world.columns(Senses);
      const sKnown = sc.known;
      const sLastX = sc.lastX;
      const sLastY = sc.lastY;
      const sLookX = sc.lookX;
      const sLookY = sc.lookY;
      const nc = world.columns(NavAgent);
      const nVx = nc.vx;
      const nVy = nc.vy;

      return () => {
        const hero = heroes.first();
        if (hero === NULL_ENTITY) return;
        const run = world.resource(Run);
        const heroSlot = world.slotOf(hero);
        const goalX = tx[heroSlot]!;
        const goalY = ty[heroSlot]!;
        const activeStage = run.stage !== Stage.title;

        const slots = foes.slots();
        for (let i = 0, n = slots.length; i < n; i++) {
          const slot = slots[i]!;
          const e = world.entityAtSlot(slot as SlotIndex);
          const kind = fKind[slot]!;
          let phase = fPhase[slot]!;
          let left = fLeft[slot]!;
          let aimX = fAimX[slot]!;
          let aimY = fAimY[slot]!;
          const hp = vHp[slot]!;
          const x = tx[slot]!;
          const y = ty[slot]!;
          const toGoalX = goalX - x;
          const toGoalY = goalY - y;
          const wayLen = detHypot(toGoalX, toGoalY);
          const wayInv = wayLen > 0 ? 1 / wayLen : 0;
          const wayX = toGoalX * wayInv;
          const wayY = toGoalY * wayInv;
          const isMoth = kind === FoeKind.moth;
          const sRow = world.indexOf(e, Senses);
          let vx = 0;
          let vy = 0;

          if (phase === FoePhase.free) {
            if (activeStage && hp > 0) {
              const navRow = world.indexOf(e, NavAgent);
              vx = nVx[navRow]!;
              vy = nVy[navRow]!;
            }
            const lookDx = sKnown[sRow] !== 0 ? sLastX[sRow]! - x : vx;
            const lookDy = sKnown[sRow] !== 0 ? sLastY[sRow]! - y : vy;
            const lookLen = detHypot(lookDx, lookDy);
            if (lookLen > 0) {
              const lookInv = 1 / lookLen;
              aimX = lookDx * lookInv;
              aimY = lookDy * lookInv;
            }
          } else {
            left--;
            if (phase === FoePhase.windup) {
              if (left > COMMITTED) {
                aimX = wayX;
                aimY = wayY;
              }
              if (isMoth) {
                vx = -aimX * DIVE.back;
                vy = -aimY * DIVE.back;
              }
              if (left <= 0) {
                phase = FoePhase.attack;
                left = isMoth ? DIVE.attack : SLAM.attack;
                if (!isMoth) slam(app, e, x, y);
              }
            } else if (phase === FoePhase.attack) {
              if (isMoth) {
                vx = aimX * DIVE.speed;
                vy = aimY * DIVE.speed;
                if (wayLen < DIVE.reach) hurtHero(app, hero, aimX, aimY, DIVE.power);
              }
              if (left <= 0) {
                phase = FoePhase.rest;
                left = isMoth ? DIVE.rest : SLAM.rest;
              }
            } else if (left <= 0) {
              phase = FoePhase.free;
              if (hp === 0) {
                emitEffect(world, puff, { x, y: y - 46, layer: actorsLayer, key: e });
                world.commands.destroy(e);
                continue;
              }
              if (world.has(e, AiAgent)) wake(world, e);
            }
          }
          fPhase[slot] = phase;
          fLeft[slot] = left;
          fAimX[slot] = aimX;
          fAimY[slot] = aimY;
          // Moths keep out of a slam that is coming, unless there is no other way.
          const warns = !isMoth && phase === FoePhase.windup;
          if (warns !== world.has(e, NavObstacle)) {
            if (warns) world.commands.add(e, NavObstacle, WARNING);
            else world.commands.remove(e, NavObstacle);
          }
          sLookX[sRow] = aimX;
          sLookY[sRow] = aimY;
          moveBody(app, e, vx, vy);
          const motion = isMoth ? mothMotion : snufferMotion;
          motion.set(e, "phase", phase);
          motion.set(e, "speed", world.getField(e, CharacterMotor2D, "gait") > 20 ? 1 : 0);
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
  const way = world.read(hero, Transform2D, (at) => towards(x, y, at.x, at.y));
  if (way.length < SLAM.reach) hurtHero(app, hero, way.x, way.y, SLAM.power);
}
