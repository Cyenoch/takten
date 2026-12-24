import { Read, type EntityId } from "@takten/ecs";
import { Assets, type DataAssets } from "@takten/assets";
import type { App, FrameInfo } from "@takten/core";
import { createRng, mat2d, v2, type Mat2d } from "@takten/math";
import { DrawnTransforms, GlobalTransform2D, PrevGlobalTransform2D } from "@takten/transform";

import type { ParticleBudget, ParticlePriority } from "./budget";
import { ParticleEmitter } from "./components";
import {
  authoredPlacement,
  type DefinedParticleEffect,
  type ParticleEffect,
  type ParticleEffectDef,
} from "./effect";
import {
  ParticleKernel,
  type DeathSink,
  type EmissionBatch,
  type EmissionCopy,
  type EmitterState,
  type ParticleColumns,
  type ParticleWalls,
} from "./kernel";
import { flightSeconds, heightAt } from "./lift";
import { whyMissing } from "./missing";
import type { BurstOptions, ParticleLift } from "./playEffect";
import { ParticleTrails } from "./trails";
import {
  createView,
  IDENTITY,
  rememberHeadings,
  sizeOf,
  type EffectView,
  type ParticleView,
} from "./view";

export interface ParticleEffects extends DataAssets<ParticleEffectDef, ParticleEffect> {
  /**
   * Returns the parsed effect for `handle`, or throws with the asset path and handle ID when it has not finished
   * loading or failed to load. Use `get(handle)` only for optional lookups that tolerate unloaded effects.
   */
  require(handle: number): ParticleEffect;
  /**
   * Synchronously registers a TypeScript particle recipe (`defineEffect` / `extendEffect`) and returns its handle.
   * Named recipes are registered under their `name` and can also be looked up via `handle(name)`.
   * Unnamed recipes are registered inline by content.
   */
  register(def: ParticleEffectDef | DefinedParticleEffect): number;
  register(name: string, def: ParticleEffectDef): number;
  /**
   * Returns the handle of a named TS recipe registered via `particlesPlugin({ effects })` or `effects.register(...)`.
   * Starts loading its textures and children. Load their subpackages first, then await `assets.whenLoaded([handle])`.
   * Throws an explicit error if no recipe with `name` has been registered.
   */
  handle(name: string): number;
}

/** What every presentation emitter of an App shares. */
export interface Presentation {
  readonly app: App;
  readonly effects: ParticleEffects;
  readonly budget: ParticleBudget;
  readonly walls: ParticleWalls | undefined;
}

function createColumns(size: number, trackHeading: boolean): ParticleColumns {
  const numbers = () => new Float32Array(size);
  return {
    x: numbers(),
    y: numbers(),
    vx: numbers(),
    vy: numbers(),
    rotation: numbers(),
    ...(trackHeading && { heading: new Float64Array(size) }),
    age: numbers(),
    life: numbers(),
    seed: new Uint32Array(size),
  };
}

/** A chain of effects this long is a loop: each one starts the next. */
export const MAX_DEPTH = 8;

const CATCH_UP_TICK = 1 / 30;

/** When in its cycle an effect emits for the last time from its bursts. */
const lastBurstAt = ({ bursts }: ParticleEffect): number => {
  let last = 0;
  for (const { at, times, every } of bursts) last = Math.max(last, at + (times - 1) * every);
  return last;
};

interface Second {
  readonly playback: Playback;
  readonly onDeath: DeathSink;
}

interface Child {
  readonly handle: number;
  readonly effect: ParticleEffect;
}

interface PlaybackOptions {
  readonly depth?: number;
  readonly children?: readonly Child[];
  readonly lift?: ParticleLift;
  readonly tuning?: BurstOptions;
}

export interface PlaybackCopy extends EmissionCopy {
  readonly playback: Playback;
}

export interface PlaybackBatch extends EmissionBatch {
  readonly copies: readonly PlaybackCopy[];
}

