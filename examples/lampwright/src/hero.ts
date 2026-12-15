import { NULL_ENTITY, Read, With, type EntityId } from "@takten/ecs";
import { AnimationStateChanged } from "@takten/animation";
import { Assets } from "@takten/assets";
import { emitSound } from "@takten/audio";
import type { App, Plugin } from "@takten/core";
import { readInput, type PointerReader } from "@takten/input";
import { PointLight2D } from "@takten/light2d";
import { detAtan2, detSin } from "@takten/math";
import { emitEffect } from "@takten/particles";
import { CharacterController2D, Physics2D } from "@takten/physics2d";
import { ChildOf, Transform2D } from "@takten/transform";

import { heroMotion, hitFoe, moveBody, towards } from "./combat";
import {
  Foe,
  Hero,
  Lamp,
  Rig,
  Run,
  Slash,
  Stage,
  StrikeHits,
  StrikePhase,
  Vital,
} from "./components";
import { dawnOf, lightLamp } from "./rooms";
import { shot } from "./shots";
import { actions, FOES, layers, PROPS } from "./setup";

const SPEED = 350;
const RESPONSE = 14;

const DASH_SPEED = 1050;
const DASH_STEPS = 11;
const DASH_WAIT = 38;
const DASH_SAFE = 14;

const STRIKE_LUNGE = 300;
const REACH = 138;
/** Cosine of the half angle: a little more than a quarter turn to each side. */
const ARC = -0.1;
/** Presses a little too early still count. */
const BUFFER = 9;

const LIGHT_LOW = 250;
const LIGHT_PER_FLAME = 55;

