import { Assets, type AssetsApi, type DataFiles } from "@takten/assets";
import { CurrentApp, FRAME_ORDER, type Plugin } from "@takten/core";
import { Context, Effect, Layer } from "effect";
import type { Composition } from "./player";
import type { service } from "./plugin";
import type { SpatialFactory, VfxDoc, VfxOptions, VfxPreview } from "./types";

export interface VisualEffectsApi {
  play(handle: number, options: VfxOptions): () => void;
  /** Publish a single scratch handle after its complete dependency graph has validated. */
  prepare(doc: VfxDoc, file: string): Effect.Effect<number, unknown>;
  preview(handle: number, options: VfxOptions): VfxPreview;
}

export class VisualEffects extends Context.Service<VisualEffects, VisualEffectsApi>()(
  "@takten/animation/VisualEffects",
) {}

export interface PluginOptions {
  readonly platform?: DataFiles;
  readonly spatial?: SpatialFactory;
}

export function loadCompositions(
  assets: AssetsApi,
  options: PluginOptions,
  compile: (raw: unknown, file: string) => { composition: Composition; dependencies: number[] },
  validate: (composition: Composition) => void,
) {
  const binding = assets.setLoader<Composition>("vfx", {
    load: (file, needs) =>
      Effect.gen(function* () {
        if (!options.platform) return yield* Effect.fail(new Error("Missing platform for " + file));
        const text = yield* options.platform.fetchText(file);
        const { composition, dependencies } = yield* Effect.try({
          try: () => needs(() => compile(JSON.parse(text), file)),
          catch: (cause) => cause,
        });
        yield* assets.whenLoaded(dependencies);
        yield* Effect.try({ try: () => validate(composition), catch: (cause) => cause });
        return composition;
      }),
    // All compiled state belongs to the generation, including its dependency set.
    fileChanged() {},
    unload() {},
  });
  let revision = 0;
  const prepare = Effect.fn("VisualEffects.prepare")(function* (doc: VfxDoc, file: string) {
    const request = ++revision;
    const { composition, dependencies } = yield* Effect.try({
      try: () => compile(doc, file),
      catch: (cause) => cause,
    });
    yield* assets.whenLoaded(dependencies);
    return yield* Effect.try({
      try: () => {
        if (request !== revision) throw new Error(file + ": preview superseded");
        validate(composition);
        return binding.replace("inline:vfx-preview", () => composition, dependencies);
      },
      catch: (cause) => cause,
    });
  });
  return { binding, prepare };
}

export function provideVisualEffects(options: PluginOptions, make: typeof service): Plugin {
  return {
    name: "visualEffects",
    requires: ["assets"],
    build(b) {
      let runtime: ReturnType<typeof service>;
      b.provide(VisualEffects, {
        backend: "builtin",
        capabilities: {
          deterministic: true,
          rollback: true,
          extra: { spatial: !!options.spatial, files: !!options.platform },
        },
        layer: Layer.effect(
          VisualEffects,
          Effect.gen(function* () {
            const app = yield* CurrentApp;
            const assets = yield* Assets;
            runtime = make(app, assets, options);
            yield* Effect.addFinalizer(() => Effect.sync(runtime.release));
            return runtime.api;
          }),
        ),
      });
      b.presentationFrame("visualEffects", () => runtime.frame, FRAME_ORDER.views - 2);
      if (options.spatial)
        b.presentationFrame(
          "visualEffectModels",
          () => runtime.retireReplacedModels,
          FRAME_ORDER.draw - 1,
        );
    },
  };
}
