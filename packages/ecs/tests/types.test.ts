import { describe, expect, test } from "bun:test";
import {
  Read,
  With,
  Without,
  Write,
  createWorld,
  defineBinaryResource,
  defineComponent,
  defineQuery,
  defineRelation,
  defineTag,
  eid,
  enumField,
  f32,
  f64,
  fixedArray,
  i16,
  shortString,
  u8,
  bool,
  type DenseIndex,
  type EntityId,
  type SlotIndex,
} from "../src/index";

type AssertEqual<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

function assertType<_T extends true>(): void {}
function sink(..._values: readonly unknown[]): void {}

type ModeCode = 0 | 1 | 2;

const Position = defineComponent("Position", {
  x: f32(0),
  y: f32(0),
});

const Velocity = defineComponent("Velocity", {
  vx: f32(0),
  vy: f32(0),
});

const Inventory = defineComponent(
  "Inventory",
  {
    hp: i16(100),
    active: bool(true),
    owner: eid(),
    mode: u8<ModeCode>(0),
    weights: fixedArray(f64(1), 4),
    targets: fixedArray(eid(), 3),
    masks: fixedArray(bool(false), 2),
  },
  { storage: "sparse", capacity: 32 },
);

const EnemyTag = defineTag("Enemy");
const FrozenTag = defineTag("Frozen");
const ChildOf = defineRelation("ChildOf", { exclusive: true, onDeleteTarget: "cascade" });
const LinkedTo = defineRelation("LinkedTo", { exclusive: false, capacity: 64 });
const SimClock = defineBinaryResource("SimClock", {
  dt: f32(1 / 60),
  samples: fixedArray(f64(0), 4),
});

const ScreenState = defineComponent("ScreenState", {
  screen: enumField(["lobby", "run", "results"], "lobby"),
  route: shortString(24, "home"),
});

/**
 * Pure compile-time verification function (checked by `tsc -p packages/ecs/tsconfig.json --noEmit`).
 * Never invoked at runtime because negative assertions intentionally violate runtime invariants.
 */
