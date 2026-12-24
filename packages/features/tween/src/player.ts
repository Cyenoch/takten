import { NULL_ENTITY, defineQuery, isNullEntity, type EntityId, type World } from "@takten/ecs";
import { angleDelta, v2 } from "@takten/math";

import {
  MIX_ANGLE,
  MIX_COLOR,
  NO_OUTPUT,
  SEQUENCE,
  Tween,
  TweenFinished,
  TweenGroup,
  TweenIn,
  TweenLooped,
} from "./components";
import { type EaseFn } from "./easing";
import { Tweens } from "./layer";
import { TweenEaseRegistry, type TweenOutput, type TweenOutputs } from "./outputs";
import { isSpringAtRest, springStep, type SpringState } from "./spring";

export { Tweens };

/** Returned by `advance` while a timeline is still running. */
const RUNNING = -1;
/** Steps this close to a whole number count as whole, so fractional speeds do not end a step late. */
const SNAP = 1e-6;

function fieldKey(target: EntityId, output: number): number {
  return target * 0x10000 + output;
}

/** Mixes packed colours byte by byte. */
export function mixColor(from: number, to: number, t: number): number {
  let out = 0;
  for (let shift = 0; shift < 32; shift += 8) {
    const a = (from >>> shift) & 0xff;
    const b = (to >>> shift) & 0xff;
    const byte = v2.clamp(Math.floor(v2.lerpScalar(a, b, t) + 0.5), 0, 0xff);
    out |= byte << shift;
  }
  return out >>> 0;
}

/**
 * Plays timelines. Only the outermost ones are advanced by the plugin; a group hands its time on to its members
 * and takes back what they did not use, so nothing is lost at member and loop boundaries at any speed.
 * All state is in the components.
 */
export class TweenPlayer {
  private readonly columns;
  private readonly group;
  /** Members of the groups being advanced, as a stack. */
  private readonly members: EntityId[] = [];
  /** Everything written since `forgetWrites`, by target and output: `order` of the newest timeline that did. */
  private readonly writes = new Map<number, number>();
  /** `order` of the timeline that is being advanced; -1 for none. */
  private playing = -1;
  /** What actions have restarted while a timeline is being advanced. */
  private readonly restarted = new Set<EntityId>();
  /** Every tween by target and output, as chains: built when a tween first starts moving in a step. */
  private readonly byField = { current: false, first: new Map<number, number>() };
  private readonly tweens: EntityId[] = [];
  private readonly nextOnField: number[] = [];
  private readonly allTweens;
  private readonly occupiedTweens;
  private readonly occupiedGroups;
  private readonly pushMember = (m: EntityId) => void this.members.push(m);
  private readonly springScratch: SpringState = { value: 0, velocity: 0 };
  private readonly springOptsScratch: { frequency: number; damping: number } = {
    frequency: 0,
    damping: 0,
  };

  constructor(
    private readonly world: World,
    readonly outputs: TweenOutputs,
    readonly easings: TweenEaseRegistry = new TweenEaseRegistry(),
    private readonly stepDt = 1 / 60,
    readonly tweenCapacity = Tween.capacity,
    readonly groupCapacity = TweenGroup.capacity,
  ) {
    this.columns = world.columns(Tween);
    this.allTweens = world.query(Tween);
    this.occupiedTweens = world.bindQuery(defineQuery(Tween), { includePendingDestroy: true });
    this.occupiedGroups = world.bindQuery(defineQuery(TweenGroup), { includePendingDestroy: true });
    this.group = {
      mode: world.field(TweenGroup, "mode"),
      paused: world.field(TweenGroup, "paused"),
      done: world.field(TweenGroup, "done"),
      order: world.field(TweenGroup, "order"),
      owner: world.field(TweenGroup, "owner"),
      speed: world.field(TweenGroup, "speed"),
      repeat: world.field(TweenGroup, "repeat"),
      round: world.field(TweenGroup, "round"),
      delay: world.field(TweenGroup, "delay"),
      wait: world.field(TweenGroup, "wait"),
      stagger: world.field(TweenGroup, "stagger"),
      slot: world.field(TweenGroup, "slot"),
      elapsed: world.field(TweenGroup, "elapsed"),
    };
  }

