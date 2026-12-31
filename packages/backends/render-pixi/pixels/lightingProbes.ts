import { Camera3D } from "@takten/camera";
import {
  Decal3D,
  Environment3D,
  Light3D,
  LightProbeVolume3D,
  Model3D,
  ModelAnimation3D,
  Primitive3D,
  replaceLightProbeSource,
  sampleLightProbe3D,
  Surface3D,
  tryLightProbeSource,
} from "@takten/graphics3d";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { distribute, field } from "./lightingClusters";
import { check } from "./report";
import { BACKEND, fetchFile, makeApp } from "./scene";
import { capture, compareLighting, mountPanel, rgb } from "./spatialLighting";

async function wallFaces() {
  const s = await makeApp(80, 64, { graphics3D: true, presentationEntities: 16 });
  const { world, app, assets } = s;
  try {
    const { eye, panel } = field(s);
    world.set(eye, Camera3D, { height: 0.2, near: 0.01, far: 80 });
    // Green confirms the receiver is present even where the baked red channel must be dark.
    const ambient = world.spawn();
    addTransform3D(world, ambient);
    world.add(ambient, Light3D, { kind: "ambient", color: 0x00ff00, intensity: 0.1 });
    const volume = await mountPanel(s, 0, "wall.probes");
    const slopes = assets.texture("slopes");
    await Effect.runPromise(assets.whenLoaded());
    world.set(panel, Transform3D, {
      qy: Math.SQRT1_2,
      qw: Math.SQRT1_2,
      scaleX: 0.5,
      scaleY: 0.5,
    });
    for (const side of [1, -1]) {
      const rotation = { qy: side * Math.SQRT1_2, qw: Math.SQRT1_2 };
      for (const normalMap of [0, slopes]) {
        const name = (side > 0 ? "front" : "back") + (normalMap ? "-normal" : "-flat");
        world.set(panel, Surface3D, { side: "double", normalMap });
        const draw = (x: number, distance = 0.2) => {
          world.set(eye, Transform3D, { ...rotation, x: x + side * distance, z: 0 });
          world.set(panel, Transform3D, { x: x + 0.05 });
          app.presentation.set(volume, Transform3D, { x });
          const suffix = distance === 0.2 ? "" : "-" + distance;
          return capture(s, "lighting-wall-" + name + "-" + x + suffix);
        };
        const origin = await draw(0);
        const left = rgb(origin, 26, 32)[0];
        const right = rgb(origin, 54, 32)[0];
        const green = rgb(origin, 40, 32)[1];
        check(
          name + " samples only its side of the wall",
          green > 0.02 &&
            (side > 0
              ? Math.max(left, right) > 0.1 && (!normalMap || Math.abs(left - right) > 0.04)
              : origin.rgba.every((value, i) => i % 4 !== 0 || value <= 2)),
          { left, right, green },
        );
        for (const offset of [64, 256])
          compareLighting(
            name + " keeps its irradiance at " + offset + " m",
            await draw(offset),
            origin,
          );
        compareLighting(name + " with the camera 34.1 m away", await draw(0, 34.1), origin);
        // A small receiver behind the panel forces instancing without changing the image.
        const other = world.spawn();
        addTransform3D(world, other, {
          x: 0.2 - side * 0.01,
          qy: Math.SQRT1_2,
          qw: Math.SQRT1_2,
          scaleX: 0.02,
          scaleY: 0.02,
        });
        world.add(other, Primitive3D, { kind: "plane", receiveShadow: true });
        world.add(other, Surface3D, { side: "double", normalMap });
        const batch = await draw(0.15, side < 0 ? 34.1 : 70);
        const instances = batch.diagnostic.spatial!.views[0]!.instances;
        check(name + " shares a batch", instances === 2, { instances });
        compareLighting(name + " keeps the same side when instanced", batch, origin);
        world.destroyImmediate(other);
      }
    }
  } finally {
    s.dispose();
  }
}

