import type { EntityId } from "@takten/ecs";
import { detCos, detSin, xxHash32Words } from "@takten/math";
import {
  STRIDE,
  type GroundChunk,
  type GroundShape,
  type StaticGround,
} from "@takten/physics2d/queries";

import { BLOCK, blockKey, outlineOf, type Outline } from "./blocks";
import { aroundCorners, sidesOfCorners, sidesOfHull, splitByVelocity, type Solid } from "./corners";
import { OPEN_SIDE_COS } from "./geometry";
import {
  FLUSH,
  coverByCorners,
  coverByHull,
  exposed,
  type HullAt,
  type Interval,
  type Side,
} from "./covers";
import { islandEdges } from "./islands";
import { overlap, type Bounds, type Neighbour, type Outlines, type Piece } from "./outlines";

/** How far on the solid side of a surface its block is looked up. */
const INWARD = 0.5;
/** Round shapes over more blocks stay in the simulated world once they are there. */
const MAX_BLOCKS = 64;

/** Static ground that is one collider in the simulated world. */
export interface GroundPart extends Bounds {
  /** The block it belongs to, and a hash of everything about it: another one is another part. */
  readonly block: number;
  readonly id: number;
  /** A hash of what it is made from. Another one that has the same is the same ground, with other sides hidden. */
  readonly source: number;
  /** Where it is; undefined: in too many blocks. */
  readonly blocks: readonly number[] | undefined;
  readonly owner: EntityId;
  /** For everything but its place: the parts of a block that are alike are one. */
  readonly surface: GroundShape;
  /** The whole shapes that it comes from. */
  readonly hulls: readonly HullAt[];
  /** Undefined for a circle, a capsule or a segment: that is there as it is. */
  readonly outline: Outline | undefined;
  /** Whether it lets bodies through from one side. Then `hulls` are those of one shape. */
  readonly isSided: boolean;
  /** Of a surface that drags along what touches it, in the world. */
  readonly velocity: readonly [x: number, y: number] | undefined;
}

/** A hull near the block that is being built. */
interface Candidate extends HullAt {
  readonly chunk: GroundChunk;
  readonly shape: GroundShape;
  readonly shapeIndex: number;
}

interface Group {
  readonly first: Candidate;
  /** With a side in this block. */
  readonly hulls: Candidate[];
  /** In this block, with or without a side that nothing hides. */
  readonly members: Candidate[];
  segments: number[];
}

const numbers = new Float64Array(16);
const words = new Uint32Array(numbers.buffer);

/**
 * The loaded static ground as colliders for Rapier, made block by block when a body comes near. It follows from the chunks
 * and the static colliders alone. Sides where shapes meet are left out, also across chunks and owners and where a static
 * collider is: bodies would catch on those.
 */
export class Terrain implements Neighbour {
  private known: readonly GroundChunk[] = [];
  private readonly blocks = new Map<number, readonly GroundPart[]>();
  /** Counts up with every change. */
  changes = 0;

  constructor(
    private readonly ground: StaticGround,
    private readonly outlines: Outlines,
  ) {
    outlines.connect(this);
  }

  /** Call when the chunks may be others. */
  update(): void {
    const { known } = this;
    const { chunks } = this.ground;
    if (known === chunks) return;
    const before = new Set(known);
    const now = new Set(chunks);
    const changed = [
      ...known.filter((chunk) => !now.has(chunk)),
      ...chunks.filter((chunk) => !before.has(chunk)),
    ];
    for (const { bounds } of changed) this.outlines.disturbNear(bounds);
    this.forget(changed.map(({ bounds }) => bounds));
    this.known = chunks;
    this.changes++;
  }

  disturb(bounds: Bounds): void {
    if (this.forget([bounds])) this.changes++;
  }

  private forget(changed: readonly Bounds[]): boolean {
    let isKnown = false;
    for (const key of this.blocks.keys()) {
      const area = areaOf(key);
      if (!changed.some((bounds) => overlap(bounds, area))) continue;
      this.blocks.delete(key);
      isKnown = true;
    }
    return isKnown;
  }

  coversFor(piece: Piece): (side: Side) => readonly Interval[] {
    const near = this.near(piece).filter((other) => hides(other, piece.group));
    return (side) => coversOf(near, [], side);
  }

  solidsFor(piece: Piece, pieces: readonly Piece[]): (x: number, y: number) => readonly Solid[] {
    return solidsOf(this.near(piece), pieces, piece.group, false);
  }

  /** What is in a block, or reaches into it. */
  at(key: number): readonly GroundPart[] {
    if (this.known.length === 0) return [];
    let parts = this.blocks.get(key);
    if (!parts) {
      parts = this.build(key);
      this.blocks.set(key, parts);
    }
    return parts;
  }

