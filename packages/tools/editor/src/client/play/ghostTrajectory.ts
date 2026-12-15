import { isNullEntity, type EntityId, type World } from "@takten/ecs";
import { mat2d } from "@takten/math";
import type { DebugDraw } from "@takten/render";
import { GlobalTransform2D, Transform2D, worldMatrixNow } from "@takten/transform";

import { canvasColor } from "../viewport/colors";
import { dashes } from "../viewport/dashes";
import { resolveEntityByKey } from "./entityRef";

export const DEFAULT_MAX_GHOST_SAMPLES = 240;
export const MAX_GHOST_ENTITIES = 8;
export const MAX_GHOST_SCAN_STEPS = 1800;

const GHOST_COLOR = canvasColor.mark;
const FORK_COLOR = canvasColor.fork;

export interface GhostPoint {
  readonly step: number;
  readonly x: number;
  readonly y: number;
  readonly hash: number;
}

export interface GhostEntityTrack {
  readonly entityKey: string;
  readonly points: readonly GhostPoint[];
}

export interface GhostTrajectorySnapshot {
  readonly scopeKind: "retroactive-initial" | "step-override";
  readonly forkStep: number;
  readonly tracks: readonly GhostEntityTrack[];
}

export function resolveEntityKey(world: World, key: string): EntityId | undefined {
  return resolveEntityByKey(world, key);
}

export function readEntityWorldPosition(
  world: World,
  entity: EntityId,
): { readonly x: number; readonly y: number } | null {
  if (isNullEntity(entity) || !world.isAlive(entity)) return null;
  if (world.has(entity, Transform2D)) {
    const m = worldMatrixNow(world, entity, mat2d.identity());
    return { x: m.tx, y: m.ty };
  }
  if (world.has(entity, GlobalTransform2D)) {
    const g = world.get(entity, GlobalTransform2D);
    return { x: g.tx, y: g.ty };
  }
  return null;
}

/**
 * Computes evenly decimated sample steps within `[fromStep .. endStep]` strictly bounded by `maxSamples`.
 * Always includes `fromStep`, `endStep`, and optional `focusStep` when inside range.
 */
export function selectGhostSampleSteps(
  fromStep: number,
  endStep: number,
  maxSamples = DEFAULT_MAX_GHOST_SAMPLES,
  focusStep?: number,
): ReadonlySet<number> {
  const cap = Math.max(2, Math.trunc(maxSamples));
  const steps = new Set<number>();
  if (endStep < fromStep) return steps;
  steps.add(fromStep);
  steps.add(endStep);
  if (focusStep !== undefined && focusStep >= fromStep && focusStep <= endStep) {
    steps.add(focusStep);
  }
  const span = endStep - fromStep;
  const stride = Math.max(1, Math.ceil(span / Math.max(1, cap - 2)));
  for (let s = fromStep; s <= endStep && steps.size < cap; s += stride) {
    steps.add(s);
  }
  return steps;
}

export class GhostSampleCollector {
  private readonly buffers = new Map<string, GhostPoint[]>();
  private readonly maxSamples: number;

  constructor(
    readonly entityKeys: readonly string[],
    private readonly sampleSteps: ReadonlySet<number>,
    maxSamples = DEFAULT_MAX_GHOST_SAMPLES,
  ) {
    this.maxSamples = Math.max(2, Math.trunc(maxSamples));
    for (const key of entityKeys.slice(0, MAX_GHOST_ENTITIES)) {
      this.buffers.set(key, []);
    }
  }

  record(world: World, step: number): void {
    if (!this.sampleSteps.has(step)) return;
    const hash = world.stateHash();
    for (const [key, points] of this.buffers) {
      if (points.length >= this.maxSamples) continue;
      const eid = resolveEntityKey(world, key);
      if (eid === undefined) continue;
      const pos = readEntityWorldPosition(world, eid);
      if (!pos) continue;
      points.push({ step, x: pos.x, y: pos.y, hash });
    }
  }

  build(
    scopeKind: "retroactive-initial" | "step-override",
    forkStep: number,
  ): GhostTrajectorySnapshot | null {
    const tracks: GhostEntityTrack[] = [];
    for (const [entityKey, points] of this.buffers) {
      if (points.length > 0) {
        tracks.push({ entityKey, points: points.slice() });
      }
    }
    if (tracks.length === 0) return null;
    return { scopeKind, forkStep, tracks };
  }
}

/** Draws semi-transparent dashed Ghost Trajectory polylines and fork markers in the Play viewport overlay. */
export function drawGhostTrajectory(
  debug: DebugDraw,
  ghost: GhostTrajectorySnapshot | null,
  pixel: number,
): void {
  if (!ghost || ghost.tracks.length === 0) return;
  const px = Number.isFinite(pixel) && pixel > 0 ? pixel : 1;

  for (const track of ghost.tracks) {
    if (track.points.length >= 2) {
      const flat = track.points.flatMap((p) => [p.x, p.y]);
      for (const dash of dashes({ points: flat, closed: false }, px)) {
        debug.line(...dash, { color: GHOST_COLOR, alpha: 0.45, width: 1.5 });
      }
    }
    const forkPoint = track.points.find((p) => p.step >= ghost.forkStep) ?? track.points[0];
    if (forkPoint) {
      debug.circle(forkPoint.x, forkPoint.y, 4 * px, {
        color: FORK_COLOR,
        alpha: 0.85,
        fill: true,
      });
      debug.circle(forkPoint.x, forkPoint.y, 6.5 * px, {
        color: FORK_COLOR,
        alpha: 0.65,
        width: 1.5,
      });
      debug.text(forkPoint.x + 8 * px, forkPoint.y - 8 * px, `#${ghost.forkStep}`, {
        color: FORK_COLOR,
        alpha: 0.85,
        size: 11,
      });
    }
  }
}
