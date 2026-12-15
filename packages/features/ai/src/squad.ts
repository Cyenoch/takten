import {
  defineComponent,
  eid,
  entitySlot,
  f64,
  fixedArray,
  NULL_ENTITY,
  u16,
  u32,
  u8,
  type EntityId,
  type World,
} from "@takten/ecs";
import type { App } from "@takten/core";

import { AiAgent, MAX_BOARD } from "./components";

export const TURNS = ["melee", "ranged"] as const;
/** Kinds of attacks that a squad limits separately. */
export type TurnKind = (typeof TURNS)[number];

/** Agents that share a limit on attacks. It may be the target itself: everybody who attacks this one. */
export const Squad = defineComponent(
  "Squad",
  {
    /** How many members may have a turn at once. */
    melee: u8(1),
    ranged: u8(1),
    /** Steps from one turn given to the next. */
    interval: u16(0),
    /** A turn ends after this many steps, whatever its holder is doing. */
    limit: u16(300),
    /** Step from which the next turn may be given. Written by the engine. */
    nextTurn: u32(0),
    /** What the members know together, and which `SquadBoard` that is. 0 = nobody has asked yet. */
    boardId: u32(0),
    board: fixedArray(f64(0), MAX_BOARD),
  },
  { storage: "sparse", capacity: 64 },
);

/** Set `squad`; the engine writes the rest. What a member holds is here, so nothing is left over when it dies. */
export const SquadMember = defineComponent(
  "SquadMember",
  {
    squad: eid(),
    /** Index in `TURNS` + 1 of the turn it has, and the step in which that is over. 0 = none. */
    turn: u8(0),
    turnEnd: u32(0),
    /** The same for the turn it asks for, since when, and the last step in which that counts. */
    asks: u8(0),
    askedAt: u32(0),
    askEnd: u32(0),
    priority: f64(0),
    /** Whom it surrounds, and its place relative to that. */
    around: eid(),
    placeX: f64(0),
    placeY: f64(0),
  },
  { storage: "sparse", capacity: 1024 },
);

/** Makes an agent think in this step, or in the next one if agents have already thought. E.g. when it was hit. */
export function wake(world: World, entity: EntityId): void {
  world.setField(entity, AiAgent, "wake", true);
}

/**
 * Whether an agent may do, or go on with, what needs a turn; asks for one otherwise. Without a squad there is no limit.
 * @internal
 */
export function takeTurn(
  world: World,
  entity: EntityId,
  kind: TurnKind,
  priority: number,
  isRunning: boolean,
  step: number,
): boolean {
  const squad = squadOf(world, entity);
  if (squad === undefined) return true;
  const wanted = TURNS.indexOf(kind) + 1;
  const askEnd = step + Math.max(1, world.getField(entity, AiAgent, "every"));
  let allowed = false;
  world.mutate(entity, SquadMember, (m) => {
    if (m.turn === wanted && step < m.turnEnd) {
      if (!isRunning) m.turnEnd = step + world.getField(squad, Squad, "limit");
      allowed = true;
      return;
    }
    if (m.turn === wanted) m.turn = 0;
    // One that ran out goes to the end of the queue.
    if (isRunning) return;
    // One turn at a time: of several `turn` nodes in a thought, the first with the highest priority.
    if (m.asks !== 0 && m.askEnd === askEnd && priority <= m.priority) return;
    if (m.asks !== wanted || step > m.askEnd) m.askedAt = step;
    m.asks = wanted;
    m.askEnd = askEnd;
    m.priority = priority;
  });
  return allowed;
}

/** The squad of an agent, if there is one. @internal */
export function squadOf(world: World, entity: EntityId): EntityId | undefined {
  if (!world.has(entity, SquadMember)) return undefined;
  const squad = world.getField(entity, SquadMember, "squad");
  return squad !== NULL_ENTITY && world.isActive(squad) && world.has(squad, Squad)
    ? squad
    : undefined;
}

/** @internal */
export function endTurn(world: World, entity: EntityId): void {
  if (world.has(entity, SquadMember)) world.setField(entity, SquadMember, "turn", 0);
}

/**
 * Gives out turns after all agents have thought: by priority, then to who has waited longest. The winner thinks in the
 * next step and has to start then. @internal
 */
export function createTurns(app: App): () => void {
  const { world } = app;
  const query = world.query(SquadMember);
  const [member] = query.cursors;
  const field = {
    wake: world.field(AiAgent, "wake"),
    melee: world.field(Squad, "melee"),
    ranged: world.field(Squad, "ranged"),
    interval: world.field(Squad, "interval"),
    nextTurn: world.field(Squad, "nextTurn"),
    turn: world.field(SquadMember, "turn"),
    turnEnd: world.field(SquadMember, "turnEnd"),
    asks: world.field(SquadMember, "asks"),
    askedAt: world.field(SquadMember, "askedAt"),
    priority: world.field(SquadMember, "priority"),
    squad: world.field(SquadMember, "squad"),
  };
  /** Turns in use by squad and kind. */
  const used = new Map<number, number>();
  const keyOf = (squad: EntityId, turn: number) => squad * 2 + turn - 1;
  const asking: EntityId[] = [];
  const order = (a: EntityId, b: EntityId) =>
    field.priority.get(b) - field.priority.get(a) ||
    field.askedAt.get(a) - field.askedAt.get(b) ||
    entitySlot(a) - entitySlot(b);

  return () => {
    const step = app.stepIndex;
    used.clear();
    asking.length = 0;
    for (let i = 0, n = query.count(); i < n; i++) {
      const entity = query.seek(i);
      // Who still thinks has stopped by now.
      if (member.turn !== 0 && step >= member.turnEnd) member.turn = 0;
      if (member.turn !== 0) {
        const key = keyOf(member.squad, member.turn);
        used.set(key, (used.get(key) ?? 0) + 1);
        // It must stop in time, also when it would not think in that step.
        if (member.turnEnd === step + 1 && field.wake.has(entity)) field.wake.set(entity, true);
      } else if (member.asks !== 0 && step <= member.askEnd) asking.push(entity);
    }
    if (asking.length === 0) return;
    asking.sort(order);
    for (const entity of asking) {
      const squad = field.squad.get(entity);
      if (!field.melee.has(squad) || step < field.nextTurn.get(squad)) continue;
      const turn = field.asks.get(entity);
      const key = keyOf(squad, turn);
      const inUse = used.get(key) ?? 0;
      if (inUse >= (TURNS[turn - 1] === "melee" ? field.melee : field.ranged).get(squad)) continue;
      used.set(key, inUse + 1);
      field.nextTurn.set(squad, step + field.interval.get(squad));
      field.turn.set(entity, turn);
      field.turnEnd.set(entity, step + 2);
      field.asks.set(entity, 0);
      if (field.wake.has(entity)) field.wake.set(entity, true);
    }
  };
}
