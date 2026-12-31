import { Camera2D, Camera3D } from "@takten/camera";
import {
  bindWeatherSurface3D,
  buildingSpaces3D,
  Light3D,
  PlanarReflection3D,
  Primitive3D,
  Surface3D,
  Terrain3D,
  TerrainSurface3D,
  weatherGround3D,
  windField3D,
} from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import type { SurfaceProgram } from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { Quaternion, Vector3 } from "three";
import { check, close, shots } from "./report";
import { makeApp } from "./scene";

declare const TEST_BANK: SurfaceProgram;

const survey = { columns: 2, rows: 2, width: 12, depth: 12, heights: Array(9).fill(0) };

function face(from: Vector3, to: Vector3) {
  const {
    x: qx,
    y: qy,
    z: qz,
    w: qw,
  } = new Quaternion().setFromUnitVectors(from, to.clone().normalize());
  return { qx, qy, qz, qw };
}

export async function spatialGround() {
  const s = await makeApp(256, 192, {
    published: await (await fetch("/published.json")).json(),
    graphics3D: "presentation",
    presentationEntities: 24,
    aa: "off",
    deband: false,
    terrain: { survey },
    terrainMaterial: TEST_BANK,
  });
  const { assets, render } = s;
  const world = s.app.presentation;
  try {
    s.world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    const down = { qx: -Math.SQRT1_2, qw: Math.SQRT1_2 };
    addTransform3D(world, eye, { ...down, y: 4 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 4, clearColor: 0 });
    const bed = world.spawn();
    addTransform3D(world, bed);
    world.add(bed, Terrain3D, { source: "survey" });
    world.add(bed, Surface3D, {
      texture: assets.texture("halves.png"),
      color: 0xa4a495,
      uvScaleX: 1 / 12,
      uvScaleY: 1 / 12,
      uvOffsetX: 0.5,
      uvOffsetY: 0.5,
    });
    world.add(bed, TerrainSurface3D, { layers: assets.texture("ground.layers.png"), tileSize: 1 });
    const sun = world.spawn();
    addTransform3D(world, sun, { qx: -0.5, qw: Math.sqrt(0.75) });
    world.add(sun, Light3D, { kind: "directional", intensity: 2.4 });
    await Effect.runPromise(assets.whenLoaded());
    await Effect.runPromise(render.prepare());
    const ground = weatherGround3D(
      [
        {
          id: "bed",
          kind: "terrain",
          floor: 0,
          field: survey,
          local: affine3D.identity(),
          material: "soil",
        },
      ],
      buildingSpaces3D({ slabs: [] }),
      { porosity: { soil: 0.5 } },
    );
    const cover = bindWeatherSurface3D(world, eye);
    const frame = async (name: string, relief: number, snowCover = 0) => {
      world.setField(bed, TerrainSurface3D, "relief", relief);
      cover.update(
        { wind: windField3D(0, { x: 0, z: 0 }), wetness: 0, snowCover, rain: 0, snow: 0 },
        ground,
        { x: 0, y: 0, z: 0 },
      );
      s.frame();
      const image = await s.pixels();
      if (name) shots["bank-" + name] = image.png;
      return image;
    };
    for (const [name, height, tilt] of [
      ["near", 2, 90],
      ["distant", 10, 90],
      ["oblique", 2, 15],
    ] as const) {
      const pitch = (tilt * Math.PI) / 180;
      world.set(eye, Transform3D, {
        y: 8 * Math.sin(pitch),
        z: 8 * Math.cos(pitch),
        qx: -Math.sin(pitch / 2),
        qw: Math.cos(pitch / 2),
      });
      world.setField(eye, Camera3D, "height", height);
      const flat = (await frame("", 0)).all();
      const dry = await frame(name, 0.7);
      const pixels = dry.all();
      const changed = pixels.filter((value, i) => Math.abs(value - flat[i]!) > 4).length;
      const left = dry.at(70, 96),
        right = dry.at(186, 96);
      const snow = await frame("", 0.7, 1);
      check(
        name + " shows distinct painted materials, relief and weather on the same ground",
        left[0]! > left[1]! + 30 &&
          right[1]! > right[0]! + 30 &&
          changed > 2500 &&
          snow.at(70, 96)[2]! > left[2]! + 60 &&
          snow.at(186, 96)[2]! > right[2]! + 60,
        { left, right, changed, snow: snow.at(70, 96) },
      );
    }
    cover.release();
    world.set(eye, Transform3D, { ...down, y: 6, z: 0 });
    world.setField(eye, Camera3D, "height", 9);
    world.set(sun, Light3D, { kind: "ambient", intensity: Math.PI });
    world.set(bed, Surface3D, {
      texture: assets.texture("reference.srgba.png"),
      color: 0xffffff,
      roughness: 220 / 255,
    });
    const empty = assets.texture("empty.srgba.png");
    const pair = assets.texture("pair.srgba.png");
    const first = assets.texture("band0.srgba.png");
    const last = assets.texture("band1.srgba.png");
    const half = assets.texture("half.srgba.png");
    const checker = assets.texture("weight-checker.srgba.png");
    const level = assets.texture("level.layers.png");
    const bump = assets.texture("bump.layers.png");
    const cavity = assets.texture("cavity.layers.png");
    const relief = assets.texture("relief.layers.png");
    world.remove(bed, TerrainSurface3D);
    const albedoLayers = assets.texture("bank.layers.png");
    await Effect.runPromise(assets.whenLoaded());
    s.frame();
    const control = await s.pixels();
    const colors = Array.from({ length: 8 }, (_, i) => control.at(16 + i * 32, 96));
    const red = colors[0]!;
    check(
      "the reference stripe is lit and each of its eight colors is distinct",
      red[0]! > 200 && red[1]! < 70 && new Set(colors.map((rgb) => rgb.join())).size === 8,
      colors,
    );
    world.set(bed, Surface3D, { texture: half, kind: "basic" });
    s.frame();
    const paint = await s.pixels();
    shots["splat-color"] = paint.png;
    const swatches = [paint.at(32, 96), paint.at(224, 96)];
    check(
      "the same straight image used as paint keeps sRGB color even at zero alpha",
      close(swatches, [
        [128, 0, 0],
        [0, 0, 128],
      ]),
      swatches,
    );
    world.set(bed, Surface3D, { texture: 0, kind: "standard", roughness: 1 });
    world.add(bed, TerrainSurface3D, {
      albedoLayers,
      layers: bump,
      splatMap: first,
      splatMap2: last,
      tileSize: 1,
      blendWidth: 0.1,
      relief: 1,
    });
    await Effect.runPromise(assets.whenLoaded());
    const read = async (name: string) => {
      s.frame();
      const image = await s.pixels();
      shots["splat-" + name] = image.png;
      return image;
    };
    for (const tier of ["high", "medium", "low"] as const) {
      render.setQuality(tier);
      const view = await read(tier);
      const row = colors.map((_, i) => view.at(16 + i * 32, 96));
      check(
        tier + " selects exactly the admitted RGBA weight channels and falls back to the base",
        close(
          row,
          colors.map((rgb, i) => (i < 4 || tier === "high" ? rgb : red)),
        ),
        { row, colors },
      );
    }
    render.setQuality("high");
    world.set(bed, TerrainSurface3D, { albedoLayers: level, blendWidth: 0.25 });
    for (const bank of [1, 2]) {
      world.set(bed, TerrainSurface3D, {
        splatMap: bank === 1 ? half : empty,
        splatMap2: bank === 2 ? half : 0,
      });
      const mixed = await read("half-" + bank);
      const row = [32, 96, 160].map((x) => mixed.at(x, 96));
      check(
        "bank " + bank + " blends each RGB weight 50/50 with alpha at byte value 128",
        close(row, [colors[7]!, colors[7]!, colors[7]!]),
        { row, expected: colors[7] },
      );
    }
    // A 32 × 32 mask covers 16 × 16 pixels. Each mip texel averages red 64 and 192.
    world.setField(eye, Camera3D, "height", 144);
    world.set(bed, TerrainSurface3D, { splatMap: checker, splatMap2: 0 });
    const mip = (await read("weight-mip")).at(128, 96);
    check("weight mips average red to the constant alpha of 128", close([mip], [colors[7]!]), mip);
    world.setField(eye, Camera3D, "height", 9);
    world.set(bed, TerrainSurface3D, { albedoLayers, splatMap: half });
    const blue = (await read("zero-alpha")).at(224, 96);
    check("blue weight 128 survives zero alpha", close([blue], [colors[2]!]), blue);
    world.set(bed, TerrainSurface3D, { splatMap: pair, blendWidth: 0.1 });
    const prepareError = () =>
      Effect.runPromise(
        Effect.match(render.prepare(), { onFailure: (error) => error.detail, onSuccess: () => "" }),
      );
    world.setField(bed, TerrainSurface3D, "blendWidth", 0);
    const widthError = await prepareError();
    world.setField(bed, TerrainSurface3D, "blendWidth", 0.1);
    world.setField(bed, Surface3D, "terrainBlendRange", -1);
    const rangeError = await prepareError();
    world.setField(bed, Surface3D, "terrainBlendRange", 0);
    check(
      "preparation rejects direct ECS edits before terrain division and contact smoothstep",
      widthError.includes("entity " + bed) &&
        widthError.includes("TerrainSurface3D.blendWidth") &&
        rangeError.includes("entity " + bed) &&
        rangeError.includes("Surface3D.terrainBlendRange"),
      { widthError, rangeError },
    );
    await Effect.runPromise(render.prepare());
    world.setField(eye, Camera3D, "height", 1.5);
    render.requestFrameDiagnostic();
    const stone = await read("crevices");
    const resident = render.consumeFrameDiagnostic()!.spatial!;
    assets.release([half]);
    s.frame();
    render.requestFrameDiagnostic();
    s.frame();
    const retired = render.consumeFrameDiagnostic()!.spatial!;
    const bytes = resident.textureBytes - retired.textureBytes;
    const mips = resident.mipBytes! - retired.mipBytes!;
    check(
      "releasing the shared image frees both 8×8 textures and their mip chains",
      bytes === 2 * (64 + 16 + 4 + 1) * 4 && mips === 2 * (16 + 4 + 1) * 4,
      { bytes, mips },
    );
    const raised = stone.at(192, 64),
      gap = stone.at(144, 64);
    check(
      "raised stone excludes grass, recessed mortar admits it",
      close([raised, gap], [red, colors[1]!]),
      { raised, gap },
    );
    world.set(bed, TerrainSurface3D, { splatMap: empty, layers: cavity });
    const dark = (await read("occluded")).at(128, 96);
    check(
      "the packed AO channel occludes indirect lighting",
      dark.every((channel) => channel < 3),
      dark,
    );
    const up = new Vector3(0, 1, 0),
      forward = new Vector3(0, 0, 1);
    world.set(bed, TerrainSurface3D, { layers: relief, splatMap: empty });
    world.set(sun, Light3D, { kind: "directional", intensity: 1.4 });
    for (const axis of ["x", "y", "z"] as const) {
      for (const sign of [-1, 1]) {
        const n = new Vector3();
        n[axis] = sign;
        const tangent = axis === "x" ? up : new Vector3(1, 0, 0);
        world.set(bed, Transform3D, face(up, n));
        world.set(eye, Transform3D, { ...face(forward, n), x: n.x * 4, y: n.y * 4, z: n.z * 4 });
        const measure = async (direction: Vector3, name?: string) => {
          world.set(sun, Transform3D, face(forward, direction));
          s.frame();
          const image = await s.pixels();
          if (name) shots[name] = image.png;
          return image.at(128, 96)[0]!;
        };
        const label = (sign < 0 ? "minus-" : "plus-") + axis;
        const towards = await measure(n.clone().add(tangent), "cliff-" + label);
        const away = await measure(n.clone().sub(tangent));
        const back = await measure(n.clone().negate());
        check(
          label + " retains outward lighting and the positive tangent slope",
          towards > 130 && towards > away + 60 && back < 3,
          { towards, away, back },
        );
      }
    }
    world.set(bed, Transform3D, face(up, forward));
    world.set(eye, Transform3D, { ...face(forward, forward), x: 0, y: 0, z: 4 });
    world.set(sun, Transform3D, face(forward, forward));
    world.set(bed, TerrainSurface3D, { layers: bump, splatMap: pair, hexTiling: true });
    const patterned = (await read("cliff")).all();
    const toRed = patterned.filter((value, i) => i % 4 === 0 && value > 100).length;
    const toGreen = patterned.filter((value, i) => i % 4 === 1 && value > 100).length;
    check(
      "a vertical cliff preserves both raised stone and recessed mortar in world space",
      toRed > 6000 && toGreen > 6000,
      { toRed, toGreen },
    );
    world.set(bed, Transform3D, face(up, up));
    world.set(bed, TerrainSurface3D, { splatMap: empty, hexTiling: false });
    const oblique = { qx: -Math.sin(Math.PI / 8), qw: Math.cos(Math.PI / 8) };
    world.set(eye, Transform3D, { ...oblique, y: 4.5, z: 4 });
    world.setField(eye, Camera3D, "height", 2);
    world.set(sun, Transform3D, down);
    const rock = world.spawn();
    addTransform3D(world, rock, { y: 0.5, z: -0.5, scaleX: 1.5 });
    world.add(rock, Primitive3D, { kind: "box" });
    world.add(rock, Surface3D, { color: 0x2040f0 });
    const contact = async (range: number) => {
      world.setField(rock, Surface3D, "terrainBlendRange", range);
      render.requestFrameDiagnostic();
      s.frame();
      const view = render.consumeFrameDiagnostic()!.spatial!.views[0]!;
      const image = await s.pixels();
      shots["splat-contact-" + range] = image.png;
      // The projected foot is y = 96 + 48 / sqrt(2). Read the last covered pixel above it.
      const offset = (129 * 256 + 128) * 4;
      return {
        foot: Array.from(image.all().subarray(offset, offset + 3)),
        top: image.at(128, 42),
        land: image.at(128, 137),
        surface: view.targetBytes!.surface,
        samplers: view.peakSamplers,
        draws: view.draws,
      };
    };
    const hard = await contact(0);
    const soft = await contact(0.35);
    const removed = await contact(0);
    check(
      "a prop borrows the terrain color and upward normal only along its contact",
      soft.foot[0]! > 100 &&
        hard.foot[0]! < 5 &&
        close([soft.foot, soft.top], [soft.land, hard.top]) &&
        close([hard.foot, hard.land], [removed.foot, removed.land]),
      { hard, soft, removed },
    );
    check(
      "one terrain-only depth, normal and albedo pass retires with its last reader",
      soft.surface === 256 * 192 * 12 &&
        soft.draws === hard.draws + 1 &&
        hard.surface === 0 &&
        removed.surface === 0 &&
        soft.samplers! <= 16,
      { hard, soft, removed },
    );
    // The vertical mirror and the main camera see the same prop on the painted bank.
    const mirror = world.spawn();
    addTransform3D(world, mirror, { y: 1, z: -1.1, scaleX: 5, scaleY: 2 });
    world.add(mirror, Primitive3D, { kind: "plane" });
    world.add(mirror, PlanarReflection3D);
    world.setField(eye, Camera3D, "height", 4);
    world.setField(rock, Surface3D, "terrainBlendRange", 0.35);
    const fields = new Map<number, number>();
    let creates = 0;
    let releases = 0;
    const stop = render.traceResources(({ kind, owner, id, bytes }) => {
      if (!owner.startsWith("spatial.view.terrainContact")) return;
      if (kind === "create") {
        fields.set(id, bytes);
        creates++;
      } else if (kind === "release" || kind === "loss") {
        fields.delete(id);
        releases++;
      }
    });
    const measure = () => {
      render.requestFrameDiagnostic();
      s.frame();
      const report = render.consumeFrameDiagnostic()!;
      const cost = report.resources!.views[0]!;
      const targets = report.spatial!.views[0]!.targetBytes!;
      return {
        surface: targets.surface,
        planar: targets.planar,
        depth: cost.depthBytes!,
        total: cost.intermediateBytes,
        resident: report.spatial!.targetBytes,
        draws: cost.draws,
        passes: cost.passes,
        live: [...fields.values()].reduce((a, b) => a + b, 0),
        creates,
        releases,
      };
    };
    try {
      const full = 256 * 192 * 12;
      const half = 128 * 96 * 12;
      const quarter = 64 * 48 * 12;
      const first = measure();
      const original = new Map(fields);
      const again = measure();
      check(
        "half-size reflected terrain and full-size contact reuse separate depth, normal and paint storage",
        first.planar === half &&
          first.surface === full + half &&
          first.live === first.surface &&
          again.live === first.live &&
          again.creates === first.creates &&
          original.size === 4 &&
          [...original.keys()].every((id) => fields.has(id)) &&
          again.releases === first.releases &&
          again.draws === first.draws &&
          again.passes === first.passes,
        { first, again },
      );
      world.setField(mirror, PlanarReflection3D, "resolutionScale", 0.25);
      const smaller = measure();
      const retained = [...original].filter(([id]) => fields.has(id));
      world.setField(rock, Surface3D, "terrainBlendRange", 0);
      const clear = measure();
      check(
        "a retained mirror releases its own terrain inputs when the prop stops blending",
        clear.live === 0 &&
          clear.surface === 0 &&
          clear.planar === smaller.planar &&
          retained.length === 2 &&
          retained.reduce((sum, [, bytes]) => sum + bytes, 0) === full &&
          smaller.creates === first.creates + 2 &&
          smaller.releases === first.releases + 2 &&
          smaller.draws === clear.draws + 2 &&
          smaller.passes === clear.passes + 2 &&
          smaller.resident - clear.resident === smaller.live &&
          smaller.total - clear.total === smaller.live &&
          smaller.depth - clear.depth === smaller.live / 3,
        { smaller, clear, retained },
      );
      world.setField(rock, Surface3D, "terrainBlendRange", 0.35);
      const restored = measure();
      world.remove(mirror, PlanarReflection3D);
      const main = measure();
      world.setField(rock, Surface3D, "terrainBlendRange", 0);
      const off = measure();
      check(
        "changing mirror resolution and removing terrain readers retire only their attachments",
        smaller.planar === quarter &&
          smaller.surface === full + quarter &&
          smaller.live === smaller.surface &&
          smaller.total - main.total === 2 * quarter &&
          smaller.depth - main.depth === 2 * 64 * 48 * 4 &&
          restored.live === smaller.live &&
          restored.depth === smaller.depth &&
          main.surface === full &&
          main.live === full &&
          main.creates === restored.creates &&
          off.surface === 0 &&
          off.live === 0 &&
          off.releases === off.creates,
        { smaller, restored, main, off },
      );
    } finally {
      stop();
    }
  } finally {
    s.dispose();
  }
}
