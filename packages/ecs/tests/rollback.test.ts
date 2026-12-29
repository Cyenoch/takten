import { describe, expect, test } from "bun:test";
import {
  EcsError,
  Read,
  SnapshotRing,
  With,
  Without,
  createSchedule,
  createWorld,
  defineBinaryResource,
  defineComponent,
  defineEvent,
  defineRawResource,
  defineRelation,
  defineRuntimeResource,
  defineTag,
  entitySlot,
  f32,
  f64,
  fixedArray,
  i32,
  u16,
  u32,
  u8,
  type EntityId,
  type EntityInspection,
  type World,
} from "../src/index";

interface TickRecord {
  readonly tick: number;
  readonly hash: number;
  readonly rngSample: number;
  readonly aliveEids: EntityId[];
  readonly inspections: (EntityInspection | null)[];
  readonly simRes: { stepSum: number; lastRng: number; history: number[] };
  readonly rawBytes: number[];
  readonly events: { kind: number; eid: number; value: number }[];
}

describe("Single-Arena deterministic rollback iron law", () => {
  function buildComplexSimulation(seed: number) {
    const Pos = defineComponent("Pos", { x: f32(0), y: f32(0) });
    const Vel = defineComponent("Vel", { vx: f32(0), vy: f32(0) });
    const Ledger = defineComponent("Ledger", {
      score: i32(0),
      energy: f64(10),
      buckets: fixedArray(u16(0), 4),
    });
    const Burn = defineComponent(
      "Burn",
      { dps: f32(1), left: u8(3) },
      { storage: "sparse", capacity: 64 },
    );
    const Active = defineTag("Active");
    const Shielded = defineTag("Shielded");

    const ChildOf = defineRelation("ChildOf", { exclusive: true, onDeleteTarget: "cascade" });
    const LinkedTo = defineRelation("LinkedTo", { exclusive: false, capacity: 128 });

    const SimState = defineBinaryResource("SimState", {
      stepSum: u32(0),
      lastRng: u32(0),
      history: fixedArray(u32(0), 4),
    });
    const RawRing = defineRawResource("RawRing", 32, {
      align: 8,
      init: (view) => {
        view[0] = 0x5a;
      },
    });

    let restoreCallbacks = 0;
    const DerivedCache = defineRuntimeResource("DerivedCache", {
      create: () => ({ countBySlot: new Map<number, number>() }),
      onRestore: (cache, w) => {
        restoreCallbacks++;
        cache.countBySlot.clear();
        const q = w.query(Read(Pos));
        q.forEachSlot((slot) => {
          cache.countBySlot.set(slot, w.tick);
        });
      },
    });

    const StepEvent = defineEvent(
      "StepEvent",
      () => ({ kind: 0, eid: 0, value: 0 }),
      (ev) => {
        ev.kind = 0;
        ev.eid = 0;
        ev.value = 0;
      },
    );

    const world = createWorld({
      maxEntities: 128,
      seed,
      components: [Pos, Vel, Ledger, Burn, Active, Shielded],
      relations: [ChildOf, LinkedTo],
      resources: [SimState, RawRing, DerivedCache],
      events: [StepEvent],
    });

    const moveQ = world.query(Pos, Read(Vel), With(Active));
    const burnQ = world.query(Ledger, Burn, Without(Shielded));
    const ledgerQ = world.query(Read(Ledger), With(Active));

    const schedule = createSchedule(world)
      .addPhase("step")
      .addSystem("step", "tickAndSpawn", (w) => {
        const tick = w.advanceTick();
        const res = w.resource(SimState);
        const raw = w.rawResource(RawRing);
        const r = w.rng.nextU32();
        res.lastRng = r;
        res.history.set(tick & 3, r);
        raw[tick & 31] = (r ^ tick) & 0xff;

        // Spawn 2 entities with dense + optional sparse + tags + relations
        for (let i = 0; i < 2; i++) {
          const e = w.commands.spawn();
          w.commands.add(e, Pos, {
            x: w.rng.nextRange(-50, 50),
            y: w.rng.nextRange(-50, 50),
          });
          w.commands.add(e, Vel, {
            vx: w.rng.nextRange(-5, 5),
            vy: w.rng.nextRange(-5, 5),
          });
          w.commands.add(e, Ledger, {
            score: w.rng.nextInt(1, 50),
            energy: w.rng.nextFloat() * 100,
            buckets: [tick & 0xffff, i, r & 0xff, (r >>> 8) & 0xff],
          });
          w.commands.addTag(e, Active);
          if (w.rng.chance(0.45)) {
            w.commands.add(e, Burn, { dps: 2.5 + i, left: 3 });
          }
          if (w.rng.chance(0.2)) {
            w.commands.addTag(e, Shielded);
          }
          w.events.emit(StepEvent, (ev) => {
            ev.kind = 1;
            ev.eid = e;
            ev.value = r & 0xffff;
          });
        }
      })
      .addFlush("step")
      .addSystem("step", "integrateAndRelate", (w, dt) => {
        let first: EntityId = 0 as EntityId;
        let prev: EntityId = 0 as EntityId;
        moveQ.each((e, pos, vel) => {
          pos.x += vel.vx * dt;
          pos.y += vel.vy * dt;
          if (first === 0) first = e;
          if (prev !== 0 && w.rng.chance(0.15)) {
            if (w.getTarget(e, ChildOf) === 0 && e !== first) {
              // Avoid creating cycles: always attach higher-slot or fresh child to `first`
              if (w.getTarget(first, ChildOf) === 0) {
                w.commands.relate(e, ChildOf, first);
              }
            }
            if (w.stats().relationCounts["LinkedTo"] !== undefined) {
              const relCount = w.stats().relationCounts["LinkedTo"] as number;
              if (relCount < 100) {
                w.commands.relate(prev, LinkedTo, e);
              }
            }
          }
          prev = e;
        });

        burnQ.each((e, ledger, burn) => {
          ledger.energy -= burn.dps;
          ledger.score += 1;
          burn.left -= 1;
          w.events.emit(StepEvent, (ev) => {
            ev.kind = 2;
            ev.eid = e;
            ev.value = ledger.score;
          });
          if (burn.left === 0) {
            w.commands.remove(e, Burn);
          }
        });

        // Deterministically destroy a subset to force slot reuse and relation cascades
        const toDestroy: EntityId[] = [];
        ledgerQ.each((e, ledger) => {
          if (ledger.energy < 25 && toDestroy.length < 3) {
            toDestroy.push(e);
          }
        });
        for (const victim of toDestroy) {
          w.commands.destroy(victim);
          w.events.emit(StepEvent, (ev) => {
            ev.kind = 3;
            ev.eid = victim;
            ev.value = w.tick;
          });
        }

        const res = w.resource(SimState);
        res.stepSum = (res.stepSum + w.aliveCount) >>> 0;
      })
      .addFlush("step");

    const recordTick = (): TickRecord => {
      const aliveEids: EntityId[] = [];
      for (let s = 1; s <= world.maxEntities; s++) {
        const e = world.entityAtSlot(s as ReturnType<World["slotOf"]>);
        if (e !== 0) aliveEids.push(e);
      }
      const events: { kind: number; eid: number; value: number }[] = [];
      world.events.drain(StepEvent, (ev) => {
        events.push({ kind: ev.kind, eid: ev.eid, value: ev.value });
      });
      const res = world.resource(SimState);
      return {
        tick: world.tick,
        hash: world.stateHash(),
        rngSample: res.lastRng,
        aliveEids,
        inspections: aliveEids.map((e) => world.inspect(e)),
        simRes: {
          stepSum: res.stepSum,
          lastRng: res.lastRng,
          history: [res.history.get(0), res.history.get(1), res.history.get(2), res.history.get(3)],
        },
        rawBytes: Array.from(world.readRawResource(RawRing)),
        events,
      };
    };

    return {
      world,
      schedule,
      recordTick,
      DerivedCache,
      getRestoreCallbacks: () => restoreCallbacks,
    };
  }

  test("capture at tick T -> advance K steps -> restore(T) -> replay K steps is bit-identical every tick", () => {
    const sim = buildComplexSimulation(20261127);
    const { world, schedule, recordTick, DerivedCache } = sim;
    const ring = new SnapshotRing(world, 32);

    const T = 20;
    const K = 35;

    // Warm up to tick T
    for (let i = 0; i < T; i++) {
      schedule.run(1 / 60);
      recordTick();
    }
    expect(world.tick).toBe(T);

    const entry = ring.capture(world);
    expect(entry.tick).toBe(T);
    expect(entry.byteLength).toBe(world.snapshotByteLength);
    expect(ring.has(T)).toBe(true);
    expect(ring.latestTick).toBe(T);
    expect(ring.count).toBe(1);
    expect(ring.getBuffer(T)?.byteLength).toBe(world.snapshotByteLength);

    const hashAtT = world.stateHash();

    // Advance K steps and record full state & hashes
    const original: TickRecord[] = [];
    for (let i = 0; i < K; i++) {
      schedule.run(1 / 60);
      original.push(recordTick());
    }
    expect(world.tick).toBe(T + K);
    expect(world.stateHash()).not.toBe(hashAtT);

    // Restore back to tick T
    expect(ring.restore(world, T)).toBe(true);
    expect(world.tick).toBe(T);
    expect(world.stateHash()).toBe(hashAtT);
    expect(sim.getRestoreCallbacks()).toBe(1);
    expect(world.getResource(DerivedCache).countBySlot.size).toBe(world.aliveCount);

    // Replay the exact same K steps and assert 100% bit-exact match on every single tick
    for (let i = 0; i < K; i++) {
      schedule.run(1 / 60);
      const replayed = recordTick();
      const expected = original[i] as TickRecord;
      expect(replayed.tick).toBe(expected.tick);
      expect(replayed.hash).toBe(expected.hash);
      expect(replayed.rngSample).toBe(expected.rngSample);
      expect(replayed.aliveEids).toEqual(expected.aliveEids);
      expect(replayed.simRes).toEqual(expected.simRes);
      expect(replayed.rawBytes).toEqual(expected.rawBytes);
      expect(replayed.events).toEqual(expected.events);
      expect(replayed.inspections).toEqual(expected.inspections);
    }

    // Two independent worlds with identical seed produce identical hashes
    const twin = buildComplexSimulation(20261127);
    for (let i = 0; i < T + K; i++) {
      twin.schedule.run(1 / 60);
      twin.recordTick();
    }
    expect(twin.world.stateHash()).toBe(world.stateHash());
  });

  test("SnapshotRing circular eviction, restoreLatest, and SNAPSHOT_MISMATCH guard", () => {
    const Pos = defineComponent("Pos", { x: f32(0) });
    const world = createWorld({ maxEntities: 8, components: [Pos] });
    const ring = new SnapshotRing(world, 3);

    expect(ring.restoreLatest(world)).toBe(false);
    expect(ring.restore(world, 0)).toBe(false);

    const hashes: number[] = [];
    for (let t = 0; t < 5; t++) {
      const e = world.spawn();
      world.add(e, Pos, { x: t * 10 });
      ring.capture(world);
      hashes.push(world.stateHash());
      world.advanceTick();
    }

    // Only ticks 2, 3, 4 remain in capacity-3 ring
    expect(ring.count).toBe(3);
    expect(ring.has(0)).toBe(false);
    expect(ring.has(1)).toBe(false);
    expect(ring.has(2)).toBe(true);
    expect(ring.has(4)).toBe(true);

    expect(ring.restoreLatest(world)).toBe(true);
    expect(world.tick).toBe(4);
    expect(world.stateHash()).toBe(hashes[4] as number);

    // Mismatched buffer size throws SNAPSHOT_MISMATCH
    let caught: unknown;
    try {
      world.restore(new Uint8Array(4));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EcsError);
    expect((caught as EcsError).code).toBe("SNAPSHOT_MISMATCH");

    ring.clear();
    expect(ring.count).toBe(0);
    expect(ring.latestTick).toBe(-1);
  });

  test("dead slot zeroing leaves no trace in stateHash(), and hashing or snapshotting keeps -0 observable", () => {
    const Dense = defineComponent("Dense", {
      x: f32(0),
      y: f64(0),
      arr: fixedArray(f32(0), 3),
    });
    const Sparse = defineComponent(
      "Sparse",
      { val: f32(0), tag: u32(0) },
      { storage: "sparse", capacity: 8 },
    );
    const Res = defineBinaryResource("Res", { a: f32(0), b: f64(0) });

    // 1) Dead slot zeroing: dirty entity destroyed == clean entity destroyed
    const wDirty = createWorld({
      maxEntities: 16,
      seed: 7,
      components: [Dense, Sparse],
      resources: [Res],
    });
    const wClean = createWorld({
      maxEntities: 16,
      seed: 7,
      components: [Dense, Sparse],
      resources: [Res],
    });

    const d1 = wDirty.spawn();
    wDirty.add(d1, Dense, { x: 9876.5, y: -4321.125, arr: [11, 22, 33] });
    wDirty.add(d1, Sparse, { val: 777.25, tag: 0xdeadbeef });
    wDirty.commands.destroy(d1);
    wDirty.flush();

    const c1 = wClean.spawn();
    wClean.add(c1, Dense, { x: 0, y: 0, arr: [0, 0, 0] });
    wClean.add(c1, Sparse, { val: 0, tag: 0 });
    wClean.commands.destroy(c1);
    wClean.flush();

    // Verify dead slot memory is explicitly zeroed
    const slot1 = entitySlot(d1);
    expect(wDirty.col(Dense, "x")[slot1]).toBe(0);
    expect(wDirty.col(Dense, "y")[slot1]).toBe(0);
    expect(wDirty.col(Sparse, "val")[0]).toBe(0);
    expect(wDirty.col(Sparse, "tag")[0]).toBe(0);

    // Byte-for-byte identical Arena and identical stateHash
    expect(wDirty.stateHash()).toBe(wClean.stateHash());
    expect(wDirty.arenaBytes).toEqual(wClean.arenaBytes);

    // 2) -0 is a distinct observable value: hashing and snapshotting must not rewrite it
    const wPos = createWorld({
      maxEntities: 16,
      seed: 7,
      components: [Dense, Sparse],
      resources: [Res],
    });
    const wNeg = createWorld({
      maxEntities: 16,
      seed: 7,
      components: [Dense, Sparse],
      resources: [Res],
    });

    const ep = wPos.spawn();
    const en = wNeg.spawn();
    wPos.add(ep, Dense, { x: 0, y: 0, arr: [0, 0, 0] });
    wNeg.add(en, Dense, { x: -0, y: -0, arr: [-0, -0, -0] });

    const rawF32 = wNeg.col(Dense, "x");
    const rawF64 = wNeg.col(Dense, "y");
    const sNeg = wNeg.slotOf(en);

    expect(wNeg.stateHash()).not.toBe(wPos.stateHash());
    wNeg.restore(wNeg.snapshot());
    expect(Object.is(rawF32[sNeg], -0)).toBe(true);
    expect(Object.is(rawF64[sNeg], -0)).toBe(true);
  });
});

