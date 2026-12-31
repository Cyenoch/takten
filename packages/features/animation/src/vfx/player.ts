import { affine3D, createRng, detCos, detSin, hashString, type Affine3D } from "@takten/math";
import type {
  BurstOptions,
  ControlledBurst,
  ParticleProgramPlay,
  ParticleProgramScene,
  ProgramPlayOptions,
  ParticlesApi,
  ProgramSourceHistory,
  ProgramView,
  ResidentParticles,
} from "@takten/particles";
import type { GraphResources } from "./layer";
import {
  compileTimeline,
  type CompiledTimelineSubClip,
  type CompiledTimelineTrack,
} from "../timeline";
import { vfxDuration } from "./document";
import type {
  SpatialCopy,
  SpatialOutput,
  SpatialPose,
  VfxChannel,
  VfxCost,
  VfxDoc,
  VfxLayer,
  VfxOptions,
  VfxPreview,
  VfxSourceTrack,
} from "./types";

export function compileComposition(
  doc: VfxDoc,
  file: string,
  handles: Map<string, number>,
  revision: number,
  resources: GraphResources,
) {
  const layers = doc.layers.map((layer) => {
    const tracks = Object.entries(layer.keys ?? {}).map(([property, keys]) => ({
      target: { kind: "vfx", id: layer.id, property },
      keys,
      valueType: property === "tint" ? ("color" as const) : ("number" as const),
    }));
    return { layer, tracks: compileTimeline({ tracks, duration: layer.duration }, file).tracks };
  });
  const layerIndex = new Map(layers.map(({ layer }, i) => [layer.id, i]));
  const timeline = compileTimeline(
    {
      duration: vfxDuration(resources.portable?.doc ?? doc),
      subclips: doc.layers.flatMap((layer) => {
        const stagger = layer.placement?.stagger ?? 0;
        const groups = stagger ? (layer.placement?.count ?? 1) : 1;
        return Array.from({ length: groups }, (_, slot) => ({
          target: { kind: "vfx", id: layer.id, property: String(slot) },
          clip: layer.id,
          start: layer.start + slot * stagger,
          duration: layer.duration,
        }));
      }),
    },
    file,
  );
  // Spatial copies claim capacity on entry. Controlled particles compete at each birth,
  // so advance their clocks through the last tick before a competing window releases its slots.
  const times = timeline.subclips.map((clip) =>
    doc.space === "spatial" ? clip.start : clip.start + clip.duration!,
  );
  const programEnds = new Set(
    timeline.subclips
      .filter((clip) => resources.graphs.programs.has(clip.clip))
      .map((clip) => clip.start + clip.duration!),
  );
  const boundaries = [...new Set([...times, ...programEnds])].sort((a, b) => a - b);
  return {
    file,
    doc,
    handles,
    layers,
    layerIndex,
    timeline,
    boundaries,
    programEnds,
    revision,
    resources,
  };
}

export type Composition = ReturnType<typeof compileComposition>;

function placement(layer: VfxLayer, slot: number, options: VfxOptions) {
  const ring = layer.placement;
  const seed = hashString(String(slot), hashString(layer.id, options.seed));
  const jitter = (createRng(hashString("angle", seed))() * 2 - 1) * (ring?.jitter ?? 0);
  const angle = ring ? (ring.phase ?? 0) + (2 * Math.PI * slot) / ring.count + jitter : 0;
  const scale = options.placementScale ?? 1;
  const cos = detCos(angle),
    sin = detSin(angle);
  return {
    seed: hashString("particles", seed),
    rotation: ring?.radial ? angle : 0,
    x: (ring?.radii[0] ?? 0) * cos * scale,
    second: (ring?.radii[1] ?? 0) * sin * scale,
    cos: ring?.radial ? cos : 1,
    sin: ring?.radial ? sin : 0,
  };
}

