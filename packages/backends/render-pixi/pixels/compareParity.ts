/**
 * bun packages/backends/render-pixi/pixels/compareParity.ts <folder> [--check]
 * Capture native first to learn the physical window size. --check reuses the original PNGs.
 */
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import sharp from "sharp";
import { motionSteps, parityTiers, type ParityReport, type ParityFrame } from "./spatialParity";

const folder = Bun.argv[2];
if (!folder || (Bun.argv[3] && Bun.argv[3] !== "--check"))
  throw new Error("Usage: bun compareParity.ts <folder> [--check]");
const root = resolve(folder);
const backends = ["native", "webgl2", "webgpu"] as const;
type Backend = (typeof backends)[number];
const read = async (backend: Backend) =>
  (await Bun.file(join(root, backend, "parity.json")).json()) as ParityReport;

if (Bun.argv[3] !== "--check") {
  const native = resolve(import.meta.dir, "../../render-native/src/testing/spatialParity.bench.ts");
  const web = join(import.meta.dir, "run.ts");
  let size = "";
  for (const backend of backends) {
    const output = join(root, backend);
    await mkdir(output, { recursive: true });
    const args =
      backend === "native"
        ? [native, output]
        : [web, "spatial-parity", "--out", output, "--parity-size", size];
    if (backend === "webgpu") args.push("--webgpu");
    const command = Bun.spawn([process.execPath, ...args], {
      stdout: "inherit",
      stderr: "inherit",
    });
    if ((await command.exited) !== 0) throw new Error(backend + " parity capture failed");
    if (backend === "native") {
      const { width, height } = await read(backend);
      size = width + "x" + height;
    }
  }
}

const reports = new Map<Backend, ParityReport>();
for (const backend of backends) reports.set(backend, await read(backend));
const reference = reports.get("native")!;
const { width, height } = reference;
const samples = new Map<string, Buffer>();
const evidence: { name: string; ok: boolean; detail: unknown }[] = [];
function check(name: string, ok: boolean, detail: unknown) {
  evidence.push({ name, ok, detail });
}

function delta(a: Buffer, b: Buffer) {
  let sum = 0,
    square = 0,
    peak = 0,
    outside = 0,
    changed = 0,
    at = 0;
  for (let i = 0; i < a.length; i += 4) {
    let maximum = Math.abs(a[i + 3]! - b[i + 3]!);
    for (let k = 0; k < 3; k++) {
      const gap = Math.abs(a[i + k]! - b[i + k]!);
      sum += gap;
      square += gap * gap;
      maximum = Math.max(maximum, gap);
    }
    if (maximum > peak) {
      peak = maximum;
      at = i / 4;
    }
    if (maximum > 2) changed++;
    if (maximum > 16) outside++;
  }
  const pixels = width * height;
  return {
    mean: sum / (pixels * 3),
    rms: Math.sqrt(square / (pixels * 3)),
    peak,
    x: at % width,
    y: Math.floor(at / width),
    changed,
    outside: outside / pixels,
  };
}

function identity(frame: ParityFrame) {
  const { name, step, tier, pose, camera, projection, exposure, viewport, view } = frame;
  return {
    name,
    step,
    tier,
    pose,
    camera,
    projection,
    exposure,
    viewport,
    seat: view.seat ?? 0,
    world: view.world,
    target: view.target,
    refreshed: view.refreshed,
  };
}

function pixel(image: Buffer, x: number, y: number, z = 0) {
  const column = Math.floor(width / 2 + (x * height) / (6 - z));
  const row = Math.floor(height / 2 - (y * height) / (6 - z));
  const at = (row * width + column) * 4;
  return [...image.subarray(at, at + 3)];
}

// A solid red billboard gives a predicted, subpixel screen trajectory independent of AA.
function center(image: Buffer) {
  const y = Math.floor(height / 2 + (1.92 * height) / 5.7);
  let xSum = 0,
    count = 0;
  for (let x = 0; x < width / 2; x++) {
    const at = (y * width + x) * 4;
    if (image[at]! > Math.max(image[at + 1]!, image[at + 2]!) + 48) {
      count++;
      xSum += x + 0.5;
    }
  }
  return count ? xSum / count : NaN;
}

const names = reference.frames.map((frame) => frame.name);
if (!names.length || new Set(names).size !== names.length)
  throw new Error("Missing or duplicate native samples");
