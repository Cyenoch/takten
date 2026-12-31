import type { PublishedAssets } from "@takten/build/runtime";
import { Camera2D, Camera3D } from "@takten/camera";
import {
  Cutaway3D,
  Foliage3D,
  FoliageBender3D,
  Light3D,
  Model3D,
  Outline3D,
  Primitive3D,
  Surface3D,
  Terrain3D,
  TerrainSurface3D,
  VisibilityRange3D,
  setFoliageWind3D,
  windField3D,
} from "@takten/graphics3d";
import {
  FrameSubmissions,
  PostShader,
  RenderTarget2D,
  shaderHandle,
  surfaceHandle,
  targetTexture,
  type ShaderDef,
  type SurfaceProgram,
} from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect, Exit, Scope } from "effect";
import { check, shots } from "./report";
import { makeApp } from "./scene";
import { spatialFirstUse } from "./workChecks";

declare const TEST_GROUND: SurfaceProgram;
declare const TEST_BANDS: ShaderDef<Record<string, "float">>;
declare const TEST_UNLIT_SHUTTER: SurfaceProgram;
declare const TEST_VEIN: SurfaceProgram;

async function unseenMaterials(published: PublishedAssets, samples: 1 | 4, cold = false) {
  const s = await makeApp(128, 128, {
    published,
    graphics3D: true,
    antialias: samples === 4,
    aa: "off",
    deband: false,
  });
  const { assets, world, render } = s;
  const { spatial } = render;
  const scope = Scope.makeUnsafe();
  try {
    if (spatial.kind !== "rendered") throw new Error("missing spatial renderer");
    world.remove(s.camera, Camera2D);
    const before = world.snapshot();
    const common = {
      kind: "material",
      path: "grove.glb",
      scene: "Bank",
      slot: "material_4",
      revision: "bank-1",
      projection: "orthographic",
      samples,
      passes: ["color", "shadow", "pick"],
      alphaMode: "mask",
    } as const;
    const variants = [
      { ...common, id: "leaf", shading: "basic", texture: "white.png" },
      {
        ...common,
        id: "perforated",
        texture: "white.png",
        program: TEST_VEIN,
        uniforms: { gap: 0.1 },
      },
    ] as const;
    if (!cold && samples === 1) {
      const missing = await Effect.runPromise(
        render
          .prepare({
            variants: [
              { ...common, id: "bad-normal", program: TEST_UNLIT_SHUTTER, uniforms: { gap: 0.1 } },
            ],
          })
          .pipe(Effect.flip, Effect.scoped),
      );
      check(
        "an unseen slot rejects missing normal inputs with the asset, slot and program",
        missing._tag === "PreparationFailure" &&
          missing.subject === "bad-normal" &&
          ["grove.glb", "material_4", "unlit-shutter", "missing normal"].every((piece) =>
            missing.detail.includes(piece),
          ),
        missing.message,
      );
    }
    const progress: number[] = [];
    const qualify = () =>
      Effect.runPromise(
        render.prepare({ variants }, (value) => progress.push(value)).pipe(Scope.provide(scope)),
      );
    const started = performance.now();
    const lease = cold ? undefined : await qualify();
    if (lease) {
      const status = lease.inspect();
      const after = world.snapshot();
      check(
        samples +
          "x unseen material variants prepare before the first view without publishing a frame",
        status.kind === "ready" &&
          status.evidence.length === 2 &&
          status.evidence.every(
            (entry, i) =>
              entry.id === variants[i]!.id &&
              entry.samples === samples &&
              entry.material?.slot === common.slot &&
              entry.material.alphaMode === "mask",
          ) &&
          status.evidence[0]?.material?.shading === "basic" &&
          status.evidence[1]?.material?.programRevision === TEST_VEIN.sourceHash &&
          progress.join() === "0.5,1" &&
          !render.displayedViews.length &&
          before.length === after.length &&
          before.every((value, i) => value === after[i]),
        { progress, status, preparationMs: performance.now() - started },
      );
    }
    // Let the device reclaim idle sampler views before the first visible use.
    for (let frame = 0; frame < 3; frame++) s.app.frame(0);
    const eye = world.spawn();
    addTransform3D(world, eye, { x: 1.5, y: 1.5, z: 4 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 4 });
    const light = world.spawn();
    addTransform3D(world, light, { x: 1.5, y: 1.5, z: 4 });
    world.add(light, Light3D, {
      kind: "directional",
      castShadow: true,
      shadowCascades: 1,
      shadowSize: 6,
    });
    const plant = world.spawn();
    addTransform3D(world, plant);
    world.add(plant, Model3D, {
      source: assets.asset("model3d", common.path),
      scene: common.scene,
      castShadow: true,
      receiveShadow: true,
    });
    world.add(plant, Surface3D, {
      slot: common.slot,
      kind: "basic",
      alphaMode: common.alphaMode,
      texture: assets.texture("white.png"),
    });
    await Effect.runPromise(
      assets.whenLoaded([assets.asset("model3d", common.path), assets.texture("white.png")]),
    );
    const draw = async () => {
      let hit = false;
      const work = await spatialFirstUse(s, async () => {
        const view = render.displayedViews[0]!;
        if (view.kind !== "3d") throw new Error("missing prepared view");
        const selected = await spatial.pick(view, 96, 32);
        hit = selected.kind === "hit" && selected.entity === plant;
      });
      const pixel = (await s.pixels()).at(96, 32);
      return { ...work, pixel, hit };
    };
    const first = await draw();
    const repeated = await draw();
    world.set(plant, Surface3D, { shader: surfaceHandle(TEST_VEIN) });
    const writer = spatial.bindUniforms({ world: "game", entity: plant }, TEST_VEIN);
    writer.commit({ uniforms: { gap: 0.1 } });
    const second = await draw();
    const stable = await draw();
    const correct = (result: typeof first) =>
      result.hit &&
      result.samples === samples &&
      result.shadowTriangles === 6 &&
      result.pixel[0]! > 200 &&
      result.gpu !== undefined;
    const warm = (result: typeof first) =>
      correct(result) && result.programs === 0 && result.textures === 0;
    if (!lease) {
      check(
        "the cold control detects both material compilations and unretained pick programs",
        [first, repeated, second, stable].every(
          (sample) => correct(sample) && sample.programs! > sample.colorPrograms,
        ) &&
          first.colorPrograms > 0 &&
          second.colorPrograms > 0 &&
          first.textures > 0 &&
          repeated.colorPrograms === 0 &&
          stable.colorPrograms === 0,
        { first, repeated, second, stable },
      );
      return;
    }
    check(
      samples +
        "x first use of each prepared slot reuses its programs and resolves the displayed ID",
      [first, repeated, second, stable].every(warm) &&
        first.pixel[1]! > 200 &&
        second.pixel[1] === 0,
      { first, repeated, second, stable },
    );
    if (samples === 4) {
      await s.loseGpu();
      const renewed = await qualify();
      const recovered = await draw();
      check(
        "requalifying a lost device covers the first 4x masked draw, shadow and pick",
        lease.inspect().kind === "invalidated" &&
          renewed.inspect().kind === "ready" &&
          recovered.generation !== first.generation &&
          warm(recovered) &&
          recovered.pixel[1] === 0,
        recovered,
      );
      render.setQuality(render.quality === "high" ? "low" : "high");
      check(
        "a changed device profile retires a material proof",
        renewed.inspect().kind === "invalidated",
        renewed.inspect(),
      );
      return;
    }
    const unaffected = await Effect.runPromise(
      render
        .prepare({
          variants: [
            {
              id: "bare",
              revision: "bank-1",
              kind: "model",
              path: common.path,
              scene: common.scene,
              passes: ["color"],
            },
          ],
        })
        .pipe(Scope.provide(scope)),
    );
    const sheet = s.pixi.textureOf(assets.texture("white.png"))!;
    sheet.source.unload();
    const expired = lease.inspect();
    const reacquired = await qualify();
    const afterEviction = await draw();
    check(
      "a device eviction revokes only dependent proofs and renewed selection incurs no deferred work",
      expired.kind === "invalidated" &&
        expired.reason.includes("white.png") &&
        unaffected.inspect().kind === "ready" &&
        reacquired.inspect().kind === "ready" &&
        warm(afterEviction),
      { expired, afterEviction },
    );
    await Effect.runPromise(Scope.close(scope, Exit.void));
    check(
      "closing a material preparation revokes its evidence",
      reacquired.inspect().kind === "invalidated",
      reacquired.inspect().kind,
    );
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    s.dispose();
  }
}

