# `@takten/ecs`

A game-agnostic TypeScript Entity Component System for deterministic fixed-step simulations with rollback. No runtime dependencies. Written for `strict` + `noUncheckedIndexedAccess`.

- **One Arena.** All simulation state lives in a single 8-byte-aligned `ArrayBuffer`: a snapshot is a copy of what is in use, a state hash is one xxHash32 pass over the same bytes.
- **Three storage tiers.** `dense` (one row per entity slot), `sparse` (packed sparse-set with its own capacity), `tag` (bitset only).
- **Typed handles.** `EntityId` is a branded 30-bit integer (`generation:14 | slot:16`), so at most 65535 entities per World; stale handles are rejected. A slot issues 16383 ids and is then retired, so on one timeline an id is never issued twice and a stale one never compares alive again (restoring an older snapshot goes back to the ids of that moment). A World can therefore spawn `maxEntities * 16383` entities in its lifetime; past that `spawn` throws `CAPACITY_EXCEEDED`.
- **Two-phase structural changes.** `world.commands` queues, `world.flush()` applies in FIFO order. Immediate variants exist for setup code.
- **Relations.** Exclusive (one target, intrusive child list) and multi (edge pool), with `orphan` or `cascade` on target destroy.

## Quick start

```ts
import {
  Read,
  SnapshotRing,
  Without,
  createSchedule,
  createWorld,
  defineBlueprint,
  defineComponent,
  defineRelation,
  defineTag,
  entry,
  f32,
} from "@takten/ecs";

const Position = defineComponent("Position", { x: f32(0), y: f32(0) });
const Velocity = defineComponent("Velocity", { vx: f32(0), vy: f32(0) });
const Burn = defineComponent("Burn", { dps: f32(0) }, { storage: "sparse", capacity: 128 });
const Frozen = defineTag("Frozen");
const ChildOf = defineRelation("ChildOf", { acyclic: true, onDeleteTarget: "cascade" });

const world = createWorld({
  maxEntities: 4096,
  seed: 1337,
  components: [Position, Velocity, Burn, Frozen],
  relations: [ChildOf],
});

const Mover = defineBlueprint("Mover", [entry(Position), entry(Velocity, { vx: 60 })]);
const parent = world.spawnBlueprint(Mover);
const child = world.spawnBlueprint(Mover);
world.relate(child, ChildOf, parent);

const movers = world.query(Position, Read(Velocity), Without(Frozen));
const [pos, vel] = movers.cursors;

const schedule = createSchedule(world)
  .addPhase("sim")
  .addSystem("sim", "integrate", (_world, dt) => {
    for (let i = 0, n = movers.count(); i < n; i++) {
      movers.seek(i);
      pos.x += vel.vx * dt;
      pos.y += vel.vy * dt;
    }
  })
  .addFlush("sim");

const ring = new SnapshotRing(world, 64);
ring.capture(world);
schedule.run(1 / 60);
const hash = world.stateHash();

ring.restore(world, world.tick);
schedule.run(1 / 60);
console.assert(world.stateHash() === hash);

world.destroyImmediate(parent); // cascades to `child`
console.assert(world.aliveCount === 0);
```

## Iterating a query

A query caches its matching slots and resyncs only when a component it watches changed. There are three ways to walk it:

| Style                          | Code                                                                     | Use it for                                                                 |
| ------------------------------ | ------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `cursors` + `seek(i)`          | `const [pos, vel] = q.cursors; for (...) { q.seek(i); pos.x += vel.vx }` | The default for systems. Typed field access, no `!`, no allocation.        |
| `slots()` + `world.col()`      | `const s = q.slots(); for (...) px[s[i]] += vx[s[i]]`                    | The hottest loops on dense components. Raw typed arrays.                   |
| `each(cb)` / `forEachSlot(cb)` | `q.each((e, pos, vel) => { ... })`                                       | Convenience, and loops that make immediate structural changes (see below). |

A `seek` or `slots()` loop is your own code, so the engine specializes it for that one system. In the `Position += Velocity * dt` loop over 10,000 dense entities, `seek` measured about 0.75 ns per entity on V8 (Node 26) and 1.35 ns on JavaScriptCore (Bun 1.4). A callback is only that fast when the engine can inline it into the library's loop, which in the same loop depended on its shape:

