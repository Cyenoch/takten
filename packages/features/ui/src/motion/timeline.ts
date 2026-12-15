import { toHex, type Rgba } from "../color";
import { markPaint, type Paint, type PaintKey, type UiNode } from "../node";
import { restyle } from "../restyle";
import type { MotionToken } from "../theme";
import type { Ui } from "../ui";
import { play, timingOf, type AnimateOptions, type AnimateTo } from "./animate";
import { Ending, type Playback, type Run } from "./run";
import { removeTrack, trackOf } from "./track";

/**
 * When a step starts: seconds from the start of the timeline, "+0.1" or "-0.1" after or before the end of the step
 * above, or "with" that step. Default: when the step above ends.
 */
export type StepTime = number | `+${number}` | `-${number}` | "with";

type StepOptions = AnimateOptions & { readonly at?: StepTime };

export type TimelineStep =
  | readonly [
      target: UiNode | readonly UiNode[],
      to: AnimateTo,
      options?: MotionToken | StepOptions,
    ]
  /** For sounds, effects and whatever else belongs to a moment. `finish` calls it too. */
  | readonly [call: () => void, options?: { readonly at?: StepTime }];

export interface TimelinePlayback extends Playback {
  /** Jumps to the end. With `silent`, skips outstanding callback cues. */
  finish(options?: { readonly silent?: boolean }): void;
}

const COLOR_KEYS = new Set<PaintKey>(["background", "borderColor", "color", "outlineColor"]);

interface Cue {
  readonly at: number;
  readonly end: number;
  readonly duration: number;
  /** Nobody waits for a loop. */
  readonly loop: boolean;
  readonly isCall: boolean;
  readonly call?: (() => void) | undefined;
  readonly nodes: readonly UiNode[];
  readonly to: AnimateTo;
  readonly options: MotionToken | StepOptions;
  readonly keys: readonly PaintKey[];
  /** Captured explicit `[from, to]` overrides per node once resolved on first play/seek. */
  capturedTo: Map<UiNode, AnimateTo> | undefined;
  capturedRgba: Map<UiNode, Map<PaintKey, Rgba>> | undefined;
  runs: Run[];
}

interface NodeSnapshot {
  readonly node: UiNode;
  readonly animated: Record<string, unknown> | undefined;
  readonly keys: readonly PaintKey[];
  readonly paintValues: readonly Paint[PaintKey][];
  readonly targetValues: readonly Paint[PaintKey][];
}

const clonePaintValue = (value: Paint[PaintKey]): Paint[PaintKey] =>
  Array.isArray(value) ? ([value[0], value[1], value[2], value[3]] as Rgba) : value;

const isCall = (
  step: TimelineStep,
): step is Extract<TimelineStep, readonly [() => void, ...unknown[]]> =>
  typeof step[0] === "function";

function startOf(at: StepTime | undefined, previous: { start: number; end: number }): number {
  if (at === undefined) return previous.end;
  if (at === "with") return previous.start;
  return Math.max(0, typeof at === "number" ? at : previous.end + Number(at));
}

function longest(nodes: readonly UiNode[], options: MotionToken | StepOptions): number {
  const { stagger = 0 } = typeof options === "string" ? {} : options;
  let max = 0;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    const { duration, delay } = timingOf(node, options);
    const wait = typeof stagger === "number" ? stagger * i : stagger(i, nodes.length);
    const end = delay + duration + wait;
    if (end > max) max = end;
  }
  return max;
}

/** Puts every property where its first step starts from, so nothing is seen at its end before its turn. */
function prepare(steps: readonly TimelineStep[]): void {
  const prepared = new Map<UiNode, Set<string>>();
  for (let s = 0; s < steps.length; s++) {
    const step = steps[s]!;
    if (isCall(step)) continue;
    const target = step[0];
    const nodes = Array.isArray(target) ? (target as readonly UiNode[]) : [target as UiNode];
    const to = step[1];
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      let known = prepared.get(node);
      if (!known) {
        known = new Set();
        prepared.set(node, known);
      }
      let starts: Record<string, unknown> | undefined;
      for (const [key, value] of Object.entries(to)) {
        if (Array.isArray(value) && !known.has(key)) {
          starts ??= {};
          starts[key] = value[0];
        }
        known.add(key);
      }
      if (starts !== undefined) node.animate(starts as AnimateTo, { duration: "none" });
    }
  }
}

