import { detCos, detSin } from "@takten/math";
import {
  compareChunks,
  type GroundChunk,
  type GroundShape,
  type StaticGround,
} from "@takten/physics2d/queries";

import { NativeShape, TILE_WORDS, type Native } from "./native";
import { shapePoints } from "./shapePoints";

/** Corners in a tile. */
const MAX_POINTS = 8;

/** Gives the instance the loaded static ground. It is no part of the image: what is loaded follows from the state. */
export class GroundSync {
  /** What the instance has, in order. */
  private known: readonly GroundChunk[] = [];
  /** Units per metre when it got them. */
  private units = 0;

  constructor(
    private readonly native: Native,
    private readonly ground: StaticGround,
  ) {}

  /** After `set_units`: which shapes are too small depends on it. */
  update(unitsPerMeter: number): void {
    const { native } = this;
    if (this.units !== unitsPerMeter) {
      for (const { cx, cy, owner } of this.known) native.call.remove_chunk(owner, cx, cy);
      this.known = [];
      this.units = unitsPerMeter;
    }
    const { known } = this;
    const { chunks } = this.ground;
    if (known === chunks) return;
    const now: GroundChunk[] = [];
    let k = 0;
    try {
      for (const chunk of chunks) {
        while (known[k] && compareChunks(known[k]!, chunk) < 0) {
          const { cx, cy, owner } = known[k]!;
          native.call.remove_chunk(owner, cx, cy);
          k++;
        }
        const old = known[k] && compareChunks(known[k]!, chunk) === 0 ? known[k] : undefined;
        if (old !== chunk) this.put(chunk);
        if (old) k++;
        now.push(chunk);
      }
      for (; k < known.length; k++) {
        const { cx, cy, owner } = known[k]!;
        native.call.remove_chunk(owner, cx, cy);
      }
    } finally {
      // Not all of it if a chunk is impossible.
      this.known =
        k === known.length && now.length === chunks.length ? chunks : [...now, ...known.slice(k)];
    }
  }

  private put(chunk: GroundChunk): void {
    const { native } = this;
    const { cx, cy, owner, place, shapes } = chunk;
    /** Per tile the index of its shape. */
    const shapeOf: number[] = [];
    const tiles: (readonly number[])[] = [];
    const kinds: number[] = [];
    const radii: number[] = [];
    shapes.forEach((shape, index) => {
      if (shape.isSensor) return;
      const { kind, points, radius } = shapePoints(shape.source, place);
      const add = (tile: readonly number[]) => {
        shapeOf.push(index);
        tiles.push(tile);
        kinds.push(kind === NativeShape.loop ? NativeShape.chain : kind);
        radii.push(radius);
      };
      const n = points.length / 2;
      if (kind === NativeShape.chain) {
        for (let edge = 0; edge < n - 3; edge++) add(points.slice(2 * edge, 2 * edge + 8));
      } else if (kind === NativeShape.loop) {
        for (let edge = 0; edge < n; edge++) {
          add(
            [n - 1, 0, 1, 2].flatMap((k) => {
              const at = 2 * ((edge + k) % n);
              return [points[at]!, points[at + 1]!];
            }),
          );
        }
      } else {
        add(points);
      }
    });

    const cos = detCos(place.rotation);
    const sin = detSin(place.rotation);
    const start = native.call.tiles_ptr(tiles.length) / 4;
    const { floats, words } = native;
    words.fill(0, start, start + tiles.length * TILE_WORDS);
    tiles.forEach((points, tile) => {
      const at = start + tile * TILE_WORDS;
      const shape = shapes[shapeOf[tile]!] as GroundShape;
      const { friction, layer, mask, oneWay, oneWayMargin, restitution, tag } = shape;
      const { upX, upY, velocityX: vx, velocityY: vy } = shape;
      words[at] = kinds[tile]!;
      words[at + 1] = points.length / 2;
      floats[at + 2] = radii[tile]!;
      floats[at + 3] = friction;
      floats[at + 4] = restitution;
      words[at + 5] = layer;
      words[at + 6] = mask;
      words[at + 7] = tag | (+oneWay << 8);
      floats.set(points, at + 8);
      const rest = at + 8 + 2 * MAX_POINTS;
      floats[rest] = cos * upX - sin * upY;
      floats[rest + 1] = sin * upX + cos * upY;
      floats[rest + 2] = oneWayMargin;
      floats[rest + 3] = cos * vx - sin * vy;
      floats[rest + 4] = sin * vx + cos * vy;
    });
    const refused = native.call.put_chunk(owner, cx, cy, tiles.length);
    if (refused < 0) return;
    throw new Error(
      `[physics2d-box2d] static ground of entity ${owner}, chunk ${cx}, ${cy}, shape ${shapeOf[refused]}: it is too small, too flat or too large`,
    );
  }
}