describe("Snapshot / restore contracts", () => {
  const Pos = defineComponent("Pos", { x: f32(0), y: f32(0) });
  const Wide = defineComponent("Wide", { v: f64(0) });

  test("NaN values with different bit patterns hash and snapshot identically", () => {
    function worldWithNaN(f32Bits: number, f64Hi: number, f64Lo: number) {
      const world = createWorld({ maxEntities: 4, components: [Pos, Wide] });
      const e = world.spawn();
      world.add(e, Pos, { x: 1, y: 2 });
      world.add(e, Wide, { v: 3 });
      const slot = entitySlot(e);
      const x = world.col(Pos, "x");
      new Uint32Array(x.buffer, x.byteOffset, x.length)[slot] = f32Bits;
      const v = world.col(Wide, "v");
      const words = new Uint32Array(v.buffer, v.byteOffset, v.length * 2);
      const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
      words[slot * 2 + (littleEndian ? 1 : 0)] = f64Hi;
      words[slot * 2 + (littleEndian ? 0 : 1)] = f64Lo;
      expect(Number.isNaN(x[slot])).toBe(true);
      expect(Number.isNaN(v[slot])).toBe(true);
      return world;
    }
    const quiet = worldWithNaN(0x7fc00000, 0x7ff80000, 0);
    const negativeWithPayload = worldWithNaN(0xffc12345, 0xfff80000, 0xdeadbeef);
    const signaling = worldWithNaN(0x7f800001, 0x7ff00000, 1);

    expect(negativeWithPayload.stateHash()).toBe(quiet.stateHash());
    expect(signaling.stateHash()).toBe(quiet.stateHash());
    expect(negativeWithPayload.snapshot()).toEqual(quiet.snapshot());
    expect(signaling.snapshot()).toEqual(quiet.snapshot());
  });

  test("infinities keep their sign and are not treated as NaN", () => {
    const world = createWorld({ maxEntities: 4, components: [Pos, Wide] });
    const e = world.spawn();
    world.add(e, Pos, { x: Infinity, y: -Infinity });
    world.add(e, Wide, { v: -Infinity });
    world.stateHash();
    expect(world.get(e, Pos)).toEqual({ x: Infinity, y: -Infinity });
    expect(world.get(e, Wide).v).toBe(-Infinity);
  });

  test("restoring an older tick discards the snapshots of the abandoned future", () => {
    const world = createWorld({ maxEntities: 4, components: [Pos] });
    const ring = new SnapshotRing(world, 8);
    const e = world.spawn();
    world.add(e, Pos, { x: 0, y: 0 });
    for (let i = 0; i < 3; i++) {
      ring.capture(world);
      world.setField(e, Pos, "x", i + 1);
      world.advanceTick();
    }
    expect(ring.latestTick).toBe(2);

    expect(ring.restore(world, 0)).toBe(true);
    expect(world.tick).toBe(0);
    expect(world.get(e, Pos).x).toBe(0);
    expect(ring.has(1)).toBe(false);
    expect(ring.has(2)).toBe(false);
    expect(ring.latestTick).toBe(0);
    expect(ring.count).toBe(1);

    // The new timeline's tick 1 is the one that gets restored, not the abandoned one.
    world.setField(e, Pos, "x", 50);
    world.advanceTick();
    ring.capture(world);
    world.setField(e, Pos, "x", 99);
    expect(ring.restore(world, 1)).toBe(true);
    expect(world.get(e, Pos).x).toBe(50);
  });

  test("a snapshot from a World with a different layout of equal byte length is rejected", () => {
    const Other = defineComponent("Other", { a: f32(0), b: f32(0) });
    const source = createWorld({ maxEntities: 4, components: [Other] });
    const target = createWorld({ maxEntities: 4, components: [Pos] });
    const bytes = source.snapshot();
    expect(bytes.byteLength).toBe(target.snapshot().byteLength);
    const before = target.stateHash();

    let code = "";
    try {
      target.restore(bytes);
    } catch (err) {
      code = (err as EcsError).code;
    }
    expect(code).toBe("SNAPSHOT_MISMATCH");
    expect(target.stateHash()).toBe(before);
  });

  test("snapshot() refuses unflushed commands and mid-destroy state", () => {
    const world = createWorld({ maxEntities: 4, components: [Pos] });
    const e = world.spawn();
    world.commands.add(e, Pos);
    expect(() => world.snapshot()).toThrow(EcsError);
    world.flush();
    const clean = world.snapshot();

    let insideListener = "";
    world.onDestroy((w) => {
      try {
        w.snapshot();
      } catch (err) {
        insideListener = (err as EcsError).code;
      }
    });
    world.destroyImmediate(e);
    expect(insideListener).toBe("INVALID_OPERATION");
    world.restore(clean);
    expect(world.isAlive(e)).toBe(true);
  });

  test("restore() drops queued commands and pending events before onRestore runs in registration order", () => {
    const Ping = defineEvent("Ping", () => ({ n: 0 }));
    const order: string[] = [];
    let pendingEventsSeen = -1;
    let pendingCommandsSeen = -1;
    const First = defineRuntimeResource<"First", object>("First", {
      create: () => ({}),
      onRestore: (_value, w) => {
        order.push("first");
        pendingEventsSeen = w.events.count(Ping);
        pendingCommandsSeen = w.commands.pendingCount;
      },
      afterRestore: () => order.push("after first"),
    });
    const Second = defineRuntimeResource<"Second", object>("Second", {
      create: () => ({}),
      onRestore: () => {
        order.push("second");
      },
      afterRestore: () => order.push("after second"),
    });
    const world = createWorld({
      maxEntities: 4,
      components: [Pos],
      resources: [First, Second],
      events: [Ping],
    });
    const snap = world.snapshot();
    const ghost = world.commands.spawn();
    world.commands.add(ghost, Pos, { x: 7, y: 7 });
    world.events.emit(Ping, (ev) => {
      ev.n = 1;
    });

    world.restore(snap);

    expect(order).toEqual(["first", "second", "after first", "after second"]);
    expect(pendingEventsSeen).toBe(0);
    expect(pendingCommandsSeen).toBe(0);
    world.flush();
    expect(world.aliveCount).toBe(0);
    expect(world.query(Pos).count()).toBe(0);
  });

  test("queries resync after restore, including a sparse component's packed rows", () => {
    const Burn = defineComponent("Burn", { dps: f32(0) }, { storage: "sparse", capacity: 4 });
    const world = createWorld({ maxEntities: 8, components: [Pos, Burn] });
    const q = world.query(Read(Burn));
    const a = world.spawn();
    const b = world.spawn();
    world.add(a, Burn, { dps: 1 });
    world.add(b, Burn, { dps: 2 });
    const snap = world.snapshot();
    expect(q.count()).toBe(2);

    world.remove(a, Burn);
    const c = world.spawn();
    world.add(c, Burn, { dps: 3 });
    expect(q.count()).toBe(2);

    world.restore(snap);
    const seen: [EntityId, number][] = [];
    q.each((id, burn) => seen.push([id, burn.dps]));
    expect(seen).toEqual([
      [a, 1],
      [b, 2],
    ]);
    expect(world.isAlive(c)).toBe(false);
  });
});

