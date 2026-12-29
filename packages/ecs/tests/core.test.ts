import { describe, expect, test } from "bun:test";
import {
  EcsError,
  GEN_MASK,
  NULL_ENTITY,
  Read,
  With,
  Without,
  Write,
  bool,
  createSchedule,
  createWorld,
  defineBinaryResource,
  defineBlueprint,
  defineComponent,
  defineEvent,
  defineQuery,
  defineRawResource,
  defineRelation,
  defineRuntimeResource,
  defineTag,
  eid,
  entityGeneration,
  entitySlot,
  entry,
  enumField,
  extendBlueprint,
  f32,
  f64,
  fixedArray,
  i16,
  i32,
  i8,
  isNullEntity,
  makeEntityId,
  shortString,
  tagEntry,
  u16,
  u32,
  u8,
  type EntityId,
  type SlotIndex,
} from "../src/index";

function expectEcsError(fn: () => void, expectedCode: EcsError["code"]): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(EcsError);
  expect((caught as EcsError).code).toBe(expectedCode);
}

describe("EntityId 30-bit Smi, generation, ABA protection, capacity, and disposal", () => {
  test("30-bit Smi range, NULL_ENTITY, slot/generation round-trip, and full wraparound", () => {
    expect(NULL_ENTITY).toBe(0 as EntityId);
    expect(isNullEntity(NULL_ENTITY)).toBe(true);

    const world = createWorld({ maxEntities: 4 });
    expect(world.isAlive(NULL_ENTITY)).toBe(false);
    expect(world.isActive(NULL_ENTITY)).toBe(false);
    expect(world.isPendingDestroy(NULL_ENTITY)).toBe(false);

    const ids: EntityId[] = [];
    for (let i = 0; i < 4; i++) {
      const id = world.spawn();
      ids.push(id);
      expect(isNullEntity(id)).toBe(false);
      expect(id > 0 && id <= 0x3fffffff).toBe(true);
      expect(entitySlot(id)).toBe((i + 1) as SlotIndex);
      expect(entityGeneration(id)).toBe(1);
      expect(makeEntityId(entitySlot(id), entityGeneration(id))).toBe(id);
      expect(world.isAlive(id)).toBe(true);
      expect(world.entityAtSlot(world.slotOf(id))).toBe(id);
    }

    // Capacity exceeded throws EcsError("CAPACITY_EXCEEDED")
    expectEcsError(() => {
      world.spawn();
    }, "CAPACITY_EXCEEDED");

    // Destroy slot 2, respawn reuses slot 2 with incremented generation; stale handle fails ABA
    const stale = ids[1] as EntityId;
    const slot2 = entitySlot(stale);
    expect(world.destroyImmediate(stale)).toBe(true);
    expect(world.destroyImmediate(stale)).toBe(false);
    expect(world.isAlive(stale)).toBe(false);
    expect(world.entityAtSlot(slot2)).toBe(NULL_ENTITY);

    const fresh = world.spawn();
    expect(entitySlot(fresh)).toBe(slot2);
    expect(entityGeneration(fresh)).toBe(2);
    expect(fresh).not.toBe(stale);
    expect(world.isAlive(fresh)).toBe(true);
    expect(world.isAlive(stale)).toBe(false);
    expect(world.entityAtSlot(slot2)).toBe(fresh);

    // A slot issues each of its 16383 generations once and is then retired: no id comes back.
    const single = createWorld({ maxEntities: 1 });
    const firstId = single.spawn();
    let cur = firstId;
    for (let g = 1; g < GEN_MASK; g++) {
      expect(entityGeneration(cur)).toBe(g);
      single.destroyImmediate(cur);
      cur = single.spawn();
      expect(single.isAlive(firstId)).toBe(false);
    }
    expect(entityGeneration(cur)).toBe(GEN_MASK);
    expect(cur > 0 && cur <= 0x3fffffff).toBe(true);
    single.destroyImmediate(cur);
    expectEcsError(() => single.spawn(), "CAPACITY_EXCEEDED");
    expect(single.isAlive(firstId)).toBe(false);
    expect(single.isAlive(cur)).toBe(false);
  });

  test("spawn capacity accounts for retired slots and reserved IDs without flushing commands", () => {
    const Ready = defineTag("Ready");
    const unit = defineBlueprint("unit", [tagEntry(Ready)]);
    const world = createWorld({ maxEntities: 3, components: [Ready] });
    for (let i = 0; i < GEN_MASK; i++) world.destroyImmediate(world.spawn());
    const reserved = world.commands.spawnBlueprint(unit);

    expectEcsError(() => world.assertSpawnCapacity([unit, unit]), "CAPACITY_EXCEEDED");
    expect(world.has(reserved, Ready)).toBe(false);
    world.assertSpawnCapacity([unit]);
    world.flush();
    expect(world.has(reserved, Ready)).toBe(true);
    expect(world.spawn()).toBe(makeEntityId(3, 1));
  });

  test("a rejected batch reports the total sparse capacity it needs", () => {
    const Item = defineComponent("Item", { amount: u32() }, { storage: "sparse", capacity: 2 });
    const box = defineBlueprint("box", [entry(Item)]);
    const world = createWorld({ maxEntities: 6, components: [Item] });
    world.spawnBlueprint(box);

    expect(() => world.assertSpawnCapacity([box, box, box, box, box])).toThrow(
      expect.objectContaining({
        capacity: expect.objectContaining({ name: "Item", required: 6, available: 2 }),
      }),
    );
  });

  test("repeated sparse entries claim one row for each entity in a batch", () => {
    const Item = defineComponent("Item", { amount: u32() }, { storage: "sparse", capacity: 2 });
    const box = {
      name: "box",
      entries: [entry(Item, { amount: 1 }), entry(Item, { amount: 2 })],
    };
    const world = createWorld({ maxEntities: 3, components: [Item] });
    world.assertSpawnCapacity([box, box]);
    expectEcsError(() => world.assertSpawnCapacity([box, box, box]), "CAPACITY_EXCEEDED");
    for (const item of [box, box]) {
      expect(world.getField(world.spawnBlueprint(item), Item, "amount")).toBe(2);
    }
  });

  test("stale handles throw INVALID_ENTITY on component/relation operations", () => {
    const Pos = defineComponent("Pos", { x: f32(0), y: f32(0) });
    const ChildOf = defineRelation("ChildOf", { exclusive: true });
    const world = createWorld({ maxEntities: 8, components: [Pos], relations: [ChildOf] });

    const a = world.spawn();
    const b = world.spawn();
    world.add(a, Pos, { x: 1, y: 2 });
    world.destroyImmediate(a);
    const recycled = world.spawn();
    expect(entitySlot(recycled)).toBe(entitySlot(a));

    expectEcsError(() => world.add(a, Pos), "INVALID_ENTITY");
    expectEcsError(() => world.set(a, Pos, { x: 5 }), "INVALID_ENTITY");
    expectEcsError(() => world.get(a, Pos), "INVALID_ENTITY");
    expectEcsError(() => world.getField(a, Pos, "x"), "INVALID_ENTITY");
    expectEcsError(() => world.setField(a, Pos, "x", 9), "INVALID_ENTITY");
    expectEcsError(() => world.read(a, Pos, (c) => c.x), "INVALID_ENTITY");
    expectEcsError(() => world.mutate(a, Pos, (c) => (c.x = 1)), "INVALID_ENTITY");
    expectEcsError(() => world.relate(a, ChildOf, b), "INVALID_ENTITY");
    expectEcsError(() => world.relate(b, ChildOf, a), "INVALID_ENTITY");
    expect(world.has(a, Pos)).toBe(false);
    expect(world.remove(a, Pos)).toBe(false);
    expect(world.indexOf(a, Pos)).toBe(-1);
  });

  test("dispose() and Symbol.dispose() release runtime resources and reject subsequent operations", () => {
    const Pos = defineComponent("Pos", { x: f32(0) });
    const TagA = defineTag("TagA");
    const RelA = defineRelation("RelA");
    let disposeCalls = 0;
    const Rt = defineRuntimeResource("Rt", {
      create: () => ({ open: true }),
      dispose: (v) => {
        v.open = false;
        disposeCalls++;
      },
    });

    const world = createWorld({
      maxEntities: 16,
      components: [Pos, TagA],
      relations: [RelA],
      resources: [Rt],
    });
    const rtObj = world.getResource(Rt);
    const e1 = world.spawn();
    world.add(e1, Pos, { x: 10 });

    world.dispose();
    expect(world.disposed).toBe(true);
    expect(rtObj.open).toBe(false);
    expect(disposeCalls).toBe(1);

    // Idempotent second dispose
    world.dispose();
    expect(disposeCalls).toBe(1);

    expectEcsError(() => world.spawn(), "WORLD_DISPOSED");
    expectEcsError(() => world.advanceTick(), "WORLD_DISPOSED");
    expectEcsError(() => world.add(e1, Pos), "WORLD_DISPOSED");
    expectEcsError(() => world.addTag(e1, TagA), "WORLD_DISPOSED");
    expectEcsError(() => world.remove(e1, Pos), "WORLD_DISPOSED");
    expectEcsError(() => world.set(e1, Pos, { x: 1 }), "WORLD_DISPOSED");
    expectEcsError(() => world.mutate(e1, Pos, (c) => (c.x = 2)), "WORLD_DISPOSED");
    expectEcsError(() => world.setField(e1, Pos, "x", 3), "WORLD_DISPOSED");
    expectEcsError(() => world.query(Pos), "WORLD_DISPOSED");
    expectEcsError(() => world.flush(), "WORLD_DISPOSED");
    expectEcsError(() => world.snapshot(), "WORLD_DISPOSED");
    expectEcsError(() => world.stateHash(), "WORLD_DISPOSED");
    expectEcsError(() => world.relate(e1, RelA, e1), "WORLD_DISPOSED");

    // Symbol.dispose support
    const w2 = createWorld({ maxEntities: 8 });
    w2[Symbol.dispose]();
    expect(w2.disposed).toBe(true);
    expectEcsError(() => w2.spawn(), "WORLD_DISPOSED");
  });
});

