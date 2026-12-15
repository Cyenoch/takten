import type { DataReader } from "@takten/assets";
import { parseColor, WHITE } from "@takten/math";
import type { MeshData } from "@takten/render";

import type { Outline } from "./polygonMesh";

/** Content of a "shape" file. Colours are "#rrggbb" or "#rrggbbaa". */
export interface OutlineDef {
  readonly points: readonly number[];
  readonly holes?: readonly (readonly number[])[];
  readonly colors?: readonly string[];
  readonly uvs?: readonly number[];
}

/** Content of a "mesh" file. */
export interface MeshDef {
  readonly positions: readonly number[];
  /** 0..1 over the texture. */
  readonly uvs?: readonly number[];
  /** Three per triangle. */
  readonly indices: readonly number[];
  readonly colors?: readonly string[];
}

function numbers(r: DataReader, length?: number): number[] {
  const list = r.list().map((v) => v.number());
  if (length !== undefined && list.length !== length) {
    r.fail(`expected ${length} numbers, got ${list.length}`);
  }
  return list;
}

function pairs(r: DataReader, atLeast: number): number[] {
  const list = numbers(r);
  if (list.length % 2 !== 0 || list.length < 2 * atLeast) {
    r.fail(`expected at least ${atLeast} x, y pairs, got ${list.length} numbers`);
  }
  return list;
}

function colors(r: DataReader, count: number): number[] {
  const list = r.list().map((c) => c.parsed(parseColor));
  if (list.length !== count) r.fail(`expected ${count} colors, one per point, got ${list.length}`);
  return list;
}

export function readOutline(r: DataReader): Outline {
  r.only("points", "holes", "colors", "uvs");
  const points = pairs(r.at("points"), 2);
  const holes = r.optional("holes", (h) => h.list().map((hole) => pairs(hole, 3)), []);
  const count = [points, ...holes].reduce((sum, ring) => sum + ring.length / 2, 0);
  return {
    points,
    holes,
    ...r.optional("colors", (c) => ({ colors: colors(c, count) }), {}),
    ...r.optional("uvs", (u) => ({ uvs: numbers(u, 2 * count) }), {}),
  };
}

export function readMesh(r: DataReader): MeshData {
  r.only("positions", "uvs", "indices", "colors");
  const positions = pairs(r.at("positions"), 3);
  const count = positions.length / 2;
  const indices = r
    .at("indices")
    .list()
    .map((i) => i.integer(0, count - 1));
  if (indices.length % 3 !== 0) r.at("indices").fail("expected three per triangle");
  return {
    positions: new Float32Array(positions),
    uvs: new Float32Array(
      r.optional(
        "uvs",
        (u) => numbers(u, 2 * count),
        positions.map(() => 0),
      ),
    ),
    indices: new Uint32Array(indices),
    color: WHITE,
    colors: r.optional("colors", (c) => new Uint32Array(colors(c, count)), undefined),
  };
}