  /** Preflights occupied sparse tween/group rows (including pending-destroy) and world entity capacity before spawning. */
  assertCapacity(tweensNeeded: number, groupsNeeded: number): void {
    if (tweensNeeded > 0 && this.occupiedTweens.count() + tweensNeeded > this.tweenCapacity) {
      throw new Error(
        `Sparse component "Tween" capacity (${this.tweenCapacity}) exceeded; raise capacity.tweens of the tween plugin`,
      );
    }
    if (groupsNeeded > 0 && this.occupiedGroups.count() + groupsNeeded > this.groupCapacity) {
      throw new Error(
        `Sparse component "TweenGroup" capacity (${this.groupCapacity}) exceeded; raise capacity.groups of the tween plugin`,
      );
    }
    const neededEntities = tweensNeeded + groupsNeeded;
    if (neededEntities > 0 && this.world.aliveCount + neededEntities > this.world.maxEntities) {
      throw new Error(
        `[tween] world entity capacity (${this.world.maxEntities}) exceeded (alive: ${this.world.aliveCount}, needed: ${neededEntities})`,
      );
    }
  }

  /** Whether a tween wrote output `output` of `target` since `forgetWrites`. */
  wrote(target: EntityId, output: number): boolean {
    return this.writes.has(fieldKey(target, output));
  }

  get wroteAny(): boolean {
    return this.writes.size > 0;
  }

  forgetWrites(): void {
    this.writes.clear();
  }

  private orderOf(e: EntityId): number {
    if (this.world.has(e, TweenGroup)) return this.group.order.get(e);
    return this.columns.order[this.world.indexOf(e, Tween)] as number;
  }

  /**
   * Advances outermost timelines and destroys those that end. Pass the newest first: then an older one that is replaced
   * in this step no longer writes.
   */
  advanceRoots(roots: readonly EntityId[], steps: number): void {
    this.byField.current = false;
    for (const e of roots) {
      if (this.world.isActive(e) && isNullEntity(this.world.getTarget(e, TweenIn))) {
        this.advanceRoot(e, steps);
      }
    }
  }

  private advanceRoot(e: EntityId, steps: number): void {
    // An action may advance another timeline.
    const outer = this.playing;
    this.playing = this.orderOf(e);
    const ended = this.advance(e, steps) !== RUNNING && !this.restarted.has(e);
    this.playing = outer;
    if (outer < 0) this.restarted.clear();
    if (ended) this.world.commands.destroy(e);
  }

  /** Puts a timeline back to its beginning. */
  restart(e: EntityId): void {
    if (this.playing >= 0) this.restarted.add(e);
    this.reset(e);
  }

  private reset(e: EntityId): void {
    if (this.world.has(e, TweenGroup)) {
      this.group.done.set(e, false);
      this.group.round.set(e, 0);
      this.group.wait.set(e, this.group.delay.get(e));
      this.resetMembers(e);
      return;
    }
    const row = this.world.indexOf(e, Tween);
    const c = this.columns;
    this.world.markMutated();
    c.elapsed[row] = -(c.delay[row] as number);
    c.started[row] = 0;
    c.done[row] = 0;
    if (c.isSpring[row] !== 0) {
      c.springValue[row] = c.mix[row] === MIX_COLOR ? 0 : (c.from[row] as number);
      c.springVelocity[row] = c.initialVelocity[row] as number;
    }
  }

  /** Cancels the tweens of older timelines on the same field. */
  private replaceOlder(e: EntityId, key: number): void {
    const { world, columns: c, byField, tweens, nextOnField } = this;
    if (!byField.current) {
      byField.current = true;
      byField.first.clear();
      const n = this.allTweens.count();
      for (let i = 0; i < n; i++) {
        const t = this.allTweens.seek(i);
        const row = world.indexOf(t, Tween);
        const k = fieldKey(c.target[row] as EntityId, c.output[row] as number);
        tweens[i] = t;
        nextOnField[i] = byField.first.get(k) ?? -1;
        byField.first.set(k, i);
      }
    }
    const own = this.rootOrder(e);
    for (let i = byField.first.get(key) ?? -1; i >= 0; i = nextOnField[i] as number) {
      const other = tweens[i] as EntityId;
      if (world.isActive(other) && this.rootOrder(other) < own) this.cancel(other);
    }
  }

