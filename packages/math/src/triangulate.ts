/**
 * Polygons as flat coordinate lists `x0, y0, x1, y1, ...`, without repeating the first point at the end.
 * Plain arithmetic only, so every result is bit-exact across engines.
 */

/** Twice the signed area of a triangle; positive when it turns clockwise on screen (y down). */
function cross3(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

/** Signed area: positive when the points run clockwise on screen (y down). */
export function polygonArea(points: ArrayLike<number>): number {
  let sum = 0;
  const n = points.length;
  for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
    sum +=
      (points[j] as number) * (points[i + 1] as number) -
      (points[i] as number) * (points[j + 1] as number);
  }
  return sum / 2;
}

/** True when the segments cross at a point inside both; touching or overlapping ones do not count. */
export function segmentsCross(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const c1 = cross3(ax, ay, bx, by, cx, cy);
  const c2 = cross3(ax, ay, bx, by, dx, dy);
  const d1 = cross3(cx, cy, dx, dy, ax, ay);
  const d2 = cross3(cx, cy, dx, dy, bx, by);
  return ((c1 > 0 && c2 < 0) || (c1 < 0 && c2 > 0)) && ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0));
}

/** Vertices of the outline and its holes, and rings of indices into them. */
class Rings {
  constructor(private readonly v: readonly number[]) {}

  x(i: number): number {
    return this.v[2 * i] as number;
  }

  y(i: number): number {
    return this.v[2 * i + 1] as number;
  }

  same(i: number, j: number): boolean {
    return this.x(i) === this.x(j) && this.y(i) === this.y(j);
  }

  turn(a: number, b: number, c: number): number {
    return cross3(this.x(a), this.y(a), this.x(b), this.y(b), this.x(c), this.y(c));
  }

  /** Inside the clockwise triangle or on its edge. */
  contains(a: number, b: number, c: number, p: number): boolean {
    return this.turn(a, b, p) >= 0 && this.turn(b, c, p) >= 0 && this.turn(c, a, p) >= 0;
  }

  /** Whether the open segment a-b meets an edge or a vertex of the ring, apart from its own end points. */
  blocked(a: number, b: number, ring: readonly number[]): boolean {
    for (let k = 0; k < ring.length; k++) {
      const c = ring[k] as number;
      const d = ring[k + 1 === ring.length ? 0 : k + 1] as number;
      if (
        segmentsCross(
          this.x(a),
          this.y(a),
          this.x(b),
          this.y(b),
          this.x(c),
          this.y(c),
          this.x(d),
          this.y(d),
        )
      ) {
        return true;
      }
      if (!this.same(c, a) && !this.same(c, b) && this.between(a, b, c)) return true;
    }
    return false;
  }

  /** `p` lies on the segment a-b. */
  private between(a: number, b: number, p: number): boolean {
    if (this.turn(a, b, p) !== 0) return false;
    const dot =
      (this.x(p) - this.x(a)) * (this.x(p) - this.x(b)) +
      (this.y(p) - this.y(a)) * (this.y(p) - this.y(b));
    return dot <= 0;
  }

  /** Whether going from ring[k] towards `p` starts inside the (clockwise) ring. */
  opensTowards(ring: readonly number[], k: number, p: number): boolean {
    const n = ring.length;
    const prev = ring[(k + n - 1) % n] as number;
    const cur = ring[k] as number;
    const next = ring[(k + 1) % n] as number;
    const left = this.turn(prev, cur, p) >= 0;
    const right = this.turn(cur, next, p) >= 0;
    return this.turn(prev, cur, next) >= 0 ? left && right : left || right;
  }
}

