import { Camera2D, Camera3D } from "@takten/camera";
import {
  Environment3D,
  Light3D,
  PlanarReflection3D,
  Primitive3D,
  ReflectionProbe3D,
  Sky3D,
  Surface3D,
  VisibilityRange3D,
  Water3D,
} from "@takten/graphics3d";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { gerstner } from "./gerstner";
import { check, close, shots } from "./report";
import { makeApp } from "./scene";

const horizontal = { qx: -Math.SQRT1_2, qw: Math.SQRT1_2 };

export async function spatialWater() {
  for (const antialias of [false, true]) await refraction(antialias);
  await indirectLight();
  await causticShadows();
  await probeLight();
}

async function refraction(antialias: boolean) {
  const s = await makeApp(160, 96, {
    graphics3D: true,
    aa: "off",
    antialias,
    deband: false,
    images: (path) =>
      path === "east"
        ? {
            width: 2,
            height: 2,
            data: new Uint8ClampedArray(Array(4).fill([255, 128, 128, 255]).flat()),
          }
        : undefined,
  });
  const { app, world, render, assets } = s;
  try {
    if (!antialias) await gerstner(world);
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye, { ...horizontal, y: 4 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 6, clearColor: 0, far: 50 });
    world.add(eye, Environment3D, { toneMapping: "linear" });
    const plane = (x: number, y: number, width: number, color?: number) => {
      const entity = world.spawn();
      addTransform3D(world, entity, { ...horizontal, x, y, scaleX: width, scaleY: 14 });
      world.add(entity, Primitive3D, { kind: "plane" });
      if (color !== undefined) world.add(entity, Surface3D, { color, kind: "basic" });
      return entity;
    };
    const bed = plane(0, -1.5, 16, 0x0000ff);
    const marker = plane(-2.5, -1, 0.5, 0x00ff00);
    const actor = plane(0, 1, 0.5, 0xff0000);
    const lake = plane(0, 0, 12);
    const normalMap = assets.texture("east");
    world.add(lake, Water3D, {
      octaves: 0,
      refraction: 0.11,
      normalScale: 1,
      normalMap,
      absorptionR: 0,
      absorptionG: 0,
      absorptionB: 0,
      deepColor: 0,
      turbidity: 0,
      foam: 0,
      caustics: 0,
    });
    await Effect.runPromise(assets.whenLoaded());
    await Effect.runPromise(render.prepare("startup"));
    const frame = async () => {
      render.requestFrameDiagnostic();
      s.frame();
      const report = render.consumeFrameDiagnostic()!;
      return { image: await s.pixels("display"), view: report.spatial!.views[0]!, report };
    };
    for (const projection of ["orthographic", "perspective"] as const) {
      world.set(eye, Camera3D, { projection, fovY: 2 * Math.atan(0.75) });
      const { image, view, report } = await frame();
      if (!antialias) shots["water-refraction-" + projection] = image.png;
      const label = projection + (antialias ? " 4x" : " 1x");
      check(
        label + " water requests a single shared color pyramid and opaque depth",
        view.captures === 1 &&
          view.peakSamplers === 13 &&
          view.targetBytes?.opaque === 160 * 96 * 12 &&
          view.targetBytes.pyramid > 0 &&
          report.resources!.views[0]!.opaqueCopies === 1 &&
          report.resources!.views[0]!.samples === (antialias ? 4 : 1),
        view,
      );
      const shiftedX = projection === "orthographic" ? 27 : 35;
      const shifted = image.at(shiftedX, 48);
      const masked = image.at(67, 48);
      const foreground = image.at(80, 48);
      check(
        label + " shifts a submerged marker but rejects the red foreground at the same offset",
        shifted[1]! > 230 &&
          masked[0] === 0 &&
          masked[2]! > 230 &&
          close([foreground], [[255, 0, 0]]),
        { shifted, masked, foreground },
      );
      world.setField(lake, Water3D, "turbidity", 2);
      const { image: blur, view: blurredView } = await frame();
      let leaked = 0;
      const data = blur.all();
      const columns = [];
      for (let y = 0; y < 96; y++) {
        for (let x = 0; x < 160; x++) {
          const red = data[(y * 160 + x) * 4]!;
          if ((x < 73 || x > 86) && red > 0) {
            leaked++;
            if (y === 48) columns.push([x, red]);
          }
        }
      }
      check(
        label + " the roughness mip footprint keeps red out of the water interior",
        blurredView.targetBytes!.hiz > 0 &&
          leaked === 0 &&
          blur.at(shiftedX, 48)[1]! < shifted[1]! - 10,
        { leaked, columns, color: blur.at(shiftedX, 48), targets: blurredView.targetBytes },
      );
      world.setField(lake, Water3D, "turbidity", 0);
    }
    world.set(eye, Camera3D, { projection: "orthographic" });
    world.set(lake, Water3D, { detailMap: normalMap });
    const both = (await frame()).image.at(24, 48);
    world.set(lake, Water3D, { normalMap: 0, detailMap: 0 });
    const plain = (await frame()).image.at(24, 48);
    check(
      "a second scrolling normal contributes to the refracted direction",
      both[1]! > 230 && plain[1] === 0,
      { both, plain },
    );
    world.destroyImmediate(marker);
    world.destroyImmediate(actor);
    world.set(lake, Water3D, {
      normalMap: 0,
      refraction: 0,
      absorptionR: 1,
      absorptionG: 0.5,
      absorptionB: 0.25,
    });
    world.set(bed, Surface3D, { color: 0xffffff });
    world.setField(bed, Transform3D, "y", -2);
    const absorbed = (await frame()).image.at(80, 48);
    // White bed, black sky, two metres of water, F0 = 0.02. Values include the final sRGB transfer.
    check(
      "Beer-Lambert transmission uses per-channel exponential attenuation in linear color",
      close([absorbed], [[102, 162, 203]]),
      absorbed,
    );
    const roof = plane(0, 6, 16, 0xff0000);
    world.set(roof, Transform3D, { qx: Math.SQRT1_2 });
    world.add(lake, PlanarReflection3D);
    world.set(bed, Surface3D, { color: 0 });
    const reflected = await frame();
    check(
      "calm water reflects two percent of overhead radiance at normal incidence",
      close([reflected.image.at(80, 48)], [[39, 0, 0]]) && reflected.view.targetBytes!.planar > 0,
      { pixel: reflected.image.at(80, 48), bytes: reflected.view.targetBytes },
    );
    world.setField(bed, Primitive3D, "visible", false);
    world.set(lake, Water3D, {
      deepColor: 0x005577,
      absorptionR: 1,
      absorptionG: 1,
      absorptionB: 1,
    });
    const sky = await frame();
    check(
      "cleared depth uses finite deep-water scattering and preserves the incident reflection",
      close([sky.image.at(80, 48)], [[39, 84, 118]]),
      sky.image.at(80, 48),
    );
    world.destroyImmediate(roof);
    world.remove(lake, PlanarReflection3D);
    world.setField(bed, Primitive3D, "visible", true);
    world.setField(bed, Surface3D, "color", 0x8899aa);
    const angle = -Math.atan(0.25) / 2;
    world.set(bed, Transform3D, {
      y: -1.25,
      qx: -Math.cos(angle) * Math.SQRT1_2,
      qy: -Math.sin(angle) * Math.SQRT1_2,
      qz: Math.sin(angle) * Math.SQRT1_2,
      qw: Math.cos(angle) * Math.SQRT1_2,
    });
    const light = world.spawn();
    addTransform3D(world, light, { ...horizontal, y: 6 });
    world.add(light, Light3D, { kind: "directional", intensity: Math.PI });
    const shore = (await frame()).image.at(4, 48);
    world.set(lake, Water3D, { foamDepth: 0.35, foam: 1, caustics: 1.5, causticFalloff: 1 });
    const coast = (await frame()).image;
    const near = coast.at(4, 48),
      deep = coast.at(156, 48);
    const before = coast.all();
    app.stepN(19);
    const later = (await frame()).image;
    shots["water-coast-" + (antialias ? "4x" : "1x")] = coast.png;
    check(
      "sloped terrain receives bright contact foam and fades smoothly into dark water",
      near[0]! > shore[0]! + 30 && deep[0]! < 65,
      { near, deep, shore },
    );
    const after = later.all();
    const changes = (x: number) => {
      let total = 0;
      for (let y = 4; y < 92; y += 2) {
        const i = (y * 160 + x) * 4;
        total += Math.abs(before[i]! - after[i]!);
      }
      return total;
    };
    const shallow = changes(32),
      abyss = changes(144);
    check(
      "seabed caustics animate below the foam and fade with depth",
      shallow > 80 && shallow > 3 * abyss,
      { shallow, abyss },
    );
    const displayed = later.at(32, 48);
    const frozen = await s.pixels();
    check("a held screenshot uses the same water sample", frozen.png === later.png, {
      displayed,
      replay: frozen.at(32, 48),
    });
    world.remove(lake, Water3D);
    const dry = await frame();
    check(
      "removing water retires its depth and mip pyramid",
      dry.view.captures === 0 &&
        dry.view.targetBytes?.pyramid === 0 &&
        dry.view.targetBytes.opaque === 0,
      dry.view.targetBytes,
    );
  } finally {
    s.dispose();
  }
}

