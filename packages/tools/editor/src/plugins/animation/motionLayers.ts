import { TICKS_PER_STEP, type Clip, type MachineData } from "@takten/animation";
import { playedTime } from "@takten/animation/editing";
import { easeFns } from "@takten/tween";
import {
  chooseTransition,
  eachCue,
  loadMachine,
  Leaves,
  advanceFading,
  resolveLayerBlend,
  type ModelContribution,
  type MachineLayerDoc,
  type ClipRef3D,
  compileClip,
  ModelPose,
  type AnimationSchema,
  type ClipDoc,
  type ModelBindingData,
  type ModelSceneData,
} from "@takten/animation/documents";
import {
  motionOrder,
  type MotionClip,
  type MotionDocument,
  type MotionPose,
} from "@takten/animation/motion";
import type { DataSet } from "@takten/commands";
import type { TimelineRow } from "../../ui/timeline";

export type GameClip = { file: string; doc: ClipDoc; take: MotionClip };
export type LayerPreview = {
  base: GameClip;
  overlay: GameClip | null;
  player: ModelPose;
  primary: ModelBindingData;
  secondary: ModelBindingData | null;
  weight: number;
  mode: "cover" | "add";
  stepDt: number;
  contributions?: (time: number) => ModelContribution[];
  transition?: {
    from: string;
    to: string;
    name: string;
    duration: number;
    ease: number;
    start: number;
    offset: number;
    fromSpeed: number;
    toSpeed: number;
  };
};

export function gameClips(data: DataSet, model: string, takes: MotionClip[]) {
  const result: GameClip[] = [];
  for (const [file, value] of data) {
    if (!file.endsWith(".clip.json")) continue;
    const doc = value as ClipDoc;
    const binding = doc.model;
    if (binding?.source !== model) continue;
    const take = takes.find(
      (t) => t.name === binding.clip && (!binding.scene || binding.scene === t.scene),
    );
    if (take) result.push({ file, doc, take });
  }
  return result;
}

export function gameMarkers(
  data: DataSet,
  model: string,
  clip: MotionClip,
  preview: LayerPreview | null,
) {
  const items = preview
    ? [preview.base, ...(preview.overlay ? [preview.overlay] : [])]
    : gameClips(data, model, [clip]);
  const rows: TimelineRow[] = [];
  for (const [index, item] of items.entries()) {
    const { doc, file, take } = item;
    const length = doc.length ?? take.duration;
    const label = file
      .split("/")
      .at(-1)!
      .replace(/\.clip\.json$/, "");
    if (preview) {
      const base = index === 0;
      const state = base ? preview.transition?.from : preview.transition?.to;
      const share = base ? 1 : preview.weight;
      rows.push({
        id:
          (base ? "A · " : "B · ") +
          (state ?? take.name) +
          " · " +
          (preview.transition ? (base ? "out" : "in") : Math.round(share * 100) + "%"),
        times: [],
        readOnly: true,
        ...(preview.transition && {
          curve: (at: number) =>
            base ? 1 - layerSample(preview, at).weight : layerSample(preview, at).weight,
        }),
      });
    }
    for (const kind of ["markers", "events"] as const)
      for (const [track, entry] of Object.entries(doc[kind] ?? {})) {
        const offset = index
          ? (preview?.transition?.offset ?? 0)
          : (preview?.transition?.start ?? 0);
        const speed = (index ? preview?.transition?.toSpeed : preview?.transition?.fromSpeed) ?? 1;
        const keys = Object.keys(entry.keys)
          .map(Number)
          .sort((a, b) => a - b);
        const times: number[] = [];
        if (!preview) times.push(...keys.map((t) => (t / length) * clip.duration));
        else {
          const direction = doc.events?.[track]?.direction;
          const cues = keys.map((time) => ({ time }));
          const enabled = (ascending: boolean) =>
            kind !== "events" || direction !== (ascending ? "reverse" : "forward");
          if (keys.includes(offset) && enabled(speed >= 0)) times.push(0);
          eachCue(
            cues,
            length,
            doc.loop ?? "none",
            offset,
            speed * clip.duration,
            1,
            (_, at, ascending) => {
              if (enabled(ascending)) times.push((at - offset) / speed);
            },
          );
        }
        rows.push({
          id: (preview ? (index ? "B · " : "A · ") : "") + label + " · " + kind + " · " + track,
          times,
          readOnly: true,
          moments: true,
        });
      }
  }
  return rows;
}

