/** bun packages/features/navigation/bench/navigation.bench.ts */
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { createRng } from "@takten/math";
import { addTransform, transformPlugin } from "@takten/transform";

import {
  NAV_FLOW,
  NAV_PATH,
  NavAgent,
  NavAvoidance,
  Navigation,
  NavigationGrid,
  NavigationMesh,
  gridNavigation,
  meshNavigation,
  navigationPlugin,
  setDestination,
  type NavMeshSource,
  type NavigationBackend,
} from "../src";

const N = 128;
const CELL = 16;
const SIZE = N * CELL;

function build(backend: NavigationBackend) {
  const app = buildTestApp(
    createApp({ rollback: true })
      .use(transformPlugin)
      .use(navigationPlugin({ backend, areas: { 2: { cost: 3 } } })),
  );
  return { app, nav: app.get(Navigation), rng: createRng(2) };
}

function buildGrid(walls: number, n = N) {
  const rng = createRng(1);
  const areaOf = (c: number, r: number) => c + r === 0 || c + r === 2 * n - 2 || rng() >= walls;
  return build(gridNavigation({ cols: n, rows: n, cellSize: CELL, areaOf }));
}

/** A square with triangular pillars in a loose pattern. */
function pillars(count: number): NavMeshSource {
  const rng = createRng(1);
  const side = Math.ceil(Math.sqrt(count));
  const step = SIZE / side;
  return {
    polygons: [{ points: [0, 0, SIZE, 0, SIZE, SIZE, 0, SIZE] }],
    holes: Array.from({ length: count }, (_, i) => {
      const x = ((i % side) + 0.5) * step;
      const y = (Math.floor(i / side) + 0.5) * step;
      return [0, 1, 2].flatMap((k) => {
        const angle = (k + rng() * 0.7) * 2.1;
        return [x + step * 0.35 * Math.cos(angle), y + step * 0.35 * Math.sin(angle)];
      });
    }),
  };
}

function measure(name: string, rounds: number, fn: (i: number) => void): void {
  for (let i = 0; i < rounds; i++) fn(i);
  const times: number[] = [];
  for (let i = 0; i < rounds; i++) {
    const t = performance.now();
    fn(i);
    times.push(performance.now() - t);
  }
  times.sort((a, b) => a - b);
  const avg = times.reduce((a, b) => a + b, 0) / rounds;
  const p99 = times[Math.floor(rounds * 0.99)]!;
  console.log(
    `${name.padEnd(44)} avg ${(avg * 1000).toFixed(1)} us   p99 ${(p99 * 1000).toFixed(1)} us`,
  );
}

const corner = CELL / 2;
const far = SIZE - CELL / 2;

for (const walls of [0, 0.25]) {
  const { app, nav, rng } = buildGrid(walls);
  const { findCellPath, flowField, grid } = app.get(NavigationGrid);
  const steps = findCellPath(0, N * N - 1)?.length;
  console.log(`\ngrid ${N}x${N}, ${walls * 100}% walls (corner to corner: ${steps} cells)`);
  measure("A* corner to corner, cells", 300, () => void findCellPath(0, N * N - 1));
  measure("A* corner to corner, pulled", 300, () => void nav.findPath(corner, corner, far, far));
  const points = Array.from({ length: 1200 }, () => rng() * SIZE);
  measure("A* between random points, pulled", 300, (i) => {
    nav.findPath(points[4 * i]!, points[4 * i + 1]!, points[4 * i + 2]!, points[4 * i + 3]!);
  });
  let goal = 0;
  measure("flow field and table, all of it", 300, () => {
    do goal++;
    while (!grid.isWalkable(goal % N, Math.floor(goal / N)));
    flowField(goal);
  });
  measure("flow field and table, after an edit", 300, (i) => {
    const cell = (i * 7919) % (N * N - 2);
    const [col, row] = [cell % N, Math.floor(cell / N)];
    grid.setWalkable(col, row, !grid.isWalkable(col, row));
    flowField(N * N - 1);
  });
  measure("flow field and table, cached", 300, () => void flowField(N * N - 1));
}