  private rootOrder(e: EntityId): number {
    let root = e;
    for (;;) {
      const group = this.world.getTarget(root, TweenIn);
      if (isNullEntity(group)) return this.orderOf(root);
      root = group;
    }
  }

  private cancel(e: EntityId): void {
    const { world } = this;
    const group = world.getTarget(e, TweenIn);
    world.commands.destroy(e);
    if (!isNullEntity(group) && this.isEmpty(group)) this.cancel(group);
  }

  /** When the last member of a group is destroyed, the group goes as well: it may be paused or loop forever. */
  leaveGroup(e: EntityId): void {
    const { world } = this;
    const group = world.getTarget(e, TweenIn);
    if (!isNullEntity(group) && this.isEmpty(group)) world.destroyImmediate(group);
  }

  private isEmpty(group: EntityId): boolean {
    const { world, members } = this;
    const first = members.length;
    world.eachSource(group, TweenIn, this.pushMember);
    const empty = !members.some((m, i) => i >= first && world.isActive(m));
    members.length = first;
    return empty;
  }

  private resetMembers(group: EntityId): void {
    this.group.elapsed.set(group, 0);
    const first = this.members.length;
    this.world.eachSource(group, TweenIn, this.pushMember);
    for (let i = first; i < this.members.length; i++) this.reset(this.members[i] as EntityId);
    this.members.length = first;
  }

  /** Returns the steps left over when the timeline ends, or `RUNNING`. */
  private advance(e: EntityId, steps: number): number {
    return this.world.has(e, TweenGroup)
      ? this.advanceGroup(e, steps)
      : this.advanceTween(e, steps);
  }

