import { expect, test } from "bun:test";
import { join } from "node:path";
import { Document, NodeIO, type GLTF } from "@gltf-transform/core";
import {
  ALL_EXTENSIONS,
  EXTMeshoptCompression,
  KHRMaterialsClearcoat,
} from "@gltf-transform/extensions";
import { MeshoptDecoder } from "meshoptimizer/decoder";
import { MeshoptEncoder } from "meshoptimizer/encoder";
import { Effect } from "effect";
import sharp from "sharp";
import { compileModel } from "../src/models/compile";
import { grid } from "./gridFixture";
import { physicalGrid } from "./pbrFixture";
import { testProjects } from "./project";

const project = testProjects();

const path = "models/fold.glb";
const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "#8080ff" } })
  .png()
  .toBuffer();
const io = new NodeIO()
  .registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({ "meshopt.decoder": MeshoptDecoder });

async function fold(slot: "normal" | "coat" | "authored") {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const attribute = (type: "VEC2" | "VEC3" | "VEC4", values: number[]) =>
    doc.createAccessor("", buffer).setType(type).setArray(new Float32Array(values));
  const material = doc.createMaterial("Glaze");
  const map = doc.createTexture().setImage(png).setMimeType("image/png");
  if (slot === "coat") {
    const coat = doc
      .createExtension(KHRMaterialsClearcoat)
      .createClearcoat()
      .setClearcoatNormalTexture(map);
    coat.getClearcoatNormalTextureInfo()!.setTexCoord(1);
    material.setExtension(KHRMaterialsClearcoat.EXTENSION_NAME, coat);
  } else {
    material.setNormalTexture(map);
    material.getNormalTextureInfo()!.setTexCoord(1);
  }
  const primitive = doc
    .createPrimitive()
    .setMaterial(material)
    .setIndices(
      doc
        .createAccessor("", buffer)
        .setType("SCALAR")
        .setArray(new Uint16Array([0, 1, 2, 1, 3, 2])),
    )
    .setAttribute("POSITION", attribute("VEC3", [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]))
    .setAttribute("NORMAL", attribute("VEC3", [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]))
    .setAttribute("TEXCOORD_0", attribute("VEC2", [0, 0, 1, 0, 0, 1, 1, 1]))
    .setAttribute("TEXCOORD_1", attribute("VEC2", [0, 0, 1, 0, 0, 1, 0, 0]))
    .addTarget(
      doc
        .createPrimitiveTarget()
        .setAttribute("POSITION", attribute("VEC3", [0, 0, 0, 0, 0, 1, 0, 0, 2, 0, 0, 3])),
    );
  if (slot === "authored") {
    primitive.setAttribute("TANGENT", attribute("VEC4", Array(4).fill([0, 1, 0, -1]).flat()));
  }
  doc
    .createScene("Showcase")
    .addChild(doc.createNode().setMesh(doc.createMesh().addPrimitive(primitive)));
  return io.writeBinary(doc);
}

async function readModel({ descriptor, siblings }: Awaited<ReturnType<typeof compileModel>>) {
  await MeshoptDecoder.ready;
  const resources = Object.fromEntries(
    descriptor.resources.map(({ uri }, i) => [uri, new Uint8Array(siblings[i]!.bytes)]),
  );
  return io.readJSON({ json: descriptor.gltf as unknown as GLTF.IGLTF, resources });
}

test.each(["normal", "coat"] as const)(
  "offline %s tangents split mirrored UV1 seams with their morph deltas",
  async (slot) => {
    const bytes = await fold(slot);
    const result = await compileModel(path, bytes);
    expect(result).toEqual(await compileModel(path, bytes));
    const model = await readModel(result);
    const primitive = model.getRoot().listMeshes()[0]!.listPrimitives()[0]!;
    const tangents = primitive.getAttribute("TANGENT")!;
    expect(tangents?.getType()).toBe("VEC4");
    expect(tangents.getCount()).toBe(6);
    expect(result.descriptor.generatedTangentBytes).toBe(tangents.getByteLength());
    const signs = new Set<number>();
    for (let i = 0; i < tangents.getCount(); i++) {
      const [x, y, z, sign] = tangents.getElement<[number, number, number, number]>(
        i,
        [0, 0, 0, 0],
      );
      expect(Math.hypot(x, y, z)).toBeCloseTo(1, 5);
      expect(z).toBe(0);
      signs.add(sign);
      const pos = primitive.getAttribute("POSITION")!.getElement<number[]>(i, []);
      const delta = primitive
        .listTargets()[0]!
        .getAttribute("POSITION")!
        .getElement<number[]>(i, []);
      expect(delta[2]).toBe(pos[0]! + pos[1]! * 2);
    }
    expect(signs).toEqual(new Set([-1, 1]));
  },
);

