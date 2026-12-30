export * from "./binding";
// `@takten/animation/editing`: what an editor needs to show and record clips. Never part of a game.
import { entitySlot, type EntityId, type World } from "@takten/ecs";
import { mat2d, type Mat2d } from "@takten/math";
import { animationWriteError, type ComponentRegistry } from "@takten/scene";
import {
  ChildOf,
  GlobalTransform2D,
  PrevGlobalTransform2D,
  Transform2D,
  parentSeenBy,
} from "@takten/transform";

import { animatorOf, libraryOf, type AnimationTarget } from "./api";
import { curveOf, latestClips } from "./clip";
import {
  TRACK_SECTIONS,
  type AnimationSchema,
  type ClipDoc,
  type KeyDoc,
  type SpriteTrackDoc,
} from "./clipDoc";
import { compileClip } from "./compile";
import { AnimationPlayer, AnimationStateMachine } from "./components";
import type { ClipData } from "./data";
import { IkChain2D, solveChain } from "./ik";
import { PartFinder, partId } from "./parts";
import { dressSkinSet, SkinSet } from "./skinSet";
import { TICKS_PER_STEP, advanceTime, clipTimeAt, toTicks, type LoopMode } from "./time";

export { parseTrackPath, trackPath, type TrackPath } from "./clip";
export { KEY_EASES, TRACK_SECTIONS, blendOf, trackType, type TrackSection } from "./clipDoc";
export { LOOP_MODES, type LoopMode } from "./time";

const finderOf = (world: World) =>
  new PartFinder(
    world,
    (e) => world.has(e, AnimationPlayer) || world.has(e, AnimationStateMachine),
  );

/** The entities that the tracks of a clip on `root` can name, by `partId`; `root` itself is `partId("")`. */
export function partEntities(world: World, root: EntityId): ReadonlyMap<number, EntityId> {
  const parts = finderOf(world);
  parts.begin(root);
  return new Map([[partId(""), root], ...parts.all()]);
}

/** Whether a clip can have a track for the field. */
export function canAnimate(registry: ComponentRegistry, component: string, field: string): boolean {
  const entry = registry.get(component);
  const type = entry?.fields.get(field);
  return (
    type !== undefined &&
    type.kind !== "entity" &&
    type.kind !== "list" &&
    !animationWriteError(entry?.labels.get(field))
  );
}

/** Seconds a clip takes: its `length`, else the time of its last key. */
export const clipLength = (doc: ClipDoc): number =>
  doc.length ??
  Math.max(
    0,
    ...TRACK_SECTIONS.flatMap((section) =>
      Object.values(doc[section] ?? {}).flatMap(({ keys }) => Object.keys(keys).map(Number)),
    ),
  );

/**
 * Drops sprite keys whose sequence is not defined in the app so the rest of a clip can still be played while editing.
 * Preserves the clip's length if an omitted key was the last one.
 */
export function withoutUnknownSequences(
  data: ClipData,
  hasSequence: (name: string) => boolean,
): ClipData {
  if (!data.sprites) return data;
  let changed = false;
  const sprites: Record<string, SpriteTrackDoc> = {};
  for (const [id, track] of Object.entries(data.sprites)) {
    const kept = Object.entries(track.keys).filter(([, { sequence }]) => hasSequence(sequence));
    if (kept.length !== Object.keys(track.keys).length) changed = true;
    if (kept.length > 0) sprites[id] = { ...track, keys: Object.fromEntries(kept) };
  }
  if (!changed) return data;
  const { sprites: _, ...rest } = data;
  const length = data.length ?? clipLength(data as unknown as ClipDoc);
  return {
    ...rest,
    length,
    ...(Object.keys(sprites).length > 0 && { sprites }),
  };
}

/**
 * The step of a clip, counted from the one that shows its start, in which the game sends an event, a sound or an effect
 * at a time: between two steps it is the later one.
 */
export const cueStep = (seconds: number, stepDt: number): number =>
  Math.ceil(toTicks(seconds, stepDt, "cueStep") / TICKS_PER_STEP);

/** The moment of a clip that the game shows so many steps after it has shown the one at `from`. */
export function playedTime(
  { length, loop = "none" }: { readonly length: number; readonly loop?: LoopMode | undefined },
  from: number,
  steps: number,
  stepDt: number,
): number {
  const end = toTicks(length, stepDt, "playedTime");
  const start = toTicks(from, stepDt, "playedTime");
  const ticks = advanceTime(start, steps * TICKS_PER_STEP, end, loop);
  return (clipTimeAt(ticks, end, loop) / TICKS_PER_STEP) * stepDt;
}

/**
 * The value of a number or angle track over time in seconds, as the game plays it. Undefined for colours and for
 * tracks that only switch.
 */
