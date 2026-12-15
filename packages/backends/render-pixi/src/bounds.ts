import { closestOnSegment, type Rect } from "@takten/math";
import { Bounds, getLocalBounds, type Container, type MeshGeometry } from "pixi.js";

const measures = new WeakMap<Container, () => Rect | undefined>();
const measured = new Bounds();

/** For nodes whose geometry Pixi cannot read, like instances. `measure` is only called when someone asks. */
export function measureWith(node: Container, measure: () => Rect | undefined): void {
  measures.set(node, measure);
}

/** True when `node` registered a custom bounding-box callback via `measureWith`. */
export function hasMeasure(node: Container): boolean {
  return measures.has(node);
}

/** The box around what a node drew last, in its own units, whether or not it is visible. Undefined if it is empty. */
export function boundsOf(node: Container): Rect | undefined {
  const measure = measures.get(node);
  if (measure) return measure();
  const { x, y, width, height } = getLocalBounds(node, measured);
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}

/** The box around the first `length` numbers of `positions`. */
export function aroundVertices(positions: Float32Array, length: number): Rect | undefined {
  measured.clear();
  measured.addVertexData(positions, 0, length);
  const { x, y, width, height } = measured;
  return measured.isPositive ? { x, y, width, height } : undefined;
}

const closest = { x: 0, y: 0 };

/** Whether a point is on one of the triangles or closer than `reach`. `Mesh.containsPoint` takes lists for strips. */
export function isOnTriangles(
  { positions, indices }: MeshGeometry,
  x: number,
  y: number,
  reach: number,
): boolean {
  const corner = (i: number): [number, number] => {
    const at = (indices[i] as number) * 2;
    return [positions[at] as number, positions[at + 1] as number];
  };
  for (let i = 0; i < indices.length; i += 3) {
    const points = [corner(i), corner(i + 1), corner(i + 2)];
    const [a, b, c] = points as [[number, number], [number, number], [number, number]];
    const side = ([px, py]: [number, number], [qx, qy]: [number, number], rx = x, ry = y) =>
      (qx - px) * (ry - py) - (qy - py) * (rx - px);
    const area = side(a, b, ...c);
    // Room for particles that are not there.
    if (area === 0) continue;
    const sides = [side(a, b), side(b, c), side(c, a)];
    if (sides.every((s) => s * area >= 0)) return true;
    if (reach === 0) continue;
    for (const [p, q] of [
      [a, b],
      [b, c],
      [c, a],
    ] as const) {
      if (closestOnSegment(closest, x, y, ...p, ...q) <= reach) return true;
    }
  }
  return false;
}