export const heroPlugin: Plugin = {
  name: "lampwright.hero",
  requires: ["input", "physics2d", "animation", "lampwright.rooms"],
  build(b) {
    b.component(Hero, Vital, Rig, Slash);

    b.system("update", "hero.move", (app) => {
      const { world } = app;
      const input = readInput(app, actions);
      const heroes = world.query(Read(Transform2D), With(Hero));
      const motion = heroMotion(app);
      const sounds = {
        strike: app.get(Assets).asset("sound", "strike.wav"),
        dash: app.get(Assets).asset("sound", "dash.wav"),
      };
      const dust = shot(app, "dust");
      const move = { x: 0, y: 0 };

      return (_world, dt) => {
        const hero = heroes.first();
        if (hero === NULL_ENTITY) return;
        const run = world.resource(Run);
        const { x, y } = world.get(hero, Transform2D);
        const h = { ...world.get(hero, Hero) };
        const playing = run.stage === Stage.playing;

        input.vector("move", move);
        if (!playing) move.x = move.y = 0;
        const walking = move.x !== 0 || move.y !== 0;
        if (h.dashWait > 0) h.dashWait--;

        if (playing && h.dash === 0 && h.dashWait === 0 && input.buffered("dash", BUFFER)) {
          input.consume("dash");
          const way = walking ? towards(0, 0, move.x, move.y) : { x: h.faceX, y: h.faceY };
          h.faceX = way.x;
          h.faceY = way.y;
          h.dash = 1;
          h.strike = StrikePhase.none;
          h.dashWait = DASH_WAIT;
          world.setField(
            hero,
            Vital,
            "safe",
            Math.max(DASH_SAFE, world.getField(hero, Vital, "safe")),
          );
          motion.trigger(hero, "dash");
          emitSound(world, sounds.dash, { at: { x, y } });
          emitEffect(world, dust, {
            x,
            y,
            rotation: detAtan2(-way.y, -way.x),
            layer: layers.index("actors"),
            key: hero,
          });
        }

        if (
          playing &&
          h.dash === 0 &&
          h.strike === StrikePhase.none &&
          input.buffered("strike", BUFFER)
        ) {
          input.consume("strike");
          const aim = input.pointer.pressed() ? aimAtPointer(input.pointer, x, y) : undefined;
          const way = aim ?? (walking ? towards(0, 0, move.x, move.y) : { x: h.faceX, y: h.faceY });
          h.faceX = way.x;
          h.faceY = way.y;
          h.strike = StrikePhase.swing;
          run.strikes++;
          motion.trigger(hero, "strike");
          world.eachSource(hero, ChildOf, (child) => {
            if (world.has(child, Slash)) {
              world.setField(child, Transform2D, "rotation", detAtan2(way.y, way.x));
            }
          });
          emitSound(world, sounds.strike, { at: { x, y } });
        }

        // Velocity: a dash goes straight, a strike steps forward, and otherwise it follows the stick.
        const body = world.get(hero, CharacterController2D);
        const { pushX, pushY } = world.get(hero, Vital);
        let vx = body.vx - pushX;
        let vy = body.vy - pushY;
        if (h.dash > 0) {
          vx = h.faceX * DASH_SPEED;
          vy = h.faceY * DASH_SPEED;
          h.dash = h.dash >= DASH_STEPS ? 0 : h.dash + 1;
        } else {
          const free = h.strike === StrikePhase.none;
          const lunge = free || h.strike === StrikePhase.recover ? 0 : STRIKE_LUNGE;
          const speed = free ? SPEED : SPEED * 0.3;
          const k = Math.min(1, RESPONSE * dt);
          vx += (move.x * speed + h.faceX * lunge - vx) * k;
          vy += (move.y * speed + h.faceY * lunge - vy) * k;
          if (walking && free) {
            const way = towards(0, 0, move.x, move.y);
            h.faceX = way.x;
            h.faceY = way.y;
          }
        }
        world.set(hero, Hero, h);
        moveBody(app, hero, vx, vy);

        const safe = world.getField(hero, Vital, "safe");
        if (safe > 0) world.setField(hero, Vital, "safe", safe - 1);
        motion.set(hero, "speed", Math.min(1, towards(0, 0, vx, vy).length / SPEED));
        motion.set(hero, "fallen", run.stage === Stage.fallen);
      };
    });

    // After the animations: the clip says when the lantern hits, and the strike ends with its state.
    b.system("postUpdate", "hero.strike", (app) => {
      const { world } = app;
      const heroes = world.query(With(Hero));
      return () => {
        const hero = heroes.first();
        if (hero === NULL_ENTITY) return;
        let phase = world.getField(hero, Hero, "strike");
        if (phase === StrikePhase.none) return;
        world.events.peek(StrikeHits, ({ entity, on }) => {
          if (entity === hero) phase = on ? StrikePhase.hits : StrikePhase.recover;
        });
        world.events.peek(AnimationStateChanged, ({ entity, from }) => {
          if (entity === hero && from === "strike") phase = StrikePhase.none;
        });
        world.setField(hero, Hero, "strike", phase);
        if (phase !== StrikePhase.hits) return;
        const { faceX, faceY } = world.get(hero, Hero);
        strike(app, hero, faceX, faceY);
      };
    });

    b.system("postUpdate", "hero.look", (app) => {
      const { world } = app;
      const rigs = world.query(Transform2D, With(Rig));
      const lights = world.query(PointLight2D, With(Hero));
      const [rig] = rigs.cursors;
      const [light] = lights.cursors;
      return () => {
        for (let i = 0, n = rigs.count(); i < n; i++) {
          const owner = world.getTarget(rigs.seek(i), ChildOf);
          if (owner === undefined) continue;
          const face = world.has(owner, Hero)
            ? world.getField(owner, Hero, "faceX")
            : world.getField(owner, Foe, "aimX");
          if (Math.abs(face) > 0.15) rig.scaleX = face < 0 ? -1 : 1;
        }
        for (let i = 0, n = lights.count(); i < n; i++) {
          const hero = lights.seek(i);
          const { hp, safe } = world.get(hero, Vital);
          const flicker = detSin(app.stepIndex * 0.21) * 5 + detSin(app.stepIndex * 0.083) * 7;
          const goal = hp === 0 ? 90 : LIGHT_LOW + hp * LIGHT_PER_FLAME + flicker;
          light.range += (goal - light.range) * 0.12;
          light.energy =
            (safe > DASH_SAFE && app.stepIndex % 8 < 4 ? 0.4 : 0.66) * (1 - 0.8 * dawnOf(world));
        }
      };
    });
  },
};

/** Where a click points from the chest of the hero. */
function aimAtPointer(pointer: PointerReader, x: number, y: number) {
  const to = pointer.world();
  const way = towards(x, y - 40, to.x, to.y);
  return way.length > 8 ? way : undefined;
}

function strike(app: App, hero: EntityId, dx: number, dy: number): void {
  const { world } = app;
  const { x, y } = world.get(hero, Transform2D);
  const id = world.resource(Run).strikes;
  for (const e of app.get(Physics2D).overlapCircle(x, y, REACH, { layers: FOES | PROPS })) {
    const at = world.get(e, Transform2D);
    const way = towards(x, y, at.x, at.y);
    if (way.length > 45 && way.x * dx + way.y * dy < ARC) continue;
    if (world.has(e, Foe)) hitFoe(app, e, id, way.x || dx, way.y || dy);
    else if (world.has(e, Lamp)) lightLamp(app, e);
  }
}
