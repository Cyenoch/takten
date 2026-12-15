import { expect, test } from "bun:test";

import { createRng } from "@takten/math";

import { ISLAND, ROADS, ROOM_PATTERNS } from "../bench/outputs";
import {
  explainWfc,
  explanationText,
  orThrow,
  waveFunctionCollapse,
  type WfcExplanation,
  type WfcOptions,
  type WfcTiles,
} from "./index";

const STEP = { right: [1, 0], below: [0, 1], left: [-1, 0], above: [0, -1] } as const;

/** Whether b may be on a side of a, read from the rules themselves. */
function allows({ rules }: WfcTiles<string>, a: string, side: keyof typeof STEP, b: string) {
  const [from, way, to] =
    side === "left" ? [b, "right", a] : side === "above" ? [b, "below", a] : [a, side, b];
  return rules.some(
    ([x, s, y]) =>
      (x === from && y === to && (s === way || s === "beside")) ||
      (s === "beside" && x === to && y === from),
  );
}

/** Every reason has to be true, and every tile has to be there once. */
function expectTrue(explained: WfcExplanation<string>, source: WfcTiles<string>): void {
  const { cell } = explained;
  if (!cell) throw new Error("nothing is explained");
  const all = [...cell.left, ...cell.removed.map(({ tile }) => tile)];
  expect(all.toSorted()).toEqual(Object.keys(source.tiles).toSorted());
  for (const { tile, reason } of cell.removed) {
    if (reason.kind !== "neighbour") continue;
    const [dx, dy] = STEP[reason.side];
    expect(reason.cell).toEqual({ x: cell.cell.x + dx, y: cell.cell.y + dy });
    expect(reason.tiles.length).toBeGreaterThan(0);
    for (const other of reason.tiles) {
      expect([tile, reason.side, other, allows(source, tile, reason.side, other)]).toEqual([
        tile,
        reason.side,
        other,
        false,
      ]);
    }
  }
}

test("the roots of a contradiction alone already make the map impossible", () => {
  const random = createRng(11);
  const names = ["a", "b", "c", "d", "e", "f", "g"];
  const found = { chosen: 0, fixed: 0 };
  for (let seed = 0; seed < 200; seed++) {
    // Few rules, so that choices often lead into a dead end.
    const rules = names.flatMap((a) =>
      names.flatMap((b) =>
        (["right", "below"] as const).flatMap((side) =>
          random() < 0.3 ? [[a, side, b] as const] : [],
        ),
      ),
    );
    const source = { tiles: Object.fromEntries(names.map((name) => [name, 1])), rules };
    const fixed = new Map(
      seed % 2
        ? []
        : [0, 1].map(() => [Math.floor(random() * 64), names[Math.floor(random() * 7)]]),
    );
    const options: WfcOptions<string> = {
      ...source,
      width: 8,
      height: 8,
      seed,
      attempts: 1,
      maxBacktracks: 0,
      allow: (x, y) => {
        const tile = fixed.get(y * 8 + x);
        return tile === undefined ? undefined : [tile];
      },
    };
    const explained = explainWfc(options);
    if (explained.outcome === "ok") continue;
    expectTrue(explained, source);
    const { left, roots } = explained.cell as NonNullable<typeof explained.cell>;
    expect(left).toEqual([]);
    const pinned = new Map(
      roots.flatMap((root) =>
        "tiles" in root ? [[`${root.cell.x},${root.cell.y}`, root.tiles]] : [],
      ),
    );
    const again = waveFunctionCollapse({
      ...options,
      allow: (x, y) => pinned.get(`${x},${y}`),
    });
    expect(again).toMatchObject({ ok: false, reason: "impossible" });
    if (roots.some(({ kind }) => kind === "chosen")) found.chosen++;
    if (roots.some(({ kind }) => kind === "fixed")) found.fixed++;
  }
  expect(Math.min(found.chosen, found.fixed)).toBeGreaterThan(20);
});

test("a cell of a finished map: the tile that is there, and a true reason for each of the others", () => {
  for (const source of [ROADS as WfcTiles<string>, ISLAND as WfcTiles<string>]) {
    const options = { ...source, width: 16, height: 12, seed: 5 };
    const { grid, tiles } = orThrow(waveFunctionCollapse(options));
    for (const [x, y] of [
      [0, 0],
      [7, 6],
      [15, 11],
    ] as const) {
      const explained = explainWfc(options, { x, y });
      expect(explained.outcome).toBe("ok");
      expect(explained.contradiction).toBeUndefined();
      expect(explained.cell?.left).toEqual([tiles[grid.cells[y * 16 + x] as number] as string]);
      expectTrue(explained, source);
    }
  }
});

