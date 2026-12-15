import { v2, type Vec2 } from "@takten/math";
import { MeshWriter, type MeshData } from "@takten/render";
import { read, type Reactive, type BoxProps, Drawing, type UiNode } from "@takten/ui";

/** How far the sides of a corner may be from the arc, in UI units. */
const PRECISION = 0.05;
const FULL = 2 * Math.PI;

/** From the top, clockwise. */
const angleOf = (x: number, y: number): number => (Math.atan2(x, -y) + FULL) % FULL;

/** Corners of a rounded box around its centre, with their angles, in order. */
function outline(width: number, height: number, radius: number): { angle: number; at: Vec2 }[] {
  const r = Math.min(radius, width / 2, height / 2);
  const steps = r > PRECISION ? Math.ceil(Math.PI / 4 / Math.acos(1 - PRECISION / r)) : 0;
  const points: Vec2[] = [];
  for (const [sx, sy, start] of [
    [1, -1, 0],
    [1, 1, 1],
    [-1, 1, 2],
    [-1, -1, 3],
  ] as const) {
    for (let i = 0; i <= steps; i++) {
      const a = ((start + (steps > 0 ? i / steps : 0)) * Math.PI) / 2;
      const x = sx * (width / 2 - r) + r * Math.sin(a);
      const y = sy * (height / 2 - r) - r * Math.cos(a);
      points.push(v2.vec2(x, y));
    }
  }
  return points.map((at) => ({ angle: angleOf(at.x, at.y), at })).sort((a, b) => a.angle - b.angle);
}

/** The part of a box that the hand of a clock has not passed yet: `left` is 1 for all of it. */
export function sector(
  width: number,
  height: number,
  radius: number,
  left: number,
): MeshData | undefined {
  if (left <= 0) return undefined;
  const start = FULL * (1 - Math.min(1, left));
  const corners = outline(width, height, radius);
  const last = corners.at(-1) as { angle: number; at: Vec2 };
  const ring = [{ ...last, angle: last.angle - FULL }, ...corners];
  const first = corners[0] as { angle: number; at: Vec2 };
  ring.push({ ...first, angle: first.angle + FULL });
  /** Where a ray from the middle leaves the outline. */
  const edge = (angle: number): Vec2 => {
    const i = Math.max(
      1,
      ring.findIndex((c) => c.angle >= angle),
    );
    const a = (ring[i - 1] as { at: Vec2 }).at;
    const b = (ring[i] as { at: Vec2 }).at;
    const dx = Math.sin(angle);
    const dy = -Math.cos(angle);
    const across = (p: Vec2) => p.x * dy - p.y * dx;
    const t = across(a) / (across(a) - across(b));
    return v2.vec2(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
  };
  const mesh = new MeshWriter();
  const add = (p: Vec2) => mesh.vertex(width / 2 + p.x, height / 2 + p.y, 0, 0);
  const center = add(v2.vec2(0, 0));
  const rim = [edge(start), ...corners.filter((c) => c.angle > start).map((c) => c.at), edge(FULL)];
  let before = add(rim[0] as Vec2);
  for (const p of rim.slice(1)) {
    const next = add(p);
    mesh.triangle(center, before, next);
    before = next;
  }
  return mesh.build();
}

export interface CooldownProps extends BoxProps {
  /** What is left of it, 1 to 0. */
  readonly left: Reactive<number>;
  /** Of what it lies on. Default 0. */
  readonly radius?: number;
}

/** Darkens what it is put on, and uncovers it clockwise. Put it into the box of a skill, after its icon. */
export function Cooldown({ left, radius = 0, ...box }: CooldownProps): UiNode {
  return Drawing({
    position: "absolute",
    inset: 0,
    hit: "ignoreAll",
    color: "#000000a8",
    ...box,
    draw: (width, height) => sector(width, height, radius, read(left)),
  });
}