  private advanceTween(e: EntityId, steps: number): number {
    const { world, columns: c } = this;
    const row = world.indexOf(e, Tween);
    const speed = c.speed[row] as number;
    if (c.paused[row] !== 0 || speed === 0) return RUNNING;
    const target = c.target[row] as EntityId;
    const index = c.output[row] as number;
    const output = index === NO_OUTPUT ? undefined : (this.outputs.list[index] as TweenOutput);
    if (output !== undefined && !output.has(target)) {
      this.cancel(e);
      return steps;
    }

    const before = c.elapsed[row] as number;
    const duration = c.duration[row] as number;
    const isSpring = c.isSpring[row] !== 0;
    let elapsed = before + steps * speed;
    const whole = Math.round(elapsed);
    if (Math.abs(elapsed - whole) < SNAP) elapsed = whole;
    const repeat = c.repeat[row] as number;
    const hasFixedTotal = !isSpring || duration > 0;
    const total = !hasFixedTotal || repeat < 0 ? Infinity : duration * (repeat + 1);
    let ended = hasFixedTotal && elapsed >= total;
    world.markMutated();
    c.elapsed[row] = ended ? total : elapsed;
    // A tween starts moving once time has passed; a call happens as soon as it is reached.
    if (!ended && elapsed <= 0) return RUNNING;

    if (c.started[row] === 0) {
      c.started[row] = 1;
      if (c.replaces[row] !== 0) this.replaceOlder(e, fieldKey(target, index));
      if (c.fromCurrent[row] !== 0) c.from[row] = (output as TweenOutput).get(target);
      if (c.relative[row] !== 0) c.to[row] = (c.from[row] as number) + (c.by[row] as number);
      if (isSpring) {
        c.springValue[row] = c.mix[row] === MIX_COLOR ? 0 : (c.from[row] as number);
        c.springVelocity[row] = c.initialVelocity[row] as number;
      }
    }

    let value: number;
    let round = 0;
    if (isSpring) {
      const from = c.from[row] as number;
      const to = c.to[row] as number;
      const mix = c.mix[row] as number;
      const startVal = mix === MIX_COLOR ? 0 : from;
      const endVal = mix === MIX_COLOR ? 1 : mix === MIX_ANGLE ? from + angleDelta(from, to) : to;
      const activeEnd = ended ? total : elapsed;
      const yoyo = c.yoyo[row] !== 0;
      const s = this.springScratch;
      s.value = c.springValue[row] as number;
      s.velocity = c.springVelocity[row] as number;
      const opts = this.springOptsScratch;
      opts.frequency = c.frequency[row] as number;
      opts.damping = c.damping[row] as number;

      let finalBackwards = false;
      if (hasFixedTotal) {
        let cursor = Math.max(0, before);
        while (cursor < activeEnd) {
          const iteration = Math.floor(cursor / duration);
          const roundEnd = Math.min(activeEnd, (iteration + 1) * duration);
          const dtSteps = roundEnd - cursor;
          const backwards = yoyo && iteration % 2 === 1;
          finalBackwards = backwards;
          const goal = backwards ? startVal : endVal;
          if (dtSteps > 0) springStep(s, goal, opts, dtSteps * this.stepDt);
          cursor = roundEnd;
          if (!ended && cursor === (iteration + 1) * duration && cursor < total && !yoyo) {
            s.value = startVal;
            s.velocity = c.initialVelocity[row] as number;
          }
        }
        if (ended) {
          const lastIteration = Math.max(0, Math.ceil(total / duration) - 1);
          finalBackwards = yoyo && lastIteration % 2 === 1;
        }
      } else {
        const activeSteps = Math.max(0, activeEnd - Math.max(0, before));
        if (activeSteps > 0) springStep(s, endVal, opts, activeSteps * this.stepDt);
        ended = isSpringAtRest(s.value, endVal, s.velocity, c.precision[row] as number);
      }

      if (ended) {
        s.value = finalBackwards ? startVal : endVal;
        s.velocity = 0;
        value = finalBackwards ? from : to;
      } else {
        value = mix === MIX_COLOR ? mixColor(from, to, s.value) : s.value;
      }
      c.springValue[row] = s.value;
      c.springVelocity[row] = s.velocity;
      round = duration === 0 ? 0 : Math.floor(elapsed / duration);
    } else {
      value = this.valueAt(row, ended ? total : elapsed, duration);
      round = duration === 0 ? 0 : Math.floor(elapsed / duration);
    }
    if (ended) c.done[row] = 1;

    // The action may do anything, also destroy this tween: the row is not used after it.
    if (output !== undefined) {
      const key = fieldKey(target, index);
      const newest = this.writes.get(key) ?? -1;
      if (newest <= this.playing) this.writes.set(key, this.playing);
      if (newest <= this.playing || !this.outputs.isField(index)) output.set(target, value);
    }
    if (ended) {
      const ev = world.events.alloc(TweenFinished);
      ev.tween = e;
      ev.target = target;
      return hasFixedTotal ? (elapsed - total) / speed : 0;
    }
    if (round > 0 && round > Math.floor(before / duration)) this.emitLooped(e, round);
    return RUNNING;
  }

  private valueAt(row: number, elapsed: number, duration: number): number {
    const c = this.columns;
    const to = c.to[row] as number;
    if (duration === 0) return to;
    // `local` is in (0, duration], so each iteration lands exactly on its end value.
    const iteration = Math.ceil(elapsed / duration) - 1;
    const local = elapsed - iteration * duration;
    const backwards = c.yoyo[row] !== 0 && iteration % 2 === 1;
    const progress = (backwards ? duration - local : local) / duration;
    const from = c.from[row] as number;
    const eased = (this.easings.fns[c.ease[row] as number] as EaseFn)(progress);
    // from + (to - from) is not always exactly `to`.
    if (eased === 1) return to;
    if (eased === 0) return from;
    const mix = c.mix[row];
    if (mix === MIX_COLOR) return mixColor(from, to, eased);
    return v2.lerpScalar(from, mix === MIX_ANGLE ? from + angleDelta(from, to) : to, eased);
  }