/** Captures snapshot values for every `(node, key)` touched by `steps` in their current state. */
function captureSnapshots(steps: readonly TimelineStep[]): NodeSnapshot[] {
  const touched = new Map<UiNode, Set<PaintKey>>();
  for (let s = 0; s < steps.length; s++) {
    const step = steps[s]!;
    if (isCall(step)) continue;
    const target = step[0];
    const nodes = Array.isArray(target) ? (target as readonly UiNode[]) : [target as UiNode];
    const keys = Object.keys(step[1]) as PaintKey[];
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      let set = touched.get(node);
      if (!set) {
        set = new Set();
        touched.set(node, set);
      }
      for (let k = 0; k < keys.length; k++) set.add(keys[k]!);
    }
  }
  const snapshots: NodeSnapshot[] = [];
  for (const [node, keySet] of touched) {
    const keys = Array.from(keySet);
    const paintValues: Paint[PaintKey][] = [];
    const targetValues: Paint[PaintKey][] = [];
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      paintValues.push(clonePaintValue(node.paint[key]));
      targetValues.push(clonePaintValue(node.targets[key]));
    }
    snapshots.push({
      node,
      animated: node.sources.animated ? { ...node.sources.animated } : undefined,
      keys,
      paintValues,
      targetValues,
    });
  }
  return snapshots;
}

function findSnapshotIndex(
  snapshots: readonly NodeSnapshot[],
): Map<UiNode, { animated: Record<string, unknown> | undefined; byKey: Map<PaintKey, number> }> {
  const index = new Map<
    UiNode,
    { animated: Record<string, unknown> | undefined; byKey: Map<PaintKey, number> }
  >();
  for (let i = 0; i < snapshots.length; i++) {
    const snap = snapshots[i]!;
    const byKey = new Map<PaintKey, number>();
    for (let k = 0; k < snap.keys.length; k++) byKey.set(snap.keys[k]!, k);
    index.set(snap.node, { animated: snap.animated, byKey });
  }
  return index;
}

function restoreSingleKeyFromSnapshot(
  node: UiNode,
  key: PaintKey,
  snapshot: NodeSnapshot,
  keyIndex: number,
): void {
  if (node.disposed) return;
  const active = trackOf(node, key);
  if (active) removeTrack(node, active, false, false, false);
  const paintVal = clonePaintValue(snapshot.paintValues[keyIndex]!);
  const targetVal = clonePaintValue(snapshot.targetValues[keyIndex]!);
  (node.paint as unknown as Record<PaintKey, unknown>)[key] = paintVal;
  (node.targets as unknown as Record<PaintKey, unknown>)[key] = targetVal;
  const nextAnimated: Record<string, unknown> = { ...node.sources.animated };
  if (snapshot.animated && Object.prototype.hasOwnProperty.call(snapshot.animated, key)) {
    nextAnimated[key] = snapshot.animated[key];
  } else {
    delete nextAnimated[key];
  }
  node.sources.animated = nextAnimated;
  if (node.styled) restyle(node);
  else markPaint(node);
}

function filterAnimateTo(to: AnimateTo, keys: readonly PaintKey[]): AnimateTo {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (Object.prototype.hasOwnProperty.call(to, key)) {
      out[key] = (to as Record<string, unknown>)[key];
    }
  }
  return out as AnimateTo;
}

function restoreSnapshots(snapshots: readonly NodeSnapshot[]): void {
  for (let i = 0; i < snapshots.length; i++) {
    const snap = snapshots[i]!;
    const { node, animated, keys, paintValues, targetValues } = snap;
    if (node.disposed) continue;
    node.sources.animated = animated ? { ...animated } : undefined;
    for (let k = 0; k < keys.length; k++) {
      const key = keys[k]!;
      const active = trackOf(node, key);
      if (active) removeTrack(node, active, false, false, false);
      (node.paint as unknown as Record<PaintKey, unknown>)[key] = clonePaintValue(paintValues[k]!);
      (node.targets as unknown as Record<PaintKey, unknown>)[key] = clonePaintValue(
        targetValues[k]!,
      );
    }
    if (node.styled) restyle(node);
  }
}

