import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { transformPlugin } from "@takten/transform";
import {
  compileParticleProgram,
  Particles,
  particlesPlugin,
  createFluidField2D,
  planFluidField,
} from "./index";

test("field preparation checks the entire working set before simulation", () => {
  const plume = { width: 32, height: 32, depth: 32, pressureIterations: 15 };
  const plan = planFluidField("webgpu", plume);
  expect(plan.cells).toBe(32768);
  expect(plan.residentBytes).toBeGreaterThan(plan.cells * 64);
  expect(() => planFluidField("webgpu", plume, { residentBytes: plan.residentBytes - 1 })).toThrow(
    /residentBytes/,
  );
  expect(() => planFluidField("webgpu", plume, { work: plan.work - 1 })).toThrow(/work/);
  expect(() => planFluidField("webgpu", plume, { cells: 32767 })).toThrow(/cells/);
  expect(() => planFluidField("portable", plume)).toThrow(/depth/);
  expect(() =>
    planFluidField("portable", { width: 128, height: 128, pressureIterations: 0 }),
  ).toThrow(/pressureIterations/);
});

test("a local particle follows the published jet around the solid and refuses an absent tick", () => {
  const obstacles = new Uint8Array(128 * 128);
  for (let y = 60; y <= 66; y++) obstacles.fill(1, y * 128 + 35, y * 128 + 40);
  const field = createFluidField2D({ width: 128, height: 128, obstacles });
  const app = buildTestApp(
    createApp().use(transformPlugin).use(assetsPlugin).use(particlesPlugin()),
  );
  const scene = app.get(Particles).programScene();
  const plan = compileParticleProgram({
    emitters: [
      {
        id: "tracer",
        capacity: 1,
        lifetime: 2,
        space: "local",
        bursts: [{ at: 0, count: 1 }],
        spawn: [{ id: "start", write: "position", value: { x: 28, y: 60, z: 0 } }],
        update: [
          { id: "clear", write: "velocity", value: { x: 0, y: 0, z: 0 } },
          { id: "follow", op: "field", source: "jet" },
          { id: "move", op: "integrate" },
        ],
      },
    ],
  });
  const play = scene.play("flow", plan, { sources: { jet: field.tracers } });
  for (let tick = 0; tick <= 30; tick++) {
    if (tick) field.step({ x: 27, y: 61, radius: 5, vx: 0.92, dye: 1, heat: 0.7, density: 0.4 });
    scene.sample(tick / 60);
    app.frame(0);
    const { x, y } = play.view("tracer").worldPosition(0);
    expect(obstacles[Math.round(y) * 128 + Math.round(x)]).toBe(0);
    if (tick === 30) expect(x).toBeGreaterThan(40);
  }
  const revision = field.revision;
  expect(() => field.step({ x: 27, y: 61, radius: 5, heat: NaN })).toThrow(/heat/);
  expect(field.revision).toBe(revision);
  scene.sample(31 / 60);
  expect(() => app.frame(0)).toThrow(/jet.*31/);
});
