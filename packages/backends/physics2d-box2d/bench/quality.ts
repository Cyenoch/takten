/**
 * Stacks, joints, seams and bouncing, measured from the poses.
 *
 *     bun packages/backends/physics2d-box2d/bench/quality.ts
 */
import type { Engine, Shape, Simulation } from "./engine";
import { ENGINES } from "./engines";

const OPTIONS = { gravity: 980, sleep: false };
const square = (half: number): Shape => ({ kind: "box", halfWidth: half, halfHeight: half });
const x = (simulation: Simulation, body: number) => simulation.poses[6 * body]!;
const y = (simulation: Simulation, body: number) => simulation.poses[6 * body + 1]!;
const angle = (simulation: Simulation, body: number) => simulation.poses[6 * body + 2]!;

function run(simulation: Simulation, steps: number, afterEach?: (step: number) => void): void {
  for (let step = 0; step < steps; step++) {
    simulation.step();
    simulation.read();
    afterEach?.(step);
  }
}

function slide(engine: Engine, addFloor: (simulation: Simulation) => void): string {
  const simulation = engine(OPTIONS);
  addFloor(simulation);
  const body = simulation.addBody(40, -8.2, square(8), { friction: 0, vx: 200 });
  let slowest = 200;
  run(simulation, 870, (step) => {
    if (step > 20) slowest = Math.min(slowest, simulation.poses[6 * body + 3]!);
  });
  return (200 - slowest).toFixed(1);
}

const SCENES: Record<string, (engine: Engine) => string> = {
  "box at 200 px/s over separate tiles: px/s lost": (engine) =>
    slide(engine, (simulation) => {
      for (let i = 0; i < 200; i++) simulation.addBox(i * 16 + 8, 8, 8, 8);
    }),
  "stack of 20, lean after 20 s: px": (engine) => {
    const simulation = engine(OPTIONS);
    simulation.addBox(0, 10, 400, 10);
    const stack = Array.from({ length: 20 }, (_, i) =>
      simulation.addBody(0, -8 - 16 * i, square(8)),
    );
    run(simulation, 1200);
    return Math.max(...stack.map((body) => Math.abs(x(simulation, body)))).toFixed(2);
  },
  "chain of 30 with a heavy ball: worst gap, px": (engine) => {
    const simulation = engine(OPTIONS);
    const links = [simulation.addBody(0, 0, square(4), { kinematic: true })];
    for (let i = 1; i <= 30; i++) {
      links.push(simulation.addBody(i * 12, 0, { kind: "box", halfWidth: 6, halfHeight: 2 }));
      simulation.addRevolute(links[i - 1]!, links[i]!, i * 12 - 6, 0);
    }
    const ball = simulation.addBody(380, 0, { kind: "circle", radius: 14 }, { density: 2 });
    simulation.addRevolute(links[30]!, ball, 366, 0);
    const end = (body: number, side: number) => [
      x(simulation, body) + Math.cos(angle(simulation, body)) * side,
      y(simulation, body) + Math.sin(angle(simulation, body)) * side,
    ];
    let worst = 0;
    run(simulation, 900, () => {
      for (let i = 1; i < 30; i++) {
        const [a, b] = [end(links[i]!, 6), end(links[i + 1]!, -6)];
        worst = Math.max(worst, Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!));
      }
    });
    return worst.toFixed(2);
  },
  "box on one 100x lighter: sinks, px": (engine) => {
    const simulation = engine(OPTIONS);
    simulation.addBox(0, 10, 400, 10);
    simulation.addBody(0, -8, square(8));
    const heavy = simulation.addBody(0, -32, square(16), { density: 25 });
    run(simulation, 600);
    if (Math.abs(x(simulation, heavy)) > 5) return "falls off";
    return Math.abs(y(simulation, heavy) + 32).toFixed(2);
  },
  "ball with restitution 1, height after 30 s: %": (engine) => {
    const simulation = engine(OPTIONS);
    simulation.addBox(0, 10, 400, 10, { restitution: 1 });
    const ball = simulation.addBody(0, -200, { kind: "circle", radius: 8 }, { restitution: 1 });
    let top = 0;
    run(simulation, 1800, (step) => {
      if (step > 1600) top = Math.max(top, -y(simulation, ball) - 8);
    });
    return ((top / 192) * 100).toFixed(1);
  },
};

for (const [scene, measure] of Object.entries(SCENES)) {
  console.log(scene);
  for (const [name, engine] of Object.entries(ENGINES)) {
    console.log(`  ${name.padEnd(8)} ${measure(engine)}`);
  }
}