/** Captures explicit `[from, to]` starts from the node's current pose before launching a cue. */
function captureCueStarts(cue: Cue): void {
  if (cue.capturedTo !== undefined) return;
  const map = new Map<UiNode, AnimateTo>();
  let rgbaMap: Map<UiNode, Map<PaintKey, Rgba>> | undefined;
  for (let i = 0; i < cue.nodes.length; i++) {
    const node = cue.nodes[i]!;
    const resolved: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(cue.to)) {
      if (Array.isArray(value)) {
        resolved[key] = value;
      } else {
        const current = node.paint[key as PaintKey];
        if (COLOR_KEYS.has(key as PaintKey) && Array.isArray(current)) {
          rgbaMap ??= new Map();
          let nodeRgba = rgbaMap.get(node);
          if (!nodeRgba) {
            nodeRgba = new Map();
            rgbaMap.set(node, nodeRgba);
          }
          nodeRgba.set(key as PaintKey, [current[0], current[1], current[2], current[3]]);
          resolved[key] = [toHex(current as Rgba), value];
        } else {
          resolved[key] = [current, value];
        }
      }
    }
    map.set(node, resolved as AnimateTo);
  }
  cue.capturedTo = map;
  cue.capturedRgba = rgbaMap;
}

const isEntered = (at: number, t: number, forward: boolean): boolean =>
  t > 0 ? at <= t : forward ? at <= 0 : false;

function isAnyActive(list: readonly Run[]): boolean {
  for (let i = 0; i < list.length; i++) {
    if (list[i]!.isActive()) return true;
  }
  return false;
}

/**
 * Several animations in an order:
 *
 *     timeline([
 *       [panel, { y: [40, 0], opacity: [0, 1] }, "bouncy"],
 *       [stars, { scale: [0, 1] }, { bounce: 0.5, stagger: 0.1, at: "-0.1" }],
 *       [() => chime.play(), { at: "with" }],
 *     ]);
 *
 * Whatever starts `from` somewhere is put there at once. A spring counts with its `duration`, a
 * loop with one round; `finished` does not wait for it, and `finish` lets it go on.
 */
