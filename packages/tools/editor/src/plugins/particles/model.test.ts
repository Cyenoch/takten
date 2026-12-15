import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { EditSession, parseData, type DataRoot, type DataSet } from "@takten/commands";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  neededMax,
  ParticleEmitter,
  particleLook,
  Particles,
  particlesPlugin as runtimeParticlesPlugin,
  type ParticleEffectDef,
  type ParticleLook,
  type ParticleValue,
} from "@takten/particles";
import { particleKind } from "@takten/particles/authoring";
import { ComponentRegistry } from "@takten/scene";
import { addTransform, transformPlugin } from "@takten/transform";
import { Effect, Exit, Scope } from "effect";

import {
  chainOf,
  CURVE_SUFFIX,
  effectsUsingCurveOrGradient,
  effectEditing,
  GRADIENT_SUFFIX,
  partsOf,
  valueOf,
  withCurves,
} from "./model";
import { PARTICLE_STARTERS } from "./templates";

test("switching damping mode clears its coefficient and restores both on undo", () => {
  const file = "embers.particle.json";
  const def = { max: 4, lifetime: 1, damping: 40 };
  const session = new EditSession({
    registry: new ComponentRegistry(),
    documents: new Map(),
    kinds: [particleKind],
    data: new Map([[file, def]]),
  });
  const source = "user:editor";
  const editor = {
    runAll: async (label, commands) => {
      session.runBatch(commands, source, { label });
      return true;
    },
  } as Parameters<typeof effectEditing>[0];

  effectEditing(editor, file, def).setDampingMode("exponential");
  expect(session.data.get(file)).toEqual({ max: 4, lifetime: 1, dampingMode: "exponential" });
  session.undo(source);
  expect(session.data.get(file)).toEqual(def);
});

test("a value that is taken apart and put together again stays as it was written", () => {
  const curve = [{ t: 0, v: 1 }];
  const values: ParticleValue[] = [3, [1, 2], { min: 1, curve }, { min: 1, max: 2, curve }];
  for (const value of values) expect(valueOf(partsOf(value))).toEqual(value);
  expect(valueOf({ ...partsOf({ min: 1, max: 2, curve }), curve: undefined })).toEqual([1, 2]);
});

test("the preview gets every effect that follows, also after one in the file, and loops end", () => {
  const effect = (next?: unknown) => ({
    max: 1,
    lifetime: 1,
    ...(next !== undefined && { onDeath: { effect: next, count: 1 } }),
  });
  const data = new Map([
    ["assets/a.particle.json", effect(effect("b.particle.json"))],
    ["assets/b.particle.json", effect("a.particle.json")],
    ["assets/c.particle.json", effect()],
  ]) as unknown as DataSet;
  const chain = chainOf(data, (path) => `assets/${path}`, "a.particle.json");
  expect([...chain.keys()]).toEqual(["a.particle.json", "b.particle.json"]);
});

test("the preview gets the curves the session has, wherever an effect names them", () => {
  const curve = [{ t: 0, v: 3 }];
  const data = new Map([["assets/a.curve.json", curve]]) as unknown as DataSet;
  const def = {
    max: 1,
    lifetime: 1,
    scale: { min: 1, curve: "a.curve.json" },
    color: "gone.gradient.json",
    onDeath: {
      effect: { max: 1, lifetime: 1, alpha: { min: 1, curve: "a.curve.json" } },
      count: 1,
    },
  } as const;
  expect(withCurves(data, (path) => `assets/${path}`, def)).toEqual({
    ...def,
    scale: { min: 1, curve },
    onDeath: { effect: { max: 1, lifetime: 1, alpha: { min: 1, curve } }, count: 1 },
  });
});

