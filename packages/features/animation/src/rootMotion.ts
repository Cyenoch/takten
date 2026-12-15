import { defineComponent, f64, u32, type EntityId, type World } from "@takten/ecs";
import { detCos, detSin, v2, type Vec2 } from "@takten/math";
import { Transform2D } from "@takten/transform";

import type { Clip, Track } from "./clip";
import type { LoopMode } from "./time";

/**
 * On an animated entity: the `Transform2D` position and rotation tracks of one part do not move that part. How far
 * they went in the last step is here instead, for whatever moves the entity (`rootMotionOf`).
 */
export const RootMotion2D = defineComponent(
  "RootMotion2D",
  {
    /** `AnimationPart.id` of the root; 0 is the animated entity itself. */
    part: u32(0),
    /** Written by the engine, in the space the root had at the start of the step. */
    x: f64(0),
    y: f64(0),
    rotation: f64(0),
  },
  { storage: "sparse", capacity: 256 },
);

/** A move, then a turn. */
export interface Motion2D {
  x: number;
  y: number;
  rotation: number;
}

export const AXES = ["x", "y", "rotation"] as const;
export type Axis = (typeof AXES)[number];

/**
 * The last step's root motion in the space the entity moves in, turned and scaled like the entity. Divide it by the
 * step's duration for the velocity of a character controller; `RootMotion2D.rotation` can be added as it is.
 */
export function rootMotionOf(world: World, e: EntityId, out: Vec2): Vec2 {
  const { x, y } = world.get(e, RootMotion2D);
  const t = world.get(e, Transform2D);
  const cos = detCos(t.rotation);
  const sin = detSin(t.rotation);
  const dx = x * t.scaleX;
  const dy = y * t.scaleY;
  return v2.set(out, cos * dx - sin * dy, sin * dx + cos * dy);
}

const at = (track: Track | undefined, time: number): number => track?.sample(time) ?? 0;

/**
 * How far the root tracks of `clip` go while its playback time advances from `from` by `delta`, over every round that
 * covers. Times are in the unit of `length`, which the clip is stretched to. Returns what the clip has a say in.
 */
export function measureMotion(
  clip: Clip,
  part: number,
  length: number,
  loop: LoopMode,
  from: number,
  delta: number,
  out: Motion2D,
): Readonly<Record<Axis, boolean>> | undefined {
  let x: Track | undefined;
  let y: Track | undefined;
  let rotation: Track | undefined;
  for (const track of clip.tracks) {
    const { axis } = track.channel;
    if (axis === undefined || track.channel.part !== part) continue;
    if (axis === "x") x = track;
    else if (axis === "y") y = track;
    else rotation = track;
  }
  out.x = 0;
  out.y = 0;
  out.rotation = 0;
  if (!x && !y && !rotation) return undefined;
  const scale = clip.length / length;
  const forward = delta > 0;
  const to = loop === "none" ? v2.clamp(from + delta, 0, length) : from + delta;
  let time = from;
  while (time !== to) {
    // Up to the next edge of a round, where a loop jumps back and a ping-pong turns round.
    const round = forward ? Math.floor(time / length) : Math.ceil(time / length) - 1;
    const edge = (forward ? round + 1 : round) * length;
    const next = forward ? Math.min(edge, to) : Math.max(edge, to);
    const inRound = (t: number) =>
      loop === "pingPong" && (round & 1) !== 0 ? length - (t - round * length) : t - round * length;
    const a = inRound(time) * scale;
    const b = inRound(next) * scale;
    const startAngle = at(rotation, a);
    const dx = at(x, b) - at(x, a);
    const dy = at(y, b) - at(y, a);
    // Relative to how the root stood when this piece began, after what the pieces before it have turned.
    const turn = out.rotation - startAngle;
    const cos = turn === 0 ? 1 : detCos(turn);
    const sin = turn === 0 ? 0 : detSin(turn);
    out.x += cos * dx - sin * dy;
    out.y += sin * dx + cos * dy;
    out.rotation += at(rotation, b) - startAngle;
    time = next;
  }
  // A root that turns moves along both of its axes, whichever track that comes from.
  const turns = rotation !== undefined && (x !== undefined || y !== undefined);
  return {
    x: turns || x !== undefined,
    y: turns || y !== undefined,
    rotation: rotation !== undefined,
  };
}
