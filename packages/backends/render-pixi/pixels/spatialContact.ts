import { Camera2D, Camera3D } from "@takten/camera";
import {
  Cutaway3D,
  Environment3D,
  Interior3D,
  Light3D,
  Primitive3D,
  Surface3D,
} from "@takten/graphics3d";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { Mesh, MeshBasicMaterial, PlaneGeometry } from "three";
import type { PixiRender } from "../src";
import { check, close, shots } from "./report";
import { makeApp } from "./scene";

const width = 257;
const height = 193;

export async function spatialContact() {
  let enabled = true;
  const s = await makeApp(width, height, {
    graphics3D: true,
    presentationEntities: 4,
    aa: "auto",
    contactShadows: () => (enabled ? { maxDistance: 0.5, thickness: 0.09 } : false),
  });
  const { world, app, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 3 });
    world.add(eye, Camera3D, {
      projection: "orthographic",
      height: height / 50,
      near: 0.1,
      far: 120,
    });
    world.add(eye, Environment3D, { aoStrength: 1, toneMapping: "linear" });
    const sun = world.spawn();
    addTransform3D(world, sun, { qy: -Math.sin(Math.PI / 8), qw: Math.cos(Math.PI / 8), z: 5 });
    world.add(sun, Light3D, {
      kind: "directional",
      intensity: 2,
      castShadow: true,
      shadowCascades: 1,
      shadowSize: 6,
      shadowNormalBias: 0.4,
      shadowFar: 30,
    });
    const ambient = world.spawn();
    addTransform3D(world, ambient);
    world.add(ambient, Light3D, { kind: "ambient", intensity: 0.8 });
    const floor = world.spawn();
    addTransform3D(world, floor, { scaleX: 4.8, scaleY: 3.6 });
    world.add(floor, Primitive3D, { kind: "plane", receiveShadow: true });
    world.add(floor, Surface3D, { color: 0xb0b0b0, roughness: 1 });
    const prop = world.spawn();
    addTransform3D(world, prop, { x: -0.2, z: 0.1, scaleX: 0.4, scaleY: 0.8, scaleZ: 0.2 });
    world.add(prop, Primitive3D, { kind: "box", castShadow: true });
    world.add(prop, Surface3D, { kind: "standard", color: 0x404040 });
    s.sprite("white", 10, 8, 10, 4, 3);
    await Effect.runPromise(s.assets.whenLoaded());
    render.setQuality("high");
    const gpu = s.devices.at(-1);
    if (gpu) {
      const compile = gpu.createRenderPipelineAsync;
      const sync = gpu.createRenderPipeline;
      let prepared = 0;
      let blocking = 0;
      const hdrGeometry = (descriptor: GPURenderPipelineDescriptor) =>
        descriptor.depthStencil &&
        Array.from(descriptor.fragment?.targets ?? [])[0]?.format === "rgba16float";
      gpu.createRenderPipelineAsync = (descriptor) => {
        if (hdrGeometry(descriptor)) prepared++;
        return compile.call(gpu, descriptor);
      };
      gpu.createRenderPipeline = (descriptor) => {
        if (hdrGeometry(descriptor)) blocking++;
        return sync.call(gpu, descriptor);
      };
      try {
        await Effect.runPromise(render.prepare("startup"));
      } finally {
        gpu.createRenderPipelineAsync = compile;
        gpu.createRenderPipeline = sync;
      }
      check(
        "the HDR draw reuses its asynchronously prepared geometry pipelines",
        prepared > 0 && blocking === 0,
        { prepared, blocking },
      );
    } else await Effect.runPromise(render.prepare("startup"));
    async function sample(name: string) {
      render.requestFrameDiagnostic();
      app.frame(0);
      const d = render.consumeFrameDiagnostic()!;
      const image = await s.pixels();
      shots["contact-" + name] = image.png;
      const values = Array.from({ length: 16 }, (_, i) => image.at(129 + i, 96)[0]!);
      const view = d.resources!.views[0]!;
      return {
        values,
        near: image.at(132, 96),
        background: image.at(1, 1),
        ui: image.at(10, 8),
        far: image.at(196, 96),
        bytes: view.intermediateBytes,
        depth: view.depthBytes!,
        programs: d.stats.programsCompiled,
        draws: view.draws,
        passes: view.passes,
      };
    }
    const all = await sample("combined");
    world.set(eye, Environment3D, { aoStrength: 0 });
    const on = await sample("on");
    enabled = false;
    const off = await sample("off");
    check(
      "a biased sun still grounds the side of a small caster",
      on.values[3]! + 20 < off.values[3]! && on.far.join() === off.far.join(),
      { on, off },
    );
    check(
      "one prepared full-resolution geometry target and a visibility mask",
      all.programs === 0 &&
        on.depth - off.depth === width * height * 4 &&
        on.bytes - off.bytes === width * height * 10,
      { on, off },
    );

    world.set(prop, Primitive3D, { castShadow: false });
    enabled = true;
    const nonCaster = await sample("non-caster");
    world.set(prop, Primitive3D, { castShadow: true });
    world.set(floor, Primitive3D, { receiveShadow: false });
    const nonReceiver = await sample("non-receiver");
    world.set(floor, Primitive3D, { receiveShadow: true });
    world.set(prop, Surface3D, { alphaMode: "mask", opacity: 0.1 });
    const hole = await sample("mask");
    world.set(prop, Surface3D, { alphaMode: "blend", opacity: 0.72 });
    const blend = await sample("transparent");
    world.set(prop, Surface3D, { alphaMode: "opaque", opacity: 1 });
    check(
      "only covered shadow casters occlude receivers",
      [nonCaster, nonReceiver, hole, blend].every((sample) => sample.values[3] === off.values[3]),
      { nonCaster, nonReceiver, hole, blend, off },
    );

    const spatial = render.spatial;
    if (spatial.kind !== "rendered") throw new Error("Expected a spatial renderer");
    world.add(prop, Cutaway3D, { mode: "clip", feather: 0 });
    const target = { world: "game" as const, entity: eye, seat: 0 };
    spatial.setCutaway(target, {
      at: { x: -0.2, y: 0, z: -0.2 },
      radiusPixels: 40,
      groups: 1,
      fadeSeconds: 0,
    });
    const cut = await sample("cut");
    spatial.setCutaway(target);
    world.remove(prop, Cutaway3D);
    const intact = await sample("intact");
    check(
      "the shared depth follows a moving cutaway",
      cut.near.join() === off.near.join() && intact.near.join() === on.near.join(),
      { cut, intact },
    );

    const fill = world.spawn();
    addTransform3D(world, fill, { qy: -Math.sin(Math.PI / 8), qw: Math.cos(Math.PI / 8), z: 5 });
    world.set(sun, Light3D, { color: 0xff0000 });
    world.add(fill, Light3D, {
      kind: "directional",
      color: 0x0000ff,
      priority: 1,
      intensity: 2,
      castShadow: true,
      shadowCascades: 1,
      shadowSize: 6,
      shadowNormalBias: 0.4,
      shadowFar: 30,
    });
    const blue = await sample("blue");
    world.set(sun, Light3D, { priority: 2 });
    const red = await sample("red");
    check(
      "contact follows only the chosen directional light across a priority change",
      red.near[0]! + 30 < blue.near[0]! &&
        blue.near[2]! + 30 < red.near[2]! &&
        red.far.join() === blue.far.join(),
      { red, blue },
    );
    world.remove(fill, Light3D);
    world.set(sun, Light3D, { color: 0xffffff });
    world.set(sun, Light3D, { intensity: 0, castShadow: false });
    const open = await sample("ambient");
    world.set(eye, Environment3D, { aoStrength: 1 });
    const occluded = await sample("ambient-ao");
    const repeat = await sample("repeated");
    const half = Math.ceil(width / 2) * Math.ceil(height / 2);
    const bentBytes = width * height * 2 + half * 8;
    check(
      "GTAO grounds ambient light at a crease without darkening the open plane",
      occluded.values[2]! + 4 < open.values[2]! && occluded.far.join() === open.far.join(),
      { open, occluded },
    );
    check(
      "GTAO packs the bent direction and visibility together in both half-res passes and the shared mask",
      occluded.bytes - on.bytes === bentBytes &&
        occluded.depth === on.depth &&
        repeat.programs === 0 &&
        all.depth === on.depth &&
        all.bytes === occluded.bytes &&
        all.draws === on.draws + 2,
      { all, on, occluded, repeat },
    );
    world.set(sun, Light3D, { intensity: 2 });
    world.set(ambient, Light3D, { intensity: 0 });
    const direct = await sample("direct-ao");
    world.set(eye, Environment3D, { aoStrength: 0 });
    const pure = await sample("direct");
    check("GTAO leaves primary radiance alone", direct.values.join() === pure.values.join(), {
      direct,
      pure,
    });
    world.set(ambient, Light3D, { intensity: 0.8 });
    world.set(sun, Light3D, { castShadow: true });
    enabled = true;
    render.setQuality("medium");
    const medium = await sample("medium");
    world.set(eye, Environment3D, { aoStrength: 1 });
    const mediumBoth = await sample("medium-ao");
    render.setQuality("low");
    const low = await sample("low");
    world.set(eye, Environment3D, { aoStrength: 0 });
    enabled = false;
    const base = await sample("base");
    check(
      "medium retains both effects and low spends nothing on either",
      medium.values[3]! + 20 < off.values[3]! &&
        mediumBoth.bytes - medium.bytes === bentBytes &&
        base.bytes === low.bytes &&
        base.draws === low.draws &&
        base.passes === low.passes &&
        base.values.join() === low.values.join(),
      { medium, mediumBoth, base, low },
    );
    render.setQuality("high");
    enabled = true;
    world.set(sun, Light3D, { castShadow: false });
    const shadowless = await sample("no-map");
    world.set(eye, Environment3D, { aoStrength: 1 });
    world.set(sun, Light3D, { intensity: 0 });
    const noSun = await sample("no-sun");
    check(
      "GTAO is independent of directional shadow availability",
      shadowless.bytes === off.bytes &&
        shadowless.values.join() === off.values.join() &&
        noSun.bytes === all.bytes &&
        noSun.values.join() === occluded.values.join(),
      { shadowless, noSun },
    );

    world.set(floor, Surface3D, { color: 0xffffff });
    const white = await sample("white-corner");
    world.set(floor, Surface3D, { color: 0x404040 });
    const dark = await sample("dark-corner");
    const retained = (sample: typeof white) => sample.near[0]! / sample.far[0]!;
    check(
      "multi-bounce retains more of a white corner's open-plane luminance than a dark corner's",
      retained(white) > retained(dark) + 0.06 && white.near[0]! < white.far[0]!,
      { white: retained(white), dark: retained(dark) },
    );
    world.set(floor, Surface3D, { color: 0xb0b0b0 });
    const sky = s.assets.texture("white");
    const redSky = s.assets.texture("odd");
    await Effect.runPromise(s.assets.whenLoaded());
    world.set(eye, Environment3D, { image: sky, aoStrength: 0 });
    world.set(floor, Surface3D, { kind: "physical", metalness: 1, roughness: 0.5 });
    const metal = await sample("metal");
    world.set(eye, Environment3D, { aoStrength: 1 });
    const metalAO = await sample("metal-ao");
    check(
      "metal reflects less indirect light at the contact without an open-face halo",
      metalAO.near[0]! + 4 < metal.near[0]! && metalAO.far.join() === metal.far.join(),
      { metalAO, metal },
    );
    world.set(ambient, Light3D, { intensity: 0 });
    world.set(eye, Environment3D, { image: redSky });
    const tintedSky = await sample("bent-red-sky");
    world.set(eye, Environment3D, { image: sky });
    const restoredSky = await sample("bent-white-sky");
    check(
      "a shared bent-normal material uses the current environment after a panorama change",
      tintedSky.far[0]! > 100 &&
        tintedSky.far[1]! < 2 &&
        restoredSky.far[1]! > 100 &&
        tintedSky.far[0] === restoredSky.far[0],
      { red: tintedSky.far, white: restoredSky.far },
    );
    // Tilt the reflection toward the lip to put its glossy lobe behind the occluder.
    world.set(prop, Transform3D, { z: 0.2, scaleZ: 0.4 });
    world.set(floor, Transform3D, { qy: -Math.sin(Math.PI / 12), qw: Math.cos(Math.PI / 12) });
    world.set(floor, Surface3D, { roughness: 0.12 });
    const blocked = await sample("overhang");
    world.set(eye, Environment3D, { aoStrength: 0 });
    const exposed = await sample("overhang-open");
    check(
      "the overhang excludes the reflected sky from the glossy lobe only inside the crease",
      exposed.near[0]! > 80 &&
        blocked.near[0]! < exposed.near[0]! * 0.35 &&
        blocked.values[1]! < 10 &&
        blocked.far.join() === exposed.far.join(),
      { blocked: blocked.values, exposed: exposed.values, far: [blocked.far, exposed.far] },
    );
    world.set(floor, Transform3D, { qy: 0, qw: 1 });
    world.set(prop, Transform3D, { z: 0.1, scaleZ: 0.2 });
    world.set(floor, Surface3D, { color: 0, metalness: 0, kind: "standard", emissive: 0x40c000 });
    world.set(eye, Environment3D, { image: 0, aoStrength: 1 });
    const emission = await sample("emission");
    world.set(eye, Environment3D, { aoStrength: 0 });
    const unlit = await sample("unlit");
    check(
      "emissive light, clear color and UI survive indirect occlusion",
      emission.near[1]! > 100 &&
        emission.near.join() === unlit.near.join() &&
        all.background.join() === off.background.join() &&
        all.ui.join() === off.ui.join(),
      { emission, unlit },
    );
    world.set(ambient, Light3D, { intensity: 0.8 });
    world.set(floor, Surface3D, { kind: "standard", emissive: 0, color: 0xb0b0b0, roughness: 1 });

    world.set(sun, Light3D, { intensity: 2, castShadow: true });
    world.set(eye, Environment3D, { aoStrength: 1 });
    world.set(prop, Primitive3D, { edgeShadow: true });
    const marked = await sample("marked");
    const room = app.presentation.spawn();
    addTransform3D(app.presentation, room, { scaleX: 5, scaleY: 4, scaleZ: 2 });
    app.presentation.add(room, Interior3D, { skyVisibility: 0.5 });
    // Match the outdoor irradiance so the same crease and silhouette must survive indoors.
    world.set(ambient, Light3D, { intensity: 1.6 });
    const beforeLoss = await sample("before-loss");
    check(
      "indoor lighting preserves contact shadows, ambient occlusion and the marked edge",
      marked.values[0]! < all.values[0]! && close([beforeLoss.values], [marked.values]),
      { outdoor: marked.values, indoor: beforeLoss.values },
    );
    await s.loseGpu();
    await Effect.runPromise(render.prepare("startup"));
    const restored = await sample("after-loss");
    check(
      "a restored device prepares both visibility paths before its first frame",
      beforeLoss.values.join() === restored.values.join() &&
        beforeLoss.bytes === restored.bytes &&
        restored.programs === 0 &&
        shots["contact-before-loss"] === shots["contact-after-loss"],
      { restored, beforeLoss },
    );
    const live = s.devices.at(-1);
    if (live) {
      const fill = world.spawn();
      addTransform3D(world, fill, { z: 1.5 });
      world.add(fill, Light3D, { kind: "spot", intensity: 6, range: 4 });
      const sync = live.createRenderPipeline;
      let prepass = 0;
      live.createRenderPipeline = (descriptor) => {
        if (
          descriptor.depthStencil &&
          Array.from(descriptor.fragment?.targets ?? [])[0]?.format === "rgba8unorm"
        )
          prepass++;
        return sync.call(live, descriptor);
      };
      try {
        const lit = await sample("local");
        world.set(fill, Light3D, { castShadow: true });
        const shadowed = await sample("local-shadow");
        world.remove(fill, Light3D);
        const back = await sample("local-return");
        check(
          "adding and shadowing a spot reuses the unlit surface prepass",
          prepass === 0 &&
            lit.values[10]! > restored.values[10]! &&
            shadowed.values[10]! > restored.values[10]! &&
            back.values.join() === restored.values.join(),
          {
            prepass,
            base: restored.values,
            lit: lit.values,
            shadowed: shadowed.values,
            back: back.values,
          },
        );
      } finally {
        live.createRenderPipeline = sync;
      }
    }
  } finally {
    s.dispose();
  }
  await sharedViews();
  await slopingSurface();
}

