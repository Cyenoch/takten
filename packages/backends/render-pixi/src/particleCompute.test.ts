import { expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { assetsPlugin } from "@takten/assets";
import { transformPlugin } from "@takten/transform";
import { Particles, particlesPlugin, compileParticleProgram } from "@takten/particles";

test("portable execution must be explicitly allowed and receives the host query", () => {
  const app = buildTestApp(
    createApp().use(transformPlugin).use(assetsPlugin).use(particlesPlugin()),
  );
  const particles = app.get(Particles);
  const program = compileParticleProgram(
    {
      emitters: [
        {
          id: "drop",
          capacity: 1,
          lifetime: 1,
          bursts: [{ at: 0, count: 1 }],
          collision: { source: "wall", bounce: 1 },
        },
      ],
    },
    "rain",
  );
  expect(() => particles.compute(program)).toThrow(/rain.*drop.*collision.*wall.*synchronous/);
  let queries = 0;
  const result = particles.compute(program, {
    fallback: "cpu",
    sources: {
      wall: {
        kind: "contacts",
        sample: () => ({
          revision: "1",
          value: () => {
            queries++;
            return [];
          },
        }),
      },
    },
  });
  if (result.execution !== "cpu") throw new Error("expected portable path");
  expect(result.reason).toContain("wall");
  result.sample(1 / 60);
  app.frame(0);
  expect(queries).toBe(1);
  expect(result.play.view("drop").count).toBe(1);
  result.cancel();
});
