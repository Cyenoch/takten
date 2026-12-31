import { Camera2D, Camera3D } from "@takten/camera";
import { Light3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import { Transform3D, addTransform3D } from "@takten/transform";
import { Effect } from "effect";
import { imageAt, type Pixels } from "./images";
import { check, close, shots } from "./report";
import { makeApp } from "./scene";

function images(path: string): Pixels | undefined {
  const pixels = imageAt(path);
  if (pixels) return pixels;
  const size = 128;
  const data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const checker = (x + y) % 2 ? 255 : 0;
      const red =
        path === "checker"
          ? checker
          : path === "height"
            ? 64
            : path === "steps"
              ? x >= 64
                ? 255
                : 0
              : path === "ramp"
                ? x * 2 + 1
                : 0;
      data.set([red, red, red, 255], 4 * (y * size + x));
    }
  return { width: size, height: size, data };
}

const width = 256;
const height = 128;

export async function spatialRelief() {
  const s = await makeApp(width, height, { graphics3D: true, aa: "off", deband: false, images });
  const { render, world, assets } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 4 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 2, far: 4096 });
    const face = world.spawn();
    addTransform3D(world, face, { scaleX: 4, scaleY: 2 });
    world.add(face, Primitive3D, { kind: "plane" });
    const cobbles = assets.texture("cobbles");
    const normal = assets.texture("cobbleNormals");
    const checker = assets.texture("checker");
    const ramp = assets.texture("ramp");
    const heightMap = assets.texture("height");
    const steps = assets.texture("steps");
    const white = assets.texture("white");
    const black = assets.texture("black");
    world.add(face, Surface3D, {
      kind: "basic",
      texture: cobbles,
      wrapU: "repeat",
      wrapV: "repeat",
      uvScaleX: 4,
      uvScaleY: 2,
    });
    await Effect.runPromise(assets.whenLoaded());
    const frame = async (name?: string) => {
      s.frame();
      const image = await s.pixels();
      if (name) shots["relief-" + name] = image.png;
      return image;
    };
    const periodicity = (data: Uint8ClampedArray) => {
      let total = 0;
      for (let y = 0; y < height; y++)
        for (let x = 0; x < 192; x++) {
          const i = (y * width + x) * 4;
          total += Math.abs(data[i]! - data[i + 64 * 4]!);
        }
      return total / (192 * height);
    };
    const repeated = periodicity((await frame("grid")).all());
    world.setField(face, Surface3D, "hexTiling", true);
    const stochastic = periodicity((await frame("hex")).all());
    check(
      "three-tap tiling removes the original 64-pixel repeat",
      repeated < 0.1 && stochastic > 9,
      { repeated, stochastic },
    );
    const pose = (degrees: number) => {
      const half = (degrees * Math.PI) / 360;
      // At 89.9° the plane spans 2.3 km in depth. Keep the full frame between the clip planes.
      world.setField(eye, Transform3D, "z", degrees > 60 ? 2048 : 4);
      world.set(face, Transform3D, {
        qy: -Math.sin(half),
        qw: Math.cos(half),
        scaleX: 4 / Math.cos(2 * half),
      });
    };
    pose(80);
    world.set(face, Surface3D, { texture: checker, uvScaleX: 16, uvScaleY: 8, anisotropy: 1 });
    const grazing = (await frame("grazing")).all().filter((_, i) => i % 4 === 0);
    const min = Math.min(...grazing),
      max = Math.max(...grazing);
    check(
      "80-degree minification stays on the uniform checker mip across every hex edge",
      min >= 186 && max <= 190 && max - min <= 1,
      { min, max, pixels: grazing.length },
    );
    pose(0);
    world.set(face, Surface3D, {
      hexTiling: false,
      texture: white,
      detailMap: black,
      detailFadeEnd: 8,
      uvScaleX: 1,
      uvScaleY: 1,
    });
    const distance = async (z: number) => {
      world.setField(eye, Transform3D, "z", z);
      return (await frame()).at(128, 64)[0]!;
    };
    const near = await distance(3),
      middle = await distance(6),
      far = await distance(9);
    check(
      "albedo detail fades in metres",
      near < 2 && middle > 180 && middle < 195 && far === 255,
      { near, middle, far },
    );
    world.setField(eye, Transform3D, "z", 4);
    const light = world.spawn();
    addTransform3D(world, light);
    world.add(light, Light3D, { kind: "ambient", intensity: Math.PI });
    world.set(face, Surface3D, {
      kind: "standard",
      texture: 0,
      detailMap: 0,
      aoMap: ramp,
      hexTiling: true,
      uvScaleX: 3,
      uvOffsetX: 0.3,
    });
    const occlusion = (await frame()).all();
    world.setField(face, Surface3D, "texture", white);
    const backed = (await frame()).all();
    world.set(face, Surface3D, { texture: 0, uvScaleX: 1, uvOffsetX: 0 });
    const original = (await frame()).all();
    check(
      "hex tiling uses the AO transform even without a color, normal or height map",
      occlusion.every((v, i) => Math.abs(v - backed[i]!) <= 2) &&
        occlusion.some((v, i) => Math.abs(v - original[i]!) > 40),
      [occlusion[0], backed[0], original[0]],
    );
    world.set(face, Surface3D, {
      kind: "standard",
      texture: ramp,
      aoMap: 0,
      hexTiling: false,
      heightMap,
      detailMap: 0,
      parallaxScale: 0.05,
      parallaxSteps: 24,
    });
    for (const tier of ["low", "medium", "high"] as const) {
      render.setQuality(tier);
      for (const angle of [0, 45, 80, 89.9]) {
        pose(angle);
        const theta = (angle * Math.PI) / 180;
        const depth = 1 - 64 / 255;
        const shift =
          tier === "low" ? 0 : (0.05 * depth * Math.sin(theta)) / Math.max(Math.cos(theta), 0.25);
        world.set(face, Surface3D, { parallaxScale: 0, uvOffsetX: -shift });
        const control = (await frame()).at(128, 64);
        world.set(face, Surface3D, { parallaxScale: 0.05, uvOffsetX: 0 });
        const sample = (await frame("pom-" + tier + "-" + angle)).at(128, 64);
        check(
          tier + " relief at " + angle + " degrees matches a bounded analytical ray",
          close([sample], [control]) && sample[0]! > 70 && sample[0]! < 145,
          { control, sample, shift },
        );
      }
    }
    pose(0);
    world.set(light, Transform3D, { qy: Math.sin(Math.PI / 6), qw: Math.cos(Math.PI / 6) });
    world.set(light, Light3D, { kind: "directional", intensity: Math.PI });
    world.set(face, Surface3D, { texture: white, heightMap: steps, parallaxScale: 0.1 });
    const before = (await frame("exposed")).at(114, 64);
    world.setField(face, Surface3D, "parallaxSelfShadow", true);
    const occluded = await frame("shadow");
    const edge = occluded.at(114, 64),
      top = occluded.at(144, 64);
    check(
      "the raised wall blocks the sun in the recess and leaves its top lit",
      before[0]! > 130 && edge[0]! < 5 && close([before], [top]),
      { before, edge, top },
    );
    world.set(face, Surface3D, {
      texture: cobbles,
      normalMap: normal,
      hexTiling: true,
      hexRotation: 0.75,
      heightMap: steps,
      roughnessMap: ramp,
      aoMap: ramp,
      metalnessMap: black,
      detailMap: cobbles,
      detailNormalMap: normal,
      detailScale: 4,
    });
    pose(45);
    const combined = (await frame("combined")).all();
    check(
      "combined relief, tiling and PBR detail preserve lit and shaded fragments",
      combined.some((v, i) => i % 4 === 0 && v > 40) &&
        combined.some((v, i) => i % 4 === 0 && v < 5),
      combined.subarray(0, 16),
    );
  } finally {
    s.dispose();
  }
}
