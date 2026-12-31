import { Camera2D, Camera3D } from "@takten/camera";
import {
  Environment3D,
  Fog3D,
  Light3D,
  PlanarReflection3D,
  Primitive3D,
  Surface3D,
} from "@takten/graphics3d";
import { surfaceHandle, type SurfaceProgram } from "@takten/render";
import { Transform3D, addTransform3D } from "@takten/transform";
import { Effect } from "effect";
import { measuredFrame } from "./gpuWork";
import { check, shots } from "./report";
import { makeApp } from "./scene";

declare const TEST_SHADING: SurfaceProgram;
declare const TEST_SHADOW_RECEIVER: SurfaceProgram;

export async function spatialScattering() {
  const s = await makeApp(192, 128, {
    graphics3D: "presentation",
    presentationEntities: 32,
    transparent: true,
  });
  const { app, render } = s;
  const world = app.presentation;
  const live = new Map<number, number>();
  const stop = render.traceResources(({ kind, owner, bytes, id }) => {
    if (!owner.startsWith("spatial.view.subsurface.")) return;
    if (kind === "create") live.set(id, bytes);
    if (kind === "release" || kind === "loss") live.delete(id);
  });
  try {
    s.world.remove(s.camera, Camera2D);
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 4 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 2, far: 20 });
    world.add(eye, Environment3D, { toneMapping: "linear" });
    const sun = world.spawn();
    addTransform3D(world, sun, { z: -2, qy: 1, qw: 0 });
    world.add(sun, Light3D, { kind: "directional", intensity: 2 });
    const leaf = world.spawn();
    addTransform3D(world, leaf, { x: -0.6 });
    world.add(leaf, Primitive3D, { kind: "plane" });
    world.add(leaf, Surface3D, {
      side: "double",
      subsurfaceMode: "thin",
      subsurfaceColor: 0xff8844,
    });
    const solid = world.spawn();
    addTransform3D(world, solid, { x: 0.6 });
    world.add(solid, Primitive3D, { kind: "plane" });
    world.add(solid, Surface3D, { side: "double" });
    const mask = s.assets.texture("quad");
    const half = s.assets.texture("level");
    const opaque = s.assets.texture("white");
    const frame = s.assets.texture("frame");
    await Effect.runPromise(s.assets.whenLoaded());
    const draw = async (name: string) => {
      const handle = render.requestFrameDiagnostic();
      app.frame(0);
      const report = handle.consume()!;
      handle.cancel();
      const image = await s.pixels("display");
      shots["scatter-" + name] = image.png;
      return {
        leaf: image.at(57, 64),
        solid: image.at(134, 64),
        upper: [image.at(41, 46), image.at(73, 46)],
        lower: [image.at(41, 82), image.at(73, 82)],
        pixels: image.all(),
        png: image.png,
        targets: report.spatial!.views[0]!.targetBytes,
        stats: report.resources!.views[0]!,
        programs: report.stats.programsCompiled,
      };
    };
    render.setQuality("high");
    await Effect.runPromise(render.prepare("startup"));
    const front = await draw("front");
    check(
      "a backlit leaf transmits warm light without changing its opaque neighbor",
      front.leaf[0]! > 100 &&
        front.leaf[0]! > front.leaf[1]! * 1.5 &&
        front.leaf[1]! > front.leaf[2]! &&
        front.solid.every((v) => v < 2),
      { leaf: front.leaf, solid: front.solid },
    );
    world.set(leaf, Transform3D, { qy: 1, qw: 0 });
    const back = await draw("back");
    check(
      "double-sided leaves transmit equally from either face",
      back.leaf.join() === front.leaf.join() && back.leaf[0]! > 100,
      back.leaf,
    );
    world.set(leaf, Transform3D, { qy: 0, qw: 1 });
    const blocker = world.spawn();
    addTransform3D(world, blocker, { x: -0.6, z: -1, scaleX: 0.3, scaleY: 0.3, scaleZ: 0.1 });
    world.add(blocker, Primitive3D, { kind: "box", castShadow: true });
    world.setField(leaf, Primitive3D, "receiveShadow", true);
    world.set(sun, Light3D, { castShadow: true, shadowCascades: 1, shadowSize: 4, shadowFar: 20 });
    const shadow = await draw("shadow");
    check(
      "a caster behind the leaf blocks only the shadowed part of the transmitted sunlight",
      shadow.leaf.every((v) => v === 0) && shadow.upper[0]![0]! > 180,
      { shaded: shadow.leaf, open: shadow.upper[0] },
    );
    world.destroyImmediate(blocker);
    world.setField(sun, Light3D, "castShadow", false);
    world.setField(leaf, Primitive3D, "receiveShadow", false);
    world.setField(leaf, Surface3D, "thicknessMap", mask);
    const mapped = await draw("thickness");
    check(
      "the linear red channel controls transmission at the authored UVs",
      mapped.upper[0]![0]! === 0 &&
        mapped.upper[1]![0]! === front.leaf[0] &&
        mapped.lower[0]![0]! === front.leaf[0] &&
        mapped.lower[1]![0]! === 0,
      { upper: mapped.upper, lower: mapped.lower },
    );
    world.setField(leaf, Surface3D, "thicknessMap", half);
    const partial = await draw("half");
    check(
      "128/255 in a thickness image attenuates linear light by half",
      Math.abs(partial.leaf[0]! - 156) <= 2 && Math.abs(partial.leaf[1]! - 81) <= 2,
      partial.leaf,
    );
    world.setField(leaf, Surface3D, "thicknessMap", 0);
    world.set(leaf, Surface3D, { alphaMode: "blend", opacity: 0.5 });
    const translucent = await draw("blend");
    const leafPixel = 4 * (64 * 192 + 57);
    check(
      "a translucent leaf applies its coverage once after backlighting",
      Math.abs(translucent.pixels[leafPixel + 3]! - 128) <= 1 &&
        translucent.leaf.every((value, index) => Math.abs(value - front.leaf[index]!) < 3),
      { color: translucent.leaf, alpha: translucent.pixels[leafPixel + 3] },
    );
    world.setField(leaf, Surface3D, "subsurfaceMode", "separable");
    const blended = await draw("blend-fallback");
    check(
      "blended surfaces keep thin transmission and avoid a diffuse prepass even at high quality",
      blended.png === translucent.png && blended.targets?.subsurface === 0 && !live.size,
      { color: blended.leaf, bytes: blended.targets, live: live.size },
    );
    world.set(leaf, Surface3D, { alphaMode: "opaque", opacity: 1, subsurfaceMode: "thin" });
    world.set(sun, Light3D, { kind: "point", intensity: 5, range: 4 });
    const point = await draw("point");
    check(
      "backlighting reads the attenuated local light only once",
      point.leaf[0]! > 45 && point.leaf[0]! < front.leaf[0]! && point.solid[0] === 0,
      point.leaf,
    );
    world.setField(eye, Environment3D, "localLights", "clustered");
    world.set(sun, Light3D, { kind: "spot", angle: 0.65, penumbra: 0.2 });
    const spot = await draw("spot");
    world.setField(sun, Light3D, "angle", 0.12);
    const outside = await draw("outside");
    check(
      "a clustered spotlight respects the backlit leaf's cone",
      Math.abs(spot.leaf[0]! - point.leaf[0]!) <= 2 && outside.leaf.every((value) => value === 0),
      { inside: spot.leaf, outside: outside.leaf, point: point.leaf },
    );
    world.setField(eye, Environment3D, "localLights", "auto");
    world.set(sun, Light3D, { kind: "directional", intensity: 2 });
    for (const tier of ["low", "medium"] as const) {
      render.setQuality(tier);
      const thin = await draw(tier + "-thin");
      world.setField(leaf, Surface3D, "subsurfaceMode", "separable");
      const fallback = await draw(tier + "-fallback");
      check(
        tier + " uses the same inline thin lighting without extra attachments",
        thin.leaf[0]! > 100 &&
          thin.png === fallback.png &&
          thin.stats.intermediateBytes === fallback.stats.intermediateBytes &&
          thin.stats.draws === fallback.stats.draws,
        { thin: thin.leaf, fallback: fallback.leaf, bytes: fallback.stats.intermediateBytes },
      );
      world.setField(leaf, Surface3D, "subsurfaceMode", "thin");
    }
    render.setQuality("high");
    world.setField(solid, Primitive3D, "visible", false);
    world.set(leaf, Transform3D, { x: 0, scaleX: 1.6, scaleY: 1.6, scaleZ: 1.6 });
    world.setField(leaf, Primitive3D, "kind", "sphere");
    world.set(leaf, Surface3D, {
      kind: "physical",
      color: 0xa88877,
      roughness: 0.19,
      clearcoat: 0.35,
      clearcoatRoughness: 0.14,
      subsurfaceMode: "none",
      subsurfaceColor: 0xffffff,
      subsurfaceRadius: 0.32,
    });
    const angle = Math.PI * 0.22;
    world.set(sun, Transform3D, { qy: Math.sin(angle), qw: Math.cos(angle) });
    const before = await draw("plain");
    const idle = live.size;
    world.setField(leaf, Surface3D, "subsurfaceMode", "separable");
    const soft = await draw("skin");
    const row = (data: Uint8ClampedArray, x: number, y = 64) => data[4 * (y * 192 + x)]!;
    const profile = (data: Uint8ClampedArray) =>
      Array.from({ length: 14 }, (_, i) => row(data, 76 + 2 * i));
    const peak = (data: Uint8ClampedArray) => {
      const values = Array.from({ length: 40 }, (_, i) => row(data, 104 + i));
      const value = Math.max(...values);
      return { value, x: values.indexOf(value) + 104, width: values.filter((v) => v > 185).length };
    };
    const direct = peak(before.pixels),
      blurred = peak(soft.pixels);
    check(
      "separable scattering lifts diffuse light across the shadow terminator",
      row(soft.pixels, 84) > row(before.pixels, 84) + 8,
      { before: profile(before.pixels), soft: profile(soft.pixels) },
    );
    check(
      "the isolated clearcoat highlight keeps its location and width",
      direct.value > 200 &&
        direct.x === blurred.x &&
        Math.abs(direct.width - blurred.width) <= 1 &&
        Math.abs(direct.value - blurred.value) <= 4,
      { direct, blurred },
    );
    let leaks = 0,
      covered = 0;
    for (let i = 0; i < soft.pixels.length; i += 4) {
      if (soft.pixels[i + 3] !== before.pixels[i + 3]) leaks++;
      if (
        before.pixels[i + 3] === 0 &&
        (soft.pixels[i] || soft.pixels[i + 1] || soft.pixels[i + 2])
      )
        leaks++;
      if (before.pixels[i + 3] === 255) covered++;
    }
    check(
      "stencil-masked diffusion preserves every coverage byte and the transparent silhouette",
      covered > 7000 && covered < 9000 && leaks === 0,
      { covered, leaks },
    );
    const repeat = await draw("repeat");
    const handle = render.requestFrameDiagnostic();
    app.frame(0);
    const report = await measuredFrame(render, handle);
    const timed = report.passes.find(
      (pass) => pass.gpuTimings?.subsurface !== undefined,
    )?.gpuTimings;
    const sizes = [...live.values()].sort((a, b) => a - b);
    check(
      "subsurface telemetry includes the shared stencil once and measures the active GPU stage",
      soft.targets?.subsurface === 192 * 128 * 36 &&
        before.targets?.subsurface === 0 &&
        idle === 0 &&
        sizes.length === 5 &&
        sizes.every((bytes, i) => bytes === 192 * 128 * (i ? 8 : 4)) &&
        (report.spatial!.caps!.timestampQuery
          ? timed?.opaque !== undefined
          : report.gpuUnavailable === "unsupported" && !timed),
      { sizes, bytes: soft.targets, timing: timed, unavailable: report.gpuUnavailable },
    );
    world.setField(leaf, Surface3D, "subsurfaceColor", 0xff0000);
    const red = await draw("red");
    const offset = 4 * (64 * 192 + 84);
    world.set(leaf, Surface3D, { subsurfaceColor: 0xffffff, thicknessMap: opaque });
    const blocked = await draw("blocked");
    world.set(leaf, Surface3D, { thicknessMap: 0, subsurfaceRadius: 0.02 });
    const small = await draw("small");
    check(
      "the color, radius and red-channel thickness texture control only the scattered contribution",
      row(red.pixels, 84) === row(soft.pixels, 84) &&
        red.pixels[offset + 1] === 0 &&
        red.pixels[offset + 2] === 0 &&
        blocked.png === before.png &&
        row(small.pixels, 84) === 0,
      {
        red: red.pixels.slice(offset, offset + 3),
        blocked: row(blocked.pixels, 84),
        small: row(small.pixels, 84),
      },
    );
    world.setField(leaf, Surface3D, "subsurfaceRadius", 0.32);
    world.set(solid, Primitive3D, { visible: true });
    world.set(solid, Transform3D, { x: 0.59, z: 1.25, scaleX: 1.5, scaleY: 2 });
    world.set(solid, Surface3D, { kind: "basic", color: 0x00ff00 });
    const occluded = await draw("occluded");
    check(
      "a solid foreground hides the lit half from the diffusion kernel",
      row(occluded.pixels, 82) === 0 &&
        row(soft.pixels, 82) > 10 &&
        occluded.solid.join() === "0,255,0",
      { covered: row(occluded.pixels, 82), open: row(soft.pixels, 82), solid: occluded.solid },
    );
    world.set(solid, Surface3D, {
      kind: "standard",
      color: 0xffffff,
      subsurfaceMode: "separable",
      subsurfaceRadius: 0.32,
    });
    const jump = await draw("depth-jump");
    check(
      "another lit scattering surface across the depth jump leaves the dark cheek black",
      row(jump.pixels, 82) === 0 && row(jump.pixels, 88) > 60,
      { cheek: row(jump.pixels, 82), foreground: row(jump.pixels, 88) },
    );
    world.setField(solid, Primitive3D, "visible", false);
    world.add(eye, Fog3D, { mode: "distance", density: 12, color: 0x0000ff });
    const fog = await draw("fog");
    check(
      "fully opaque blue fog attenuates scattered radiance as well as the direct light",
      row(fog.pixels, 84) === 0 && fog.solid.join() === "0,0,255",
      { fog: fog.solid, edge: row(fog.pixels, 84) },
    );
    world.remove(eye, Fog3D);
    const active = [...live.keys()];
    await s.loseGpu();
    await Effect.runPromise(render.prepare("startup"));
    const restored = await draw("restored");
    check(
      "device restoration rebinds the scattering views and reuses the prepared programs",
      restored.png === soft.png &&
        restored.programs === 0 &&
        restored.targets?.subsurface === soft.targets?.subsurface &&
        live.size === 5 &&
        active.every((id) => !live.has(id)),
      {
        programs: restored.programs,
        targets: restored.targets,
        old: active,
        current: [...live.keys()],
      },
    );
    // The two views share a material but have different widths and projected terminators.
    world.setField(eye, Camera3D, "viewportWidth", 0.625);
    const second = world.spawn();
    addTransform3D(world, second, { x: 0.125, z: 4 });
    world.add(second, Camera3D, {
      projection: "orthographic",
      height: 2,
      far: 20,
      viewportX: 0.625,
      viewportWidth: 0.375,
      order: 1,
    });
    world.add(second, Environment3D, { toneMapping: "linear" });
    const pair = await draw("pair");
    world.setField(second, Camera3D, "order", -1);
    const reversed = await draw("reversed");
    const reference = row(soft.pixels, 84);
    const left = row(pair.pixels, 48);
    const right = row(pair.pixels, 136);
    check(
      "two differently sized cameras bind their own diffuse targets in either draw order",
      Math.abs(left - reference) <= 1 &&
        Math.abs(right - reference) <= 1 &&
        pair.png === reversed.png &&
        pair.targets?.subsurface === 120 * 128 * 36 &&
        reversed.targets?.subsurface === 72 * 128 * 36 &&
        live.size === 10,
      { left, right, reference, first: pair.targets, reversed: reversed.targets, live: live.size },
    );
    world.destroyImmediate(second);
    world.setField(eye, Camera3D, "viewportWidth", 1);
    world.setField(leaf, Transform3D, "x", 10);
    const absent = await draw("hidden");
    check(
      "only visible separable surfaces allocate a scatter pass and disabling the last one retires it",
      soft.stats.intermediateBytes > before.stats.intermediateBytes &&
        absent.stats.intermediateBytes === before.stats.intermediateBytes &&
        repeat.programs === 0 &&
        repeat.png === soft.png &&
        !live.size,
      {
        before: before.targets,
        soft: soft.targets,
        absent: absent.targets,
        programs: repeat.programs,
        pending: [...live.values()],
      },
    );
    if (render.spatial.kind !== "rendered") throw new Error("Expected a spatial renderer");
    world.setField(leaf, Transform3D, "x", 0);
    const spatial = render.spatial;
    const sampleShader = async (shader: SurfaceProgram, name: string) => {
      world.set(leaf, Surface3D, {
        kind: "standard",
        shader: surfaceHandle(shader),
        subsurfaceMode: "none",
      });
      const writer = spatial.bindUniforms({ world: "presentation", entity: leaf }, shader);
      try {
        writer.commit({ uniforms: {} });
        const plain = await draw(name);
        world.setField(leaf, Surface3D, "subsurfaceMode", "separable");
        const scattered = await draw(name + "-skin");
        return { plain, scattered };
      } finally {
        writer.release();
      }
    };
    const managed = await sampleShader(TEST_SHADOW_RECEIVER, "managed");
    check(
      "a managed PBR receiver softens across the diffuse terminator",
      row(managed.scattered.pixels, 84) > row(managed.plain.pixels, 84) + 8 &&
        managed.scattered.targets?.subsurface === soft.targets?.subsurface,
      { plain: row(managed.plain.pixels, 84), scattered: row(managed.scattered.pixels, 84) },
    );
    // TEST_SHADING sets metalness to one in its materialFactors channel.
    const metal = await sampleShader(TEST_SHADING, "conductor");
    check(
      "a managed pure conductor keeps its entire specular image byte-identical",
      row(metal.plain.pixels, 126) > 180 &&
        metal.plain.png === metal.scattered.png &&
        metal.scattered.targets?.subsurface === soft.targets?.subsurface,
      { plain: row(metal.plain.pixels, 126), scattered: row(metal.scattered.pixels, 126) },
    );
    world.set(leaf, Surface3D, { shader: 0, texture: frame, alphaMode: "mask", alphaCutoff: 0.5 });
    world.setField(leaf, Primitive3D, "kind", "plane");
    world.set(leaf, Transform3D, { x: -0.6, scaleX: 1, scaleY: 1 });
    world.set(solid, Primitive3D, { visible: true });
    world.set(solid, Transform3D, { x: 0.6, z: 0, scaleX: 1, scaleY: 1 });
    world.set(solid, Surface3D, { ...world.get(leaf, Surface3D), color: 0x00ff00 });
    const cards = await draw("cards");
    check(
      "shared cutout materials retain separate tints and leave each hole transparent",
      cards.pixels[leafPixel + 3] === 0 &&
        cards.pixels[4 * (64 * 192 + 134) + 3] === 0 &&
        cards.upper[0]![0]! > 15 &&
        row(cards.pixels, 118, 46) < 5 &&
        cards.pixels[4 * (46 * 192 + 118) + 1]! > 30 &&
        cards.targets!.subsurface === soft.targets!.subsurface,
      {
        left: cards.upper[0],
        right: cards.pixels.slice(4 * (46 * 192 + 118), 4 * (46 * 192 + 119)),
        holes: [cards.leaf, cards.solid],
      },
    );
  } finally {
    stop();
    s.dispose();
  }
  await multisampledScattering();
  await reflectedScattering();
}