function programOrigin(layer: VfxLayer, copy: number, options: VfxOptions, spatial: boolean) {
  const offset = placement(layer, copy, options);
  return {
    seed: offset.seed,
    at: {
      x: (options.x ?? 0) + offset.x,
      y: (options.y ?? 0) + (spatial ? 0 : offset.second),
      z: (options.z ?? 0) + (spatial ? offset.second : 0),
    },
  };
}

function burst(layer: VfxLayer, slot: number, options: VfxOptions): BurstOptions {
  const { seed, x, second, rotation } = placement(layer, slot, options);
  const override = options.overrides?.[layer.id];
  return {
    ...override,
    seed,
    rotation,
    x: (options.x ?? 0) + x,
    y: (options.y ?? 0) + second,
    countScale: (layer.countScale ?? 1) * (override?.countScale ?? 1),
    layer: options.layer ?? 0,
    ...(options.zIndex !== undefined && { zIndex: options.zIndex }),
  };
}

function spatialSampler(
  layer: VfxLayer,
  slot: number,
  options: VfxOptions,
  tracks: readonly CompiledTimelineTrack[],
) {
  const offset = placement(layer, slot, options);
  const x = (options.x ?? 0) + offset.x,
    y = options.y ?? 0,
    z = (options.z ?? 0) + offset.second;
  const rgba: [number, number, number, number] = [0, 0, 0, 0];
  const pose: SpatialPose = {
    x: 0,
    y: 0,
    z: 0,
    pitch: 0,
    yaw: 0,
    roll: 0,
    scale: 1,
    scaleX: 1,
    scaleY: 1,
    scaleZ: 1,
    opacity: 1,
    cutoff: 0.5,
    tint: 0xffffff,
    visible: true,
  };
  return (time: number, visible: boolean) => {
    pose.x = pose.y = pose.z = pose.yaw = 0;
    for (const track of tracks) {
      if (track.kind === "numeric") pose[track.target.property as VfxChannel] = track.sample(time);
      if (track.kind === "color") {
        track.sampleInto(time, rgba);
        pose.tint = (Math.round(rgba[0]) << 16) | (Math.round(rgba[1]) << 8) | Math.round(rgba[2]);
      }
    }
    const dx = pose.x,
      dz = pose.z;
    pose.x = x + dx * offset.cos - dz * offset.sin;
    pose.y += y;
    pose.z = z + dx * offset.sin + dz * offset.cos;
    pose.yaw -= offset.rotation;
    pose.visible = visible;
    return pose;
  };
}

type Track = ProgramSourceHistory & Pick<VfxSourceTrack, "layer" | "copy" | "names">;
type SourceHistory = ReadonlyMap<number, ReadonlyMap<string, Track>>;

type Active =
  | {
      kind: "program";
      plays: ParticleProgramPlay[];
      views: ProgramView[];
      bindings: { rows: object; unbind: () => void }[];
      visible: boolean;
    }
  | { kind: "compute"; plays: ResidentParticles[] }
  | { kind: "particles"; group: ControlledBurst; origin?: readonly [number, number] }
  | { kind: "spatial"; copies: SpatialCopy[]; dropped: number; reason: string | undefined };

// Ten seconds of accumulated frame deltas can straddle a decimal boundary by a few ulps.
export function reached(time: number, boundary: number) {
  return time >= boundary || boundary - time <= Math.abs(time) * 1e-12;
}

