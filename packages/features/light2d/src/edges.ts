import { Read, type EntityId, type World } from "@takten/ecs";
import { mat2d, polygonArea, v2, type Rect } from "@takten/math";
import { DrawnTransforms, GlobalTransform2D, PrevGlobalTransform2D } from "@takten/transform";

import { LightOccluder2D, MAX_OCCLUDER_POINTS } from "./components";
import type { Edges } from "./shadows";

class EdgeList implements Edges {
  count = 0;
  data = new Float32Array(256);
  cull = new Uint8Array(64);
  mask = new Uint32Array(64);

  push(ax: number, ay: number, bx: number, by: number, cull: number, mask: number): void {
    const i = this.count++;
    if (i === this.cull.length) this.grow();
    this.data[i * 4] = ax;
    this.data[i * 4 + 1] = ay;
    this.data[i * 4 + 2] = bx;
    this.data[i * 4 + 3] = by;
    this.cull[i] = cull;
    this.mask[i] = mask;
  }

  private grow(): void {
    const { data, cull, mask } = this;
    this.data = new Float32Array(data.length * 2);
    this.data.set(data);
    this.cull = new Uint8Array(cull.length * 2);
    this.cull.set(cull);
    this.mask = new Uint32Array(mask.length * 2);
    this.mask.set(mask);
  }
}

interface MutableRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const writeEdgeBounds = ({ data }: Edges, i: number, out: MutableRect): MutableRect => {
  const ax = data[i * 4] as number;
  const ay = data[i * 4 + 1] as number;
  const bx = data[i * 4 + 2] as number;
  const by = data[i * 4 + 3] as number;
  out.x = Math.min(ax, bx);
  out.y = Math.min(ay, by);
  out.width = Math.abs(ax - bx);
  out.height = Math.abs(ay - by);
  return out;
};

export interface EdgeChanges {
  readonly edges: Edges;
  /** Where edges were or are now that differ from the last frame; "all" when edges came or went. */
  readonly changed: readonly Rect[] | "all";
  /** Indices into `edges` that changed since the last frame when `changed !== "all"`. */
  readonly changedEdges: readonly number[];
}

/** Collects the edges of every occluder as they are drawn this frame. */
export function createEdgeCollector(
  world: World,
  isEntityVisible?: (entity: EntityId) => boolean,
): (alpha: number) => EdgeChanges {
  const q = world.query(
    Read(LightOccluder2D),
    Read(GlobalTransform2D),
    Read(PrevGlobalTransform2D),
  );
  const [occluder, global, prev] = q.cursors;
  const m = mat2d.identity();
  const drawn = new DrawnTransforms(world);
  const p = v2.vec2();
  const local = new Float32Array(MAX_OCCLUDER_POINTS * 2);
  let current = new EdgeList();
  let last = new EdgeList();
  const rectPool: MutableRect[] = [];
  const rects: Rect[] = [];
  const changedEdges: number[] = [];

  const allocRect = (at: number): MutableRect => {
    let rect = rectPool[at];
    if (!rect) {
      rect = { x: 0, y: 0, width: 0, height: 0 };
      rectPool[at] = rect;
    }
    return rect;
  };

  const collect = (alpha: number) => {
    for (let k = 0, total = q.count(); k < total; k++) {
      const e = q.seek(k);
      if (!occluder.enabled || (isEntityVisible && !isEntityVisible(e))) continue;
      const n = occluder.pointCount;
      if (n < 2 || n > MAX_OCCLUDER_POINTS) {
        throw new Error(
          `[light2d] entity ${e}: LightOccluder2D.pointCount is ${n}, expected 2 to ${MAX_OCCLUDER_POINTS}`,
        );
      }
      drawn.between(m, e, prev, global, alpha);
      for (let i = 0; i < n; i++) {
        mat2d.transformPoint(
          p,
          m,
          occluder.points.get(i * 2) as number,
          occluder.points.get(i * 2 + 1) as number,
        );
        local[i * 2] = p.x;
        local[i * 2 + 1] = p.y;
      }
      const flipped = occluder.closed
        ? polygonArea(local.subarray(0, n * 2)) < 0
        : m.a * m.d - m.b * m.c < 0;
      for (let i = 0; i < (occluder.closed ? n : n - 1); i++) {
        const j = (i + 1) % n;
        const [a, b] = flipped ? [j, i] : [i, j];
        current.push(
          local[a * 2] as number,
          local[a * 2 + 1] as number,
          local[b * 2] as number,
          local[b * 2 + 1] as number,
          occluder.cull,
          occluder.mask,
        );
      }
    }
  };

  const changes = (): EdgeChanges["changed"] => {
    changedEdges.length = 0;
    if (current.count !== last.count) return "all";
    rects.length = 0;
    for (let i = 0; i < current.count; i++) {
      if (
        current.cull[i] === last.cull[i] &&
        current.mask[i] === last.mask[i] &&
        current.data[i * 4] === last.data[i * 4] &&
        current.data[i * 4 + 1] === last.data[i * 4 + 1] &&
        current.data[i * 4 + 2] === last.data[i * 4 + 2] &&
        current.data[i * 4 + 3] === last.data[i * 4 + 3]
      ) {
        continue;
      }
      changedEdges.push(i);
      const rectAt = rects.length;
      rects.push(
        writeEdgeBounds(last, i, allocRect(rectAt)),
        writeEdgeBounds(current, i, allocRect(rectAt + 1)),
      );
    }
    return rects;
  };

  return (alpha) => {
    [current, last] = [last, current];
    current.count = 0;
    collect(alpha);
    return { edges: current, changed: changes(), changedEdges };
  };
}