/** Project the same target IDs, local rest transforms and accessor order as the delivered model. */
export function prepareLayers(
  doc: MotionDocument,
  rest: MotionPose,
  schema: AnimationSchema,
  base: GameClip,
  overlay: GameClip | null,
  weight: number,
  mode: LayerPreview["mode"],
  stepDt: number,
  machine?: MachinePreview,
): LayerPreview {
  const { rig, model } = doc;
  const name = base.take.scene;
  const nodes = rig.kind === "imported" ? rig.targets : rig.joints;
  const order = motionOrder(rig).filter(
    (id) => rig.kind !== "imported" || rig.targets[id]!.scenes.includes(name),
  );
  const indices = new Map(order.map((id, i) => [id, i]));
  const scene: ModelSceneData = {
    name,
    nodes: order.map((id, index) => ({
      id,
      index,
      parent: indices.get(nodes[id]!.parent ?? "") ?? -1,
      ...rest.local[id]!,
    })),
    sockets: Object.entries(doc.sockets).flatMap(([id, socket]) =>
      indices.has(socket.target)
        ? [
            {
              id,
              node: indices.get(socket.target)!,
              translation: socket.translation,
              rotation: socket.rotation ?? [0, 0, 0, 1],
              scale: [1, 1, 1],
            },
          ]
        : [],
    ),
  };
  function link({ file, doc, take }: GameClip) {
    const channels = take.tracks.map((track) => ({
      node: indices.get(track.target)!,
      path: track.path,
      interpolation: track.interpolation,
      times: track.keys.map((k) => k.time),
      values: track.keys.flatMap((k) => [
        ...(k.inTangent ?? []),
        ...k.value,
        ...(k.outTangent ?? []),
      ]),
    }));
    const models = new Map([
      [
        model,
        {
          defaultScene: name,
          scenes: [scene],
          clips: [{ id: doc.model!.clip, name: take.name, duration: take.duration, channels }],
        },
      ],
    ]);
    return compileClip(doc, file, schema, models).model!;
  }
  const primary = link(base);
  const secondary = overlay ? link(overlay) : null;
  const preview: LayerPreview = {
    base,
    overlay,
    weight,
    mode,
    stepDt,
    primary,
    secondary,
    player: new ModelPose(model, scene),
  };
  if (machine) {
    const { result, children, values, takeOf } = machine;
    if (result.transition) preview.transition = result.transition;
    const bind = (sample: StateSample) =>
      sample.parts.map((part) => ({ ...part, binding: link(part.game) }));
    const from = bind(result.from);
    const to = result.to ? bind(result.to) : [];
    const groups = children.map(({ source, sample }) => {
      const ref = source.mode === "additive" ? source.reference : "rest";
      const reference =
        ref === "rest"
          ? undefined
          : link(takeOf({ library: model, take: ref.take, loop: "hold" })).take;
      const blend = resolveLayerBlend(source, primary, reference, (key, reason) => {
        throw new Error(source.id + "/" + key + ": " + reason);
      });
      const influence = typeof source.weight === "number" ? source.weight : values[source.weight]!;
      if (!(influence >= 0 && influence <= 1))
        throw new Error(source.id + "/weight: expected 0..1");
      const parts = bind(sample);
      if (parts.some((part) => part.binding.rootMotion))
        throw new Error(source.id + ": only base may extract rootMotion");
      return { source, parts, blend, influence, sample };
    });
    preview.contributions = (time) => {
      const { phase, secondaryPhase, weight } = layerSample(preview, time);
      const out: ModelContribution[] = [];
      function add(
        parts: typeof from,
        position: number,
        share: number,
        group?: (typeof groups)[number],
      ) {
        for (const part of parts)
          out.push({
            binding: part.binding,
            phase: part.fixed ?? position,
            weight: part.weight * share,
            mode: part.additive ? "add" : "mix",
            group: group?.blend,
            influence: group?.influence ?? 1,
          });
      }
      add(from, phase, preview.transition ? 1 - weight : 1);
      add(to, secondaryPhase, weight);
      const phases = new Map([["base", preview.transition ? secondaryPhase : phase]]);
      for (const group of groups) {
        const { source, sample } = group;
        const speed = source.speed * sample.speed;
        const length = gameLength(sample.game);
        const seconds = time * speed + (speed < 0 ? length : sample.offset);
        const position = source.sync
          ? phases.get(source.sync)!
          : playedTime({ length, loop: sample.game.doc.loop }, 0, seconds / stepDt, stepDt) /
            length;
        phases.set(source.id, position);
        add(group.parts, position, 1, group);
      }
      return out;
    };
  }
  return preview;
}

