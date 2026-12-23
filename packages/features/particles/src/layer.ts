import { Assets, DataReader, type AssetsApi, type DataFiles } from "@takten/assets";
import { CurrentApp, type App, type AppBuilder } from "@takten/core";
import { readCurve, readGradient, type Curve, type Gradient } from "@takten/tween";
import { Context, Effect, FiberSet, Layer } from "effect";

import { readEffect, type NamedCurves, type ParticleEffectDef } from "./effect";
import { CURVE, FLAT_CURVE, GRADIENT, pathIn, WHITE_GRADIENT } from "./namedCurves";
import type { ParticlesApi } from "./plugin";

export class Particles extends Context.Service<Particles, ParticlesApi>()(
  "@takten/particles/Particles",
) {}

/**
 * Loads the curve and gradient files an effect file names before the effect is read, so that reading stays
 * synchronous. Each file is read once and kept: they are small.
 */
export function createNamedCurves(files: DataFiles | undefined) {
  const loaded = new Map<string, Curve | Gradient>();
  const named: NamedCurves = {
    // Effect files load theirs before they are read.
    curve: (r) => loaded.get(pathIn(r, CURVE)) as Curve,
    gradient: (r) => loaded.get(pathIn(r, GRADIENT)) as Gradient,
  };
  const load = (path: string, read: (r: DataReader) => Curve | Gradient) =>
    Effect.gen(function* () {
      if (!files || loaded.has(path)) return;
      const text = yield* files.fetchText(path);
      const parsed = yield* Effect.try({
        try: () => read(new DataReader(JSON.parse(text), `"${path}"`)),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      loaded.set(path, parsed);
    });

  /** Loads what an effect names. All of the effect is checked before the first file is fetched. */
  const prepare = (effect: DataReader): Effect.Effect<void, unknown> =>
    Effect.gen(function* () {
      const wanted: [string, (r: DataReader) => Curve | Gradient][] = [];
      yield* Effect.try({
        try: () =>
          readEffect(effect, {
            curve(r) {
              wanted.push([pathIn(r, CURVE), readCurve]);
              return FLAT_CURVE;
            },
            gradient(r) {
              wanted.push([pathIn(r, GRADIENT), readGradient]);
              return WHITE_GRADIENT;
            },
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      yield* Effect.forEach(wanted, ([file, read]) => load(file, read), {
        concurrency: "unbounded",
      });
    });

  const effectFiles: DataFiles | undefined = files && {
    fetchText: (path) =>
      Effect.gen(function* () {
        const text = yield* files.fetchText(path);
        const reader = yield* Effect.try({
          try: () => new DataReader(JSON.parse(text), `"${path}"`),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        yield* prepare(reader);
        return text;
      }),
  };
  return { named, files: effectFiles, prepare };
}

export interface BuiltParticlesService {
  readonly api: Omit<ParticlesApi, "replaceEffect">;
  readonly release: () => void;
  readonly replaceEffect: (path: string, def: ParticleEffectDef) => Effect.Effect<void, unknown>;
}

export function provideParticles(
  b: AppBuilder<any, any>,
  make: (app: App, assets: AssetsApi) => BuiltParticlesService,
): void {
  b.provide(Particles, {
    backend: "builtin",
    capabilities: { deterministic: true, rollback: true },
    layer: Layer.effect(
      Particles,
      Effect.gen(function* () {
        const app = yield* CurrentApp;
        const assets = yield* Assets;
        const built = make(app, assets);
        yield* Effect.addFinalizer(() => Effect.sync(() => built.release()));
        const runPromise = yield* FiberSet.makeRuntimePromise();
        // Preserve live service getters until the scoped renderer is available.
        return Object.assign(built.api, {
          replaceEffect: (path: string, def: ParticleEffectDef) =>
            runPromise(built.replaceEffect(path, def)),
        });
      }),
    ),
  });
}

export function runReplaceEffect(
  path: string,
  def: ParticleEffectDef,
  check: (r: DataReader) => void,
  prepare: (r: DataReader) => Effect.Effect<void, unknown>,
  commit: (r: DataReader) => void,
  nextCall: () => number,
  replacedBy: Map<string, number>,
): Effect.Effect<void, unknown> {
  return Effect.gen(function* () {
    const read = () => new DataReader(def, `"${path}"`);
    yield* Effect.try({
      try: () => check(read()),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const call = nextCall();
    yield* prepare(read());
    // A later one whose curves arrived first counts.
    if (call < (replacedBy.get(path) ?? 0)) return;
    replacedBy.set(path, call);
    commit(read());
  });
}
