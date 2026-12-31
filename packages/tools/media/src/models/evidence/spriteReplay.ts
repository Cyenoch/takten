import { mat2d, type Mat2d } from "@takten/math";
import type { Pixel } from "./index";

export interface SpriteReference {
  texture: string;
  heading: number;
  anchor: Pixel;
  contact: Pixel;
  opaque: { x: number; y: number; width: number; height: number };
}
interface Displayed {
  entity: number;
  world: "game" | "presentation";
  texture: string;
  matrix: Mat2d;
  anchor: Pixel;
  camera?: Mat2d | undefined;
  trim?: readonly [number, number, number, number];
  view?: number;
}
interface TraceRow {
  frame: number;
  step: number;
  timestampMs: number;
  sprites?: readonly Displayed[];
  corrected?: boolean;
}
interface Subject {
  entity: number;
  world: Displayed["world"];
  support: "fixed" | { entity: number; world: Displayed["world"] };
}
const transform = (matrix: Mat2d, x: number, y: number) =>
  mat2d.transformPoint({ x: 0, y: 0 }, matrix, x, y);

/** Joins a confirmed contact to the submitted picture. Applied actor motion is already in its matrix. */
export function compareSpriteReplay(
  intended: readonly SpriteReference[],
  trace: readonly TraceRow[],
  subject: Subject,
) {
  const reference = new Map(intended.map((item) => [item.texture, item]));
  const missing: { frame: number; reason: string }[] = [];
  const samples = [];
  let origin: { x: number; y: number } | undefined;
  let last: string | undefined;
  type Peak = { frame: number; step: number; timestampMs: number; value: number; texture: string };
  let displayed: Peak | undefined, atChanges: Peak | undefined;
  let delivery: { frame: number; texture: string; x: number; y: number } | undefined;
  let preceding: number | undefined;
  for (const { frame, step, timestampMs, sprites, corrected } of trace) {
    const find = (ref: { entity: number; world: string }) =>
      sprites?.find((s) => s.entity === ref.entity && s.world === ref.world);
    const actual = find(subject);
    const source = actual && reference.get(actual.texture);
    const support = subject.support === "fixed" ? mat2d.identity() : find(subject.support)?.matrix;
    if (preceding !== undefined && preceding + 1 !== frame) {
      missing.push({ frame: preceding + 1, reason: "trace gap before " + frame });
      origin = undefined;
      last = undefined;
    }
    preceding = frame;
    if (corrected || !source || !actual || !support || mat2d.isFlat(support)) {
      missing.push({
        frame,
        reason: corrected
          ? "corrected prediction"
          : !actual
            ? "sprite"
            : !source
              ? "outside contact"
              : "support",
      });
      origin = undefined;
      last = undefined;
      continue;
    }
    const { texture, trim, anchor, camera, matrix, view } = actual;
    const { opaque, heading, contact } = source;
    const x = contact[0] - source.anchor[0],
      y = contact[1] - source.anchor[1];
    const world = transform(matrix, x, y);
    const local = transform(mat2d.invert(mat2d.identity(), support), world.x, world.y);
    origin ??= local;
    const dx = local.x - origin.x,
      dy = local.y - origin.y;
    const peak = { frame, step, timestampMs, texture, value: Math.sqrt(dx * dx + dy * dy) };
    const change = last !== texture;
    if (change && (!atChanges || atChanges.value < peak.value)) atChanges = peak;
    if (!displayed || displayed.value < peak.value) displayed = peak;
    last = texture;
    const comparable = !trim || (trim[2] === opaque.width && trim[3] === opaque.height);
    const shiftX = trim ? trim[0] - opaque.x : 0,
      shiftY = trim ? trim[1] - opaque.y : 0;
    if (!comparable) missing.push({ frame, reason: "trim extent" });
    else if (
      (shiftX || shiftY) &&
      (!delivery || shiftX ** 2 + shiftY ** 2 > delivery.x ** 2 + delivery.y ** 2)
    )
      delivery = { frame, texture, x: shiftX, y: shiftY };
    const packed = transform(
      matrix,
      contact[0] + shiftX - anchor[0],
      contact[1] + shiftY - anchor[1],
    );
    if (!camera) missing.push({ frame, reason: "screen" });
    samples.push({
      ...peak,
      heading,
      change,
      anchor,
      view,
      camera,
      matrix,
      support,
      world,
      ...(comparable && { packed }),
      local,
      trim,
      ...(camera && comparable && { screen: transform(camera, packed.x, packed.y) }),
    });
  }
  return { displayed, atChanges, delivery, missing, samples };
}
