import { defineRawResource, type EntityId, type World } from "@takten/ecs";
import { logger, once } from "@takten/log";
import { detHypot } from "@takten/math";

import type { FlowAnswer, FlowGoal, FlowTarget, KeyedGoal, NavigationDevice } from "./contract";

const log = logger("navigation");

/** Most flow fields that a backend may have in use. */
export const MAX_FLOW_FIELDS = 64;
export function checkFlowFields(count: number): number {
  if (Number.isInteger(count) && count >= 1 && count <= MAX_FLOW_FIELDS) return count;
  throw new Error(
    `[navigation] maxFlowFields must be an integer from 1 to ${MAX_FLOW_FIELDS}, got ${count}`,
  );
}

const FLOATS = 3;
const WORDS = 5;
/** By field: x, y and radius as `f64`, then layers, nodes, the step of its last use (0: free) flags and floor as `u32`. */
export const NavFlowFields = defineRawResource(
  "NavFlowFields",
  MAX_FLOW_FIELDS * (8 * FLOATS + 4 * WORDS),
);
const WANTED = 1;
const WHOLE = 2;

/** A field for one goal serves another this far from it, as a part of the way that is left. */
export const FIELD_DRIFT = 0.2;

/** A goal that agents have in this step. */
interface SharedGoal extends KeyedGoal {
  key: string;
  /** Where the agents are that still have to walk, in (x, y, floor) triples. */
  readonly from: number[];
  /** Lowest id of its agents. */
  first: EntityId;
  /** Its agents use paths. */
  alone: boolean;
  /** Its own field, or -1. */
  field: number;
  /** The other fields for such bodies, and how far away their goals are; the closest first. */
  others: { readonly field: number; readonly moved: number }[];
}

/** A flow field in use. */
class Field implements KeyedGoal {
  key = "";
  x = 0;
  y = 0;
  floor = 0;
  radius = 0;
  layers = 0;
  /** How many of its nodes agents may know: the first ones around its goal. */
  nodes = 0;
  lastUsed = 0;
  /** Someone needs to know more. */
  wanted = false;
  /** Agents may know all of it. */
  whole = false;
  /** The same for this step: what they may know without making it spread, and how far it may spread. */
  known = 0;
  limit = 0;
  needed = 0;
  asked = false;
}

/**
 * Shares flow fields between the agents that go to the same place. A field spreads from its goal by a limited number of
 * nodes in a step, so an agent may have to wait until it gets there. How far it has got is in the Arena. Agents only know
 * that part, however much the backend keeps, so they decide the same with an empty cache.
 */
export class FlowFields {
  /** What this step has added: nodes and fields. */
  nodes = 0;
  started = 0;
  private readonly byX = new Map<number, SharedGoal[]>();
  private readonly goals: SharedGoal[] = [];
  private readonly fields: readonly Field[];
  private readonly own = new Set<number>();
  private readonly floats: Float64Array;
  private readonly words: Uint32Array;
  private step = 0;

  constructor(
    private readonly device: NavigationDevice,
    private readonly budget: number,
    private readonly world: World,
  ) {
    const { buffer, byteOffset } = world.rawResource(NavFlowFields);
    const floats = MAX_FLOW_FIELDS * FLOATS;
    this.floats = new Float64Array(buffer, byteOffset, floats);
    this.words = new Uint32Array(buffer, byteOffset + 8 * floats, MAX_FLOW_FIELDS * WORDS);
    this.fields = Array.from({ length: device.maxFlowFields }, () => new Field());
  }

  /** Starts a step. What is known of a field is lost when the map `changed`, unless the backend can bring it up to date. */
  begin(step: number, changed: "no" | "little" | "much"): void {
    const { floats, words } = this;
    this.step = step;
    this.nodes = 0;
    this.started = 0;
    this.byX.clear();
    this.goals.length = 0;
    const repairs = changed === "little" && this.device.growFlow !== undefined;
    this.fields.forEach((f, i) => {
      f.x = floats[FLOATS * i] as number;
      f.y = floats[FLOATS * i + 1] as number;
      f.radius = floats[FLOATS * i + 2] as number;
      f.layers = words[WORDS * i] as number;
      f.nodes = words[WORDS * i + 1] as number;
      f.lastUsed = words[WORDS * i + 2] as number;
      const flags = words[WORDS * i + 3] as number;
      f.floor = words[WORDS * i + 4] as number;
      f.wanted = (flags & WANTED) !== 0;
      f.whole = (flags & WHOLE) !== 0;
      if (changed !== "no" && !(repairs && f.whole)) {
        f.nodes = 0;
        f.whole = false;
      }
    });
  }