describe("Three-tier hybrid storage (dense / sparse / tag) and schema field types", () => {
  test("dense storage supports all scalar types, defaults, patching, and fixedArray views", () => {
    const AllFields = defineComponent("AllFields", {
      f32v: f32(1.5),
      f64v: f64(3.25),
      i32v: i32(-100000),
      u32v: u32(3000000000),
      i16v: i16(-1234),
      u16v: u16(50000),
      i8v: i8(-42),
      u8v: u8(200),
      flag: bool(true),
      ref: eid(),
      nums: fixedArray(i16(7), 4),
      flags: fixedArray(bool(false), 3),
      refs: fixedArray(eid(), 2),
    });

    const Unregistered = defineComponent("Unregistered", { v: f32(0) });
    const world = createWorld({ maxEntities: 16, components: [AllFields] });
    const e1 = world.spawn();
    const e2 = world.spawn();

    expectEcsError(() => world.add(e1, Unregistered), "COMPONENT_NOT_REGISTERED");

    // Add with defaults
    world.add(e1, AllFields);
    const snap1 = world.get(e1, AllFields);
    expect(snap1.f32v).toBeCloseTo(1.5, 5);
    expect(snap1.f64v).toBe(3.25);
    expect(snap1.i32v).toBe(-100000);
    expect(snap1.u32v).toBe(3000000000);
    expect(snap1.i16v).toBe(-1234);
    expect(snap1.u16v).toBe(50000);
    expect(snap1.i8v).toBe(-42);
    expect(snap1.u8v).toBe(200);
    expect(snap1.flag).toBe(true);
    expect(snap1.ref).toBe(NULL_ENTITY);
    expect(snap1.nums).toEqual([7, 7, 7, 7]);
    expect(snap1.flags).toEqual([false, false, false]);
    expect(snap1.refs).toEqual([NULL_ENTITY, NULL_ENTITY]);
    expect(world.stride(AllFields, "nums")).toBe(4);
    expect(world.stride(AllFields, "f32v")).toBe(1);

    // Partial init pads fixedArray with element default
    world.add(e2, AllFields, {
      flag: false,
      ref: e1,
      nums: [10, 20],
      flags: [true],
      refs: [e1, e2],
    });
    expect(world.getField(e2, AllFields, "flag")).toBe(false);
    expect(world.getField(e2, AllFields, "ref")).toBe(e1);
    expect(world.get(e2, AllFields).nums).toEqual([10, 20, 7, 7]);
    expect(world.get(e2, AllFields).flags).toEqual([true, false, false]);
    expect(world.get(e2, AllFields).refs).toEqual([e1, e2]);

    // Mutate cursor + FixedArrayView operations
    world.mutate(e2, AllFields, (c) => {
      c.i8v = -100;
      c.u8v = 255;
      c.flag = true;
      c.nums.set(2, -99);
      expect(c.nums.get(2)).toBe(-99);
      expect(c.nums.indexOf(-99)).toBe(2);
      expect(c.nums.indexOf(12345)).toBe(-1);
      c.flags.fill(true);
      expect(c.refs.indexOf(e2)).toBe(1);
      expect(() => c.nums.get(-1)).toThrow(RangeError);
      expect(() => c.nums.set(4, 1)).toThrow(RangeError);
    });

    expect(world.getField(e2, AllFields, "i8v")).toBe(-100);
    expect(world.getField(e2, AllFields, "u8v")).toBe(255);
    expect(world.getField(e2, AllFields, "flag")).toBe(true);
    expect(world.get(e2, AllFields).flags).toEqual([true, true, true]);

    // Partial set preserves untouched fields
    world.set(e2, AllFields, { f64v: 99.5 });
    expect(world.getField(e2, AllFields, "f64v")).toBe(99.5);
    expect(world.getField(e2, AllFields, "i8v")).toBe(-100);

    // Runtime readonly cursor guard
    world.read(e2, AllFields, (ro) => {
      expect(ro.f64v).toBe(99.5);
      expectEcsError(() => {
        (ro as unknown as { f64v: number }).f64v = 0;
      }, "READONLY_CURSOR");
      expectEcsError(() => {
        (ro.nums as unknown as { set: (i: number, v: number) => void }).set(0, 1);
      }, "READONLY_CURSOR");
      expectEcsError(() => {
        (ro.nums as unknown as { fill: (v: number) => void }).fill(0);
      }, "READONLY_CURSOR");
    });

    // Removing zeroes dense slot memory
    const f64Col = world.col(AllFields, "f64v");
    const slot2 = world.slotOf(e2);
    expect(world.remove(e2, AllFields)).toBe(true);
    expect(world.has(e2, AllFields)).toBe(false);
    expect(f64Col[slot2]).toBe(0);
  });

  test("sparse storage independent capacity, swap-and-pop bijection, and tail zeroing", () => {
    const Burn = defineComponent(
      "Burn",
      { id: u32(0), dps: f32(0), ticks: fixedArray(u16(0), 2) },
      { storage: "sparse", capacity: 4 },
    );
    const Marked = defineTag("Marked");

    const world = createWorld({ maxEntities: 64, components: [Burn, Marked] });
    const ents: EntityId[] = [];
    for (let i = 0; i < 6; i++) {
      ents.push(world.spawn());
    }

    // Fill sparse capacity (4)
    for (let i = 0; i < 4; i++) {
      const e = ents[i] as EntityId;
      world.add(e, Burn, { id: 100 + i, dps: (i + 1) * 5, ticks: [i + 1, i + 10] });
      world.addTag(e, Marked);
    }

    // 5th sparse add throws CAPACITY_EXCEEDED even though maxEntities is 64
    expectEcsError(() => {
      world.add(ents[4] as EntityId, Burn, { id: 999 });
    }, "CAPACITY_EXCEEDED");

    const assertBijection = (expected: Map<EntityId, number>): void => {
      const seenIndices = new Set<number>();
      const idCol = world.col(Burn, "id");
      const dpsCol = world.col(Burn, "dps");

      for (const e of ents) {
        const expId = expected.get(e);
        const idx = world.indexOf(e, Burn);
        if (expId === undefined) {
          expect(world.has(e, Burn)).toBe(false);
          expect(idx).toBe(-1);
        } else {
          expect(world.has(e, Burn)).toBe(true);
          expect(idx >= 0 && idx < expected.size).toBe(true);
          expect(seenIndices.has(idx)).toBe(false);
          seenIndices.add(idx);
          expect(idCol[idx]).toBe(expId);
          expect(world.getField(e, Burn, "id")).toBe(expId);
        }
      }
      expect(seenIndices.size).toBe(expected.size);

      // Verify popped tail slots are zeroed
      for (let tail = expected.size; tail < 4; tail++) {
        expect(idCol[tail]).toBe(0);
        expect(dpsCol[tail]).toBe(0);
      }
    };

    const expected = new Map<EntityId, number>([
      [ents[0] as EntityId, 100],
      [ents[1] as EntityId, 101],
      [ents[2] as EntityId, 102],
      [ents[3] as EntityId, 103],
    ]);
    assertBijection(expected);

    // Remove middle element (triggers swap-and-pop of last element)
    expect(world.remove(ents[1] as EntityId, Burn)).toBe(true);
    expected.delete(ents[1] as EntityId);
    assertBijection(expected);
    // Verify swapped entity's fixedArray moved intact
    expect(world.get(ents[3] as EntityId, Burn).ticks).toEqual([4, 13]);

    // Remove first element
    expect(world.remove(ents[0] as EntityId, Burn)).toBe(true);
    expected.delete(ents[0] as EntityId);
    assertBijection(expected);

    // Now capacity has room again
    world.add(ents[4] as EntityId, Burn, { id: 104, dps: 25, ticks: [5, 14] });
    expected.set(ents[4] as EntityId, 104);
    assertBijection(expected);

    // Remove tag independently of sparse component
    expect(world.remove(ents[2] as EntityId, Marked)).toBe(true);
    expect(world.has(ents[2] as EntityId, Marked)).toBe(false);
    expect(world.has(ents[2] as EntityId, Burn)).toBe(true);
  });
});

describe("Query caching, brute-force equivalence, zero-alloc Cursor, and Fast-Path", () => {
  test("cached queries match brute-force scans across dense, sparse, tag, and pendingDestroy mutations", () => {
    const Pos = defineComponent("Pos", { x: f32(0), y: f32(0) });
    const Vel = defineComponent("Vel", { vx: f32(0), vy: f32(0) });
    const Buff = defineComponent("Buff", { mult: f32(1) }, { storage: "sparse", capacity: 64 });
    const Rare = defineComponent("Rare", { rank: u8(0) }, { storage: "sparse", capacity: 32 });
    const Enemy = defineTag("Enemy");
    const Frozen = defineTag("Frozen");

    const world = createWorld({
      maxEntities: 128,
      seed: 99,
      components: [Pos, Vel, Buff, Rare, Enemy, Frozen],
    });

    const denseQ = world.query(Pos, Read(Vel), With(Enemy), Without(Frozen));
    const sparseQ = world.query(Write(Pos), Read(Buff), Without(Frozen));
    const multiSparseQ = world.query(Read(Buff), Read(Rare), With(Pos));
    const tagOnlyQ = world.query(With(Enemy), Without(Frozen));
    const includePendingDef = defineQuery(Read(Pos), With(Enemy));
    const pendingQ = world.bindQuery(includePendingDef, { includePendingDestroy: true });

    const tracked: EntityId[] = [];

    const verifyAll = (): void => {
      const activeAlive = tracked.filter((e) => world.isActive(e));
      const allAlive = tracked.filter((e) => world.isAlive(e));

      const expDense = activeAlive
        .filter(
          (e) =>
            world.has(e, Pos) && world.has(e, Vel) && world.has(e, Enemy) && !world.has(e, Frozen),
        )
        .sort((a, b) => entitySlot(a) - entitySlot(b));

      const gotDense: EntityId[] = [];
      let prevPosRef: object | null = null;
      let prevVelRef: object | null = null;
      denseQ.each((e, pos, vel) => {
        gotDense.push(e);
        // Zero-alloc reusable cursor identity check
        if (prevPosRef !== null) expect<unknown>(pos).toBe(prevPosRef);
        if (prevVelRef !== null) expect<unknown>(vel).toBe(prevVelRef);
        prevPosRef = pos;
        prevVelRef = vel;
        expect(pos.x).toBe(world.getField(e, Pos, "x"));
        expect(vel.vx).toBe(world.getField(e, Vel, "vx"));
      });
      // Dense bitset scan preserves strict ascending slot order
      expect(gotDense).toEqual(expDense);
      expect(denseQ.count()).toBe(expDense.length);
      expect(denseQ.isEmpty()).toBe(expDense.length === 0);
      expect(denseQ.first()).toBe(expDense[0] ?? NULL_ENTITY);

      // Fast-path forEachSlot + slots() + world.col() matches denseQ.each()
      const px = world.col(Pos, "x");
      const fastEids: EntityId[] = [];
      denseQ.forEachSlot((slot, e) => {
        fastEids.push(e);
        expect(px[slot]).toBe(world.getField(e, Pos, "x"));
      });
      expect(fastEids).toEqual(expDense);
      expect(Array.from(denseQ.slots())).toEqual(expDense.map((e) => entitySlot(e)));

      // Sparse-driven query equivalence (set comparison since swap-and-pop reorders denseSlots)
      const expSparse = activeAlive
        .filter((e) => world.has(e, Pos) && world.has(e, Buff) && !world.has(e, Frozen))
        .sort((a, b) => a - b);
      const gotSparse: EntityId[] = [];
      sparseQ.eachWithIndex((e, idx, pos, buff) => {
        expect(idx).toBe(gotSparse.length);
        gotSparse.push(e);
        expect(buff.mult).toBe(world.getField(e, Buff, "mult"));
        expect(pos.y).toBe(world.getField(e, Pos, "y"));
      });
      expect(gotSparse.sort((a, b) => a - b)).toEqual(expSparse);

      // Multi-sparse-driver query equivalence
      const expMulti = activeAlive
        .filter((e) => world.has(e, Pos) && world.has(e, Buff) && world.has(e, Rare))
        .sort((a, b) => a - b);
      const gotMulti: EntityId[] = [];
      multiSparseQ.each((e) => gotMulti.push(e));
      expect(gotMulti.sort((a, b) => a - b)).toEqual(expMulti);

      // Arity-0 tag-only query
      const expTagOnly = activeAlive
        .filter((e) => world.has(e, Enemy) && !world.has(e, Frozen))
        .sort((a, b) => entitySlot(a) - entitySlot(b));
      const gotTagOnly: EntityId[] = [];
      tagOnlyQ.each((e) => gotTagOnly.push(e));
      expect(gotTagOnly).toEqual(expTagOnly);

      // includePendingDestroy query sees marked entities before flush
      const expPending = allAlive
        .filter((e) => world.has(e, Pos) && world.has(e, Enemy))
        .sort((a, b) => entitySlot(a) - entitySlot(b));
      const gotPending: EntityId[] = [];
      pendingQ.each((e) => gotPending.push(e));
      expect(gotPending).toEqual(expPending);
    };

    // Deterministic randomized mutation loop
    for (let step = 0; step < 30; step++) {
      if (tracked.length < 40 && world.rng.chance(0.7)) {
        const e = world.spawn();
        tracked.push(e);
        world.add(e, Pos, { x: step, y: step * 2 });
        if (world.rng.chance(0.75)) world.add(e, Vel, { vx: 1, vy: -1 });
        if (world.rng.chance(0.6)) world.addTag(e, Enemy);
        if (world.rng.chance(0.25)) world.addTag(e, Frozen);
        if (world.rng.chance(0.4)) world.add(e, Buff, { mult: 1.5 + step * 0.1 });
        if (world.rng.chance(0.2)) world.add(e, Rare, { rank: step % 10 });
      }
      for (let k = 0; k < 4 && tracked.length > 0; k++) {
        const idx = world.rng.nextInt(0, tracked.length);
        const e = tracked[idx] as EntityId;
        if (!world.isAlive(e)) continue;
        const action = world.rng.nextInt(0, 6);
        if (action === 0) {
          if (world.has(e, Frozen)) world.remove(e, Frozen);
          else world.addTag(e, Frozen);
        } else if (action === 1) {
          if (world.has(e, Buff)) world.remove(e, Buff);
          else world.add(e, Buff, { mult: 2.0 });
        } else if (action === 2) {
          if (world.has(e, Rare)) world.remove(e, Rare);
          else world.add(e, Rare, { rank: 3 });
        } else if (action === 3) {
          world.markDestroy(e);
        } else if (action === 4) {
          world.destroyImmediate(e);
        } else {
          if (world.has(e, Vel)) world.remove(e, Vel);
          else world.add(e, Vel, { vx: 3, vy: 4 });
        }
      }
      verifyAll();
    }
  });
});

