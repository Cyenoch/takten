import type { EntityId } from "@takten/ecs";
import { createDataAssets, DataReader, type DataFiles } from "@takten/assets";
import type { App, Plugin } from "@takten/core";
import { Render } from "@takten/render";

import { DEFAULT_BUDGETS, ParticleBudget, type ParticleBudgets } from "./budget";
import { ParticleEmitter, SimParticles } from "./components";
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
import { createShots } from "./shots";
import { createSimViews, simParticlesSystem, validateSimParticleAttachments } from "./sim";
import type { ParticleView } from "./view";

export { Particles };

export interface ParticlesApi {
  /** Effects from files or from code. */
  readonly effects: ParticleEffects;
  /** For renderers: everything to draw this frame. */
  readonly views: readonly ParticleView[];
  /** Queues a non-looping effect from presentation code. Uses real time by default. */
  burst(effect: number, options?: BurstOptions): void;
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
  /** Loads `.particle.json` effect files. Without it only TypeScript recipes (`defineEffect` / `inline`) work. */
  readonly platform?: DataFiles;
  /** TypeScript particle recipes (`defineEffect` / `extendEffect`) to register synchronously at startup. */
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

/** Emits and moves particles. Add the renderer's plugin as well (`pixiParticles()`) to see them. */
export function particlesPlugin(options: ParticlesPluginOptions = {}): Plugin {
  return {
    name: "particles",
    requires: ["transform", "assets"],
    build(b) {
      const views: ParticleView[] = [];
      const listeners = new Set<(entity: EntityId) => void>();
      let clear: ParticlesApi["clear"] = () => {};
      let play: ParticlesApi["play"] = () => true;
      let burst: ReturnType<typeof createShots>["burst"];
      // Without the check on `inline`, which effects in files may give curve files to. Set before systems are made.
      let loaded: ParticleEffects | undefined;

      b.component(ParticleEmitter, SimParticles).event(PlayEffect);
      // The simulation uses the effects only, which never change once they are there, except in an editor.
      provideParticles(b, (app, assets) => {
        // Without a renderer nothing loads images, and nothing needs them. It may start after the first effects.
        const isDrawn = app.plugins.includes("render");
        /** Which call of `replaceEffect` each file is from. */
        const replacedBy = new Map<string, number>();
        let calls = 0;
        const curves = createNamedCurves(options.platform);
        const registered = new Map<string, { readonly handle: number; readonly key: string }>();
        const parseWith = (r: DataReader, named: typeof curves.named): ParticleEffect => {
          // File data is checked by prepare before it reaches this parser.
          const effect = readEffect(r, named, true);
          // `whenLoaded` of an effect waits for what is asked for here: its images, and the effect after it.
          if (isDrawn) for (const path of effect.textures) assets.byPath("texture", path);
          const next = effect.onDeath?.effect;
          if (typeof next === "string") effects.file(next);
          else if (next) effects.register(next);
          return effect;
        };
        const parse = (r: DataReader): ParticleEffect => parseWith(r, curves.named);
        const dataAssets = createDataAssets<ParticleEffectDef, ParticleEffect>(
          assets,
          "particle",
          parse,
          curves.files,
        );
        const registerNamed = (name: string, def: ParticleEffectDef): number => {
          if (name.trim().length === 0) {
            throw new Error("[particles] register: effect name must be a non-empty string");
          }
          // Validate before JSON.stringify so NaN/Infinity or invalid fields fail explicitly.
          readEffect(new DataReader(def, `"${name}"`), noNames, true);
          const key = JSON.stringify(def);
          const existing = registered.get(name);
          if (existing) {
            if (existing.key === key) return assets.byPath("particle", name);
            throw new Error(
              `[particles] effect "${name}" is already registered with a different definition`,
            );
          }
          const handle = dataAssets.replace(name, () =>
            parseWith(new DataReader(def, `"${name}"`), noNames),
          );
          registered.set(name, { handle, key });
          return handle;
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
          inline(def) {
            readEffect(new DataReader(def, "inline particle"), noNames, true);
            return dataAssets.inline(def);
          },
          register,
          handle(name) {
            const entry = registered.get(name);
            if (!entry) {
              throw new Error(
                `[particles] effect "${name}" is not registered; pass it to particlesPlugin({ effects }) or call effects.register(...)`,
              );
            }
            return entry.handle;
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
              registerNamed(name, entry);
            }
          } else {
            for (const [name, def] of Object.entries(options.effects)) {
              registerNamed(name, def);
            }
          }
        }
        return {
          release: () => effects.release(),
          replaceEffect: (path, def) =>
            runReplaceEffect(
              path,
              def,
              (r) => readEffect(r, checkedNames),
              curves.prepare,
              (r) => {
                const handle = effects.replace(path, () => parse(r));
                if (registered.has(path))
                  registered.set(path, { handle, key: JSON.stringify(def) });
              },
              () => ++calls,
              replacedBy,
            ),
          api: {
            effects,
            views,
            burst: (effect, options = {}) => burst(effect, options),
            play: (emitter, seconds) => play(emitter, seconds),
            clear: (emitter) => clear(emitter),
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
        const budget = new ParticleBudget({ ...DEFAULT_BUDGETS, ...options.budget });
        const shared = { app, effects, budget, walls: options.walls?.(app) };
        const emitters = createEmitters(app, shared, (entity) => {
          for (const listener of listeners) listener(entity);
        });
        const shots = createShots(app, shared);
        burst = shots.burst;
        const simViews = createSimViews(app, effects);
        // The views of the presentation come first, the ones of `SimParticles` after them.
        let presentation = 0;
        let pendingStepDt = 0;
        play = emitters.play;
        clear = (emitter) => {
          emitters.clear(emitter);
          if (emitter !== undefined) return;
          shots.clear();
          views.length = 0;
          presentation = 0;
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
          let alive = 0;
          for (let i = 0; i < presentation; i++) alive += (views[i] as ParticleView).count;
          budget.begin(render?.quality ?? "high", alive);
          views.length = 0;
          shots.update(frame, views);
          emitters.update(frame, views);
          presentation = views.length;
          simViews(frame, views);
          shots.deliverContacts();
        };
      });
    },
  };
}
