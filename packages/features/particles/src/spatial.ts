import { Assets, DataReader, validateModelSelection3D, type AssetGroup } from "@takten/assets";
import type { App, FrameInfo } from "@takten/core";
import { onSceneLeave } from "@takten/scene/runtime";
import { Read, type EntityId } from "@takten/ecs";
import {
  bindParticles3D,
  validateParticleBindings3D,
  type ParticleRows3D,
  type ParticleOutput3D,
  type ParticleBinding3D,
} from "@takten/graphics3d";
import { affine3D, hashString, type Affine3D, type Vec3 } from "@takten/math";
import { Render, trackRenderTimeline } from "@takten/render";
import {
  currentTransform3D,
  sampleTransform3D,
  Transform3D,
  transform3DRevision,
} from "@takten/transform";
import { ParticleEmitter3D } from "./components";
import { DEFAULT_BUDGETS, ParticleBudget, type ParticleBudgets } from "./budget";
import {
  defineEffect3D,
  effect3DAssets,
  effect3DRevision,
  type Effect3DRecipe,
  type ParticleVisual3D,
  type SpatialOverrides,
} from "./recipe3D";
import { compileParticleProgram, type CompiledParticleProgram } from "./program/compile";
import {
  ProgramScene,
  type ParticleProgramScene,
  type ProgramPlayOptions,
  type ProgramView,
} from "./program/runtime";
import { HZ } from "./program/emission";
import type { ProgramSource } from "./program/sources";

export interface SpatialBurstOptions
  extends SpatialOverrides, Pick<ProgramPlayOptions, "onEvent" | "sourceHistory"> {
  readonly clock?: "scaled" | "real";
}
export interface SpatialBurst {
  readonly rows: ProgramView;
  cancel(): void;
  readonly cost: {
    readonly requested: number;
    readonly admitted: number;
    readonly dropped: number;
    readonly queries: number;
    readonly bytes: number;
    readonly work: number;
    readonly revisionBytes: number;
    readonly reason?: string;
  };
}
export interface ParticlePreparation3D {
  readonly roots: AssetGroup["roots"];
  readonly outputs: readonly ParticleVisual3D["kind"][];
  readonly programRevision: string;
  /** The renderer calls this only while holding the selected output assets. */
  sample(): readonly ParticleBinding3D[];
}

export interface SpatialParticleApi {
  /** Resolve a registered recipe on an independent CPU timeline and output budget. */
  prepareEffect3D(name: string, space: "local" | "world"): ParticlePreparation3D;
  effect3D(name: string): number;
  burst3D(
    handle: number,
    origin: Readonly<Vec3>,
    seed: number,
    overrides?: SpatialBurstOptions,
  ): SpatialBurst;
}
export type SpatialParticleFactory = ((
  app: App,
  scene: () => ParticleProgramScene,
  budgets?: Partial<ParticleBudgets>,
) => SpatialParticleApi & {
  beginFrame(frame: FrameInfo): (real: number, scaled: number, last: boolean) => void;
  finish(): void;
  clear(): void;
}) & { readonly programs: readonly (readonly [string, string])[] };

function spatialOutputs(
  app: App,
  rows: ParticleRows3D,
  outputs: readonly ParticleVisual3D[],
  layer: number,
  scratch: boolean,
) {
  const assets = app.get(Assets);
  return outputs.map((output, index): Exclude<ParticleOutput3D, { kind: "light" }> => {
    const { blend, sourceAlpha } = output;
    const common = { blend, sourceAlpha, layer, color: "color", opacity: "opacity" };
    if (output.kind === "mesh") {
      const model = assets.byPath("model3d", output.model, scratch);
      const { spatial } = app.get(Render);
      const descriptor = spatial.kind !== "disabled" && spatial.model(model);
      const where = rows.emitter + ".outputs[" + index + "]";
      if (!descriptor) throw new Error(where + ".model: model not loaded: " + output.model);
      validateModelSelection3D(where + ".slot", descriptor, {
        scene: descriptor.defaultScene,
        material: output.slot,
      });
      return { ...common, kind: "mesh", model, slot: output.slot, lit: output.lit, size: "size" };
    }
    const texture = output.texture ? assets.byPath("texture", output.texture, scratch) : undefined;
    if (output.kind === "beam")
      return { ...common, texture, kind: "beam", to: output.endAttribute, width: output.width };
    if (output.kind === "ribbon")
      return {
        ...common,
        texture,
        kind: "ribbon",
        edge: output.edgeAttribute,
        edgeWidth: output.width,
        maxPoints: output.length,
      };
    return {
      ...common,
      kind: output.kind === "plane" ? "quad" : "billboard",
      texture,
      size: "size",
    };
  });
}

