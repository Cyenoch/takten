import type { EntityId } from "@takten/ecs";
import { createDataAssets, DataReader, type DataFiles } from "@takten/assets";
import type { AnyAppBuilder, App, Plugin, FrameInfo } from "@takten/core";
import { Render } from "@takten/render";

import { DEFAULT_BUDGETS, ParticleBudget, type ParticleBudgets } from "./budget";
import type { SpatialParticleApi, SpatialParticleFactory } from "./spatial";
import { ParticleEmitter3D, ParticleEmitter, SimParticles } from "./components";
import {
  effectNameOf,
  readEffect,
  type DefinedParticleEffect,
  type ParticleEffect,
  type ParticleEffectDef,
} from "./effect";
import { createEmitters, type ParticleEffects } from "./emitters";
import type { ParticleWalls } from "./kernel";
import { createNamedCurves, Particles, provideParticles, runReplaceEffect } from "./layer";
import { whyMissing } from "./missing";
import { checkedNames, noNames } from "./namedCurves";
import { PlayEffect, type BurstOptions } from "./playEffect";
import { createShots, particleRenderer, type ControlledBurst } from "./shots";
import { createSimViews, simParticlesSystem, validateSimParticleAttachments } from "./sim";
import type { ParticleView, ProgramQuad } from "./view";
import type { ParticleProgramScene } from "./program/runtime";
import type { ParticleComputeOptions, ParticleExecution } from "./program/compute";
import type { CompiledParticleProgram } from "./program/compile";

export { Particles };

export interface ParticlesApi extends SpatialParticleApi {
  /** True while the renderer has a qualified spatial compute device. */
  readonly computeAvailable: boolean;
  /** Check a composed layer without allocating device buffers or starting playback. */
  computeLayerIssue(program: CompiledParticleProgram): string | undefined;
  /** A presentation timeline with scene-local particle channels and shared admission. */
  programScene(): ParticleProgramScene;
  /** Draw live rows as planar quads until the returned release function is called. */
  bindProgram(output: ProgramQuad): () => void;
  /** Isolated channels, fixed visual ticks and the same admission budget as ordinary bursts. */
  compute(program: CompiledParticleProgram, options?: ParticleComputeOptions): ParticleExecution;
  /** Effects from files or from code. */
  readonly effects: ParticleEffects;
  /** For renderers: everything to draw this frame. */
  readonly views: readonly ParticleView[];
  /** Queues a non-looping effect from presentation code. Uses real time by default. */
  burst(effect: number, options?: BurstOptions): void;
  /** Sample simultaneous, non-looping copies on a shared local timeline. */
  control(effect: number, copies: readonly BurstOptions[]): ControlledBurst;
  /** Capture the loaded recipe and its death chain now. Each call later creates an independent group. */
  prepareControl(effect: number): (copies: readonly BurstOptions[]) => ControlledBurst;
  /** Apply pending samples and update costs between timeline boundaries. Ordinary playback waits for the frame. */
  flushControls(): void;
  /** Share VFX window boundaries with ordinary spatial effects before each admission pass. */
  readonly beginSpatialFrame?: (
    frame: FrameInfo,
  ) => (real: number, scaled: number, last: boolean) => void;
  /**
   * For editors: shows another version of an effect file, such as one with unsaved changes. Emitters that play it
   * go on as if they had always played this one. Rejects, and changes nothing, if the effect is not valid.
   */
  replaceEffect(path: string, def: ParticleEffectDef): Promise<void>;
  /**
   * For editors, whose World is never stepped: the effect of this `ParticleEmitter` plays so many seconds more in the
   * next frame, while the rest stands still. False once an effect that does not loop has ended, which `onFinished`
   * does not hear of.
   */
  play(emitter: EntityId, seconds: number): boolean;
  /**
   * Removes every particle of the presentation, e.g. when a level ends. With an emitter only its own, and its effect
   * starts again.
   */
  clear(emitter?: EntityId): void;
  /** Called synchronously after a global clear, even when there were no particles. Returns an unsubscribe function. */
  onClear(listener: () => void): () => void;
  /**
   * Called during a frame when the effect of a `ParticleEmitter` that does not loop has ended and its last particle
   * is gone. Presentation only: it happens at another step on every machine. Returns a function that stops it.
   */
  onFinished(listener: (entity: EntityId) => void): () => void;
}