test("every starter effect passes effect file validation, stays cheap, and plays live particles", async () => {
  expect(PARTICLE_STARTERS.map((s) => s.id)).toEqual([
    "sparks",
    "smoke",
    "dust",
    "fire",
    "rain",
    "empty",
  ]);
  for (const { id, effect } of PARTICLE_STARTERS) {
    const file = `assets/particles/${id}.particle.json`;
    const parsed = parseData(particleKind, JSON.stringify(effect), file);
    expect(parsed).toBeDefined();
    expect(effect.textures).toBeUndefined();
    const needed = neededMax(effect);
    expect(effect.max).toBeGreaterThanOrEqual(needed);
    if (id !== "empty") expect(effect.max).toBeLessThanOrEqual(64);

    const scope = Scope.makeUnsafe();
    try {
      const app = buildTestApp(
        createApp({ maxEntities: 8 })
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(
            runtimeParticlesPlugin({
              platform: { fetchText: () => Effect.succeed(JSON.stringify(effect)) },
            }),
          ),
        scope,
      );
      const particles = app.get(Particles);
      await particles.replaceEffect(`particles/${id}.particle.json`, effect);
      const entity = app.world.spawn();
      addTransform(app.world, entity);
      app.world.add(entity, ParticleEmitter, {
        effect: particles.effects.file(`particles/${id}.particle.json`),
      });
      particles.play(entity, 0.25);
      app.frame(0);
      const alive = particles.views.reduce((sum, view) => sum + view.count, 0);
      expect(alive).toBeGreaterThan(0);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  }
});

test("changing a shared curve or gradient updates a running emitter in the open scene at once", async () => {
  const effectPath = "fx/live.particle.json";
  const curvePath = "fx/size.curve.json";
  const gradientPath = "fx/tint.gradient.json";
  const effect: ParticleEffectDef = {
    max: 16,
    lifetime: 2,
    rate: 10,
    prewarm: 0.5,
    scale: { min: 4, curve: curvePath },
    color: gradientPath,
  };
  const data = new Map<string, DataRoot>([
    [`assets/${effectPath}`, effect as unknown as DataRoot],
    [
      `assets/${curvePath}`,
      [
        { t: 0, v: 1 },
        { t: 1, v: 1 },
      ] as unknown as DataRoot,
    ],
    [`assets/${gradientPath}`, [{ t: 0, color: "#ff0000" }] as unknown as DataRoot],
  ]);

  const scope = Scope.makeUnsafe();
  try {
    const app = buildTestApp(
      createApp({ maxEntities: 8 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(runtimeParticlesPlugin({})),
      scope,
    );
    const particles = app.get(Particles);
    const fileOf = (path: string) => `assets/${path}`;
    const pathOf = (file: string) => (file.startsWith("assets/") ? file.slice(7) : null);

    await particles.replaceEffect(effectPath, withCurves(data, fileOf, effect));
    const entity = app.world.spawn();
    addTransform(app.world, entity);
    app.world.add(entity, ParticleEmitter, { effect: particles.effects.file(effectPath) });

    const sample = (): ParticleLook => {
      particles.play(entity, 0.05);
      app.frame(0);
      const view = particles.views[0]!;
      expect(view.count).toBeGreaterThan(0);
      const out: ParticleLook = {
        x: 0,
        y: 0,
        rotation: 0,
        scaleX: 0,
        scaleY: 0,
        color: 0,
        frame: 0,
      };
      particleLook(out, view, 0);
      return out;
    };

    const initial = sample();
    expect(initial.scaleX).toBeCloseTo(4, 2);
    // Packed RGBA (0xRRGGBBAA): >>> 8 extracts 0xRRGGBB.
    expect(initial.color >>> 8).toBe(0xff0000);

    // Change the shared curve -> scale triples without reopening the scene.
    data.set(`assets/${curvePath}`, [
      { t: 0, v: 3 },
      { t: 1, v: 3 },
    ] as unknown as DataRoot);
    expect(curvePath.endsWith(CURVE_SUFFIX)).toBe(true);
    for (const used of effectsUsingCurveOrGradient(data, pathOf, curvePath)) {
      await particles.replaceEffect(used.path, withCurves(data, fileOf, used.def));
    }
    const afterCurve = sample();
    expect(afterCurve.scaleX).toBeCloseTo(12, 2);

    // Change the shared gradient -> color turns blue (#0044ff) without reopening the scene.
    data.set(`assets/${gradientPath}`, [{ t: 0, color: "#0044ff" }] as unknown as DataRoot);
    expect(gradientPath.endsWith(GRADIENT_SUFFIX)).toBe(true);
    for (const used of effectsUsingCurveOrGradient(data, pathOf, gradientPath)) {
      await particles.replaceEffect(used.path, withCurves(data, fileOf, used.def));
    }
    const afterGradient = sample();
    expect(afterGradient.color >>> 8).toBe(0x0044ff);
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});
