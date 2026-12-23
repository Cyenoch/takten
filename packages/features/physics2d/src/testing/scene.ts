import type { ComponentInit, EntityId } from "@takten/ecs";
import { createApp, type App, type Capabilities } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { Transform2D, addTransform, transformPlugin } from "@takten/transform";
import { Effect, Exit, Scope } from "effect";

import { Collider2D, RigidBody2D, Velocity2D, type CharacterController2D } from "../components";
import { Physics2D, type Physics2DBackend } from "../contract";
import { ContactBegin2D, ContactEnd2D, SensorEnter2D, SensorExit2D } from "../events";
import { physics2dPlugin, type Physics2DOptions } from "../plugin";
import type { ColliderInit } from "../shapes";

export type BodyInit = ComponentInit<(typeof RigidBody2D)["schema"]>;
type VelocityInit = ComponentInit<(typeof Velocity2D)["schema"]>;
export type CharacterInit = ComponentInit<(typeof CharacterController2D)["schema"]>;

type Logged =
  | {
      type: "begin" | "end";
      a: EntityId;
      b: EntityId;
      tagA: number;
      tagB: number;
      bodyA: EntityId;
      bodyB: EntityId;
      nx: number;
      ny: number;
      x: number;
      y: number;
    }
  | {
      type: "enter" | "exit";
      sensor: EntityId;
      other: EntityId;
      sensorTag: number;
      otherTag: number;
      sensorBody: EntityId;
      otherBody: EntityId;
      nx: number;
      ny: number;
      x: number;
      y: number;
    };

export interface Place {
  readonly x: number;
  readonly y: number;
  readonly rotation?: number;
}

/** A world with the default downward gravity, and everything the events reported so far. */
export class Scene {
  readonly app: App;
  private readonly scope = Scope.makeUnsafe();
  log: Logged[] = [];
  characterMotion: (app: App) => void = () => {};
  afterPhysics: (app: App) => void = () => {};

  constructor(
    backend: Physics2DBackend,
    settings?: Physics2DOptions["settings"],
    beforePhysics?: (app: App) => void,
    options: Pick<Physics2DOptions, "motors" | "drives"> = {},
  ) {
    this.app = buildTestApp(
      createApp({ maxEntities: 512 })
        .use(transformPlugin)
        .use(physics2dPlugin({ backend, settings, ...options }))
        .use({
          name: "scene",
          build: (b) => {
            b.system("update", "scene.update", (app) => () => beforePhysics?.(app));
            b.system("characterMotion", "scene.riders", (app) => () => this.characterMotion(app));
            b.system("postUpdate", "scene.afterPhysics", (app) => () => this.afterPhysics(app));
          },
        }),
      this.scope,
    );
    this.app.onStepEvent(ContactBegin2D, (ev) => this.log.push({ type: "begin", ...ev }));
    this.app.onStepEvent(ContactEnd2D, (ev) => this.log.push({ type: "end", ...ev }));
    this.app.onStepEvent(SensorEnter2D, (ev) => this.log.push({ type: "enter", ...ev }));
    this.app.onStepEvent(SensorExit2D, (ev) => this.log.push({ type: "exit", ...ev }));
  }

  get physics() {
    return this.app.get(Physics2D);
  }

  dispose(): void {
    Effect.runSync(Scope.close(this.scope, Exit.void));
  }

  fixed(at: Place, collider: ColliderInit): EntityId {
    const world = this.app.world;
    const e = world.spawn();
    addTransform(world, e, at);
    world.add(e, Collider2D, collider);
    return e;
  }

  /** `collider` null: the shapes are added to child entities. */
  body(
    at: Place,
    collider: ColliderInit | null,
    body?: BodyInit,
    velocity?: VelocityInit,
  ): EntityId {
    const e = this.app.world.spawn();
    addTransform(this.app.world, e, at);
    if (collider) this.app.world.add(e, Collider2D, collider);
    this.app.world.add(e, RigidBody2D, body);
    this.app.world.add(e, Velocity2D, velocity);
    return e;
  }

  at(e: EntityId) {
    return this.app.world.get(e, Transform2D);
  }

  velocity(e: EntityId) {
    return this.app.world.get(e, Velocity2D);
  }

  count(type: Logged["type"]): number {
    return this.log.filter((ev) => ev.type === type).length;
  }
}

/** How far a backend may be off where solvers differ by their nature. One that needs more says why in its test file. */
export const STRICT = {
  /** Units that a box may wander sideways after it landed flat, with restitution 0, 0.2 and 0.8. */
  landingDrift: [0.01, 0.01, 0.01] as readonly [number, number, number],
  /** Radians that it may turn. */
  landingTurn: 0.001,
  /** Digits of a velocity that an area changed. */
  areaDigits: 6,
  /** Units per second that a body may get above the speed of a belt. */
  beltOvershoot: 1,
};
export type Tolerances = typeof STRICT;

/** What the test groups work with. */
export interface Contract {
  readonly tolerances: Tolerances;
  readonly scene: (
    settings?: Physics2DOptions["settings"],
    beforePhysics?: (app: App) => void,
  ) => Scene;
  readonly capabilities: Capabilities;
}
