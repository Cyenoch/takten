import { DataReader, type AssetsApi } from "@takten/assets";
import type { App, FrameInfo } from "@takten/core";
import { Render } from "@takten/render";
import { Particles } from "@takten/particles";
import { onSceneLeave } from "@takten/scene/runtime";
import {
  provideVisualEffects,
  loadCompositions,
  type GraphResources,
  type PluginOptions,
  type VisualEffectsApi,
} from "./layer";
import { validateVfxBudget } from "./budget";
import { createControl } from "./control";
import { compileComposition, createPlayer, reached, type Composition } from "./player";
import type { SpatialFactory, VfxDoc, VfxOptions, VfxStartOptions } from "./types";

function checkOptions(
  { doc, file, resources }: Composition,
  options: VfxOptions,
  controlled: boolean,
) {
  const r = new DataReader(options, file + " play");
  const planar = doc.space === "planar";
  r.only(
    "x",
    "y",
    "seed",
    "clock",
    "layer",
    "placementScale",
    ...(controlled ? ["anchor", "parameters"] : []),
    planar ? "zIndex" : "z",
    "overrides",
  );
  r.at("seed").integer();
  for (const key of ["x", "y", "z", "zIndex"]) r.optional(key, (v) => v.number(), 0);
  r.optional("layer", (v) => v.integer(), 0);
  r.optional("placementScale", (v) => v.number(0), 1);
  r.optional("clock", (v) => v.oneOf(["real", "scaled"]), "real");
  if (!r.has("overrides")) return;
  const ids = doc.layers
    .filter(({ id }) => planar || resources.graphs.programs.get(id)?.emitters[0]?.def.outputs)
    .map(({ id }) => id);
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
  let revision = 0;
  const instances = new Map<ReturnType<typeof createPlayer>, Composition>();
  let detachParticles: (() => void) | undefined;
  const clocks = new Map<
    ReturnType<typeof createPlayer>,
    {
      age: number | undefined;
      from: number;
      elapsed: number;
      duration: number;
      scaled: boolean;
      deviceChanged: boolean;
      control: ReturnType<typeof createControl> | undefined;
    }
  >();
  let spatial: ReturnType<SpatialFactory> | undefined;
  function compile(doc: VfxDoc, file: string, resources: GraphResources) {
    const handles = new Map<string, number>();
    const dependencies: number[] = [];
    for (const { source, id } of doc.layers) {
      if ("program" in source) {
        for (const profile of resources.profiles.values()) {
          const outputs = profile.graphs.programs.get(id)?.emitters[0]?.def.outputs;
          for (const output of outputs ?? []) {
            if (output.kind === "mesh") dependencies.push(assets.byPath("model3d", output.model));
            else if (output.texture) dependencies.push(assets.byPath("texture", output.texture));
          }
        }
        continue;
      }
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
        if (typeof texture === "object") {
          for (const frame of texture.frames) dependencies.push(assets.byPath("texture", frame));
        } else if (texture) dependencies.push(assets.byPath("texture", texture));
      }
    }
    return {
      composition: compileComposition(
        doc,
        file,
        handles,
        resources.portable?.revision ?? ++revision,
        resources,
      ),
      dependencies,
    };
  }

  function validate({ doc, file, resources }: Composition, input?: VfxStartOptions) {
    if (doc.space === "planar" || resources.graphs.programs.size) {
      const { effects } = app.get(Particles);
      for (const [tier, profile] of resources.profiles)
        validateVfxBudget(
          profile.doc,
          file,
          (source) =>
            effects.require(
              typeof source === "string" ? effects.file(source) : effects.register(source),
            ),
          input?.overrides,
          profile.graphs.programs,
          tier,
        );
    }
    if (doc.space === "spatial") {
      if (!options.spatial) throw new Error(file + " requires spatial effects");
      spatial ??= options.spatial(app);
      const disabled = app.tryGet(Render)?.spatial.kind === "disabled";
      for (const { graphs, doc: profile } of resources.profiles.values()) {
        for (const { id, source } of profile.layers) {
          if (!("program" in source)) continue;
          const outputs = graphs.programs.get(id)?.emitters[0]?.def.outputs;
          if (!outputs) continue;
          if (disabled || !spatial.bindRecipe)
            throw new Error(file + " layer " + id + " requires spatial recipe rendering");
          const definition =
            (source.program.library ?? file) +
            ".definitions." +
            source.program.id +
            ".recipe.outputs";
          for (const [index, output] of outputs.entries()) {
            if (output.kind === "mesh")
              spatial.validate(
                { model: output.model, slot: output.slot },
                definition + "[" + index + "].slot",
              );
          }
        }
      }
      if (disabled || !spatial.bindProgram) {
        for (const { doc } of resources.profiles.values()) {
          for (const { source, id } of doc.layers) {
            if (!("program" in source) || !source.output) continue;
            const at = file + " layer " + id + " source.output";
            if (disabled) throw new Error(at + " requires graphics3D and spatial rendering");
            if (source.execution !== "compute" || input?.anchor)
              throw new Error(at + " requires a spatial provider with bindProgram");
          }
        }
      }
      for (const { source, id } of doc.layers) {
        if ("recipe" in source || "particle" in source || "program" in source) continue;
        spatial!.validate(source, file + " layer " + id);
      }
    }
  }
  function device() {
    const render = app.tryGet(Render);
    const capabilities = app.providedContracts().find(({ service }) => service.key === Render.key)
      ?.capabilities.extra;
    return {
      compute: render?.backend === "webgpu" && !!capabilities?.particleCompute,
      fallback: !!capabilities?.webgl2Fallback,
      reason: (render as { fallbackReason?: string } | undefined)?.fallbackReason,
    };
  }
  const { binding, prepare, release } = loadCompositions(
    assets,
    options,
    device,
    compile,
    (composition) => {
      for (const [tier, profile] of composition.resources.profiles) {
        for (const { id, source } of profile.doc.layers) {
          if (!("program" in source) || source.execution !== "compute") continue;
          const issue = app.get(Particles).computeLayerIssue(profile.graphs.programs.get(id)!);
          if (issue) throw new Error(composition.file + " layer " + id + " " + tier + " " + issue);
        }
      }
      validate(composition);
    },
  );
  function select(composition: Composition): Composition {
    const { resources, file } = composition;
    const quality = app.tryGet(Render)?.quality ?? "high";
    const profile = resources.profiles.get(quality) ?? resources.profiles.get("high")!;
    return profile === resources.profiles.get("high")
      ? composition
      : compileComposition(profile.doc, file, composition.handles, composition.revision, {
          ...resources,
          graphs: profile.graphs,
        });
  }
  function start(
    handle: number,
    input: VfxStartOptions,
    mode: "preview" | "play" | "controlled" | "replay",
  ) {
    const composition = binding.getReady(handle);
    if (!composition)
      throw new Error(
        assets.nameOf(handle) + ": wait for the composition and its dependencies before playback",
      );
    const render = app.tryGet(Render);
    const instance = select(
      render?.backend === "webgl2" ? (composition.resources.portable ?? composition) : composition,
    );
    const portable = instance.resources.portable;
    if (mode === "play" && composition.doc.lifetime)
      throw new Error(composition.file + ": sustained effects require start()");
    checkOptions(instance, input, mode === "controlled" || mode === "replay");
    validate(instance, input);
    if (composition.doc.space === "spatial")
      spatial!.validateLayer(input.layer ?? 0, composition.file);
    if (instances.size >= 128)
      throw new Error(composition.file + ": at most 128 concurrent effects");
    const player = createPlayer(
      instance,
      input,
      app.tryGet(Particles),
      spatial,
      () => {
        clocks.get(player)?.control?.retire();
        instances.delete(player);
        clocks.delete(player);
      },
      portable && (() => (render?.backend === "webgl2" ? select(portable) : undefined)),
    );
    const control =
      mode === "controlled" ? createControl(app, instance, input, spatial, player) : undefined;
    instances.set(player, composition);
    if (player.usesParticles)
      detachParticles ??= app.get(Particles).onClear(() => {
        for (const instance of instances.keys()) if (instance.usesParticles) instance.cancel();
      });
    if (mode === "play" || mode === "controlled")
      clocks.set(player, {
        control,
        age: undefined,
        from: 0,
        elapsed: 0,
        duration: composition.timeline.duration,
        scaled: input.clock === "scaled",
        deviceChanged: false,
      });
    return { player, control, instance };
  }
  const api: VisualEffectsApi = {
    prepare,
    trace(handle, options, trace) {
      const resolved =
        typeof options === "function"
          ? options({
              ...binding.getReady(handle)?.resources.graphs.parameters,
              ...trace.parameters,
            })
          : options;
      const input = { ...resolved, ...(trace.parameters && { parameters: trace.parameters }) };
      const { player, instance } = start(handle, input, "replay");
      try {
        return createControl(app, instance, input, spatial, player).trace(trace);
      } catch (error) {
        player.cancel();
        throw error;
      }
    },
    preview(handle, input) {
      if (!("inspect" in input)) return start(handle, input, "preview").player;
      for (const [player, { control }] of clocks) {
        if (control?.instance !== input) continue;
        if (instances.get(player) !== binding.getReady(handle)) break;
        return control.preview(start(handle, control.options, "replay").player);
      }
      throw new Error(assets.nameOf(handle) + ": retired or incompatible VFX history");
    },
    play: (handle, input) => start(handle, input, "play").player.cancel,
    start: (handle, input) => start(handle, input, "controlled").control!.instance,
  };
  let step = 0;
  function clear() {
    step = 0;
    for (const instance of instances.keys()) instance.cancel();
  }
  let quality: ReturnType<SpatialFactory>["quality"] | undefined;
  // All plays share admission. Settle births before each window boundary, then
  // release expired windows before allowing births exactly at that instant.
  let sampleSpatial: ((real: number, scaled: number, last: boolean) => void) | undefined;
  function settleParticleBoundaries(real: number, scaled: number, scaledRate: number) {
    let previous = 0;
    for (;;) {
      let fraction = Infinity;
      for (const [player, clock] of clocks) {
        const end = player.nextParticleBoundary;
        if (end === undefined || !clock.elapsed || !reached(clock.from + clock.elapsed, end))
          continue;
        fraction = Math.min(fraction, (end - clock.from) / clock.elapsed);
      }
      if (!Number.isFinite(fraction)) return previous;
      fraction = Math.min(1, Math.max(previous, fraction));
      for (const [player, clock] of clocks) {
        if (!clock.elapsed || !player.usesParticles) continue;
        player.sampleBefore(clock.from + fraction * clock.elapsed, clock.scaled ? scaledRate : 1);
      }
      const span = fraction - previous;
      if (span > 0) sampleSpatial?.(span * real, span * scaled, false);
      previous = fraction;
      app.get(Particles).flushControls();
      for (const [player, clock] of clocks) {
        if (!clock.elapsed || !player.usesParticles) continue;
        player.expire(clock.from + fraction * clock.elapsed);
      }
    }
  }
  function advanceClocks(real: number, scaled: number, last: boolean) {
    const scaledRate = scaled && real ? scaled / real : 1;
    for (const clock of clocks.values()) {
      clock.from = clock.age ?? 0;
      clock.elapsed =
        clock.age === undefined || clock.control?.instance.state === "held"
          ? 0
          : clock.scaled
            ? scaled
            : real;
      clock.control?.prepareAnchor(clock.elapsed, real, last);
    }
    const settled =
      detachParticles && (!last || clocks.size > 1 || sampleSpatial)
        ? settleParticleBoundaries(real, scaled, scaledRate)
        : 0;
    for (const [player, clock] of clocks) {
      // A newly triggered play first appears at age zero on the displayed frame.
      const first = clock.age === undefined;
      if (!last && first) continue;
      if (!first && clock.control?.instance.state === "held") continue;
      clock.age = clock.from + clock.elapsed;
      const rate = clock.scaled ? scaledRate : 1;
      if (clock.control) clock.control.advance(clock.age, first ? 0 : real, first ? 0 : scaled);
      else if (reached(clock.age, clock.duration)) player.cancel();
      if (!clocks.has(player)) continue;
      if (last) player.sample(clock.age, undefined, rate);
      else if (clock.elapsed && player.usesParticles) player.sampleBefore(clock.age, rate);
    }
    sampleSpatial?.((1 - settled) * real, (1 - settled) * scaled, last);
    if (!last && detachParticles) app.get(Particles).flushControls();
  }
  function frame(frame: FrameInfo) {
    for (const player of instances.keys()) {
      if (!player.refreshDevice()) continue;
      const clock = clocks.get(player);
      if (clock) clock.deviceChanged = true;
    }
    for (const clock of clocks.values()) clock.control?.updateAnchor(frame.alpha, frame.realDt);
    if (quality !== spatial?.quality) {
      // Release all previous allocations before any play competes for the new tier.
      if (quality !== undefined)
        for (const [player, clock] of clocks)
          if (
            instances.get(player)?.doc.space === "spatial" &&
            (!clock.control || clock.control.instance.state === "running")
          )
            player.releaseSpatial();
      quality = spatial?.quality;
    }
    sampleSpatial =
      detachParticles && clocks.size ? app.get(Particles).beginSpatialFrame?.(frame) : undefined;
    if (step || app.executionPhase !== "playing") advanceClocks(step, step, true);
    else if (clocks.size) app.time.forEachFramePart(advanceClocks);
    step = 0;
  }
  const leave = app.plugins.includes("scenes") ? onSceneLeave(app, clear) : undefined;
  const detachSeek = app.onTimelineSeek((delta) => {
    if (delta === 1 && app.executionPhase === "stepping_once") step += app.stepDt;
    else clear();
  });
  return {
    api,
    frame,
    finish() {
      for (const clock of clocks.values()) {
        clock.control?.finish(clock.deviceChanged);
        clock.deviceChanged = false;
      }
    },
    retireReplacedModels() {
      // Assets publishes staged reloads after sampling. Retire stale copies before Pixi rebinds them.
      for (const player of instances.keys()) {
        if (player.currentModels && !player.currentModels()) player.cancel();
      }
    },
    release() {
      leave?.();
      detachSeek();
      detachParticles?.();
      clear();
      release();
    },
  };
}

export function visualEffectsPlugin(options: PluginOptions = {}) {
  return provideVisualEffects(options, service);
}
