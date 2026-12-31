import { Camera2D, Camera3D } from "@takten/camera";
import { Environment3D, Light3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import { bindVolumeTexture, type VolumeTextureOptions } from "@takten/particles";
import { Bloom, type GpuBackend } from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { check, close, shots } from "./report";
import { BACKEND, makeApp } from "./scene";

export const width = 256;
const height = 96;

function rejection(run: () => void) {
  try {
    run();
    return "";
  } catch (error) {
    return String(error);
  }
}

function smokeGrid() {
  const size = 48;
  const data = new Uint8Array(size ** 3 * 4);
  for (let z = 0; z < size; z++) {
    for (let y = 0; y < size; y++) {
      const t = (y + 0.5) / size;
      for (let x = 0; x < size; x++) {
        const u = (x + 0.5) / size - 0.5;
        const v = (z + 0.5) / size - 0.5;
        const drift = 0.09 * Math.sin(t * 11) + 0.06 * Math.cos(t * 19);
        const radius = Math.hypot(u - drift, v);
        const wisp = 0.72 + 0.28 * Math.sin(26 * u + 17 * t) * Math.cos(18 * v - 11 * t);
        const density = Math.max(0, 1 - radius / (0.14 + 0.25 * t)) * Math.sin(t * Math.PI) * wisp;
        const at = (x + (y + z * size) * size) * 4;
        data[at + 1] = Math.round(255 * Math.min(1, density * Math.max(0, 5 - 10 * t)));
        data[at + 2] = Math.round(255 * density);
      }
    }
  }
  return { width: size, height: size, depth: size, data };
}

// A sloping boundary has exactly k dense slices in column k. Uniform midpoints
// hit a half-density boundary when k modulo eight is four (trilinear filtering).
function banding(pixels: Uint8ClampedArray) {
  let error = 0;
  let midpointError = 0;
  for (let k = 1; k <= 128; k++) {
    const hits = Math.floor(k / 8) + (k % 8 === 4 ? 0.5 : Number(k % 8 > 4));
    const reference = Math.exp((-2 * k) / 128);
    let sum = 0;
    for (let y = 16; y < 80; y++) {
      const blue = pixels[(y * width + 63 + k) * 4 + 2]! / 255;
      sum += ((blue + 0.055) / 1.055) ** 2.4;
    }
    error += Math.abs(sum / 64 - reference);
    midpointError += Math.abs(Math.exp((-2 * hits) / 16) - reference);
  }
  return { mean: error / 128, midpoint: midpointError / 128 };
}

// Two metres of unit density. Red measures emission, green measures
// scattering and the background blue measures transmission independently.
const slab: VolumeTextureOptions = {
  width: 2,
  height: 2,
  depth: 2,
  data: new Uint8Array(32).fill(255),
  min: { x: -2, y: -1, z: -1 },
  size: { x: 4, y: 2, z: 2 },
  layer: 0,
  fire: 0xff0000,
  smoke: 0x00ff00,
  emission: 0.2,
  extinction: 1,
  lighting: 1,
  samples: 16,
};

export async function volumeTexture(backend: GpuBackend = BACKEND) {
  const s = await makeApp(width, height, { graphics3D: true, backend, deband: false });
  const { world, render, app } = s;
  const frames = new Map<string, Uint8ClampedArray>();
  const allocations: number[] = [];
  const live = new Set<number>();
  const stop = render.traceResources(({ owner, kind, id }) => {
    if (owner !== "spatial.volume.texture") return;
    if (kind === "create") {
      allocations.push(id);
      live.add(id);
    }
    if (kind === "release" || kind === "loss") live.delete(id);
  });
  function bind(options: VolumeTextureOptions) {
    const handle = bindVolumeTexture(app, options);
    if (!handle) throw new Error("missing volume texture on " + backend);
    return handle;
  }
  async function capture(label: string) {
    app.frame(0);
    const image = await s.pixels("display");
    const pixels = image.all();
    frames.set(label, pixels);
    shots["volume-" + label + "-" + backend] = image.png;
    return { center: image.at(128, 48), at: image.at, pixels };
  }
  try {
    if (render.backend !== backend) throw new Error("missing 3D texture path on " + backend);
    render.setQuality("high");
    world.remove(s.camera, Camera2D);
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 4 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 3, near: 0.1, far: 12 });
    const wall = world.spawn();
    addTransform3D(world, wall, { z: -2, scaleX: 8, scaleY: 3 });
    world.add(wall, Primitive3D, { kind: "plane" });
    world.add(wall, Surface3D, { kind: "basic", color: 0x0000ff });
    const sun = world.spawn();
    addTransform3D(world, sun, { qy: 1, qw: 0 });
    world.add(sun, Light3D, { kind: "directional" });
    await Effect.runPromise(render.prepare("startup"));
    app.frame(0);
    const baseline = render.renderResources();
    const invalid = [
      rejection(() => bind({ ...slab, data: slab.data.subarray(4) })),
      rejection(() => bind({ ...slab, width: 257 })),
      rejection(() => bind({ ...slab, width: 256, height: 256, depth: 17 })),
      rejection(() => bind({ ...slab, anisotropy: NaN })),
    ];
    check(
      backend + " rejects malformed voxel data, size and phase before allocation",
      ["volume.data", "width", "1048576", "anisotropy"].every((key, i) =>
        invalid[i]!.includes(key),
      ),
      invalid,
    );
    const first = bind({ ...slab, samples: 128 });
    const second = bind({ ...slab, samples: 128 });
    const full = rejection(() => bind({ ...slab, samples: 1 }));
    check(
      backend + " bounds the sum of ray samples across live volumes",
      full.includes("256 samples"),
      full,
    );
    first.release();
    second.release();
    const culled = bind({ ...slab, min: { x: 12, y: -1, z: -1 } });
    app.frame(0);
    const unseen = render.renderResources();
    check(
      backend + " an offscreen grid has no resident texture or depth copy before its first draw",
      unseen.textures.live === baseline.textures.live &&
        unseen.views[0]!.opaqueCopies === 0 &&
        allocations.length === 0,
      { baseline: baseline.textures, unseen: unseen.textures },
    );
    culled.release();
    const samples = [];
    for (const steps of [1, 16, 128]) {
      const data = slab.data.slice();
      const volume = bind({ ...slab, samples: steps, data });
      data.fill(0);
      samples.push((await capture("slab-" + steps)).center);
      volume.release();
    }
    // T = exp(-2), E = 0.2(1-T), isotropic single scattering = (1-T)/(4 pi).
    check(
      backend + " one, sixteen and 128 steps agree with analytic emission and extinction",
      samples.every((color) => close([color], [[115, 74, 103]])),
      samples,
    );
    const faint = bind({ ...slab, samples: 128, extinction: 1e-7 });
    const thin = await capture("thin");
    check(
      backend +
        " optically thin steps preserve emission below single-precision attenuation resolution",
      close([thin.center], [[170, 0, 255]]),
      thin.center,
    );
    faint.release();
    // At the peak the normalized phase is (1 + |g|) / (4 pi (1 - |g|)^2).
    world.setField(sun, Light3D, "intensity", 0.01);
    const peaks = [];
    for (const anisotropy of [-2, 2]) {
      const field = bind({ ...slab, anisotropy });
      world.set(sun, Transform3D, anisotropy > 0 ? { qy: 1, qw: 0 } : { qy: 0, qw: 1 });
      peaks.push((await capture(anisotropy > 0 ? "forward-peak" : "backward-peak")).center);
      field.release();
    }
    check(
      backend + " clamps both phase peaks to the finite value at |g| = 0.95",
      peaks.every((color) => close([color], [[115, 194, 103]])),
      peaks,
    );
    world.setField(sun, Light3D, "intensity", 1);
    const plume = bind({ ...slab, anisotropy: 0.6 });
    const back = await capture("backlit");
    const active = render.renderResources();
    const allocation = allocations.at(-1)!;
    const count = allocations.length;
    check(
      backend + " counts the linear 3D data once while sampling the shared depth",
      active.textures.live === baseline.textures.live + 1 &&
        active.textures.estimatedBytes ===
          baseline.textures.estimatedBytes + slab.data.byteLength &&
        active.views[0]!.opaqueCopies === 1,
      { baseline, active },
    );
    world.set(sun, Transform3D, { qy: 0, qw: 1 });
    const front = await capture("frontlit");
    world.set(sun, Transform3D, { qy: 1, qw: 0 });
    check(
      backend + " a backlit g=0.6 plume scatters forward at the normalized phase value",
      close(
        [back.center, front.center],
        [
          [115, 216, 103],
          [115, 27, 103],
        ],
      ),
      { back: back.center, front: front.center },
    );
    // Only the selected sun uses g. The fill contributes 1/(4 pi) per unit intensity.
    const fill = world.spawn();
    addTransform3D(world, fill);
    world.add(fill, Light3D, { kind: "directional", priority: -1 });
    const ambient = world.spawn();
    addTransform3D(world, ambient);
    world.add(ambient, Light3D, { kind: "ambient", intensity: 0.1 });
    world.setField(sun, Light3D, "intensity", 0.5);
    const primary = await capture("primary-back");
    world.setField(fill, Light3D, "priority", 1);
    const swapped = await capture("primary-front");
    check(
      backend + " phase follows view light priority while the ambient term stays isotropic",
      close(
        [primary.center, swapped.center],
        [
          [115, 187, 103],
          [115, 102, 103],
        ],
      ),
      { primary: primary.center, swapped: swapped.center },
    );
    world.remove(fill, Light3D);
    world.remove(ambient, Light3D);
    world.setField(sun, Light3D, "intensity", 1);
    render.setQuality("low");
    const ldr = await capture("ldr");
    check(
      backend + " a low-tier linear RGBA8 target retains a sub-white volume",
      !render.renderResources().views[0]!.hdr && close([ldr.center], [back.center]),
      ldr.center,
    );
    render.setQuality("high");
    world.setField(wall, Transform3D, "z", 0);
    const partial = await capture("half");
    world.setField(wall, Transform3D, "z", 1.1);
    const blocked = await capture("blocked");
    check(
      backend + " the opaque wall clips the integration interval",
      close(
        [partial.center, blocked.center],
        [
          [100, 188, 163],
          [0, 0, 255],
        ],
      ),
      { partial: partial.center, blocked: blocked.center },
    );
    world.setField(wall, Transform3D, "z", -2);
    // From inside the slab the near plane leaves 0.9 m on axis. At (160.5,48.5)
    // the distance grows by 1/cos(theta), with cos(theta) = 0.828017.
    world.set(eye, Camera3D, { projection: "perspective", fovY: Math.PI / 2 });
    world.setField(eye, Transform3D, "z", 0);
    world.set(wall, Transform3D, { scaleX: 14, scaleY: 6 });
    const inside = await capture("inside");
    const oblique = inside.at(160, 48);
    check(
      backend +
        " perspective rays inside the plume use the near plane and each ray's scattering angle",
      close(
        [inside.center, oblique],
        [
          [97, 183, 171],
          [102, 109, 157],
        ],
      ),
      { center: inside.center, oblique },
    );
    world.setField(eye, Transform3D, "z", 4);
    world.set(eye, Camera3D, { projection: "orthographic", layerMask: 2 });
    world.set(wall, Primitive3D, { layer: 1 });
    const hidden = await capture("hidden");
    check(
      backend + " a masked volume requests no depth capture",
      close([hidden.center], [[0, 0, 255]]) &&
        render.renderResources().views[0]!.opaqueCopies === 0,
      hidden.center,
    );
    world.set(eye, Camera3D, { layerMask: 3 });
    const edited = slab.data.slice();
    for (let i = 2; i < edited.length; i += 4) edited[i] = 0;
    plume.update(edited);
    edited.fill(0);
    const badUpdate = rejection(() => plume.update(edited.subarray(4)));
    const fire = await capture("fire");
    check(
      backend + " a malformed update preserves the last committed zero-extinction field",
      badUpdate.includes("volume.data") && close([fire.center], [[170, 0, 255]]),
      { badUpdate, fire: fire.center },
    );
    const updated = render.renderResources();
    check(
      backend + " lighting, visibility and voxel edits reuse the uploaded volume",
      live.has(allocation) &&
        allocations.length === count &&
        updated.textures.live === active.textures.live,
      { active: active.textures, updated: updated.textures, allocation, allocations },
    );
    const hash = world.stateHash();
    await s.loseGpu();
    await Effect.runPromise(render.prepare());
    const restored = await capture("restored");
    check(
      backend + " device replacement restores updated volume data at the same simulation step",
      render.backend === backend &&
        world.stateHash() === hash &&
        fire.pixels.every((v, i) => v === restored.pixels[i]) &&
        live.size === 1 &&
        !live.has(allocation) &&
        allocations.length === count + 1,
      { restored: restored.center, hash, after: world.stateHash(), allocation, allocations },
    );
    plume.release();
    plume.release();
    const retired = rejection(() => plume.update(slab.data));
    const released = await capture("released");
    const after = render.renderResources();
    check(
      backend + " release retires the 3D texture and its opaque depth copy",
      retired.includes("released") &&
        live.size === 0 &&
        close([released.center], [[0, 0, 255]]) &&
        baseline.textures.live === after.textures.live &&
        baseline.targets.live === after.targets.live &&
        after.views[0]!.opaqueCopies === 0,
      { retired, before: baseline, after },
    );
    const wedge = new Uint8Array(128 * 128 * 4);
    for (let x = 0; x < 128; x++) for (let z = 0; z <= x; z++) wedge[(128 * z + x) * 4 + 2] = 255;
    const ramp = { ...slab, width: 128, height: 1, depth: 128, data: wedge, lighting: 0 };
    const slope = bind(ramp);
    const jittered = await capture("jitter");
    const repeat = await capture("repeat");
    const error = banding(jittered.pixels);
    check(
      backend +
        " 16-step IGN transmission error " +
        error.mean.toFixed(6) +
        " vs midpoint " +
        error.midpoint.toFixed(6),
      error.mean < error.midpoint * 0.2 && jittered.pixels.every((v, i) => v === repeat.pixels[i]),
      error,
    );
    slope.release();
    // A large world origin must not quantize the jitter or the march steps.
    const offset = 524288;
    world.setField(eye, Transform3D, "z", offset + 4);
    world.setField(wall, Transform3D, "z", offset - 2);
    const distant = bind({ ...ramp, min: { ...slab.min, z: offset + slab.min.z } });
    const translated = await capture("translated");
    const difference = translated.pixels.reduce(
      (peak, code, i) => Math.max(peak, Math.abs(code - jittered.pixels[i]!)),
      0,
    );
    check(
      backend +
        " translating the camera and wedge preserves transmission, maximum error " +
        difference,
      difference <= 1,
      difference,
    );
    distant.release();
    world.setField(eye, Transform3D, "z", 4);
    world.setField(wall, Transform3D, "z", -2);
    world.set(wall, Surface3D, { color: 0x071225 });
    const light = world.spawn();
    addTransform3D(world, light, { x: -1.5, z: -1.5, scaleX: 0.3, scaleY: 0.3, scaleZ: 0.3 });
    world.add(light, Primitive3D, { kind: "sphere" });
    world.add(light, Surface3D, { color: 0, emissive: 0xffc073, emissiveIntensity: 12 });
    world.add(eye, Environment3D, { toneMapping: "neutral" });
    world.add(eye, Bloom, { threshold: 1, intensity: 0.45, spread: 0.45, requireHdr: true });
    const smoke = bind({
      ...slab,
      ...smokeGrid(),
      min: { x: -1.25, y: -1.25, z: -1.25 },
      size: { x: 2.5, y: 2.5, z: 2.5 },
      fire: 0xff640e,
      smoke: 0x74b2ef,
      emission: 6,
      extinction: 3,
      anisotropy: 0.6,
    });
    const lit = await capture("plume");
    world.set(eye, Bloom, { enabled: false });
    const unfiltered = await capture("plume-no-bloom");
    world.set(sun, Transform3D, { qy: 0, qw: 1 });
    const reversed = await capture("plume-front");
    const halo = (48 * width + 89) * 4;
    const haze = (35 * width + 128) * 4 + 2;
    check(
      backend + " smoke, fire and an HDR sun share the same linear Bloom pass",
      lit.pixels[halo]! > unfiltered.pixels[halo]! + 20 &&
        unfiltered.pixels[haze]! > reversed.pixels[haze]! + 40,
      {
        halo: [lit.pixels[halo], unfiltered.pixels[halo]],
        haze: [unfiltered.pixels[haze], reversed.pixels[haze]],
      },
    );
    smoke.release();
    return frames;
  } finally {
    stop();
    s.dispose();
  }
}