async function publishedReceivers() {
  const s = await makeApp(240, 160, {
    graphics3D: true,
    presentationEntities: 16,
    published: await (await fetch("/published.json")).json(),
  });
  const { world, assets } = s;
  try {
    const { eye, panel } = field(s);
    const volume = await mountPanel(s, 0, "open.probes");
    // Hold the same skeletal pose and framing so only the sampled room changes.
    world.destroyImmediate(panel);
    world.setField(eye, Camera3D, "height", 0.5);
    const actor = world.spawn();
    addTransform3D(world, actor, {
      y: -0.1,
      qy: Math.SQRT1_2,
      qw: Math.SQRT1_2,
      scaleX: 0.0025,
      scaleY: 0.0025,
      scaleZ: 0.0025,
    });
    world.add(actor, Model3D, { source: assets.asset("model3d", "Fox.glb") });
    world.add(actor, ModelAnimation3D, { clip: "Walk", seconds: 0.25, playing: false });
    await Effect.runPromise(assets.whenLoaded());
    await Effect.runPromise(s.render.prepare());
    const crossing: number[] = [];
    let skinned = 0;
    for (let i = 0; i <= 8; i++) {
      const x = i / 16 - 0.25;
      world.setField(actor, Transform3D, "x", x);
      world.setField(eye, Transform3D, "x", x);
      const image = await capture(s, i % 4 === 0 ? "lighting-crossing-" + i : undefined);
      skinned = image.diagnostic.spatial!.skinnedVertices ?? 0;
      let red = 0;
      for (let y = 0; y < 160; y++) for (let x = 0; x < 240; x++) red += rgb(image, x, y)[0];
      crossing.push(red);
    }
    const first = crossing[0]!;
    const gain = crossing[8]! - first;
    check(
      "a skinned actor crosses an open partition with continuous diffuse bounce",
      skinned > 0 &&
        first > 1 &&
        gain > first * 0.15 &&
        crossing.every((value, i) => Math.abs((value - first) / gain - i / 8) < 0.04),
      { skinned, crossing },
    );

    // The model's second UV set mirrors the red and blue halves of the lightmap.
    world.destroyImmediate(actor);
    world.setField(eye, Transform3D, "x", 0);
    world.setField(eye, Camera3D, "height", 2);
    const model = world.spawn();
    addTransform3D(world, model);
    world.add(model, Model3D, { source: assets.asset("model3d", "film-small.glb") });
    world.add(model, Surface3D, {
      slot: "Finish",
      kind: "physical",
      lightMap: assets.texture("two-lights.png"),
      lightMapIntensity: Math.PI,
    });
    await Effect.runPromise(assets.whenLoaded());
    await Effect.runPromise(s.render.prepare());
    const mapped = await capture(s, "lighting-model-uv1");
    s.app.presentation.set(volume, LightProbeVolume3D, { enabled: false });
    compareLighting("the model lightmap excludes probe lighting", mapped, await capture(s));
    s.app.presentation.set(volume, LightProbeVolume3D, { enabled: true });
    world.setField(model, Surface3D, "lightMap", 0);
    const bounce = rgb(await capture(s), 160, 80);
    const left = rgb(mapped, 60, 80);
    const right = rgb(mapped, 180, 80);
    check(
      "the model uses mirrored UV1 lighting and resumes probe sampling when the map is removed",
      left[0] > 0.7 && left[2] < 0.1 && right[2] > 0.7 && right[0] < 0.1 && bounce[0] > 0.15,
      { left, right, bounce },
    );
  } finally {
    s.dispose();
  }
}