export function trackCurve(
  doc: ClipDoc,
  path: string,
  schema: AnimationSchema,
  stepDt: number,
): ((seconds: number) => number) | undefined {
  const track = doc.tracks?.[path];
  if (!track) throw new Error(`[animation] the clip has no track "${path}"`);
  const { loop = "none" } = doc;
  const length = clipLength(doc);
  const data = compileClip({ length, tracks: { [path]: track } }, path, schema).tracks?.[path];
  if (!data || (data.blend !== "number" && data.blend !== "angle")) return undefined;
  const keys = Object.entries(data.keys)
    .map(([seconds, raw]) => ({
      time: toTicks(Number(seconds), stepDt, path),
      key: (typeof raw === "object" ? raw : { value: raw }) as KeyDoc<number>,
    }))
    .sort((a, b) => a.time - b.time);
  const end = Math.max(TICKS_PER_STEP, toTicks(length, stepDt, path));
  const curve = curveOf(data, keys, end, loop, stepDt);
  return (seconds) => curve.sample((seconds / stepDt) * TICKS_PER_STEP);
}

/**
 * Writes what a clip shows at a time, between two steps: its tracks and sprites, the clips it has started on parts by
 * then, inverse kinematics, and the matrices of `root` and everything below it. No events, sounds, effects or jiggle. Parts
 * whose clip starts later go to their `reset` clip if they have one. What else was written before stays.
 */
export function showPose(
  app: AnimationTarget,
  root: EntityId,
  clip: string,
  seconds: number,
): void {
  const { world } = app;
  const library = libraryOf(app);
  const animator = animatorOf(app);

  const resetOf = (e: EntityId) =>
    world.has(e, AnimationPlayer)
      ? world.getField(e, AnimationPlayer, "reset")
      : world.has(e, AnimationStateMachine)
        ? world.getField(e, AnimationStateMachine, "reset")
        : 0;
  /** `time` in ticks, inside the clip. */
  const show = (e: EntityId, handle: number, time: number) => {
    const shown = library.clipOf(handle);
    const reset = resetOf(e);
    if (reset !== 0) animator.applyClip(e, reset);
    animator.applyClip(e, handle, time);
    const parts = finderOf(world);
    parts.begin(e);
    for (const [part, cue] of latestClips(shown, time)) {
      const entity = parts.find(part);
      if (entity === undefined || !world.has(entity, AnimationPlayer)) continue;
      if (!cue) {
        if (resetOf(entity) !== 0) animator.applyClip(entity, resetOf(entity));
      } else if (cue.clip !== 0) {
        const { length, loop } = library.clipOf(cue.clip);
        const speed = world.getField(entity, AnimationPlayer, "speed");
        const played = Math.round((time - cue.time) * speed);
        const at = advanceTime(speed < 0 ? length : 0, played, length, loop);
        show(entity, cue.clip, clipTimeAt(at, length, loop));
      }
    }
  };
  const handle = library.clip(clip);
  const { length } = library.clipOf(handle);
  show(root, handle, Math.min(length, toTicks(Math.max(0, seconds), app.stepDt, "showPose")));

  if (world.has(root, SkinSet)) {
    const set = world.getField(root, SkinSet, "set");
    if (set !== 0) dressSkinSet(world, finderOf(world), root, library.skinSetOf(set));
    world.setField(root, SkinSet, "shown", set);
  }
  solveChains(world, root);
  refreshMatrices(world, root);
}

function solveChains(world: World, root: EntityId): void {
  const found: { readonly tip: EntityId; readonly order: number }[] = [];
  const visit = (e: EntityId) => {
    if (world.has(e, IkChain2D))
      found.push({ tip: e, order: world.getField(e, IkChain2D, "order") });
    world.eachSource(e, ChildOf, visit);
  };
  visit(root);
  for (const { tip } of found.sort(
    (a, b) => a.order - b.order || entitySlot(a.tip) - entitySlot(b.tip),
  ))
    solveChain(world, tip);
}

function refreshMatrices(world: World, e: EntityId): void {
  const globalOf = (at: EntityId) =>
    world.has(at, GlobalTransform2D) ? world.get(at, GlobalTransform2D) : null;
  const visit = (at: EntityId, outer: Mat2d | null) => {
    if (!world.has(at, Transform2D)) return;
    const { x, y, rotation, scaleX, scaleY } = world.get(at, Transform2D);
    const matrix = mat2d.fromTRS(mat2d.identity(), x, y, rotation, scaleX, scaleY);
    if (outer) {
      const parent = parentSeenBy(world, at, outer, globalOf, mat2d.identity());
      mat2d.multiply(matrix, parent, matrix);
    }
    world.set(at, GlobalTransform2D, matrix);
    world.set(at, PrevGlobalTransform2D, matrix);
    world.eachSource(at, ChildOf, (child) => visit(child, matrix));
  };
  visit(e, globalOf(world.getTarget(e, ChildOf)));
}
