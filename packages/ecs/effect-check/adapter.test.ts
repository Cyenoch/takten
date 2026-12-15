import { expect, test } from "bun:test";
import { Context, Effect, Exit, PubSub } from "effect";
import type { World } from "./entry";

// The adapter lives outside this folder, so run from source its `import "effect"` would not see
// this folder's node_modules (and installing effect next to the adapter would shadow a consumer's
// own copy). Bundling it into node_modules/.adapter-build keeps `effect` external and resolvable.
const outdir = `${import.meta.dir}/node_modules/.adapter-build`;
const build = await Bun.build({
  entrypoints: [`${import.meta.dir}/entry.ts`],
  outdir,
  target: "bun",
  external: ["effect"],
});
if (!build.success) throw new AggregateError(build.logs, "Bundling the Effect adapter failed");
const {
  bridgeEventChannelToPubSub,
  defineComponent,
  defineEvent,
  defineRuntimeResource,
  i32,
  makeScopedWorld,
  makeWorldLayer,
  observeComponentScoped,
}: typeof import("./entry") = await import(`${outdir}/entry.js`);

class GameWorld extends Context.Service<GameWorld, World>()("GameWorld") {}

test("the World layer provides a live World and disposes it when the scope closes", () => {
  let released = 0;
  const Audio = defineRuntimeResource<"Audio", object>("Audio", {
    create: () => ({}),
    dispose: () => {
      released++;
    },
  });
  const layer = makeWorldLayer(GameWorld, { maxEntities: 8, resources: [Audio] });

  const program = Effect.gen(function* () {
    const world = yield* GameWorld;
    const e = world.spawn();
    return { world, alive: world.isAlive(e), disposedInside: world.disposed };
  });
  const out = Effect.runSync(Effect.scoped(program.pipe(Effect.provide(layer))));

  expect(out.alive).toBe(true);
  expect(out.disposedInside).toBe(false);
  expect(out.world.disposed).toBe(true);
  expect(released).toBe(1);
});

test("a scoped World is released on scope close even when the program fails", () => {
  let captured: World | undefined;
  const program = Effect.gen(function* () {
    captured = yield* makeScopedWorld({ maxEntities: 4 });
    return yield* Effect.fail("boom");
  });
  const exit = Effect.runSyncExit(Effect.scoped(program));
  expect(Exit.isFailure(exit)).toBe(true);
  expect(captured?.disposed).toBe(true);
});

test("drained events reach a subscriber as copies, and the pooled payload can be reused", () => {
  const Hit = defineEvent(
    "Hit",
    () => ({ amount: 0 }),
    (ev) => {
      ev.amount = 0;
    },
  );
  const program = Effect.gen(function* () {
    const world = yield* makeScopedWorld({ maxEntities: 4, events: [Hit] });
    const pubsub = yield* PubSub.unbounded<{ amount: number }>();
    const subscription = yield* PubSub.subscribe(pubsub);
    for (const amount of [7, 9]) {
      world.events.emit(Hit, (ev) => {
        ev.amount = amount;
      });
    }
    const drained = bridgeEventChannelToPubSub(world, Hit, pubsub, (ev) => ({ amount: ev.amount }));
    // Reuse the pool before the subscriber reads: copies must not change.
    world.events.emit(Hit, (ev) => {
      ev.amount = 1000;
    });
    const first = yield* PubSub.take(subscription);
    const second = yield* PubSub.take(subscription);
    return { drained, amounts: [first.amount, second.amount], left: world.events.count(Hit) };
  });
  const out = Effect.runSync(Effect.scoped(program));
  expect(out).toEqual({ drained: 2, amounts: [7, 9], left: 1 });
});

test("observeComponentScoped tears down observers and cleanups when the Scope closes", () => {
  const Counter = defineComponent("Counter", { n: i32(0) });
  const events: string[] = [];
  const program = Effect.gen(function* () {
    const world = yield* makeScopedWorld({ maxEntities: 4, components: [Counter] });
    yield* observeComponentScoped(world, Counter, {
      onAdd: (_w, eid, data) => {
        events.push(`add:${eid}:${data.n}`);
        return () => events.push(`cleanup:${eid}`);
      },
      onRemove: (_w, eid, data) => {
        events.push(`remove:${eid}:${data.n}`);
      },
    });
    const e1 = world.spawn();
    world.add(e1, Counter, { n: 5 });
    const e2 = world.spawn();
    world.add(e2, Counter, { n: 9 });
    world.remove(e1, Counter);
  });
  Effect.runSync(Effect.scoped(program));
  expect(events.length).toBe(5);
  expect(events[0]).toMatch(/^add:/);
  expect(events[2]).toMatch(/^remove:/);
  expect(events[3]).toMatch(/^cleanup:/);
  expect(events[4]).toMatch(/^cleanup:/);
});