export function timeline(steps: readonly TimelineStep[]): TimelinePlayback {
  const cues: Cue[] = [];
  const all = new Set<UiNode>();
  let ui: Ui | undefined;
  let previous = { start: 0, end: 0 };
  let totalDuration = 0;

  for (let s = 0; s < steps.length; s++) {
    const step = steps[s]!;
    if (isCall(step)) {
      const [call, options] = step;
      const start = startOf(options?.at, previous);
      previous = { start, end: start };
      if (start > totalDuration) totalDuration = start;
      cues.push({
        at: start,
        end: start,
        duration: 0,
        loop: false,
        isCall: true,
        call,
        nodes: [],
        to: {},
        options: {},
        keys: [],
        capturedTo: undefined,
        capturedRgba: undefined,
        runs: [],
      });
      continue;
    }
    const [target, to, options = {}] = step;
    const nodes = Array.isArray(target) ? (target as readonly UiNode[]) : [target as UiNode];
    const baseOptions = typeof options === "string" ? { duration: options } : options;
    const stagger = baseOptions.stagger ?? 0;
    const keys = Object.keys(to) as PaintKey[];
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      all.add(node);
      ui ??= node.ui;
    }
    const start = startOf(baseOptions.at, previous);
    const loop = baseOptions.loop !== undefined;
    if (stagger === 0 || nodes.length === 0) {
      const dur = longest(nodes, options);
      const end = start + dur;
      previous = { start, end };
      if (end > totalDuration) totalDuration = end;
      cues.push({
        at: start,
        end,
        duration: dur,
        loop,
        isCall: false,
        nodes,
        to,
        options,
        keys,
        capturedTo: undefined,
        capturedRgba: undefined,
        runs: [],
      });
    } else {
      const nodeOptions: AnimateOptions = { ...baseOptions, stagger: 0 };
      let groupStart = Number.POSITIVE_INFINITY;
      let groupEnd = 0;
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i]!;
        const wait = typeof stagger === "number" ? stagger * i : stagger(i, nodes.length);
        const nodeStart = Math.max(0, start + wait);
        const timing = timingOf(node, nodeOptions);
        const nodeDur = timing.delay + timing.duration;
        const nodeEnd = nodeStart + nodeDur;
        if (nodeStart < groupStart) groupStart = nodeStart;
        if (nodeEnd > groupEnd) groupEnd = nodeEnd;
        cues.push({
          at: nodeStart,
          end: nodeEnd,
          duration: nodeDur,
          loop,
          isCall: false,
          nodes: [node],
          to,
          options: nodeOptions,
          keys,
          capturedTo: undefined,
          capturedRgba: undefined,
          runs: [],
        });
      }
      previous = { start: groupStart, end: groupEnd };
      if (groupEnd > totalDuration) totalDuration = groupEnd;
    }
  }

  if (!ui) throw new Error("[ui] a timeline needs at least one step with a node");
  const allNodes = Array.from(all);
  cues.sort((a, b) => a.at - b.at);
  const snapshots = captureSnapshots(steps);
  prepare(steps);
  const baseSnapshots = captureSnapshots(steps);
  const baseIndex = findSnapshotIndex(baseSnapshots);
  const baseSnapByNode = new Map<UiNode, NodeSnapshot>();
  for (let i = 0; i < baseSnapshots.length; i++) {
    baseSnapByNode.set(baseSnapshots[i]!.node, baseSnapshots[i]!);
  }

  const ending = new Ending();
  const running: Run[] = [];
  const loops: Run[] = [];
  const cueActive = new Uint8Array(cues.length);
  let time = 0;
  let next = 0;
  let started = false;
  let paused = false;
  let speed = 1;
  let reversed = false;
  let ended = false;

  const playCueNodes = (
    cue: Cue,
    soonTimeline: number,
    useCaptured: boolean,
    subsetKeys?: Map<UiNode, readonly PaintKey[]>,
  ): Run[] => {
    const { options } = cue;
    if (
      subsetKeys === undefined &&
      (!useCaptured || cue.capturedTo === undefined || cue.nodes.length <= 1)
    ) {
      const to =
        useCaptured && cue.capturedTo !== undefined && cue.nodes.length === 1
          ? (cue.capturedTo.get(cue.nodes[0]!) ?? cue.to)
          : cue.to;
      return [play(cue.nodes, to, options, soonTimeline, cues)];
    }
    const runs: Run[] = [];
    for (let i = 0; i < cue.nodes.length; i++) {
      const n = cue.nodes[i]!;
      let keysForNode: readonly PaintKey[] | undefined;
      if (subsetKeys !== undefined) {
        keysForNode = subsetKeys.get(n);
        if (keysForNode === undefined || keysForNode.length === 0) continue;
      }
      const nodeTo = (useCaptured ? cue.capturedTo?.get(n) : undefined) ?? cue.to;
      const filteredTo =
        keysForNode !== undefined && keysForNode.length < cue.keys.length
          ? filterAnimateTo(nodeTo, keysForNode)
          : nodeTo;
      runs.push(play([n], filteredTo, options, soonTimeline, cues));
    }
    return runs;
  };

  const findOwnerCue = (node: UiNode, key: PaintKey, uptoIndex: number): number => {
    for (let j = uptoIndex - 1; j >= 0; j--) {
      const c = cues[j]!;
      if (c.isCall) continue;
      if (c.keys.indexOf(key) >= 0 && c.nodes.indexOf(node) >= 0) return j;
    }
    return -1;
  };

  const applyCueEndKey = (cue: Cue, node: UiNode, key: PaintKey): void => {
    if (node.disposed) return;
    const existing = trackOf(node, key);
    if (existing) removeTrack(node, existing, false, false, false);
    const raw = (cue.to as Record<string, unknown>)[key];
    const endVal = Array.isArray(raw) ? raw[1] : raw;
    play([node], { [key]: endVal } as AnimateTo, { duration: 0 }, 0, cues);
  };

  const launchCue = (
    index: number,
    soonTimeline: number,
    useCaptured = false,
  ): readonly Run[] | undefined => {
    const cue = cues[index]!;
    if (cue.isCall) {
      cue.call?.();
      return undefined;
    }
    const runs = playCueNodes(cue, soonTimeline, useCaptured);
    if (!useCaptured && cue.capturedTo === undefined) {
      const map = new Map<UiNode, AnimateTo>();
      let rgbaMap: Map<UiNode, Map<PaintKey, Rgba>> | undefined;
      for (let i = 0; i < cue.nodes.length; i++) {
        const node = cue.nodes[i]!;
        const resolved: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(cue.to)) {
          if (Array.isArray(value)) {
            resolved[key] = value;
          } else {
            const k = key as PaintKey;
            const tr = trackOf(node, k);
            const startVal = tr !== undefined ? tr.from : node.paint[k];
            if (COLOR_KEYS.has(k) && Array.isArray(startVal)) {
              rgbaMap ??= new Map();
              let nodeRgba = rgbaMap.get(node);
              if (!nodeRgba) {
                nodeRgba = new Map();
                rgbaMap.set(node, nodeRgba);
              }
              nodeRgba.set(k, [startVal[0], startVal[1], startVal[2], startVal[3]]);
              resolved[key] = [toHex(startVal as Rgba), value];
            } else {
              resolved[key] = [startVal, value];
            }
          }
        }
        map.set(node, resolved as AnimateTo);
      }
      cue.capturedTo = map;
      cue.capturedRgba = rgbaMap;
    }
    cue.runs = runs;
    cueActive[index] = 1;
    const list = cue.loop ? loops : running;
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i]!;
      if (speed !== 1) r.setSpeed(speed);
      if (paused) r.pause();
      if (reversed) r.reverse();
      list.push(r);
    }
    return runs;
  };

  const close = (complete: boolean) => {
    if (ended) return;
    ended = true;
    stopFrames();
    let arrived = complete;
    for (let i = 0; i < running.length; i++) {
      const p = running[i]!;
      if (!p.isActive() && !p.didArrive) {
        arrived = false;
        break;
      }
    }
    ending.settle(arrived);
  };

  const stopFrames = ui.onFrame((dt) => {
    if (ended) return;
    // What comes next, sounds included, belonged to something that is no longer there.
    let allDisposed = true;
    for (let i = 0; i < allNodes.length; i++) {
      if (!allNodes[i]!.disposed) {
        allDisposed = false;
        break;
      }
    }
    if (allDisposed) {
      close(false);
      return;
    }
    const rawScale = ui.timeScale.peek();
    const scale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 0;
    if (paused || speed === 0 || scale === 0) return;

    const prev = time;
    const firstTick = !started;
    started = true;
    const delta = dt * scale * speed;

    if (!reversed) {
      time = Math.min(totalDuration, prev + delta);
      while (!ended && next < cues.length && cues[next]!.at <= time) {
        const index = next++;
        const cue = cues[index]!;
        const soon = firstTick && cue.at === 0 ? 0 : Math.max(0, cue.at - prev);
        launchCue(index, soon, cue.capturedTo !== undefined);
      }
      if (!ended && next === cues.length && !isAnyActive(running)) {
        close(true);
      }
      return;
    }

    time = Math.max(0, prev - delta);
    let released: Map<UiNode, Set<PaintKey>> | undefined;
    while (next > 0 && !isEntered(cues[next - 1]!.at, time, false)) {
      const i = --next;
      const cue = cues[i]!;
      if (cue.isCall) {
        cue.call?.();
        continue;
      }
      if (cue.loop) continue;
      for (let rIdx = 0; rIdx < cue.runs.length; rIdx++) {
        const r = cue.runs[rIdx]!;
        const runIdx = running.indexOf(r);
        if (runIdx >= 0) running.splice(runIdx, 1);
        if (r.isActive()) r.stop();
      }
      cue.runs = [];
      cueActive[i] = 0;
      released ??= new Map();
      for (let nIdx = 0; nIdx < cue.nodes.length; nIdx++) {
        const n = cue.nodes[nIdx]!;
        let keySet = released.get(n);
        if (!keySet) {
          keySet = new Set();
          released.set(n, keySet);
        }
        for (let kIdx = 0; kIdx < cue.keys.length; kIdx++) keySet.add(cue.keys[kIdx]!);
      }
    }

    if (released !== undefined) {
      for (const [node, keySet] of released) {
        if (node.disposed) continue;
        for (const key of keySet) {
          const ownerIdx = findOwnerCue(node, key, next);
          if (ownerIdx < 0) {
            const snap = baseSnapByNode.get(node);
            const kIdx = baseIndex.get(node)?.byKey.get(key);
            if (snap !== undefined && kIdx !== undefined) {
              restoreSingleKeyFromSnapshot(node, key, snap, kIdx);
            }
          } else {
            const ownerCue = cues[ownerIdx]!;
            if (!ownerCue.loop && ownerCue.end <= time) {
              applyCueEndKey(ownerCue, node, key);
            }
          }
        }
      }
    }

    for (let j = next - 1; j >= 0; j--) {
      const cue = cues[j]!;
      if (cue.isCall || cue.loop) continue;
      if (!(cue.at < time && time < cue.end)) continue;
      if (released === undefined && cueActive[j] === 1 && prev < cue.end) continue;

      let missingByNode: Map<UiNode, PaintKey[]> | undefined;
      for (let nIdx = 0; nIdx < cue.nodes.length; nIdx++) {
        const node = cue.nodes[nIdx]!;
        if (node.disposed) continue;
        for (let kIdx = 0; kIdx < cue.keys.length; kIdx++) {
          const key = cue.keys[kIdx]!;
          if (findOwnerCue(node, key, next) !== j) continue;
          const tr = trackOf(node, key);
          if (tr === undefined || tr.run === undefined || cue.runs.indexOf(tr.run) < 0) {
            missingByNode ??= new Map();
            let arr = missingByNode.get(node);
            if (!arr) {
              arr = [];
              missingByNode.set(node, arr);
            }
            arr.push(key);
          }
        }
      }
      if (missingByNode === undefined) continue;
      const runs = playCueNodes(cue, 0, cue.capturedTo !== undefined, missingByNode);
      const localTime = time - cue.at;
      for (let rIdx = 0; rIdx < runs.length; rIdx++) {
        const r = runs[rIdx]!;
        if (speed !== 1) r.setSpeed(speed);
        if (paused) r.pause();
        r.reverse();
        r.seek(localTime);
        r.markSkipStepOnce();
        cue.runs.push(r);
        running.push(r);
      }
      cueActive[j] = 1;
    }

    if (!ended && time <= 0 && !isAnyActive(running)) {
      close(true);
    }
  });

  const playback: TimelinePlayback = {
    get finished() {
      return ending.finished;
    },
    pause() {
      if (ended) return;
      paused = true;
      for (let i = 0; i < running.length; i++) running[i]!.pause();
      for (let i = 0; i < loops.length; i++) loops[i]!.pause();
    },
    resume() {
      if (ended) return;
      paused = false;
      for (let i = 0; i < running.length; i++) running[i]!.resume();
      for (let i = 0; i < loops.length; i++) loops[i]!.resume();
    },
    setSpeed(rate: number) {
      if (!Number.isFinite(rate) || rate < 0) {
        throw new Error(`[ui] playback speed must be a finite number >= 0, got ${rate}`);
      }
      if (ended) return;
      speed = rate;
      for (let i = 0; i < running.length; i++) running[i]!.setSpeed(rate);
      for (let i = 0; i < loops.length; i++) loops[i]!.setSpeed(rate);
    },
    seek(rawTime: number) {
      if (!Number.isFinite(rawTime)) {
        throw new Error(`[ui] seek time must be a finite number, got ${rawTime}`);
      }
      if (ended) return;
      const target = Math.max(0, Math.min(totalDuration, rawTime));
      for (let i = 0; i < running.length; i++) running[i]!.stop();
      for (let i = 0; i < loops.length; i++) loops[i]!.stop();
      running.length = 0;
      loops.length = 0;
      for (let i = 0; i < cues.length; i++) cues[i]!.runs = [];
      cueActive.fill(0);
      restoreSnapshots(snapshots);
      prepare(steps);

      const runCueIndex = new Map<Run, number>();
      const advanceActiveCues = (atTime: number) => {
        for (let i = running.length - 1; i >= 0; i--) {
          const r = running[i]!;
          const cueIdx = runCueIndex.get(r)!;
          const c = cues[cueIdx]!;
          if (!r.isActive()) {
            running.splice(i, 1);
            const pos = c.runs.indexOf(r);
            if (pos >= 0) c.runs.splice(pos, 1);
            if (c.runs.length === 0) cueActive[cueIdx] = 2;
            continue;
          }
          if (atTime >= c.end && c.duration > 0) {
            r.finish();
            running.splice(i, 1);
            const pos = c.runs.indexOf(r);
            if (pos >= 0) c.runs.splice(pos, 1);
            if (c.runs.length === 0) cueActive[cueIdx] = 2;
          } else {
            r.seek(atTime - c.at);
          }
        }
        for (let i = 0; i < loops.length; i++) {
          const r = loops[i]!;
          const cueIdx = runCueIndex.get(r)!;
          r.seek(atTime - cues[cueIdx]!.at);
        }
      };

      let nextIndex = 0;
      for (let i = 0; i < cues.length; i++) {
        const cue = cues[i]!;
        if (cue.at > target) break;
        if (cue.isCall) {
          if (cue.at < target || target > 0) nextIndex = i + 1;
          continue;
        }
        advanceActiveCues(cue.at);
        if (!cue.loop && cue.duration === 0) {
          nextIndex = i + 1;
          captureCueStarts(cue);
          const runs = playCueNodes(cue, 0, true);
          for (let rIdx = 0; rIdx < runs.length; rIdx++) runs[rIdx]!.finish();
          cue.runs = [];
          cueActive[i] = 2;
          continue;
        }
        nextIndex = i + 1;
        captureCueStarts(cue);
        const runs = playCueNodes(cue, 0, true);
        cue.runs = runs;
        cueActive[i] = 1;
        const list = cue.loop ? loops : running;
        for (let rIdx = 0; rIdx < runs.length; rIdx++) {
          const r = runs[rIdx]!;
          runCueIndex.set(r, i);
          list.push(r);
        }
      }
      advanceActiveCues(target);
      for (let i = 0; i < running.length; i++) {
        const r = running[i]!;
        if (speed !== 1) r.setSpeed(speed);
        if (paused) r.pause();
        if (reversed) r.reverse();
      }
      for (let i = 0; i < loops.length; i++) {
        const r = loops[i]!;
        if (speed !== 1) r.setSpeed(speed);
        if (paused) r.pause();
        if (reversed) r.reverse();
      }
      time = target;
      next = nextIndex;
      started = true;
    },
    reverse() {
      if (ended) return;
      reversed = !reversed;
      if (reversed) {
        for (let i = 0; i < cues.length; i++) {
          if (!cues[i]!.isCall && !cues[i]!.loop && cues[i]!.end <= time) {
            cueActive[i] = 2;
          }
        }
      }
      for (let i = 0; i < running.length; i++) running[i]!.reverse();
      for (let i = 0; i < loops.length; i++) loops[i]!.reverse();
    },
    finish({ silent = false } = {}) {
      if (ended) return;
      for (let i = 0; i < running.length; i++) running[i]!.finish();
      while (next < cues.length) {
        const idx = next++;
        if (silent && cues[idx]!.isCall) continue;
        const runs = launchCue(idx, 0, false);
        if (runs && !cues[idx]!.loop) {
          for (let rIdx = 0; rIdx < runs.length; rIdx++) runs[rIdx]!.finish();
        }
      }
      close(true);
    },
    stop() {
      if (ended) return;
      for (let i = 0; i < running.length; i++) running[i]!.stop();
      for (let i = 0; i < loops.length; i++) loops[i]!.stop();
      close(false);
    },
    cancel() {
      playback.stop();
    },
  };

  return playback;
}