export function bindSpatialProgram(
  app: App,
  rows: ParticleRows3D,
  outputs: readonly ParticleVisual3D[],
  layer: number,
) {
  return bindParticles3D(app, rows, spatialOutputs(app, rows, outputs, layer, false));
}

/** A delayed or stationary source must still exercise the beam and ribbon layouts. */
function sampleOutputs(
  app: App,
  name: string,
  plan: CompiledParticleProgram,
  sources: Readonly<Record<string, ProgramSource>>,
  budgets: Partial<ParticleBudgets> | undefined,
) {
  const tier = app.get(Render).quality;
  const budget = new ParticleBudget({ ...DEFAULT_BUDGETS, ...budgets }, () => tier);
  budget.begin(tier, 0, 0);
  const scratch = new ProgramScene(budget, () => {});
  const ground = plan.bindings.resolveHost(sources)[0];
  // Recipe sources are contact queries. Resolve the real contract, but use an empty private
  // contact history. Missing sources with a declared plane use the normal fallback.
  const inputs: Record<string, ProgramSource> = {};
  if (ground)
    inputs.ground = {
      kind: "contacts",
      space: ground.space,
      sample: () => ({ revision: "scratch", value: () => [] }),
    };
  const { def } = plan.emitters[0]!;
  try {
    const play = scratch.play(name, plan, { seed: def.seed, sources: inputs });
    scratch.sample(1 / HZ);
    while (scratch.pending) {
      scratch.prepare();
      scratch.admit(def.priority!);
      scratch.finish();
    }
    const sample = play.view(name);
    const color = sample.count ? sample.value("color", 0) : 0xffffff;
    const angle = sample.count ? sample.value("angle", 0) : 0;
    // One isolated depth and one coplanar pair exercise separate and merged runs.
    const point = (row: number, y: number) => ({ x: row - 1, y, z: row === 0 ? -0.25 : 0 });
    const rows: ParticleRows3D = {
      emitter: name,
      count: 3,
      priority: sample.priority,
      worldPosition: (row) => point(row, 0),
      value(attribute, row) {
        if (attribute === "origin") return point(row, 0.5);
        if (attribute === "size" || attribute === "opacity") return 1;
        if (attribute === "color") return color;
        if (attribute === "angle") return angle;
        throw new Error(name + ": missing output attribute " + attribute);
      },
    };
    const bindings = spatialOutputs(app, rows, def.outputs!, 0, true).map((output) => ({
      ...output,
      particles: rows,
    }));
    validateParticleBindings3D(app, bindings);
    return bindings;
  } finally {
    scratch.cancel();
  }
}

interface AnchorSample {
  readonly time: number;
  readonly pose: Affine3D;
  readonly revision: number;
}

/** Retain the unfinished tick: a later display can emit a birth between these samples. */
function anchorAt(path: readonly AnchorSample[], seconds: number) {
  for (let i = path.length - 1; i >= 0; i--) {
    const from = path[i]!;
    if (seconds + 1e-10 < from.time) continue;
    const to = path[i + 1];
    if (!to || from.revision !== to.revision || seconds <= from.time + 1e-10) return from.pose;
    const a = affine3D.decompose(from.pose),
      b = affine3D.decompose(to.pose);
    return affine3D.fromTRS(
      affine3D.identity(),
      affine3D.interpolate({ ...a }, a, b, (seconds - from.time) / (to.time - from.time)),
    );
  }
  return path[0]!.pose;
}

function appendAnchor(path: AnchorSample[], sample: AnchorSample) {
  const last = path.at(-1);
  if (last && sample.time <= last.time + 1e-10) path.pop();
  path.push(sample);
}

/** Convert committed poses to the owner's clock, including stationary portions of real time. */
function recordFrame(
  app: App,
  frame: FrameInfo,
  play: Active,
  steps: AnchorSample[],
  end: AnchorSample,
  created: boolean,
) {
  const { path } = play;
  const completed = Math.floor(play.age * HZ + 1e-9) / HZ;
  let discard = 0;
  while (discard + 1 < path.length && path[discard + 1]!.time <= completed + 1e-10) discard++;
  if (discard) path.splice(0, discard);
  if (!app.components.has(ParticleEmitter3D.name)) {
    const time = play.age + (play.clock === "scaled" ? frame.dt : frame.realDt);
    appendAnchor(path, { ...end, time });
    return;
  }
  for (const [index, step] of steps.entries()) {
    // At alpha zero a camera displays the previous pose of the last committed step.
    const offset = frame.dt - (app.stepIndex - step.time + frame.alpha) * app.stepDt;
    steps[index] = { ...step, time: Math.max(0, offset) };
  }
  const first = created ? (steps[0]?.time ?? 0) : 0;
  if (!created) steps.unshift({ ...path.at(-1)!, time: 0 });
  appendAnchor(steps, end);
  if (play.clock === "scaled" || frame.realDt === frame.dt || app.executionPhase !== "playing") {
    play.age -= first;
    for (const step of steps) appendAnchor(path, { ...step, time: play.age + step.time });
    return;
  }
  let elapsed = 0,
    real = 0,
    index = 0;
  app.time.forEachFramePart((duration, scaled) => {
    const until = elapsed + scaled;
    while (index < steps.length && steps[index]!.time <= until + 1e-10) {
      const sample = steps[index++]!;
      const at = real + (scaled ? (duration * (sample.time - elapsed)) / scaled : 0);
      if (created && index === 1) play.age = -at;
      appendAnchor(path, { ...sample, time: play.age + at });
    }
    real += duration;
    elapsed = until;
    if (index)
      appendAnchor(path, {
        time: play.age + real,
        pose: anchorAt(steps, elapsed),
        revision: steps[index - 1]!.revision,
      });
  });
}

