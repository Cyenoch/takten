import { Camera2D, Camera3D } from "@takten/camera";
import { Environment3D, Light3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import {
  Bloom,
  ColorAdjust,
  type GpuBackend,
  settleSpatialLighting,
  Vignette,
} from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { check, close, shots } from "./report";
import { BACKEND, makeApp } from "./scene";

export const width = 256;
const height = 64;

async function transfer(backend: GpuBackend) {
  const s = await makeApp(width, height, { backend });
  try {
    if (s.render.backend !== backend) throw new Error("missing planar transfer on " + backend);
    s.render.setQuality("high");
    const levels = [0, 5, 10, 11, 32, 64, 128, 255];
    for (const [i, value] of levels.entries())
      s.sprite("white", 16 + 32 * i, 32, 32, height, 0, { tint: value * 0x010101 });
    await Effect.runPromise(s.assets.whenLoaded());
    s.world.add(s.camera, ColorAdjust, { exposure: -1 });
    s.frame();
    const image = await s.pixels("display");
    // IEC 61966-2-1 decode, halve the light, then encode. Includes both transfer knees.
    const reference = [0, 3, 5, 6, 20, 44, 92, 188];
    const actual = levels.map((_, i) => image.at(16 + 32 * i, 32)[0]!);
    const error = Math.max(...actual.map((v, i) => Math.abs(v - reference[i]!)));
    check(backend + " one-stop sRGB ramp, maximum error " + error, error <= 1, {
      actual,
      reference,
    });
    shots["transfer-" + backend] = image.png;
    return image.all();
  } finally {
    s.dispose();
  }
}

async function movingHighlight(backend: GpuBackend, frames: Map<string, Uint8ClampedArray>) {
  const s = await makeApp(width, height, {
    graphics3D: true,
    backend,
    deband: false,
    antialias: true,
  });
  try {
    const { world, render } = s;
    if (render.backend !== backend) throw new Error("missing HDR coverage on " + backend);
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 2 });
    world.add(eye, Camera3D, { projection: "orthographic", height });
    world.add(eye, Environment3D, { toneMapping: "linear", exposure: 0.025 });
    world.add(eye, Bloom, { threshold: 1, knee: 0, intensity: 2, spread: 0.6, requireHdr: true });
    const sun = world.spawn();
    addTransform3D(world, sun);
    // Normal-incidence white metal gives I / (4π r⁴ E), where the r188 DFG table
    // has single-scatter energy E = 0.91169977 at roughness r = 0.5 and N.V = 1.
    world.add(sun, Light3D, {
      kind: "directional",
      intensity: 40 * 4 * Math.PI * 0.5 ** 4 * 0.91169977,
    });
    const point = world.spawn();
    addTransform3D(world, point, { y: -0.5 });
    world.add(point, Primitive3D, { kind: "plane" });
    world.add(point, Surface3D, { color: 0xffffff, metalness: 1, roughness: 0.5 });
    const radiance = [];
    const energy: number[] = [];
    const peaks: number[] = [];
    for (let i = 0; i <= 8; i++) {
      world.setField(point, Transform3D, "x", 0.5 + i / 2);
      const pixel = { camera: eye, world: "game" as const, x: 128 + Math.floor(i / 2), y: 32 };
      const request = render.requestFrameDiagnostic(undefined, { pixel });
      s.app.frame(0);
      const report = request.consume()!;
      const view = report.spatial!.views[0]!;
      const quality = view.quality!;
      if (!quality.hdr || quality.samples !== 4)
        throw new Error("the moving highlight needs 4x HDR coverage");
      const image = await s.pixels("display");
      await settleSpatialLighting(report);
      request.cancel();
      const sample = view.lighting?.pixel;
      if (sample?.status !== "measured" || sample.encoding !== "linear")
        throw new Error("missing linear specular readback: " + JSON.stringify(sample));
      radiance.push(sample.color);
      const pixels = image.all();
      frames.set("bloom-" + i, pixels);
      if (i <= 2) shots["bloom-" + i + "-" + backend] = image.png;
      // Drop the whole row containing the reflector, measuring only its halo in linear light.
      let sum = 0;
      let peak = 0;
      for (let p = 0; p < pixels.length; p += 4) {
        if (Math.floor(p / (4 * width)) === height / 2) continue;
        const v = pixels[p]! / 255;
        sum += v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        peak = Math.max(peak, pixels[p]!);
      }
      peaks.push(peak);
      energy.push(sum);
    }
    const error = Math.max(
      ...radiance.flatMap((rgb, i) => rgb.map((v) => Math.abs(v - (i % 2 ? 20 : 40)))),
    );
    check(
      backend +
        " linear specular radiance 40 and 20 at full and half coverage, maximum error " +
        error,
      error < 0.1,
      radiance,
    );
    const variation = Math.max(...energy) / Math.min(...energy) - 1;
    const high = Math.max(...peaks);
    const low = Math.min(...peaks);
    check(
      backend +
        " half-pixel Bloom, halo peaks " +
        low +
        "–" +
        high +
        ", energy variation " +
        (variation * 100).toFixed(2) +
        "%",
      low > 25 && high < 100 && high - low <= 4 && variation < 0.08,
      { energy, peaks },
    );
  } finally {
    s.dispose();
  }
}

