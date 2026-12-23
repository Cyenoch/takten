import { createRng, detCos, detSin, hashString } from "@takten/math";
import type { BurstOptions, ControlledBurst, ParticlesApi } from "@takten/particles";
import { compileTimeline, type CompiledTimelineTrack } from "../timeline";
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
} from "./types";

export function compileComposition(doc: VfxDoc, file: string, handles: Map<string, number>) {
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
      duration: vfxDuration(doc),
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
  const boundaries = [...new Set(times)].sort((a, b) => a - b);
  return { file, doc, handles, layers, layerIndex, timeline, boundaries };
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

type Active =
  | { kind: "particles"; group: ControlledBurst }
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
): Omit<VfxPreview, "sample"> & {
  reset(): void;
  currentModels: (() => boolean) | undefined;
  readonly nextParticleEnd: number | undefined;
  sampleBefore(time: number, clockRate: number): void;
  sample(time: number, muted?: ReadonlySet<string>, clockRate?: number): void;
} {
  const { layers, layerIndex, timeline, handles, boundaries } = composition;
  const renderLayer = options.layer ?? 0;
  const output = composition.doc.space === "spatial" ? spatial : undefined;
  const currentModels = output?.captureModels(composition.doc.layers);
  const controls = new Map<number, ReturnType<ParticlesApi["prepareControl"]>>();
  for (const handle of handles.values()) {
    if (!controls.has(handle)) controls.set(handle, particles!.prepareControl(handle));
  }
  const windows = timeline.subclips.map((clip) => {
    const index = layerIndex.get(clip.clip)!;
    const { layer, tracks } = layers[index]!;
    const slot = Number(clip.target.property);
    const count = layer.placement?.stagger ? 1 : (layer.placement?.count ?? 1);
    const handle = handles.get(layer.id);
    const copies =
      handle === undefined
        ? []
        : Array.from({ length: count }, (_, i) => burst(layer, slot + i, options));
    const poses =
      handle === undefined
        ? Array.from({ length: count }, (_, i) => spatialSampler(layer, slot + i, options, tracks))
        : [];
    const { source } = layer;
    function enter(): Active {
      if ("particle" in source || "recipe" in source)
        return { kind: "particles", group: controls.get(handle!)!(copies) };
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
      start: clip.start,
      end: clip.start + layer.duration,
      enter,
      poses,
      active: undefined as Active | undefined,
    };
  });
  windows.sort((a, b) => a.start - b.start);
  function release(window: (typeof windows)[number]) {
    const active = window.active;
    if (active?.kind === "particles") active.group.cancel();
    else if (active) for (const copy of active.copies) copy.release();
    window.active = undefined;
  }
  let nextBoundary = 0;
  let previous = -Infinity;
  let quality = output?.quality;
  function reset() {
    windows.forEach(release);
    nextBoundary = 0;
    previous = -Infinity;
    quality = output?.quality;
  }
  function advance(
    time: number,
    muted: ReadonlySet<string> | undefined,
    before = false,
    clockRate = 1,
  ) {
    const crossed = (boundary: number) =>
      before ? !reached(boundary, time) : reached(time, boundary);
    for (const w of windows) {
      if (w.active && crossed(w.end)) release(w);
    }
    for (const w of windows) {
      if (!crossed(w.start) || crossed(w.end)) continue;
      const active = (w.active ??= w.enter());
      const visible = !muted?.has(w.id);
      const age = Math.max(0, time - w.start);
      if (active.kind === "particles")
        active.group.sample(age, visible, before ? "exclusive" : "inclusive", clockRate);
      else {
        // Keep the full angular span when a tier admits only part of a simultaneous ring.
        const count = active.copies.length;
        for (let i = 0; i < count; i++) {
          const slot = Math.floor((i * w.poses.length) / count);
          active.copies[i]!.update(w.poses[slot]!(age, visible));
        }
      }
    }
  }
  let closed = false;
  function cancel() {
    if (closed) return;
    closed = true;
    windows.forEach(release);
    remove();
  }
  return {
    reset,
    currentModels,
    cancel,
    get nextParticleEnd() {
      return output ? undefined : boundaries[nextBoundary];
    },
    sampleBefore(time, clockRate) {
      while (nextBoundary < boundaries.length && reached(time, boundaries[nextBoundary]!))
        nextBoundary++;
      advance(time, undefined, true, clockRate);
    },
    get costs(): VfxCost[] {
      const costs = layers.map(({ layer }) => ({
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
        if (active.kind === "particles") {
          const g = active.group;
          cost.admitted += g.admitted;
          cost.particles += g.particles;
          cost.dropped += g.dropped;
          cost.reason ??= g.reason;
        } else {
          cost.admitted += active.copies.length;
          cost.dropped += active.dropped;
          if (active.dropped) cost.reason = active.reason ?? "capacity";
          for (const copy of active.copies) cost.triangles += copy.triangles;
        }
      }
      return costs;
    },
    sample(time, muted, clockRate = 1) {
      if (closed) return;
      if (!Number.isFinite(time)) throw new Error("Expected a finite sample time");
      if (currentModels && !currentModels()) return cancel();
      for (const w of windows)
        if (w.active?.kind === "particles" && w.active.group.cancelled) return cancel();
      if (time < previous || quality !== output?.quality) reset();
      try {
        while (nextBoundary < boundaries.length && reached(time, boundaries[nextBoundary]!)) {
          const boundary = boundaries[nextBoundary++]!;
          if (output) {
            if (!reached(boundary, time)) advance(boundary, muted);
          } else if (boundary < timeline.duration) {
            advance(boundary, muted, true, clockRate);
            particles!.flushControls();
          }
        }
        advance(time, muted, false, clockRate);
        previous = time;
      } catch (error) {
        cancel();
        throw error;
      }
    },
  };
}