test("an authored tangent frame is preserved", async () => {
  const result = await compileModel(path, await fold("authored"));
  const model = await readModel(result);
  const primitive = model.getRoot().listMeshes()[0]!.listPrimitives()[0]!;
  expect(primitive.getAttribute("TANGENT")!.getArray()).toEqual(
    new Float32Array(Array(4).fill([0, 1, 0, -1]).flat()),
  );
  expect(result.descriptor.generatedTangentBytes ?? 0).toBe(0);
});

test.each([false, true])(
  "compressed grid decodes to bounded vertex data with skin=%s",
  async (skin) => {
    const bytes = await grid(skin);
    const encode = (mode: "meshopt" | "none" | "quantize") =>
      compileModel(path, bytes, undefined, undefined, undefined, mode);
    const raw = await encode("none");
    const quantized = await encode("quantize");
    const compressed = await encode("meshopt");
    const { descriptor, siblings } = compressed;
    expect(compressed).toEqual(await encode("meshopt"));
    expect(descriptor.gltf.extensionsRequired).toContain("EXT_meshopt_compression");
    expect(descriptor.gltf.extensionsRequired).toContain("KHR_mesh_quantization");
    expect(descriptor.resources).toHaveLength(1);
    expect(descriptor.bufferBytes).toBe(siblings[0]!.bytes.byteLength);
    expect(descriptor.bufferBytes).toBeLessThan(quantized.descriptor.bufferBytes);
    expect(descriptor.bufferBytes * 3).toBeLessThan(raw.descriptor.bufferBytes);
    expect(descriptor.decodedBufferBytes).toBe(quantized.descriptor.decodedBufferBytes);
    expect(descriptor.decodedBufferBytes).toBeLessThan(raw.descriptor.decodedBufferBytes);
    const root = (await readModel(compressed)).getRoot();
    const primitive = root.listMeshes()[0]!.listPrimitives()[0]!;
    expect(primitive.getIndices()!.getCount()).toBe(31 * 31 * 6);
    const position = primitive.getAttribute("POSITION")!;
    const normal = primitive.getAttribute("NORMAL")!;
    const uv = primitive.getAttribute("TEXCOORD_0")!;
    expect(position.getNormalized()).toBe(true);
    expect(normal.getNormalized()).toBe(true);
    expect(uv.getNormalized()).toBe(true);
    expect(root.listSkins()).toHaveLength(skin ? 1 : 0);
    let error = 0;
    for (let i = 0; i < position.getCount(); i++) {
      const p = position.getElement<number[]>(i, []);
      const t = uv.getElement<number[]>(i, []);
      for (const axis of [0, 1]) {
        const expected = Math.round(t[axis]! * 31) / 31;
        error = Math.max(
          error,
          Math.abs(p[axis]! - (2 * expected - 1)),
          Math.abs(t[axis]! - expected),
        );
      }
      expect(normal.getElement<number[]>(i, [])).toEqual([0, 0, 1]);
    }
    expect(error).toBeLessThan(0.00002);
  },
);

test("large skinned coordinates keep their float bind-space precision", async () => {
  const bytes = await grid(true, 50);
  const model = await readModel(
    await compileModel(path, bytes, undefined, undefined, undefined, "meshopt"),
  );
  const primitive = model.getRoot().listMeshes()[0]!.listPrimitives()[0]!;
  expect(primitive.getAttribute("POSITION")!.getArray()).toBeInstanceOf(Float32Array);
  expect(primitive.getAttribute("NORMAL")!.getNormalized()).toBe(true);
});

test.each(["web", "wechat", "douyin"] as const)(
  "a generation prepared for %s retargets the same frozen model",
  async (target) => {
    const bytes = await grid(false);
    const plugin = { use: "@takten/media/models" };
    const {
      assets,
      project: opened,
      root,
    } = await project("shipping-" + target, plugin, {
      ["assets/" + path]: bytes,
    });
    const source = Bun.file(join(root, "assets", path));
    const built = await assets.convert(path, source, { project: opened, target });
    await Bun.write(source, "unrelated editor save");
    for (const publishTarget of ["web", "wechat", "douyin"] as const) {
      const dir = join(root, "out", publishTarget);
      const { published } = await assets.publish(opened, publishTarget, dir, {
        hashNames: true,
        graphics3D: true,
        models: { assets: new Map([[path, built]]), animations: new Set() },
      });
      const descriptor = await Bun.file(join(dir, published.files[path]!)).json();
      expect(descriptor.gltf.extensionsRequired).toContain("KHR_mesh_quantization");
      expect(descriptor.gltf.extensionsRequired.includes("EXT_meshopt_compression")).toBe(
        publishTarget === "web",
      );
      const resource = descriptor.resources[0].path;
      expect(Bun.file(join(dir, published.files[resource]!)).size).toBe(descriptor.bufferBytes);
    }
  },
);

