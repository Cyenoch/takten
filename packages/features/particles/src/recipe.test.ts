import { describe, expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { createApp, type AnyPlugin } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { PlatformError } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { addTransform, transformPlugin } from "@takten/transform";
import { Deferred, Effect, Fiber } from "effect";

import {
  configuredParticles,
  defineEffect,
  eachSimParticle,
  emitEffect,
  extendEffect,
  ParticleEmitter,
  Particles,
  particlesPlugin,
  SimParticles,
  type CurveFile,
  type GradientFile,
  type ParticleEffectDef,
  type ParticleEffectOverrides,
  type ParticlesPluginOptions,
} from "./index";

const FIRE_PALETTE = [
  { t: 0, color: "#ffffff" },
  { t: 0.4, color: "#ffaa22" },
  { t: 1, color: "#ff440000" },
] as const;

const ICE_PALETTE = [
  { t: 0, color: "#ffffff" },
  { t: 1, color: "#33bbff00" },
] as const;

const FADE_CURVE = [
  { t: 0, v: 1 },
  { t: 1, v: 0 },
] as const;

const DOUBLE_BURST = [
  { at: 0, count: 6 },
  { at: 0.1, count: 4 },
] as const;

function createTestApp(options: ParticlesPluginOptions = {}, extra: readonly AnyPlugin[] = []) {
  const builder = createApp({ deterministic: true, rollback: true, maxEntities: 64, seed: 7 })
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(particlesPlugin(options));
  for (const plugin of extra) builder.use(plugin);
  return buildTestApp(builder);
}

test("build inspection reads the selected particle recipes before opening the app", () => {
  const effects = { sparks: { max: 2, lifetime: 1 } };
  const builder = createApp({
    defaultPlugins: [transformPlugin, assetsPlugin, particlesPlugin()],
  }).use(particlesPlugin({ effects }));
  expect(builder.checkCapabilities()).toBeUndefined();
  expect(configuredParticles(builder)?.effects).toEqual(effects);
  expect(configuredParticles(createApp())).toBeUndefined();
});

describe("defineEffect TS-as-Data authoring", () => {
  test("eagerly validates fields and rejects NaN, Infinity, negative counts, invalid ranges, and bad names", () => {
    expect(() => defineEffect("   ", { max: 4, lifetime: 1 })).toThrow(/non-empty string/);
    expect(() => defineEffect("bad", { max: 0, lifetime: 1 })).toThrow(
      /effect "bad" max: expected a number from 1 to 16384, got 0/,
    );
    expect(() => defineEffect("bad", { max: 4, lifetime: Number.NaN })).toThrow(
      /effect "bad" lifetime: expected a number/,
    );
    expect(() => defineEffect("bad", { max: 4, lifetime: [2, 1] })).toThrow(
      /effect "bad" lifetime: expected \[min, max\] with min <= max/,
    );
    expect(() => defineEffect("bad", { max: 4, lifetime: 1, speed: { min: 50, max: 10 } })).toThrow(
      /effect "bad" speed\.max: expected max >= min \(50\), got 10/,
    );
    expect(() =>
      defineEffect("bad", { max: 4, lifetime: 1, bursts: [{ at: 0, count: -3 }] }),
    ).toThrow(/effect "bad" bursts\[0\]\.count: expected a number from 1 to Infinity, got -3/);
    expect(() =>
      defineEffect("bad", { max: 4, lifetime: 1, bursts: [{ at: 0, count: 2, every: -0.5 }] }),
    ).toThrow(/effect "bad" bursts\[0\]\.every: expected a number from 0 to Infinity/);
    expect(() =>
      defineEffect("bad", { max: 4, lifetime: 1, zIndex: Number.POSITIVE_INFINITY }),
    ).toThrow(/effect "bad" zIndex: expected a number/);
    expect(() => defineEffect({ max: 4, lifetime: 1, spread: -0.1 })).toThrow(
      /effect spread: expected a number from 0 to Infinity/,
    );
    expect(() =>
      defineEffect({ max: 4, lifetime: 1, lift: { speed: [10, 5], gravity: 20 } }),
    ).toThrow(/effect lift\.speed: must be positive, finite and ordered/);
    expect(() =>
      defineEffect({ max: 4, lifetime: 1, unknownProp: 123 } as unknown as ParticleEffectDef),
    ).toThrow(/effect: unknown field "unknownProp"/);
    expect(() =>
      defineEffect({
        max: 4,
        lifetime: 1,
        scale: { min: 1, curve: "fx/fade.curve.json" as CurveFile },
      }),
    ).toThrow(/effect scale\.curve: curve files can be named only in effect files/);
    expect(() =>
      defineEffect({
        max: 4,
        lifetime: 1,
        color: "fx/fire.gradient.json" as GradientFile,
      }),
    ).toThrow(/effect color: gradient files can be named only in effect files/);

    const cyclic: Record<string, unknown> = { max: 4, lifetime: 1 };
    cyclic.onDeath = { effect: cyclic, count: 1 };
    expect(() => defineEffect("cyclic", cyclic as unknown as ParticleEffectDef)).toThrow(
      /onDeath\.effect cannot reference itself in a cycle/,
    );
  });

  test("preserves a deeply frozen inspectable source snapshot and excludes metadata from enumerable keys", () => {
    const raw = {
      max: 24,
      lifetime: [0.2, 0.5] as [number, number],
      loop: false,
      bursts: [{ at: 0, count: 12 }],
      scale: { min: 1, curve: [...FADE_CURVE] },
      color: [...FIRE_PALETTE],
      lift: { speed: 120, gravity: 400, bounce: 0.4 },
      zIndex: 3,
      rate: undefined,
    };

    const sparks = defineEffect("combat/sparks", raw);

    // Mutating caller input afterwards does not affect the recipe or its frozen source snapshot.
    raw.max = 999;
    raw.bursts[0]!.count = 999;
    raw.lift.bounce = 0.9;

    expect(sparks.name).toBe("combat/sparks");
    expect(sparks.max).toBe(24);
    expect(sparks.source).not.toBe(sparks);
    expect(sparks.source.max).toBe(24);
    expect(sparks.source.bursts).toEqual([{ at: 0, count: 12 }]);
    expect(sparks.source.lift).toEqual({ speed: 120, gravity: 400, bounce: 0.4 });
    expect(sparks.source.zIndex).toBe(3);

    expect(Object.isFrozen(sparks)).toBe(true);
    expect(Object.isFrozen(sparks.bursts)).toBe(true);
    expect(Object.isFrozen(sparks.source)).toBe(true);
    expect(Object.isFrozen(sparks.source.bursts)).toBe(true);
    expect(Object.isFrozen(sparks.source.bursts?.[0])).toBe(true);
    expect(Object.isFrozen(sparks.source.color)).toBe(true);
    expect(Object.isFrozen(sparks.source.lift)).toBe(true);

    expect(Object.keys(sparks)).toEqual(Object.keys(sparks.source));
    expect(Object.keys(sparks)).not.toContain("name");
    expect(Object.keys(sparks)).not.toContain("source");
    expect(Object.keys(sparks)).not.toContain("rate");
    expect(JSON.stringify(sparks)).toBe(JSON.stringify(sparks.source));
  });
});

describe("extendEffect recipe composition", () => {
  test("composes shared constants, nested overrides, and multi-step chains without mutating base recipes", () => {
    const base = defineEffect("base/fire", {
      max: 32,
      lifetime: [0.3, 0.6],
      loop: false,
      bursts: DOUBLE_BURST,
      speed: [80, 160],
      spread: Math.PI / 2,
      scale: { min: 1, curve: FADE_CURVE },
      color: FIRE_PALETTE,
      lift: { speed: 100, gravity: 350, bounce: 0.25 },
      collision: { walls: true, bounce: 0.5, friction: 0.1 },
      textures: ["spark.png"],
      blend: "add",
      zIndex: 2,
    });

    const icePreset: ParticleEffectOverrides = {
      color: ICE_PALETTE,
      lift: { bounce: 0.6 },
      collision: { bounce: 0.8 },
    };

    const ice = extendEffect("variant/ice", base, icePreset);
    const heavyIce = extendEffect(
      "variant/heavy-ice",
      ice,
      { max: 64, zIndex: 5 },
      {
        textureHandle: 7,
        lift: { bounce: undefined },
      },
    );

    // Base and intermediate recipes remain intact.
    expect(base.name).toBe("base/fire");
    expect(base.source.color).toEqual(FIRE_PALETTE);
    expect(base.source.lift).toEqual({ speed: 100, gravity: 350, bounce: 0.25 });
    expect(base.source.collision).toEqual({ walls: true, bounce: 0.5, friction: 0.1 });
    expect(base.source.textures).toEqual(["spark.png"]);

    expect(ice.name).toBe("variant/ice");
    expect(ice.source.max).toBe(32);
    expect(ice.source.color).toEqual(ICE_PALETTE);
    expect(ice.source.lift).toEqual({ speed: 100, gravity: 350, bounce: 0.6 });
    expect(ice.source.collision).toEqual({ walls: true, bounce: 0.8, friction: 0.1 });

    // Chained extension inherits ice overrides, replaces texture source cleanly, and removes cleared fields.
    expect(heavyIce.name).toBe("variant/heavy-ice");
    expect(heavyIce.source.max).toBe(64);
    expect(heavyIce.source.zIndex).toBe(5);
    expect(heavyIce.source.color).toEqual(ICE_PALETTE);
    expect(heavyIce.source.textures).toBeUndefined();
    expect(heavyIce.source.textureHandle).toBe(7);
    expect(heavyIce.source.lift).toEqual({ speed: 100, gravity: 350 });

    // Anonymous extension clears the base name and validates the merged output eagerly.
    const anon = extendEffect(base, { spread: Math.PI });
    expect(anon.name).toBeUndefined();
    expect(anon.source.spread).toBe(Math.PI);

    expect(() => extendEffect(base, { max: -1 })).toThrow(/effect max:/);
    expect(() =>
      extendEffect("bad-variant", base, { textures: ["a.png"], textureHandle: 5 }),
    ).toThrow(/effect "bad-variant" textureHandle: cannot be combined with textures/);
  });
});

describe("synchronous TS-as-Data registration and playback", () => {
  test("registers recipes via particlesPlugin({ effects }) and effects.register/handle without DataFiles", () => {
    const child = defineEffect("fx/smoke", {
      max: 8,
      lifetime: 0.2,
      loop: false,
      rate: 0,
      speed: 20,
    });
    // Reference child by name before child appears in the startup array.
    const parent = defineEffect("fx/pop", {
      max: 4,
      lifetime: 0.05,
      loop: false,
      bursts: [{ at: 0, count: 2 }],
      onDeath: { effect: "fx/smoke", count: 1 },
    });
    const simRing = defineEffect("fx/sim-ring", {
      max: 6,
      lifetime: 0.5,
      loop: false,
      bursts: [{ at: 0, count: 3 }],
      speed: 60,
      spread: Math.PI,
    });

    const app = createTestApp({ effects: [parent, child, simRing] });
    const { world } = app;
    const particles = app.get(Particles);
    const { effects } = particles;

    const popHandle = effects.handle("fx/pop");
    const smokeHandle = effects.handle("fx/smoke");
    const simHandle = effects.handle("fx/sim-ring");

    // Immediately loaded at step 0, idempotent re-register returns the same handle.
    expect(effects.register(parent)).toBe(popHandle);
    expect(effects.require(popHandle).max).toBe(4);
    expect(effects.require(smokeHandle).max).toBe(8);
    expect(app.get(Assets).nameOf(popHandle)).toBe("fx/pop");

    // Record-based startup registration and runtime effects.register(name, def) also work synchronously.
    const anon = defineEffect({
      max: 5,
      lifetime: 0.3,
      loop: false,
      bursts: [{ at: 0, count: 5 }],
    });
    const customHandle = effects.register("fx/custom", anon);
    expect(effects.handle("fx/custom")).toBe(customHandle);
    expect(effects.require(customHandle).max).toBe(5);

    const recordApp = createTestApp({ effects: { burst: anon } });
    expect(
      recordApp.get(Particles).effects.require(recordApp.get(Particles).effects.handle("burst"))
        .max,
    ).toBe(5);

    // Conflicting registration and unknown handle lookup fail explicitly.
    expect(() => effects.register("fx/custom", child)).toThrow(
      /effect "fx\/custom" is already registered with a different definition/,
    );
    expect(() => effects.handle("fx/missing")).toThrow(/effect "fx\/missing" is not registered/);

    // Play through emitEffect, ParticleEmitter, Particles.burst, and SimParticles without JSON files.
    const emitterEntity = world.spawn();
    addTransform(world, emitterEntity, { x: 10, y: 20 });
    world.add(emitterEntity, ParticleEmitter, { effect: smokeHandle });

    const simEntity = world.spawn();
    addTransform(world, simEntity, { x: 0, y: 0 });
    world.add(simEntity, SimParticles, { effect: simHandle });

    emitEffect(world, popHandle, { x: 50, y: 60, key: 1 });
    particles.burst(customHandle, { x: 80, y: 90, seed: 3 });

    app.step();
    let simCount = 0;
    eachSimParticle(world, simEntity, () => {
      simCount++;
    });
    expect(simCount).toBe(3);

    app.frame(1 / 60);
    expect(particles.views.reduce((sum, view) => sum + view.count, 0)).toBeGreaterThanOrEqual(10);

    // After parent particles expire, onDeath triggers the named TS child effect.
    app.frame(0.1);
    expect(
      particles.views.some(
        (view) => "effect" in view && view.effect === effects.require(smokeHandle),
      ),
    ).toBe(true);
  });

  test("deferred registration keeps the validated child definition and honors a replacement before first use", async () => {
    const child = { max: 1, lifetime: 1, speed: 20 };
    const parent = {
      max: 1,
      lifetime: 0.05,
      loop: false,
      bursts: [{ at: 0, count: 1 }],
      onDeath: { effect: child, count: 1 },
    };
    const app = createTestApp({ effects: { parent, replaced: parent } });
    const particles = app.get(Particles);
    child.speed = -1;
    await particles.replaceEffect("replaced", { max: 8, lifetime: 1 });
    const { effects } = particles;
    expect(effects.require(effects.handle("replaced")).max).toBe(8);
    const group = particles.control(effects.handle("parent"), [{}]);
    group.sample(0.1);
    app.frame(0);
    const view = particles.views.find((view) => view.count);
    expect(view && "columns" in view && view.columns.vx[0]).toBe(20);
  });

  test("only requested recipes load textures, and a parent waits for its named child", async () => {
    const PNG = new Uint8Array(33);
    PNG.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    new DataView(PNG.buffer).setUint32(16, 8);
    new DataView(PNG.buffer).setUint32(20, 8);

    const plain = defineEffect("fx/plain", { max: 1, lifetime: 1, textures: ["dust.png"] });
    const textured = defineEffect("fx/textured", {
      max: 4,
      lifetime: 0.4,
      loop: false,
      bursts: [{ at: 0, count: 2 }],
      onDeath: { effect: "fx/child", count: 1 },
    });
    const child = defineEffect("fx/child", {
      max: 1,
      lifetime: 1,
      textures: ["optional/spark.png"],
    });

    await runTest(
      Effect.gen(function* () {
        const image = yield* Deferred.make<Uint8Array<ArrayBuffer>, PlatformError>();
        const requested: string[] = [];
        let textFetched = false;
        const platform = {
          fetchBytes: (path: string) => {
            requested.push(path);
            return path === "dust.png" ? Effect.succeed(PNG) : Deferred.await(image);
          },
          fetchText: () => {
            textFetched = true;
            return Effect.fail(new PlatformError({ detail: "unexpected fetchText" }));
          },
          texturePath: (path: string) => path,
        };
        const app = createTestApp({ effects: [plain, textured, child], platform }, [
          headlessRender({ platform }),
        ]);
        const assets = app.get(Assets);
        const { effects } = app.get(Particles);
        yield* Effect.yieldNow;
        expect(requested).toEqual([]);
        yield* assets.whenLoaded([effects.register(plain)]);
        expect(requested).toEqual(["dust.png"]);
        const handle = effects.handle("fx/textured");

        expect(effects.require(handle).onDeath?.effect).toBe("fx/child");
        expect(textFetched).toBe(false);

        const waiting = yield* assets.whenLoaded([handle]).pipe(Effect.forkScoped);
        for (let i = 0; i < 4; i++) yield* Effect.yieldNow;
        expect(waiting.pollUnsafe()).toBeUndefined();
        expect(requested).toEqual(["dust.png", "optional/spark.png"]);

        yield* Deferred.succeed(image, PNG);
        yield* Fiber.join(waiting);
        expect(effects.require(effects.handle("fx/child")).textures).toEqual([
          "optional/spark.png",
        ]);
        expect(textFetched).toBe(false);
      }),
    );
  });
});