/** TypeScript particle recipes passed to `particlesPlugin({ effects })` for synchronous startup registration. */
export type ParticleEffectsInput =
  Readonly<Record<string, ParticleEffectDef>> | readonly DefinedParticleEffect[];

export interface ParticlesPluginOptions {
  readonly spatial?: SpatialParticleFactory;
  /** Loads `.particle.json` effect files. Without it only TypeScript recipes (`defineEffect` / `inline`) work. */
  readonly platform?: DataFiles;
  /** Register recipes synchronously at startup. Request their textures and children on first use. */
  readonly effects?: ParticleEffectsInput;
  /**
   * Most presentation particles alive at once, by the renderer's quality tier; default 600, 1200 and 2500.
   * `SimParticles` are not counted and never left out.
   */
  readonly budget?: Partial<ParticleBudgets>;
  /**
   * What presentation particles with `collision.walls` bounce off, e.g. `tileParticleWalls` of `@takten/tilemap`.
   * It must only read. `SimParticles` use the colliders of `physics2dPlugin` instead.
   */
  readonly walls?: (app: App) => ParticleWalls;
}

const configurations = new WeakMap<AnyAppBuilder, ParticlesPluginOptions>();

/** Inspect a configured game after checkCapabilities has installed its default plugins. */
export function configuredParticles(builder: AnyAppBuilder): ParticlesPluginOptions | undefined {
  return configurations.get(builder);
}

