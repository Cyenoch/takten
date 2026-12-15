import type { RawResourceDef } from "@takten/ecs";
import { CurrentApp, type AnyAppBuilder, type App, type Capabilities } from "@takten/core";
import { Context, Effect, Layer, type Scope } from "effect";

import { Physics2DSettings } from "./components";
import type { Physics2DApi, Physics2DDevice } from "./contract";
import { GroundTable } from "./queries/groundTable";
import { StaticGround } from "./queries/staticGround";
import type { StaticGround2DApi } from "./staticGround";

export class Physics2D extends Context.Service<Physics2D, Physics2DApi>()(
  "@takten/physics2d/Physics2D",
) {}

export class StaticGround2D extends Context.Service<StaticGround2D, StaticGround2DApi>()(
  "@takten/physics2d/StaticGround2D",
) {}

export interface Physics2DBackend<out E = never, out R = never> {
  readonly name: string;
  readonly capabilities: Capabilities;
  /** Whether its step takes `StaticGround.chunks` into account. */
  readonly staticGround?: boolean;
  /** Registers what the backend needs besides the contract's own components, e.g. Arena resources. */
  register?(b: AnyAppBuilder): void;
  create(app: App): Effect.Effect<Physics2DDevice, E, Scope.Scope | R>;
}

export function providePhysics2d<E, R>(
  b: AnyAppBuilder,
  backend: Physics2DBackend<E, R>,
  table: RawResourceDef<"StaticGround2D">,
  settings:
    | {
        readonly gravityX?: number;
        readonly gravityY?: number;
        readonly substeps?: number;
        readonly unitsPerMeter?: number;
        readonly sleepTime?: number;
      }
    | undefined,
) {
  const unable = backend.staticGround ? null : backend.name;
  // Before the backend, which looks it up.
  const withGround = b.provide(StaticGround2D, {
    backend: backend.name,
    capabilities: backend.capabilities,
    layer: Layer.effect(
      StaticGround2D,
      Effect.map(
        CurrentApp,
        ({ world }) => new StaticGround(world, new GroundTable(world, table), unable),
      ),
    ),
  });
  return withGround.provide(Physics2D, {
    backend: backend.name,
    capabilities: backend.capabilities,
    layer: Layer.effect(
      Physics2D,
      Effect.gen(function* () {
        const app = yield* CurrentApp;
        Object.assign(app.world.resource(Physics2DSettings), settings);
        return yield* backend.create(app);
      }),
    ),
  });
}
