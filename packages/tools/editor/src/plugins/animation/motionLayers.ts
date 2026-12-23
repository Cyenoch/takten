import { playedTime } from "@takten/animation/editing";
import { easeFns } from "@takten/tween";
import {
  chooseTransition,
  eachCue,
  type loadMachine,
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
          clips: [{ name: take.name, duration: take.duration, channels }],
        },
      ],
    ]);
    return compileClip(doc, file, schema, models).model!;
  }
  return {
    base,
    overlay,
    weight,
    mode,
    stepDt,
    primary: link(base),
    secondary: overlay ? link(overlay) : null,
    player: new ModelPose(model, scene),
  };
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
  player.preview([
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
  ]);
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
  function sample(node: typeof from) {
    if (node.motion.kind !== "clip")
      throw new Error(node.name + " uses a blend tree. Preview its component clips under Layers.");
    const game = games[node.motion.clip];
    if (!game) throw new Error(node.name + " needs a clip from another model or scene.");
    const fixed = node.motion.at >= 0;
    const speed = fixed
      ? 0
      : node.speedParameter < 0
        ? node.speed
        : params.get(node.speedParameter);
    const offset = fixed ? Math.max(0, Math.min(gameLength(game), params.get(node.motion.at))) : 0;
    return { game, speed, offset };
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
  if (!taken) return { base: base.game, state: from.name, overlay: null };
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