export function gameLength(game: GameClip) {
  return game.doc.length ?? game.take.duration;
}

export function layerTimeline({ base, overlay, transition }: LayerPreview): MotionClip {
  const lead = overlay ?? base;
  const period = gameLength(lead) * (lead.doc.loop === "pingPong" ? 2 : 1);
  const duration = Math.max(period / Math.abs(transition?.toSpeed || 1), transition?.duration ?? 0);
  return { scene: lead.take.scene, name: transition?.name ?? lead.take.name, duration, tracks: [] };
}

export function layerSample(layer: LayerPreview, elapsed: number) {
  const { base, overlay, transition } = layer;
  function at(game: GameClip, offset: number, speed = 1) {
    const length = gameLength(game);
    const seconds = elapsed * speed + offset;
    if (seconds >= 0 && seconds <= length) return seconds / length;
    return (
      playedTime({ length, loop: game.doc.loop }, 0, seconds / layer.stepDt, layer.stepDt) / length
    );
  }
  const phase = at(base, transition?.start ?? 0, transition?.fromSpeed);
  const secondaryPhase = overlay ? at(overlay, transition?.offset ?? 0, transition?.toSpeed) : 0;
  const weight =
    transition && transition.duration > 0
      ? easeFns[transition.ease]!(Math.min(1, elapsed / transition.duration))
      : layer.weight;
  return { phase, secondaryPhase, weight };
}

/** Scrubbing only samples pose contributions. There is no world, cue sink or gameplay clock. */
export function gameTracks(base: MotionPose, layer: LayerPreview, time: number) {
  const { primary, secondary, player, mode } = layer;
  const { phase, secondaryPhase, weight } = layerSample(layer, time);
  player.preview(
    layer.contributions?.(time) ?? [
      {
        binding: primary,
        phase,
        weight: layer.transition ? 1 - weight : 1,
        mode: "mix",
        interval: undefined,
      },
      ...(secondary
        ? [
            {
              binding: secondary,
              phase: secondaryPhase,
              weight,
              mode: layer.transition ? ("mix" as const) : mode,
              interval: undefined,
            },
          ]
        : []),
    ],
  );
  for (const { id, local, weights, global } of player.nodes) {
    const { x, y, z, qx, qy, qz, qw, scaleX, scaleY, scaleZ } = local;
    base.local[id] = {
      translation: [x, y, z],
      rotation: [qx, qy, qz, qw],
      scale: [scaleX, scaleY, scaleZ],
      ...(weights.length && { weights: [...weights] }),
    };
    base.world[id] = { ...global };
  }
  base.sockets = Object.fromEntries(
    [...player.sockets].map(([id, transform]) => [id, { ...transform }]),
  );
  return base;
}

type StateSample = {
  game: GameClip;
  speed: number;
  offset: number;
  parts: { game: GameClip; weight: number; additive: boolean; fixed: number | undefined }[];
};
type MachinePreview = {
  result: ReturnType<typeof machineTransition>;
  children: { source: MachineLayerDoc; sample: StateSample }[];
  values: Record<string, number>;
  takeOf: (ref: Exclude<ClipRef3D, string>) => GameClip;
};

