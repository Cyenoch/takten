import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { createRng, detHypot } from "@takten/math";
import { Transform2D, addTransform, transformPlugin } from "@takten/transform";

import {
  NAV_ARRIVED,
  NavAgent,
  NavAvoidance,
  gridNavigation,
  meshNavigation,
  navigationPlugin,
  setDestination,
} from "../src";

const CELL = 16;
const ROOM = 16;
const RADIUS = 5;

/** What joins the two rooms: its length in cells, and whether it has a place to pass in the middle. Bodies fit one by one. */
export const PASSAGES = {
  door: { length: 1, bay: false },
  corridor: { length: 10, bay: false },
  "corridor with a bay": { length: 10, bay: true },
} as const;

export interface SwapOptions {
  readonly backend: "grid" | "mesh";
  readonly passage: keyof typeof PASSAGES;
  /** On each side. */
  readonly count: number;
  readonly seed: number;
  /** Creates the same agents in another order. */
  readonly shuffled?: boolean;
  readonly agent?: Partial<{ acceleration: number; turnRate: number; slowRadius: number }>;
}

/** Two groups in two rooms change places through one narrow way. */
export function swapRooms({ backend, passage, count, seed, shuffled, agent }: SwapOptions) {
  const { length, bay } = PASSAGES[passage];
  const cols = 2 * ROOM + length;
  const middle = ROOM / 2;
  const isOpen = (col: number, row: number) => {
    if (col < ROOM || col >= ROOM + length) return true;
    const inBay = bay && Math.abs(col - ROOM - length / 2 + 0.5) < 2 && row === middle - 1;
    return row === middle || inBay;
  };
  const holes: number[][] = [];
  for (let col = ROOM; col < ROOM + length; col++) {
    for (let row = 0; row < ROOM; row++) {
      if (isOpen(col, row)) continue;
      const [x, y] = [col * CELL, row * CELL];
      holes.push([x, y, x + CELL, y, x + CELL, y + CELL, x, y + CELL]);
    }
  }
  const [width, height] = [cols * CELL, ROOM * CELL];
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true })
      .use(transformPlugin)
      .use(
        navigationPlugin({
          backend:
            backend === "grid"
              ? gridNavigation({ cols, rows: ROOM, cellSize: CELL, areaOf: (c, r) => isOpen(c, r) })
              : meshNavigation({
                  source: {
                    polygons: [{ points: [0, 0, width, 0, width, height, 0, height] }],
                    holes,
                  },
                  agentRadii: [RADIUS],
                  maxPoints: 4096,
                }),
        }),
      ),
  );
  const { world } = app;
  const rng = createRng(seed);
  const spot = (side: number) => ({
    x: (side * (ROOM + length) + 1 + rng() * (ROOM - 2)) * CELL,
    y: (1 + rng() * (ROOM - 2)) * CELL,
  });
  const plans = Array.from({ length: 2 * count }, (_, i) => ({
    from: spot(i % 2),
    to: spot(1 - (i % 2)),
  }));
  if (shuffled) {
    for (let i = plans.length - 1; i > 0; i--) {
      const k = Math.floor(rng() * (i + 1));
      [plans[i], plans[k]] = [plans[k]!, plans[i]!];
    }
  }
  const agents = plans.map(({ from, to }) => {
    const e = world.spawn();
    addTransform(world, e, from);
    world.add(e, NavAgent, { speed: 60, radius: RADIUS, stopDistance: 8, ...agent });
    world.add(e, NavAvoidance);
    setDestination(world, e, to.x, to.y);
    return e;
  });
  const arrived = () =>
    agents.filter((e) => world.getField(e, NavAgent, "status") === NAV_ARRIVED).length;
  let steps = 0;
  let closest = Infinity;
  // Two may start in the same spot.
  const settled = 60;
  for (; steps < 120 * 60 && arrived() < agents.length; steps++) {
    app.step();
    if (steps < settled) continue;
    const at = agents.map((e) => world.get(e, Transform2D));
    at.forEach((a, i) => {
      for (const b of at.slice(i + 1)) closest = Math.min(closest, detHypot(a.x - b.x, a.y - b.y));
    });
  }
  return { arrived: arrived(), seconds: steps / 60, closest: closest / (2 * RADIUS) };
}