function deathChild(shared: Presentation, source: string | ParticleEffectDef, depth: number) {
  if (depth >= MAX_DEPTH) {
    throw new Error("[particles] onDeath: the effects start each other in a loop");
  }
  const handle =
    typeof source === "string" ? shared.effects.file(source) : shared.effects.register(source);
  const effect = shared.effects.get(handle);
  const placement = effect && authoredPlacement(effect);
  if (placement) {
    const name = shared.app.get(Assets).nameOf(handle);
    throw new Error(`[particles] onDeath cannot play "${name}" with authored ${placement}`);
  }
  return { handle, effect };
}

/** Pin the whole chain before admission so a rewind sees the original generation. */
export function controlledChildren(shared: Presentation, root: ParticleEffect): Child[] {
  const children: Child[] = [];
  let effect = root;
  while (true) {
    if (effect.walls)
      throw new Error("[particles] control: collision.walls requires scene history");
    if (!effect.onDeath) return children;
    const { handle, effect: next } = deathChild(shared, effect.onDeath.effect, children.length);
    if (!next)
      throw new Error(`[particles] control onDeath: ${whyMissing(shared.app.get(Assets), handle)}`);
    children.push({ handle, effect: next });
    effect = next;
  }
}

/** One effect being played, with the effects that start where its particles end. */
export class Playback {
  readonly view: EffectView;
  restart = 0;
  private readonly state: EmitterState = { count: 0, time: 0, carry: 0, clock: 0 };
  private readonly kernel: ParticleKernel;
  private readonly at = mat2d.identity();
  private readonly drawnMatrix = mat2d.identity();
  private readonly depth: number;
  private readonly children: readonly Child[] | undefined;
  private started = false;
  /** Seconds not played yet by an effect with a fixed rate. */
  private owed = 0;
  private second: Second | undefined;
  private finished = false;
  /** Seconds since its start. */
  private played = 0;

  constructor(
    readonly handle: number,
    readonly effect: ParticleEffect,
    private readonly seed: number,
    private readonly shared: Presentation,
    /** Also of the effects after it. */
    private readonly priority: ParticlePriority,
    { depth = 0, children, lift, tuning }: PlaybackOptions = {},
  ) {
    this.depth = depth;
    this.children = children;
    const columns = createColumns(effect.max, effect.faceVelocity || effect.velocityStretch > 0);
    this.view = createView(effect, columns);
    this.view.sizeScale = tuning?.sizeScale ?? 1;
    this.view.material = tuning?.material;
    this.view.trailMaterial = tuning?.trailMaterial;
    if (lift) this.view.lift = lift;
    if (effect.trail) this.view.trails = new ParticleTrails(effect.trail, shared.budget, priority);
    const next = createRng(seed);
    const random = { nextU32: () => Math.floor(next() * 4294967296) };
    const { budget, walls } = shared;
    const allow = () => budget.take(priority);
    const land = lift?.onGroundContact;
    const onMove =
      lift && (land || effect.onDeath)
        ? (row: number, before: number, dt: number, fromX: number, fromY: number) => {
            if (!land) return;
            const contact = Math.fround(flightSeconds(lift, columns.seed[row]!));
            if (before >= contact || Math.fround(before + dt) < contact) return;
            const t = Math.min(1, (contact - before) / dt);
            const x = v2.lerpScalar(fromX, columns.x[row]!, t);
            const y = v2.lerpScalar(fromY, columns.y[row]!, t);
            const m = this.at;
            if (effect.local) land(m.a * x + m.c * y + m.tx, m.b * x + m.d * y + m.ty);
            else land(x, y);
          }
        : undefined;
    this.kernel = new ParticleKernel(columns).select(effect, 0, this.state, random, {
      allow,
      release: budget.release,
      walls,
      ...(onMove && { onMove }),
      speedScale: tuning?.speedScale ?? 1,
      velocityScaleX: tuning?.velocityScaleX ?? 1,
      velocityScaleY: tuning?.velocityScaleY ?? effect.velocityScaleY,
      ...(tuning?.spread !== undefined && { spread: tuning.spread }),
      spreadScale: tuning?.spreadScale ?? 1,
      stopOnFull: tuning?.countScale !== undefined && tuning.countScale !== 1,
    });
    // Controlled copies set their draw properties once, before the first tick.
    if (children) this.deathSink();
  }