test("mini-game targets reject an explicit inline Meshopt decoder request", async () => {
  const plugin = { use: "@takten/media/models", config: { compression: "meshopt" } };
  const { assets, project: opened } = await project("decoder", plugin, {});
  const bytes = new Blob([await grid(false)]);
  for (const target of ["wechat", "douyin"] as const) {
    await expect(assets.convert(path, bytes, { project: opened, target })).rejects.toThrow(
      new RegExp("fold.glb.*compression.*" + target),
    );
  }
});

test("automatic compression counts the tangent layout of the selected stream", async () => {
  for (const side of [2, 32]) {
    const bytes = await physicalGrid(side);
    const result = await compileModel(path, bytes, undefined, undefined, undefined, "auto");
    const model = await readModel(result);
    const tangent = model.getRoot().listMeshes()[0]!.listPrimitives()[0]!.getAttribute("TANGENT")!;
    expect(result.descriptor.generatedTangentBytes).toBe(tangent.getByteLength());
    expect(Boolean(result.descriptor.meshoptDecodedBytes)).toBe(side === 32);
  }
});

test("imported Meshopt scenes can be retargeted with separate numeric and sRGB image siblings", async () => {
  await MeshoptEncoder.ready;
  const writer = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({ "meshopt.encoder": MeshoptEncoder });
  const source = await writer.readBinary(await physicalGrid(32));
  source.createExtension(EXTMeshoptCompression).setRequired(true);
  const bytes = await writer.writeBinary(source);
  for (const mode of ["quantize", "meshopt"] as const) {
    const result = await compileModel(
      path,
      bytes,
      undefined,
      undefined,
      { block: "4x4", mipmaps: true },
      mode,
    );
    const { descriptor, siblings } = result;
    expect(Boolean(descriptor.meshoptDecodedBytes)).toBe(mode === "meshopt");
    expect(descriptor.resources.map((part) => part.uri)).toEqual([
      "0.bin",
      "1.png",
      "2.png",
      "3.png",
    ]);
    expect(descriptor.imageBytes).toBe(3 * 4 * 4 * 4);
    const json = descriptor.gltf as unknown as GLTF.IGLTF;
    const material = json.materials![0]!.extensions!;
    const sheen = material.KHR_materials_sheen as Record<string, GLTF.ITextureInfo>;
    const image = (slot: string) => siblings[1 + json.textures![sheen[slot]!.index]!.source!]!;
    expect(image("sheenColorTexture").compressed).toBeDefined();
    expect(image("sheenRoughnessTexture").compressed).toBeUndefined();
    expect((await readModel(result)).getRoot().listMeshes()).toHaveLength(1);
  }
});

test("shipping targets audit the delivered stream separately from decoded geometry", async () => {
  const plugin = { use: "@takten/media/models" };
  const { build, root } = await project("geometry-audit", plugin, {
    ["assets/" + path]: await grid(false),
    "src/main.ts": `import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { graphics3D } from "@takten/graphics3d";
import { pixiRender } from "@takten/render-pixi";
import { cameraPlugin } from "@takten/camera";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
export const inputs = [];
export const configure = options => Effect.succeed(createApp(options).use(transformPlugin).use(assetsPlugin)
  .use(spritePlugin).use(cameraPlugin).use(graphics3D()).use(pixiRender()));`,
  });
  for (const target of ["web", "wechat", "douyin"] as const) {
    const output = await Effect.runPromise(build.stage(target, join(root, "out", target)));
    expect(output.problems).toEqual([]);
    const report = output.budgetReport!;
    const model = report.files.find((item) => item.origin === path && item.path.endsWith(".glb"))!;
    const binary = report.files.find((item) => item.origin === path && item.path.endsWith(".bin"))!;
    expect(model.kind).toBe("model");
    expect(model.variants).toContain("KHR_mesh_quantization");
    expect(model.variants.includes("EXT_meshopt_compression")).toBe(target === "web");
    expect(model.model?.bufferBytes).toBe(binary.bytes);
    expect(model.gpuBytes).toBe(32012);
    expect(report.estimates.models).toBe(32012);
    expect(report.files.filter((file) => file.origin === path && file.gpuBytes)).toHaveLength(1);
    expect(output.modules.some((file) => file.endsWith("meshopt_decoder.module.js"))).toBe(
      target === "web",
    );
  }
}, 90_000);