describe("Commands, Schedule phases/Flush sync points, and CommandInbox", () => {
  test("step-stable destroy does not recycle slot before Flush, then zeroes and releases on Flush", () => {
    const Pos = defineComponent("Pos", { x: f32(0), y: f32(0) });
    const world = createWorld({ maxEntities: 8, components: [Pos] });
    const activeQ = world.query(Pos);

    const log: string[] = [];
    const e1 = world.spawn();
    world.add(e1, Pos, { x: 42, y: 99 });
    const e1Slot = world.slotOf(e1);
    let spawnedMidStep: EntityId = NULL_ENTITY;
    let spawnedPostFlush: EntityId = NULL_ENTITY;

    const schedule = createSchedule(world)
      .addPhase("intake")
      .addSystem("intake", "drainInbox", (w) => {
        log.push("intake");
        w.inbox.drain((cmd) => {
          const action = cmd as { type: string; value: number };
          log.push(`inbox:${action.type}:${action.value}`);
          // Re-entrant push during drain must wait until next drain
          if (action.value === 1) {
            w.inbox.push({ type: "deferred", value: 99 });
          }
        });
      })
      .addPhase("combat")
      .addSystem("combat", "destroyAndSpawn", (w) => {
        log.push("destroyAndSpawn");
        w.commands.destroy(e1);
        // Immediately PendingDestroy, still alive, excluded from default queries, slot NOT freed
        expect(w.isAlive(e1)).toBe(true);
        expect(w.isPendingDestroy(e1)).toBe(true);
        expect(w.isActive(e1)).toBe(false);
        expect(activeQ.count()).toBe(0);
        // Spawning in same step MUST NOT reuse e1's slot
        spawnedMidStep = w.commands.spawn();
        w.commands.add(spawnedMidStep, Pos, { x: 7, y: 8 });
        expect(w.slotOf(spawnedMidStep)).not.toBe(e1Slot);
        // Underlying dense data still intact until Flush
        expect(w.col(Pos, "x")[e1Slot]).toBe(42);
      })
      .addFlush("combat")
      .addSystem("combat", "postFlush", (w) => {
        log.push("postFlush");
        expect(w.isAlive(e1)).toBe(false);
        // Dead slot zeroed by Flush
        expect(w.col(Pos, "x")[e1Slot]).toBe(0);
        expect(w.col(Pos, "y")[e1Slot]).toBe(0);
        // Mid-step spawned entity now has its component applied
        expect(w.has(spawnedMidStep, Pos)).toBe(true);
        expect(w.getField(spawnedMidStep, Pos, "x")).toBe(7);
        // Now spawning reuses e1Slot with generation 2
        spawnedPostFlush = w.spawn();
        expect(w.slotOf(spawnedPostFlush)).toBe(e1Slot);
        expect(entityGeneration(spawnedPostFlush)).toBe(2);
      })
      .addPhase("disabledPhase")
      .addSystem("disabledPhase", "neverRun", () => {
        log.push("shouldNotRun");
      })
      .setPhaseEnabled("disabledPhase", false);

    world.inbox.push({ type: "cmd", value: 1 });
    world.inbox.push({ type: "cmd", value: 2 });
    expect(world.inbox.size).toBe(2);

    schedule.run(1 / 60);

    expect(log).toEqual(["intake", "inbox:cmd:1", "inbox:cmd:2", "destroyAndSpawn", "postFlush"]);
    // Re-entrant push remained for next step
    expect(world.inbox.size).toBe(1);
    const nextBatch: unknown[] = [];
    expect(world.inbox.drain((c) => nextBatch.push(c))).toBe(1);
    expect(nextBatch).toEqual([{ type: "deferred", value: 99 }]);

    // System enable/disable toggle
    schedule.setSystemEnabled("combat", "destroyAndSpawn", false);
    schedule.setSystemEnabled("combat", "postFlush", false);
    const prevLogLen = log.length;
    schedule.run(1 / 60);
    expect(log.length).toBe(prevLogLen + 1); // only intake ran
  });
});

describe("Relations (exclusive cascade/orphan, subtree topology, and multi-relations)", () => {
  test("exclusive relation cascade, orphan, reparenting, depth, and topological subtree walk", () => {
    const ChildOf = defineRelation("ChildOf", { exclusive: true, onDeleteTarget: "cascade" });
    const Follows = defineRelation("Follows", { exclusive: true, onDeleteTarget: "orphan" });
    const Label = defineComponent("Label", { code: u16(0) });

    const world = createWorld({
      maxEntities: 32,
      components: [Label],
      relations: [ChildOf, Follows],
    });

    const mk = (code: number): EntityId => {
      const e = world.spawn();
      world.add(e, Label, { code });
      return e;
    };

    const root = mk(1);
    const c1 = mk(2);
    const c2 = mk(3);
    const gc1 = mk(4);
    const gc2 = mk(5);
    const follower = mk(6);

    // Self-relation rejected
    expectEcsError(() => world.relate(root, ChildOf, root), "INVALID_OPERATION");

    world.relate(c1, ChildOf, root);
    world.relate(c2, ChildOf, root);
    world.relate(gc1, ChildOf, c1);
    world.relate(gc2, ChildOf, c1);
    world.relate(follower, Follows, c1);

    expect(world.getTarget(root, ChildOf)).toBe(NULL_ENTITY);
    expect(world.getTarget(c1, ChildOf)).toBe(root);
    expect(world.getDepth(root, ChildOf)).toBe(0);
    expect(world.getDepth(c1, ChildOf)).toBe(1);
    expect(world.getDepth(gc1, ChildOf)).toBe(2);

    // Reparent gc2 from c1 -> c2
    world.relate(gc2, ChildOf, c2);
    expect(world.getTarget(gc2, ChildOf)).toBe(c2);
    expect(world.hasRelation(gc2, ChildOf, c1)).toBe(false);
    expect(world.hasRelation(gc2, ChildOf, c2)).toBe(true);

    // BFS topological traversal of subtree from root using eachSource
    const bfsOrder: EntityId[] = [];
    const bfsDepths: number[] = [];
    const queue: EntityId[] = [root];
    for (let i = 0; i < queue.length; i++) {
      const cur = queue[i] as EntityId;
      bfsOrder.push(cur);
      bfsDepths.push(world.getDepth(cur, ChildOf));
      world.eachSource(cur, ChildOf, (child) => {
        queue.push(child);
      });
    }
    expect(bfsOrder.length).toBe(5);
    expect(bfsOrder[0]).toBe(root);
    // Topological invariant: depths are monotonically non-decreasing (parent before descendants)
    expect(bfsDepths).toEqual([0, 1, 1, 2, 2]);
    expect(new Set(bfsOrder)).toEqual(new Set([root, c1, c2, gc1, gc2]));

    // Orphan policy: destroying c1 detaches follower without destroying follower
    // Cascade policy: destroying c1 cascades to gc1
    world.destroyImmediate(c1);
    expect(world.isAlive(c1)).toBe(false);
    expect(world.isAlive(gc1)).toBe(false);
    expect(world.isAlive(follower)).toBe(true);
    expect(world.getTarget(follower, Follows)).toBe(NULL_ENTITY);
    expect(world.isAlive(root)).toBe(true);
    expect(world.isAlive(c2)).toBe(true);
    expect(world.isAlive(gc2)).toBe(true);

    // Cascade from root destroys remaining subtree (c2, gc2)
    world.destroyImmediate(root);
    expect(world.isAlive(root)).toBe(false);
    expect(world.isAlive(c2)).toBe(false);
    expect(world.isAlive(gc2)).toBe(false);
    expect(world.isAlive(follower)).toBe(true);

    // Cycle detection in getDepth
    const x = mk(10);
    const y = mk(11);
    world.relate(x, Follows, y);
    world.relate(y, Follows, x);
    expectEcsError(() => world.getDepth(x, Follows), "INVALID_OPERATION");
  });

  test("multi-relation edges, capacity enforcement, and destroy cleanup/cascade", () => {
    const Targets = defineRelation("Targets", {
      exclusive: false,
      capacity: 3,
      onDeleteTarget: "orphan",
    });
    const Tethered = defineRelation("Tethered", {
      exclusive: false,
      capacity: 4,
      onDeleteTarget: "cascade",
    });

    const world = createWorld({ maxEntities: 16, relations: [Targets, Tethered] });
    const a = world.spawn();
    const b = world.spawn();
    const c = world.spawn();

    world.relate(a, Targets, b);
    world.relate(a, Targets, c);
    world.relate(b, Targets, c);
    // Idempotent duplicate does not consume extra capacity
    world.relate(a, Targets, b);

    // Capacity exceeded on 4th distinct edge
    expectEcsError(() => world.relate(c, Targets, a), "CAPACITY_EXCEEDED");

    const targetsOfA: EntityId[] = [];
    world.eachTarget(a, Targets, (t) => targetsOfA.push(t));
    expect(targetsOfA.sort((x, y) => x - y)).toEqual([b, c].sort((x, y) => x - y));

    const sourcesOfC: EntityId[] = [];
    world.eachSource(c, Targets, (s) => sourcesOfC.push(s));
    expect(sourcesOfC.sort((x, y) => x - y)).toEqual([a, b].sort((x, y) => x - y));

    const edges: [EntityId, EntityId][] = [];
    world.eachEdge(Targets, (s, t) => edges.push([s, t]));
    expect(edges.length).toBe(3);

    expect(world.unrelate(a, Targets, b)).toBe(true);
    expect(world.unrelate(a, Targets, b)).toBe(false);
    expect(world.hasRelation(a, Targets, b)).toBe(false);

    // Destroy c cleans up all edges involving c (orphan: a and b survive)
    world.destroyImmediate(c);
    expect(world.isAlive(a)).toBe(true);
    expect(world.isAlive(b)).toBe(true);
    let remainingEdges = 0;
    world.eachEdge(Targets, () => {
      remainingEdges++;
    });
    expect(remainingEdges).toBe(0);

    // Multi-relation with cascade policy
    const anchor = world.spawn();
    const node1 = world.spawn();
    const node2 = world.spawn();
    world.relate(node1, Tethered, anchor);
    world.relate(node2, Tethered, anchor);
    world.destroyImmediate(anchor);
    expect(world.isAlive(anchor)).toBe(false);
    expect(world.isAlive(node1)).toBe(false);
    expect(world.isAlive(node2)).toBe(false);
  });
});

describe("EventBus double buffering and zero-alloc pooling", () => {
  test("alloc/emit/peek/drain/swap/drainRead reuse pooled instances with reset", () => {
    let factoryCalls = 0;
    let resetCalls = 0;
    const Hit = defineEvent(
      "Hit",
      () => {
        factoryCalls++;
        return { source: 0, dmg: 0, crit: false };
      },
      (ev) => {
        resetCalls++;
        ev.source = 0;
        ev.dmg = 0;
        ev.crit = false;
      },
    );

    const world = createWorld({ maxEntities: 8, events: [Hit] });
    const bus = world.events;

    const firstObj = bus.alloc(Hit);
    firstObj.source = 1;
    firstObj.dmg = 50;
    firstObj.crit = true;

    bus.emit(Hit, (ev) => {
      ev.source = 2;
      ev.dmg = 25;
    });

    expect(factoryCalls).toBe(2);
    expect(bus.count(Hit)).toBe(2);
    expect(bus.readCount(Hit)).toBe(0);

    // Peek is non-destructive
    const peeked: number[] = [];
    expect(bus.peek(Hit, (ev) => peeked.push(ev.dmg))).toBe(2);
    expect(peeked).toEqual([50, 25]);
    expect(bus.count(Hit)).toBe(2);

    // Swap moves write -> read, clears write
    bus.swap();
    expect(bus.count(Hit)).toBe(0);
    expect(bus.readCount(Hit)).toBe(2);

    const readOut: number[] = [];
    expect(bus.drainRead(Hit, (ev) => readOut.push(ev.source))).toBe(2);
    expect(readOut).toEqual([1, 2]);
    expect(bus.readCount(Hit)).toBe(0);

    // Emit into second buffer, swap back so original buffer becomes write again
    bus.emit(Hit, (ev) => {
      ev.source = 3;
      ev.dmg = 10;
    });
    expect(factoryCalls).toBe(3);
    bus.swap();

    // Now original buffer is writeBuf: alloc MUST reuse `firstObj` and invoke `reset`
    const reused = bus.alloc(Hit);
    expect(reused).toBe(firstObj);
    expect(resetCalls).toBe(1);
    expect(reused.source).toBe(0);
    expect(reused.dmg).toBe(0);
    expect(reused.crit).toBe(false);
    expect(factoryCalls).toBe(3);

    // Drain active write buffer
    reused.dmg = 77;
    const drained: number[] = [];
    expect(bus.drain(Hit, (ev) => drained.push(ev.dmg))).toBe(1);
    expect(drained).toEqual([77]);
    expect(bus.count(Hit)).toBe(0);
  });
});

describe("Hooks & Observers strict ordering and unsubscribe", () => {
  test("onAdd Hook -> Observer; onRemove Observer -> Hook; unsubscribe stops callbacks", () => {
    const Hp = defineComponent("Hp", { cur: f32(100) });
    const world = createWorld({ maxEntities: 16, components: [Hp] });
    const trace: string[] = [];

    const unsubHook = world.registerHook(Hp, {
      onAdd: (w, e) => trace.push(`hook:add:${w.getField(e, Hp, "cur")}`),
      onRemove: (w, e) => trace.push(`hook:remove:${w.getField(e, Hp, "cur")}`),
    });
    const unsubAddObs = world.onAdd(Hp, (w, e) =>
      trace.push(`obs:add:${w.getField(e, Hp, "cur")}`),
    );
    const unsubRemObs = world.onRemove(Hp, (w, e) =>
      trace.push(`obs:remove:${w.getField(e, Hp, "cur")}`),
    );
    const unsubDestroy = world.onDestroy((w, e) =>
      trace.push(`obs:destroy:${w.has(e, Hp) ? w.getField(e, Hp, "cur") : -1}`),
    );

    const e1 = world.spawn();
    world.add(e1, Hp, { cur: 80 });
    // Re-adding existing component patches without re-firing onAdd
    world.add(e1, Hp, { cur: 60 });
    world.remove(e1, Hp);

    expect(trace).toEqual(["hook:add:80", "obs:add:80", "obs:remove:60", "hook:remove:60"]);

    // Destroy fires destroyObserver -> removeObserver -> removeHook while data still readable
    trace.length = 0;
    const e2 = world.spawn();
    world.add(e2, Hp, { cur: 45 });
    world.destroyImmediate(e2);
    expect(trace).toEqual([
      "hook:add:45",
      "obs:add:45",
      "obs:destroy:45",
      "obs:remove:45",
      "hook:remove:45",
    ]);

    // Unsubscribe all (and verify idempotency)
    unsubHook();
    unsubHook();
    unsubAddObs();
    unsubRemObs();
    unsubDestroy();

    trace.length = 0;
    const e3 = world.spawn();
    world.add(e3, Hp, { cur: 10 });
    world.destroyImmediate(e3);
    expect(trace).toEqual([]);
  });
});

