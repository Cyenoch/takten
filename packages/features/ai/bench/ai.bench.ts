/** bun packages/features/ai/bench/ai.bench.ts */
import { buildScenario } from "./scenario";

const STEPS = 1200;

function measure(agents: number, every: number): void {
  const app = buildScenario(agents, every);
  app.stepN(300);
  const times: Record<string, number[]> = {};
  // The scenario is stepped with one system on and the others off would change it, so time whole steps instead,
  // with and without thinking and looking.
  for (const [label, on] of [
    ["all", true],
    ["without ai", false],
  ] as const) {
    app.setSystemEnabled("preUpdate", "ai.think", on);
    app.setSystemEnabled("preUpdate", "perception.look", on);
    const list: number[] = [];
    for (let i = 0; i < STEPS; i++) {
      const start = performance.now();
      app.step();
      list.push(performance.now() - start);
    }
    times[label] = list.sort((a, b) => a - b);
  }
  const at = (label: string, q: number) => (times[label]?.[Math.floor(STEPS * q)] ?? 0).toFixed(3);
  console.log(
    `${agents} agents, every ${every}: median ${at("all", 0.5)} ms, p99 ${at("all", 0.99)} ms a step; ` +
      `without thinking and looking ${at("without ai", 0.5)} ms`,
  );
}

measure(500, 6);
measure(500, 1);
