import { NULL_ENTITY } from "@takten/ecs";
import { Assets } from "@takten/assets";
import type { App, FrameInfo } from "@takten/core";
import { mat2d, type Mat2d } from "@takten/math";

import { Playback, type Presentation } from "./emitters";
import { checkLift, type ParticleEffect } from "./effect";
import { whyMissing } from "./missing";
import { mostAlive } from "./mostAlive";
import { PlayEffect, type BurstOptions, type ParticleLift } from "./playEffect";
import type { ParticleView } from "./view";

interface Cue {
  readonly ev: Readonly<ReturnType<typeof PlayEffect.factory>>;
  readonly step: number;
  readonly nth: number;
}

type Due =
  | { readonly kind: "cue"; readonly cue: Cue }
  | {
      readonly kind: "burst";
      readonly effect: number;
      readonly definition: ParticleEffect;
      readonly options: BurstOptions;
      readonly lift: ParticleLift | undefined;
      readonly seed: number;
    };

interface Shot {
  readonly playback: Playback;
  readonly at: Mat2d;
  readonly clock: "real" | "scaled";
  readonly countScale: number;
}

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

function seedOf({ ev, step, nth }: Cue): number {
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

/** Plays the effects of `emitEffect`, each once, and lets them run to their end. */
export function createShots(app: App, shared: Presentation) {
  const { effects, budget } = shared;
  const due: Due[] = [];
  const shots: Shot[] = [];
  type Contact = NonNullable<NonNullable<BurstOptions["lift"]>["onGroundContact"]>;
  let contacts: (Contact | number)[] = [];
  let contactScratch: (Contact | number)[] = [];
  let nextSeed = 0;
  // Position, look and priority are not in the key: a correction may change them a little.
  app.onceEvent(
    PlayEffect,
    (ev) => `${ev.effect}:${ev.key}`,
    (ev, step, nth) => due.push({ kind: "cue", cue: { ev, step, nth } }),
  );

  const handleOf = (d: Due) => (d.kind === "cue" ? d.cue.ev.effect : d.effect);
  const optionsOf = (d: Due) => (d.kind === "cue" ? d.cue.ev : d.options);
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
  const start = (d: Due): void => {
    const ev = optionsOf(d);
    const handle = handleOf(d);
    const effect =
      d.kind === "burst" ? d.definition : requireEffect(handle, `emitEffect at step ${d.cue.step}`);
    const priority = ev.priority ?? effect.priority;
    const options = d.kind === "burst" ? d.options : undefined;
    const countScale = options?.countScale ?? 1;
    // A whole effect or none: half a burst looks broken. Impacts take what is left.
    if (
      countScale === 0 ||
      !budget.fits(
        priority,
        priority === "impact" ? 1 : Math.min(effect.max, mostAlive(effect, countScale)),
      )
    )
      return;
    const seed = d.kind === "cue" ? seedOf(d.cue) : d.seed;
    const lift: ParticleLift | undefined = d.kind === "burst" ? d.lift : effect.lift;
    const notify = lift?.onGroundContact;
    const playback = new Playback(
      handle,
      effect,
      seed,
      shared,
      priority,
      0,
      lift && notify
        ? {
            ...lift,
            onGroundContact: (x, y) => {
              contacts.push(notify, x, y);
            },
          }
        : lift,
      options,
    );
    playback.draw({
      entity: NULL_ENTITY,
      tint: ev.tint ?? 0xffffff,
      alpha: 1,
      layer: ev.layer ?? 0,
      zIndex: ev.zIndex ?? effect.zIndex,
      visible: true,
    });
    const scale = ev.scale ?? 1;
    const at = mat2d.fromTRS(
      mat2d.identity(),
      ev.x ?? 0,
      ev.y ?? 0,
      ev.rotation ?? 0,
      scale,
      scale,
    );
    // `stepIndex` steps are done and the frame shows the last one: an event of an earlier step is late.
    const late = d.kind === "cue" ? Math.max(0, app.stepIndex - 1 - d.cue.step) * app.stepDt : 0;
    // Now, so that the next effect sees what this one took of the budget.
    playback.advance(late, at, countScale);
    shots.push({
      playback,
      at,
      clock: d.kind === "cue" ? "scaled" : (options?.clock ?? "real"),
      countScale,
    });
  };

  const rank = (d: Due) =>
    RANK[
      optionsOf(d).priority ??
        (d.kind === "burst" ? d.definition : effects.get(handleOf(d)))?.priority ??
        "impact"
    ];
  const byRank = (a: Due, b: Due) => rank(a) - rank(b);

  return {
    burst(effect: number, options: BurstOptions): void {
      for (const key of NONNEGATIVE_OPTIONS) {
        const value = options[key];
        if (value !== undefined && !(Number.isFinite(value) && value >= 0)) {
          throw new Error(`[particles] burst: ${key} must be finite and nonnegative`);
        }
      }
      const definition = requireEffect(effect, "burst");
      if (!Number.isFinite(definition.rate * (options.countScale ?? 1))) {
        throw new Error("[particles] burst: countScale makes the emission rate nonfinite");
      }
      const lift = burstLift(definition.lift, options.lift);
      due.push({
        kind: "burst",
        effect,
        definition,
        options,
        lift,
        seed: options.seed ?? ++nextSeed,
      });
    },
    update({ dt, realDt }: FrameInfo, out: ParticleView[]): void {
      if (due.length > 1) due.sort(byRank);
      for (const d of due) start(d);
      due.length = 0;
      let kept = 0;
      for (let i = 0; i < shots.length; i++) {
        const shot = shots[i]!;
        const { playback, at, clock, countScale } = shot;
        playback.advance(clock === "scaled" ? dt : realDt, at, countScale);
        if (playback.takeFinished()) continue;
        shots[kept++] = shot;
        playback.appendViews(out);
      }
      shots.length = kept;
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
      contacts.length = 0;
      contactScratch.length = 0;
    },
  };
}
