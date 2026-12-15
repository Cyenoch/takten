import { detCos, detSin } from "@takten/math";
import { ShapeKind } from "@takten/physics2d";
import { signedArea2, type ShapeSource } from "@takten/physics2d/queries";

import { NativeShape } from "./native";

interface Place {
  readonly x: number;
  readonly y: number;
  readonly rotation: number;
}

export interface ShapePoints {
  /** One of `NativeShape`. */
  readonly kind: number;
  readonly radius: number;
  /** x0, y0, x1, y1, ... */
  readonly points: readonly number[];
}

/** A shape as Box2D takes it, moved to `at`. */
export function shapePoints(source: Readonly<ShapeSource>, at: Place): ShapePoints {
  const { halfHeight: h, halfWidth: w, radius, vertexCount: n, vertices: v, base } = source;
  let kind: number = NativeShape.polygon;
  let points: number[];
  switch (source.shape) {
    case ShapeKind.Circle:
      kind = NativeShape.circle;
      points = [0, 0];
      break;
    case ShapeKind.Capsule:
      kind = NativeShape.capsule;
      points = [0, -h, 0, h];
      break;
    case ShapeKind.Box:
      points = [-w, -h, w, -h, w, h, -w, h];
      break;
    default:
      points = Array.from({ length: 2 * n }, (_, k) => v[base + k]!);
      if (source.shape === ShapeKind.Segment) {
        kind = radius > 0 ? NativeShape.capsule : NativeShape.segment;
      } else if (source.shape === ShapeKind.Chain) {
        kind = NativeShape.chain;
      } else if (source.shape === ShapeKind.Loop) {
        kind = NativeShape.loop;
      } else if (signedArea2(v, base, n) < 0) {
        points = points.map((_, k) => points[2 * (n - 1 - (k >> 1)) + (k & 1)]!);
      }
  }
  const cos = at.rotation === 0 ? 1 : detCos(at.rotation);
  const sin = at.rotation === 0 ? 0 : detSin(at.rotation);
  for (let k = 0; k < points.length; k += 2) {
    const x = points[k]! + source.offsetX;
    const y = points[k + 1]! + source.offsetY;
    points[k] = at.x + cos * x - sin * y;
    points[k + 1] = at.y + sin * x + cos * y;
  }
  return { kind, radius: kind === NativeShape.polygon ? 0 : radius, points };
}