async function indirectLight() {
  let ssr = true;
  let ssil = false;
  const s = await makeApp(193, 129, {
    graphics3D: true,
    antialias: true,
    aa: "off",
    deband: false,
    ssr: () => ssr && {},
    ssil: () => ssil && {},
  });
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    const pitch = -Math.atan(0.5) / 2;
    addTransform3D(world, eye, { y: 2.5, z: 5, qx: Math.sin(pitch), qw: Math.cos(pitch) });
    world.add(eye, Camera3D, { far: 50, clearColor: 0 });
    world.add(eye, Environment3D, { toneMapping: "linear" });
    const lake = world.spawn();
    addTransform3D(world, lake, { ...horizontal, scaleX: 14, scaleY: 14 });
    world.add(lake, Primitive3D, { kind: "plane" });
    world.add(lake, Water3D, { octaves: 0, foam: 0, refraction: 0, deepColor: 0 });
    const panel = world.spawn();
    addTransform3D(world, panel, { y: 1, scaleX: 2, scaleY: 2 });
    world.add(panel, Primitive3D, { kind: "plane", layer: 1 });
    world.add(panel, Surface3D, { kind: "basic", color: 0xff0000 });
    await Effect.runPromise(render.prepare("startup"));
    const sample = async () => {
      render.requestFrameDiagnostic();
      s.frame();
      const report = render.consumeFrameDiagnostic()!;
      const image = await s.pixels("display");
      return {
        pixel: image.at(96, 81),
        bytes: report.spatial!.views[0]!.targetBytes!,
        copies: report.resources!.views[0]!.opaqueCopies,
        png: image.png,
      };
    };
    const first = await sample();
    shots["water-ssr"] = first.png;
    ssr = false;
    const off = await sample();
    check(
      "water traces its own reflection from above clear depth using the shared nearest hierarchy",
      first.pixel[0]! > 30 &&
        off.pixel[0] === 0 &&
        first.bytes.ssr > 0 &&
        off.bytes.ssr === 0 &&
        first.bytes.hiz > 0 &&
        first.bytes.hiz === off.bytes.hiz,
      { on: first.pixel, off: off.pixel, bytes: first.bytes },
    );
    ssr = ssil = true;
    const glass = world.spawn();
    addTransform3D(world, glass, { x: 1.75, y: 1, scaleX: 0.5, scaleY: 0.5 });
    world.add(glass, Primitive3D, { kind: "plane" });
    world.add(glass, Surface3D, { kind: "physical", transmission: 1, roughness: 0.4 });
    const combined = await sample();
    check(
      "water, transmissive glass, SSIL and SSR share one opaque copy and one color pyramid",
      combined.copies === 1 &&
        combined.bytes.pyramid === first.bytes.pyramid &&
        combined.bytes.ssil > 0 &&
        combined.bytes.hiz === first.bytes.hiz &&
        combined.bytes.ssr === first.bytes.ssr &&
        combined.pixel[0]! > 30,
      { on: first.bytes, combined: combined.bytes, pixel: combined.pixel },
    );
    world.setField(eye, Camera3D, "occlusionCulling", "auto");
    const culled = await sample();
    check(
      "occlusion culling shares the hierarchy while preserving the water reflection",
      culled.copies === 1 &&
        culled.png === combined.png &&
        culled.bytes.hiz === first.bytes.hiz * (render.backend === "webgpu" ? 2 : 1),
      { culled: culled.bytes, combined: combined.bytes, pixel: culled.pixel },
    );
    world.setField(eye, Camera3D, "occlusionCulling", "off");
    world.add(lake, PlanarReflection3D, { layerMask: 1 });
    const masked = await sample();
    world.setField(lake, PlanarReflection3D, "layerMask", 3);
    const included = await sample();
    check(
      "an admitted planar capture wins over a conflicting SSR hit and obeys its layer mask",
      masked.pixel[0] === 0 && included.pixel[0]! > 30 && included.bytes.planar > 0,
      { masked: masked.pixel, included: included.pixel, bytes: included.bytes },
    );
    world.setField(lake, Water3D, "refraction", 0.25);
    const still = await sample();
    check(
      "a flat receiver preserves the projected mirror at a grazing angle as refraction changes",
      close([still.pixel], [included.pixel]),
      { still: still.pixel, included: included.pixel },
    );
    world.setField(lake, Water3D, "refraction", 0);
    world.setField(lake, PlanarReflection3D, "maxDistance", 1);
    const fallback = await sample();
    check(
      "a rejected planar capture hands the receiver back to SSR",
      fallback.bytes.planar === 0 && fallback.pixel[0]! > 30,
      { pixel: fallback.pixel, bytes: fallback.bytes },
    );
    ssr = ssil = false;
    world.destroyImmediate(glass);
    world.remove(lake, PlanarReflection3D);
    world.set(lake, Water3D, { octaves: 4, amplitude: 0.2, steepness: 0.9, foam: 1, foamDepth: 0 });
    const initial = await sample();
    s.app.stepN(14);
    const waves = await sample();
    shots["water-waves"] = waves.png;
    check(
      "Gerstner crests move across the tessellated surface and replay the same displayed phase",
      initial.png !== waves.png && (await s.pixels()).png === waves.png,
      { before: initial.pixel, after: waves.pixel },
    );
  } finally {
    s.dispose();
  }
}