/** Emits and moves particles. Add the renderer's plugin as well (`pixiParticles()`) to see them. */
export function particlesPlugin(options: ParticlesPluginOptions = {}): Plugin {
  return {
    name: "particles",
    requires: options.spatial ? ["transform", "assets", "transform3D"] : ["transform", "assets"],
    build(b) {
      configurations.set(b, options);
      const views: ParticleView[] = [];
      const listeners = new Set<(entity: EntityId) => void>();
      const clearListeners = new Set<() => void>();
      let clear: ParticlesApi["clear"] = () => {};
      let play: ParticlesApi["play"] = () => true;
      let shots: ReturnType<typeof createShots>;
      let spatial: ReturnType<SpatialParticleFactory> | undefined;
      function spatialApi() {
        if (!spatial)
          throw new Error(
            "[particles] configure particlesPlugin({ spatial: spatialParticles(recipes) }) first",
          );
        return spatial;
      }
      let flushControls: ParticlesApi["flushControls"];
      let coordinated: FrameInfo | undefined;
      let pendingStepDt = 0;
      // Without the check on `inline`, which effects in files may give curve files to. Set before systems are made.
      let loaded: ParticleEffects | undefined;

      b.component(ParticleEmitter, SimParticles).event(PlayEffect);
      if (options.spatial) {
        if (b.has("transform3D.simulation")) b.component(ParticleEmitter3D);
        else b.presentationComponent(ParticleEmitter3D);
      }
      // The simulation uses the effects only, which never change once they are there, except in an editor.
      provideParticles(b, (app, assets) => {
        spatial = options.spatial?.(app, () => shots.programScene(), options.budget);
        // Without a renderer nothing loads images, and nothing needs them. It may start after the first effects.
        const isDrawn = app.plugins.includes("render");
        /** Which call of `replaceEffect` each file is from. */
        const replacedBy = new Map<string, number>();
        let calls = 0;
        const curves = createNamedCurves(options.platform);
        const registered = new Map<string, { key: string; pending?: ParticleEffect }>();
        const withDependencies = (effect: ParticleEffect): ParticleEffect => {
          // `whenLoaded` of an effect waits for what is asked for here: its images, and the effect after it.
          if (isDrawn) for (const path of effect.textures) assets.byPath("texture", path);
          const next = effect.onDeath?.effect;
          if (typeof next === "string") effects.file(next);
          else if (next) effects.register(next);
          return effect;
        };
        const parse = (r: DataReader): ParticleEffect =>
          withDependencies(readEffect(r, curves.named, true));
        const dataAssets = createDataAssets<ParticleEffectDef, ParticleEffect>(
          assets,
          "particle",
          parse,
          curves.files,
        );
        const declare = (name: string, def: ParticleEffectDef): void => {
          if (name.trim().length === 0) {
            throw new Error("[particles] register: effect name must be a non-empty string");
          }
          // Validate before JSON.stringify so NaN/Infinity or invalid fields fail explicitly.
          const effect = readEffect(new DataReader(def, `"${name}"`), noNames, true);
          const key = JSON.stringify(def);
          const existing = registered.get(name);
          if (existing) {
            if (existing.key === key) return;
            throw new Error(
              `[particles] effect "${name}" is already registered with a different definition`,
            );
          }
          // The simulation can read the recipe immediately, even if its images are in a later subpackage.
          dataAssets.replace(name, () => effect);
          const needsAssets = effect.onDeath || (isDrawn && effect.textures.length > 0);
          registered.set(name, needsAssets ? { key, pending: effect } : { key });
        };
        const registerNamed = (name: string, def: ParticleEffectDef): number => {
          declare(name, def);
          return effects.file(name);
        };
        const register = (
          nameOrDef: string | ParticleEffectDef | DefinedParticleEffect,
          maybeDef?: ParticleEffectDef,
        ): number => {
          if (typeof nameOrDef === "string") {
            if (maybeDef === undefined) {
              throw new Error(
                `[particles] register("${nameOrDef}"): expected an effect definition`,
              );
            }
            return registerNamed(nameOrDef, maybeDef);
          }
          const name = effectNameOf(nameOrDef);
          if (name !== undefined) return registerNamed(name, nameOrDef);
          readEffect(new DataReader(nameOrDef, "inline particle"), noNames, true);
          return dataAssets.inline(nameOrDef);
        };
        const effects: ParticleEffects = {
          ...dataAssets,
          file(path) {
            const entry = registered.get(path);
            if (!entry?.pending) return dataAssets.file(path);
            // A named child can refer back to an ancestor. Resolve that edge to the existing handle.
            const effect = entry.pending;
            delete entry.pending;
            try {
              return dataAssets.replace(path, () => withDependencies(effect));
            } catch (error) {
              entry.pending = effect;
              throw error;
            }
          },
          inline(def) {
            readEffect(new DataReader(def, "inline particle"), noNames, true);
            return dataAssets.inline(def);
          },
          register,
          handle(name) {
            if (!registered.has(name)) {
              throw new Error(
                `[particles] effect "${name}" is not registered; pass it to particlesPlugin({ effects }) or call effects.register(...)`,
              );
            }
            return effects.file(name);
          },
          require(handle) {
            const effect = dataAssets.get(handle);
            if (!effect) throw new Error(`[particles] ${whyMissing(assets, handle)}`);
            return effect;
          },
        };
        loaded = effects;
        if (options.effects) {
          if (Array.isArray(options.effects)) {
            for (const entry of options.effects) {
              const name = effectNameOf(entry);
              if (name === undefined) {
                throw new Error(
                  "[particles] particlesPlugin({ effects: [...] }) requires named recipes from defineEffect(name, config); pass a { name: effect } record for unnamed recipes",
                );
              }
              declare(name, entry);
            }
          } else {
            for (const [name, def] of Object.entries(options.effects)) {
              declare(name, def);
            }
          }
        }
        return {
          release: () => {
            try {
              clear();
            } finally {
              clearListeners.clear();
              listeners.clear();
              effects.release();
            }
          },
          replaceEffect: (path, def) =>
            runReplaceEffect(
              path,
              def,
              (r) => readEffect(r, checkedNames),
              curves.prepare,
              (r) => {
                effects.replace(path, () => parse(r));
                if (registered.has(path)) registered.set(path, { key: JSON.stringify(def) });
              },
              () => ++calls,
              replacedBy,
            ),
          api: {
            get computeAvailable() {
              return !!particleRenderer(app)?.particleCompute;
            },
            computeLayerIssue(program) {
              const check = particleRenderer(app)?.particleComputeLayerIssue;
              return check ? check(program) : "particle compute device unavailable";
            },
            programScene: () => shots.programScene(),
            prepareEffect3D: (...args) => spatialApi().prepareEffect3D(...args),
            effect3D: (name) => spatialApi().effect3D(name),
            burst3D: (...args) => spatialApi().burst3D(...args),
            bindProgram: (output) => shots.bindProgram(output),
            compute: (program, options) => shots.compute(program, options),
            effects,
            views,
            burst: (effect, options = {}) => shots.burst(effect, options),
            control: (effect, copies) => shots.prepareControl(effect)(copies),
            prepareControl: (effect) => shots.prepareControl(effect),
            flushControls: () => flushControls(),
            beginSpatialFrame:
              spatial &&
              ((frame) => {
                coordinated = frame;
                return spatial!.beginFrame(
                  pendingStepDt ? { ...frame, dt: pendingStepDt, realDt: pendingStepDt } : frame,
                );
              }),
            play: (emitter, seconds) => play(emitter, seconds),
            clear: (emitter) => clear(emitter),
            onClear(listener) {
              clearListeners.add(listener);
              return () => clearListeners.delete(listener);
            },
            onFinished(listener) {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
          },
        };
      });
      // Its own phase after `last`, where this step's global transforms are known.
      b.phase("particles", "last");
      const effectsOf = () => loaded as ParticleEffects;
      b.startup((app) => validateSimParticleAttachments(app, effectsOf()));
      b.system("particles", "particles.sim", (app) => simParticlesSystem(app, effectsOf()));
      b.presentationFrame("particles", (app) => {
        const effects = effectsOf();
        const render = app.tryGet(Render);
        const budget = new ParticleBudget(
          { ...DEFAULT_BUDGETS, ...options.budget },
          () => render?.quality ?? "high",
          render?.effectUsage,
        );
        app.registerBudget("particles", "particles", "count", budget.particleCapacity, () => ({
          used: budget.usedParticles,
          capacity: budget.particleCapacity,
          rejected: budget.particleRejections,
        }));
        app.registerBudget("particles", "trails", "count", budget.trailCapacity, () => ({
          used: budget.trailPoints,
          capacity: budget.trailCapacity,
          rejected: budget.trailRejections,
        }));
        const shared = { app, effects, budget, walls: options.walls?.(app) };
        const emitters = createEmitters(app, shared, (entity) => {
          for (const listener of listeners) listener(entity);
        });
        shots = createShots(app, shared);

        const simViews = createSimViews(app, effects);
        // Controls can change between rendered frames. Count live owners, including hidden children.
        const begin = () =>
          budget.begin(
            render?.quality ?? "high",
            emitters.particles + shots.particles,
            emitters.trailPoints + shots.trailPoints,
          );
        flushControls = () => {
          begin();
          shots.flushControls();
        };
        play = emitters.play;
        clear = (emitter) => {
          emitters.clear(emitter);
          if (emitter !== undefined) return;
          spatial?.clear();
          shots.clear();
          begin();
          if (render) render.effectUsage.trailPoints = 0;
          views.length = 0;
          for (const listener of clearListeners) listener();
        };
        app.onTimelineSeek((deltaSteps) => {
          if (deltaSteps === 1 && app.executionPhase === "stepping_once") {
            pendingStepDt += app.stepDt;
            return;
          }
          pendingStepDt = 0;
          clear();
          emitters.prewarmOnNextFrame();
        });
        return (rawFrame) => {
          const frame =
            pendingStepDt > 0
              ? { ...rawFrame, dt: pendingStepDt, realDt: pendingStepDt }
              : rawFrame;
          pendingStepDt = 0;
          begin();
          views.length = 0;
          if (spatial && coordinated !== rawFrame) {
            const sample = spatial.beginFrame(frame);
            if (app.executionPhase === "playing") {
              app.time.forEachFramePart((real, scaled, last) => {
                sample(real, scaled, last);
                if (!last) shots.flushControls();
              });
            } else sample(frame.realDt, frame.dt, true);
          }
          coordinated = undefined;
          shots.update(frame, views);
          spatial?.finish();
          emitters.update(frame, views);
          simViews(frame, views);
          if (render) render.effectUsage.trailPoints = budget.trailPoints;
          shots.deliverContacts();
        };
      });
    },
  };
}
