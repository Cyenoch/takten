/**
 * Optional Effect 4 adapter, exported as `@takten/ecs/effect`.
 *
 * This is the only file of the package that imports `effect` (an optional peer dependency); the
 * core entry under `src/` stays dependency-free. Effect drives lifecycles and the async edges of
 * the game; nothing here runs inside the per-entity loops of a simulation step.
 */
import { Effect, Layer, PubSub, Scope, type Context } from "effect";
import type { EventDef } from "../src/events";
import type { AnyDataComponentDef, ComponentSchema, TagDef } from "../src/schema";
import {
  createWorld,
  type ComponentLifecycleHandlers,
  type ObserveOptions,
  type TagLifecycleHandlers,
  type World,
  type WorldConfig,
} from "../src/world";

/** A World that is disposed (runtime resources released) when the enclosing Scope closes. */
export const makeScopedWorld = (config?: WorldConfig): Effect.Effect<World, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => createWorld(config)),
    (world) => Effect.sync(() => world.dispose()),
  );

/**
 * Layer providing a scoped World under `service`:
 *
 * ```ts
 * class GameWorld extends Context.Service<GameWorld, World>()("GameWorld") {}
 * const GameWorldLive = makeWorldLayer(GameWorld, { maxEntities: 4096 });
 * ```
 */
export const makeWorldLayer = <Self>(
  service: Context.Service<Self, World>,
  config?: WorldConfig,
): Layer.Layer<Self> => Layer.effect(service, makeScopedWorld(config));

/**
 * Drains one ECS event channel into a PubSub without suspending and returns the number of
 * events drained. Call it at a step boundary. Event payloads are pooled and reused, so `clone`
 * must copy out everything subscribers need. `PubSub.publishUnsafe` drops the value when a
 * bounded PubSub is full; use an unbounded or sliding PubSub if that must not happen.
 */
export function bridgeEventChannelToPubSub<T extends object, TOut>(
  world: World,
  eventDef: EventDef<string, T>,
  pubsub: PubSub.PubSub<TOut>,
  clone: (event: Readonly<T>) => TOut,
): number {
  return world.events.drain(eventDef, (event) => {
    PubSub.publishUnsafe(pubsub, clone(event));
  });
}

/**
 * Registers a typed component or tag lifecycle observer bound to the enclosing Effect `Scope`.
 * Automatically unsubscribes and runs pending entity cleanups when the Scope closes.
 */
export function observeComponentScoped<TSchema extends ComponentSchema>(
  world: World,
  def: AnyDataComponentDef<TSchema>,
  handlers: ComponentLifecycleHandlers<TSchema>,
  options?: ObserveOptions,
): Effect.Effect<void, never, Scope.Scope>;
export function observeComponentScoped(
  world: World,
  def: TagDef,
  handlers: TagLifecycleHandlers,
  options?: ObserveOptions,
): Effect.Effect<void, never, Scope.Scope>;
export function observeComponentScoped(
  world: World,
  def: AnyDataComponentDef | TagDef,
  handlers: ComponentLifecycleHandlers<ComponentSchema> | TagLifecycleHandlers,
  options?: ObserveOptions,
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.sync(() =>
      def.storage === "tag"
        ? world.observe(def, handlers as TagLifecycleHandlers, options)
        : world.observe(def, handlers as ComponentLifecycleHandlers<ComponentSchema>, options),
    ),
    (unsubscribe) => Effect.sync(() => unsubscribe()),
  ).pipe(Effect.asVoid);
}
