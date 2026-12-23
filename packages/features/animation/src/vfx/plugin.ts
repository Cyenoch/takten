import { DataReader, type AssetsApi } from "@takten/assets";
import type { App, FrameInfo } from "@takten/core";
import { Particles } from "@takten/particles";
import { onSceneLeave } from "@takten/scene/runtime";
import {
  provideVisualEffects,
  loadCompositions,
  type PluginOptions,
  type VisualEffectsApi,
} from "./layer";
import { validateVfxBudget } from "./budget";
import { readVfx } from "./document";
import { compileComposition, createPlayer, reached, type Composition } from "./player";
import type { SpatialFactory, VfxDoc, VfxOptions } from "./types";

function checkOptions({ doc, file }: Composition, options: VfxOptions) {
  const r = new DataReader(options, file + " play");
  const planar = doc.space === "planar";
  r.only(
    "x",
    "y",
    "seed",
    "clock",
    "layer",
    "placementScale",
    ...(planar ? ["zIndex", "overrides"] : ["z"]),
  );
  r.at("seed").integer();
  for (const key of ["x", "y", "z", "zIndex"]) r.optional(key, (v) => v.number(), 0);
  r.optional("layer", (v) => v.integer(), 0);
  r.optional("placementScale", (v) => v.number(0), 1);
  r.optional("clock", (v) => v.oneOf(["real", "scaled"]), "real");
  if (!r.has("overrides")) return;
  const ids = doc.layers.map((layer) => layer.id);
  const overrides = r.at("overrides").only(...ids);
  for (const id of ids)
    if (overrides.has(id)) {
      const entry = overrides.at(id).only("sizeScale", "speedScale", "countScale", "tint");
      for (const field of ["sizeScale", "speedScale", "countScale"])
        entry.optional(field, (v) => v.number(0), 1);
      entry.optional("tint", (v) => v.integer(0, 0xffffff), 0xffffff);
    }
}