describe("Blueprints, Resources, DevTools inspect() and stats()", () => {
  test("queued blueprints preserve incremental allocation, add order and Arena state", () => {
    const Pos = defineComponent("Pos", { x: f32(0), y: f32(0) });
    const Aura = defineComponent("Aura", { radius: f32(2) }, { storage: "sparse", capacity: 8 });
    const Mark = defineTag("Mark");
    const Unit = defineBlueprint("Unit", [entry(Pos, { x: 1, y: 2 }), entry(Aura)]);
    const build = (blueprint: boolean) => {
      const world = createWorld({ maxEntities: 8, components: [Pos, Aura, Mark] });
      const first = world.spawn();
      const second = world.spawn();
      world.add(first, Aura);
      world.add(second, Aura);
      world.destroyImmediate(first);
      const adds: string[] = [];
      world.onAdd(Pos, () => void adds.push("Pos"));
      world.onAdd(Aura, () => void adds.push("Aura"));
      world.onAdd(Mark, () => void adds.push("Mark"));
      const { commands } = world;
      const unit = blueprint
        ? commands.spawnBlueprint(Unit, [tagEntry(Mark), entry(Pos, { x: 9 })])
        : commands.spawn();
      if (!blueprint) {
        commands.add(unit, Pos, { x: 9, y: 2 });
        commands.add(unit, Aura);
        commands.addTag(unit, Mark);
      }
      const next = commands.spawn();
      commands.add(next, Aura);
      world.flush();
      return { unit, next, adds, hash: world.stateHash() };
    };
    expect(build(true)).toEqual(build(false));
  });

  test("defineBlueprint, extendBlueprint inheritance/merging, inspect(), and stats()", () => {
    const Pos = defineComponent("Pos", { x: f32(0), y: f32(0) });
    const Stats = defineComponent("Stats", { hp: f32(10), speed: f32(5) });
    const Aura = defineComponent("Aura", { radius: f32(2) }, { storage: "sparse", capacity: 16 });
    const UnitTag = defineTag("Unit");
    const EliteTag = defineTag("Elite");
    const ParentOf = defineRelation("ParentOf", { exclusive: true });
    const AlliedWith = defineRelation("AlliedWith", { exclusive: false, capacity: 16 });
    const Clock = defineBinaryResource("Clock", { elapsed: f64(0) });
    const Scratch = defineRawResource("Scratch", 16, {
      init: (v) => {
        v[0] = 0xab;
      },
    });

    const BaseUnit = defineBlueprint("BaseUnit", [
      tagEntry(UnitTag),
      entry(Pos, { x: 1, y: 2 }),
      entry(Stats, { hp: 50, speed: 12 }),
    ]);

    const EliteUnit = extendBlueprint("EliteUnit", BaseUnit, [
      tagEntry(EliteTag),
      // Overrides only hp; speed=12 from BaseUnit must be preserved
      entry(Stats, { hp: 200 }),
      entry(Aura, { radius: 8 }),
    ]);

    const world = createWorld({
      maxEntities: 32,
      components: [Pos, Stats, Aura, UnitTag, EliteTag],
      relations: [ParentOf, AlliedWith],
      resources: [Clock, Scratch],
    });

    expect(world.hasResource(Clock)).toBe(true);
    expect(world.hasResource(Scratch)).toBe(true);
    expect(world.readRawResource(Scratch)[0]).toBe(0xab);
    world.resource(Clock).elapsed = 1.25;
    expect(world.resource(Clock).elapsed).toBe(1.25);

    const leader = world.spawnBlueprint(BaseUnit);
    const elite = world.spawnBlueprint(EliteUnit, [entry(Pos, { x: 100 })]);
    world.relate(elite, ParentOf, leader);
    world.relate(elite, AlliedWith, leader);

    expect(world.get(elite, Pos)).toEqual({ x: 100, y: 2 });
    expect(world.get(elite, Stats)).toEqual({ hp: 200, speed: 12 });
    expect(world.get(elite, Aura)).toEqual({ radius: 8 });
    expect(world.has(elite, UnitTag)).toBe(true);
    expect(world.has(elite, EliteTag)).toBe(true);

    // inspect()
    expect(world.inspect(NULL_ENTITY)).toBeNull();
    const info = world.inspect(elite);
    expect(info).not.toBeNull();
    if (info !== null) {
      expect(info.eid).toBe(elite);
      expect(info.slot).toBe(world.slotOf(elite));
      expect(info.generation).toBe(1);
      expect(info.pendingDestroy).toBe(false);
      expect(info.tags).toEqual(["Unit", "Elite"]);
      expect(info.components["Stats"]).toEqual({ hp: 200, speed: 12 });
      expect(info.components["Aura"]).toEqual({ radius: 8 });
      expect(info.relations["ParentOf"]).toEqual([leader]);
      expect(info.relations["AlliedWith"]).toEqual([leader]);
    }

    // stats()
    world.advanceTick();
    const st = world.stats();
    expect(st.tick).toBe(1);
    expect(st.aliveCount).toBe(2);
    expect(st.maxEntities).toBe(32);
    expect(st.arenaByteLength).toBe(world.arenaByteLength);
    expect(st.arenaByteLength % 8).toBe(0);
    expect(st.componentCounts["Pos"]).toBe(2);
    expect(st.componentCounts["Aura"]).toBe(1);
    expect(st.componentCounts["Unit"]).toBe(2);
    expect(st.componentCounts["Elite"]).toBe(1);
    expect(st.relationCounts["ParentOf"]).toBe(1);
    expect(st.relationCounts["AlliedWith"]).toBe(1);

    // Deferred spawnBlueprint via commands
    const deferredElite = world.commands.spawnBlueprint(EliteUnit, [entry(Pos, { y: 77 })]);
    expect(world.has(deferredElite, Stats)).toBe(false);
    world.flush();
    expect(world.get(deferredElite, Pos)).toEqual({ x: 1, y: 77 });
    expect(world.get(deferredElite, Stats)).toEqual({ hp: 200, speed: 12 });
  });
});

describe("Destroy re-entrancy and teardown guards", () => {
  test("an entity reachable through two cascade relations is destroyed exactly once", () => {
    const ChildOf = defineRelation("ChildOf", { onDeleteTarget: "cascade" });
    const OwnedBy = defineRelation("OwnedBy", { onDeleteTarget: "cascade" });
    const world = createWorld({ maxEntities: 8, relations: [ChildOf, OwnedBy] });
    const a = world.spawn();
    const b = world.spawn();
    const c = world.spawn();
    world.relate(b, ChildOf, a);
    world.relate(c, ChildOf, b);
    world.relate(c, OwnedBy, a);

    const destroyed: EntityId[] = [];
    world.onDestroy((_w, id) => destroyed.push(id));
    world.destroyImmediate(a);

    expect(destroyed.toSorted((x, y) => x - y)).toEqual([a, b, c].toSorted((x, y) => x - y));
    expect(world.aliveCount).toBe(0);
  });

  test("a destroy listener may destroy other entities, and a 4000-deep cascade chain does not overflow the stack", () => {
    const ChildOf = defineRelation("ChildOf", { onDeleteTarget: "cascade" });
    const world = createWorld({ maxEntities: 4096, relations: [ChildOf] });
    const root = world.spawn();
    let parent = root;
    for (let i = 0; i < 4000; i++) {
      const child = world.spawn();
      world.relate(child, ChildOf, parent);
      parent = child;
    }
    const bystander = world.spawn();
    let fired = 0;
    world.onDestroy((w, id) => {
      fired++;
      if (id === root) w.destroyImmediate(bystander);
    });

    world.destroyImmediate(root);

    expect(fired).toBe(4002);
    expect(world.aliveCount).toBe(0);
    expect(world.isAlive(bystander)).toBe(false);
  });

  test("adding a component to an entity that is being torn down is rejected and leaves no ghost data", () => {
    const Pos = defineComponent("Pos", { x: f32(0) });
    const Vel = defineComponent("Vel", { vx: f32(0) });
    const world = createWorld({ maxEntities: 4, components: [Pos, Vel] });
    const e = world.spawn();
    world.add(e, Pos, { x: 1 });
    let attempts = 0;
    world.onRemove(Pos, (w, id) => {
      attempts++;
      expectEcsError(() => w.add(id, Vel, { vx: 9 }), "INVALID_OPERATION");
    });

    world.destroyImmediate(e);

    expect(attempts).toBe(1);
    const reused = world.spawn();
    expect(entitySlot(reused)).toBe(entitySlot(e));
    expect(world.has(reused, Vel)).toBe(false);
    expect(world.query(Vel).count()).toBe(0);
  });

  test("handles with garbage high bits or a fractional part are not alive", () => {
    const world = createWorld({ maxEntities: 4 });
    const e = world.spawn();
    expect(world.isAlive(e)).toBe(true);
    expect(world.isAlive((e + 0x40000000) as EntityId)).toBe(false);
    expect(world.isAlive((e + 0.5) as EntityId)).toBe(false);
    expect(world.isAlive(-e as EntityId)).toBe(false);
  });
});

describe("Commands queue robustness", () => {
  const Pos = defineComponent("Pos", { x: f32(0) });
  const Marked = defineTag("Marked");

  test("a flush() called from inside a flush does not replay or skip commands", () => {
    const world = createWorld({ maxEntities: 8, components: [Pos, Marked] });
    let adds = 0;
    world.onAdd(Pos, (w) => {
      adds++;
      w.flush();
    });
    const a = world.commands.spawn();
    world.commands.add(a, Pos, { x: 1 });
    const b = world.commands.spawn();
    world.commands.add(b, Pos, { x: 2 });
    world.commands.addTag(b, Marked);

    world.flush();

    expect(adds).toBe(2);
    expect(world.get(a, Pos).x).toBe(1);
    expect(world.get(b, Pos).x).toBe(2);
    expect(world.has(b, Marked)).toBe(true);
    expect(world.commands.pendingCount).toBe(0);
  });

  test("a throwing command is dropped; the commands after it stay queued and run on the next flush", () => {
    const world = createWorld({ maxEntities: 8, components: [Pos, Marked] });
    const e = world.spawn();
    const stop = world.onAdd(Pos, () => {
      throw new Error("listener failed");
    });
    world.commands.add(e, Pos, { x: 1 });
    world.commands.addTag(e, Marked);

    expect(() => world.flush()).toThrow("listener failed");
    expect(world.commands.isFlushing).toBe(false);
    expect(world.has(e, Marked)).toBe(false);
    expect(world.commands.pendingCount).toBe(1);

    stop();
    world.flush();
    expect(world.has(e, Marked)).toBe(true);
    expect(world.commands.pendingCount).toBe(0);
  });

  test("a full buffer rejects destroy() and spawnBlueprint() without leaving marks or entities behind", () => {
    const world = createWorld({ maxEntities: 8, components: [Pos, Marked], commandCapacity: 1 });
    const bp = defineBlueprint("Thing", [entry(Pos, { x: 3 })]);
    const e = world.spawn();
    const victim = world.spawn();
    world.commands.addTag(e, Marked);

    expectEcsError(() => world.commands.destroy(victim), "CAPACITY_EXCEEDED");
    expect(world.isPendingDestroy(victim)).toBe(false);
    expectEcsError(() => world.commands.spawnBlueprint(bp), "CAPACITY_EXCEEDED");
    expect(world.aliveCount).toBe(2);

    world.flush();
    expect(world.has(e, Marked)).toBe(true);
  });

  test("commands queued while flushing run in the same flush, and an endless feedback loop is reported", () => {
    const world = createWorld({ maxEntities: 8, components: [Pos, Marked], commandCapacity: 8 });
    const e = world.spawn();
    const stop = world.onAdd(Marked, (w, id) => w.commands.add(id, Pos, { x: 5 }));
    world.commands.addTag(e, Marked);
    world.flush();
    expect(world.get(e, Pos).x).toBe(5);
    stop();

    world.onAdd(Marked, (w, id) => w.commands.remove(id, Marked));
    world.onRemove(Marked, (w, id) => w.commands.addTag(id, Marked));
    world.remove(e, Marked);
    expectEcsError(() => world.flush(), "INVALID_OPERATION");
  });

  test("a full buffer accepts one command per executed command during flush and keeps FIFO order", () => {
    const world = createWorld({ maxEntities: 8, components: [Pos, Marked], commandCapacity: 4 });
    const entities = [world.spawn(), world.spawn(), world.spawn(), world.spawn()];
    const order: string[] = [];
    world.onAdd(Marked, (w, id) => {
      order.push(`add:${entities.indexOf(id)}`);
      w.commands.remove(id, Marked);
    });
    world.onRemove(Marked, (_w, id) => order.push(`remove:${entities.indexOf(id)}`));
    for (const e of entities) world.commands.addTag(e, Marked);

    world.flush();

    expect(order).toEqual([
      "add:0",
      "add:1",
      "add:2",
      "add:3",
      "remove:0",
      "remove:1",
      "remove:2",
      "remove:3",
    ]);
    expect(world.commands.pendingCount).toBe(0);
  });
});