{
  const n = 256;
  const { nav, rng } = buildGrid(0.25, n);
  console.log(`\ngrid ${n}x${n}, 25% walls, between random points`);
  const points = Array.from({ length: 1200 }, () => rng() * n * CELL);
  const find = (i: number, maxCost: number) =>
    nav.findPath(points[4 * i]!, points[4 * i + 1]!, points[4 * i + 2]!, points[4 * i + 3]!, {
      maxCost,
    });
  measure("path over gates", 300, (i) => void find(i, Infinity));
  measure("path with A* alone, as with any maxCost", 300, (i) => void find(i, 1e9));
}

for (const count of [16, 100]) {
  const source = pillars(count);
  const { app, nav, rng } = build(meshNavigation({ source, agentRadii: [8] }));
  const mesh = app.get(NavigationMesh);
  console.log(`\nmesh, ${count} pillars, radius 8 (${mesh.cells(8).length} cells)`);
  let bakes = 0;
  measure("bake and prepare all of it", 20, () => {
    bakes++;
    // Everything moves a little, so nothing is kept from before.
    const moved = (points: readonly number[]) => points.map((v) => v + bakes / 8);
    mesh.bake({ ...source, holes: source.holes!.map(moved) });
    while (mesh.prepare(1000) > 0);
  });
  mesh.bake(source);
  while (mesh.prepare(1000) > 0);
  const filter = { radius: 8 };
  measure("path corner to corner", 300, () => void nav.findPath(corner, corner, far, far, filter));
  const points = Array.from({ length: 1200 }, () => rng() * SIZE);
  measure("path between random points", 300, (i) => {
    const [a, b, c, d] = points.slice(4 * i, 4 * i + 4) as [number, number, number, number];
    nav.findPath(a, b, c, d, filter);
  });
}

const backends = {
  "grid, 25% walls": () => buildGrid(0.25),
  "mesh, 100 pillars": () => build(meshNavigation({ source: pillars(100), agentRadii: [4] })),
};
for (const [name, create] of Object.entries(backends)) {
  console.log(`\n500 agents, ${name}, whole app.step()`);
  for (const [modeName, mode] of [
    ["path", NAV_PATH],
    ["flow", NAV_FLOW],
  ] as const) {
    for (const avoid of [false, true]) {
      const { app, nav } = create();
      for (let i = 0; i < 500; i++) {
        const e = app.world.spawn();
        addTransform(app.world, e, nav.randomPoint(app.world.rng, { radius: 4 })!);
        app.world.add(e, NavAgent, { mode, speed: 60, radius: 4 });
        if (avoid) app.world.add(e, NavAvoidance);
        setDestination(app.world, e, far, far);
      }
      measure(`${modeName}${avoid ? " + avoidance" : ""}, step`, 300, () => app.step());
    }
  }
}

for (const [name, create] of Object.entries(backends)) {
  console.log(`\n500 agents in flow mode with 4 goals, ${name}, whole app.step()`);
  for (const speed of [0, 2]) {
    const { app, nav } = create();
    while ((app.tryGet(NavigationMesh)?.prepare(1000) ?? 0) > 0);
    const agents = Array.from({ length: 500 }, () => {
      const e = app.world.spawn();
      addTransform(app.world, e, nav.randomPoint(app.world.rng, { radius: 4 })!);
      app.world.add(e, NavAgent, { mode: NAV_FLOW, speed: 60, radius: 4 });
      return e;
    });
    const times: number[] = [];
    for (let step = 0; step < 600; step++) {
      agents.forEach((e, i) => {
        // Back and forth along the sides of the map.
        const at = SIZE / 4 + speed * Math.abs((step % 400) - 200);
        const [x, y] = [
          [at, corner],
          [far, at],
          [at, far],
          [corner, at],
        ][i % 4] as [number, number];
        setDestination(app.world, e, x, y);
      });
      const t = performance.now();
      app.step();
      times.push(performance.now() - t);
    }
    const first = times[0]!;
    const later = times.slice(60).sort((a, b) => a - b);
    const at = (part: number) => later[Math.floor(later.length * part)]!.toFixed(2);
    console.log(
      `goals move ${speed} units a step`.padEnd(44) +
        ` first step ${first.toFixed(2)} ms   median from step 60 on ${at(0.5)} ms   p99 ${at(0.99)} ms`,
    );
  }
}