  find(block: number, id: number): GroundPart | undefined {
    return this.at(block).find((part) => part.block === block && part.id === id);
  }

  private build(key: number): GroundPart[] {
    const area = areaOf(key);
    const near = this.near(area);
    const pieces = this.outlines.near(area);
    const parts = new Map<string, GroundPart>();
    const groups = new Map<string, Group>();
    const add = (part: GroundPart) => {
      const name = `${part.block},${part.id}`;
      if (!parts.has(name)) parts.set(name, part);
    };
    for (const candidate of near) {
      const { hulls, index } = candidate;
      if (hulls.isEdge[index] === 0 && hulls.count[index]! < 3) {
        const part = roundPart(candidate);
        if (part.blocks?.includes(key) ?? true) add(part);
        continue;
      }
      const name = groupOf(candidate);
      const group = groups.get(name) ?? { first: candidate, hulls: [], members: [], segments: [] };
      groups.set(name, group);
      if (isIn(key, candidate)) group.members.push(candidate);
      const segments = exposedIn(key, candidate, near, pieces);
      if (segments.length === 0) continue;
      group.hulls.push(candidate);
      group.segments.push(...segments);
    }
    for (const group of groups.values()) {
      const { layer, mask, oneWay } = group.first.shape;
      const solidsAt = solidsOf(near, pieces, `${layer},${mask}`, oneWay);
      group.segments = aroundCorners(group.segments, solidsAt);
      for (const part of partsOf(key, group)) add(part);
    }
    return [...parts.values()];
  }

  /** What is solid there, in the order of chunks and shapes. */
  private near(bounds: Bounds): Candidate[] {
    const [minX, minY] = [bounds.minX - FLUSH, bounds.minY - FLUSH];
    const [maxX, maxY] = [bounds.maxX + FLUSH, bounds.maxY + FLUSH];
    const near: Candidate[] = [];
    this.ground.eachNear(minX, minY, maxX, maxY, 0, 0, (chunk) => {
      const { grid, hulls, shapeOf } = chunk.hulls;
      grid.collect(minX, minY, maxX, maxY, 0, 0);
      for (const index of grid.found.slice(0, grid.foundCount).sort()) {
        const shapeIndex = shapeOf[index]!;
        const shape = chunk.shapes[shapeIndex]!;
        if (shape.isSensor || hulls.minX[index]! > maxX || hulls.maxX[index]! < minX) continue;
        if (hulls.minY[index]! > maxY || hulls.maxY[index]! < minY) continue;
        near.push({ chunk, hulls, index, shape, shapeIndex });
      }
    });
    return near;
  }
}

const cornerOf = (key: number): [left: number, top: number] => {
  const x = key % 65536;
  return [(x - 32768) * BLOCK, ((key - x) / 65536 - 32768) * BLOCK];
};

/** Whether more of a hull than its edge is in a block. */
function isIn(key: number, { hulls, index }: HullAt): boolean {
  const [left, top] = cornerOf(key);
  return (
    hulls.minX[index]! < left + BLOCK - FLUSH &&
    hulls.maxX[index]! > left + FLUSH &&
    hulls.minY[index]! < top + BLOCK - FLUSH &&
    hulls.maxY[index]! > top + FLUSH
  );
}

/** Around a block, as far as the sides in it can be and what covers them. */
function areaOf(key: number): Bounds {
  const [left, top] = cornerOf(key);
  return { minX: left - 1, minY: top - 1, maxX: left + BLOCK + 1, maxY: top + BLOCK + 1 };
}

/** Whether a hull hides the sides of what has this layer and mask. */
const hides = ({ chunk, hulls, index, shape }: Candidate, group: string): boolean =>
  !shape.oneWay &&
  group === `${shape.layer},${shape.mask}` &&
  (hulls.isEdge[index] === 0 || islandEdges(chunk)[index] === 1);

const isSided = ({ hulls, index, shape }: Candidate) => hulls.isEdge[index] === 1 || shape.oneWay;

/** Which sides of a block are one collider. Whether it lets a body through is decided for each shape on its own. */
function groupOf(candidate: Candidate): string {
  const { chunk, shape, shapeIndex } = candidate;
  const { friction, layer, mask, restitution, tag, velocityX, velocityY } = shape;
  const { cx, cy, owner, place } = chunk;
  const alone = isSided(candidate) ? [cx, cy, shapeIndex] : [];
  const turn = velocityX !== 0 || velocityY !== 0 ? place.rotation : 0;
  return [
    owner,
    tag,
    layer,
    mask,
    friction,
    restitution,
    velocityX,
    velocityY,
    turn,
    ...alone,
  ].join();
}