export function service(app: App, assets: AssetsApi, options: PluginOptions) {
  const instances = new Map<ReturnType<typeof createPlayer>, VfxDoc["space"]>();
  let detachParticles: (() => void) | undefined;
  const clocks = new Map<
    ReturnType<typeof createPlayer>,
    { age: number | undefined; from: number; elapsed: number; duration: number; scaled: boolean }
  >();
  let spatial: ReturnType<SpatialFactory> | undefined;
  function compile(raw: unknown, file: string) {
    const doc = readVfx(raw, file);
    const handles = new Map<string, number>();
    const dependencies: number[] = [];
    for (const { source, id } of doc.layers) {
      if ("recipe" in source || "particle" in source) {
        const effects = app.get(Particles).effects;
        const handle =
          "recipe" in source ? effects.handle(source.recipe) : effects.file(source.particle);
        handles.set(id, handle);
        dependencies.push(handle);
      } else {
        if (!options.spatial) throw new Error(file + " layer " + id + " requires spatial effects");
        if ("model" in source) dependencies.push(assets.byPath("model3d", source.model));
        const texture =
          "model" in source ? source.texture : "plane" in source ? source.plane : source.billboard;
        if (texture) dependencies.push(assets.byPath("texture", texture));
      }
    }
    return { composition: compileComposition(doc, file, handles), dependencies };
  }

  function validate({ doc, file }: Composition, overrides?: VfxOptions["overrides"]) {
    if (doc.space === "planar") {
      const { effects } = app.get(Particles);
      validateVfxBudget(
        doc,
        file,
        (source) =>
          effects.require(
            typeof source === "string" ? effects.file(source) : effects.register(source),
          ),
        overrides,
      );
    } else {
      spatial ??= options.spatial?.(app);
      for (const { source, id } of doc.layers) {
        if ("recipe" in source || "particle" in source) continue;
        spatial!.validate(source, file + " layer " + id);
      }
    }
  }
  const { binding, prepare } = loadCompositions(assets, options, compile, validate);
  function start(handle: number, input: VfxOptions, manual: boolean) {
    const composition = binding.getReady(handle);
    if (!composition)
      throw new Error(
        assets.nameOf(handle) + ": wait for the composition and its dependencies before playback",
      );
    checkOptions(composition, input);
    validate(composition, input.overrides);
    if (composition.doc.space === "spatial")
      spatial!.validateLayer(input.layer ?? 0, composition.file);
    if (instances.size >= 128)
      throw new Error(composition.file + ": at most 128 concurrent effects");
    const player = createPlayer(composition, input, app.tryGet(Particles), spatial, () => {
      instances.delete(player);
      clocks.delete(player);
    });
    instances.set(player, composition.doc.space);
    if (composition.doc.space === "planar")
      detachParticles ??= app.get(Particles).onClear(() => {
        for (const [instance, space] of instances) if (space === "planar") instance.cancel();
      });
    if (!manual)
      clocks.set(player, {
        age: undefined,
        from: 0,
        elapsed: 0,
        duration: composition.timeline.duration,
        scaled: input.clock === "scaled",
      });
    return player;
  }
  const api: VisualEffectsApi = {
    prepare,
    preview: (handle, input) => start(handle, input, true),
    play: (handle, input) => start(handle, input, false).cancel,
  };
  let step = 0;
  function clear() {
    step = 0;
    for (const instance of instances.keys()) instance.cancel();
  }
  let quality: ReturnType<SpatialFactory>["quality"] | undefined;
  // All particle plays share admission. Stop just before the earliest expiry in the
  // frame, then release expired windows before allowing any birth at that instant.
  function settleParticleEnds(scaledRate: number) {
    for (;;) {
      let fraction = Infinity;
      for (const [player, clock] of clocks) {
        const end = player.nextParticleEnd;
        if (end === undefined || !clock.elapsed || !reached(clock.from + clock.elapsed, end))
          continue;
        fraction = Math.min(fraction, (end - clock.from) / clock.elapsed);
      }
      if (!Number.isFinite(fraction)) return;
      for (const [player, clock] of clocks) {
        if (!clock.elapsed || instances.get(player) !== "planar") continue;
        player.sampleBefore(clock.from + fraction * clock.elapsed, clock.scaled ? scaledRate : 1);
      }
      app.get(Particles).flushControls();
    }
  }
  function advanceClocks(real: number, scaled: number, last: boolean) {
    const scaledRate = scaled && real ? scaled / real : 1;
    for (const clock of clocks.values()) {
      clock.from = clock.age ?? 0;
      clock.elapsed = clock.age === undefined ? 0 : clock.scaled ? scaled : real;
    }
    if (!last || clocks.size > 1) settleParticleEnds(scaledRate);
    for (const [player, clock] of clocks) {
      // A newly triggered play first appears at age zero on the displayed frame.
      if (!last && clock.age === undefined) continue;
      clock.age = clock.from + clock.elapsed;
      const rate = clock.scaled ? scaledRate : 1;
      if (reached(clock.age, clock.duration)) player.cancel();
      else if (last) player.sample(clock.age, undefined, rate);
      else if (clock.elapsed && instances.get(player) === "planar")
        player.sampleBefore(clock.age, rate);
    }
    if (!last) app.get(Particles).flushControls();
  }
  function frame(frame: FrameInfo) {
    if (quality !== spatial?.quality) {
      // Release all previous allocations before any play competes for the new tier.
      if (quality !== undefined)
        for (const [player, space] of instances)
          if (space === "spatial" && clocks.has(player)) player.reset();
      quality = spatial?.quality;
    }
    if (step || app.executionPhase !== "playing") advanceClocks(step, step, true);
    else if (detachParticles && clocks.size > 1) app.time.forEachFramePart(advanceClocks);
    else advanceClocks(frame.realDt, frame.dt, true);
    step = 0;
  }
  const leave = app.plugins.includes("scenes") ? onSceneLeave(app, clear) : undefined;
  app.onTimelineSeek((delta) => {
    if (delta === 1 && app.executionPhase === "stepping_once") step += app.stepDt;
    else clear();
  });
  return {
    api,
    frame,
    retireReplacedModels() {
      // Assets publishes staged reloads after sampling. Retire stale copies before Pixi rebinds them.
      for (const player of instances.keys()) {
        if (player.currentModels && !player.currentModels()) player.cancel();
      }
    },
    release() {
      leave?.();
      detachParticles?.();
      clear();
      binding.release();
    },
  };
}

export function visualEffectsPlugin(options: PluginOptions = {}) {
  return provideVisualEffects(options, service);
}
