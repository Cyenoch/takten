import { NULL_ENTITY } from "@takten/ecs";
import { Assets } from "@takten/assets";
import type { App, FrameInfo } from "@takten/core";
import { mat2d, type Mat2d } from "@takten/math";

import type { ParticleBudget, ParticlePriority } from "./budget";
import { controlledChildren, Playback, type PlaybackBatch, type Presentation } from "./emitters";
import { checkLift, type ParticleEffect } from "./effect";
import { whyMissing } from "./missing";
import { mostAlive } from "./mostAlive";
import { PlayEffect, type BurstOptions, type ParticleLift } from "./playEffect";
import type { ParticleView } from "./view";

export interface ControlledBurst {
  /** Request an absolute local time for the next particle pass. Hidden copies keep their history and budget. */
  sample(
    seconds: number,
    visible?: boolean,
    boundary?: "inclusive" | "exclusive",
    clockRate?: number,
  ): void;
  cancel(): void;
  readonly cancelled: boolean;
  /** Copy counts from the most recent admission, including copies whose particles have since expired. */
  readonly admitted: number;
  readonly dropped: number;
  readonly reason: "capacity" | "priority" | undefined;
  /** Live particles across all copies and their children. */
  readonly particles: number;
}

interface Burst {
  readonly effect: number;
  readonly definition: ParticleEffect;
  readonly options: BurstOptions;
  readonly lift: ParticleLift | undefined;
  readonly seed: number;
}

type Copy = ReturnType<Playback["stationary"]>;

class Batch implements PlaybackBatch {
  readonly kind = "controlled";
  readonly requests: Burst[] = [];
  readonly copies: Copy[] = [];
  tick = -1;
  admitted = 0;
  dropped = 0;
  reason: ControlledBurst["reason"];

  constructor(
    readonly group: Group,
    readonly priority: ParticlePriority,
    readonly amount: number,
    private readonly budget: ParticleBudget,
  ) {}

  admit(count: number): readonly Copy[] {
    let available = this.budget.remaining(this.priority);
    this.reason = undefined;
    if (
      available >= count * this.copies.length &&
      this.copies.every((copy) => copy.kernel.remaining >= count)
    ) {
      this.admitted = this.copies.length;
      this.dropped = 0;
      return this.copies;
    }
    // A previous wave may have filled only some slots. Compare like costs after this tick's deaths.
    const byCost = new Map<number, Copy[]>();
    for (const copy of this.copies) {
      const cost = Math.min(count, copy.kernel.remaining);
      const peers = byCost.get(cost);
      if (peers) peers.push(copy);
      else byCost.set(cost, [copy]);
    }
    const selected: Copy[] = [];
    let capacity = this.budget.remaining("impact");
    for (const [cost, peers] of byCost) {
      const admitted = cost === 0 ? 0 : Math.min(peers.length, Math.floor(available / cost));
      available -= admitted * cost;
      capacity -= admitted * cost;
      if (admitted < peers.length)
        this.reason ??= cost > 0 && capacity >= cost ? "priority" : "capacity";
      for (let i = 0; i < admitted; i++) {
        selected.push(peers[Math.floor((i * peers.length) / admitted)]!);
      }
    }
    this.admitted = selected.length;
    this.dropped = this.copies.length - this.admitted;
    return selected;
  }

  /** Tick distance to the common sample, including the initial zero-time pass. */
  get pending(): number {
    if (this.tick >= 0 && this.copies.length === 0) return 0;
    if (this.tick >= this.group.target) return 0;
    // Compare the next birth in real time, preserving fractional layer starts.
    // One denotes a tick exactly at the sample. Zero means no work remains.
    const localTicks = Math.max(0, this.group.sampleTicks - (this.tick + 1));
    return 1 + localTicks / this.group.clockRate;
  }

  reset(): void {
    this.copies.length = 0;
    this.tick = -1;
    this.admitted = this.dropped = 0;
    this.reason = undefined;
  }

  advance(start: (burst: Burst, late: number, batch: Batch) => void): void {
    if (this.tick === -1) {
      if (this.amount === 0) {
        this.admitted = this.requests.length;
        this.tick = 0;
        return;
      }
      for (const copy of this.requests) start(copy, 0, this);
    }
    const first = this.copies[0]!;
    first.playback.advance(this.tick === -1 ? 0 : 1 / HZ, first.at, this.amount, this);
    this.tick++;
    if (first.playback.ended && this.copies.every((copy) => copy.playback.empty)) {
      this.copies.length = 0;
    }
  }
}

