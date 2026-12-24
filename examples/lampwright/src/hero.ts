import { NULL_ENTITY, Read, With, type EntityId, type SlotIndex } from "@takten/ecs";
import { AnimationStateChanged } from "@takten/animation";
import { Assets } from "@takten/assets";
import { emitSound } from "@takten/audio";
import type { App, Plugin } from "@takten/core";
import { readInput, type PointerReader } from "@takten/input";
import { PointLight2D } from "@takten/light2d";
import { detAtan2, detHypot, detSin } from "@takten/math";
import { emitEffect } from "@takten/particles";
import { CharacterController2D, CharacterMotor2D, Physics2D } from "@takten/physics2d";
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

      const tc = world.columns(Transform2D);
      const tx = tc.x;
      const ty = tc.y;
      const hc = world.columns(Hero);
      const hFaceX = hc.faceX;
      const hFaceY = hc.faceY;
      const hStrike = hc.strike;
      const hDash = hc.dash;
      const hDashWait = hc.dashWait;
      const vc = world.columns(Vital);
      const vSafe = vc.safe;
      const cc = world.columns(CharacterController2D);
      const cVx = cc.vx;
      const cVy = cc.vy;
      const actorsLayer = layers.index("actors");

      return (_world, dt) => {
        const hero = heroes.first();
        if (hero === NULL_ENTITY) return;
        const run = world.resource(Run);
        const slot = world.slotOf(hero);
        const x = tx[slot]!;
        const y = ty[slot]!;
        let faceX = hFaceX[slot]!;
        let faceY = hFaceY[slot]!;
        let strikePhase = hStrike[slot]!;
        let dash = hDash[slot]!;
        let dashWait = hDashWait[slot]!;
        const playing = run.stage === Stage.playing;

        input.vector("move", move);
        if (!playing) move.x = move.y = 0;
        const walking = move.x !== 0 || move.y !== 0;
        if (dashWait > 0) dashWait--;

        if (playing && dash === 0 && dashWait === 0 && input.buffered("dash", BUFFER)) {
          input.consume("dash");
          if (walking) {
            const len = detHypot(move.x, move.y);
            const k = len > 0 ? 1 / len : 0;
            faceX = move.x * k;
            faceY = move.y * k;
          }
          dash = 1;
          strikePhase = StrikePhase.none;
          dashWait = DASH_WAIT;
          const safeNow = vSafe[slot]!;
          if (DASH_SAFE > safeNow) vSafe[slot] = DASH_SAFE;
          motion.trigger(hero, "dash");
          emitSound(world, sounds.dash, { at: { x, y } });
          emitEffect(world, dust, {
            x,
            y,
            rotation: detAtan2(-faceY, -faceX),
            layer: actorsLayer,
            key: hero,
          });
        }

        if (
          playing &&
          dash === 0 &&
          strikePhase === StrikePhase.none &&
          input.buffered("strike", BUFFER)
        ) {
          input.consume("strike");
          const aim = input.pointer.pressed() ? aimAtPointer(input.pointer, x, y) : undefined;
          if (aim !== undefined) {
            faceX = aim.x;
            faceY = aim.y;
          } else if (walking) {
            const len = detHypot(move.x, move.y);
            const k = len > 0 ? 1 / len : 0;
            faceX = move.x * k;
            faceY = move.y * k;
          }
          strikePhase = StrikePhase.swing;
          run.strikes++;
          motion.trigger(hero, "strike");
          world.eachSource(hero, ChildOf, (child) => {
            if (world.has(child, Slash)) {
              world.setField(child, Transform2D, "rotation", detAtan2(faceY, faceX));
            }
          });
          emitSound(world, sounds.strike, { at: { x, y } });
        }

        // Velocity: a dash goes straight, a strike steps forward, and otherwise it follows the stick.
        const bodyRow = world.indexOf(hero, CharacterController2D);
        let vx = cVx[bodyRow]!;
        let vy = cVy[bodyRow]!;
        if (dash > 0) {
          vx = faceX * DASH_SPEED;
          vy = faceY * DASH_SPEED;
          dash = dash >= DASH_STEPS ? 0 : dash + 1;
        } else {
          const free = strikePhase === StrikePhase.none;
          const lunge = free || strikePhase === StrikePhase.recover ? 0 : STRIKE_LUNGE;
          const speed = free ? SPEED : SPEED * 0.3;
          const k = Math.min(1, RESPONSE * dt);
          vx += (move.x * speed + faceX * lunge - vx) * k;
          vy += (move.y * speed + faceY * lunge - vy) * k;
          if (walking && free) {
            const len = detHypot(move.x, move.y);
            const inv = len > 0 ? 1 / len : 0;
            faceX = move.x * inv;
            faceY = move.y * inv;
          }
        }
        hFaceX[slot] = faceX;
        hFaceY[slot] = faceY;
        hStrike[slot] = strikePhase;
        hDash[slot] = dash;
        hDashWait[slot] = dashWait;
        moveBody(app, hero, vx, vy);

        const safe = vSafe[slot]!;
        if (safe > 0) vSafe[slot] = safe - 1;
        motion.set(
          hero,
          "speed",
          Math.min(1, world.getField(hero, CharacterMotor2D, "gait") / SPEED),
        );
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
        const faceX = world.getField(hero, Hero, "faceX");
        const faceY = world.getField(hero, Hero, "faceY");
        strike(app, hero, faceX, faceY);
      };
    });

    b.system("postUpdate", "hero.look", (app) => {
      const { world } = app;
      const rigs = world.query(Transform2D, With(Rig));
      const lights = world.query(PointLight2D, With(Hero));
      const tScaleX = world.columns(Transform2D).scaleX;
      const hFaceX = world.columns(Hero).faceX;
      const fAimX = world.columns(Foe).aimX;
      const vHp = world.columns(Vital).hp;
      const vSafe = world.columns(Vital).safe;
      const lRange = world.columns(PointLight2D).range;
      const lEnergy = world.columns(PointLight2D).energy;
      return () => {
        const rigSlots = rigs.slots();
        for (let i = 0, n = rigSlots.length; i < n; i++) {
          const slot = rigSlots[i]!;
          const owner = world.getTarget(world.entityAtSlot(slot as SlotIndex), ChildOf);
          if (owner === undefined) continue;
          const oSlot = world.slotOf(owner);
          const face = world.has(owner, Hero) ? hFaceX[oSlot]! : fAimX[oSlot]!;
          if (Math.abs(face) > 0.15) tScaleX[slot] = face < 0 ? -1 : 1;
        }
        const lightSlots = lights.slots();
        if (lightSlots.length === 0) return;
        const stepIndex = app.stepIndex;
        const flicker = detSin(stepIndex * 0.21) * 5 + detSin(stepIndex * 0.083) * 7;
        const dim = 1 - 0.8 * dawnOf(world);
        for (let i = 0, n = lightSlots.length; i < n; i++) {
          const slot = lightSlots[i]!;
          const hp = vHp[slot]!;
          const safe = vSafe[slot]!;
          const goal = hp === 0 ? 90 : LIGHT_LOW + hp * LIGHT_PER_FLAME + flicker;
          const lRow = world.indexOf(world.entityAtSlot(slot as SlotIndex), PointLight2D);
          lRange[lRow] = lRange[lRow]! + (goal - lRange[lRow]!) * 0.12;
          lEnergy[lRow] = (safe > DASH_SAFE && stepIndex % 8 < 4 ? 0.4 : 0.66) * dim;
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
  const x = world.getField(hero, Transform2D, "x");
  const y = world.getField(hero, Transform2D, "y");
  const id = world.resource(Run).strikes;
  for (const e of app.get(Physics2D).overlapCircle(x, y, REACH, { layers: FOES | PROPS })) {
    const way = world.read(e, Transform2D, (at) => towards(x, y, at.x, at.y));
    if (way.length > 45 && way.x * dx + way.y * dy < ARC) continue;
    if (world.has(e, Foe)) hitFoe(app, e, id, way.x || dx, way.y || dy);
    else if (world.has(e, Lamp)) lightLamp(app, e);
  }
}
