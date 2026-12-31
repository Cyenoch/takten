import { expect, test } from "bun:test";
import { join } from "node:path";
import { parseTexturePath } from "@takten/assets";
import { inspectMediaArtifacts } from "@takten/build";
import { sha256Hex } from "@takten/tools-host";
import { Effect } from "effect";
import { DataTexture, FloatType, RGBAFormat } from "three";
import { EXRExporter, NO_COMPRESSION } from "three/addons/exporters/EXRExporter.js";
import { testProjects } from "./project";

const open = testProjects();
const models = { use: "@takten/media/models" };
const rgbe = new TextEncoder().encode("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 8\n");
const hdr = new Uint8Array([...rgbe, 2, 2, 0, 8, 136, 128, 136, 64, 136, 32, 136, 131]);

async function exr(red = 4) {
  const texture = new DataTexture(new Float32Array([red, 2, 1, 1]), 1, 1, RGBAFormat, FloatType);
  try {
    return await new EXRExporter().parse(texture, { type: FloatType, compression: NO_COMPRESSION });
  } finally {
    texture.dispose();
  }
}

test("radiance images stay linear texture assets through preview and published host paths", async () => {
  const images = { "sun.hdr": hdr, "hall.exr": await exr() };
  const { assets, project, root } = await open("skies", models, {
    "assets/sun.hdr": images["sun.hdr"],
    "assets/hall.exr": images["hall.exr"],
  });
  expect(assets.kinds(project).get("texture")?.sort()).toEqual(["hall.exr", "sun.hdr"]);
  expect(() => parseTexturePath("hall.exr#xywh=0,0,1,1")).toThrow(/hall\.exr.*no regions/);
  for (const [path, bytes] of Object.entries(images))
    expect(await (await assets.read(project, path))!.bytes()).toEqual(bytes);
  for (const target of ["web", "wechat", "douyin"] as const) {
    const out = join(root, target);
    const { published, origins } = await assets.publish(project, target, out, {
      hashNames: true,
      graphics3D: true,
    });
    for (const [name, bytes] of Object.entries(images)) {
      const path = published.files[name]!;
      if (target !== "web") expect(path.endsWith(".bin")).toBe(true);
      expect(await Bun.file(join(out, path)).bytes()).toEqual(bytes);
      const report = await inspectMediaArtifacts(project, target, out, [
        { path, asset: origins.get(path), bytes: bytes.length, sha256: sha256Hex(bytes) },
      ]);
      expect(report.costs[0]).toMatchObject({
        kind: "texture",
        gpuBytes: name === "sun.hdr" ? 64 : 8,
      });
    }
  }
  const planar = await assets.publish(project, "web", join(root, "planar"), {
    hashNames: false,
    graphics3D: false,
  });
  expect(planar.published.files).toEqual({});
});

test("spatial releases resolve authored sky and probe images and count decoded source bytes once", async () => {
  const { build, root } = await open("environment-release", models, {
    "assets/sun.hdr": hdr,
    "assets/hall.exr": await exr(),
    "src/main.ts": `import { createApp } from "@takten/core";
import { assetsPlugin } from "@takten/assets";
import { transformPlugin } from "@takten/transform";
import { cameraPlugin } from "@takten/camera";
import { graphics3D } from "@takten/graphics3d";
import { spritePlugin } from "@takten/sprite";
import { pixiRender } from "@takten/render-pixi";
import { Effect } from "effect";
export const inputs = [];
export const configure = options => Effect.succeed(createApp({ ...options, presentationEntities: 4 })
  .use(transformPlugin).use(assetsPlugin).use(spritePlugin).use(cameraPlugin)
  .use(graphics3D({ storage: "presentation" })).use(pixiRender({backend:"webgl2"})));`,
    "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
import { authoring as camera } from "@takten/camera/authoring";
import { authoring as graphics } from "@takten/graphics3d/authoring";
export const registry = new ComponentRegistry({names: {layer:["world"]}}).use(transform,camera,graphics);`,
    "scenes/main.scene": JSON.stringify({
      entities: {
        eye: {
          domain: "presentation",
          Transform3D: {},
          Camera3D: {},
          Sky3D: { image: "sun.hdr" },
          Environment3D: { sourceMode: "sky" },
        },
        room: { domain: "presentation", Transform3D: {}, ReflectionProbe3D: { image: "hall.exr" } },
      },
    }),
  });
  for (const target of ["web", "wechat", "douyin"] as const) {
    const out = await Effect.runPromise(build.stage(target, join(root, "out", target)));
    expect(out.problems).toEqual([]);
    for (const [origin, expected] of [
      ["sun.hdr", 64],
      ["hall.exr", 8],
    ] as const) {
      const images = out.budgetReport!.files.filter((file) => file.origin === origin);
      expect(images).toHaveLength(1);
      expect(images[0]).toMatchObject({
        kind: "texture",
        decodedBytes: expected,
        gpuBytes: expected,
      });
      if (target !== "web") expect(images[0]!.path.endsWith(".bin")).toBe(true);
    }
  }
}, 90_000);

test("invalid environment payloads name the input and cause in dev and builds", async () => {
  const valid = await exr();
  const unsupported = valid.slice();
  const compression = Buffer.from(valid).indexOf("compression\0compression\0");
  expect(compression).toBeGreaterThan(0);
  unsupported[compression + 28] = 255;
  // The last chunk is one uncompressed RGBA32F scanline with an eight-byte header.
  const misplaced = valid.slice();
  new DataView(misplaced.buffer).setInt32(misplaced.length - 24, -1, true);
  const invalidChannel = valid.slice();
  const channels = Buffer.from(valid).indexOf("channels\0chlist\0");
  expect(channels).toBeGreaterThan(0);
  invalidChannel.fill(65, channels + 20, channels + 20 + 73);
  const { assets, project, root } = await open("broken-skies", models, {
    "assets/bad.hdr": hdr.slice(0, -1),
    "assets/bad.exr": valid.slice(0, -1),
    "assets/not-finite.exr": await exr(Infinity),
    "assets/unknown.exr": unsupported,
    "assets/invalid.hdr": new Uint8Array(24),
    "assets/misplaced.exr": misplaced,
    "assets/channel.exr": invalidChannel,
    "assets/oversized.hdr": new Uint8Array([...hdr, 1]),
  });
  for (const [name, reason] of [
    ["bad.hdr", "truncated"],
    ["bad.exr", "truncated"],
    ["not-finite.exr", "non-finite"],
    ["unknown.exr", "compression"],
    ["invalid.hdr", "Radiance"],
    ["misplaced.exr", "scanline"],
    ["channel.exr", "channel"],
    ["oversized.hdr", "oversized"],
  ] as const) {
    await expect(assets.read(project, name)).rejects.toThrow(new RegExp(name + ".*" + reason, "i"));
  }
  await expect(
    assets.publish(project, "web", join(root, "out"), { hashNames: false, graphics3D: true }),
  ).rejects.toThrow(/bad\.exr.*truncated/i);
});