async function causticShadows() {
  const s = await makeApp(128, 96, {
    graphics3D: "presentation",
    presentationEntities: 16,
    aa: "off",
    deband: false,
  });
  const { app, render } = s;
  const world = app.presentation;
  try {
    s.world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye, { ...horizontal, y: 4 });
    world.add(eye, Camera3D, {
      projection: "orthographic",
      height: 6,
      near: 0.1,
      far: 12,
      clearColor: 0,
    });
    world.add(eye, Environment3D, { toneMapping: "linear" });
    const plane = (height: number) => {
      const entity = world.spawn();
      addTransform3D(world, entity, { ...horizontal, y: height, scaleX: 9, scaleY: 9 });
      world.add(entity, Primitive3D, { kind: "plane", receiveShadow: true });
      return entity;
    };
    const pond = plane(0);
    world.add(pond, Water3D, { octaves: 0, foam: 0, caustics: 8, turbidity: 0, causticFalloff: 0 });
    world.add(plane(-1), Surface3D, { kind: "basic", color: 0x555555 });
    const light = world.spawn();
    addTransform3D(world, light, { ...horizontal, y: 4 });
    world.add(light, Light3D, {
      kind: "directional",
      intensity: Math.PI,
      shadowSize: 12,
      shadowFar: 12,
      shadowCascades: 1,
      castShadow: true,
    });
    const roof = world.spawn();
    addTransform3D(world, roof, { y: 1, x: -2, scaleX: 4, scaleZ: 6 });
    world.add(roof, Primitive3D, { castShadow: true });
    world.add(roof, VisibilityRange3D, { shadowOnly: true });
    await Effect.runPromise(render.prepare("startup"));
    const sample = async () => {
      app.frame(0);
      const image = await s.pixels("display");
      const data = image.all();
      let shade = 0,
        lit = 0;
      for (let y = 12; y < 84; y++) {
        for (let x = 12; x < 54; x++) {
          shade += data[(y * 128 + x) * 4]!;
          lit += data[(y * 128 + 127 - x) * 4]!;
        }
      }
      return { shade, lit, png: image.png };
    };
    const single = await sample();
    shots["water-shadow"] = single.png;
    world.setField(light, Light3D, "shadowCascades", 4);
    const cascades = await sample();
    world.setField(light, Light3D, "castShadow", false);
    const open = await sample();
    world.setField(pond, Water3D, "caustics", 0);
    const baseline = await sample();
    check(
      "directional shadow tiles attenuate seabed caustics with a single map and four cascades",
      single.shade * 1.4 < open.shade &&
        cascades.shade * 1.4 < open.shade &&
        single.shade === baseline.shade &&
        cascades.shade === baseline.shade &&
        single.lit === open.lit &&
        cascades.lit === open.lit,
      {
        single: single.shade,
        cascades: cascades.shade,
        open: open.shade,
        baseline: baseline.shade,
        sun: [single.lit, cascades.lit, open.lit],
      },
    );
  } finally {
    s.dispose();
  }
}