function velocityOf({ chunk, shape }: Candidate): readonly [number, number] | undefined {
  const { velocityX: vx, velocityY: vy } = shape;
  if (vx === 0 && vy === 0) return undefined;
  const { rotation } = chunk.place;
  const [c, s] = [detCos(rotation), detSin(rotation)];
  return [c * vx - s * vy, s * vx + c * vy];
}

/** One, or two if only some sides move with the surface. */
function partsOf(block: number, { first, hulls, members, segments }: Group): GroundPart[] {
  const velocity = velocityOf(first);
  const kind = isSided(first) ? 1 : 0;
  const shapes = isSided(first) ? allHulls(first) : members;
  const source = idOf(first, kind, velocity, outlineOf(shapes.flatMap(pointsOf)).version);
  const make = (
    outline: Outline,
    velocity: readonly [number, number] | undefined,
  ): GroundPart[] => {
    if (outline.segments.length === 0) return [];
    let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
    outline.segments.forEach((v, i) => {
      if (i % 2 === 0) [minX, maxX] = [Math.min(minX, v), Math.max(maxX, v)];
      else [minY, maxY] = [Math.min(minY, v), Math.max(maxY, v)];
    });
    return [
      {
        block,
        id: idOf(first, kind, velocity, outline.version),
        source,
        blocks: [block],
        minX,
        minY,
        maxX,
        maxY,
        owner: first.chunk.owner,
        surface: first.shape,
        hulls: isSided(first) ? shapes : hulls,
        outline,
        isSided: isSided(first),
        velocity,
      },
    ];
  };
  if (!velocity) return make(outlineOf(segments), undefined);
  const [driven, still] = splitByVelocity(segments, ...velocity);
  return [...make(driven, velocity), ...make(still, undefined)];
}

function allHulls({ chunk, hulls, shapeIndex }: Candidate): HullAt[] {
  const first = chunk.firstHull[shapeIndex]!;
  const count = chunk.firstHull[shapeIndex + 1]! - first;
  return Array.from({ length: count }, (_, i) => ({ hulls, index: first + i }));
}

function roundPart(candidate: Candidate): GroundPart {
  const { chunk, hulls, index, shape } = candidate;
  const [minX, minY] = [hulls.minX[index]!, hulls.minY[index]!];
  const [maxX, maxY] = [hulls.maxX[index]!, hulls.maxY[index]!];
  const [x0, x1] = [Math.floor(minX / BLOCK), Math.floor(maxX / BLOCK)];
  const [y0, y1] = [Math.floor(minY / BLOCK), Math.floor(maxY / BLOCK)];
  const blocks: number[] = [];
  const isBig = (x1 - x0 + 1) * (y1 - y0 + 1) > MAX_BLOCKS;
  if (!isBig) {
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) blocks.push(blockKey(x, y));
  }
  const velocity = velocityOf(candidate);
  const id = idOf(candidate, 2, velocity, outlineOf(pointsOf(candidate)).version);
  return {
    block: blockKey(x0, y0),
    id,
    source: id,
    blocks: isBig ? undefined : blocks,
    minX,
    minY,
    maxX,
    maxY,
    owner: chunk.owner,
    surface: shape,
    hulls: [candidate],
    outline: undefined,
    isSided: shape.oneWay,
    velocity,
  };
}

function pointsOf({ hulls, index }: HullAt): number[] {
  const points = [hulls.radius[index]!];
  for (let k = index * STRIDE; k < index * STRIDE + hulls.count[index]!; k++)
    points.push(hulls.x[k]!, hulls.y[k]!);
  return points;
}

function idOf(
  { chunk, shape }: Candidate,
  kind: number,
  velocity: readonly [number, number] | undefined,
  version: number,
): number {
  numbers.fill(0);
  numbers[0] = chunk.owner;
  numbers[1] = shape.tag + 256 * kind + (velocity ? 1024 : 0) + (shape.oneWay ? 2048 : 0);
  numbers[2] = shape.layer;
  numbers[3] = shape.mask;
  numbers[4] = shape.friction;
  numbers[5] = shape.restitution;
  numbers[6] = shape.oneWay ? shape.oneWayMargin : 0;
  numbers[7] = velocity?.[0] ?? 0;
  numbers[8] = velocity?.[1] ?? 0;
  numbers[9] = version;
  numbers[10] = shape.oneWay ? shape.upX : 0;
  numbers[11] = shape.oneWay ? shape.upY : 0;
  return xxHash32Words(words);
}