  add(agent: EntityId, walking: boolean, to: FlowGoal, x: number, y: number, floor: number): void {
    let goal = this.find(to);
    if (goal === undefined) {
      goal = {
        x: to.x,
        y: to.y,
        floor: to.floor,
        layers: to.layers,
        radius: to.radius,
        key: "",
        from: [],
        first: agent,
        alone: false,
        field: -1,
        others: [],
      };
      this.goals.push(goal);
      const column = this.byX.get(to.x);
      if (column === undefined) this.byX.set(to.x, [goal]);
      else column.push(goal);
    }
    if (agent < goal.first) goal.first = agent;
    if (walking) goal.from.push(x, y, floor);
  }

  /** The goal, unless its agents use paths. */
  goalOf(to: FlowGoal): FlowGoal | undefined {
    const goal = this.find(to);
    return goal?.alone === false ? goal : undefined;
  }

  private find({ x, y, floor, layers, radius }: FlowGoal): SharedGoal | undefined {
    const column = this.byX.get(x);
    return column?.find(
      (g) => g.y === y && g.floor === floor && g.layers === layers && g.radius === radius,
    );
  }

  /** After all agents were added: decides which goals get a field, and how far each may spread. */
  share(): void {
    const { device, fields, goals, own } = this;
    if (goals.length === 0) return;
    const chosen = this.choose();
    own.clear();
    fields.forEach((f, i) => {
      if (f.lastUsed === 0) return;
      const key = device.flowKey(f);
      // Nobody can stand at its goal any more.
      if (key === undefined) return void Object.assign(f, new Field());
      f.key = key;
      const same = chosen.get(key);
      if (same === undefined || (same[0] as SharedGoal).field >= 0) return;
      for (const goal of same) goal.field = i;
      own.add(i);
    });
    for (const same of chosen.values()) {
      const first = same[0] as SharedGoal;
      if (first.field >= 0) continue;
      const moved = this.othersOf(first)[0]?.moved ?? Infinity;
      if (!same.some((goal) => this.needsField(goal, moved))) continue;
      const i = this.oldest();
      const { x, y, floor, layers, radius, key } = first;
      const lastUsed = this.step;
      Object.assign(fields[i] as Field, new Field(), {
        x,
        y,
        floor,
        layers,
        radius,
        key,
        lastUsed,
      });
      own.add(i);
      this.started++;
      for (const goal of same) goal.field = i;
    }
    for (const goal of goals) if (!goal.alone) goal.others = this.othersOf(goal);

    for (const i of own) (fields[i] as Field).wanted ||= (fields[i] as Field).nodes === 0;
    if (device.growFlow !== undefined && !fields.some((f) => f.wanted)) {
      // Only a whole field can be brought up to date when the map changes.
      for (const i of own) (fields[i] as Field).wanted = !(fields[i] as Field).whole;
    }
    const wanted = fields.filter((f) => f.wanted).length;
    for (const f of fields) {
      f.asked = false;
      f.needed = f.nodes;
      f.known = f.whole ? Infinity : f.nodes;
      f.limit = f.wanted ? f.known + Math.ceil(this.budget / wanted) : f.known;
    }
  }

  /**
   * The goals that get fields, by key: all, or if there are more than `maxFlowFields`, those with the most walking agents, at
   * least two each. The choice depends on the agents alone.
   */
  private choose(): Map<string, SharedGoal[]> {
    const { device, goals } = this;
    const byKey = new Map<string, SharedGoal[]>();
    for (const goal of goals) {
      const key = device.flowKey(goal);
      goal.alone = key === undefined;
      if (key === undefined) continue;
      goal.key = key;
      const same = byKey.get(key);
      if (same === undefined) byKey.set(key, [goal]);
      else same.push(goal);
    }
    const ranked = [...byKey].map(([key, same]) => ({
      key,
      walking: same.reduce((sum, g) => sum + g.from.length / 3, 0),
      first: Math.min(...same.map((g) => g.first)),
    }));
    // Also decides who gets a free field first.
    ranked.sort((a, b) => b.walking - a.walking || a.first - b.first);
    const max = device.maxFlowFields;
    const chosen = new Map<string, SharedGoal[]>();
    ranked.forEach(({ key, walking }, i) => {
      const same = byKey.get(key) as SharedGoal[];
      // For a single agent, a path is cheaper than a field.
      if (ranked.length <= max || (i < max && walking > 1)) chosen.set(key, same);
      else for (const goal of same) goal.alone = true;
    });
    if (ranked.length > max && once(log, "flow-goals")) {
      log.warn(
        "Agents in flow mode have {goals} goals at once, but maxFlowFields is {max}: the agents of the goals with the fewest use paths",
        { goals: ranked.length, max },
      );
    }
    return chosen;
  }