describe("EventBus drain re-entrancy", () => {
  test("events emitted by the drain visitor on the same channel are delivered in the same drain", () => {
    const Ping = defineEvent("Ping", () => ({ n: 0 }));
    const world = createWorld({ maxEntities: 2, events: [Ping] });
    world.events.emit(Ping, (ev) => {
      ev.n = 1;
    });
    const seen: number[] = [];
    const visited = world.events.drain(Ping, (ev) => {
      seen.push(ev.n);
      if (ev.n < 3) {
        const next = ev.n + 1;
        world.events.emit(Ping, (out) => {
          out.n = next;
        });
      }
    });
    expect(seen).toEqual([1, 2, 3]);
    expect(visited).toBe(3);
    expect(world.events.count(Ping)).toBe(0);
  });

  test("a rejected restore during event delivery leaves state and pending events intact", () => {
    const Hit = defineEvent("Hit", () => ({ damage: 0 }));
    const world = createWorld({ maxEntities: 2, events: [Hit] });
    const snapshot = world.snapshot();
    const target = world.spawn();
    for (const damage of [1, 2]) world.events.emit(Hit, (event) => (event.damage = damage));

    const seen: number[] = [];
    world.events.drain(Hit, ({ damage }) => {
      if (damage === 1) expectEcsError(() => world.restore(snapshot), "INVALID_OPERATION");
      seen.push(damage);
    });
    expect(seen).toEqual([1, 2]);
    expect(world.isAlive(target)).toBe(true);
  });
});

describe("Query iteration contracts", () => {
  const Pos = defineComponent("Pos", { x: f32(0) });
  const Vel = defineComponent("Vel", { vx: f32(0) });

  function seeded() {
    const world = createWorld({ maxEntities: 16, components: [Pos, Vel] });
    const ids: EntityId[] = [];
    for (let i = 0; i < 3; i++) {
      const e = world.spawn();
      world.add(e, Pos, { x: i });
      world.add(e, Vel, { vx: 10 * (i + 1) });
      ids.push(e);
    }
    return { world, ids };
  }

  test("nested each() on one query is rejected instead of aliasing its cursors", () => {
    const { world } = seeded();
    const q = world.query(Pos);
    expectEcsError(() => {
      q.each(() => {
        q.each(() => {});
      });
    }, "INVALID_OPERATION");
    // The failed iteration released the query.
    let n = 0;
    q.each(() => n++);
    expect(n).toBe(3);
  });

  test("structural changes made during each() do not change the set being iterated", () => {
    const { world, ids } = seeded();
    const q = world.query(Pos);
    const visited: EntityId[] = [];
    q.each((id) => {
      visited.push(id);
      const extra = world.spawn();
      world.add(extra, Pos, { x: 100 });
    });
    expect(visited).toEqual(ids);
    expect(q.count()).toBe(6);
  });

  test("two queries over the same terms keep their own cursors and match lists", () => {
    const { world, ids } = seeded();
    const outer = world.query(Pos);
    const inner = world.query(Pos);
    const [outerPos] = outer.cursors;
    expect(outer.count()).toBe(3);
    expect(outer.seek(1)).toBe(ids[1]!);
    world.remove(ids[0]!, Pos);
    expect(inner.count()).toBe(2);
    inner.seek(1);
    expect(outerPos.x).toBe(1);
    expect(outer.seek(0)).toBe(ids[0]!);
    expect(outer.seek(2)).toBe(ids[2]!);
  });

  test("a query's match list grows when far more entities match than at first", () => {
    const world = createWorld({ maxEntities: 256, components: [Pos] });
    const q = world.query(Pos);
    expect(q.count()).toBe(0);
    const ids: EntityId[] = [];
    for (let i = 0; i < 200; i++) {
      const e = world.spawn();
      world.add(e, Pos, { x: i });
      ids.push(e);
      if (i === 0) expect(q.count()).toBe(1);
    }
    expect(q.count()).toBe(200);
    expect(Array.from({ length: 200 }, (_, i) => q.seek(i))).toEqual(ids);
  });

  test("cursors + seek() visit the same rows as each() and write through to storage", () => {
    const { world, ids } = seeded();
    const q = world.query(Pos, Read(Vel));
    const [pos, vel] = q.cursors;
    const visited: EntityId[] = [];
    for (let i = 0, n = q.count(); i < n; i++) {
      visited.push(q.seek(i));
      pos.x += vel.vx;
    }
    expect(visited).toEqual(ids);
    expect(ids.map((id) => world.get(id, Pos).x)).toEqual([10, 21, 32]);
  });

  test("nested world.read() on the same component keeps both cursors bound to their own entity", () => {
    const { world, ids } = seeded();
    const [a, , c] = ids as [EntityId, EntityId, EntityId];
    const pair = world.read(a, Pos, (outer) =>
      world.read(c, Pos, (inner) => [outer.x, inner.x] as const),
    );
    expect(pair).toEqual([0, 2]);
  });

  test("reading a component the entity does not have fails with MISSING_COMPONENT", () => {
    const world = createWorld({ maxEntities: 2, components: [Pos, Vel] });
    const e = world.spawn();
    world.add(e, Pos);
    expectEcsError(() => world.get(e, Vel), "MISSING_COMPONENT");
    expectEcsError(() => world.setField(e, Vel, "vx", 1), "MISSING_COMPONENT");
  });

  test("a disposed World rejects use through queries and commands it handed out", () => {
    const { world } = seeded();
    const q = world.query(Pos);
    world.dispose();
    world.dispose();
    expectEcsError(() => q.count(), "WORLD_DISPOSED");
    expectEcsError(() => q.each(() => {}), "WORLD_DISPOSED");
    expectEcsError(() => world.commands.spawn(), "WORLD_DISPOSED");
  });

  test("two different definitions sharing one name are rejected at World creation", () => {
    const A = defineComponent("Dup", { x: f32(0) });
    const B = defineComponent("Dup", { y: f32(0) });
    expectEcsError(() => createWorld({ maxEntities: 2, components: [A, B] }), "INVALID_CONFIG");
  });
});

describe("Relation integrity", () => {
  test("an acyclic relation rejects a cycle-closing edge and keeps the previous edge", () => {
    const ChildOf = defineRelation("ChildOf", { acyclic: true });
    const world = createWorld({ maxEntities: 8, relations: [ChildOf] });
    const a = world.spawn();
    const b = world.spawn();
    const c = world.spawn();
    const other = world.spawn();
    world.relate(b, ChildOf, a);
    world.relate(c, ChildOf, b);
    world.relate(a, ChildOf, other);

    expectEcsError(() => world.relate(a, ChildOf, c), "INVALID_OPERATION");
    expectEcsError(() => world.relate(a, ChildOf, a), "INVALID_OPERATION");
    expect(world.getTarget(a, ChildOf)).toBe(other);
    expect(world.getDepth(c, ChildOf)).toBe(3);
  });

  test("multi-relation edges match a reference model across random relate / unrelate / destroy", () => {
    const Links = defineRelation("Links", { exclusive: false, capacity: 40 });
    const N = 12;
    const world = createWorld({ maxEntities: N, relations: [Links] });
    const ids: EntityId[] = [];
    for (let i = 0; i < N; i++) ids.push(world.spawn());
    const model = new Set<string>();
    const key = (s: number, t: number) => `${s}>${t}`;
    let state = 12345;
    const rand = (n: number) => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      return (state >>> 8) % n;
    };

    for (let step = 0; step < 3000; step++) {
      const s = rand(N);
      const t = rand(N);
      const src = ids[s] as EntityId;
      const dst = ids[t] as EntityId;
      const op = rand(20);
      if (op === 0) {
        world.destroyImmediate(src);
        for (const k of model) {
          const [ks, kt] = k.split(">").map(Number);
          if (ks === s || kt === s) model.delete(k);
        }
        ids[s] = world.spawn();
      } else if (op < 12) {
        if (model.size < 40 || model.has(key(s, t))) {
          world.relate(src, Links, dst);
          model.add(key(s, t));
        } else {
          expectEcsError(() => world.relate(src, Links, dst), "CAPACITY_EXCEEDED");
        }
      } else {
        expect(world.unrelate(src, Links, dst)).toBe(model.delete(key(s, t)));
      }

      if (step % 50 !== 0) continue;
      const indexOf = new Map(ids.map((id, i) => [id, i]));
      const edges: string[] = [];
      world.eachEdge(Links, (a, b) => edges.push(key(indexOf.get(a) ?? -1, indexOf.get(b) ?? -1)));
      expect(edges.toSorted()).toEqual([...model].toSorted());
      for (let i = 0; i < N; i++) {
        const out: string[] = [];
        const into: string[] = [];
        world.eachTarget(ids[i] as EntityId, Links, (b) => out.push(key(i, indexOf.get(b) ?? -1)));
        world.eachSource(ids[i] as EntityId, Links, (a) => into.push(key(indexOf.get(a) ?? -1, i)));
        expect(out.toSorted()).toEqual([...model].filter((k) => k.startsWith(`${i}>`)).toSorted());
        expect(into.toSorted()).toEqual([...model].filter((k) => k.endsWith(`>${i}`)).toSorted());
      }
    }
  });
});

describe("Immediate structural changes inside each()", () => {
  const Pos = defineComponent("Pos", { x: f32(0) });
  const Burn = defineComponent("Burn", { dps: f32(0) }, { storage: "sparse", capacity: 8 });

  test("an entity destroyed before its turn is not visited, even after its slot is reused", () => {
    const world = createWorld({ maxEntities: 4, components: [Pos, Burn] });
    const a = world.spawn();
    const b = world.spawn();
    const c = world.spawn();
    for (const e of [a, b, c]) world.add(e, Pos, { x: 1 });
    const q = world.query(Pos);
    let replacement = NULL_ENTITY;
    const visited: EntityId[] = [];

    q.each((e, pos) => {
      visited.push(e);
      pos.x += 10;
      if (e === a) {
        world.destroyImmediate(b);
        replacement = world.spawn();
        world.add(replacement, Pos, { x: 5 });
      }
    });

    expect(entitySlot(replacement)).toBe(entitySlot(b));
    expect(visited).toEqual([a, c]);
    expect(world.get(replacement, Pos).x).toBe(5);
    expect(q.count()).toBe(3);
  });

  test("an entity whose required component was removed before its turn is not visited", () => {
    const world = createWorld({ maxEntities: 4, components: [Pos, Burn] });
    const a = world.spawn();
    const b = world.spawn();
    for (const e of [a, b]) {
      world.add(e, Pos);
      world.add(e, Burn, { dps: 5 });
    }
    const q = world.query(Pos, Burn);
    const visited: EntityId[] = [];
    q.each((e, _pos, burn) => {
      visited.push(e);
      expect(burn.dps).toBe(5);
      if (e === a) world.remove(b, Burn);
    });
    expect(visited).toEqual([a]);

    const slots: number[] = [];
    world.query(Pos).forEachSlot((slot, e) => {
      slots.push(slot);
      if (e === a) world.destroyImmediate(b);
    });
    expect(slots).toEqual([entitySlot(a)]);
  });

  test("eachWithIndex and a query without required terms also skip entities removed before their turn", () => {
    const world = createWorld({ maxEntities: 4, components: [Pos, Burn] });
    const a = world.spawn();
    const b = world.spawn();
    const c = world.spawn();
    for (const e of [a, b, c]) world.add(e, Pos);

    const indexed: [EntityId, number][] = [];
    world.query(Pos).eachWithIndex((e, index) => {
      indexed.push([e, index]);
      if (e === a) world.remove(b, Pos);
    });
    expect(indexed).toEqual([
      [a, 0],
      [c, 2],
    ]);

    const visited: EntityId[] = [];
    world.query(Without(Burn)).each((e) => {
      visited.push(e);
      if (e === a) world.destroyImmediate(b);
    });
    expect(visited).toEqual([a, c]);
  });
});

describe("Cursor ownership and Schedule naming", () => {
  test("seek() inside each() of the same query is rejected instead of rebinding the running cursors", () => {
    const Pos = defineComponent("Pos", { x: f32(0) });
    const world = createWorld({ maxEntities: 4, components: [Pos] });
    for (let i = 0; i < 2; i++) world.add(world.spawn(), Pos, { x: i + 1 });
    const q = world.query(Pos);
    const seen: number[] = [];
    q.each((_e, pos) => {
      expectEcsError(() => q.seek(1), "INVALID_OPERATION");
      seen.push(pos.x);
    });
    expect(seen).toEqual([1, 2]);
  });

  test("two systems with the same name in one phase are rejected", () => {
    const world = createWorld({ maxEntities: 2 });
    const schedule = createSchedule(world)
      .addPhase("sim")
      .addPhase("late")
      .addSystem("sim", "move", () => {});
    expectEcsError(() => schedule.addSystem("sim", "move", () => {}), "INVALID_CONFIG");
    schedule.addSystem("late", "move", () => {});
  });
});