- V8 inlines a callback that reads no outer variables (about 1 ns per entity); one that captures a variable such as `dt` costs about 3-4 ns.
- JavaScriptCore inlines a callback defined once (about 1.3 ns); an arrow function created anew on every frame costs about 2.8 ns.
- Once several systems pass different callbacks through `each`, the shared call site stops inlining any of them.

Measured costs per engine are in [Benchmarks](#benchmarks).

Rules:

- The matches are collected when the loop starts (`each`, `forEachSlot`) or at the last `count()` / `slots()` call. Entities that start matching inside the loop show up next time.
- Inside a loop, make structural changes through `world.commands` and flush afterwards. `each` and `forEachSlot` also tolerate immediate changes: an entity destroyed, or stripped of a required component, before its turn is skipped. `seek` and `slots()` loops do not re-check, so an immediate destroy/remove there leaves later indices pointing at freed or reused rows.
- `snapshot()` and `restore()` throw `INVALID_OPERATION` inside `each` / `eachWithIndex` / `forEachSlot`, inside `read` / `mutate` callbacks, inside relation visitors and inside lifecycle listeners.
- Call `seek` as `q.seek(i)`. Inside `each` on the same query that throws `INVALID_OPERATION`; a reference saved earlier (`q.seek.bind(q)`) throws a `TypeError` there instead.
- A query owns one set of cursors. Nested `each`, or `seek` inside `each`, on the same query throws `INVALID_OPERATION`; use a second query for pair loops.
- `seek(i)` does not bounds-check: `i` must be below the last `count()`.
- For a `sparse` component, index its columns with `world.indexOf(eid, Component)`, not with the slot.

Outside queries:

- `const hp = world.field(Health, "cur")` binds one field once; `hp.has(e)`, `hp.get(e)`, `hp.set(e, v)` then only check the entity. Use it for random access in systems (targets, parents, collision pairs): it measured 8-14x faster than `getField` / `setField`, which resolve the component and field on every call.
- `world.read(e, C, fn)` / `world.mutate(e, C, fn)` give a scoped cursor without allocating. The cursor is valid only until the callback returns, so an `async` callback is a type error here, as it is for `each` / `eachWithIndex` / `forEachSlot`. If the callback removes the component from the cursor's own entity, or destroys it, later reads through the cursor give `undefined` and writes are dropped.
- `getField` / `setField` touch one field, `get` returns a plain-object copy.
- Init and patch objects (`add`, `set`, blueprint entries) are read while the World refuses every call: a property getter on one that calls the World gets `INVALID_OPERATION`. A failed `add` of a new component leaves nothing behind; a failed patch of an existing one keeps the fields written before the failure.

## Structural changes

- `world.commands.spawn/add/addTag/remove/destroy/relate/unrelate/spawnBlueprint` queue work; `world.flush()` (or a Schedule flush point) applies it. Commands queued by hooks during a flush run in the same flush.
- `commands.destroy(e)` marks the entity `pendingDestroy` at once (queries skip it unless `includePendingDestroy`), and frees the slot at flush. Repeating it for the same entity takes no queue space; an entity that is marked but not queued (`world.markDestroy`, a command dropped by `commands.clear()`) is queued.
- `world.assertSpawnCapacity(blueprints)` checks the entity slots and sparse rows needed to spawn one entity per blueprint immediately. It counts retired slots and already reserved IDs, and uses the sparse limits registered in this World. It throws `CAPACITY_EXCEEDED` on overflow. The check leaves allocation to the caller and does not flush queued commands.
- `spawnBlueprint(bp, overrides)` merges the overrides into the blueprint's entries before adding, so `onAdd` listeners see the final values.
- `world.commands.spawnBlueprint` reserves an ID at the same point as `world.commands.spawn`. Entries attach in blueprint order, followed by extra components in override order. With identical starting state, the same successful spawn and insertion sequence with merged initial values produces the same entity IDs and packed component row order as incremental adds. Queued blueprints attach their entries together when their command is processed.
- `world.inbox.drain(fn)` delivers the commands queued when it starts; commands pushed by `fn` wait for the next drain. If `fn` throws, that command is dropped and the rest stay queued. A nested `drain` throws.
- A command aimed at an entity that died earlier in the step is skipped. A command that throws is dropped, the rest stay queued, and the error propagates.
- Destroying is re-entrant: listeners may destroy other entities, and cascades of any depth run iteratively. A `destroyImmediate` called from a destroy or remove listener queues the entity; it is destroyed when the outermost `destroyImmediate` / `remove` has finished, so the remaining listeners of that call still see it alive. A listener cannot attach components to the entity being torn down (`INVALID_OPERATION`).
- A blueprint that fails part-way destroys the entity it started, also inside a destroy listener.

## Relations

```ts
const ChildOf = defineRelation("ChildOf", { acyclic: true, onDeleteTarget: "cascade" });
const Targets = defineRelation("Targets", { exclusive: false, capacity: 1024 });
```

- Exclusive relations hold one target per source. `acyclic: true` makes `relate` reject an edge that would close a cycle; leave it off for relations that may legitimately loop (mutual "follows").
- Multi relations hold up to `capacity` edges in total. Duplicate edges are ignored.
- `eachSource` and `eachTarget` visit the newest edge first. The order lives in the Arena, so it is the same after a restore. Their visitors may relate, unrelate and destroy: edges added during the visit are not visited, edges removed before their turn are skipped. `eachEdge` does not allow changes to the relation inside its visitor.

## Snapshots and determinism

**Arena v4** changes component placement, sparse packing and the layout fingerprint. Rebuild client, server and editor together and regenerate World saves, replay recordings, network checkpoints and device reference hashes from matching simulation inputs. To roll back a release, restore the previous build and its matching images together. An incompatible image fails with `SNAPSHOT_MISMATCH` before publication.

- `world.snapshot()` stores sparse rows and resizable resources at their used lengths with word padding. Large Worlds store each dense component through its highest occupied slot. Removing a component clears its row. Small non-exact tables can still be copied together. `inspectSnapshot(world)` reports live entries, capacity, row width and actual bytes including holes and padding. Fixed bytes plus all table bytes equal `world.snapshotByteLength`.
- When migrating a dense component to sparse storage, use `slotOrder: true` to keep it from driving queries in packed order. Existing query drivers retain priority. Address raw columns with `world.indexOf(entity, component)` after each structural change.
- `snapshot(target)` writes to the first bytes of a target that may be larger (and must not alias `world.arenaBytes`), and returns a view of them. `SnapshotBuffer` is memory for one snapshot after another, with an eighth more than it needs, which it replaces only when the state has outgrown it.
- `new SnapshotRing(world, capacity)` keeps writable full slots. Pass `{ storage: "pages" }` for shared history. Each capture compares 4096-byte pages at matching offsets, including tail length. Both modes allocate storage as captures arrive and release discarded images on rewind or clear. Neither mode canonicalizes local NaNs. Export a portable image with `world.snapshot()`.
- `getBuffer(tick)` returns a writable slot view in full mode and an independent copy in pages mode. `copyInto(tick, target)` returns the written length, rejects short targets before writing and returns `undefined` for an absent tick. The newest capture wins. Restoring retires its future before observers run. A rejected restore retains that future.
- `stats()` reports retained captures, logical image bytes, resident storage, its reusable capture/restore scratch, pages with multiple owners and peak bytes including staging. The measurement counts a tick, length and 8-byte reference per slot, an 8-byte reference per page entry and one 4-byte counter per distinct page plus its exact data. Released pages have no free pool. The measurement excludes VM object headers, caller-owned copies, the World and solver allocations.
- Before hashing or capturing, every NaN is rewritten to one bit pattern, so `stateHash()` agrees across engines and CPU architectures. Nothing the simulation can observe changes: `-0` stays `-0`, and hashes as a different state than `+0`.
- `snapshot()` throws while commands are queued or events are undelivered (both live outside the Arena), and both `snapshot()` and `restore()` throw inside a flush, a lifecycle listener, a `read` / `mutate` callback, a relation visitor or a query callback loop: they belong at a step boundary.
- Equal states have equal snapshots and hashes, no matter what was in the unused room before. `stateHash()` is the xxHash32 of what `snapshot()` returns. After a restore nothing of the old state is left. Writing to a raw column (`col`, `columns`) at rows that are not in use, or through a cursor whose row was removed, breaks this, and a rollback does not undo such a write.
- `restore()` checks the layout, format, attached buffer and lengths implied by the snapshot counts before replacing the Arena (`SNAPSHOT_MISMATCH`). Callers must keep the source bytes stable throughout the call, including when sharing a buffer across threads.
- An owner of native state can register `world.prepareRawRestore(def, (bytes, tick) => ({ publish, discard }))` and call the returned function to unsubscribe. Both direct and ring restores prepare from isolated copies of the used bytes. Validate and allocate there, without accessing the World. Throwing rejects the candidate (`SNAPSHOT_CORRUPT`) and discards previous candidates in reverse order. A rejected candidate preserves the live state, queues, ring position and restore count.
- After replacement, the World drops pending commands and events, increments `restoreCount` and calls each owner's non-throwing `publish` before observers and runtime `onRestore` callbacks. Ownership transfers on entry to `publish`. The inbox survives.
- Use `onRestore(value, world)` to rebuild a runtime resource from the Arena. Use `afterRestore(value, world)` for derived data that reads other restored resources. Direct and ring restores run both passes synchronously in registration order. If a callback throws, the World finishes that pass and rethrows the first error. A failed `onRestore` pass skips `afterRestore`.
- When an App step fails after a simulation write, an event queue change or a capacity rejection, restore a known-good snapshot explicitly before stepping or capturing again. The failure path leaves recovery and its observers to the caller. A write-free exception can be retried. Development checks clear unconsumed events and allow a retry when simulation data stayed clean.
- Acquire mutable typed arrays via `col`, `columns`, `rawResource` or `arenaBytes` in the step that writes them. The World counts access to a writable array because JavaScript writes through an existing array reference bypass the World. For cached writable views, call `world.markMutated()` immediately before the first write in each step. Use `readRawResource(def)` and `readColumns(def)` for read-only access. Field references, query cursors and binary resource cursors track writes through their setters.
- A failed solve or a failure after replacement sets `restoreStatus` to `faulted`. This blocks steps, snapshots, saves and ring captures. Restore an earlier known-good checkpoint to resume. Failed recovery with a registered solver sets `terminated` and prevents further restores.
- A raw resource has a fixed length, or one that is part of the state:

  ```ts
  const Image = defineRawResource("Image", 1_000_000, { resizable: true }); // at most; starts with 0 bytes

  world.resizeRawResource(Image, bytes.length).set(bytes); // keeps the first bytes, new ones are 0
  world.rawResource(Image); // the bytes in use
  ```

  The room stays reserved in the Arena, but snapshots and hashes contain only the bytes in use. A view from before a resize or a restore keeps its length: ask for a new one.

- State outside the Arena is yours to roll back: runtime resources (via `onRestore`) and anything captured in closures. Event objects are reused only when `defineEvent` has a `reset`; without one each event comes fresh from the factory.
- An event visitor cannot swap or clear the event buffers, snapshot or restore the World, or dispose it while holding a pooled event.
- Snapshot bytes and `stateHash()` assume a little-endian machine.

## Errors

Every failure is an `EcsError` with a `code`: `INVALID_CONFIG`, `INVALID_ENTITY`, `INVALID_OPERATION`, `MISSING_COMPONENT`, `COMPONENT_NOT_REGISTERED`, `RELATION_NOT_REGISTERED`, `RESOURCE_NOT_REGISTERED`, `CAPACITY_EXCEEDED`, `READONLY_CURSOR`, `SNAPSHOT_MISMATCH`, `WORLD_DISPOSED`. Messages name the operation, the component and the entity.

## Inline authoring metadata

Components, tags, and field descriptors may declare optional `authoring` metadata inline for editor and build tools (`@takten/build` discovers exported `defineComponent` / `defineTag` declarations automatically without requiring a manual `src/authoring.ts`):

```ts
const Health = defineComponent(
  "Health",
  {
    hp: f32(100, { authoring: { label: "Hit Points", min: 0, max: 100, step: 1, unit: "hp" } }),
    tint: u32(0xffffff, { authoring: { label: "Tint", color: true } }),
  },
  {
    authoring: {
      label: "Vitality",
      description: "Entity hit points and tint",
      group: "gameplay",
      color: "#33cc77",
      icon: "heart",
    },
  },
);
```

- Component/tag `authoring` fields: `label`, `description`, `group`, `color`, `icon`, `hidden`.
- Field `authoring` fields: `label`, `description`, `min`, `max`, `step`, `unit`, `color`, `hidden`, `group`.
- Authoring metadata is validated eagerly (e.g. finite `min`/`max`/`step`, `min <= max`, `step > 0`, numeric fields for bounds/step, `u32` for `color: true`), frozen at definition time, and never stored in the Arena or read on hot query paths, preserving identical Arena layouts, snapshot bytes, and state hashes.

## Optional Effect adapter (`@takten/ecs/effect`)

The core entry imports nothing. `@takten/ecs/effect` is a separate entry that imports `effect` (optional peer dependency, verified against `effect@4.1.6`):

```ts
import { Context, Effect, PubSub } from "effect";
import type { World } from "@takten/ecs";
import { bridgeEventChannelToPubSub, makeWorldLayer } from "@takten/ecs/effect";

class GameWorld extends Context.Service<GameWorld, World>()("GameWorld") {}

// The World is created when the layer is built and disposed when its scope closes.
const GameWorldLive = makeWorldLayer(GameWorld, { maxEntities: 4096, events: [Hit] });

const endOfStep = Effect.gen(function* () {
  const world = yield* GameWorld;
  // Copies each pooled event out and publishes it without suspending.
  return bridgeEventChannelToPubSub(world, Hit, hitPubSub, (ev) => ({ amount: ev.amount }));
});
```

`makeScopedWorld(config)` gives the same World as a scoped Effect without a layer. Keep Effect at step boundaries; do not run fibers inside per-entity loops.

## Benchmarks

Average microseconds per round, lower is better, best in each row in bold. Measured on an Apple M5 Pro with `bench-compare/compare.bench.ts`: every library gets the same entity counts, initial values, warmup and sample count, and each result is verified before it is timed. The script also prints p99 and ops/s.

Paths measured for the other libraries: bitecs on raw typed-array SoA, koota on `cacheQuery` + `useStores`, becsy on a native `System` (perf build), miniplex on a cached query. `@takten/ecs` is shown in every iteration style.

**This package before and after the review** (`bench/ecs.bench.ts`, Bun, average per step)

| Measurement                       |  Before |   After |
| --------------------------------- | ------: | ------: |
| Scenario A, `query.each`          | 37.3 µs | 20.8 µs |
| Scenario A, `cursors` + `seek`    |       — | 15.6 µs |
| Scenario A, `forEachSlot` + `col` | 10.6 µs | 12.1 µs |
| Scenario B, structural churn      |  167 µs | 71.8 µs |
| Scenario B, structural churn p99  |  603 µs |  124 µs |
| `SnapshotRing.capture()`          |  7.6 µs |  2.8 µs |
| `world.stateHash()`               | 25.7 µs | 20.2 µs |
| Arena size (bytes)                | 184,456 | 200,856 |

The Arena grew because multi-relations keep per-entity edge lists.

**Iteration, 10,000 entities**

Bun 1.4.5 (JavaScriptCore):

| Scenario              |  `slots` | `seek` | `each` | `forEachSlot` |   bitecs | koota | becsy | miniplex |
| --------------------- | -------: | -----: | -----: | ------------: | -------: | ----: | ----: | -------: |
| `simple_iter`         | **5.55** |  15.13 |  31.70 |          7.00 |     6.67 | 23.86 | 21.76 |    18.50 |
| `packed_5`            | **8.39** |  20.76 |  68.63 |         10.31 |     9.50 | 24.61 | 40.76 |    29.39 |
| `frag_iter`           | **2.28** |   5.26 |  17.39 |          4.98 |     2.70 | 15.82 | 10.53 |    21.23 |
| `selective_query` 20% | **0.55** |   0.99 |   5.12 |          3.11 |     0.80 |  5.15 |  4.50 |     2.42 |
| `selective_query` 2%  |        — |   0.66 |   1.43 |          1.56 | **0.49** |  1.52 |  2.00 |     0.54 |

Node 26.13.1 (V8):

| Scenario              |   `slots` |    `seek` | `each` | `forEachSlot` | bitecs | koota | becsy | miniplex |
| --------------------- | --------: | --------: | -----: | ------------: | -----: | ----: | ----: | -------: |
| `simple_iter`         |  **6.61** |      7.02 |   9.46 |         40.38 |   8.61 | 12.50 |   241 |    53.12 |
| `packed_5`            | **18.34** | **18.34** |  25.69 |         88.53 |  19.82 | 27.56 |   433 |      115 |
| `frag_iter`           |      7.06 |  **7.05** |   9.45 |         50.28 |   7.12 | 11.28 | 98.24 |    42.70 |
| `selective_query` 20% |      1.46 |  **1.42** |  10.17 |          9.98 |   2.21 |  2.81 | 20.34 |     4.57 |
| `selective_query` 2%  |         — |  **0.37** |   1.66 |          2.25 |   0.46 |  0.38 |  4.97 |     0.66 |

**Structural changes, random access, relations**

Bun 1.4.5 (JavaScriptCore):

| Scenario                  | `@takten/ecs` |   bitecs | koota | becsy | miniplex |
| ------------------------- | ------------: | -------: | ----: | ----: | -------: |
| `entity_cycle`            |     **93.95** |      293 |   811 | 1,649 |      313 |
| `add_remove`              |       **141** |      881 |   938 |   571 |    2,167 |
| `random_access`           |          6.88 | **4.62** | 40.40 | 54.22 |     6.64 |
| relation: attach          |      **3.72** |    1,900 | 97.45 |     — |        — |
| relation: traverse        |      **5.95** |     8.32 | 18.34 |     — |        — |
| relation: cascade destroy |     **19.19** |  171,769 |   349 |     — |        — |

Node 26.13.1 (V8):

| Scenario                  | `@takten/ecs` |  bitecs | koota | becsy | miniplex |
| ------------------------- | ------------: | ------: | ----: | ----: | -------: |
| `entity_cycle`            |       **117** |     315 | 1,149 |   847 |      255 |
| `add_remove`              |       **178** |     898 | 1,532 | 1,017 |    2,542 |
| `random_access`           |     **14.05** |   24.93 | 45.46 |   179 |    22.46 |
| relation: attach          |      **7.05** |   2,374 | 99.39 |     — |        — |
| relation: traverse        |      **8.93** |   18.27 | 15.34 |     — |        — |
| relation: cascade destroy |     **24.91** | 158,480 |   468 |     — |        — |

Scenarios: `simple_iter` is `Position += Velocity`; `packed_5` reads and writes 5 components; `frag_iter` iterates one shared component across 26 exclusive tags; `selective_query` 20% is `Position ∧ Sel ∧ ¬Blocked`, 2% joins a sparse component; `entity_cycle` creates then destroys 1,000 three-component entities; `add_remove` adds then removes a component on 5,000 entities; `random_access` does 5,000 shuffled has + read + write; the relation rows use 100 parents with 10 children each. Increments are fractions (0.5), not 1: with whole numbers V8 specializes `Float32Array` math for small integers and every typed-array library pays a conversion per store.

Reading the numbers:

- `slots()` + `col()` matches or beats raw bitecs on dense iteration on both engines. `seek` matches it on V8 and costs about 2-2.5x on JavaScriptCore.
- The `each` and `forEachSlot` columns are the unfavourable callback shapes described in [Iterating a query](#iterating-a-query): a new arrow function per round, capturing its columns. `each` captures nothing here, so V8 inlines it in the first rows and JavaScriptCore does not; `forEachSlot` captures the columns, so it is slow on V8. All scenarios run in one process, so the later rows also show the shared call site: by `selective_query` several different callbacks have gone through `each`.
- The 2% row has no `slots` entry (a sparse column is indexed by row, not slot). There `seek` is within 1.5x of bitecs and miniplex on JavaScriptCore, and ahead of every library on V8.
- `random_access` uses `world.field()`. With `has` + `slotOf` + `col` the round takes 8.63 µs on Bun and 28.44 µs on Node; through `getField` / `setField` 96.42 µs and 116 µs.
- `entity_cycle` uses immediate calls. Through `commands` + `flush` it takes 130 µs on Bun and 161 µs on Node. In `entity_cycle` and `add_remove` the `@takten/ecs` query is resynced after each half, because the other libraries update their queries eagerly.
- "—" means not measured: miniplex has no relations, and becsy's ref/backref relations were not ported.
- Known biases: becsy can only touch entities inside a system, so its checksum and its promise-returning `execute()` are inside the timed region; in the 2% scenario bitecs and koota store the rare field in a full-size column while `@takten/ecs` uses a 200-row sparse store; each library's `has` checks different things (miniplex tests a property, `@takten/ecs` also verifies the handle's generation).
- Results move by 10-20% between runs, and by more for the sub-microsecond rows, which include the cost of reading the clock.
- The V8 numbers come from Node, not from a browser.

## Development

```bash
bunx tsc -p packages/ecs/tsconfig.json --noEmit
bun test packages/ecs/tests
bun packages/ecs/bench/ecs.bench.ts                    # package scenarios
cd packages/ecs/bench-compare && bun compare.bench.ts  # vs bitecs / koota / becsy / miniplex
cd packages/ecs/effect-check && bun install && bun run typecheck && bun test  # adapter vs real effect
```

`bench-compare` verifies each implementation's result before timing it. To measure under V8, bundle with `bun build compare.bench.ts --target=node --outfile=<file>.mjs` and run the file with Node.