type Due = Batch | (Burst & { readonly kind: "burst"; readonly late: number });

interface Shot {
  readonly playback: Playback;
  readonly at: Mat2d;
  readonly countScale: number;
}

const HZ = 60;
const RANK = { impact: 0, secondary: 1, ambient: 2 } as const;
const NONNEGATIVE_OPTIONS = [
  "countScale",
  "speedScale",
  "velocityScaleX",
  "velocityScaleY",
  "spread",
  "spreadScale",
  "sizeScale",
] as const;

function seedOf(
  ev: Readonly<ReturnType<typeof PlayEffect.factory>>,
  step: number,
  nth: number,
): number {
  if (ev.seed !== undefined) return ev.seed;
  let h = Math.imul(ev.effect ^ 0x9e3779b9, 0x85ebca6b);
  h = Math.imul(h ^ ev.key, 0xc2b2ae35);
  h = Math.imul(h ^ step, 0x27d4eb2f);
  return (h ^ nth) >>> 0;
}

function burstLift(
  authored: ParticleEffect["lift"],
  override: BurstOptions["lift"],
): ParticleLift | undefined {
  if (!override) return authored;
  const speed = override.speed ?? authored?.speed;
  const gravity = override.gravity ?? authored?.gravity;
  if (speed === undefined || gravity === undefined) {
    throw new RangeError(
      "[particles] burst lift requires speed and gravity when the effect does not supply them",
    );
  }
  const lift = { ...override, speed, gravity, bounce: override.bounce ?? authored?.bounce ?? 0 };
  checkLift(lift, (field, message) => {
    throw new RangeError(`[particles] burst lift.${field} ${message}`);
  });
  return lift;
}

function checkOptions(definition: ParticleEffect, options: BurstOptions, action: string): void {
  for (const key of NONNEGATIVE_OPTIONS) {
    const value = options[key];
    if (value !== undefined && !(Number.isFinite(value) && value >= 0)) {
      throw new Error(`[particles] ${action}: ${key} must be finite and nonnegative`);
    }
  }
  if (!Number.isFinite(definition.rate * (options.countScale ?? 1))) {
    throw new Error(`[particles] ${action}: countScale makes the emission rate nonfinite`);
  }
}

/** One local clock for all copies. The caller can retain the handle after cancellation. */
class Group implements ControlledBurst {
  readonly batches: Batch[] = [];
  readonly views: ParticleView[] = [];
  target = 0;
  sampleTicks = 0;
  clockRate = 1;
  private state: { kind: "idle" | "queued"; queue: Due[] } | { kind: "cancelled" };
  private visible = true;
  particles = 0;

  constructor(
    readonly children: ReturnType<typeof controlledChildren>,
    queue: Due[],
  ) {
    this.state = { kind: "idle", queue };
  }

  get admitted(): number {
    return this.batches.reduce((count, b) => count + b.admitted, 0);
  }

  get dropped(): number {
    return this.batches.reduce((count, b) => count + b.dropped, 0);
  }

  get reason(): ControlledBurst["reason"] {
    return this.batches.find((b) => b.reason)?.reason;
  }

  get cancelled(): boolean {
    return this.state.kind === "cancelled";
  }

  sample(
    seconds: number,
    visible = true,
    boundary: "inclusive" | "exclusive" = "inclusive",
    clockRate = 1,
  ): void {
    if (this.cancelled) return;
    // Allow accumulated frame-clock roundoff at an exact tick boundary.
    const exact = seconds * HZ;
    const tick = boundary === "exclusive" ? Math.ceil(exact - 1e-9) - 1 : Math.floor(exact + 1e-9);
    if (seconds < 0 || !Number.isSafeInteger(tick)) {
      throw new RangeError(
        "[particles] control: expected finite nonnegative seconds within the tick range",
      );
    }
    if (!Number.isFinite(clockRate) || clockRate <= 0)
      throw new RangeError("[particles] control: expected positive finite clock rate");
    if (this.state.kind === "idle") {
      this.state.queue.push(...this.batches);
      this.state.kind = "queued";
    }
    this.sampleTicks = exact;
    this.clockRate = clockRate;
    this.target = tick;
    this.visible = visible;
  }