describe("Callbacks cannot corrupt state they are running over", () => {
  const Pos = defineComponent("Pos", { x: f32(0), y: f32(0) });
  const Rare = defineComponent("Rare", { v: f32(0) }, { storage: "sparse", capacity: 4 });

  test("restore() and snapshot() are rejected inside a query loop and inside a lifecycle listener", () => {
    const world = createWorld({ maxEntities: 4, components: [Pos] });
    const e = world.spawn();
    world.add(e, Pos, { x: 1 });
    const snap = world.snapshot();
    const q = world.query(Pos);

    q.each(() => expectEcsError(() => world.restore(snap), "INVALID_OPERATION"));
    q.forEachSlot(() => expectEcsError(() => world.restore(snap), "INVALID_OPERATION"));

    let rejections = 0;
    world.onRemove(Pos, (w) => {
      expectEcsError(() => w.restore(snap), "INVALID_OPERATION");
      expectEcsError(() => w.snapshot(), "INVALID_OPERATION");
      rejections++;
    });
    world.remove(e, Pos);
    expect(rejections).toBe(1);

    world.restore(snap);
    expect(world.get(e, Pos).x).toBe(1);
  });

  test("a sparse query seeks every cursor to its own row", () => {
    const world = createWorld({ maxEntities: 8, components: [Pos, Rare] });
    const tagged: EntityId[] = [];
    for (let i = 0; i < 6; i++) {
      const e = world.spawn();
      world.add(e, Pos, { x: i });
      if (i % 2 === 1) {
        world.add(e, Rare, { v: i * 10 });
        tagged.push(e);
      }
    }
    world.remove(tagged[0] as EntityId, Rare); // Swap-and-pop: rows no longer follow slot order.
    const q = world.query(Pos, Rare);
    const [pos, rare] = q.cursors;
    const seen: [EntityId, number, number][] = [];
    for (let i = 0, n = q.count(); i < n; i++) {
      seen.push([q.seek(i), pos.x, rare.v]);
    }
    seen.sort((l, r) => l[1] - r[1]);
    expect(seen).toEqual([
      [tagged[1] as EntityId, 3, 30],
      [tagged[2] as EntityId, 5, 50],
    ]);
  });

  test("spawnBlueprint overrides are already applied when add listeners run", () => {
    const world = createWorld({ maxEntities: 4, components: [Pos, Rare] });
    const bp = defineBlueprint("Thing", [entry(Pos, { x: 1, y: 2 })]);
    const seenByListener: number[][] = [];
    world.onAdd(Pos, (w, id) => {
      const pos = w.get(id, Pos);
      seenByListener.push([pos.x, pos.y]);
    });
    const e = world.spawnBlueprint(bp, [entry(Pos, { x: 100 }), entry(Rare, { v: 7 })]);
    expect(seenByListener).toEqual([[100, 2]]);
    expect(world.get(e, Rare).v).toBe(7);
  });

  test("commands.destroy() destroys an entity that was already marked pending-destroy", () => {
    const world = createWorld({ maxEntities: 4, components: [Pos] });
    const marked = world.spawn();
    world.markDestroy(marked);
    world.commands.destroy(marked);
    world.flush();

    const requeued = world.spawn();
    world.commands.destroy(requeued);
    world.commands.clear();
    world.commands.destroy(requeued);

    world.flush();
    expect(world.isAlive(marked)).toBe(false);
    expect(world.isAlive(requeued)).toBe(false);
  });

  test("CommandInbox keeps undelivered commands when the visitor throws and rejects a nested drain", () => {
    const world = createWorld({ maxEntities: 2 });
    const inbox = world.inbox;
    inbox.push(1);
    inbox.push(2);
    inbox.push(3);
    expect(() =>
      inbox.drain((cmd) => {
        if (cmd === 2) throw new Error("bad input");
      }),
    ).toThrow("bad input");
    const rest: unknown[] = [];
    inbox.drain((cmd) => {
      rest.push(cmd);
      inbox.push(4);
      expectEcsError(() => inbox.drain(() => {}), "INVALID_OPERATION");
    });
    expect(rest).toEqual([3]);
    expect(inbox.size).toBe(1);
  });

  test("events consumed before a visitor threw are not delivered again", () => {
    const Ping = defineEvent("Ping", () => ({ n: 0 }));
    const world = createWorld({ maxEntities: 2, events: [Ping] });
    for (const n of [1, 2, 3]) {
      world.events.emit(Ping, (ev) => {
        ev.n = n;
      });
    }
    expect(() =>
      world.events.drain(Ping, (ev) => {
        if (ev.n === 2) throw new Error("bad event");
      }),
    ).toThrow("bad event");
    expect(world.events.count(Ping)).toBe(1);

    world.events.swap();
    const delivered: number[] = [];
    world.events.drainRead(Ping, (ev) => delivered.push(ev.n));
    expect(delivered).toEqual([3]);
  });

  test("world.field() reads and writes one field of dense and sparse components and rejects stale or bare entities", () => {
    const Alive = defineComponent("Alive", { on: bool(true) });
    const world = createWorld({ maxEntities: 4, components: [Pos, Rare, Alive] });
    const x = world.field(Pos, "x");
    const v = world.field(Rare, "v");
    const on = world.field(Alive, "on");
    const a = world.spawn();
    const b = world.spawn();
    world.add(a, Pos, { x: 1 });
    world.add(a, Rare, { v: 10 });
    world.add(b, Rare, { v: 20 });
    world.add(b, Alive);

    x.set(a, x.get(a) + 4);
    world.remove(a, Rare); // b's sparse row moves into a's.
    v.set(b, v.get(b) + 1);
    on.set(b, false);
    expect(world.get(a, Pos).x).toBe(5);
    expect(world.get(b, Rare).v).toBe(21);
    expect(on.get(b)).toBe(false);
    expect([x.has(a), x.has(b), v.has(a)]).toEqual([true, false, false]);

    expectEcsError(() => x.get(b), "MISSING_COMPONENT");
    world.destroyImmediate(a);
    const reused = world.spawn();
    world.add(reused, Pos, { x: 9 });
    expect(entitySlot(reused)).toBe(entitySlot(a));
    expect(x.has(a)).toBe(false);
    expectEcsError(() => x.set(a, 1), "INVALID_ENTITY");
    expect(x.get(reused)).toBe(9);

    world.dispose();
    expect(x.has(reused)).toBe(false);
  });

  test("restore() is rejected inside a mutate() callback", () => {
    const world = createWorld({ maxEntities: 4, components: [Pos] });
    const e = world.spawn();
    world.add(e, Pos);
    const snap = world.snapshot();
    world.mutate(e, Pos, () => expectEcsError(() => world.restore(snap), "INVALID_OPERATION"));
    world.read(e, Pos, () => expectEcsError(() => world.restore(snap), "INVALID_OPERATION"));
    world.restore(snap);
  });

  test("a sparse cursor stays on its entity when the callback removes that component elsewhere", () => {
    const world = createWorld({ maxEntities: 8, components: [Pos, Rare] });
    const [a, b, c] = [world.spawn(), world.spawn(), world.spawn()];
    for (const [e, v] of [
      [a, 1],
      [b, 2],
      [c, 3],
    ] as const) {
      world.add(e, Pos);
      world.add(e, Rare, { v });
    }

    // c holds the last row; removing a moves c's row while c's cursor is in use.
    world.mutate(c, Rare, (rare) => {
      world.remove(a, Rare);
      world.add(a, Rare, { v: 10 });
      rare.v = 30;
    });
    expect([a, b, c].map((e) => world.get(e, Rare).v)).toEqual([10, 2, 30]);

    // Same inside a query loop: each entity removes the first row's owner once, then writes.
    const q = world.query(Pos, Rare);
    let removed = false;
    q.each((e, _pos, rare) => {
      if (!removed && e !== b) {
        removed = true;
        world.remove(b, Rare);
      }
      rare.v += 100;
    });
    expect(world.has(b, Rare)).toBe(false);
    expect(world.get(a, Rare).v).toBe(110);
    expect(world.get(c, Rare).v).toBe(130);

    // A cursor whose own row was removed writes nowhere.
    world.mutate(a, Rare, (rare) => {
      world.remove(a, Rare);
      rare.v = 999;
    });
    expect(world.get(c, Rare).v).toBe(130);
  });

  test("spawnBlueprint applies each override once, so values written by add listeners survive", () => {
    const world = createWorld({ maxEntities: 4, components: [Pos] });
    const bp = defineBlueprint("Thing", [entry(Pos, { x: 1, y: 2 })]);
    world.onAdd(Pos, (w, id) => w.set(id, Pos, { x: w.get(id, Pos).x * 2 }));
    const e = world.spawnBlueprint(bp, [entry(Pos, { x: 100 })]);
    expect(world.get(e, Pos)).toEqual({ x: 200, y: 2 });
  });

  test("a repeated commands.destroy() takes no queue space, and a reused slot is a different entity", () => {
    const world = createWorld({ maxEntities: 4, components: [Pos], commandCapacity: 1 });
    const e = world.spawn();
    world.commands.destroy(e);
    world.commands.destroy(e);
    expect(world.commands.pendingCount).toBe(1);

    world.destroyImmediate(e);
    const reused = world.spawn();
    expect(entitySlot(reused)).toBe(entitySlot(e));
    world.flush();
    expect(world.isAlive(reused)).toBe(true);

    world.commands.destroy(reused);
    world.flush();
    expect(world.isAlive(reused)).toBe(false);
  });

  test("a stale destroy command for a reused slot does not undo the dedupe of the new entity", () => {
    const world = createWorld({ maxEntities: 4, components: [Pos], commandCapacity: 8 });
    const old = world.spawn();
    const other = world.spawn();
    world.commands.destroy(old);
    world.destroyImmediate(old);
    const reused = world.spawn();
    expect(entitySlot(reused)).toBe(entitySlot(old));

    const growth: number[] = [];
    world.onAdd(Pos, (w) => {
      const before = w.commands.pendingCount;
      w.commands.destroy(reused);
      growth.push(w.commands.pendingCount - before);
    });
    world.commands.add(other, Pos);
    world.commands.destroy(reused);
    world.flush();

    expect(growth).toEqual([0]);
    expect(world.isAlive(reused)).toBe(false);
  });

  test("CommandInbox.clear() from the visitor ends the drain and size counts undelivered commands", () => {
    const world = createWorld({ maxEntities: 2 });
    const inbox = world.inbox;
    inbox.push("a");
    inbox.push("b");
    inbox.push("c");
    const seen: unknown[] = [];
    const sizes: number[] = [];
    const delivered = inbox.drain((cmd) => {
      seen.push(cmd);
      sizes.push(inbox.size);
      if (cmd === "b") {
        inbox.clear();
        inbox.push("d");
      }
    });
    expect(seen).toEqual(["a", "b"]);
    expect(sizes).toEqual([2, 1]);
    expect(delivered).toBe(2);
    const next: unknown[] = [];
    inbox.drain((cmd) => next.push(cmd));
    expect(next).toEqual(["d"]);
  });

  test("fixedArray rejects NaN and fractional indexes", () => {
    const Flags = defineComponent("Flags", { on: fixedArray(bool(false), 3) });
    const world = createWorld({ maxEntities: 2, components: [Flags] });
    const e = world.spawn();
    world.add(e, Flags);
    world.mutate(e, Flags, (flags) => {
      expect(() => flags.on.get(Number.NaN)).toThrow(RangeError);
      expect(() => flags.on.get(1.5)).toThrow(RangeError);
      expect(() => flags.on.set(Number.NaN, true)).toThrow(RangeError);
      expect(flags.on.get(2)).toBe(false);
    });
  });
});