async function slopingSurface() {
  const s = await makeApp(128, 80, { graphics3D: true });
  const { world, assets } = s;
  try {
    world.remove(s.camera, Camera2D);
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 16 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 10 });
    world.add(eye, Environment3D, { aoStrength: 1, toneMapping: "linear" });
    const ambient = world.spawn();
    addTransform3D(world, ambient);
    world.add(ambient, Light3D, { kind: "ambient", intensity: 1 });
    const ramp = world.spawn();
    addTransform3D(world, ramp, {
      qx: Math.sin(-0.5),
      qw: Math.cos(-0.5),
      scaleX: 16,
      scaleY: 16,
    });
    world.add(ramp, Primitive3D, { kind: "plane" });
    world.add(ramp, Surface3D, { normalMap: assets.texture("slopes"), roughness: 1 });
    const lip = world.spawn();
    addTransform3D(world, lip, { z: 7, scaleX: 2, scaleY: 10 });
    world.add(lip, Primitive3D, { kind: "plane" });
    world.add(lip, Surface3D, { roughness: 1 });
    await Effect.runPromise(assets.whenLoaded());
    s.render.setQuality("high");
    s.frame();
    const shaded = await s.pixels();
    const pixels = shaded.all();
    world.set(eye, Environment3D, { aoStrength: 0 });
    s.frame();
    const open = (await s.pixels()).all();
    shots["ambient-slope"] = shaded.png;
    let even = 0,
      odd = 0,
      edge = 0;
    for (let y = 16; y < 64; y++) {
      for (let x = 80; x < 120; x++) {
        const index = 4 * (y * 128 + x);
        const darkening = open[index]! - pixels[index]!;
        if (y % 2) odd += darkening;
        else even += darkening;
      }
      const border = 4 * (y * 128 + 71);
      edge = Math.max(edge, Math.abs(open[border]! - pixels[border]!));
    }
    even /= 40 * 24;
    odd /= 40 * 24;
    check(
      "GTAO shades both rows of a normal-mapped slope without crossing its foreground edge",
      Math.min(even, odd) > 1 && Math.abs(even - odd) < 0.5 && edge <= 1,
      { even, odd, edge },
    );
  } finally {
    s.dispose();
  }
}