export async function lightingProbes() {
  await wallFaces();
  await publishedReceivers();
  const s = await makeApp(240, 160, { graphics3D: true, presentationEntities: 16 });
  const { world, app, assets } = s;
  try {
    const { eye, panel } = field(s);
    world.set(eye, Camera3D, { height: 2 });
    const ambient = world.spawn();
    addTransform3D(world, ambient);
    world.add(ambient, Light3D, { kind: "ambient", intensity: 0.1 });
    const plain = await capture(s, "lighting-ambient");
    const volume = await mountPanel(s);
    const data = tryLightProbeSource(app, "panel")!;
    const sealed = await capture(s, "lighting-sealed", {
      pixel: { world: "game", camera: eye, x: 128, y: 80 },
    });
    const baked = sealed.diagnostic.spatial!.views[0]!.lighting;
    compareLighting(
      "a probe pixel inspection leaves the next draw intact",
      await capture(s),
      sealed,
    );
    const base = rgb(plain, 128, 80)[0];
    const right = rgb(sealed, 128, 80);
    const left = rgb(sealed, 112, 80);
    const outside = rgb(sealed, 220, 80);
    // 20 cm between samples, one metre between probe centres. Unrestricted interpolation
    // would deliver about 40% of the red light to the opposite side of the partition.
    check(
      "a red diffuse bounce stops at the thin wall and the end of the volume",
      base > 0.015 &&
        right[0] - base > 0.25 &&
        right[1] - base < 0.02 &&
        right[2] - base < 0.01 &&
        Math.abs(left[0] - base) < 0.005 &&
        Math.abs(outside[0] - base) < 0.005,
      { base, left, right, outside },
    );
    check(
      "probe diagnostics identify the sampled volume and valid near-side weights",
      baked?.probes.some(
        (row) => row.entity === volume && row.decision === "admitted" && row.validCount === 8,
      ) === true &&
        baked.pixel?.status === "measured" &&
        baked.pixel.reference?.probe?.entity === volume &&
        baked.pixel.reference.probe.weights.every((weight, i) =>
          i % 2 ? weight > 0.2 : weight === 0,
        ),
      { probes: baked?.probes, pixel: baked?.pixel },
    );

    const turn = async (angle: number) => {
      world.set(panel, Transform3D, {
        x: 0.5,
        scaleX: 0.65,
        qy: Math.sin(angle / 2),
        qw: Math.cos(angle / 2),
      });
      const frame = await capture(s);
      const normal = { x: Math.sin(angle), y: 0, z: Math.cos(angle) };
      const response = sampleLightProbe3D(data, { x: 0.5, y: 0, z: 0 }, normal);
      return {
        observed: rgb(frame, 160, 80)[0] - base,
        expected: (0.4 * response.irradiance.x) / Math.PI,
      };
    };
    const facing = await turn(1.2);
    const away = await turn(-1.2);
    check(
      "turning a moving receiver changes the directional response of the bake",
      facing.observed > 2 * away.observed &&
        away.observed > 0.02 &&
        [facing, away].every((row) => Math.abs(row.observed - row.expected) < 0.03),
      { facing, away },
    );
    world.set(panel, Transform3D, { x: 0, scaleX: 16, qy: 0, qw: 1 });
    app.presentation.set(volume, Transform3D, { x: -0.5 });
    const shifted = await capture(s);
    check(
      "moving the volume moves both the wall and outer boundary",
      rgb(shifted, 112, 80)[0] > base + 0.25 && Math.abs(rgb(shifted, 180, 80)[0] - base) < 0.005,
      [rgb(shifted, 112, 80), rgb(shifted, 180, 80)],
    );
    app.presentation.set(volume, Transform3D, { x: 0, scaleX: 0 });
    const collapsed = await capture(s);
    const skipped = collapsed.diagnostic.spatial!.views[0]!.lighting?.probes[0];
    check(
      "a collapsed volume is excluded from the current view",
      skipped?.entity === volume && skipped.decision === "degenerate",
      skipped ?? null,
    );
    compareLighting("a zero scale preserves the surrounding light", collapsed, plain);
    app.presentation.set(volume, Transform3D, { scaleX: 1 });
    compareLighting(
      "the original probe returns as soon as its scale recovers",
      await capture(s),
      sealed,
    );
    replaceLightProbeSource(app, "panel", undefined);
    const withdrawn = await capture(s);
    compareLighting("withdrawing stale probe data restores the environment", withdrawn, plain);
    const opened = await (await fetchFile("open.probes")).bytes();
    replaceLightProbeSource(app, "panel", opened);
    const open = await capture(s, "lighting-open");
    const replacement = await (await fetchFile("blue.probes")).bytes();
    replaceLightProbeSource(app, "panel", replacement);
    const blue = await capture(s, "lighting-blue");
    const changed = rgb(blue, 128, 80);
    check(
      "removing the wall admits bounce and replacing the panel exchanges its color",
      rgb(open, 112, 80)[0] > base + 0.12 &&
        changed[2] > base + 0.25 &&
        changed[0] < base + 0.01 &&
        rgb(blue, 112, 80)[2] < base + 0.005,
      { open: rgb(open, 112, 80), changed },
    );
    await s.loseGpu();
    compareLighting("replacement probe data survives device recovery", await capture(s), blue);
    let error: string | undefined;
    try {
      replaceLightProbeSource(app, "panel", opened.subarray(0, 4));
    } catch (cause) {
      if (!(cause instanceof Error)) throw cause;
      error = cause.message;
    }
    const failed = await capture(s);
    const missing = failed.diagnostic.spatial!.views[0]!.lighting?.probes[0];
    check(
      "a truncated replacement identifies the broken source and withdraws the old volume",
      error?.includes("panel") === true &&
        missing?.entity === volume &&
        missing.decision === "missing",
      { error, missing },
    );
    compareLighting(
      "the first draw after a failed replacement keeps the environment",
      failed,
      plain,
    );
    replaceLightProbeSource(app, "panel", await (await fetchFile("signed.probes")).bytes());
    const signed = rgb(await capture(s), 120, 80);
    check(
      "negative L2 ringing preserves ambient light while the positive lobe survives",
      Math.abs(signed[0] - base) < 0.005 && signed[1] > base + 0.2,
      { base, signed },
    );
    world.set(panel, Surface3D, { lightMap: assets.texture("white"), lightMapIntensity: 0.1 });
    await Effect.runPromise(assets.whenLoaded());
    const mapped = await capture(s);
    const surface = rgb(mapped, 120, 80);
    check(
      "the baked white surface contributes its own irradiance",
      surface[0] > base + 0.02 && Math.abs(surface[1] - surface[0]) < 0.005,
      { base, surface },
    );
    app.presentation.set(volume, LightProbeVolume3D, { enabled: false });
    compareLighting("a baked surface excludes the active probe", mapped, await capture(s));
    app.presentation.set(volume, LightProbeVolume3D, { enabled: true });
    world.setField(panel, Surface3D, "lightMap", 0);
    replaceLightProbeSource(app, "panel", replacement);

    // Keep the same material and shadow configuration while swapping traversal modes.
    world.set(eye, Camera3D, { height: 8 });
    world.set(eye, Environment3D, { image: assets.texture("white"), intensity: 0.08 });
    world.set(panel, Surface3D, {
      kind: "physical",
      texture: assets.texture("cobbles"),
      normalMap: assets.texture("cobbleNormals"),
      emissiveMap: assets.texture("halves"),
      emissive: 0x081008,
      clearcoat: 0.35,
    });
    const lamps = distribute(s, 64);
    for (let i = 0; i < 2; i++) {
      world.set(lamps[i]!, Light3D, { castShadow: true, range: 6, intensity: 2 });
      world.set(lamps[i]!, Transform3D, { x: i ? -1 : 1, y: 0, z: 3 });
    }
    const block = world.spawn();
    addTransform3D(world, block, { x: 0, y: 0, z: 1.5 });
    world.add(block, Primitive3D, { castShadow: true });
    world.add(block, Surface3D, { texture: assets.texture("frame"), alphaMode: "mask" });
    for (const [i, path] of ["yellow", "magenta", "quad"].entries()) {
      const mark = world.spawn();
      addTransform3D(world, mark, { x: (i - 1) * 2, y: 1, z: 0.1 });
      world.add(mark, Decal3D, {
        texture: assets.texture(path),
        normalMap: assets.texture("level"),
      });
    }
    await Effect.runPromise(assets.whenLoaded());
    const packed = await capture(s, "lighting-maps", {
      pixel: { world: "game", camera: eye, x: 134, y: 80 },
    });
    world.set(eye, Environment3D, { localLights: "direct" });
    const direct = await capture(s, "lighting-maps-reference");
    compareLighting(
      "mapped physical surfaces, environment, decals, probes and two shadow maps agree with direct traversal",
      packed,
      direct,
    );
    const gl = BACKEND === "webgl2" ? s.canvas.getContext("webgl2") : null;
    const limits = s.devices.at(-1)?.limits;
    const units = gl
      ? gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS)
      : limits?.maxSampledTexturesPerShaderStage;
    const lighting = packed.diagnostic.spatial!.views[0]!.lighting;
    app.presentation.set(volume, LightProbeVolume3D, { enabled: false });
    const noBounce = await capture(s, "lighting-maps-no-bounce");
    const change = rgb(packed, 134, 80)[2] - rgb(noBounce, 134, 80)[2];
    check(
      "the mapped receiver still samples the blue probe with three normal decals",
      change > 0.03 &&
        lighting?.pixel?.status === "measured" &&
        lighting.pixel.reference?.probe?.entity === volume &&
        !lighting.pixel.reference.probe.skipped,
      { change, skipped: lighting?.skippedProbeMaterials, pixel: lighting?.pixel },
    );
    check(
      "the mixed view admits all local lamps and its probe within the sampler budget",
      units >= 16 &&
        lighting?.lights.filter(
          (l) => l.decision === "admitted" && (l.kind === "point" || l.kind === "spot"),
        ).length === 64 &&
        lighting.lights.filter((l) => l.shadow === "mapped").length === 2 &&
        (lighting.cost.probeBytes ?? 0) > 0 &&
        lighting.probes.some((p) => p.decision === "admitted") &&
        rgb(packed, 120, 60)[0] > 0.01,
      { units, shadows: lighting?.shadows, probes: lighting?.probes, cost: lighting?.cost },
    );
  } finally {
    s.dispose();
  }
}