export function createPlayer(
  composition: Composition,
  options: VfxOptions,
  particles: ParticlesApi | undefined,
  spatial: SpatialOutput | undefined,
  remove: () => void,
  portable?: () => Composition | undefined,
): Omit<VfxPreview, "sample"> & {
  particle: import("./types").VfxInspection["particle"];
  contributions: import("./types").VfxInspection["contributions"];
  readonly sourceHistory: SourceHistory;
  readonly sourceRevisions: readonly VfxSourceTrack[];
  restoreSources(tracks: readonly VfxSourceTrack[]): void;
  replaySources(history: SourceHistory): void;
  parametersAt: ProgramPlayOptions["parametersAt"];
  anchorAt: ((seconds: number) => Readonly<Affine3D>) | undefined;
  stop(deadline: number): void;
  readonly empty: boolean;
  expire(time: number): void;
  releaseSpatial(): void;
  refreshDevice(): boolean;
  currentModels: (() => boolean) | undefined;
  readonly usesParticles: boolean;
  readonly nextParticleBoundary: number | undefined;
  sampleBefore(time: number, clockRate: number): void;
  sample(time: number, muted?: ReadonlySet<string>, clockRate?: number, stoppedAt?: number): void;
} {
  let { layers, layerIndex, timeline, boundaries } = composition;
  const { handles } = composition;
  const renderLayer = options.layer ?? 0;
  const output = composition.doc.space === "spatial" ? spatial : undefined;
  const currentModels =
    output && composition.doc.layers.some(({ source }) => "model" in source)
      ? output.captureModels(composition.doc.layers)
      : undefined;
  const controls = new Map<number, ReturnType<ParticlesApi["prepareControl"]>>();
  let programScene: ParticleProgramScene | undefined;
  let parametersAt: ProgramPlayOptions["parametersAt"];
  const sourceHistory = new Map<number, Map<string, Track>>();
  let replaySources: SourceHistory | undefined;
  let latestOrigin = 0;
  function historyFor(id: string, layer: string, copy: number) {
    const inputs = composition.resources.graphs.programs.get(layer)!.bindings.inputs;
    const recorded = replaySources?.get(origin)?.get(id);
    if (
      replaySources &&
      (!recorded ||
        recorded.names.length !== inputs.length ||
        inputs.some(({ name }, index) => recorded.names[index] !== name))
    )
      throw new Error(
        composition.file +
          " " +
          id +
          ": source history unavailable at " +
          origin +
          "s for " +
          inputs.map(({ name }) => name).join(", "),
      );
    // Trace requests span at most ten seconds. A sustained play can run indefinitely.
    if (origin > latestOrigin) {
      latestOrigin = origin;
      for (const start of sourceHistory.keys())
        if (start < origin - 10) sourceHistory.delete(start);
    }
    if (origin < latestOrigin - 10)
      throw new Error(
        composition.file + " " + id + ": source history unavailable at " + origin + "s",
      );
    let cycleHistory = sourceHistory.get(origin);
    if (!cycleHistory) sourceHistory.set(origin, (cycleHistory = new Map()));
    let history = cycleHistory.get(id);
    if (!history) {
      history = { layer, copy, names: inputs.map(({ name }) => name), ticks: [], latest: -1 };
      cycleHistory.set(id, history);
    }
    return recorded ? { replay: recorded, record: history } : { record: history };
  }
  for (const handle of handles.values()) {
    if (!controls.has(handle)) controls.set(handle, particles!.prepareControl(handle));
  }
  function makeWindow(clip: CompiledTimelineSubClip) {
    const index = layerIndex.get(clip.clip)!;
    const { layer, tracks } = layers[index]!;
    const slot = Number(clip.target.property);
    const count = layer.placement?.stagger ? 1 : (layer.placement?.count ?? 1);
    const handle = handles.get(layer.id);
    const copies =
      handle === undefined
        ? []
        : Array.from({ length: count }, (_, i) => burst(layer, slot + i, options));
    const particle = handle !== undefined || "program" in layer.source;
    const poses = particle
      ? []
      : Array.from({ length: count }, (_, i) => spatialSampler(layer, slot + i, options, tracks));
    const { source } = layer;
    function enter(): Active {
      if ("program" in source) {
        const { graphs, sources } = composition.resources;
        const program = graphs.programs.get(layer.id)!;
        const visuals = program.emitters[0]!.def.outputs;
        const active: Active =
          source.execution === "compute" && !anchorAt
            ? { kind: "compute", plays: [] }
            : { kind: "program", plays: [], views: [], bindings: [], visible: true };
        try {
          for (let i = 0; i < count; i++) {
            const copy = slot + i;
            const { seed, at } = programOrigin(layer, copy, options, !!output);
            const input = { start: clip.start, seed, copy, sources };
            if (active.kind === "compute") {
              const play = particles!.compute(program, {
                ...input,
                ...(source.output && {
                  outputs: {
                    [source.program.id]: { layer: renderLayer, ...source.output, origin: at },
                  },
                }),
              });
              if (play.execution !== "compute") {
                play.cancel();
                throw new Error(composition.file + " layer " + layer.id + ": " + play.reason);
              }
              active.plays.push(play);
              continue;
            }
            const scene = (programScene ??= particles!.programScene());
            const id = JSON.stringify([layer.id, copy]);
            const placement = { ...affine3D.identity(), m03: at.x, m13: at.y, m23: at.z };
            const anchor = anchorAt;
            const sampleParameters = parametersAt;
            const play = scene.play(id, program, {
              ...input,
              ...(visuals && options.overrides?.[layer.id]),
              ...(sampleParameters && {
                parametersAt: (age) => sampleParameters(origin + clip.start + age),
              }),
              anchorAt: anchor
                ? (age) =>
                    affine3D.multiply(
                      affine3D.identity(),
                      anchor(origin + clip.start + age),
                      placement,
                    )
                : () => placement,
              ...(program.bindings.inputs.length && {
                sourceHistory: historyFor(id, layer.id, copy),
              }),
            });
            active.plays.push(play);
            const view = play.view(source.program.id);
            active.views.push(view);
            if (visuals) {
              const rows = {
                emitter: layer.id,
                priority: view.priority,
                reservedInstances: view.reservedInstances,
                get count() {
                  return active.visible ? view.count : 0;
                },
                birthId: (row: number) => view.birthId(row),
                worldPosition: (row: number) => view.worldPosition(row),
                worldVelocity: (row: number) => view.worldVelocity(row),
                value: (name: string, row: number) => view.value(name, row),
              };
              active.bindings.push({
                rows,
                unbind: output!.bindRecipe!(rows, visuals, renderLayer),
              });
            } else if (source.output) {
              const { opacity = 1 } = source.output;
              const rows = {
                emitter: layer.id,
                priority: view.priority,
                get count() {
                  return active.visible ? view.count : 0;
                },
                value(name: string, row: number) {
                  if (name !== "$material.opacity") return view.value(name, row);
                  // The compiler checks the graph's scalar type. Inspection keeps its raw value.
                  const gain = view.value("$material", row) as number;
                  return opacity * Math.max(0, Math.min(1, gain));
                },
                worldPosition: (row: number) => view.worldPosition(row),
              };
              const appearance = layer.material
                ? { ...source.output, opacity: "$material.opacity" }
                : source.output;
              active.bindings.push({
                rows,
                unbind: output
                  ? output.bindProgram!(rows, appearance, renderLayer)
                  : particles!.bindProgram({
                      ...appearance,
                      rows,
                      capacity: program.emitters[0]!.def.capacity,
                      layer: renderLayer,
                      zIndex: options.zIndex ?? 0,
                    }),
              });
            }
          }
          return active;
        } catch (error) {
          releaseProgram(active);
          throw error;
        }
      }
      if ("particle" in source || "recipe" in source) {
        const group = controls.get(handle!)!(copies);
        if (anchorAt)
          group.setAnchor((seconds) => {
            const m = anchorAt!(origin + clip.start + seconds);
            return { a: m.m00, b: m.m10, c: m.m01, d: m.m11, tx: m.m03, ty: m.m13 };
          });
        const first = copies[0]!;
        return {
          kind: "particles",
          group,
          ...(copies.length === 1 &&
            !anchorAt && { origin: [first.x ?? 0, first.y ?? 0] as const }),
        };
      }
      const admitted: SpatialCopy[] = [];
      try {
        for (let i = 0; i < count; i++) {
          const copy = spatial!.create(source, renderLayer);
          if (!copy) break;
          admitted.push(copy);
        }
      } catch (error) {
        for (const copy of admitted) copy.release();
        throw error;
      }
      return {
        kind: "spatial",
        copies: admitted,
        dropped: count - admitted.length,
        reason: spatial!.rejection,
      };
    }
    return {
      index,
      id: layer.id,
      slot,
      count,
      start: clip.start,
      end: clip.start + layer.duration,
      particle,
      enter,
      poses,
      active: undefined as Active | undefined,
    };
  }
  let windows = timeline.subclips.map(makeWindow).sort((a, b) => a.start - b.start);
  function releaseProgram(active: Extract<Active, { kind: "program" | "compute" }>) {
    if (active.kind === "program") {
      for (const binding of active.bindings) binding.unbind();
      for (const play of active.plays) play.retire();
    } else {
      for (const play of active.plays) play.cancel();
    }
  }
  function release(window: (typeof windows)[number]) {
    const active = window.active;
    if (active?.kind === "particles") active.group.cancel();
    else if (active?.kind === "program" || active?.kind === "compute") releaseProgram(active);
    else if (active) for (const copy of active.copies) copy.release();
    window.active = undefined;
  }
  let nextBoundary = 0;
  let previous = -Infinity;
  let previousMask: ReadonlySet<string> | undefined;
  let waitingForDevice = false;
  let origin = 0;
  let anchorAt: ((seconds: number) => Readonly<Affine3D>) | undefined;
  let mode:
    | { kind: "playing" }
    | { kind: "draining"; deadline: number; stoppedAt: number }
    | { kind: "closed" } = {
    kind: "playing",
  };
  const cycle = composition.doc.lifetime && timeline.duration ? timeline.duration : Infinity;
  let quality = output?.quality;
  function releaseSpatial() {
    for (const window of windows) if (window.active?.kind === "spatial") release(window);
    quality = output?.quality;
  }
  function reset() {
    windows.forEach(release);
    programScene?.cancel();
    programScene = undefined;
    nextBoundary = 0;
    previous = -Infinity;
    waitingForDevice = false;
    quality = output?.quality;
  }
  function localTime(time: number) {
    if (cycle === Infinity || time < 0) return time;
    if (mode.kind === "playing" && (!reached(time, origin) || reached(time, origin + cycle))) {
      reset();
      const completed = Math.floor(time / cycle);
      origin = (completed + Number(reached(time, (completed + 1) * cycle))) * cycle;
    }
    return Math.max(0, time - origin);
  }
  function advance(
    time: number,
    muted: ReadonlySet<string> | undefined,
    before = false,
    clockRate = 1,
  ) {
    // Spatial copies claim their slots at the boundary. Only particle ticks wait for the flush.
    const crossed = (w: (typeof windows)[number], boundary: number) =>
      before && w.particle ? !reached(boundary, time) : reached(time, boundary);
    for (const w of windows) {
      if (
        w.active &&
        crossed(w, w.end) &&
        (mode.kind !== "draining" || w.active.kind === "spatial")
      )
        release(w);
    }
    for (const w of windows) {
      if (!crossed(w, w.start) || (!w.active && (mode.kind === "draining" || crossed(w, w.end))))
        continue;
      const { source } = layers[w.index]!.layer;
      if (
        !w.active &&
        "program" in source &&
        source.execution === "compute" &&
        !anchorAt &&
        !particles!.computeAvailable
      ) {
        waitingForDevice = true;
        continue;
      }
      const active = (w.active ??= w.enter());
      const visible = !muted?.has(w.id);
      const age = Math.max(0, time - w.start);
      if (active.kind === "particles") {
        active.group.sample(age, visible, before ? "exclusive" : "inclusive", clockRate);
      } else if (active.kind === "program") {
        active.visible = visible;
      } else if (active.kind === "compute") {
        for (const play of active.plays) {
          play.setVisible(visible);
          play.sample(time, before ? "exclusive" : "inclusive", clockRate);
        }
      } else if (active.kind === "spatial") {
        const anchor = anchorAt?.(origin + time);
        // Keep the full angular span when a tier admits only part of a simultaneous ring.
        const count = active.copies.length;
        for (let i = 0; i < count; i++) {
          const slot = Math.floor((i * w.poses.length) / count);
          active.copies[i]!.update(w.poses[slot]!(age, visible), anchor, age / (w.end - w.start));
        }
      }
    }
    programScene?.sample(time, before ? "exclusive" : "inclusive", clockRate);
  }
  function cancel() {
    if (mode.kind === "closed") return;
    mode = { kind: "closed" };
    reset();
    sourceHistory.clear();
    replaySources = undefined;
    remove();
  }
  return {
    get parametersAt() {
      return parametersAt;
    },
    set parametersAt(sample) {
      parametersAt = sample;
    },
    sourceHistory,
    get sourceRevisions() {
      const tracks: VfxSourceTrack[] = [];
      for (const [origin, copies] of sourceHistory) {
        for (const { layer, copy, names, ticks, latest } of copies.values()) {
          if (latest < 0) continue;
          if (origin > 10 || latest >= 601)
            throw new Error(composition.file + " " + layer + ": source history exceeds 10 seconds");
          tracks.push({
            origin,
            layer,
            copy,
            names: [...names],
            ticks: ticks.map((row) => [...row]),
          });
        }
      }
      return tracks;
    },
    restoreSources(tracks) {
      const restored = new Map<number, Map<string, Track>>();
      for (const { origin, layer, copy, names, ticks } of tracks) {
        const id = JSON.stringify([layer, copy]);
        let copies = restored.get(origin);
        if (!copies) restored.set(origin, (copies = new Map()));
        if (
          copies.has(id) ||
          !(origin >= 0 && origin <= 10) ||
          !ticks.length ||
          ticks.length > 601 ||
          ticks.some((row) => row.length !== names.length || row.some((revision) => !revision))
        )
          throw new Error(
            composition.file + " " + id + ": invalid source history at " + origin + "s",
          );
        copies.set(id, {
          layer,
          copy,
          names: [...names],
          ticks: ticks.map((row) => [...row]),
          latest: ticks.length - 1,
        });
      }
      replaySources = restored;
    },
    replaySources(history) {
      replaySources = history;
    },
    get anchorAt() {
      return anchorAt;
    },
    set anchorAt(sample) {
      anchorAt = sample;
    },
    stop(deadline) {
      mode = { kind: "draining", deadline, stoppedAt: origin + previous };
      nextBoundary = boundaries.length;
      for (const { active } of windows) {
        if (active?.kind === "particles") active.group.stop();
        if (active?.kind === "compute") for (const play of active.plays) play.stop();
      }
      programScene?.stop();
    },
    get empty() {
      return windows.every(({ active }) => {
        if (!active) return true;
        if (active.kind === "program") return active.plays.every((play) => play.complete);
        if (active.kind === "compute") return active.plays.every((play) => !play.costs.reserved);
        return active.kind === "particles" ? active.group.empty : !active.copies.length;
      });
    },
    releaseSpatial,
    refreshDevice() {
      if (mode.kind === "closed") return false;
      const next = portable?.();
      if (!next && !(waitingForDevice && particles?.computeAvailable)) return false;
      const time = origin + previous;
      waitingForDevice = false;
      if (next) {
        portable = undefined;
        reset();
        composition = next;
        ({ layers, layerIndex, timeline, boundaries } = next);
        windows = timeline.subclips.map(makeWindow).sort((a, b) => a.start - b.start);
      }
      // Held instances and manual previews may never receive another clock update.
      if (!Number.isFinite(time)) return false;
      if (mode.kind === "draining") {
        const { stoppedAt, deadline } = mode;
        mode = { kind: "playing" };
        this.sample(stoppedAt, previousMask);
        particles?.flushControls();
        this.stop(deadline);
      }
      this.sample(time, previousMask);
      return true;
    },
    currentModels,
    cancel,
    contributions(frame) {
      const result: Record<string, true | string> = Object.create(null);
      for (const { active, index, id } of windows) {
        if (!active || result[id] === true) continue;
        const { source } = layers[index]!.layer;
        if (
          "program" in source &&
          !source.output &&
          !(active.kind === "program" && active.bindings.length)
        ) {
          result[id] = "no output binding";
          continue;
        }
        let submitted: boolean;
        let empty = false;
        switch (active.kind) {
          case "program":
            submitted = active.bindings.some(({ rows }) => frame.particles.has(rows));
            empty = active.views.every((view) => !view.count);
            break;
          case "compute":
            submitted = active.plays.some((play) => frame.particles.has(play));
            empty = active.plays.every((play) => !play.costs.reserved);
            break;
          case "particles":
            submitted = active.group.views.some((view) => frame.particles.has(view));
            empty = !active.group.particles && !active.group.trailPoints;
            break;
          case "spatial":
            submitted = active.copies.some(({ entity }) => frame.entities.has(entity));
            break;
        }
        if (submitted) result[id] = true;
        else if (empty) result[id] ??= "no live particles";
        else result[id] = "no draw submitted";
      }
      return result;
    },
    particle({ layer, copy, cycle: iteration, id }) {
      if (iteration !== (cycle === Infinity ? 0 : Math.round(origin / cycle))) return;
      const window = windows.find(
        (w) => w.id === layer && copy >= w.slot && copy < w.slot + w.count,
      );
      if (window?.active?.kind !== "program") return;
      return window.active.views[copy - window.slot]?.inspect(id);
    },
    get usesParticles() {
      return !output || composition.programEnds.size > 0;
    },
    get nextParticleBoundary() {
      if (!this.usesParticles) return;
      if (mode.kind === "draining") return mode.deadline;
      const boundary = boundaries[nextBoundary];
      return boundary === undefined ? undefined : origin + boundary;
    },
    sampleBefore(time, clockRate) {
      while (nextBoundary < boundaries.length && reached(time, origin + boundaries[nextBoundary]!))
        nextBoundary++;
      advance(time - origin, undefined, true, clockRate);
    },
    expire(time) {
      if (mode.kind === "draining") {
        if (reached(time, mode.deadline)) cancel();
        return;
      }
      for (const w of windows) if (w.active && reached(time, origin + w.end)) release(w);
      localTime(time);
    },
    get costs(): VfxCost[] {
      type MutableCost = { -readonly [K in keyof VfxCost]: VfxCost[K] };
      const costs: MutableCost[] = layers.map(({ layer }) => ({
        id: layer.id,
        requested: layer.placement?.count ?? 1,
        admitted: 0,
        particles: 0,
        dropped: 0,
        triangles: 0,
        reason: undefined as string | undefined,
      }));
      for (const { active, index } of windows) {
        if (!active) continue;
        const cost = costs[index]!;
        if (active.kind !== "spatial") cost.triangles = null;
        if (active.kind === "particles") {
          const g = active.group;
          const { layer } = layers[index]!;
          if (layer.countScale === 0 || options.overrides?.[layer.id]?.countScale === 0) {
            cost.requested = 0;
            cost.reason = "zero count scale";
            continue;
          }
          cost.activeSeconds = Math.max(0, previous - layer.start);
          if (cost.requested === 1 && active.origin) cost.origin = active.origin;
          cost.updates = (cost.updates ?? 0) + g.updates;
          cost.admitted += g.admitted;
          cost.particles += g.particles;
          cost.dropped += g.dropped;
          cost.reason ??= g.reason;
          if (g.trailPoints || g.omittedTrails) {
            cost.trailPoints = (cost.trailPoints ?? 0) + g.trailPoints;
            cost.omittedTrails = (cost.omittedTrails ?? 0) + g.omittedTrails;
          }
        } else if (active.kind === "compute") {
          cost.execution = "compute";
          for (const play of active.plays) {
            const usage = play.costs;
            cost.reserved = (cost.reserved ?? 0) + usage.reserved;
            cost.allocatedBytes = (cost.allocatedBytes ?? 0) + usage.bytes;
            cost.admitted += usage.admitted;
            cost.dropped += usage.dropped;
          }
          cost.requested = cost.admitted + cost.dropped;
          if (cost.dropped) cost.reason = "capacity";
        } else if (active.kind === "program") {
          cost.execution = "cpu";
          const { source } = layers[index]!.layer;
          if ("program" in source)
            cost.reason ??=
              source.execution === "compute"
                ? "moving anchors require CPU sampling"
                : source.fallbackReason;
          for (const play of active.plays) {
            cost.allocatedBytes = (cost.allocatedBytes ?? 0) + play.allocatedBytes;
            if (play.revisions.size)
              cost.revisionBytes = (cost.revisionBytes ?? 0) + play.revisionBytes;
            if (play.queries) cost.queries = (cost.queries ?? 0) + play.queries;
            cost.workPerTick =
              (cost.workPerTick ?? 0) + play.passes.reduce((sum, pass) => sum + pass.work, 0);
          }
          for (const view of active.views) {
            cost.reason ??= view.reason;
            cost.admitted += view.admitted;
            cost.particles += view.count;
            cost.dropped += view.dropped;
          }
          cost.requested = cost.admitted + cost.dropped;
        } else {
          cost.admitted += active.copies.length;
          cost.dropped += active.dropped;
          if (active.dropped) cost.reason = active.reason ?? "capacity";
          for (const copy of active.copies) cost.triangles = (cost.triangles ?? 0) + copy.triangles;
        }
      }
      return costs;
    },
    sample(time, muted, clockRate = 1, stoppedAt) {
      if (mode.kind === "closed") return;
      if (!Number.isFinite(time)) throw new Error("Expected a finite sample time");
      this.refreshDevice();
      if (currentModels && !currentModels()) return cancel();
      for (const w of windows)
        if (w.active?.kind === "particles" && w.active.group.cancelled) return cancel();
      if (stoppedAt !== undefined) {
        if (mode.kind === "draining" && time < origin + previous) {
          reset();
          mode = { kind: "playing" };
        }
        if (mode.kind === "playing" && reached(time, stoppedAt)) {
          // Replay through the final admitted birth before disabling subsequent emitters.
          this.sample(stoppedAt, muted);
          particles?.flushControls();
          this.stop(Infinity);
        }
      }
      time = localTime(time);
      // A scene can rewind its own plays until a window opens or closes.
      if (
        time < previous &&
        !windows.every((w) =>
          w.active?.kind === "program" ? reached(time, w.start) : !reached(previous, w.start),
        )
      )
        reset();
      else if (mode.kind === "playing" && quality !== output?.quality) releaseSpatial();
      try {
        while (nextBoundary < boundaries.length && reached(time, boundaries[nextBoundary]!)) {
          const boundary = boundaries[nextBoundary++]!;
          if (output) {
            if (composition.programEnds.has(boundary) && boundary < timeline.duration) {
              advance(boundary, muted, true, clockRate);
              particles!.flushControls();
            }
            if (!reached(boundary, time)) advance(boundary, muted, false, clockRate);
          } else if (boundary < timeline.duration) {
            advance(boundary, muted, true, clockRate);
            particles!.flushControls();
          }
        }
        advance(time, muted, false, clockRate);
        previous = time;
        previousMask = muted;
      } catch (error) {
        cancel();
        throw error;
      }
    },
  };
}