async function reflectedScattering() {
  const s = await makeApp(96, 96, { graphics3D: true, aa: "off", deband: false });
  const { world, render } = s;
  try {
    render.setQuality("high");
    world.remove(s.camera, Camera2D);
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 4 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 2 });
    world.add(eye, Environment3D, { toneMapping: "linear" });
    const light = world.spawn();
    addTransform3D(world, light, {});
    world.add(light, Light3D, { kind: "ambient", intensity: Math.PI });
    const mirror = world.spawn();
    addTransform3D(world, mirror, { scaleX: 2, scaleY: 2 });
    world.add(mirror, Primitive3D, { kind: "plane" });
    world.add(mirror, PlanarReflection3D, { resolutionScale: 0.5 });
    // The center of the half-size mirror and the red card share texel (24, 24).
    // Their view depths are close enough to pass the scattering depth test.
    for (const [offset, color, flipped] of [
      [0.5, 0xff0000, false],
      [0, 0x00ff00, true],
    ] as const) {
      const card = world.spawn();
      addTransform3D(world, card, { x: -offset, y: offset, z: 0.04, scaleX: 0.5, scaleY: 0.5 });
      if (flipped) world.set(card, Transform3D, { qy: 1, qw: 0 });
      world.add(card, Primitive3D, { kind: "plane" });
      world.add(card, Surface3D, {
        color,
        side: "front",
        subsurfaceMode: "separable",
        subsurfaceColor: 0xffffff,
        subsurfaceRadius: 0.2,
      });
    }
    await Effect.runPromise(render.prepare("startup"));
    for (const stage of ["prepared", "reused"]) {
      s.frame();
      const image = await s.pixels("display");
      const direct = image.at(24, 24);
      const reflected = image.at(48, 48);
      shots["scatter-mirror-" + stage] = image.png;
      check(
        stage +
          " mirror shades its own green card without sampling the main view's red diffuse buffer",
        direct[0]! > 220 &&
          direct[1]! < 40 &&
          Math.abs(reflected[1]! - direct[0]!) <= 1 &&
          Math.abs(reflected[0]! - direct[1]!) <= 1,
        { direct, reflected },
      );
    }
  } finally {
    s.dispose();
  }
}