interface Active extends SpatialBurst {
  readonly owner?: EntityId;
  readonly handle: number;
  readonly seed: number;
  readonly space: "world" | "local";
  readonly path: AnchorSample[];
  readonly current: () => boolean;
  readonly scene: ParticleProgramScene;
  readonly complete: boolean;
  age: number;
  rate: number;
  clock: "real" | "scaled";
}

/** Opt in at configuration so planar bundles can omit the spatial output backend. */
export function spatialParticles(
  recipes: Readonly<Record<string, Effect3DRecipe>>,
  sources: Readonly<Record<string, ProgramSource>> = {},
): SpatialParticleFactory {
  const registry = new Map<
    number,
    {
      name: string;
      revision: string;
      world: CompiledParticleProgram;
      local: CompiledParticleProgram;
    }
  >();
  for (const [name, recipe] of Object.entries(recipes)) {
    const handle = hashString(name) >>> 0;
    if (!handle || !name.trim() || registry.has(handle))
      throw new Error("Invalid or conflicting effect3D name: " + name);
    const compile = (space: "local" | "world") =>
      compileParticleProgram(defineEffect3D(recipe, name, space), name);
    registry.set(handle, {
      name,
      revision: effect3DRevision(recipe),
      world: compile("world"),
      local: compile("local"),
    });
  }
  const attach = (
    app: App,
    newScene: () => ParticleProgramScene,
    budgets?: Partial<ParticleBudgets>,
  ): ReturnType<SpatialParticleFactory> => {
    const plays = new Set<Active>();
    const clear = () => {
      for (const play of plays) play.cancel();
    };
    app.onDispose(clear);
    if (app.plugins.includes("scenes")) app.onDispose(onSceneLeave(app, clear));
    const attached = new Map<EntityId, Active>();
    const world = app.components.has(ParticleEmitter3D.name) ? app.world : app.presentation;
    const query = world.query(Read(ParticleEmitter3D), Read(Transform3D));
    const [input] = query.cursors;
    let collecting = false;
    const initial = new Set<EntityId>();
    // Step callbacks only snapshot committed transforms. Particle work and events stay in presentation.
    const steps = new Map<EntityId, AnchorSample[]>();
    if (world === app.world) {
      app.onDispose(
        app.onFrameStart(() => {
          steps.clear();
          initial.clear();
          for (let i = 0, n = query.count(); i < n; i++) initial.add(query.seek(i));
          collecting = true;
        }),
      );
      app.onDispose(
        app.onAfterStep(
          () => {
            if (!collecting) return;
            for (let i = 0, n = query.count(); i < n; i++) {
              const owner = query.seek(i);
              let path = steps.get(owner);
              if (!path) steps.set(owner, (path = []));
              path.push({
                time: app.stepIndex,
                pose: sampleTransform3D(world, owner, 0),
                revision: transform3DRevision(world, owner),
              });
            }
          },
          { committed: true },
        ),
      );
    }
    function advance(real: number, scaled: number, last: boolean) {
      for (const play of plays) {
        const elapsed = play.clock === "scaled" ? scaled : real;
        if (!elapsed && !last) {
          if (!play.age) play.scene.sample(0);
          continue;
        }
        play.age += elapsed;
        const rate = play.clock === "scaled" && scaled && real ? scaled / real : 1;
        if (play.age >= -1e-10)
          play.scene.sample(Math.max(0, play.age), last ? "inclusive" : "exclusive", rate);
      }
    }

    const start = (
      handle: number,
      seed: number,
      space: "local" | "world",
      anchor: Affine3D,
      options: SpatialBurstOptions,
      owner?: EntityId,
    ) => {
      const entry = registry.get(handle);
      if (!entry) throw new Error("Unknown effect3D handle " + handle);
      const plan = entry[space];
      const def = plan.emitters[0]!.def;
      const r = new DataReader(options, entry.name);
      r.optional("clock", (v) => v.oneOf(["real", "scaled"]), "scaled");
      for (const key of ["sizeScale", "speedScale", "countScale"])
        r.optional(key, (v) => v.number(0), 1);
      r.optional("tint", (v) => v.integer(0, 0xffffff), 0xffffff);
      const path = [
        {
          time: 0,
          pose: anchor,
          revision: owner === undefined ? 0 : transform3DRevision(world, owner),
        },
      ];
      const scene = newScene();
      try {
        const play = scene.play(entry.name, plan, {
          ...options,
          seed: owner === undefined ? seed : hashString(String(owner), seed ^ (def.seed ?? 0)),
          anchorAt: (seconds) => anchorAt(path, seconds),
          sources,
          rateScale: () => active.rate,
        });
        const rows = play.view(entry.name);
        const unbind = bindSpatialProgram(app, rows, def.outputs!, 0);
        let finalCost: SpatialBurst["cost"] | undefined;
        const active: Active = {
          owner,
          handle,
          seed,
          space,
          path,
          current: trackRenderTimeline(app),
          scene,
          rows,
          age: 0,
          rate: options.countScale ?? 1,
          clock: options.clock ?? "scaled",
          get complete() {
            return play.complete;
          },
          get cost() {
            return (
              finalCost ?? {
                requested: rows.admitted + rows.dropped,
                admitted: rows.admitted,
                dropped: rows.dropped,
                queries: play.queries,
                bytes: play.allocatedBytes,
                work: play.passes.reduce((total, pass) => total + pass.work, 0),
                revisionBytes: play.revisionBytes,
                reason: rows.reason,
              }
            );
          },
          cancel() {
            if (!plays.delete(active)) return;
            finalCost = active.cost;
            unbind();
            scene.cancel();
            if (owner !== undefined) attached.delete(owner);
          },
        };
        plays.add(active);
        return active;
      } catch (error) {
        scene.cancel();
        throw error;
      }
    };
    return {
      prepareEffect3D(name, space) {
        const entry = registry.get(hashString(name) >>> 0);
        if (!entry || entry.name !== name)
          throw new Error("Unknown spatial particle recipe " + name);
        const plan = entry[space];
        const outputs = plan.emitters[0]!.def.outputs!;
        return {
          roots: effect3DAssets(outputs),
          programRevision: entry.revision,
          outputs: outputs.map((output) => output.kind),
          sample: () => sampleOutputs(app, name, plan, sources, budgets),
        };
      },
      effect3D(name) {
        const handle = hashString(name) >>> 0;
        if (registry.get(handle)?.name !== name)
          throw new Error("Unknown spatial particle recipe " + name);
        return handle;
      },
      burst3D(handle, origin, seed, options = {}) {
        const name = registry.get(handle)?.name ?? "burst3D";
        const input = new DataReader({ origin, seed }, name);
        input.at("seed").integer(0, 0xffffffff);
        const point = input.at("origin");
        const anchor = affine3D.identity();
        anchor.m03 = point.at("x").number();
        anchor.m13 = point.at("y").number();
        anchor.m23 = point.at("z").number();
        return start(handle, seed, "world", anchor, options);
      },
      beginFrame(frame) {
        collecting = false;
        for (const play of plays) if (!play.current()) play.cancel();
        for (const [entity, play] of attached)
          if (
            !world.isActive(entity) ||
            !world.has(entity, ParticleEmitter3D) ||
            !world.has(entity, Transform3D)
          )
            play.cancel();
        for (let i = 0, n = query.count(); i < n; i++) {
          const owner = query.seek(i);
          const { effect, active, clock, space, seed, rateScale } = input;
          let play = attached.get(owner);
          if (play && (play.handle !== effect || play.seed !== seed || play.space !== space)) {
            play.cancel();
            play = undefined;
          }
          if (!effect || (!active && !play)) continue;
          if (!Number.isFinite(rateScale) || rateScale < 0)
            throw new Error(
              "ParticleEmitter3D " + owner + ".rateScale must be finite and nonnegative",
            );
          const pose =
            world === app.world
              ? sampleTransform3D(world, owner, frame.alpha)
              : currentTransform3D(world, owner);
          const samples = steps.get(owner);
          if (!play) {
            play = start(effect, seed, space, samples?.[0]?.pose ?? pose, { clock }, owner);
            attached.set(owner, play);
          }
          play.rate = active ? rateScale : 0;
          play.clock = clock;
          const end = { time: frame.dt, pose, revision: transform3DRevision(world, owner) };
          recordFrame(app, frame, play, samples ?? [], end, !initial.has(owner));
        }
        return advance;
      },
      finish() {
        for (const play of plays) if (play.complete && play.owner === undefined) play.cancel();
      },
      clear,
    };
  };
  return Object.assign(attach, {
    programs: Array.from(registry.values(), ({ name, revision }) => [name, revision] as const),
  });
}