describe("Failure paths and visitors that change what they visit", () => {
  const Pos = defineComponent("Pos", { x: f32(0), y: f32(0) });
  const Rare = defineComponent("Rare", { v: f32(0) }, { storage: "sparse", capacity: 1 });
  const RarePair = defineComponent(
    "RarePair",
    { a: f32(0), b: f32(0) },
    { storage: "sparse", capacity: 1 },
  );

  test("a blueprint that fails inside a destroy listener leaves no half-built entity", () => {
    const world = createWorld({ maxEntities: 8, components: [Pos, Rare] });
    const holder = world.spawn();
    world.add(holder, Rare);
    const victim = world.spawn();
    const Unit = defineBlueprint("Unit", [entry(Pos, { x: 1 }), entry(Rare)]);
    world.onDestroy((w, id) => {
      if (id === victim) w.spawnBlueprint(Unit);
    });

    expectEcsError(() => world.destroyImmediate(victim), "CAPACITY_EXCEEDED");

    // The victim stays alive (its listener threw); the entity the blueprint started is gone.
    expect(world.aliveCount).toBe(2);
    expect(world.stats().componentCounts.Pos).toBe(0);
  });

  test("a blueprint that fails for an entity inside its own remove listener still destroys it", () => {
    const Built = defineComponent("Built", { x: f32(0) });
    const world = createWorld({ maxEntities: 8, components: [Pos, Built, Rare] });
    const holder = world.spawn();
    world.add(holder, Rare);
    const Unit = defineBlueprint("Unit", [entry(Built), entry(Rare)]);
    const reserved = world.commands.spawnBlueprint(Unit);
    world.add(reserved, Pos);
    world.onRemove(Pos, (w) => w.flush());

    expectEcsError(() => world.remove(reserved, Pos), "CAPACITY_EXCEEDED");

    expect(world.isAlive(reserved)).toBe(false);
    expect(world.aliveCount).toBe(1);
    expect(world.stats().componentCounts.Built).toBe(0);
  });

  test("an onRemove observer that destroys the entity does not kill it before the onRemove hook runs", () => {
    const world = createWorld({ maxEntities: 4, components: [Pos] });
    const e = world.spawn();
    world.add(e, Pos);
    const aliveInHook: boolean[] = [];
    world.onRemove(Pos, (w, id) => {
      w.destroyImmediate(id);
    });
    world.registerHook(Pos, { onRemove: (w, id) => aliveInHook.push(w.isAlive(id)) });

    expect(world.remove(e, Pos)).toBe(true);

    expect(aliveInHook).toEqual([true]);
    expect(world.isAlive(e)).toBe(false);
  });

  test("a resource registered without create() keeps its registration order for onRestore and dispose", () => {
    const order: string[] = [];
    const Late = defineRuntimeResource<"Late", number>("Late", {
      onRestore: () => order.push("restore:late"),
      dispose: () => order.push("dispose:late"),
    });
    const Eager = defineRuntimeResource<"Eager", number>("Eager", {
      create: () => 1,
      onRestore: () => order.push("restore:eager"),
      dispose: () => order.push("dispose:eager"),
    });
    const world = createWorld({ maxEntities: 2, resources: [Late, Eager] });
    expect(world.hasResource(Late)).toBe(false);
    world.setResource(Late, 2);

    world.restore(world.snapshot());
    world.dispose();

    expect(order).toEqual(["restore:late", "restore:eager", "dispose:late", "dispose:eager"]);
  });

  test("a World that fails to construct disposes the runtime values it created", () => {
    const log: string[] = [];
    const First = defineRuntimeResource<"First", number>("First", {
      create: () => {
        log.push("create");
        return 1;
      },
      dispose: () => log.push("dispose"),
    });
    const Broken = defineRuntimeResource<"Broken", number>("Broken", {
      create: () => {
        throw new Error("no value");
      },
    });

    expect(() => createWorld({ maxEntities: 2, resources: [First, Broken] })).toThrow("no value");
    expect(log).toEqual(["create", "dispose"]);

    log.length = 0;
    expectEcsError(
      () => createWorld({ maxEntities: 2, resources: [First], commandCapacity: 0 }),
      "INVALID_CONFIG",
    );
    expect(log.filter((item) => item === "create").length).toBe(
      log.filter((item) => item === "dispose").length,
    );
  });

  test("a nested event drain does not hand the outer visitor's event to the next emit", () => {
    const Ping = defineEvent("Ping", () => ({ n: 0 }));
    const world = createWorld({ maxEntities: 2, events: [Ping] });
    world.events.emit(Ping, (ev) => {
      ev.n = 1;
    });
    const seen: number[] = [];
    world.events.drain(Ping, (ev) => {
      if (ev.n === 1) {
        world.events.drain(Ping, () => {});
        world.events.emit(Ping, (out) => {
          out.n = 99;
        });
      }
      seen.push(ev.n);
    });
    expect(seen).toEqual([1, 99]);
  });

  test("an init object whose getter throws leaves no trace in the Arena", () => {
    const world = createWorld({ maxEntities: 4, components: [Pos, RarePair] });
    const e = world.spawn();
    const before = world.stateHash();
    const failing = {
      x: 5,
      get y(): number {
        throw new Error("bad init");
      },
    };
    const failingRare = {
      a: 5,
      get b(): number {
        throw new Error("bad init");
      },
    };

    expect(() => world.add(e, Pos, failing)).toThrow("bad init");
    expect(() => world.add(e, RarePair, failingRare)).toThrow("bad init");

    expect(world.stateHash()).toBe(before);
    world.add(e, RarePair, { a: 3 });
    expect(world.getField(e, RarePair, "a")).toBe(3);
  });

  test("field names with punctuation cannot make two different layouts look the same", () => {
    const Two = defineComponent("C", { a: u8(), b: u8() });
    const One = defineComponent("C", { "a:u8,b": u8() });
    const twoWorld = createWorld({ maxEntities: 1, components: [Two] });
    const oneWorld = createWorld({ maxEntities: 1, components: [One] });
    expectEcsError(() => oneWorld.restore(twoWorld.snapshot()), "SNAPSHOT_MISMATCH");
  });

  test("a layout past the addressable Arena size is rejected as INVALID_CONFIG", () => {
    const Large = defineRawResource("Large", 2 ** 31);
    expectEcsError(() => createWorld({ maxEntities: 1, resources: [Large] }), "INVALID_CONFIG");
  });

  test("relation visitors may destroy what they visit and what they have not reached yet", () => {
    const ChildOf = defineRelation("ChildOf", { exclusive: true });
    const Targets = defineRelation("Targets", { exclusive: false, capacity: 8 });
    const world = createWorld({ maxEntities: 16, relations: [ChildOf, Targets] });
    const spawnRelated = (rel: typeof ChildOf | typeof Targets, asSource: boolean) => {
      const hub = world.spawn();
      const others = [world.spawn(), world.spawn(), world.spawn()];
      for (const other of others) {
        if (asSource) world.relate(hub, rel, other);
        else world.relate(other, rel, hub);
      }
      return { hub, others };
    };

    // Destroy each visited target: every one is visited exactly once.
    const each = spawnRelated(Targets, true);
    const visitedTargets: EntityId[] = [];
    world.eachTarget(each.hub, Targets, (t) => {
      visitedTargets.push(t);
      world.destroyImmediate(t);
    });
    expect(visitedTargets.toSorted()).toEqual(each.others.toSorted());

    // Destroy everything else from the first visit: nothing dead is visited afterwards.
    for (const [rel, asSource] of [
      [Targets, true],
      [Targets, false],
      [ChildOf, false],
    ] as const) {
      const { hub, others } = spawnRelated(rel, asSource);
      const visited: EntityId[] = [];
      const visitor = (id: EntityId): void => {
        visited.push(id);
        for (const other of others) {
          if (other !== id) world.destroyImmediate(other);
        }
      };
      if (asSource) world.eachTarget(hub, Targets, visitor);
      else world.eachSource(hub, rel, visitor);
      expect(visited.length).toBe(1);
    }
  });

  test("a relation visitor that removes its edge still reaches an edge the removal moved", () => {
    const Targets = defineRelation("Targets", { exclusive: false, capacity: 8 });
    const world = createWorld({ maxEntities: 8, relations: [Targets] });
    const [other, x, hub, t1, t2] = [0, 0, 0, 0, 0].map(() => world.spawn()) as [
      EntityId,
      EntityId,
      EntityId,
      EntityId,
      EntityId,
    ];
    world.relate(other, Targets, x);
    world.relate(hub, Targets, t1);
    world.relate(hub, Targets, t2);
    // The hub's newest edge now sits in pool row 0 and its older edge in the last row.
    world.unrelate(other, Targets, x);

    const visited: EntityId[] = [];
    world.eachTarget(hub, Targets, (t) => {
      visited.push(t);
      world.unrelate(hub, Targets, t);
    });
    expect(visited).toEqual([t2, t1]);
  });

  test("a nested forEachSlot skips an entity the outer loop already destroyed", () => {
    const world = createWorld({ maxEntities: 4, components: [Pos] });
    const a = world.spawn();
    const b = world.spawn();
    world.add(a, Pos);
    world.add(b, Pos);
    const q = world.query(Pos);
    const inner: EntityId[] = [];
    q.each((id) => {
      if (id !== a) return;
      world.destroyImmediate(b);
      q.forEachSlot((_slot, innerId) => inner.push(innerId));
    });
    expect(inner).toEqual([a]);
  });

  test("a blueprint failing inside a destroy listener keeps the entity being destroyed guarded", () => {
    const Full = defineComponent("Full", { v: f32(0) }, { storage: "sparse", capacity: 1 });
    const world = createWorld({ maxEntities: 8, components: [Pos, Full] });
    const Loot = defineBlueprint("Loot", [entry(Pos), entry(Full)]);
    const owner = world.spawn();
    world.add(owner, Pos);
    const filler = world.spawn();
    world.add(filler, Full);
    world.onDestroy((w, id) => {
      if (id === owner) {
        expectEcsError(() => w.spawnBlueprint(Loot), "CAPACITY_EXCEEDED");
      } else if (id !== filler) {
        // Runs for the half-built entity, while the owner's teardown is paused.
        expect(w.destroyImmediate(owner)).toBe(false);
        expectEcsError(() => w.add(owner, Pos), "INVALID_OPERATION");
      }
    });

    world.destroyImmediate(owner);

    expect(world.aliveCount).toBe(1);
    expect(world.spawn()).not.toBe(world.spawn());
  });

  test("an init object whose getter calls the World is rejected and the add leaves no trace", () => {
    const Many = defineComponent("Many", { v: f32(0) }, { storage: "sparse", capacity: 4 });
    const world = createWorld({ maxEntities: 4, components: [Pos, Many] });
    const a = world.spawn();
    const b = world.spawn();
    world.add(a, Many, { v: 1 });
    const before = world.stateHash();
    const removesA = {
      get v(): number {
        world.remove(a, Many);
        return 2;
      },
    };
    const destroysB = {
      x: 4,
      get y(): number {
        world.destroyImmediate(b);
        return 2;
      },
    };

    expectEcsError(() => world.add(b, Many, removesA), "INVALID_OPERATION");
    expectEcsError(() => world.add(b, Pos, destroysB), "INVALID_OPERATION");

    expect(world.stateHash()).toBe(before);
    world.add(b, Many, { v: 2 });
    expect(world.getField(b, Many, "v")).toBe(2);
  });

  test("a patch object whose getter calls the World is rejected; fields before it stay written", () => {
    const world = createWorld({ maxEntities: 4, components: [Pos] });
    const e = world.spawn();
    world.add(e, Pos, { x: 1, y: 1 });
    const patch = {
      x: 4,
      get y(): number {
        world.destroyImmediate(e);
        return 2;
      },
    };

    expectEcsError(() => world.set(e, Pos, patch), "INVALID_OPERATION");

    expect(world.isAlive(e)).toBe(true);
    expect(world.get(e, Pos)).toEqual({ x: 4, y: 1 });
  });

  test("a dense mutate cursor stops writing once its entity loses the component", () => {
    const world = createWorld({ maxEntities: 4, components: [Pos] });
    const e = world.spawn();
    const empty = world.stateHash();
    world.add(e, Pos, { x: 1 });
    world.mutate(e, Pos, (pos) => {
      world.remove(e, Pos);
      pos.x = 7;
    });
    expect(world.stateHash()).toBe(empty);

    world.add(e, Pos, { x: 1 });
    world.mutate(e, Pos, (pos) => {
      world.destroyImmediate(e);
      const other = world.spawn();
      world.add(other, Pos, { x: 5 });
      pos.x = 123;
      expect(world.getField(other, Pos, "x")).toBe(5);
    });
  });

  test("restore() is rejected inside a relation visitor and swap() inside an event drain", () => {
    const ChildOf = defineRelation("ChildOf", { exclusive: true });
    const Links = defineRelation("Links", { exclusive: false, capacity: 4 });
    const Ping = defineEvent("Ping", () => ({ n: 0 }));
    const world = createWorld({ maxEntities: 4, relations: [ChildOf, Links], events: [Ping] });
    const snap = world.snapshot();
    const parent = world.spawn();
    const child = world.spawn();
    world.relate(child, ChildOf, parent);
    world.relate(child, Links, parent);
    const rejectRestore = (): void =>
      expectEcsError(() => world.restore(snap), "INVALID_OPERATION");
    let visits = 0;
    const visit = (): void => {
      visits++;
      rejectRestore();
    };
    world.eachSource(parent, ChildOf, visit);
    world.eachTarget(child, Links, visit);
    world.eachEdge(Links, visit);
    expect(visits).toBe(3);

    world.events.emit(Ping, (ev) => {
      ev.n = 1;
    });
    world.events.drain(Ping, () => {
      expectEcsError(() => world.events.swap(), "INVALID_OPERATION");
    });
  });

  test("an event without reset() never shows what an earlier event wrote", () => {
    const Hit = defineEvent("Hit", () => ({ damage: 0, tags: [] as string[] }));
    const world = createWorld({ maxEntities: 2, events: [Hit] });
    world.events.emit(Hit, (ev) => {
      ev.damage = 9;
      ev.tags.push("crit");
    });
    world.events.drain(Hit, () => {});
    world.events.emit(Hit, () => {});
    const seen: unknown[] = [];
    world.events.drain(Hit, (ev) => seen.push(ev.damage, ev.tags.length));
    expect(seen).toEqual([0, 0]);
  });

  test("snapshot() is rejected while events are undelivered", () => {
    const Ping = defineEvent("Ping", () => ({ n: 0 }));
    const world = createWorld({ maxEntities: 2, events: [Ping] });
    world.events.emit(Ping, () => {});
    expectEcsError(() => world.snapshot(), "INVALID_OPERATION");
    world.events.swap();
    expectEcsError(() => world.snapshot(), "INVALID_OPERATION");
    world.events.drainRead(Ping, () => {});
    expect(world.snapshot().byteLength).toBe(world.arenaByteLength);
  });

  test("a seek reference saved before each() cannot rebind the running loop's cursors", () => {
    const world = createWorld({ maxEntities: 4, components: [Pos] });
    for (const x of [1, 2]) world.add(world.spawn(), Pos, { x });
    const q = world.query(Pos);
    const savedSeek = q.seek.bind(q);
    const seen: number[] = [];
    q.each((_id, pos) => {
      expect(() => savedSeek(1)).toThrow(TypeError);
      seen.push(pos.x);
    });
    expect(seen).toEqual([1, 2]);
    savedSeek(1);
    expect(q.cursors[0].x).toBe(2);
  });

  test("a failing blueprint destroys its entity even if a listener had already queued it", () => {
    const Full = defineComponent("Full", { v: f32(0) }, { storage: "sparse", capacity: 1 });
    const world = createWorld({ maxEntities: 8, components: [Pos, Full] });
    const Loot = defineBlueprint("Loot", [entry(Pos), entry(Full)]);
    const owner = world.spawn();
    const bystander = world.spawn();
    const filler = world.spawn();
    world.add(filler, Full);
    let building = false;
    world.onAdd(Pos, (w, id) => {
      if (building) w.destroyImmediate(id);
    });
    world.onDestroy((w, id) => {
      if (id !== owner) return;
      w.destroyImmediate(bystander);
      building = true;
      w.spawnBlueprint(Loot);
    });

    expectEcsError(() => world.destroyImmediate(owner), "CAPACITY_EXCEEDED");

    // Owner and bystander keep the documented state after a throwing listener; Loot is gone.
    expect(world.aliveCount).toBe(3);
    expect(world.isPendingDestroy(owner)).toBe(true);
    expect(world.isPendingDestroy(bystander)).toBe(true);
    expect(world.stats().componentCounts.Pos).toBe(0);
  });

  test("a queued entity that a failing blueprint already destroyed is not destroyed twice", () => {
    const Full = defineComponent("Full", { v: f32(0) }, { storage: "sparse", capacity: 1 });
    const world = createWorld({ maxEntities: 8, components: [Pos, Full] });
    const Loot = defineBlueprint("Loot", [entry(Pos), entry(Full)]);
    const owner = world.spawn();
    const filler = world.spawn();
    world.add(filler, Full);
    let building = false;
    world.onAdd(Pos, (w, id) => {
      if (building) w.destroyImmediate(id);
    });
    world.onDestroy((w, id) => {
      if (id !== owner) return;
      building = true;
      expectEcsError(() => w.spawnBlueprint(Loot), "CAPACITY_EXCEEDED");
      building = false;
    });

    world.destroyImmediate(owner);

    expect(world.aliveCount).toBe(1);
    expect(world.spawn()).not.toBe(world.spawn());
    expect(world.aliveCount).toBe(3);
  });

  test("query.cursors cannot be used to swap the cursors each() passes", () => {
    const world = createWorld({ maxEntities: 2, components: [Pos] });
    const e = world.spawn();
    world.add(e, Pos, { x: 3 });
    const q = world.query(Pos);
    const cursors = q.cursors as unknown as unknown[];
    expect(() => {
      cursors[0] = { x: -1 };
    }).toThrow(TypeError);
    q.each((_id, pos) => expect(pos.x).toBe(3));
  });

  test("enumField and shortString round-trip across cursors, fixedArrays, binary resources, and snapshots", () => {
    const Route = defineComponent("Route", {
      screen: enumField(["lobby", "run", "results"], "lobby"),
      label: shortString(16, "main"),
      history: fixedArray(enumField(["lobby", "run", "results"]), 3),
      tags: fixedArray(shortString(8), 2),
    });
    const SparseRoute = defineComponent(
      "SparseRoute",
      { id: shortString(12, "none"), mode: enumField(["a", "b"]) },
      { storage: "sparse", capacity: 4 },
    );
    const GlobalRoute = defineBinaryResource("GlobalRoute", {
      active: enumField(["lobby", "run"], "lobby"),
      name: shortString(16, "boot"),
    });

    const world = createWorld({
      maxEntities: 8,
      components: [Route, SparseRoute],
      resources: [GlobalRoute],
    });
    const e1 = world.spawn();
    world.add(e1, Route, {
      screen: "run",
      label: "stage-1 🚀",
      history: ["lobby", "run", "results"],
      tags: ["alpha", "beta"],
    });
    world.add(e1, SparseRoute, { id: "sp-1", mode: "b" });

    expect(world.get(e1, Route)).toEqual({
      screen: "run",
      label: "stage-1 🚀",
      history: ["lobby", "run", "results"],
      tags: ["alpha", "beta"],
    });
    expect(world.getField(e1, Route, "screen")).toBe("run");
    expect(world.getField(e1, Route, "label")).toBe("stage-1 🚀");
    expect(world.getField(e1, SparseRoute, "id")).toBe("sp-1");

    const screenRef = world.field(Route, "screen");
    const labelRef = world.field(Route, "label");
    expect(screenRef.get(e1)).toBe("run");
    expect(labelRef.get(e1)).toBe("stage-1 🚀");

    const snap = world.snapshot();
    const hash = world.stateHash();

    // Overwrite with long then short strings to verify zero-padding canonicalization.
    world.mutate(e1, Route, (c) => {
      c.screen = "results";
      c.label = "abcdefghijklmno";
      c.history.set(1, "results");
      c.tags.fill("zz");
    });
    world.setField(e1, SparseRoute, "id", "changed");
    world.resource(GlobalRoute).name = "updated";
    expect(world.stateHash()).not.toBe(hash);

    world.restore(snap);
    expect(world.stateHash()).toBe(hash);
    expect(world.get(e1, Route)).toEqual({
      screen: "run",
      label: "stage-1 🚀",
      history: ["lobby", "run", "results"],
      tags: ["alpha", "beta"],
    });
    expect(world.get(e1, SparseRoute)).toEqual({ id: "sp-1", mode: "b" });
    expect(world.resource(GlobalRoute).name).toBe("boot");

    // Writing an invalid symbol or oversized UTF-8 string rejects without mutating Arena memory.
    expectEcsError(() => world.setField(e1, Route, "screen", "unknown" as never), "INVALID_CONFIG");
    expectEcsError(
      () => world.setField(e1, Route, "label", "12345678901234567"),
      "CAPACITY_EXCEEDED",
    );
    expect(world.stateHash()).toBe(hash);
  });

  test("world.observe provides typed cursors, immediate scan, and deterministic cleanup on remove/unsubscribe", () => {
    const EffectComp = defineComponent("EffectComp", { level: i32(1) });
    const ActiveTag = defineTag("ActiveTag");
    const world = createWorld({ maxEntities: 8, components: [EffectComp, ActiveTag] });

    const pre = world.spawn();
    world.add(pre, EffectComp, { level: 10 });

    const log: string[] = [];
    const unsubComp = world.observe(
      EffectComp,
      {
        onAdd: (_w, eid, data) => {
          log.push(`add:${eid}:lvl=${data.level}`);
          return () => log.push(`cleanup:${eid}`);
        },
        onRemove: (_w, eid, data) => {
          log.push(`remove:${eid}:lvl=${data.level}`);
        },
      },
      { immediate: true },
    );

    const added = world.spawn();
    world.add(added, EffectComp, { level: 25 });
    // Re-adding patches without re-firing onAdd
    world.add(added, EffectComp, { level: 30 });
    world.remove(pre, EffectComp);

    expect(log).toEqual([
      `add:${pre}:lvl=10`,
      `add:${added}:lvl=25`,
      `remove:${pre}:lvl=10`,
      `cleanup:${pre}`,
    ]);

    // Unsubscribe runs remaining entity cleanups in reverse registration order
    unsubComp();
    expect(log).toEqual([
      `add:${pre}:lvl=10`,
      `add:${added}:lvl=25`,
      `remove:${pre}:lvl=10`,
      `cleanup:${pre}`,
      `cleanup:${added}`,
    ]);

    // Tag observe also supports cleanup on destroy
    const tagLog: string[] = [];
    const unsubTag = world.observe(ActiveTag, {
      onAdd: (_w, eid) => {
        tagLog.push(`tag+:${eid}`);
        return () => tagLog.push(`tag-cleanup:${eid}`);
      },
      onRemove: (_w, eid) => tagLog.push(`tag-:${eid}`),
    });
    world.addTag(added, ActiveTag);
    world.destroyImmediate(added);
    unsubTag();
    expect(tagLog).toEqual([`tag+:${added}`, `tag-:${added}`, `tag-cleanup:${added}`]);
  });

  test("world.observe prevents duplicate cleanups on re-entrant mutations and reconciles across restore()", () => {
    const Badge = defineComponent("Badge", { count: i32(0) });
    const world = createWorld({ maxEntities: 16, components: [Badge] });

    // Case 1: immediate:true does not double-invoke onAdd for higher-slot entities spawned during scan
    const e1 = world.spawn();
    world.add(e1, Badge, { count: 1 });
    let addCalls = 0;
    let cleanupCalls = 0;
    const unsub1 = world.observe(
      Badge,
      {
        onAdd: (w, eid) => {
          addCalls++;
          if (eid === e1) {
            const e2 = w.spawn();
            w.add(e2, Badge, { count: 2 });
          }
          return () => {
            cleanupCalls++;
          };
        },
      },
      { immediate: true },
    );
    expect(addCalls).toBe(2);
    unsub1();
    expect(cleanupCalls).toBe(2);

    // Case 2: re-entrant remove / destroy / remove+add inside onAdd never leaks or overwrites cleanup
    const events: string[] = [];
    const eRem = world.spawn();
    const eDead = world.spawn();
    const eReadd = world.spawn();
    let readdTriggered = false;
    const unsub2 = world.observe(Badge, {
      onAdd: (w, eid, data) => {
        events.push(`add:${eid}:${data.count}`);
        if (eid === eRem) {
          w.remove(eid, Badge);
        } else if (eid === eDead) {
          w.destroyImmediate(eid);
        } else if (eid === eReadd && !readdTriggered) {
          readdTriggered = true;
          w.remove(eid, Badge);
          w.add(eid, Badge, { count: 99 });
          return () => events.push(`outer-cleanup:${eid}`);
        }
        return () =>
          events.push(`cleanup:${eid}:${readdTriggered && eid === eReadd ? "inner" : "normal"}`);
      },
      onRemove: (_w, eid, data) => {
        events.push(`remove:${eid}:${data.count}`);
      },
    });
    world.add(eRem, Badge, { count: 10 });
    world.add(eDead, Badge, { count: 20 });
    world.add(eReadd, Badge, { count: 30 });
    expect(events).toEqual([
      `add:${eRem}:10`,
      `remove:${eRem}:10`,
      `cleanup:${eRem}:normal`,
      `add:${eDead}:20`,
      `remove:${eDead}:20`,
      `cleanup:${eDead}:normal`,
      `add:${eReadd}:30`,
      `remove:${eReadd}:30`,
      `add:${eReadd}:99`,
      `outer-cleanup:${eReadd}`,
    ]);
    // Only the live eReadd inner cleanup remains on unsubscribe
    events.length = 0;
    unsub2();
    expect(events).toEqual([`cleanup:${eReadd}:inner`]);

    // Case 3: restore() reconciles cleanups for entities missing in snapshot without leaking on resimulate
    const snapBefore = world.snapshot();
    const rolledBackLog: string[] = [];
    const unsub3 = world.observe(Badge, {
      onAdd: (_w, eid, data) => {
        const count = data.count;
        rolledBackLog.push(`add:${eid}:${count}`);
        return () => rolledBackLog.push(`cleanup:${eid}:${count}`);
      },
    });
    const transient = world.spawn();
    world.add(transient, Badge, { count: 7 });
    expect(rolledBackLog).toEqual([`add:${transient}:7`]);

    world.restore(snapBefore);
    expect(rolledBackLog).toEqual([`add:${transient}:7`, `cleanup:${transient}:7`]);

    // Deterministic resimulation allocates the same EntityId and attaches cleanly once
    const respawned = world.spawn();
    expect(respawned).toBe(transient);
    world.add(respawned, Badge, { count: 8 });
    unsub3();
    expect(rolledBackLog).toEqual([
      `add:${transient}:7`,
      `cleanup:${transient}:7`,
      `add:${transient}:8`,
      `cleanup:${transient}:8`,
    ]);
  });

  test("SoATable.patchAt is atomic when patching invalid enumField or oversized shortString", () => {
    const Tagged = defineComponent("Tagged", {
      screen: enumField(["lobby", "run"], "lobby"),
      label: shortString(8, "init"),
      slots: fixedArray(shortString(6, "ok"), 2),
      score: i32(10),
    });
    const world = createWorld({ maxEntities: 4, components: [Tagged] });
    const e = world.spawn();
    world.add(e, Tagged, {
      screen: "lobby",
      label: "alpha",
      slots: ["one", "two"],
      score: 42,
    });
    const beforeHash = world.stateHash();

    expectEcsError(
      () =>
        world.set(e, Tagged, {
          screen: "run",
          score: 99,
          label: "way-too-long-string",
        }),
      "CAPACITY_EXCEEDED",
    );
    expect(world.stateHash()).toBe(beforeHash);
    expect(world.get(e, Tagged)).toEqual({
      screen: "lobby",
      label: "alpha",
      slots: ["one", "two"],
      score: 42,
    });

    expectEcsError(
      () =>
        world.add(e, Tagged, {
          label: "beta",
          slots: ["yes", "toolong"],
          screen: "bogus" as "lobby",
        }),
      "CAPACITY_EXCEEDED",
    );
    expect(world.stateHash()).toBe(beforeHash);

    expectEcsError(
      () =>
        world.set(e, Tagged, {
          label: "beta",
          screen: "bogus" as "lobby",
        }),
      "INVALID_CONFIG",
    );
    expect(world.stateHash()).toBe(beforeHash);
  });
});