test("with patterns and constraints, the words name the constraint, the cells and the fixed tiles", () => {
  const explained = explainWfc({
    ...ROOM_PATTERNS,
    width: 20,
    height: 12,
    seed: 2,
    allow: (x) => (x === 9 ? ["wall"] : undefined),
    constraints: [
      {
        name: "到出口",
        path: ["floor"],
        through: [
          { x: 2, y: 2 },
          { x: 17, y: 9 },
        ],
      },
    ],
  });
  expect(explained.outcome).toBe("impossible");
  expect(explained.contradiction).toEqual({
    constraint: "到出口",
    cells: [
      { x: 2, y: 2 },
      { x: 17, y: 9 },
    ],
  });
  const [chinese] = explanationText(explained, { locale: "zh-CN" });
  expect(chinese).toContain("「到出口」");
  expect(chinese).toContain("(2, 2)、(17, 9)");

  const island = explainWfc({
    ...ISLAND,
    width: 5,
    height: 1,
    seed: 1,
    allow: (x) => (x === 1 ? ["deep"] : x === 3 ? ["grass"] : undefined),
  });
  const names: Record<string, string> = {
    deep: "深水",
    grass: "草地",
    water: "浅水",
    sand: "沙滩",
  };
  const text = explanationText(island, {
    locale: "zh-CN",
    nameOf: (tile) => names[tile] as string,
  });
  expect(text.join("\n")).toBe(
    [
      "(2, 0) 放不下任何瓦片",
      "左边的 (1, 0) 只能是「深水」，所以这一格放不了「草地」、「沙滩」",
      "右边的 (3, 0) 只能是「草地」，所以这一格放不了「深水」、「浅水」",
      "起因：(1, 0) 固定为「深水」；(3, 0) 固定为「草地」",
    ].join("\n"),
  );
});

test("in a finished map of patterns, a tile that fails together with others makes a square that there is not, unless it is said to fit", () => {
  const { size, cells, tiles } = ROOM_PATTERNS.patterns;
  const area = size * size;
  const known = new Set(
    Array.from({ length: cells.length / area }, (_, p) =>
      Array.from(cells.slice(p * area, (p + 1) * area)).join(),
    ),
  );
  const options = {
    ...ROOM_PATTERNS,
    width: 16,
    height: 12,
    seed: 3,
    constraints: [{ name: "one way", path: ["floor"] }] as const,
  };
  const made = orThrow(waveFunctionCollapse(options));
  const isPossible = (x: number, y: number, tile: (typeof tiles)[number]) => {
    const at = (cx: number, cy: number) =>
      cx === x && cy === y ? tiles.indexOf(tile) : (made.grid.cells[cy * 16 + cx] as number);
    for (let top = Math.max(0, y - size + 1); top <= Math.min(y, 12 - size); top++) {
      for (let left = Math.max(0, x - size + 1); left <= Math.min(x, 16 - size); left++) {
        const square = Array.from({ length: area }, (_, i) =>
          at(left + (i % size), top + Math.floor(i / size)),
        );
        if (!known.has(square.join())) return false;
      }
    }
    return true;
  };
  const checked = { fits: 0, unknown: 0 };
  for (let i = 0; i < 16 * 12; i += 5) {
    const [x, y] = [i % 16, Math.floor(i / 16)];
    const { cell } = explainWfc(options, { x, y });
    for (const { tile, isTogether } of cell?.removed ?? []) {
      if (!isTogether) continue;
      expect([x, y, tile, cell?.fitting.includes(tile)]).toEqual([
        x,
        y,
        tile,
        isPossible(x, y, tile),
      ]);
      checked[isPossible(x, y, tile) ? "fits" : "unknown"]++;
    }
  }
  expect(Math.min(checked.fits, checked.unknown)).toBeGreaterThan(0);
});

test("where only several fixed cells together are in the way, the words name each of them", () => {
  const pins = [
    [5, 5],
    [6, 6],
    [4, 7],
  ];
  const explained = explainWfc({
    ...ROOM_PATTERNS,
    width: 12,
    height: 12,
    seed: 1,
    allow: (x, y) => (pins.some(([px, py]) => px === x && py === y) ? ["wall"] : undefined),
  });
  expect(explained.outcome).toBe("impossible");
  const [, why] = explanationText(explained, { locale: "zh-CN", roots: false });
  for (const [x, y] of pins) expect(why).toContain(`(${x}, ${y}) 的「wall」`);
});

test("only a tile of `onlyAtEdges` is said to belong at the edge, also where its squares took others along", () => {
  const options: WfcOptions<string> = {
    ...ROOM_PATTERNS,
    width: 12,
    height: 10,
    seed: 3,
    onlyAtEdges: ["wall"],
    allow: (x, y) => (x === 5 && y === 5 ? ["wall"] : undefined),
  };
  const explained = explainWfc(options);
  expect(explained.outcome).toBe("impossible");
  const direct = explained.cell?.removed.filter(({ isTogether }) => !isTogether) ?? [];
  const inside = direct.filter(({ reason }) => reason.kind === "inside");
  expect(inside.map(({ tile }) => tile)).toEqual(["wall"]);
  expect(explained.cell?.removed.some(({ isTogether }) => isTogether)).toBe(true);
});