  /** Every view of this effect and the ones after it. */
  appendViews(out: ParticleView[]): void {
    out.push(this.view);
    this.second?.playback.appendViews(out);
  }

  get trailPoints(): number {
    return (this.view.trails?.points ?? 0) + (this.second?.playback.trailPoints ?? 0);
  }
  get omittedTrails(): number {
    return (this.view.trails?.omitted ?? 0) + (this.second?.playback.omittedTrails ?? 0);
  }

  get particles(): number {
    return this.state.count + (this.second?.playback.particles ?? 0);
  }

  get empty(): boolean {
    const { trails } = this.view;
    return (
      this.state.count === 0 && (trails?.empty ?? true) && (this.second?.playback.empty ?? true)
    );
  }

  isAt(m: Readonly<Mat2d>): boolean {
    const { a, b, c, d, tx, ty } = this.at;
    return a === m.a && b === m.b && c === m.c && d === m.d && tx === m.tx && ty === m.ty;
  }

  /**
   * An effect that does not loop has played to its end: past its duration, or past its last burst when it has no
   * rate. A burst of short sparks is over when they are, not a whole default second later.
   */
  get ended(): boolean {
    const { effect, state } = this;
    if (effect.loop || !this.empty) return false;
    return state.time >= effect.duration || (effect.rate === 0 && state.time > lastBurstAt(effect));
  }

  /** True once, when it has ended. */
  takeFinished(): boolean {
    if (this.finished || !this.ended) return false;
    this.finished = true;
    return true;
  }

  playAgain(): void {
    this.state.time = 0;
    this.state.carry = 0;
    this.finished = false;
    this.played = 0;
  }

  /** True once an editor replaced this effect or one after it. */
  get replaced(): boolean {
    const effect = this.shared.effects.get(this.handle);
    if (effect !== undefined && effect !== this.effect) return true;
    return this.second?.playback.replaced ?? false;
  }

  /** Plays up to `totalSeconds`, skipping particles that have already expired (used for replaceEffect & timeline seek prewarm). */
  seekToSeconds(totalSeconds: number, matrix: Readonly<Mat2d>, amount: number): void {
    const { effect, state, at } = this;
    if (totalSeconds <= 0) return;
    const skipped = Math.max(0, totalSeconds - this.visibleSeconds());
    if (skipped > 0) {
      const time = effect.prewarm + skipped;
      const emitting = effect.loop ? time : Math.min(time, effect.duration);
      state.time = effect.loop ? time % effect.duration : emitting;
      state.carry = (effect.rate * amount * emitting) % 1;
      state.clock = time;
      this.started = true;
      Object.assign(at, matrix);
    }
    const seconds = totalSeconds - skipped;
    const ticks = Math.ceil(seconds / CATCH_UP_TICK);
    for (let i = 0; i < ticks; i++) this.advance(seconds / ticks, matrix, amount);
    this.played = totalSeconds;
  }

  /** Plays up to where `other` is, as if this had been there in its place. */
  catchUp(other: Playback, matrix: Readonly<Mat2d>, amount: number): void {
    // The frame began with the previous generation's particles in the budget.
    for (let old: Playback | undefined = other; old; old = old.second?.playback) {
      this.shared.budget.release(old.view.count);
      this.shared.budget.trailPoints -= old.view.trails?.points ?? 0;
    }
    this.seekToSeconds(other.played, matrix, amount);
  }

  batchCopy(at: Readonly<Mat2d>, moving: boolean): PlaybackCopy {
    Object.assign(this.at, at);
    return {
      playback: this,
      at: this.at,
      previous: moving ? { ...at } : this.at,
      kernel: this.kernel,
      onDeath: this.second?.onDeath,
    };
  }

