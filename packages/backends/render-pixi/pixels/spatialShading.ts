import { Camera2D, Camera3D } from "@takten/camera";
import { Environment3D, Fog3D, Light3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import { surfaceHandle, type SurfaceProgram } from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { makeApp } from "./scene";
import { check } from "./report";

declare const TEST_SHADING: SurfaceProgram;

function pattern(path: string) {
  const width = 256,
    height = 128;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const x = i % width,
      y = Math.floor(i / width);
    const nx = 0.18 * Math.sin(x * 1.2) * Math.cos(y * 0.8);
    const pixel =
      path === "sky"
        ? [255, 255, 255, 255]
        : path === "steep"
          ? [254, 128, 142, 255]
          : path === "flat"
            ? [128, 128, 255, 255]
            : [128 + 127 * nx, 128, 255, 255];
    data.set(pixel, i * 4);
  }
  return { width, height, data };
}

export async function shading() {
  let deband = false;
  const width = 512,
    height = 256;
  const s = await makeApp(width, height, {
    graphics3D: "presentation",
    presentationEntities: 32,
    images: pattern,
    deband: () => deband,
    aa: "off",
  });
  const { assets, render } = s;
  const world = s.app.presentation;
  try {
    s.world.remove(s.camera, Camera2D);
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 4 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 2 });
    const panel = world.spawn();
    addTransform3D(world, panel, { scaleX: 4, scaleY: 2 });
    world.add(panel, Primitive3D, { kind: "plane" });
    world.add(panel, Surface3D, { kind: "basic", color: 0x7d7d7d });
    world.add(eye, Fog3D, { mode: "height", density: 0.15, falloff: 1, color: 0x888888 });
    const sample = async () => {
      s.app.frame(0);
      return (await s.pixels()).all();
    };
    s.frame();
    const off = await sample();
    deband = true;
    const on = await sample(),
      again = await sample();
    deband = false;
    const raw = await sample();
    let changed = 0,
      drift = 0;
    for (let i = 0; i < raw.length; i += 4) {
      const diff = on[i]! - off[i]!;
      changed += Number(diff !== 0);
      drift += diff;
    }
    check(
      "deterministic display dither breaks up shallow fog steps and disabling restores exact bytes",
      changed > 10000 &&
        Math.abs(drift) < width * height * 0.15 &&
        on.every((v, i) => v === again[i]) &&
        off.every((v, i) => v === raw[i]),
      { changed, drift },
    );
    world.remove(eye, Fog3D);
    const lamp = world.spawn();
    addTransform3D(world, lamp, { qy: 0.04, qw: Math.sqrt(1 - 0.04 ** 2) });
    world.add(lamp, Light3D, { kind: "directional", intensity: 0.12 });
    const normalMap = assets.texture("bumps"),
      steep = assets.texture("steep"),
      flat = assets.texture("flat"),
      sky = assets.texture("sky");
    world.set(panel, Surface3D, { kind: "standard", metalness: 1, roughness: 0.08, normalMap });
    await Effect.runPromise(assets.whenLoaded());
    const stats = async (quality: "low" | "high" | "medium", roll: number) => {
      render.setQuality(quality);
      world.set(eye, Transform3D, { qz: Math.sin(roll / 2), qw: Math.cos(roll / 2) });
      const pixels = await sample();
      let energy = 0,
        variation = 0,
        peak = 0;
      for (let y = 64; y < 192; y++)
        for (let x = 280; x < 360; x++) {
          const i = (y * width + x) * 4;
          const v = pixels[i]!;
          energy += v;
          peak = Math.max(peak, v);
          variation += Math.abs(v - pixels[i + 4]!) + Math.abs(v - pixels[i + width * 4]!);
        }
      return { energy, variation, peak };
    };
    const { spatial } = render;
    if (spatial.kind !== "rendered") throw new Error("expected rendered materials");
    for (const managed of [false, true]) {
      if (managed) {
        world.set(panel, Surface3D, { normalMap: 0, shader: surfaceHandle(TEST_SHADING) });
        spatial
          .bindUniforms({ world: "presentation", entity: panel }, TEST_SHADING)
          .commit({ uniforms: {} });
      }
      const base = await stats("low", 0);
      const medium = await stats("medium", 0);
      const high = await stats("high", 0);
      const roll = await stats("high", Math.PI / 4);
      check(
        (managed ? "managed" : "standard") +
          " normal variance reduces specular spikes at both rolls",
        base.peak > 100 &&
          high.energy > 0 &&
          medium.variation < base.variation &&
          high.variation < base.variation &&
          roll.variation < base.variation * 1.3,
        { base, medium, high, roll },
      );
    }
    world.set(eye, Transform3D, { qz: 0, qw: 1 });
    world.set(panel, Surface3D, { normalMap, shader: 0, roughness: 0.08, kind: "physical" });
    world.set(panel, Primitive3D, { kind: "sphere" });
    world.set(panel, Transform3D, { scaleX: 1.7, scaleY: 1.7, scaleZ: 1.7 });
    const orbit = async (quality: "low" | "high") => {
      render.setQuality(quality);
      let peak = 0,
        variation = 0,
        energy = 0,
        spikes = 0;
      let previous: Uint8ClampedArray | undefined;
      for (const yaw of [-0.02, 0, 0.02]) {
        world.set(eye, Transform3D, {
          x: 4 * Math.sin(yaw),
          z: 4 * Math.cos(yaw),
          qy: Math.sin(yaw / 2),
          qw: Math.cos(yaw / 2),
        });
        const frame = await sample();
        for (let i = 0; i < frame.length; i += 4) {
          peak = Math.max(peak, frame[i]!);
          energy += frame[i]!;
          if (previous) {
            const delta = frame[i]! - previous[i]!;
            variation += delta * delta;
            if (Math.abs(delta) > 100) spikes++;
          }
        }
        previous = frame;
      }
      // Compare jumps per unit of reflected light. Filtering spreads the highlight
      // over more pixels and recovers energy previously lost to 8-bit clipping.
      return { peak, variation: variation / energy, energy, spikes: spikes / energy };
    };
    const smooth = await orbit("high"),
      unfiltered = await orbit("low");
    check(
      "filtered metallic sphere stays stable during a camera orbit",
      unfiltered.peak > 100 &&
        smooth.peak > 0 &&
        smooth.variation < unfiltered.variation * 0.8 &&
        smooth.spikes < unfiltered.spikes * 0.8,
      { smooth, unfiltered },
    );
    world.set(eye, Transform3D, { x: 0, z: 4, qy: 0, qw: 1 });
    world.set(lamp, Light3D, { intensity: 0 });
    world.add(eye, Environment3D, { image: sky, toneMapping: "linear" });
    world.set(panel, Transform3D, { scaleX: 1.5, scaleY: 1.5, scaleZ: 1.5 });
    world.set(panel, Primitive3D, { kind: "cylinder" });
    const highlight = async (normalMap: number) => {
      world.set(panel, Surface3D, { normalMap, shader: 0, color: 0xffffff, roughness: 0.25 });
      const pixels = await sample();
      return [256, 285, 316, 338].map((x) => pixels[4 * (width * 128 + x)]!);
    };
    const neutral = await highlight(0);
    const straight = await highlight(flat);
    const below = await highlight(steep);
    check(
      "cylinder reflections vanish below the geometric horizon and remain intact on flat normals",
      neutral[0]! > 170 &&
        straight.every((v, i) => Math.abs(v - neutral[i]!) < 4) &&
        below[0]! < 15,
      { neutral, straight, below },
    );
    // A pure metal under a uniform white sky isolates reflected indirect light.
    // The flat texture's red channel supplies 128/255 material visibility.
    world.set(panel, Transform3D, { scaleX: 4, scaleY: 2 });
    world.set(panel, Primitive3D, { kind: "plane" });
    world.set(panel, Surface3D, {
      kind: "standard",
      normalMap: 0,
      color: 0x999999,
      metalness: 1,
      roughness: 0.08,
      aoMap: flat,
    });
    const block = world.spawn();
    addTransform3D(world, block, { x: -0.2, z: 0.25, scaleX: 0.4, scaleY: 1, scaleZ: 0.5 });
    world.add(block, Primitive3D, { kind: "box" });
    const reflection = async (aoMapIntensity: number, aoStrength: number) => {
      world.set(panel, Surface3D, { aoMapIntensity });
      world.set(eye, Environment3D, { aoStrength });
      const pixels = await sample();
      const red = (x: number) => pixels[4 * (128 * width + x)]!;
      return { crease: red(264), open: red(400) };
    };
    const linear = (value: number) => ((value / 255 + 0.055) / 1.055) ** 2.4;
    for (const label of ["standard", "managed"]) {
      if (label === "managed") {
        world.set(panel, Surface3D, { shader: surfaceHandle(TEST_SHADING) });
        spatial
          .bindUniforms({ world: "presentation", entity: panel }, TEST_SHADING)
          .commit({ uniforms: {} });
      }
      for (const quality of ["medium", "high"] as const) {
        render.setQuality(quality);
        const clear = await reflection(0, 0);
        const mapped = await reflection(1, 0);
        const both = await reflection(1, 1);
        const retained = linear(mapped.open) / linear(clear.open);
        check(
          label + " metal combines map and " + quality + " GTAO at the crease",
          retained > 0.54 &&
            retained < 0.71 &&
            mapped.crease > both.crease + 4 &&
            mapped.open === both.open,
          { clear, mapped, both, retained },
        );
      }
    }
    // Single application of specular occlusion and multi-bounce at albedo 0.31855.
    // Changing the viewing angle reverses the roughness dependence at N.V = 0.25.
    world.remove(block, Primitive3D);
    world.set(panel, Surface3D, { shader: 0 });
    const ratios = [];
    for (const cosine of [1, 0.25]) {
      world.set(panel, Transform3D, {
        qy: Math.sqrt((1 - cosine) / 2),
        qw: Math.sqrt((1 + cosine) / 2),
      });
      for (const roughness of [0.08, 0.5]) {
        world.setField(panel, Surface3D, "roughness", roughness);
        const open = await reflection(0, 0);
        const mapped = await reflection(1, 0);
        ratios.push(linear(mapped.crease) / linear(open.crease));
      }
    }
    const reference = [0.6814, 0.6048, 0.5503, 0.6035];
    const error = Math.max(...ratios.map((value, i) => Math.abs(value - reference[i]!)));
    check(
      "specular AO varies with material roughness and viewing angle, maximum error " +
        error.toFixed(4),
      error < 0.02,
      { ratios, reference },
    );
    const hash = s.world.stateHash();
    spatial.inspectDeblocking?.({ mode: "diff" });
    render.setQuality("low");
    await sample();
    spatial.inspectDeblocking?.();
    check(
      "quality and block inspection preserve the simulation hash",
      s.world.stateHash() === hash,
      hash,
    );
  } finally {
    s.dispose();
  }
}