async function firstSplitView(published: PublishedAssets, override: boolean) {
  const s = await makeApp(256, 128, { published, graphics3D: true, aa: "off", deband: false });
  const { world, render, assets } = s;
  const scope = Scope.makeUnsafe();
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("low");
    const prepare = () =>
      Effect.runPromise(
        render
          .prepare({
            variants: [
              {
                id: "bank",
                ...(override
                  ? ({
                      kind: "material",
                      slot: "material_4",
                      shading: "basic",
                      alphaMode: "mask",
                    } as const)
                  : ({ kind: "model" } as const)),
                revision: "1",
                path: "grove.glb",
                scene: "Bank",
                passes: ["color"],
                projection: "orthographic",
                samples: 1,
              },
            ],
          })
          .pipe(Scope.provide(scope)),
      );
    await prepare();
    for (const viewportX of [0, 0.5]) {
      const eye = world.spawn();
      addTransform3D(world, eye, { x: 1.5, y: 1.5, z: 4 });
      world.add(eye, Camera3D, {
        projection: "orthographic",
        height: 4,
        viewportX,
        viewportWidth: 0.5,
        clearColor: 0x224488,
      });
    }
    const plant = world.spawn();
    addTransform3D(world, plant);
    world.add(plant, Model3D, { source: assets.asset("model3d", "grove.glb"), scene: "Bank" });
    if (override)
      world.add(plant, Surface3D, { slot: "material_4", kind: "basic", alphaMode: "mask" });
    const draw = async () => {
      const sample = render.requestFrameDiagnostic(undefined, {});
      s.frame();
      const report = sample.consume()!;
      const pixel = (await s.pixels("display")).at(96, 32);
      return {
        programs: report.stats.programsCompiled,
        views: report.spatial!.views.map((v) => v.lighting!.cost.compilations),
        pixel,
      };
    };
    const first = await draw();
    await s.loseGpu();
    await prepare();
    const recovered = await draw();
    check(
      "one untextured " +
        (override ? "material" : "model") +
        " prepares split-view backgrounds and composites on both generations",
      [first, recovered].every(
        ({ programs, views, pixel }) =>
          programs === 0 &&
          views.length === 2 &&
          views.every((count) => count === 0) &&
          (override ? pixel[2]! > 245 : pixel[2]! < 10),
      ),
      { first, recovered },
    );
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    s.dispose();
  }
}