  private draining = false;
  stop(): void {
    this.draining = true;
    this.second?.playback.stop();
  }

  /** `matrix` is where the emitter is now, or undefined when it is gone. */
  advance(
    dt: number,
    matrix: Readonly<Mat2d> | undefined,
    amount: number,
    batch?: PlaybackBatch,
  ): void {
    const { effect, kernel, at } = this;
    const onDeath = this.draining ? undefined : this.deathSink();
    this.played += dt;
    if (matrix && !this.started) {
      this.started = true;
      Object.assign(at, matrix);
      if (effect.prewarm > 0) kernel.prewarm(at, amount, onDeath, batch);
      kernel.emitStart(at, amount, batch);
    }
    const to = matrix ?? at;
    const emitted = matrix ? amount : 0;
    if (effect.fps === 0) {
      kernel.advance(dt, at, to, emitted, onDeath, batch);
      Object.assign(at, to);
    } else {
      this.owed += dt;
      const ticks = Math.floor(this.owed * effect.fps);
      if (ticks > 0) {
        this.owed -= ticks / effect.fps;
        kernel.advance(ticks / effect.fps, at, to, emitted, onDeath, batch);
        Object.assign(at, to);
      }
    }
    if (batch) {
      for (const copy of batch.copies) copy.playback.finishTick(dt, copy.at);
    } else {
      this.finishTick(dt, to);
    }
  }

  private finishTick(dt: number, to: Readonly<Mat2d>): void {
    const { view, effect } = this;
    view.count = this.state.count;
    view.clock = this.state.clock;
    // Local particles follow the emitter every frame, also when they move in steps themselves.
    if (effect.local) Object.assign(this.drawnMatrix, to);
    view.matrix = effect.local ? this.drawnMatrix : IDENTITY;
    view.scale = effect.local ? 1 : sizeOf(to);
    rememberHeadings(view);
    view.trails?.record(dt, view);
    this.second?.playback.advance(dt, undefined, 0);
  }

  /** Copies how it is drawn to the effects after it. */
  draw(source: Omit<Partial<EffectView>, "matrix" | "scale" | "count" | "trails">): void {
    Object.assign(this.view, source);
    this.second?.playback.draw(source);
  }

  /** How long something can be seen of a particle, its trail, and what starts where it ends. */
  private visibleSeconds(): number {
    const { lifetime, trail } = this.effect;
    this.deathSink();
    const after = this.second?.playback.visibleSeconds() ?? 0;
    return lifetime.min + Math.max(0, lifetime.span) + Math.max(trail?.seconds ?? 0, after);
  }

  private deathSink(): DeathSink | undefined {
    const { onDeath } = this.effect;
    if (!onDeath) return undefined;
    if (this.second) return this.second.onDeath;
    const { count, inheritVelocity } = onDeath;
    const { shared, priority, depth, children } = this;
    const child = children ? children[depth] : deathChild(shared, onDeath.effect, depth);
    if (!child?.effect) return undefined;
    const seed = children ? Math.imul(this.seed ^ (depth + 1), 0x85ebca6b) : depth + 1;
    const playback = new Playback(child.handle, child.effect, seed, shared, priority, {
      depth: depth + 1,
      children,
    });
    const point = { x: 0, y: 0 };
    const sink: DeathSink = (x, y, vx, vy, row) => {
      // The second effect always lives in the world, wherever the first one does.
      const local = this.effect.local;
      if (local) mat2d.transformPoint(point, this.at, x, y);
      const { lift, columns } = this.view;
      const height = lift ? heightAt(lift, columns.seed[row]!, columns.age[row]!) : 0;
      playback.kernel.emitAt(
        local ? point.x : x,
        (local ? point.y : y) - height,
        vx * inheritVelocity,
        vy * inheritVelocity,
        count,
      );
    };
    this.second = { playback, onDeath: sink };
    return sink;
  }
}