describe("SnapshotRing bookkeeping follows the Arena", () => {
  const Pos = defineComponent("Pos", { x: f32(0) });

  test("a restore the World rejects leaves the ring untouched; one that fails in onRestore still drops the abandoned timeline", () => {
    let failRestore = false;
    const notified: string[] = [];
    const Failing = defineRuntimeResource<"Failing", number>("Failing", {
      create: () => 0,
      onRestore: () => {
        notified.push("failing");
        if (failRestore) throw new Error("onRestore failed");
      },
    });
    const After = defineRuntimeResource<"After", number>("After", {
      create: () => 0,
      onRestore: () => notified.push("after"),
      afterRestore: () => notified.push("dependent"),
    });
    const world = createWorld({ maxEntities: 4, components: [Pos], resources: [Failing, After] });
    const e = world.spawn();
    world.add(e, Pos);
    const ring = new SnapshotRing(world, 4);
    ring.capture(world);
    world.advanceTick();
    ring.capture(world);
    expect(ring.count).toBe(2);

    world.query(Pos).forEachSlot(() => {
      expect(() => ring.restore(world, 0)).toThrow(EcsError);
    });
    expect(ring.count).toBe(2);
    expect(world.tick).toBe(1);

    failRestore = true;
    expect(() => ring.restore(world, 0)).toThrow("onRestore failed");
    expect(notified).toEqual(["failing", "after"]);
    expect(world.tick).toBe(0);
    expect(ring.count).toBe(1);
    expect(ring.has(1)).toBe(false);
  });

  test("a failed afterRestore finishes notifications and faults the restored World", () => {
    const First = defineRuntimeResource("First", {
      create: () => ({}),
      afterRestore() {
        throw new Error("dependent cache failed");
      },
    });
    const Second = defineRuntimeResource("Second", {
      create: () => ({ tick: -1 }),
      afterRestore(cache, world) {
        cache.tick = world.tick;
      },
    });
    const world = createWorld({ maxEntities: 2, resources: [First, Second] });
    const history = new SnapshotRing(world, 2);
    history.capture(world);
    world.advanceTick();
    history.capture(world);
    expect(() => history.restore(world, 0)).toThrow("dependent cache failed");
    expect(world.getResource(Second).tick).toBe(0);
    expect(history.has(1)).toBe(false);
    expect(world.restoreStatus).toBe("faulted");
  });

  test("an onRestore that clears the ring leaves it empty", () => {
    const rings: SnapshotRing[] = [];
    const Clearing = defineRuntimeResource<"Clearing", number>("Clearing", {
      create: () => 0,
      onRestore: () => rings[0]?.clear(),
    });
    const world = createWorld({ maxEntities: 2, resources: [Clearing] });
    const ring = new SnapshotRing(world, 4);
    rings.push(ring);
    ring.capture(world);
    world.advanceTick();
    ring.capture(world);

    expect(ring.restore(world, 0)).toBe(true);

    expect(ring.count).toBe(0);
    expect(ring.latestTick).toBe(-1);
  });
});