async function environmentWriters() {
  const s = await makeApp(128, 64, { graphics3D: true, aa: "off" });
  const { world, app, assets, render } = s;
  const { spatial } = render;
  try {
    if (spatial.kind !== "rendered") throw new Error("missing spatial renderer");
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const shader = shaderHandle(assets, TEST_BANDS);
    const camera = (x: number) => {
      const eye = world.spawn();
      addTransform3D(world, eye);
      world.add(eye, Camera3D, { viewportX: x, viewportWidth: 0.5 });
      world.add(eye, PostShader, { stage: "scene", shader });
      return spatial.bindUniforms({ world: "game", entity: eye }, TEST_BANDS);
    };
    const left = camera(0);
    const right = camera(0.5);
    const names = Object.keys(TEST_BANDS.uniforms);
    for (const name of names) {
      left.set(name, 0);
      right.set(name, 0);
    }
    left.commit();
    right.commit();
    await Effect.runPromise(assets.whenLoaded());
    const read = async () => {
      render.requestFrameDiagnostic();
      app.frame(0);
      const bytes = render.consumeFrameDiagnostic()!.stats.uploadBytes;
      const image = await s.pixels("display");
      return { left: image.at(32, 32), right: image.at(96, 32), bytes };
    };
    await read();
    for (let i = 1; i <= 10_000; i++) {
      for (let j = 0; j < names.length; j++) left.set(names[j]!, i / 10_000);
      left.commit();
    }
    const changed = await read();
    const baseline = await read();
    for (const name of names) left.set(name, 1);
    left.commit();
    left.commit();
    const idle = await read();
    check(
      "22 parameters update atomically on one camera and an idle commit adds zero upload bytes",
      names.length === 22 &&
        idle.bytes === baseline.bytes &&
        [changed, baseline, idle].every(
          ({ left, right }) =>
            left[0] === 255 && left[1] === 0 && right[0] === 0 && right[1] === 255,
        ),
      { changed, baseline, idle },
    );
  } finally {
    s.dispose();
  }
}