/** Keeps one `Playback` per `ParticleEmitter` and lets the ones without an entity finish. */
export function createEmitters(
  app: App,
  shared: Presentation,
  onFinished: (entity: EntityId) => void,
) {
  const { effects } = shared;
  const { world } = app;
  const q = world.query(
    Read(ParticleEmitter),
    Read(GlobalTransform2D),
    Read(PrevGlobalTransform2D),
  );
  const [emitter, global, prev] = q.cursors;
  let playing = new Map<EntityId, Playback>();
  let leaving: Playback[] = [];
  /** Seconds that `play` asked for. */
  const ahead = new Map<EntityId, number>();
  const m = mat2d.identity();
  const drawn = new DrawnTransforms(world);
  let prewarmAfterSeek = false;

  const playbackOf = (e: EntityId): Playback | undefined => {
    const current = playing.get(e);
    if (current?.handle === emitter.effect && !current.replaced) return current;
    const effect = effects.get(emitter.effect);
    if (!effect) return undefined;
    const playback = new Playback(emitter.effect, effect, e, shared, effect.priority, {
      lift: effect.lift,
    });
    playback.restart = emitter.restart;
    return playback;
  };

  return {
    get trailPoints(): number {
      let points = 0;
      for (const playback of playing.values()) points += playback.trailPoints;
      for (const playback of leaving) points += playback.trailPoints;
      return points;
    },
    get particles(): number {
      let alive = 0;
      for (const playback of playing.values()) alive += playback.particles;
      for (const playback of leaving) alive += playback.particles;
      return alive;
    },
    update({ dt, alpha }: FrameInfo, out: ParticleView[]): void {
      const still = new Map<EntityId, Playback>();
      // The World of an edit view: no time passes in which what is left somewhere could end.
      const isUnstepped = app.stepIndex === 0;
      for (let i = 0, n = q.count(); i < n; i++) {
        const e = q.seek(i);
        drawn.between(m, e, prev, global, alpha);
        if (isUnstepped && !ahead.has(e) && !playing.get(e)?.isAt(m)) playing.delete(e);
        const playback = playbackOf(e);
        if (!playback) continue;
        still.set(e, playback);
        if (playback.restart !== emitter.restart) {
          playback.restart = emitter.restart;
          playback.playAgain();
        }
        const amount = emitter.emitting ? emitter.amount : 0;
        const before = playing.get(e);
        // An editor replaced the effect.
        if (before && before !== playback && before.handle === playback.handle) {
          playback.catchUp(before, m, amount);
        } else if (prewarmAfterSeek && playback.effect.loop && amount > 0 && app.stepIndex > 0) {
          playback.seekToSeconds(app.stepIndex * app.stepDt * emitter.speed, m, amount);
        }
        playback.advance((dt + (ahead.get(e) ?? 0)) * emitter.speed, m, amount);
        playback.draw({
          entity: e,
          tint: emitter.tint,
          alpha: emitter.alpha,
          layer: emitter.layer,
          zIndex: emitter.zIndex + playback.effect.zIndex,
          visible: emitter.visible,
        });
      }
      for (const [e, playback] of playing) {
        if (still.get(e)?.handle !== playback.handle) leaving.push(playback);
      }
      playing = still;
      if (isUnstepped) leaving = [];
      for (const playback of leaving) playback.advance(dt, undefined, 0);
      leaving = leaving.filter((playback) => !playback.empty);
      for (const playback of playing.values()) playback.appendViews(out);
      for (const playback of leaving) playback.appendViews(out);
      // Last, because a listener may change the World.
      ahead.clear();
      prewarmAfterSeek = false;
      if (isUnstepped) return;
      for (const [e, playback] of playing) if (playback.takeFinished()) onFinished(e);
    },
    prewarmOnNextFrame(): void {
      prewarmAfterSeek = true;
    },
    play(e: EntityId, seconds: number): boolean {
      ahead.set(e, seconds);
      return !playing.get(e)?.ended;
    },
    clear(e?: EntityId): void {
      if (e !== undefined) return void playing.delete(e);
      playing.clear();
      leaving = [];
    },
  };
}
