import type { App } from "@takten/core";
import { With } from "@takten/ecs";
import type { Vec2 } from "@takten/math";
import { CharacterController2D } from "@takten/physics2d";
import { Headless } from "@takten/platform/headless";
import { sceneEntity, sceneIdOf } from "@takten/scene/runtime";
import { Transform2D } from "@takten/transform";
import { Effect } from "effect";
import { HeldActions } from "./holdAction";

export interface LandingAttempt {
  readonly seed: number;
  readonly player: string;
  readonly spawn: string;
  readonly enemy: string;
  readonly movement: {
    readonly rate: number;
    readonly speed: number;
    readonly gravity: number;
    readonly jumpVelocity: number;
  };
  readonly target: string;
  readonly period?: number;
  readonly doubleJump?: boolean;
  readonly input: readonly {
    readonly frames: number;
    readonly actions: Readonly<Record<string, boolean>>;
  }[];
}

export interface LandingContact {
  readonly step: number;
  readonly normalY: number;
  readonly x: number;
  readonly y: number;
}

export interface LandingTrace {
  readonly recording: Uint8Array;
  readonly hash: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly hashes: readonly string[];
  readonly steps: number;
  readonly enemies: number;
  readonly patrols: readonly { readonly id: string; readonly moved: boolean }[];
  readonly motion?: readonly Vec2[];
  readonly observedPeriod?: number;
  readonly jumps: readonly number[];
  readonly finalVelocityY: number;
  readonly contacts: readonly LandingContact[];
  readonly landing: readonly LandingContact[];
  readonly failure?: string;
}

/** Inspect only resolved controller contacts, after each complete fixed step. */
export const observeLanding = Effect.fn("Play.observeLanding")(function* (
  app: App,
  attempt: LandingAttempt,
) {
  const { world } = app;
  const { rate, speed, gravity, jumpVelocity } = attempt.movement;
  const player = sceneEntity(world, attempt.player);
  const target = sceneEntity(world, attempt.target);
  const enemy = app.components.get(attempt.enemy);
  if (player === undefined || !world.has(player, CharacterController2D))
    return yield* Effect.fail(
      new Error(`[playtest] ${attempt.player} requires CharacterController2D`),
    );
  if (target === undefined || !world.has(target, Transform2D))
    return yield* Effect.fail(new Error(`[playtest] ${attempt.target} requires Transform2D`));
  if (!enemy)
    return yield* Effect.fail(new Error(`[playtest] unknown enemy component ${attempt.enemy}`));
  const enemies = world.query(With(enemy));
  const active = world.query(With(enemy), With(Transform2D));
  const patrols = [];
  for (let i = 0, n = active.count(); i < Math.min(n, 3); i++) {
    const entity = active.seek(i);
    const id = sceneIdOf(world, entity);
    if (!id) continue;
    const { x, y } = world.get(entity, Transform2D);
    patrols.push({ entity, id, x, y, moved: false });
  }
  const position = () => {
    const { x, y } = world.get(target, Transform2D);
    return { x, y };
  };
  const initial = position();
  const motion = attempt.period ? [initial] : undefined;
  let matchesPeriod = true;
  const platform = yield* Headless;
  const held = new HeldActions(app, platform.input);
  const { width, height } = platform.getViewport();
  const contacts: LandingContact[] = [];
  const jumps: number[] = [];
  let landing: LandingContact[] = [];
  let consecutive: LandingContact[] = [];
  let failure = enemies.count() === 3 && patrols.length === 3 ? undefined : "enemy-count";
  if (Math.abs(app.stepDt * rate - 1) > 1e-6) failure ??= "step-rate";
  for (const { frames, actions } of attempt.input) {
    held.setAll(actions);
    for (let frame = 0; frame < frames; frame++) {
      const before = world.get(player, CharacterController2D);
      const wasGrounded = before.grounded;
      const previousVy = before.vy;
      const jumping = actions.jump && frame === 0;
      if (
        jumping &&
        !jumps.length &&
        (!wasGrounded || sceneIdOf(world, before.ground) !== attempt.spawn)
      )
        failure ??= "jump-from-spawn";
      if (jumping && jumps.length && wasGrounded) failure ??= "second-jump-airborne";
      app.step();
      const step = app.stepIndex;
      const body = world.get(player, CharacterController2D);
      if (enemies.count() !== 3) failure ??= "enemy-count";
      for (const patrol of patrols) {
        const { entity } = patrol;
        if (
          !world.isActive(entity) ||
          !world.has(entity, enemy) ||
          !world.has(entity, Transform2D)
        ) {
          failure ??= "enemy-count";
          continue;
        }
        const { x, y } = world.get(entity, Transform2D);
        if (x !== patrol.x || y !== patrol.y) patrol.moved = true;
      }
      const point = position();
      if (attempt.period && motion) {
        motion.push(point);
        const phase = step % attempt.period;
        const rise = Math.min(phase, attempt.period - phase);
        if (attempt.period % 2 || point.x !== initial.x || point.y !== initial.y - rise) {
          matchesPeriod = false;
          failure ??= "lift-period";
        }
      } else if (point.x !== initial.x || point.y !== initial.y) failure ??= "unexpected-motion";
      if (jumping) {
        if (body.grounded || body.vy !== jumpVelocity || body.vy >= previousVy)
          failure ??= "jump-impulse";
        else jumps.push(step);
      } else if (
        !body.grounded &&
        !wasGrounded &&
        Math.abs(body.vy - previousVy - gravity / rate) > 1e-4
      ) {
        failure ??= "gravity";
      }
      const direction = Number(actions["move.right"]) - Number(actions["move.left"]);
      if (!body.grounded && body.vx !== direction * speed) failure ??= "move-speed";
      if (body.grounded && body.ground === target && body.groundNormalY < -0.99) {
        const { x, y } = world.get(target, Transform2D);
        const contact = { step, x, y, normalY: body.groundNormalY };
        contacts.push(contact);
        consecutive.push(contact);
        if (consecutive.length > 3) consecutive.shift();
        if (
          consecutive.length === 3 &&
          !landing.length &&
          jumps.length === (attempt.doubleJump ? 2 : 1)
        ) {
          if (
            !attempt.period ||
            consecutive.every(
              (c, i) => i === 0 || c.x !== consecutive[i - 1]!.x || c.y !== consecutive[i - 1]!.y,
            )
          )
            landing = consecutive.slice();
        }
      } else {
        consecutive = [];
        if (body.grounded && jumps.length && !landing.length) failure ??= "intermediate-support";
      }
    }
  }
  if (patrols.some((patrol) => !patrol.moved)) failure ??= "enemy-inactive";
  if (!landing.length)
    failure ??= attempt.period && contacts.length >= 3 ? "moving-support" : "stable-top-contact";
  return {
    viewport: { width, height },
    steps: app.stepIndex,
    enemies: enemies.count(),
    patrols: patrols.map(({ id, moved }) => ({ id, moved })),
    ...(motion && { motion }),
    ...(matchesPeriod &&
      attempt.period &&
      app.stepIndex >= attempt.period && { observedPeriod: attempt.period }),
    jumps,
    finalVelocityY: world.get(player, CharacterController2D).vy,
    contacts,
    landing,
    ...(failure && { failure }),
  };
});