  cancel(): void {
    if (this.cancelled) return;
    this.state = { kind: "cancelled" };
    for (const batch of this.batches) {
      batch.requests.length = 0;
      batch.copies.length = 0;
    }
    this.batches.length = 0;
    this.children.length = 0;
    // A cancellation can also arrive between the particle pass and renderer collection.
    for (const view of this.views) {
      view.visible = false;
      view.count = 0;
    }
    this.views.length = 0;
    this.particles = 0;
  }

  rewind(budget: ParticleBudget): void {
    if (!this.batches.some((batch) => batch.tick > this.target)) return;
    budget.release(this.particles);
    for (const batch of this.batches) batch.reset();
  }

  finishSample(): void {
    if (this.state.kind !== "queued") return;
    this.state.kind = "idle";
    this.particles = 0;
    for (const batch of this.batches) {
      for (const { playback } of batch.copies) this.particles += playback.particles;
    }
  }

  appendViews(out: ParticleView[]): void {
    this.views.length = 0;
    for (const batch of this.batches) {
      for (const { playback } of batch.copies) {
        if (!playback.empty) playback.appendViews(this.views);
      }
    }
    for (const view of this.views) {
      view.visible = this.visible;
      out.push(view);
    }
  }
}

/** Plays one-off effects in priority order, sharing the budget with emitters. */
export function createShots(app: App, shared: Presentation) {
  const { effects, budget } = shared;
  const due: Due[] = [];
  const shots: (Shot & { readonly clock: "real" | "scaled" })[] = [];
  const groups = new Set<Group>();
  type Contact = NonNullable<NonNullable<BurstOptions["lift"]>["onGroundContact"]>;
  let contacts: (Contact | number)[] = [];
  let contactScratch: (Contact | number)[] = [];
  let nextSeed = 0;
  const requireEffect = (handle: number, action: string): ParticleEffect => {
    const effect = effects.get(handle);
    const fail = (why: string) => new Error(`[particles] ${action}: ${why}`);
    if (!effect) throw fail(whyMissing(app.get(Assets), handle));
    if (effect.loop) {
      const name = app.get(Assets).nameOf(handle);
      throw fail(`"${name}" loops and would never end; play it with a ParticleEmitter`);
    }
    return effect;
  };

  // Position, look and priority are not in the key: a correction may change them a little.
  app.onceEvent(
    PlayEffect,
    (ev) => `${ev.effect}:${ev.key}`,
    (ev, step, nth) => {
      const definition = requireEffect(ev.effect, `emitEffect at step ${step}`);
      due.push({
        kind: "burst",
        definition,
        effect: ev.effect,
        options: { ...ev, clock: "scaled" },
        lift: definition.lift,
        seed: seedOf(ev, step, nth),
        late: Math.max(0, app.stepIndex - 1 - step) * app.stepDt,
      });
    },
  );

  const start = (burst: Burst, late: number, batch?: Batch): void => {
    const { effect, definition, options, seed, lift } = burst;
    const playback = new Playback(
      effect,
      definition,
      seed,
      shared,
      options.priority ?? definition.priority,
      { lift, tuning: options, children: batch?.group.children },
    );
    const scale = options.scale ?? 1;
    const at = mat2d.fromTRS(
      mat2d.identity(),
      options.x ?? 0,
      options.y ?? 0,
      options.rotation ?? 0,
      scale,
      scale,
    );
    const countScale = options.countScale ?? 1;
    if (batch) {
      batch.copies.push(playback.stationary(at));
    } else {
      playback.advance(late, at, countScale);
      shots.push({ playback, at, countScale, clock: options.clock ?? "real" });
    }
    playback.draw({
      entity: NULL_ENTITY,
      tint: options.tint ?? 0xffffff,
      alpha: 1,
      layer: options.layer ?? 0,
      zIndex: options.zIndex ?? definition.zIndex,
      visible: true,
    });
  };

  const admitBurst = (d: Extract<Due, { kind: "burst" }>): void => {
    const { definition, options } = d;
    const priority = options.priority ?? definition.priority;
    const amount = options.countScale ?? 1;
    // Ordinary impacts can use a partial burst. Lower priorities need room for the whole effect.
    const cost =
      priority === "impact" ? 1 : Math.min(definition.max, mostAlive(definition, amount));
    if (amount === 0 || budget.remaining(priority) < cost) return;
    start(d, d.late);
  };

  const rank = (d: Due) =>
    RANK[d.kind === "controlled" ? d.priority : (d.options.priority ?? d.definition.priority)];
  const byRank = (a: Due, b: Due) => rank(a) - rank(b);

  const advancing: Due[] = [];
  function advancePending(includeBursts: boolean): void {
    for (const group of groups) {
      if (group.cancelled) {
        groups.delete(group);
        continue;
      }
      group.rewind(budget);
    }
    if (due.length > 1) due.sort(byRank);
    let pending = 0;
    let remaining = 0;
    for (const d of due) {
      if (!includeBursts && d.kind === "burst") {
        due[pending++] = d;
        continue;
      }
      if (d.kind === "controlled" && (d.group.cancelled || !d.pending)) continue;
      advancing.push(d);
      remaining = Math.max(remaining, d.kind === "controlled" ? d.pending : 1);
    }
    due.length = pending;
    // Align local clocks at the requested sample. Earlier ticks precede later, higher priority births.
    while (remaining > 0) {
      let next = 0;
      let kept = 0;
      for (const entry of advancing) {
        if (entry.kind === "burst") {
          admitBurst(entry);
          continue;
        }
        if (remaining <= entry.pending + 1e-9) entry.advance(start);
        if (entry.pending > 0) {
          advancing[kept++] = entry;
          next = Math.max(next, entry.pending);
        }
      }
      advancing.length = kept;
      remaining = next;
    }
    for (const group of groups) group.finishSample();
  }

  return {
    burst(effect: number, options: BurstOptions): void {
      const definition = requireEffect(effect, "burst");
      checkOptions(definition, options, "burst");
      const lift = burstLift(definition.lift, options.lift);
      const notify = lift?.onGroundContact;
      due.push({
        kind: "burst",
        late: 0,
        effect,
        definition,
        options,
        lift:
          lift && notify
            ? {
                ...lift,
                onGroundContact: (x, y) => {
                  contacts.push(notify, x, y);
                },
              }
            : lift,
        seed: options.seed ?? ++nextSeed,
      });
    },
    prepareControl(effect: number) {
      const definition = requireEffect(effect, "control");
      const children = controlledChildren(shared, definition);
      return (copies: readonly BurstOptions[]): ControlledBurst => {
        const group = new Group(children.slice(), due);
        for (const [index, options] of copies.entries()) {
          checkOptions(definition, options, `control copies[${index}]`);
          const amount = options.countScale ?? 1;
          const priority = options.priority ?? definition.priority;
          const lift = burstLift(definition.lift, options.lift);
          const silentLift: ParticleLift | undefined = lift && {
            speed: typeof lift.speed === "number" ? lift.speed : [lift.speed[0], lift.speed[1]],
            gravity: lift.gravity,
            bounce: lift.bounce,
          };
          let batch = group.batches.find((b) => b.priority === priority && b.amount === amount);
          if (!batch) {
            batch = new Batch(group, priority, amount, budget);
            group.batches.push(batch);
          }
          batch.requests.push({
            effect,
            definition,
            options: { ...options, lift: silentLift },
            lift: silentLift,
            seed: options.seed ?? index + 1,
          });
        }
        groups.add(group);
        return group;
      };
    },
    get particles(): number {
      let alive = 0;
      for (const shot of shots) alive += shot.playback.particles;
      for (const group of groups) alive += group.particles;
      return alive;
    },
    flushControls: () => advancePending(false),
    update(frame: FrameInfo, out: ParticleView[]): void {
      advancePending(true);
      let kept = 0;
      for (const shot of shots) {
        const { playback, at, clock, countScale } = shot;
        playback.advance(clock === "scaled" ? frame.dt : frame.realDt, at, countScale);
        if (playback.takeFinished()) continue;
        shots[kept++] = shot;
        playback.appendViews(out);
      }
      shots.length = kept;
      for (const group of groups) group.appendViews(out);
    },
    deliverContacts(): void {
      if (contacts.length === 0) return;
      const pending = contacts;
      contacts = contactScratch;
      contactScratch = pending;
      try {
        for (let i = 0; i < pending.length; i += 3) {
          (pending[i] as Contact)(pending[i + 1] as number, pending[i + 2] as number);
        }
      } finally {
        pending.length = 0;
      }
    },
    clear(): void {
      due.length = 0;
      shots.length = 0;
      for (const group of groups) group.cancel();
      groups.clear();
      contacts.length = 0;
      contactScratch.length = 0;
    },
  };
}