async function multisampledScattering() {
  const s = await makeApp(96, 96, {
    graphics3D: true,
    transparent: true,
    antialias: true,
    aa: "off",
    deband: false,
  });
  const { world, render } = s;
  try {
    render.setQuality("high");
    world.remove(s.camera, Camera2D);
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 4 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 1.6 });
    const ball = world.spawn();
    addTransform3D(world, ball, { x: 0.003, y: 0.002 });
    world.add(ball, Primitive3D, { kind: "sphere" });
    world.add(ball, Surface3D, { color: 0, emissive: 0x99bbdd });
    s.frame();
    const plain = await s.pixels("display");
    const before = plain.all();
    shots["scatter-msaa-plain"] = plain.png;
    world.setField(ball, Surface3D, "subsurfaceMode", "separable");
    render.requestFrameDiagnostic();
    s.frame();
    const view = render.consumeFrameDiagnostic()!.resources!.views[0]!;
    const lit = await s.pixels("display");
    shots["scatter-msaa-skin"] = lit.png;
    const after = lit.all();
    let edge = 0,
      mismatches = 0;
    for (let i = 0; i < before.length; i += 4) {
      const alpha = before[i + 3]!;
      if (alpha > 0 && alpha < 255) edge++;
      if (alpha !== after[i + 3] || Math.abs(before[i]! - after[i]!) > 1) mismatches++;
    }
    check(
      "4x MSAA preserves partial coverage and unscattered emission even without a light",
      view.samples === 4 && edge > 80 && mismatches === 0,
      { samples: view.samples, edge, mismatches },
    );
  } finally {
    s.dispose();
  }
}