  private advanceGroup(e: EntityId, steps: number): number {
    const { world, group: g } = this;
    const speed = g.speed.get(e);
    if (g.paused.get(e) || speed === 0) return RUNNING;
    const owner = g.owner.get(e);
    if (!isNullEntity(owner) && !world.isActive(owner)) {
      g.done.set(e, true);
      return steps;
    }
    const sequential = g.mode.get(e) === SEQUENCE;
    let time = steps * speed;
    const wait = g.wait.get(e);
    if (wait > 0) {
      if (time < wait - SNAP) {
        g.wait.set(e, wait - time);
        return RUNNING;
      }
      g.wait.set(e, 0);
      // What is left reaches the members; calls at the very start happen now, as after a tween's delay.
      time = Math.max(0, time - wait);
    }
    for (;;) {
      const left = this.playRound(e, time, sequential);
      if (left === RUNNING || !world.isActive(e)) return RUNNING;
      const round = g.round.get(e) + 1;
      const repeat = g.repeat.get(e);
      if (repeat >= 0 && round > repeat) {
        g.done.set(e, true);
        const ev = world.events.alloc(TweenFinished);
        ev.tween = e;
        ev.target = NULL_ENTITY;
        return left / speed;
      }
      g.round.set(e, round);
      this.emitLooped(e, round);
      this.resetMembers(e);
      // Also stops a group of calls without any duration from looping forever within one step.
      if (left <= SNAP || left === time) return RUNNING;
      time = left;
    }
  }

  /** Plays the members for up to `time` steps; returns what is left when all have ended, or `RUNNING`. */
  private playRound(e: EntityId, time: number, sequential: boolean): number {
    const { world, members } = this;
    const first = members.length;
    // `eachSource` visits the newest edge first; `group()` relates members backwards, so this is play order.
    world.eachSource(e, TweenIn, this.pushMember);
    const end = members.length;
    const stagger = sequential ? 0 : this.group.stagger.get(e);
    const before = this.group.elapsed.get(e);
    const after = before + time;
    if (stagger > 0) this.group.elapsed.set(e, after);
    let left = time;
    let running = false;
    for (let i = first; i < end && !(running && sequential); i++) {
      const m = members[i] as EntityId;
      if (!world.isActive(m) || this.isDone(m)) continue;
      // Member k starts k * stagger steps into the round, by its place when the group was created, so a member that
      // leaves does not move the others; it is reached, also with no time yet, once that has passed.
      const start = stagger > 0 ? this.slotOf(m) * stagger : 0;
      if (after < start - SNAP) {
        running = true;
        continue;
      }
      const given = sequential ? left : Math.max(0, after - start) - Math.max(0, before - start);
      const rest = this.advance(m, given);
      if (this.isHalted(e)) {
        members.length = first;
        return RUNNING;
      }
      if (rest !== RUNNING && !this.restarted.has(m)) left = Math.min(left, rest);
      // Nobody waits for a member that has been cancelled.
      else if (world.isActive(m)) running = true;
    }
    members.length = first;
    return running ? RUNNING : left;
  }

  /** Whether an action has just cancelled, paused or restarted a group or one that it is in. */
  private isHalted(group: EntityId): boolean {
    const { world, group: g } = this;
    for (let e = group; !isNullEntity(e); e = world.getTarget(e, TweenIn)) {
      if (!world.isActive(e) || g.paused.get(e) || g.speed.get(e) === 0) return true;
      const owner = g.owner.get(e);
      if (this.restarted.has(e) || (!isNullEntity(owner) && !world.isActive(owner))) return true;
    }
    return false;
  }

  private slotOf(e: EntityId): number {
    if (this.world.has(e, TweenGroup)) return this.group.slot.get(e);
    return this.columns.slot[this.world.indexOf(e, Tween)] as number;
  }

  private isDone(e: EntityId): boolean {
    if (this.world.has(e, TweenGroup)) return this.group.done.get(e);
    return this.columns.done[this.world.indexOf(e, Tween)] !== 0;
  }

  private emitLooped(e: EntityId, round: number): void {
    const ev = this.world.events.alloc(TweenLooped);
    ev.tween = e;
    ev.round = round;
  }
}