export function previewMachine(
  model: MotionDocument,
  takes: MotionClip[],
  games: GameClip[],
  paths: string[],
  compiled: MachineData,
  child: (path: string) => MachineData,
  state: string,
  values: Record<string, number>,
  elapsed: number,
  stepDt: number,
): MachinePreview {
  const takeOf = (ref: Exclude<ClipRef3D, string>): GameClip => {
    const take = model.clips[ref.take] ?? takes.find((t) => t.name === ref.take);
    if (ref.library !== model.model || !take || (ref.binding && ref.binding !== take.scene))
      throw new Error(ref.library + ": missing take " + ref.take);
    return {
      file: ref.library + "#" + ref.take,
      take,
      doc: {
        model: { source: model.model, clip: ref.take },
        loop: ref.loop === "loop" ? "loop" : "none",
      },
    };
  };
  const all = [...games];
  function load(name: string, data: MachineData) {
    return loadMachine(
      name,
      data,
      stepDt,
      (path) => paths.indexOf(path),
      (ref) => {
        const game = takeOf(ref);
        all.push(game);
        return previewClip(game, stepDt);
      },
    );
  }
  const machine = load(model.model, compiled);
  const result = machineTransition(machine, all, state, values, elapsed, stepDt);
  const children = (compiled.layers ?? []).map((source) => {
    const data = child(source.machine);
    if (data.layers?.length) throw new Error(source.id + ": nested parallel machine");
    const preview = machineTransition(load(source.machine, data), all, "", {}, elapsed, stepDt);
    return { source, sample: preview.to ?? preview.from };
  });
  const defaults = Object.fromEntries(
    Object.entries(compiled.parameters ?? {}).filter(
      (entry): entry is [string, number] => typeof entry[1] === "number",
    ),
  );
  return { result, children, values: { ...defaults, ...values }, takeOf };
}

function previewClip(game: GameClip, stepDt: number): Clip {
  return {
    name: game.file,
    length: Math.round((gameLength(game) / stepDt) * TICKS_PER_STEP),
    loop: game.doc.loop ?? "none",
    cues: [],
    tracks: [],
    fadeFrom: new Map(),
  };
}

export function machineTransition(
  machine: ReturnType<typeof loadMachine>,
  games: GameClip[],
  state: string,
  values: Record<string, number>,
  elapsed: number,
  stepDt: number,
) {
  const from = machine.states.find((s) => s.name === state) ?? machine.states[machine.start]!;
  const params = {
    get(i: number) {
      const name = machine.parameterNames[i]!;
      const initial = machine.parameters[name];
      return values[name] ?? (typeof initial === "number" ? initial : Number(initial === true));
    },
  };
  function sample(node: typeof from): StateSample {
    const fading: number[] = [];
    const weights = {
      get: (i: number) => fading[i] ?? 0,
      set: (i: number, value: number) => {
        fading[i] = value;
      },
    };
    for (const blend of node.fading) advanceFading(blend, params, weights, true);
    const leaves = new Leaves((index) => {
      const game = games[index];
      if (!game) throw new Error(node.name + " needs a clip from another model or scene.");
      return previewClip(game, stepDt);
    }, stepDt).collect(node.motion, params, weights);
    const parts = leaves.clips.map((clip, i) => ({
      game: games.find((game) => game.file === clip.name)!,
      weight: leaves.weights[i]!,
      additive: leaves.additive[i]!,
      fixed: leaves.fixed[i]! < 0 ? undefined : leaves.fixed[i]! / clip.length,
    }));
    const main = parts[leaves.main()]!;
    const game = {
      ...main.game,
      doc: { ...main.game.doc, length: (leaves.length() * stepDt) / TICKS_PER_STEP },
    };
    const speed =
      main.fixed !== undefined
        ? 0
        : node.speedParameter < 0
          ? node.speed
          : params.get(node.speedParameter);
    return { game, speed, offset: (main.fixed ?? 0) * gameLength(game), parts };
  }
  const base = sample(from);
  const length = gameLength(base.game);
  const at = elapsed * base.speed + base.offset;
  const steps = Math.round(elapsed / stepDt);
  const period = base.game.doc.loop === "pingPong" ? 2 * length : length;
  const taken = chooseTransition(
    machine,
    from,
    (t) =>
      (!t.atEnd || Math.abs(at) >= period) && steps >= t.afterSteps && (!t.when || t.when(params)),
  );
  if (!taken)
    return { base: base.game, state: from.name, overlay: null, from: base, to: undefined };
  const to = machine.states[taken.to]!;
  const other = sample(to);
  const start =
    at >= 0 && at <= length
      ? at
      : playedTime({ length, loop: base.game.doc.loop }, 0, at / stepDt, stepDt);
  const offset = taken.sync ? (start / length) * gameLength(other.game) : other.offset;
  return {
    base: base.game,
    state: to.name,
    from: base,
    to: other,
    overlay: other.game,
    transition: {
      name: machine.transitionIds[taken.index]!,
      from: from.name,
      to: to.name,
      start,
      offset,
      duration: taken.fadeSteps * stepDt,
      ease: taken.ease,
      fromSpeed: base.speed,
      toSpeed: other.speed,
    },
  };
}
