import type { PublishedAssets } from "@takten/build/runtime";
import { Camera2D, Camera3D } from "@takten/camera";
import {
  Billboard3D,
  bindParticles3D,
  Environment3D,
  Light3D,
  Primitive3D,
  Surface3D,
  Terrain3D,
  TerrainSurface3D,
} from "@takten/graphics3d";
import { PostShader, shaderHandle, type ShaderDef } from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { check, close } from "./report";
import { makeApp } from "./scene";

declare const TEST_POST_MAP: ShaderDef;

/** Each of the four frames occupies one block. The top right has green under zero alpha. */
export async function spatialAstc() {
  const published: PublishedAssets = await (await fetch("/published.json")).json();
  const survey = { columns: 2, rows: 2, width: 1, depth: 1, heights: Array(9).fill(0) };
  const s = await makeApp(64, 64, {
    graphics3D: "presentation",
    presentationEntities: 16,
    aa: "off",
    deband: false,
    published,
    terrain: { survey },
  });
  const { render, assets } = s;
  const world = s.app.presentation;
  const live = new Map<number, number>();
  const stop = render.traceResources(({ owner, kind, id, bytes }) => {
    if (owner !== "spatial.astc") return;
    if (kind === "create") live.set(id, bytes);
    if (kind === "release" || kind === "loss") live.delete(id);
  });
  try {
    const { spatial } = render;
    if (spatial.kind !== "rendered") throw new Error("missing spatial renderer");
    const native =
      render.backend === "webgpu"
        ? s.devices.at(-1)!.features.has("texture-compression-astc")
        : !!s.canvas.getContext("webgl2")!.getExtension("WEBGL_compressed_texture_astc");
    s.world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 3 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 1, clearColor: 0 });
    world.add(eye, Environment3D, { toneMapping: "linear" });
    const face = world.spawn();
    addTransform3D(world, face);
    world.add(face, Primitive3D, { kind: "plane" });
    const sheet = assets.texture("sheet.png");
    const plain = assets.texture("plain-sheet.png");
    const detail = assets.texture("magenta.png");
    const normal = assets.texture("dome.png");
    const shader = shaderHandle(assets, TEST_POST_MAP);
    await Effect.runPromise(assets.whenLoaded());
    const frame = async () => {
      s.frame();
      return s.pixels();
    };
    const corners = async () => {
      const image = await frame();
      return [image.at(16, 16), image.at(48, 16), image.at(16, 48), image.at(48, 48)];
    };
    world.add(face, Surface3D, {
      kind: "basic",
      texture: sheet,
      alphaMode: "blend",
      sourceAlpha: "premultiplied",
    });
    const first = await corners();
    check(
      native
        ? "the 16x16 sheet uses 128 bytes for four base blocks and four smaller mips"
        : "the published 16x16 sheet falls back to PNG without ASTC storage",
      !!published.compressed?.includes("sheet.png") &&
        (native ? live.size === 1 && [...live.values()][0] === 128 : !live.size),
      { native, live: [...live.values()] },
    );
    world.set(face, Surface3D, { texture: plain });
    const reference = await corners();
    check(
      "associated ASTC matches PNG over black, including hidden RGB and orientation",
      close(first, reference) &&
        close(reference, [
          [141, 0, 0],
          [0, 0, 0],
          [0, 0, 255],
          [255, 255, 255],
        ]),
      { first, reference },
    );
    world.set(face, Surface3D, { texture: sheet, deblock: true });
    const filtered = await corners();
    check(
      "deblocking associates only the texture contribution",
      close(filtered, reference),
      filtered,
    );
    world.remove(face, Primitive3D);
    world.add(face, Billboard3D, { texture: sheet });
    const billboard = await corners();
    check(
      "an associated billboard uses the same coverage as the surface",
      close(billboard, reference),
      billboard,
    );
    world.remove(face, Billboard3D);
    world.add(eye, PostShader, { shader, stage: "scene", map: sheet });
    const post = await corners();
    world.set(eye, PostShader, { map: plain });
    const postPlain = await corners();
    check(
      "scene post map and explicit LOD apply alpha once when switching storage",
      close(post, postPlain) &&
        close(
          [postPlain[2]!, postPlain[3]!],
          [
            [141, 141, 0],
            [0, 0, 0],
          ],
        ),
      { post, postPlain },
    );
    world.remove(eye, PostShader);
    const rows = { count: 1, worldPosition: () => ({ x: 0, y: 0, z: 0 }), value: () => 0 };
    for (const sourceAlpha of ["straight", "premultiplied"] as const) {
      const release = bindParticles3D(s.app, rows, [
        {
          kind: "billboard",
          texture: sheet,
          sourceAlpha,
          flipbookCols: 2,
          flipbookRows: 2,
          flipbookFrame: sourceAlpha === "straight" ? 2.5 : 0.5,
          flipbookBlend: true,
        },
      ]);
      try {
        spatial.inspectDeblocking?.({ mode: "on" });
        const image = (await frame()).all();
        const expected = sourceAlpha === "straight" ? [188, 188, 255] : [103, 0, 0];
        let error = 0;
        for (let i = 0; i < image.length; i++)
          if (i % 4 !== 3) error = Math.max(error, Math.abs(image[i]! - expected[i % 4]!));
        check(
          sourceAlpha + " flipbook isolates each frame before interpolation under inspection",
          error <= 3,
          { error, first: image.slice(0, 4), last: image.slice(-4) },
        );
      } finally {
        release();
        spatial.inspectDeblocking?.();
      }
    }
    const releaseStrip = bindParticles3D(s.app, rows, [
      { kind: "billboard", texture: sheet, flipbookRows: 2, flipbookFrame: 1 },
    ]);
    try {
      spatial.inspectDeblocking?.({ mode: "diff" });
      const diff = await frame();
      const edge = diff.at(30, 32);
      const interior = diff.at(48, 32);
      check(
        "inspection filters the internal block seam of a two-block frame",
        native ? edge[0]! > 75 && interior[0]! < 2 : interior[0]! > 250,
        { edge, interior },
      );
    } finally {
      releaseStrip();
      spatial.inspectDeblocking?.();
    }
    world.add(face, Primitive3D, { kind: "plane" });
    const light = world.spawn();
    addTransform3D(world, light);
    world.add(light, Light3D, { kind: "ambient", intensity: Math.PI });
    world.set(face, Surface3D, {
      kind: "standard",
      alphaMode: "opaque",
      texture: sheet,
      detailMap: detail,
      detailNormalMap: normal,
      detailFadeEnd: 10,
    });
    const verifyFilter = async (label: string) => {
      spatial.inspectDeblocking?.();
      const surface = (await frame()).all();
      spatial.inspectDeblocking?.({ mode: "off" });
      const plain = (await frame()).all();
      spatial.inspectDeblocking?.({ mode: "diff" });
      const diff = (await frame()).all();
      let changed = 0,
        highlighted = 0;
      for (let i = 0; i < plain.length; i += 4) {
        if (Math.abs(plain[i]! - surface[i]!) > 5) changed++;
        if (diff[i]! > 65) highlighted++;
      }
      check(
        label + " preserves seam correction and diagnostic contrast",
        native
          ? changed > 10 && highlighted > 10 && highlighted < 2048
          : changed === 0 && closePixels(diff, plain),
        { changed, highlighted },
      );
      return surface;
    };
    const lit = await verifyFilter("lit color and normal detail");
    const painted = lit.slice(4 * (48 * 64 + 48), 4 * (48 * 64 + 48) + 3);
    check(
      "detail still tints the white tile",
      painted[0]! > 240 && painted[1]! < 40 && painted[2]! > 240,
      painted,
    );
    world.set(face, Surface3D, {
      hexTiling: true,
      hexScale: 1,
      hexRotation: 0.5,
      wrapU: "repeat",
      wrapV: "repeat",
      heightMap: normal,
      parallaxScale: 0.1,
    });
    world.set(face, Transform3D, {
      qy: Math.sin(Math.PI / 8),
      qw: Math.cos(Math.PI / 8),
      scaleX: Math.SQRT2,
    });
    const tiled = await verifyFilter("rotated hex tiling with parallax");
    spatial.inspectDeblocking?.();
    world.setField(face, Surface3D, "parallaxScale", 0);
    const flat = (await frame()).all();
    check(
      "relief and tiling both change the painted coordinates",
      !closePixels(tiled, flat) && !closePixels(flat, lit),
      tiled.slice(0, 8),
    );
    world.set(face, Transform3D, { qy: 0, qw: 1, scaleX: 1 });
    // This cell samples red, white and transparent green at least one texel
    // inside each block. Only the white tap can contribute green light.
    world.set(face, Surface3D, {
      kind: "basic",
      alphaMode: "blend",
      detailMap: 0,
      detailNormalMap: 0,
      heightMap: 0,
      hexRotation: 0,
      hexContrast: 1,
      uvScaleX: 0.01,
      uvScaleY: 0.01,
      uvOffsetX: 0.195,
      uvOffsetY: 0.095,
    });
    const associated = (await frame()).all();
    world.set(face, Surface3D, { texture: plain });
    const associatedPlain = (await frame()).all();
    check(
      "hex tiling associates independent color taps before mixing",
      closePixels(associated, associatedPlain) &&
        associated[0]! > associated[1]! + 25 &&
        associated[1]! > 90,
      { mixed: associated.slice(0, 4), expected: associatedPlain.slice(0, 4) },
    );
    world.remove(face, Primitive3D);
    world.set(eye, Transform3D, { y: 3, z: 0, qx: -Math.SQRT1_2, qw: Math.SQRT1_2 });
    world.set(face, Surface3D, {
      kind: "standard",
      alphaMode: "opaque",
      texture: sheet,
      hexTiling: false,
      uvScaleX: 1,
      uvScaleY: 1,
      uvOffsetX: 0.5,
      uvOffsetY: 0.5,
    });
    world.add(face, Terrain3D, { source: "survey" });
    world.add(face, TerrainSurface3D, {
      layers: assets.texture("bump.layers.png"),
      albedoLayers: assets.texture("bank.layers.png"),
      splatMap: assets.texture("one.srgba.png"),
      tileSize: 1,
    });
    await Effect.runPromise(assets.whenLoaded());
    const terrain = await verifyFilter("terrain layer splatting");
    const strongest = Math.max(...terrain.filter((_, i) => i % 4 === 1));
    check(
      "splat pigment modulates the sheet",
      strongest < 75 && terrain.some((v, i) => i % 4 === 0 && v > 190),
      strongest,
    );
    check(
      "sampler, role and projection changes keep a single compressed allocation",
      native ? live.size === 1 && [...live.values()][0] === 128 : !live.size,
      [...live.values()],
    );
    world.remove(face, TerrainSurface3D);
    world.remove(face, Terrain3D);
    world.remove(face, Surface3D);
    s.frame();
    s.frame();
    assets.releaseUnused(0);
    s.frame();
    check("all associated and straight readers retire one shared ASTC allocation", !live.size, [
      ...live.values(),
    ]);
  } finally {
    stop();
    s.dispose();
  }
}

function closePixels(a: Uint8ClampedArray, b: Uint8ClampedArray) {
  return a.every((v, i) => Math.abs(v - b[i]!) <= 2);
}