async function casterFade() {
  const s = await makeApp(128, 128, {
    graphics3D: "presentation",
    presentationEntities: 12,
    aa: "off",
  });
  const world = s.app.presentation;
  const { render } = s;
  const { spatial } = render;
  if (spatial.kind !== "rendered") throw new Error("missing 3D renderer");
  try {
    s.world.remove(s.camera, Camera2D);
    render.setQuality("medium");
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 4.25 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 4 });
    const sun = world.spawn();
    addTransform3D(world, sun, { z: 8 });
    world.add(sun, Light3D, {
      kind: "directional",
      intensity: Math.PI,
      castShadow: true,
      shadowCascades: 1,
      shadowSize: 9,
    });
    const floor = world.spawn();
    addTransform3D(world, floor, { scaleX: 4, scaleY: 4 });
    world.add(floor, Primitive3D, { kind: "plane", receiveShadow: true });
    const near = world.spawn();
    addTransform3D(world, near, { z: 2, scaleX: 2, scaleY: 2, scaleZ: 0.5 });
    world.add(near, Primitive3D, { castShadow: true });
    world.add(near, Surface3D, { kind: "basic", color: 0x00ff00 });
    world.add(near, VisibilityRange3D, { shadowOnly: true, shadowFar: 4, shadowFade: 2 });
    const rear = world.spawn();
    addTransform3D(world, rear, { x: -0.5, z: 1, scaleY: 2, scaleZ: 0.25 });
    world.add(rear, Primitive3D, { castShadow: true });
    world.add(rear, VisibilityRange3D, { shadowOnly: true });
    const sample = async (distance: number) => {
      addTransform3D(world, eye, { z: 2.25 + distance });
      const submitted = new FrameSubmissions(world);
      render.requestFrameDiagnostic(submitted, {});
      s.frame();
      const report = render.consumeFrameDiagnostic()!;
      const work = report.spatial!.views[0]!;
      const lighting = work.lighting!;
      const image = (await s.pixels()).all();
      let left = 0,
        right = 0;
      for (let y = 40; y < 88; y++) {
        for (let x = 8; x < 24; x++) {
          left += image[(y * 128 + 64 - x) * 4]!;
          right += image[(y * 128 + 64 + x) * 4]!;
        }
      }
      const view = render.displayedViews[0]!;
      if (view.kind !== "3d") throw new Error("missing caster view");
      const hit = await spatial.pick(view, 80, 64);
      return {
        left: left / 768,
        right: right / 768,
        casters: lighting.shadows[0]!.dynamicCasters,
        draws: lighting.cost.shadowDraws,
        triangles: lighting.cost.shadowTriangles,
        owner: hit.kind === "hit" ? hit.entity : hit.kind,
        viewDraws: work.draws,
        viewTriangles: work.triangles,
        color: Array.from(submitted.entities),
        timing: report.gpuMs ?? report.gpuUnavailable,
      };
    };
    const sweep: Awaited<ReturnType<typeof sample>>[] = [];
    for (const distance of [2, 2.5, 3, 3.5, 4, 5]) sweep.push(await sample(distance));
    check(
      "caster fade reveals the rear occluder and retires the nearer box at its cutoff",
      sweep[0]!.right < 10 &&
        sweep[4]!.right > 150 &&
        sweep[4]!.right === sweep[5]!.right &&
        sweep.every(
          (v, i) =>
            v.left < 10 &&
            v.owner === floor &&
            v.casters === (i < 4 ? 2 : 1) &&
            (!i || i > 4 || v.right > sweep[i - 1]!.right),
        ) &&
        sweep[4]!.triangles === 12 &&
        sweep[4]!.draws === 1,
      sweep,
    );
    world.setField(rear, Primitive3D, "castShadow", false);
    const empty = await sample(4);
    const cutoff = (await s.pixels()).all();
    world.setField(near, Primitive3D, "castShadow", false);
    s.frame();
    const disabled = (await s.pixels()).all();
    check(
      "a shadow-only box contributes zero submissions at its exact cutoff",
      empty.draws === 0 &&
        empty.triangles === 0 &&
        cutoff.every((value, i) => value === disabled[i]),
      empty,
    );
    world.setField(near, Primitive3D, "castShadow", true);
    world.setField(near, VisibilityRange3D, "shadowOnly", false);
    const solid = await sample(3);
    world.add(near, Cutaway3D, { group: 1, mode: "clip", feather: 0, shadow: "keep" });
    spatial.setCutaway(
      { world: "presentation", entity: eye, seat: 0 },
      { at: { x: 0, y: 0, z: 0 }, groups: 1, radiusPixels: 52, fadeSeconds: 0 },
    );
    const keep = await sample(3);
    world.setField(near, Cutaway3D, "shadow", "match");
    const match = await sample(3);
    check(
      "frame diagnostics distinguish caster submissions, visible surfaces and timing availability",
      sweep.every(
        (v) =>
          v.color.length === 1 &&
          v.color[0] === floor &&
          v.timing !== undefined &&
          v.viewDraws - v.draws! === empty.viewDraws &&
          v.viewTriangles! - v.triangles! === empty.viewTriangles,
      ) &&
        solid.color.length === 2 &&
        solid.color.includes(near) &&
        solid.color.includes(floor) &&
        solid.viewDraws === empty.viewDraws + 2 &&
        solid.viewTriangles === empty.viewTriangles! + 24,
      { sweep, empty, solid },
    );
    check(
      "a fading shadow leaves color and picking intact and obeys both cutaway policies",
      solid.owner === near &&
        solid.right === 0 &&
        keep.owner === floor &&
        match.owner === floor &&
        keep.right === sweep[2]!.right &&
        match.right === empty.right,
      { solid, keep, match },
    );
  } finally {
    s.dispose();
  }
}

