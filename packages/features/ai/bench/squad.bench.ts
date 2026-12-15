// How long steps with squads take, and how fair the turns are.
import { Transform2D } from "@takten/transform";

import { SquadMember } from "../src";
import { Fighter, squadScene } from "./squadScene";

for (const count of [20, 100, 200]) {
  const { app, world, target, members } = squadScene(count);
  app.stepN(600);
  const times: number[] = [];
  const thinking: number[] = [];
  app.setProfiler(() => performance.now());
  const think = app.systems.find((info) => info.name === "ai.think");
  const at = { x: 300, y: 300 };
  for (let i = 0; i < 3000; i++) {
    // The target walks to and fro.
    at.x += i % 400 < 200 ? -0.5 : 0.5;
    world.set(target, Transform2D, at);
    const start = performance.now();
    app.step();
    times.push(performance.now() - start);
    thinking.push(think?.lastMs ?? 0);
  }
  times.sort((a, b) => a - b);
  thinking.sort((a, b) => a - b);
  const strikes = members.map((e) => world.getField(e, Fighter, "strikes")).sort((a, b) => a - b);
  const inPlace = members.filter((e) => {
    const m = world.get(e, SquadMember);
    const t = world.get(e, Transform2D);
    return m.around !== 0 && Math.hypot(at.x + m.placeX - t.x, at.y + m.placeY - t.y) < 12;
  }).length;
  const ms = (part: number, of = times) => (of[Math.floor(of.length * part)] as number).toFixed(3);
  console.log(
    `${count} members: median ${ms(0.5)} ms, p99 ${ms(0.99)} ms a step, thinking ${ms(0.5, thinking)} and ${ms(0.99, thinking)} ms; strikes ${strikes[0]} to ${strikes.at(-1)}; ${inPlace} in place`,
  );
}
