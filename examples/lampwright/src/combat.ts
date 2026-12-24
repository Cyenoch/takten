import type { EntityId, World } from "@takten/ecs";
import { AiAgent, wake } from "@takten/ai";
import { Animations, machineParameters, playOneShot } from "@takten/animation";
import { Assets } from "@takten/assets";
import { emitSound } from "@takten/audio";
import type { App } from "@takten/core";
import { detAtan2, detHypot } from "@takten/math";
import { emitEffect } from "@takten/particles";
import { CharacterMotor2D, displaceMotor2D, driveMotor2D } from "@takten/physics2d";
import { flash } from "@takten/sprite";
import { Transform2D } from "@takten/transform";

import { shot } from "./shots";
import { layers } from "./setup";
import {
  Foe,
  FoeHit,
  FoeKind,
  FoePhase,
  Hero,
  HeroHurt,
  Run,
  Stage,
  StrikePhase,
  Vital,
} from "./components";

const PUSH_LOST = 9;
const HERO_SAFE_STEPS = 54;
const MANUAL_OWNER = CharacterMotor2D.schema.owner.defaultValue;

export const heroMotion = (app: App) =>
  machineParameters(app, app.get(Animations).machine("hero.machine.json"));

/** The way from one point to another, as a unit vector and its length. */
export function towards(fromX: number, fromY: number, toX: number, toY: number) {
  const length = detHypot(toX - fromX, toY - fromY);
  const k = length > 0 ? 1 / length : 0;
  return { x: (toX - fromX) * k, y: (toY - fromY) * k, length };
}

/** Moves a body by its own velocity and what is left of the last push. */
export function moveBody(app: App, e: EntityId, vx: number, vy: number): void {
  const { world } = app;
  const vitalRow = world.indexOf(e, Vital);
  const vital = world.columns(Vital);
  const pushX = vital.pushX[vitalRow]!;
  const pushY = vital.pushY[vitalRow]!;
  if (world.getField(e, CharacterMotor2D, "owner") === MANUAL_OWNER) {
    const generation = world.getField(e, CharacterMotor2D, "generation");
    driveMotor2D(world, e, generation, { x: vx, y: vy });
  }
  if (pushX || pushY) displaceMotor2D(world, e, { x: pushX * app.stepDt, y: pushY * app.stepDt });
  const keep = Math.max(0, 1 - PUSH_LOST * app.stepDt);
  vital.pushX[vitalRow] = pushX * keep;
  vital.pushY[vitalRow] = pushY * keep;
}

/** The squash, sparks and sound of a hit at chest height, away from who struck. */
function showHit(
  app: App,
  e: EntityId,
  dx: number,
  dy: number,
  sound: "hit.wav" | "hurt.wav",
): void {
  const { world } = app;
  const x = world.getField(e, Transform2D, "x");
  const y = world.getField(e, Transform2D, "y");
  const look = { x, y: y - 48, layer: layers.index("fx"), key: e };
  playOneShot(app, e, app.get(Animations).clip("hit.clip.json"));
  emitEffect(world, shot(app, "sparks"), { ...look, rotation: detAtan2(dy, dx) });
  emitEffect(world, shot(app, "pop"), look);
  emitSound(world, app.get(Assets).asset("sound", sound), { at: { x, y }, priority: 1 });
}

function push(world: World, e: EntityId, dx: number, dy: number, power: number): void {
  const share = power * world.getField(e, Vital, "light");
  world.set(e, Vital, { pushX: dx * share, pushY: dy * share });
}

/** One strike hits a foe once, however many steps it touches it. */
export function hitFoe(app: App, foe: EntityId, strike: number, dx: number, dy: number): void {
  const { world } = app;
  const hp = world.getField(foe, Vital, "hp");
  const hitBy = world.getField(foe, Vital, "hitBy");
  if (hitBy === strike || hp === 0) return;
  const kind = world.getField(foe, Foe, "kind");
  const phase = world.getField(foe, Foe, "phase");
  const resting = phase === FoePhase.rest;
  // A snuffer is heavy: it only stumbles, and is hurt more, while it pulls itself up after a slam.
  const damage = kind === FoeKind.snuffer && resting ? 2 : 1;
  const left = Math.max(0, hp - damage);
  world.set(foe, Vital, { hp: left, hitBy: strike });
  push(world, foe, dx, dy, left === 0 ? 900 : 640);
  flash(world, foe, { seconds: 0.07 });
  showHit(app, foe, dx, dy, "hit.wav");
  if (kind === FoeKind.moth) world.set(foe, Foe, { phase: FoePhase.rest, left: 24 });
  if (world.has(foe, AiAgent)) wake(world, foe);
  world.events.emit(FoeHit, (ev) => {
    ev.entity = foe;
    ev.x = world.getField(foe, Transform2D, "x");
    ev.y = world.getField(foe, Transform2D, "y");
    ev.dx = dx;
    ev.dy = dy;
    ev.dead = left === 0;
    ev.heavy = damage > 1;
  });
}

/** False when the hero was safe. */
export function hurtHero(app: App, hero: EntityId, dx: number, dy: number, power: number): boolean {
  const { world } = app;
  const hp = world.getField(hero, Vital, "hp");
  const safe = world.getField(hero, Vital, "safe");
  const run = world.resource(Run);
  if (safe > 0 || hp === 0 || run.stage !== Stage.playing) return false;
  world.set(hero, Vital, { hp: hp - 1, safe: HERO_SAFE_STEPS });
  world.set(hero, Hero, { strike: StrikePhase.none });
  heroMotion(app).trigger(hero, "hurt");
  push(world, hero, dx, dy, power);
  flash(world, hero, { color: 0xff5a4a, seconds: 0.1 });
  showHit(app, hero, dx, dy, "hurt.wav");
  if (hp === 1) {
    run.stage = Stage.fallen;
    run.since = 0;
  }
  world.events.emit(HeroHurt, (ev) => {
    ev.entity = hero;
    ev.x = world.getField(hero, Transform2D, "x");
    ev.y = world.getField(hero, Transform2D, "y");
    ev.dx = dx;
    ev.dy = dy;
    ev.dead = hp === 1;
  });
  return true;
}