async function sharedViews() {
  const count = 5;
  const s = await makeApp(64 * count, 64, { graphics3D: true, antialias: true });
  const { app, world, render } = s;
  const helper = new Mesh(new PlaneGeometry(3, 3), new MeshBasicMaterial({ color: 0xff0000 }));
  helper.position.z = 1;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("medium");
    const eyes = [];
    for (let i = 0; i < count; i++) {
      const eye = world.spawn();
      addTransform3D(world, eye, { z: 3 });
      world.add(eye, Camera3D, {
        projection: "orthographic",
        height: 2,
        near: 0.1,
        far: 20,
        viewportX: i / count,
        viewportWidth: 1 / count,
        order: i,
      });
      world.add(eye, Environment3D, { aoStrength: 1, toneMapping: "linear" });
      eyes.push(eye);
    }
    const ambient = world.spawn();
    addTransform3D(world, ambient);
    world.add(ambient, Light3D, { kind: "ambient", intensity: 1 });
    const floor = world.spawn();
    addTransform3D(world, floor, { scaleX: 3, scaleY: 3 });
    world.add(floor, Primitive3D, { kind: "plane" });
    world.add(floor, Surface3D, { color: 0xc0c0c0 });
    const prop = world.spawn();
    addTransform3D(world, prop, { x: -0.25, z: 0.19, scaleX: 0.5, scaleY: 0.8, scaleZ: 0.38 });
    world.add(prop, Primitive3D, { kind: "box" });
    world.add(prop, Surface3D, { color: 0x404040 });
    await Effect.runPromise(render.prepare("startup"));
    render.requestFrameDiagnostic();
    app.frame(0);
    const report = render.consumeFrameDiagnostic()!;
    const views = report.spatial!.views;
    const cost = report.resources!.views;
    const expected = await s.pixels();
    const shade = eyes.map((_, index) => expected.at(index * 64 + 34, 32)[0]!);
    const targetBytes = 64 * 64 * 12 + 32 * 32 * 8;
    const over = cost[4]!;
    check(
      "MSAA shares one single-sample surface per admitted view and leaves the fifth view unfiltered",
      views.length === count &&
        views.slice(0, 4).every((v) => !v.skippedSceneInputs?.length) &&
        views[4]!.skippedSceneInputs?.join() === "occlusion" &&
        cost.every((c) => c.samples === 4) &&
        cost
          .slice(0, 4)
          .every((v) => v.intermediateBytes - over.intermediateBytes === targetBytes) &&
        shade.slice(0, 4).every((v) => v === shade[0] && v + 4 < shade[4]!),
      {
        shade,
        samples: cost.map((c) => c.samples),
        bytes: cost.map((c) => c.intermediateBytes),
        skipped: views.map((v) => v.skippedSceneInputs),
      },
    );
    (render as PixiRender).setSpatialOverlay((scene) => {
      scene.add(helper);
      return () => helper.removeFromParent();
    });
    app.frame(0);
    const first = await s.pixels();
    const second = await s.pixels();
    check(
      "capture reuses only clean visibility and keeps the displayed budget",
      !helper.parent && expected.png === first.png && first.png === second.png,
      { shade, after: eyes.map((_, index) => first.at(index * 64 + 34, 32)[0]!) },
    );
    for (const eye of eyes) world.set(eye, Environment3D, { aoStrength: 0 });
    render.requestFrameDiagnostic();
    app.frame(0);
    const cleared = render.consumeFrameDiagnostic()!;
    check(
      "switching off all views releases every visibility attachment immediately",
      report.spatial!.targetBytes - cleared.spatial!.targetBytes === 4 * targetBytes,
      { before: report.spatial!.targetBytes, after: cleared.spatial!.targetBytes },
    );
  } finally {
    s.dispose();
    helper.geometry.dispose();
    helper.material.dispose();
  }
}