export async function spatialLandscape() {
  await environmentWriters();
  await casterFade();
  const published: PublishedAssets = await (await fetch("/published.json")).json();
  await unseenMaterials(published, 1, true);
  await unseenMaterials(published, 1);
  await unseenMaterials(published, 4);
  await firstSplitView(published, false);
  await firstSplitView(published, true);
  const s = await makeApp(256, 256, {
    published,
    graphics3D: "presentation",
    presentationEntities: 16,
    aa: "off",
    terrain: { bed: { columns: 2, rows: 2, width: 4, depth: 4, heights: Array(9).fill(0) } },
    terrainMaterial: TEST_GROUND,
  });
  const { app, assets, render } = s;
  const world = app.presentation;
  const { spatial } = render;
  if (spatial.kind !== "rendered") throw new Error("missing 3D renderer");
  try {
    s.world.remove(s.camera, Camera2D);
    const camera = () => {
      const eye = world.spawn();
      addTransform3D(world, eye, { x: 1.5, y: 1.5, z: 4 });
      world.add(eye, Camera3D, { projection: "orthographic", height: 4, clearColor: 0 });
      return eye;
    };
    const eye = camera();
    const plant = world.spawn();
    const source = assets.asset("model3d", "grove.glb");
    const base = assets.asset("model3d", "grove.lod");
    const layers = assets.texture("ground.layers.png");
    const paint = assets.texture("white.png");
    addTransform3D(world, plant);
    world.add(plant, Model3D, { source, scene: "Bank" });
    world.add(plant, Surface3D, {
      slot: "material_4",
      kind: "basic",
      color: 0x00ff00,
      alphaMode: "mask",
    });
    world.add(plant, Foliage3D, { solidU: 0, solidV: 0, rootY: 9, sway: 0.5, bend: 0.7 });
    await Effect.runPromise(assets.whenLoaded());
    const frame = async (name: string) => {
      s.frame();
      const image = await s.pixels();
      shots["landscape-" + name] = image.png;
      return image.all();
    };
    const still = await frame("still");
    world.add(plant, VisibilityRange3D, {
      base,
      deviation: 0.0234375,
      tolerance: 2,
      transition: 0.5,
    });
    const band = await frame("transition");
    const count = (image: Uint8ClampedArray) =>
      image.filter((v, i) => i % 4 === 1 && v > 200).length;
    check(
      "complementary masks retain both complete 64px squares at half detail",
      count(still) === 8192 && band.every((v, i) => v === still[i]),
      [count(still), count(band)],
    );
    const sun = world.spawn();
    addTransform3D(world, sun, {
      x: -1.5,
      y: 1.5,
      z: 3,
      qy: -Math.sin(Math.PI / 8),
      qw: Math.cos(Math.PI / 8),
    });
    world.add(sun, Light3D, {
      kind: "directional",
      intensity: Math.PI,
      castShadow: true,
      shadowCascades: 1,
      shadowSize: 8,
    });
    world.setField(plant, Model3D, "castShadow", true);
    world.setField(plant, Surface3D, "side", "double");
    const receiver = world.spawn();
    addTransform3D(world, receiver, { x: 1.5, y: 1.5, z: -1, scaleX: 4, scaleY: 4 });
    world.add(receiver, Primitive3D, { kind: "plane", receiveShadow: true });
    const projection = async (tolerance: number, shadowTolerance: number) => {
      world.set(plant, VisibilityRange3D, { tolerance, shadowTolerance });
      render.requestFrameDiagnostic(undefined, {});
      s.frame();
      const view = render.consumeFrameDiagnostic()!.spatial!.views[0]!;
      const picture = render.displayedViews[0]!;
      if (picture.kind !== "3d") throw new Error("missing plant view");
      const hit = await spatial.pick(picture, 64, 192);
      const image = (await s.pixels()).all();
      return {
        image,
        work: {
          shadow: image[(192 * 256 + 128) * 4]!,
          lit: image[(192 * 256 + 192) * 4]!,
          color: view.selection!.levels[0]!.displayed,
          caster: view.selection!.shadowLevels[0]!.displayed,
          triangles: view.lighting!.cost.shadowTriangles,
          picked: hit.kind === "hit" ? hit.entity : hit.kind,
        },
      };
    };
    const cheapShadow = await projection(1, 16);
    const fineShadow = await projection(8, 0.5);
    const split = await projection(2, 16);
    const reference = await projection(1, 0.5);
    check(
      "light texels choose a single independent caster through both ends and the middle of a color transition",
      cheapShadow.work.color === source &&
        cheapShadow.work.caster === base &&
        fineShadow.work.color === base &&
        fineShadow.work.caster === source &&
        split.work.caster === base &&
        cheapShadow.work.triangles === split.work.triangles &&
        reference.work.shadow < 10 &&
        reference.work.lit > 150 &&
        cheapShadow.work.triangles! < fineShadow.work.triangles! &&
        fineShadow.work.triangles === 6 &&
        [cheapShadow, fineShadow, split].every(
          (v) =>
            v.work.picked === plant && v.image.every((value, i) => value === reference.image[i]),
        ),
      [cheapShadow.work, fineShadow.work, split.work, reference.work],
    );
    // At 45 degrees the shadow of this z=0 sheet lies exactly 64 pixels to its left.
    world.set(sun, Transform3D, { x: 4.5, qy: Math.sin(Math.PI / 8) });
    const edgeAt = (image: Uint8ClampedArray, y: number, shadow: boolean) => {
      for (let x = 0; x < 256; x++) {
        const i = 4 * (y * 256 + x);
        if (image[i]! < 75 && (shadow ? image[i + 1]! < 75 : image[i + 1]! > 200)) return x;
      }
      throw new Error("Missing projected vegetation at row " + y);
    };
    const calm = await frame("calm-shadow");
    setFoliageWind3D(app, windField3D(1, { x: 4, z: 0 }));
    const moving = await frame("wind-shadow");
    const edges = [48, 64, 80].map((y) => ({
      calm: edgeAt(calm, y, false),
      blade: edgeAt(moving, y, false),
      shade: edgeAt(moving, y, true),
    }));
    check(
      "a swaying blade keeps its light-space edge through the tip and stem",
      edges[0]!.blade > edges[0]!.calm + 4 &&
        edges.every(({ blade, shade }) => Math.abs(blade - shade - 64) <= 1),
      edges,
    );
    world.destroyImmediate(receiver);
    world.destroyImmediate(sun);
    world.setField(plant, Model3D, "castShadow", false);
    world.set(plant, VisibilityRange3D, { tolerance: 2, shadowTolerance: 0 });
    setFoliageWind3D(app, windField3D(1, { x: 4, z: 0 }));
    const wind = await frame("wind");
    const half = still.length / 2;
    check(
      "authored heights lift only the exposed sheet and ignore a conflicting local anchor",
      wind.subarray(half).every((v, i) => v === still[i + half]) &&
        wind.some((v, i) => v !== still[i]),
      [count(still), count(wind)],
    );
    const contact = world.spawn();
    addTransform3D(world, contact, { x: 1.9 });
    world.add(contact, FoliageBender3D, { radius: 2.25 });
    const held = camera();
    const texture = targetTexture(assets, "reed");
    world.add(held, RenderTarget2D, { texture, width: 256, height: 256, everyFrames: 0 });
    await Effect.runPromise(assets.whenLoaded([texture]));
    setFoliageWind3D(app, windField3D(2, { x: 0, z: 0 }));
    const bent = await frame("bent");
    // The right tip starts at x=224. Contact sweeps it across this pixel.
    const x = 235,
      y = 48;
    const rightEdge = (image: Uint8ClampedArray) => {
      for (let i = 255; i >= 0; i--) if (image[4 * (y * 256 + i) + 1]! > 200) return i;
      throw new Error("Missing reed tip");
    };
    world.setField(contact, Transform3D, "x", 7);
    const recovery = [rightEdge(bent)];
    for (const time of [2.08, 2.2, 2.45]) {
      setFoliageWind3D(app, windField3D(time, { x: 0, z: 0 }));
      s.frame();
      recovery.push(rightEdge((await s.pixels()).all()));
    }
    world.remove(contact, FoliageBender3D);
    setFoliageWind3D(app, windField3D(4, { x: 0, z: 0 }));
    const free = await frame("recovered");
    recovery.push(rightEdge(free));
    check(
      "a moving actor leaves a progressively recovering tip without a one-frame snap",
      recovery.every((x, i) => !i || x < recovery[i - 1]!) && recovery[4] === rightEdge(still),
      recovery,
    );
    check(
      "contact shifts the tip and lifting the actor restores the paint",
      bent[4 * (y * 256 + x) + 1]! > 200 && free.every((v, i) => v === still[i]),
      { x, y },
    );
    const frozen = render.displayedTarget(texture);
    const live = render.views[0];
    if (frozen?.kind !== "3d" || live?.kind !== "3d") throw new Error("missing plant views");
    const past = await spatial.pick(frozen, x, y);
    const now = await spatial.pick(live, x, y);
    check(
      "a held pick retains contact and detail while the live reed has sprung back",
      past.kind === "hit" && past.entity === plant && now.kind === "miss",
      [past.kind, now.kind, x, y],
    );
    world.destroyImmediate(held);
    world.add(plant, Outline3D, { color: 0xff0000, widthPixels: 3, part: "hedge" });
    const outlined = await frame("outlined");
    check(
      "the named outline follows both detail levels without interior seams",
      outlined[4 * (32 * 256 + 158)]! > 200 && count(outlined) === 8192,
      count(outlined),
    );
    world.destroyImmediate(plant);
    world.set(eye, Transform3D, { x: 0, y: 4, z: 0, qx: -Math.SQRT1_2, qw: Math.SQRT1_2 });
    const bed = world.spawn();
    addTransform3D(world, bed);
    world.add(bed, Terrain3D, { source: "bed" });
    world.add(bed, Surface3D, { texture: paint, color: 0x806040 });
    const light = world.spawn();
    addTransform3D(world, light);
    world.add(light, Light3D, { kind: "ambient", intensity: Math.PI });
    const painted = await frame("base");
    world.add(bed, TerrainSurface3D, { layers, tileSize: 1 });
    const covered = await frame("ground");
    const red = covered.filter((_, i) => i % 4 === 0);
    check(
      "empty brush weights select the first relief page and preserve the base color",
      red.every((v) => v > 105 && v < 148) && red.some((v, i) => v !== painted[4 * i]),
      [Math.min(...red), Math.max(...red), painted[0]],
    );
    world.remove(bed, TerrainSurface3D);
    const back = await frame("removed");
    check(
      "removing the finish restores the previous paint",
      back.every((v, i) => v === painted[i]),
      back[0],
    );
  } finally {
    s.dispose();
  }
}