for (const backend of backends) {
  const report = reports.get(backend)!;
  const label = (name: string) => backend + " " + name;
  const frames = new Map(report.frames.map((frame) => [frame.name, frame]));
  const picture = (name: string) => {
    const data = samples.get(label(name));
    if (!data) throw new Error("Missing image " + label(name));
    return data;
  };
  check(
    label("matched captures"),
    report.width === width &&
      report.height === height &&
      isDeepStrictEqual(
        names,
        report.frames.map((frame) => frame.name),
      ),
    { width: report.width, height: report.height, count: report.frames.length },
  );
  for (const original of reference.frames) {
    const { name } = original;
    const frame = frames.get(name);
    if (!frame) throw new Error("Missing sample " + label(name));
    const { data, info } = await sharp(join(root, backend, name + ".png"))
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (info.width !== width || info.height !== height || info.channels !== 4)
      throw new Error(label(name) + " has unexpected physical dimensions");
    samples.set(label(name), data);
    check(
      label(name) + " camera, step, quality and exposure",
      frame.backend === backend &&
        frame.view.camera === frame.camera &&
        frame.view.quality?.tier === frame.tier &&
        frame.view.quality.samples === 1 &&
        isDeepStrictEqual(identity(frame), identity(original)),
      identity(frame),
    );
    for (const other of backends) {
      if (other === backend) break;
      const comparison = delta(data, samples.get(other + " " + name)!);
      // Bound both average error and isolated edge disagreement at native resolution.
      check(
        other + " / " + label(name),
        comparison.mean <= 3 && comparison.rms <= 10 && comparison.outside <= 0.02,
        comparison,
      );
    }
  }

  const surface = picture("surface");
  const same = (left: string, right: string) => {
    const diff = delta(picture(left), picture(right));
    check(label(left + " repeats " + right), diff.peak <= 1, diff);
  };
  same("surface", "warm");
  same("surface", "restored");
  for (const [x, y, expected] of [
    [0, 0, [20, 34, 53]],
    [0, 0.73, [255, 112, 56]],
    [0.67, 0, [0, 255, 0]],
    [-0.76, 0, [0, 255, 255]],
  ] as const) {
    const color = pixel(surface, x, y);
    check(
      label("mask, paint, receiver layer and blocker at " + x + "," + y),
      expected.every((v, i) => Math.abs(v - color[i]!) <= 2),
      color,
    );
  }
  for (const [index, expected] of [
    [255, 0, 0],
    [170, 203, 0],
    [0, 0, 255],
    [255, 255, 255],
  ].entries()) {
    const color = pixel(surface, index - 1.5, -1.92, 0.3);
    check(
      label("sheet cell " + index),
      expected.every((v, k) => Math.abs(v - color[k]!) <= 2),
      color,
    );
  }
  for (const [a, b] of [
    ["surface", "paint"],
    ["paint", "bare"],
    ["surface", "moved"],
    ["surface", "limited"],
  ] as const) {
    const diff = delta(picture(a), picture(b));
    check(label(a + " differs from " + b), diff.changed >= width * height * 0.001, diff);
  }
  const paths = frames.get("surface")!.view.surfaces!;
  check(
    label("material paths and optional normal"),
    paths.materials.includes("lit") &&
      paths.materials.includes("unlit") &&
      paths.materials.includes("physical") &&
      paths.decals.filter((row) => row.status === "normal").length === 2 &&
      paths.decals.some((row) => row.status === "color" && row.reason === "unlit") &&
      paths.particles === 4,
    paths,
  );
  const limited = frames.get("limited")!;
  check(
    label("triangle limit"),
    limited.view.surfaces?.particles === 2 &&
      limited.particleOutputs?.layers[0]?.reason === "triangles" &&
      limited.particleOutputs.layers[0].admitted === 2,
    limited.particleOutputs,
  );
  const empty = frames.get("released")!;
  check(
    label("retired marks and particles"),
    empty.view.surfaces?.decals.length === 0 &&
      empty.view.surfaces.particles === 0 &&
      !empty.particleOutputs?.layers.length,
    empty.view.surfaces,
  );
  const orthographic = frames.get("orthographic")!.view.quality!;
  check(
    label("orthographic defocus"),
    orthographic.effects.some(
      (e) => e.kind === "dof" && e.status === "skipped" && e.reason === "orthographic",
    ),
    orthographic,
  );

  for (const tier of parityTiers) {
    const still = tier + "-still";
    const first = frames.get(still)!;
    const quality = first.view.quality!;
    check(
      label(tier + " effect admission"),
      quality.requestedAA === "auto" &&
        quality.aa === (tier === "low" ? "fxaa" : "smaa") &&
        ["dof", "bloom", "color", "lut", "vignette"].every((kind) =>
          quality.effects.some(
            (effect) =>
              effect.kind === kind &&
              (tier === "low" && (kind === "bloom" || kind === "dof")
                ? effect.status === "skipped" && effect.reason === "tier"
                : effect.status === "applied"),
          ),
        ),
      quality,
    );
    same(still, tier + "-repeat");
    same(still, tier + "-return");
    for (const step of motionSteps) {
      const name = tier + "-move-" + step;
      const sample = frames.get(name)!;
      const measured = center(picture(name));
      const expected = width / 2 + ((-1.5 - step * 0.0375) * height) / 5.7;
      check(
        label(name + " projected center"),
        sample.step === first.step + step && Math.abs(expected - measured) <= 1.1,
        { expected, measured },
      );
    }
  }
  for (const effect of ["DepthOfField", "Bloom", "ColorAdjust", "Vignette", "lut", "aa"]) {
    const diff = delta(picture("high-return"), picture("without-" + effect));
    check(label(effect + " changes the image"), diff.changed > 0, diff);
  }
}
const failures = evidence.filter((item) => !item.ok);
await Bun.write(
  join(root, "comparison.json"),
  JSON.stringify(
    { width, height, samples: names.length, checks: evidence.length, failures, evidence },
    null,
    2,
  ),
);
process.stdout.write(
  JSON.stringify(
    {
      width,
      height,
      samples: names.length,
      checks: evidence.length,
      failures: failures.length,
      first: failures.slice(0, 6),
    },
    null,
    2,
  ) + "\n",
);
if (failures.length) process.exitCode = 1;