export async function radiance(backend: GpuBackend = BACKEND) {
  const frames = new Map<string, Uint8ClampedArray>();
  frames.set("transfer", await transfer(backend));
  await movingHighlight(backend, frames);
  const s = await makeApp(width, height, { graphics3D: true, backend, deband: false });
  const { world, render } = s;
  async function capture(label: string) {
    s.app.frame(0);
    const image = await s.pixels("display");
    shots[label + "-" + backend] = image.png;
    frames.set(label, image.all());
    return image;
  }
  try {
    if (render.backend !== backend) throw new Error("missing spatial output on " + backend);
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 4 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 1 });
    world.add(eye, Environment3D);
    const sun = world.spawn();
    addTransform3D(world, sun, { z: 2 });
    // At normal incidence the dielectric interface reflects 4% before Lambert shading.
    world.add(sun, Light3D, { kind: "directional", intensity: Math.PI / 0.96 });
    for (const [i, color] of [0xb00000, 0x00b000, 0x0000b0].entries()) {
      const item = world.spawn();
      addTransform3D(world, item, { x: i - 1.5, scaleX: 0.75, scaleY: 0.75, scaleZ: 0.75 });
      world.add(item, Primitive3D, { kind: "plane" });
      world.add(item, Surface3D, { color });
    }
    const sphere = world.spawn();
    addTransform3D(world, sphere, { x: 1.5, scaleX: 0.75, scaleY: 0.75, scaleZ: 0.75 });
    world.add(sphere, Primitive3D, { kind: "sphere" });
    world.add(sphere, Surface3D, { color: 0, emissive: 0xff3800, emissiveIntensity: 12 });
    await Effect.runPromise(render.prepare("startup"));
    // Include the small direct specular term in the reference (12.011, 0.486, 0.011).
    const expected = {
      neutral: [254, 209, 206],
      agx: [255, 218, 196],
      aces: [255, 233, 182],
      linear: [255, 185, 27],
    };
    for (const mapping of ["neutral", "agx", "aces", "linear"] as const) {
      world.set(eye, Environment3D, { toneMapping: mapping });
      const picture = await capture("tone-" + mapping);
      const samples = [32, 96, 160, 224].map((x) => picture.at(x, 32));
      if (mapping === "neutral") {
        check(
          backend + " PBR Neutral keeps saturated sunlit diffuse colors",
          close(samples.slice(0, 3), [
            [176, 2, 2],
            [2, 176, 2],
            [2, 2, 176],
          ]),
          samples,
        );
      }
      check(
        backend + " " + mapping + " maps an emissive highlight above 8",
        close([samples[3]!], [expected[mapping]]),
        samples,
      );
      world.add(eye, Vignette, { strength: 0.5, radius: 0.8 });
      const display = await capture("display-" + mapping);
      check(
        backend + " " + mapping + " survives the display-linear path",
        close([display.at(224, 32)], [samples[3]!]),
        display.at(224, 32),
      );
      world.remove(eye, Vignette);
      if (mapping === "neutral" || mapping === "agx") {
        world.setField(sphere, Surface3D, "emissiveIntensity", 32);
        const shoulder = (await capture("shoulder-" + mapping)).at(224, 32);
        check(
          backend +
            " " +
            mapping +
            " desaturates the brighter sphere while retaining warm channel order",
          shoulder[0]! >= shoulder[1]! &&
            shoulder[1]! > shoulder[2]! &&
            shoulder[2]! > samples[3]![2]! + 20 &&
            shoulder[1]! < 250,
          { previous: samples[3], shoulder },
        );
        world.setField(sphere, Surface3D, "emissiveIntensity", 12);
      }
    }
    return frames;
  } finally {
    s.dispose();
  }
}