async function probeLight() {
  const s = await makeApp(128, 96, {
    graphics3D: "presentation",
    presentationEntities: 16,
    aa: "off",
    deband: false,
    published: await (await fetch("/published.json")).json(),
  });
  const { app, render, assets } = s;
  const world = app.presentation;
  try {
    s.world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye, { ...horizontal, y: 4 });
    world.add(eye, Camera3D, {
      projection: "orthographic",
      height: 6,
      near: 0.1,
      far: 40,
      clearColor: 0,
    });
    const street = assets.texture("sun.hdr"),
      room = assets.texture("room.exr");
    world.add(eye, Environment3D, { toneMapping: "linear", image: street });
    const lake = world.spawn();
    addTransform3D(world, lake, { ...horizontal, scaleX: 12, scaleY: 12 });
    world.add(lake, Primitive3D, { kind: "plane" });
    world.add(lake, Water3D, { octaves: 0, deepColor: 0, foam: 0, turbidity: 0 });
    world.add(lake, PlanarReflection3D, { maxDistance: 1 });
    const probe = world.spawn();
    addTransform3D(world, probe);
    world.add(probe, ReflectionProbe3D, { image: room, blendDistance: 0.1 });
    await Effect.runPromise(assets.whenLoaded());
    await Effect.runPromise(render.prepare("startup"));
    s.frame();
    const image = await s.pixels("display");
    const inside = image.at(64, 48),
      outside = image.at(104, 48);
    check(
      "an out-of-range mirror falls back to the local HDR probe and then the global HDR map",
      inside[2]! > 72 && inside[0]! < 48 && outside[0]! > 72 && outside[2]! < 48,
      { inside, outside },
    );
    world.setField(lake, PlanarReflection3D, "maxDistance", 0);
    world.add(lake, VisibilityRange3D, { far: 2 });
    render.requestFrameDiagnostic();
    s.frame();
    const culled = render.consumeFrameDiagnostic()!.spatial!.views[0]!;
    check(
      "an out-of-range receiver claims neither a mirror slot nor an opaque input",
      culled.captures === 0 && culled.targetBytes?.planar === 0,
      culled,
    );
    world.remove(lake, VisibilityRange3D);
    world.setField(lake, PlanarReflection3D, "maxDistance", 1);
    world.remove(probe, ReflectionProbe3D);
    const sun = world.spawn();
    addTransform3D(world, sun, { ...horizontal, y: 2 });
    world.add(sun, Light3D, { kind: "directional" });
    world.add(eye, Sky3D, { mode: "physical" });
    world.set(eye, Environment3D, { sourceMode: "sky", image: 0 });
    s.frame();
    const noon = (await s.pixels("display")).at(64, 48);
    world.setField(eye, Environment3D, "intensity", 0);
    s.frame();
    const dark = (await s.pixels("display")).at(64, 48);
    check(
      "water receives the current camera's linked physical sky",
      noon[2]! > 0 && dark[2] === 0,
      { noon, dark },
    );
  } finally {
    s.dispose();
  }
}