/** Joins a hole to the ring by a corridor of zero width, so that ear clipping sees one outline. */
function bridge(
  rings: Rings,
  ring: readonly number[],
  hole: readonly number[],
  rest: readonly (readonly number[])[],
): number[] {
  let best: { readonly k: number; readonly h: number } | undefined;
  let bestDistance = Infinity;
  for (let h = 0; h < hole.length; h++) {
    const from = hole[h] as number;
    for (let k = 0; k < ring.length; k++) {
      const to = ring[k] as number;
      const dx = rings.x(to) - rings.x(from);
      const dy = rings.y(to) - rings.y(from);
      const distance = dx * dx + dy * dy;
      if (distance >= bestDistance || !rings.opensTowards(ring, k, from)) continue;
      if ([ring, hole, ...rest].some((r) => rings.blocked(from, to, r))) continue;
      best = { k, h };
      bestDistance = distance;
    }
  }
  if (!best) throw new Error("triangulate: a hole is outside the outline or crosses it");
  const { k, h } = best;
  return [...ring.slice(0, k + 1), ...hole.slice(h), ...hole.slice(0, h + 1), ...ring.slice(k)];
}

function isEar(rings: Rings, ring: readonly number[], k: number): boolean {
  const n = ring.length;
  const a = ring[(k + n - 1) % n] as number;
  const b = ring[k] as number;
  const c = ring[(k + 1) % n] as number;
  if (rings.turn(a, b, c) <= 0) return false;
  for (const p of ring) {
    if (p === a || p === b || p === c) continue;
    // Corridors to holes repeat vertices; the ones on a corner are covered by the crossing test below.
    if (rings.same(p, a) || rings.same(p, b) || rings.same(p, c)) continue;
    if (rings.contains(a, b, c, p)) return false;
  }
  return !rings.blocked(a, c, ring);
}

/**
 * Splits a simple polygon, convex or not and in either winding, into triangles by ear clipping.
 * Returns three indices per triangle, clockwise on screen, into the outline's points followed by those of each
 * hole. Throws when the outline or a hole crosses itself or another one.
 */
export function triangulate(
  outline: ArrayLike<number>,
  holes: readonly ArrayLike<number>[] = [],
): number[] {
  const vertices: number[] = [];
  const addRing = (points: ArrayLike<number>, clockwise: boolean): number[] => {
    if (points.length < 6 || points.length % 2 !== 0) {
      throw new Error(
        `triangulate: a polygon needs at least 3 x, y pairs, got ${points.length} numbers`,
      );
    }
    const start = vertices.length / 2;
    for (let i = 0; i < points.length; i++) {
      const value = points[i] as number;
      if (!Number.isFinite(value)) throw new Error(`triangulate: coordinate ${i} is ${value}`);
      vertices.push(value);
    }
    const ring = Array.from({ length: points.length / 2 }, (_, i) => start + i);
    return polygonArea(points) > 0 === clockwise ? ring : ring.reverse();
  };

  let ring = addRing(outline, true);
  const holeRings = holes.map((hole) => addRing(hole, false));
  const rings = new Rings(vertices);
  while (holeRings.length > 0) {
    const hole = holeRings.shift() as number[];
    ring = bridge(rings, ring, hole, holeRings);
  }

  const indices: number[] = [];
  // Continuing behind the last ear instead of at the start gives fewer thin triangles.
  let k = 0;
  while (ring.length > 3) {
    const n = ring.length;
    let found = -1;
    for (let tried = 0; tried < n && found < 0; tried++) {
      const at = (k + tried) % n;
      if (isEar(rings, ring, at)) found = at;
    }
    if (found >= 0) {
      indices.push(
        ring[(found + n - 1) % n] as number,
        ring[found] as number,
        ring[(found + 1) % n] as number,
      );
    } else {
      // Nothing left to cut but points on a straight line or repeated points, which have no area.
      found = ring.findIndex(
        (b, i) => rings.turn(ring[(i + n - 1) % n] as number, b, ring[(i + 1) % n] as number) === 0,
      );
      if (found < 0) throw new Error("triangulate: the outline crosses itself");
    }
    ring.splice(found, 1);
    k = (found + 1) % ring.length;
  }
  const [a, b, c] = ring as [number, number, number];
  if (rings.turn(a, b, c) > 0) indices.push(a, b, c);
  return indices;
}
