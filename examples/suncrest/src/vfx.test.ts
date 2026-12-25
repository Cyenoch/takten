import { expect, test } from "bun:test";
import { readVfx, visualEffectsPlugin } from "@takten/animation/vfx";
import { Assets, assetsPlugin, memoryPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { Headless, headlessPlatform } from "@takten/platform/headless";
import { effectLimits } from "@takten/render";
import {
  currentSceneContext,
  defineScene,
  enterScene,
  provideScenes,
  scenesPlugin,
} from "@takten/scene/runtime";
import { Effect } from "effect";
import { VisualEffects } from "@takten/animation/vfx";
test("critical memory pressure keeps idle effects playable until leaving the scene", () =>
  runTest(
    Effect.gen(function* () {
      const platform = yield* Headless;
      const app = yield* buildApp(
        createApp()
          .use(scenesPlugin)
          .use(assetsPlugin)
          .use(memoryPlugin(platform.lifecycle))
          .use(
            visualEffectsPlugin({
              platform,
              spatial: () => ({
                quality: "high",
                captureModels: () => () => true,
                sampleAnchor: () => undefined,
                validate() {},
                validateLayer() {},
                create: () => undefined,
              }),
            }),
          ),
      );
      const assets = app.get(Assets);
      // Headless rendering normally keeps every texture and model resident.
      for (const kind of ["texture", "model3d"])
        assets.setLoader(kind, { load: platform.fetchBytes, unload() {}, inUse: () => false });
      const valley = defineScene({ id: "valley" });
      const menu = defineScene({ id: "menu" });
      provideScenes(app, [valley, menu]);
      enterScene(app, valley);
      const fx = app.get(VisualEffects);
      const blast = assets.asset("vfx", "frag-blast.vfx.json");
      const crack = assets.asset("vfx", "shield-crack.vfx.json");
      currentSceneContext(app)!.onCleanup(assets.retain([blast, crack]));
      const fracture = assets.texture("fx/fracture.png");
      const flare = assets.texture("flare.png");
      const unrelated = assets.texture("contact.png");
      yield* assets.whenLoaded();
      app.frame(0);
      app.frame(0);
      platform.pressMemory("critical");
      expect(assets.status(unrelated).state).toBe("released");
      const at = { x: 0, y: 0, z: 0, seed: 42 };
      fx.play(blast, at);
      fx.play(crack, at);
      enterScene(app, menu);
      app.frame(0);
      app.frame(0);
      expect(assets.status(fracture).state).toBe("released");
      expect(assets.status(flare).state).toBe("released");
      enterScene(app, valley);
      currentSceneContext(app)!.onCleanup(assets.retain([blast, crack]));
      yield* assets.whenLoaded();
      fx.play(blast, at);
      fx.play(crack, at);
    }),
    headlessPlatform({
      readFile: (file) => Bun.file(import.meta.dir + "/../assets/" + file).bytes(),
    }),
  ));

test("blast and shield compositions fit together inside mobile low-tier drawable limits", async () => {
  const blast = readVfx(
    await Bun.file(import.meta.dir + "/../assets/frag-blast.vfx.json").json(),
    "frag-blast.vfx.json",
  );
  const shield = readVfx(
    await Bun.file(import.meta.dir + "/../assets/shield-crack.vfx.json").json(),
    "shield-crack.vfx.json",
  );
  const copies = (doc: ReturnType<typeof readVfx>) =>
    doc.layers.reduce((sum, layer) => sum + (layer.placement?.count ?? 1), 0);
  expect(copies(blast) + copies(shield)).toBeLessThanOrEqual(effectLimits.low.drawables);
  const embers = blast.layers.find((layer) => layer.id === "frag-blast");
  const heights = Object.values(embers?.keys?.y ?? {}).map((stop) =>
    typeof stop === "object" ? Number(stop.value) : Number(stop),
  );
  expect(Math.min(...heights)).toBeGreaterThanOrEqual(0);
});

test("highlands skybox, atmosphere rig, weather shader, ring shader and new combat VFX meet mobile limits and contracts", async () => {
  const { imageSize } = await import("@takten/assets");
  const { Camera3D, cameraPlugin } = await import("@takten/camera");
  const { Environment3D, Fog3D, Light3D, Sky3D, graphics3D } = await import("@takten/graphics3d");
  const { Bloom, ColorAdjust, PostShader, Tonemap, headlessRender } =
    await import("@takten/render");
  const { spritePlugin } = await import("@takten/sprite");
  const { addTransform3D, transformPlugin } = await import("@takten/transform");
  const { RING_SHADER } = await import("@project/shaders.gen");
  const { HIGHLANDS_ATMOSPHERE, installAtmosphere } = await import("./royale/atmosphere");
  const { highlandAtmosphere, valleyWeather } = await import("./weather");
  const { models } = await import("./models");

  // 1. Validate sky-highlands.png dimensions & format
  const skyBytes = await Bun.file(import.meta.dir + "/../assets/sky-highlands.png").bytes();
  const size = imageSize(skyBytes);
  expect(size).toEqual({ width: 1024, height: 512 });

  // 2. Validate every .vfx.json asset fits inside low-tier drawable limits
  const vfxFiles = [
    "muzzle-flash.vfx.json",
    "earth-impact.vfx.json",
    "water-splash.vfx.json",
    "metal-spark.vfx.json",
    "wind-motes.vfx.json",
    "frag-blast.vfx.json",
    "thermite-burn.vfx.json",
    "cryo-blast.vfx.json",
    "shield-crack.vfx.json",
    "headshot.vfx.json",
    "evo-up.vfx.json",
    "knock.vfx.json",
    "revive.vfx.json",
    "respawn.vfx.json",
  ];
  const counts = new Map<string, number>();
  for (const file of vfxFiles) {
    const doc = readVfx(await Bun.file(import.meta.dir + "/../assets/" + file).json(), file);
    const copies = doc.layers.reduce((sum, layer) => sum + (layer.placement?.count ?? 1), 0);
    expect(copies, file).toBeLessThanOrEqual(effectLimits.low.drawables);
    counts.set(file, copies);
  }
  expect(
    (counts.get("muzzle-flash.vfx.json") ?? 0) +
      (counts.get("earth-impact.vfx.json") ?? 0) +
      (counts.get("water-splash.vfx.json") ?? 0) +
      (counts.get("metal-spark.vfx.json") ?? 0) +
      (counts.get("wind-motes.vfx.json") ?? 0),
  ).toBeLessThanOrEqual(effectLimits.low.drawables);

  // 3. Validate RING_SHADER precision highp float + depth/normal reads
  expect(RING_SHADER.fragment.startsWith("precision highp float;")).toBe(true);
  expect(RING_SHADER.spatial).toMatchObject({ depth: true, normal: true });
  expect(RING_SHADER.wgsl).toContain("hexEdge");

  // 4. Validate installAtmosphere + valleyWeather in headless app
  await runTest(
    Effect.gen(function* () {
      const platform = yield* Headless;
      const app = yield* buildApp(
        createApp({ presentationEntities: 64 })
          .use(scenesPlugin)
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(spritePlugin)
          .use(cameraPlugin)
          .use(graphics3D({ storage: "presentation" }))
          .use(headlessRender({ platform })),
      );
      const valley = defineScene({ id: "atmosphere-check" });
      provideScenes(app, [valley]);
      enterScene(app, valley);
      const ctx = currentSceneContext(app)!;
      const view = models(app, ctx);
      const cam = view.node({});
      view.world.add(cam, Camera3D, { projection: "perspective", fovY: 1.05 });

      const rig = installAtmosphere(view.world, cam, {}, { assets: view.assets });
      expect(rig.skyTexture).toBeGreaterThan(0);
      const sky = view.world.get(cam, Sky3D);
      expect(sky.image).toBe(rig.skyTexture);
      expect(sky.intensity).toBeCloseTo(HIGHLANDS_ATMOSPHERE.skyIntensity, 5);
      const env = view.world.get(cam, Environment3D);
      expect(env.image).toBe(rig.skyTexture);
      expect(env.intensity).toBeCloseTo(0.88, 5);
      expect(env.exposure).toBeCloseTo(1.04, 5);
      expect(env.toneMapping).toBe("neutral");
      expect(env.shadows).toBe(true);
      const bloom = view.world.get(cam, Bloom);
      expect(bloom.threshold).toBeCloseTo(1.32, 5);
      expect(bloom.knee).toBeCloseTo(0.35, 5);
      expect(bloom.intensity).toBeCloseTo(0.28, 5);
      expect(bloom.spread).toBeCloseTo(0.62, 5);
      expect(bloom.tint).toBe(0xfff2dc);
      const grade = view.world.get(cam, ColorAdjust);
      expect(grade.tonemap).toBe(Tonemap.AgX);
      expect(grade.exposure).toBeCloseTo(0.04, 5);
      expect(grade.contrast).toBeCloseTo(1.08, 5);
      expect(grade.saturation).toBeCloseTo(1.08, 5);
      const fog = view.world.get(cam, Fog3D);
      expect(fog.mode).toBe("combined");
      expect(fog.color).toBe(0xc9d8e2);
      expect(fog.density).toBeCloseTo(0.0036, 5);
      expect(fog.start).toBeCloseTo(34, 5);
      expect(fog.baseY).toBeCloseTo(-4, 5);
      expect(fog.falloff).toBeCloseTo(0.045, 5);
      const sun = view.world.get(rig.sun, Light3D);
      expect(sun.kind).toBe("directional");
      expect(sun.color).toBe(0xffe7c2);
      expect(sun.intensity).toBeCloseTo(2.35, 5);
      expect(sun.shadowSize).toBeCloseTo(40, 5);
      expect(sun.shadowBias).toBeCloseTo(-0.0003, 5);
      expect(sun.shadowNormalBias).toBeCloseTo(0.035, 5);
      const hemi = view.world.get(rig.hemisphere, Light3D);
      expect(hemi.kind).toBe("hemisphere");
      expect(hemi.color).toBe(0xb9dcff);
      expect(hemi.groundColor).toBe(0x6b5d4c);
      expect(hemi.intensity).toBeCloseTo(0.65, 5);

      rig.update({ focusX: 10, focusY: 2, focusZ: -15, clearance: 152, shadowStrength: 1 });
      expect(view.world.getField(rig.sun, Light3D, "shadowSize")).toBeCloseTo(110, 4);

      const updateWeather = valleyWeather(view, cam);
      expect(view.world.has(cam, PostShader)).toBe(true);
      expect(highlandAtmosphere.wgsl).toContain("windWisps");
      updateWeather(120, 0.5, 0.8);
      addTransform3D(view.world, view.node({}), {});
      rig.dispose();

      // Verify authored particle textures (256x256) and all 13 .vfx.json compositions
      const smokeBytes = yield* Effect.promise(() =>
        Bun.file(import.meta.dir + "/../assets/smoke.png").bytes(),
      );
      const sparkBytes = yield* Effect.promise(() =>
        Bun.file(import.meta.dir + "/../assets/spark.png").bytes(),
      );
      expect(imageSize(smokeBytes)).toEqual({ width: 256, height: 256 });
      expect(imageSize(sparkBytes)).toEqual({ width: 256, height: 256 });
      const vfxNames = [
        "muzzle-flash",
        "earth-impact",
        "water-splash",
        "metal-spark",
        "frag-blast",
        "thermite-burn",
        "cryo-blast",
        "shield-crack",
        "headshot",
        "evo-up",
        "knock",
        "revive",
        "respawn",
      ];
      for (const name of vfxNames) {
        const raw = yield* Effect.promise(() =>
          Bun.file(import.meta.dir + `/../assets/${name}.vfx.json`).json(),
        );
        const doc = readVfx(raw, `${name}.vfx.json`);
        const total = doc.layers.reduce((sum, layer) => sum + (layer.placement?.count ?? 1), 0);
        expect(total).toBeLessThanOrEqual(effectLimits.low.drawables);
      }
    }),
    headlessPlatform({
      readFile: (file) => Bun.file(import.meta.dir + "/../assets/" + file).bytes(),
    }),
  );
});

test("native @takten/particles programs compile, bind via bindParticles3D, and simulate casings, flashes, motes, and bursts", async () => {
  const { cameraPlugin } = await import("@takten/camera");
  const { particlesPlugin } = await import("@takten/particles");
  const { spritePlugin } = await import("@takten/sprite");
  const { transformPlugin } = await import("@takten/transform");
  const { graphics3D, particleBindings3D } = await import("@takten/graphics3d");
  const { headlessRender } = await import("@takten/render");
  const { createCombatParticleRig, createAmbientWindRig, createBeaconMotesRig } =
    await import("./royale/vfxPrograms");
  type Physics3DApi = import("@takten/physics3d").Physics3DApi;

  await runTest(
    Effect.gen(function* () {
      const platform = yield* Headless;
      const app = yield* buildApp(
        createApp({ presentationEntities: 512 })
          .use(transformPlugin)
          .use(scenesPlugin)
          .use(assetsPlugin)
          .use(spritePlugin)
          .use(cameraPlugin)
          .use(graphics3D({ storage: "presentation" }))
          .use(particlesPlugin({ platform }))
          .use(headlessRender({ platform })),
      );
      const assets = app.get(Assets);
      const testScene = defineScene({ id: "vfx-programs" });
      provideScenes(app, [testScene]);
      enterScene(app, testScene);

      const mockPhysics = { rayFirst: () => false } as unknown as Physics3DApi;
      const combat = createCombatParticleRig(app, mockPhysics, () => 0);
      const wind = createAmbientWindRig(app);
      const beacon = createBeaconMotesRig(app);
      yield* assets.whenLoaded();

      const bindings = [...particleBindings3D(app)].map((b) =>
        "particles" in b ? `${b.kind}:${b.particles.emitter}` : b.kind,
      );
      expect(bindings).toContain("mesh:shell-casings");
      expect(bindings).toContain("light:flash-lights");
      expect(bindings).toContain("billboard:muzzle-embers");
      expect(bindings).toContain("billboard:earth-burst");
      expect(bindings).toContain("billboard:water-burst");
      expect(bindings).toContain("billboard:spark-burst");
      expect(bindings).toContain("billboard:wind-motes");
      expect(bindings).toContain("billboard:beacon-motes");

      combat.emitCasing({ x: 1, y: 1.5, z: -2 }, { x: 1.4, y: 2.1, z: -0.5 });
      combat.emitFlashLight({ x: 1, y: 1.5, z: -2 }, 3.4, 7.5, 0xffb84d);
      combat.emitMuzzleEmbers({ x: 1, y: 1.5, z: -2 }, { x: 0, y: 0, z: -1 });
      combat.emitImpact("earth", { x: 2, y: 0, z: -8 });
      wind.sample({ x: 0, y: 1, z: 0 }, 1 / 60);
      beacon.emit({ x: 5, y: 0.4, z: 5 }, 0xffd570);

      app.frame(1 / 60);
      combat.advance(1 / 60);
      wind.sample({ x: 0, y: 1, z: 0 }, 1 / 60);
      beacon.advance(1 / 60);
      app.frame(1 / 60);

      const casingBatch = [...particleBindings3D(app)].find(
        (b) => b.kind === "mesh" && b.particles.emitter === "shell-casings",
      );
      const lightBatch = [...particleBindings3D(app)].find(
        (b) => b.kind === "light" && b.particles.emitter === "flash-lights",
      );
      if (casingBatch?.kind !== "mesh" || lightBatch?.kind !== "light") {
        throw Error("Missing particle bindings");
      }
      expect(casingBatch.particles.count).toBeGreaterThanOrEqual(1);
      expect(lightBatch.particles.count).toBeGreaterThanOrEqual(1);

      combat.dispose();
      wind.dispose();
      beacon.dispose();
    }),
    headlessPlatform({
      readFile: (file) => Bun.file(import.meta.dir + "/../assets/" + file).bytes(),
    }),
  );
});