/** Returns what has a corner at a point, of everything in a group that is one-way or that is not. */
function solidsOf(
  near: readonly Candidate[],
  pieces: readonly Piece[],
  group: string,
  oneWay: boolean,
) {
  const around = pieces.filter((piece) => piece.group === group);
  const hiding = near.filter((other) => hides(other, group));
  const alike = near.filter(
    ({ hulls, index, shape }) =>
      shape.oneWay === oneWay &&
      group === `${shape.layer},${shape.mask}` &&
      (hulls.isEdge[index] === 1 || hulls.count[index]! > 2),
  );
  return (x: number, y: number): Solid[] => [
    ...alike
      .filter(({ hulls, index }) => isAt(x, y, boundsOf(hulls, index)))
      .map((hull) => {
        const others = hiding.filter((other) => other !== hull);
        return {
          sides: sidesOfHull(hull),
          coversOf: (side: Side) => coversOf(others, around, side),
        };
      }),
    ...(oneWay ? [] : around)
      .filter((piece) => isAt(x, y, piece))
      .map((piece) => {
        const others = around.filter((other) => other !== piece);
        return {
          sides: sidesOfCorners(piece.corners!),
          coversOf: (side: Side) => coversOf(hiding, others, side),
        };
      }),
  ];
}

const boundsOf = (hulls: HullAt["hulls"], i: number): Bounds => ({
  minX: hulls.minX[i]!,
  minY: hulls.minY[i]!,
  maxX: hulls.maxX[i]!,
  maxY: hulls.maxY[i]!,
});

const isAt = (x: number, y: number, bounds: Bounds): boolean =>
  overlap({ minX: x, minY: y, maxX: x, maxY: y }, bounds);

/** The sides of a hull that nothing covers, as far as they belong to a block: x0, y0, x1, y1 each. */
function exposedIn(
  key: number,
  own: Candidate,
  near: readonly Candidate[],
  pieces: readonly Piece[],
): number[] {
  const { hulls, index, shape } = own;
  const group = `${shape.layer},${shape.mask}`;
  const segments: number[] = [];
  let around: readonly [Candidate[], Piece[]] | undefined;
  for (let k = 0; k < (hulls.isEdge[index] === 1 ? 1 : hulls.count[index]!); k++) {
    const from = index * STRIDE + k;
    const to = index * STRIDE + ((k + 1) % hulls.count[index]!);
    const [nx, ny] = [hulls.nx[from]!, hulls.ny[from]!];
    if (shape.oneWay && nx * hulls.upX[index]! + ny * hulls.upY[index]! < OPEN_SIDE_COS) continue;
    const [x, y] = [hulls.x[from]!, hulls.y[from]!];
    const side = { x, y, ex: hulls.x[to]! - x, ey: hulls.y[to]! - y, nx, ny };
    const pieced = piecesIn(key, side);
    if (pieced.length === 0) continue;
    around ??= [
      near.filter((other) => other !== own && hides(other, group)),
      pieces.filter((piece) => piece.group === group),
    ];
    const covers = coversOf(...around, side);
    const point = (t: number) =>
      t === 1 ? [hulls.x[to]!, hulls.y[to]!] : [x + t * side.ex, y + t * side.ey];
    for (const [a, b] of pieced) {
      for (const [start, end] of exposed(side, covers, a, b))
        segments.push(...point(start), ...point(end));
    }
  }
  return segments;
}

/** Cuts a side at the lines between blocks, and returns what is in this one. All blocks around it cut in the same places. */
function piecesIn(key: number, { ex, ey, nx, ny, x, y }: Side): Interval[] {
  const [left, top] = cornerOf(key);
  const cuts = [0, 1];
  for (let line = -1; line <= 2; line++) {
    const [tx, ty] = [(left + line * BLOCK - x) / ex, (top + line * BLOCK - y) / ey];
    if (tx > 0 && tx < 1) cuts.push(tx);
    if (ty > 0 && ty < 1) cuts.push(ty);
  }
  cuts.sort((a, b) => a - b);
  const pieces: Interval[] = [];
  for (let i = 1; i < cuts.length; i++) {
    const middle = (cuts[i - 1]! + cuts[i]!) / 2;
    const bx = Math.floor((x + middle * ex - INWARD * nx) / BLOCK);
    const by = Math.floor((y + middle * ey - INWARD * ny) / BLOCK);
    if (blockKey(bx, by) === key) pieces.push([cuts[i - 1]!, cuts[i]!]);
  }
  return pieces;
}

function coversOf(near: readonly HullAt[], pieces: readonly Piece[], side: Side): Interval[] {
  const covers = [
    ...near.map((hull) => coverByHull(hull, side)),
    ...pieces.map(({ corners }) => coverByCorners(corners!, side)),
  ];
  return covers.filter((cover) => cover !== undefined);
}