export function _compileTimeTypeChecks(): void {
  const world = createWorld({
    maxEntities: 64,
    components: [Position, Velocity, Inventory, EnemyTag, FrozenTag],
    relations: [ChildOf, LinkedTo],
    resources: [SimClock],
  });

  // world.field(): the value type follows the field, and only scalar fields can be bound.
  const hpRef = world.field(Inventory, "hp");
  const activeRef = world.field(Inventory, "active");
  const modeRef = world.field(Inventory, "mode");
  assertType<AssertEqual<ReturnType<typeof hpRef.get>, number>>();
  assertType<AssertEqual<ReturnType<typeof activeRef.get>, boolean>>();
  assertType<AssertEqual<ReturnType<typeof modeRef.get>, ModeCode>>();
  // @ts-expect-error a fixedArray field cannot be bound as a scalar field
  world.field(Inventory, "weights");
  // @ts-expect-error unknown field name
  world.field(Inventory, "nope");

  const entity = world.spawn();
  const slot = world.slotOf(entity);
  const dense = 0 as DenseIndex;

  // ---- 1. Branded handle isolation: EntityId / SlotIndex / DenseIndex / number ----
  // @ts-expect-error raw number is not assignable to EntityId
  const badEidFromNum: EntityId = 1;
  // @ts-expect-error raw number is not assignable to SlotIndex
  const badSlotFromNum: SlotIndex = 1;
  // @ts-expect-error raw number is not assignable to DenseIndex
  const badDenseFromNum: DenseIndex = 0;
  // @ts-expect-error SlotIndex is not assignable to EntityId
  const badEidFromSlot: EntityId = slot;
  // @ts-expect-error EntityId is not assignable to SlotIndex
  const badSlotFromEid: SlotIndex = entity;
  // @ts-expect-error DenseIndex is not assignable to SlotIndex
  const badSlotFromDense: SlotIndex = dense;
  // @ts-expect-error SlotIndex is not assignable to DenseIndex
  const badDenseFromSlot: DenseIndex = slot;
  // @ts-expect-error DenseIndex is not assignable to EntityId
  const badEidFromDense: EntityId = dense;
  // @ts-expect-error EntityId is not assignable to DenseIndex
  const badDenseFromEid: DenseIndex = entity;

  // @ts-expect-error world.isAlive rejects raw number
  world.isAlive(42);
  // @ts-expect-error world.isAlive rejects SlotIndex
  world.isAlive(slot);
  // @ts-expect-error world.entityAtSlot rejects EntityId
  world.entityAtSlot(entity);
  // @ts-expect-error world.entityAtSlot rejects raw number
  world.entityAtSlot(1);

  sink(
    badEidFromNum,
    badSlotFromNum,
    badDenseFromNum,
    badEidFromSlot,
    badSlotFromEid,
    badSlotFromDense,
    badDenseFromSlot,
    badEidFromDense,
    badDenseFromEid,
  );

  // ---- 2. Read(C) cursor immutability & Writable cursor exactness (zero `!`) ----
  const moveQ = world.query(
    Position,
    Read(Velocity),
    Read(Inventory),
    With(EnemyTag),
    Without(FrozenTag),
  );
  moveQ.each((e, pos, vel, inv) => {
    assertType<AssertEqual<typeof e, EntityId>>();
    assertType<AssertEqual<typeof pos.x, number>>();
    assertType<AssertEqual<typeof vel.vx, number>>();
    assertType<AssertEqual<typeof inv.hp, number>>();
    assertType<AssertEqual<typeof inv.active, boolean>>();
    assertType<AssertEqual<typeof inv.owner, EntityId>>();
    assertType<AssertEqual<typeof inv.mode, ModeCode>>();

    // Writable scalar works with zero `!` under noUncheckedIndexedAccess
    pos.x += vel.vx * 0.016;

    // @ts-expect-error Read(Velocity) scalar field is readonly
    vel.vx = 10;

    // ReadonlyFixedArrayView returns exact non-undefined element types and forbids mutation
    const w0 = inv.weights.get(0);
    const t0 = inv.targets.get(0);
    const m0 = inv.masks.get(0);
    assertType<AssertEqual<typeof w0, number>>();
    assertType<AssertEqual<typeof t0, EntityId>>();
    assertType<AssertEqual<typeof m0, boolean>>();
    sink(w0, t0, m0);

    // @ts-expect-error ReadonlyFixedArrayView has no set() method
    inv.weights.set(0, 2);
    // @ts-expect-error ReadonlyFixedArrayView has no fill() method
    inv.weights.fill(0);
  });

  // Writable FixedArrayView and narrow union field checking
  const invWriteQ = world.query(Write(Inventory));
  invWriteQ.each((_e, inv) => {
    inv.mode = 2;
    const prev = inv.weights.get(0);
    assertType<AssertEqual<typeof prev, number>>();
    inv.weights.set(0, prev + 1);
    inv.targets.set(0, entity);
    inv.masks.fill(true);

    // @ts-expect-error value 99 is not assignable to ModeCode (0 | 1 | 2)
    inv.mode = 99;
    // @ts-expect-error raw number is not assignable to EntityId fixedArray element
    inv.targets.set(0, 123);
    // @ts-expect-error FixedArrayView property reference itself is readonly on Cursor
    inv.weights = inv.targets as never;
  });

  world.read(entity, Velocity, (vel) => {
    // @ts-expect-error world.read exposes ReadonlyCursor
    vel.vy = 1;
  });

  // ---- 3. Query compile-time duplicate & conflict interception ----
  // @ts-expect-error duplicate component in world.query
  world.query(Position, Position);
  // @ts-expect-error duplicate component across bare and Read()
  world.query(Position, Read(Position));
  // @ts-expect-error duplicate component across bare and Write()
  world.query(Position, Write(Position));
  // @ts-expect-error duplicate component across bare and With()
  world.query(Position, With(Position));
  // @ts-expect-error conflicting component with Without()
  world.query(Position, Without(Position));
  // @ts-expect-error conflicting Read() and Without()
  world.query(Read(Velocity), Without(Velocity));
  // @ts-expect-error conflicting With() and Without() on tag
  world.query(With(EnemyTag), Without(EnemyTag));
  // @ts-expect-error duplicate component in defineQuery
  defineQuery(Position, Position);
  // @ts-expect-error conflicting component in defineQuery
  defineQuery(Position, Without(Position));
  // @ts-expect-error Read() only accepts data components, not TagDef
  Read(EnemyTag);
  // @ts-expect-error Write() only accepts data components, not TagDef
  Write(EnemyTag);

  // ---- 4. world.col / stride / getField / setField / NoInfer schema defaults ----
  const px = world.col(Position, "x");
  const weightsCol = world.col(Inventory, "weights");
  const ownerCol = world.col(Inventory, "owner");
  const activeCol = world.col(Inventory, "active");
  const hpCol = world.col(Inventory, "hp");
  assertType<AssertEqual<typeof px, Float32Array>>();
  assertType<AssertEqual<typeof weightsCol, Float64Array>>();
  assertType<AssertEqual<typeof ownerCol, Uint32Array>>();
  assertType<AssertEqual<typeof activeCol, Uint8Array>>();
  assertType<AssertEqual<typeof hpCol, Int16Array>>();
  sink(px, weightsCol, ownerCol, activeCol, hpCol);

  // @ts-expect-error nonexistent field name rejected by world.col
  world.col(Position, "nonexistent");
  // @ts-expect-error nonexistent field name rejected by world.stride
  world.stride(Position, "nonexistent");
  // @ts-expect-error getField only accepts scalar fields, not fixedArray
  world.getField(entity, Inventory, "weights");
  // @ts-expect-error setField rejects wrong scalar type
  world.setField(entity, Position, "x", "not-a-number");
  // @ts-expect-error setField rejects raw number for eid field
  world.setField(entity, Inventory, "owner", 123);
  // @ts-expect-error ComponentInit rejects wrong field type
  world.add(entity, Position, { x: "bad" });
  // @ts-expect-error NoInfer rejects default value outside narrow literal union
  u8<ModeCode>(99);

  // Exact scalar & snapshot return types (no undefined)
  const ownerVal = world.getField(entity, Inventory, "owner");
  const snap = world.get(entity, Inventory);
  assertType<AssertEqual<typeof ownerVal, EntityId>>();
  assertType<AssertEqual<typeof snap.weights, number[]>>();
  assertType<AssertEqual<typeof snap.targets, EntityId[]>>();
  assertType<AssertEqual<typeof snap.masks, boolean[]>>();
  assertType<AssertEqual<typeof snap.mode, ModeCode>>();

  // BinaryResource cursor exact types
  const clock = world.resource(SimClock);
  const sample0 = clock.samples.get(0);
  assertType<AssertEqual<typeof clock.dt, number>>();
  assertType<AssertEqual<typeof sample0, number>>();
  sink(ownerVal, snap, sample0);

  // ---- 5. Exclusive vs Multi relation compile-time isolation ----
  const target = world.getTarget(entity, ChildOf);
  assertType<AssertEqual<typeof target, EntityId>>();
  sink(target);

  // @ts-expect-error getTarget rejects MultiRelationDef
  world.getTarget(entity, LinkedTo);
  // @ts-expect-error getDepth rejects MultiRelationDef
  world.getDepth(entity, LinkedTo);
  // @ts-expect-error eachTarget rejects ExclusiveRelationDef
  world.eachTarget(entity, ChildOf, () => {});
  // @ts-expect-error eachEdge rejects ExclusiveRelationDef
  world.eachEdge(ChildOf, () => {});
  // @ts-expect-error unrelate on MultiRelationDef requires target EntityId
  world.unrelate(entity, LinkedTo);
  // @ts-expect-error unrelate on ExclusiveRelationDef does not accept target EntityId
  world.unrelate(entity, ChildOf, entity);
  // @ts-expect-error commands.unrelate on MultiRelationDef requires target EntityId
  world.commands.unrelate(entity, LinkedTo);
  // @ts-expect-error commands.unrelate on ExclusiveRelationDef does not accept target EntityId
  world.commands.unrelate(entity, ChildOf, entity);
  // @ts-expect-error acyclic only exists on exclusive relations
  defineRelation("BadMulti", { exclusive: false, capacity: 4, acyclic: true });

  // ---- 6. query.cursors / seek() carry the same cursor types as each() ----
  const [seekPos, seekVel, seekInv] = moveQ.cursors;
  const sought = moveQ.seek(0);
  assertType<AssertEqual<typeof sought, EntityId>>();
  assertType<AssertEqual<typeof seekPos.x, number>>();
  assertType<AssertEqual<typeof seekInv.mode, ModeCode>>();
  seekPos.x = 1;
  // @ts-expect-error Read(Velocity) cursor from query.cursors is readonly
  seekVel.vx = 1;
  // @ts-expect-error cursors has one entry per data term (With/Without add none)
  sink(moveQ.cursors[3]);

  // ---- 7. Callbacks that own a cursor or a loop must be synchronous ----
  // @ts-expect-error an async each() callback would use its cursors after the loop moved on
  moveQ.each(async () => {});
  // @ts-expect-error async eachWithIndex() callback
  moveQ.eachWithIndex(async () => {});
  // @ts-expect-error async forEachSlot() callback
  moveQ.forEachSlot(async () => {});
  // @ts-expect-error an async mutate() callback would write through a released cursor
  world.mutate(entity, Position, async () => {});
  // @ts-expect-error async read() callback
  world.read(entity, Position, async () => {});
  const doubled = world.read(entity, Position, (pos) => pos.x * 2);
  assertType<AssertEqual<typeof doubled, number>>();

  // ---- 8. enumField, shortString, and world.observe exact types ----
  const screenWorld = createWorld({ maxEntities: 8, components: [ScreenState, EnemyTag] });
  const screenEnt = screenWorld.spawn();
  screenWorld.add(screenEnt, ScreenState, { screen: "run", route: "level-1" });
  const screenRef = screenWorld.field(ScreenState, "screen");
  const routeRef = screenWorld.field(ScreenState, "route");
  assertType<AssertEqual<ReturnType<typeof screenRef.get>, "lobby" | "run" | "results">>();
  assertType<AssertEqual<ReturnType<typeof routeRef.get>, string>>();
  // @ts-expect-error invalid symbol literal rejected at compile time
  screenWorld.setField(screenEnt, ScreenState, "screen", "unknown");
  // @ts-expect-error invalid symbol literal in add()
  screenWorld.add(screenEnt, ScreenState, { screen: "bad" });
  // @ts-expect-error shortString rejects non-string
  screenWorld.setField(screenEnt, ScreenState, "route", 123);

  const stopObserve = screenWorld.observe(ScreenState, {
    onAdd: (_w, _eid, data) => {
      assertType<AssertEqual<typeof data.screen, "lobby" | "run" | "results">>();
      assertType<AssertEqual<typeof data.route, string>>();
      // @ts-expect-error readonly cursor inside observe
      data.route = "x";
    },
  });
  stopObserve();
}

describe("Compile-time type safety suite", () => {
  test("type-level verification module is well-formed and cursor inference works at runtime", () => {
    expect(typeof _compileTimeTypeChecks).toBe("function");

    const world = createWorld({
      maxEntities: 8,
      components: [Position, Velocity, Inventory, EnemyTag],
      resources: [SimClock],
    });
    const e = world.spawn();
    world.add(e, Position, { x: 2, y: 3 });
    world.add(e, Velocity, { vx: 10, vy: -5 });
    world.add(e, Inventory, { owner: e, mode: 1, weights: [2, 4, 6, 8] });
    world.addTag(e, EnemyTag);

    const q = world.query(Position, Read(Velocity), Read(Inventory), With(EnemyTag));
    q.each((eidVal, pos, vel, inv) => {
      pos.x += vel.vx;
      pos.y += vel.vy;
      expect(eidVal).toBe(e);
      expect(inv.owner).toBe(e);
      expect(inv.weights.get(2)).toBe(6);
    });
    expect(world.get(e, Position)).toEqual({ x: 12, y: -2 });
  });
});