  /** Whether an agent is too close for a field with a goal that far away, and does not see its own goal either. */
  private needsField(goal: SharedGoal, moved: number): boolean {
    const { x, y, from } = goal;
    for (let i = 0; i < from.length; i += 3) {
      const ax = from[i] as number;
      const ay = from[i + 1] as number;
      const distance = detHypot(x - ax, y - ay);
      if (moved <= FIELD_DRIFT * distance) continue;
      if (!this.seesStraight(ax, ay, from[i + 2]!, goal)) return true;
    }
    return false;
  }

  /** Whether nothing is in the way to a goal, and nothing is shorter than a straight line over normal ground. */
  seesStraight(x: number, y: number, floor: number, goal: FlowGoal): boolean {
    if (floor !== goal.floor) return false;
    const distance = detHypot(goal.x - x, goal.y - y);
    const cost = this.device.trace(x, y, goal.x, goal.y, goal.layers, goal.radius, floor);
    return cost <= distance * (1 + 1e-9);
  }

  private othersOf(goal: SharedGoal): SharedGoal["others"] {
    const others: SharedGoal["others"] = [];
    this.fields.forEach((f, field) => {
      if (f.lastUsed === 0 || field === goal.field) return;
      if (f.floor !== goal.floor || f.layers !== goal.layers || f.radius !== goal.radius) return;
      others.push({ field, moved: detHypot(f.x - goal.x, f.y - goal.y) });
    });
    return others.sort((a, b) => a.moved - b.moved || a.field - b.field);
  }

  /** Of those that are not for a goal of this step, the one that was not used for the longest time. */
  private oldest(): number {
    const { fields, own } = this;
    let best = -1;
    fields.forEach((f, i) => {
      if (own.has(i)) return;
      if (best < 0 || f.lastUsed < (fields[best] as Field).lastUsed) best = i;
    });
    return best;
  }

  /**
   * Where an agent walks next, by the field of its goal or one for a place close to it: returns where that field leads. Null
   * when there is no way, undefined when what is known does not tell. With `spreads`, it makes a field spread for it.
   */
  next(
    to: FlowGoal,
    x: number,
    y: number,
    floor: number,
    spreads: boolean,
    out: FlowTarget,
  ): FlowGoal | null | undefined {
    const goal = to as SharedGoal;
    const near = FIELD_DRIFT * detHypot(goal.x - x, goal.y - y);
    const others = goal.others.filter((o) => o.moved <= near);
    if (spreads) {
      // The one that is the farthest already: that of a goal that moves is soon replaced.
      let field = goal.field;
      for (const o of others) {
        const most = field < 0 ? -1 : (this.fields[field] as Field).nodes;
        if ((this.fields[o.field] as Field).nodes > most) field = o.field;
      }
      if (field < 0) return undefined;
      const at = field === goal.field ? goal : (this.fields[field] as Field);
      const answer = this.ask(field, at, x, y, floor, true, out);
      // One for another goal does not tell that there is no way to this one.
      return answer ? at : field === goal.field ? answer : undefined;
    }
    if (goal.field >= 0) {
      const answer = this.ask(goal.field, goal, x, y, floor, false, out);
      if (answer !== undefined) return answer && goal;
    }
    for (const other of others) {
      const at = this.fields[other.field] as Field;
      // If it knows no way, there may still be one to the goal itself.
      if (this.ask(other.field, at, x, y, floor, false, out)) return at;
    }
    return undefined;
  }

  private ask(
    field: number,
    to: KeyedGoal,
    x: number,
    y: number,
    floor: number,
    spreads: boolean,
    out: FlowTarget,
  ): FlowAnswer {
    const f = this.fields[field] as Field;
    if (!spreads && f.known === 0) return undefined;
    const answer = this.device.flowTarget(x, y, to, spreads ? f.limit : f.known, out, floor);
    if (answer !== undefined || spreads) f.lastUsed = this.step;
    if (answer === undefined) {
      if (spreads) f.asked = true;
      return undefined;
    }
    if (f.whole) return answer;
    f.needed = Math.max(f.needed, out.nodes);
    if (out.whole) f.whole = true;
    return answer;
  }

  /** Remembers how far every field has got. */
  end(): void {
    const { device, fields, floats, words, own } = this;
    fields.forEach((f, i) => {
      const before = f.nodes;
      if (this.goals.length > 0 && f.known < Infinity) {
        f.wanted = f.asked;
        f.nodes = f.asked ? f.limit : f.needed;
        if (device.growFlow !== undefined && own.has(i) && f.limit > f.nodes) {
          f.nodes = device.growFlow(f, f.limit);
          f.whole = f.nodes < f.limit;
        }
      }
      this.nodes += Math.max(f.nodes - before, 0);
      this.world.markMutated();
      floats.set([f.x, f.y, f.radius], FLOATS * i);
      const flags = (f.wanted ? WANTED : 0) + (f.whole ? WHOLE : 0);
      words.set([f.layers, f.nodes, f.lastUsed, flags, f.floor], WORDS * i);
    });
  }
}
