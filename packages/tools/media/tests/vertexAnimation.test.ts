import { expect, test } from "bun:test";
import { NodeIO } from "@gltf-transform/core";
import { readVertexAnimation3D } from "@takten/graphics3d";
import { DataUtils, Mesh, Vector3 } from "three";
import { openModelGeometry } from "@takten/build";
import { bakeVertexAnimation3D } from "../src/models/bake";
import { compileModel } from "../src/models/compile";
import { grid } from "./gridFixture";

async function turningGrid(skinned: boolean) {
  const io = new NodeIO();
  const document = await io.readBinary(await grid(skinned, 1, 5));
  const root = document.getRoot();
  const target = root.listNodes().find((node) => node.getName() === (skinned ? "Joint" : "Grid"))!;
  const field = () => document.createAccessor("", root.listBuffers()[0]!);
  const sampler = document
    .createAnimationSampler()
    .setInput(
      field()
        .setType("SCALAR")
        .setArray(new Float32Array([0, 1])),
    )
    .setOutput(
      field()
        .setType("VEC4")
        .setArray(new Float32Array([0, 0, 0, 1, 0, Math.SQRT1_2, 0, Math.SQRT1_2])),
    );
  document
    .createAnimation("Turn")
    .addSampler(sampler)
    .addChannel(
      document
        .createAnimationChannel()
        .setSampler(sampler)
        .setTargetNode(target)
        .setTargetPath("rotation"),
    );
  const name = "courtyard/turn.glb";
  const input = await io.writeBinary(document);
  const { descriptor, siblings } = await compileModel(
    name,
    input,
    undefined,
    undefined,
    undefined,
    "meshopt",
  );
  return { name, siblings, content: new Blob([JSON.stringify(descriptor)]) };
}

for (const skinned of [true, false]) {
  test(
    "the " +
      (skinned ? "skinned" : "rigid") +
      " VAT rotates the delivered vertices and normals across row boundaries",
    async () => {
      const file = await turningGrid(skinned);
      const { parse, descriptor } = await openModelGeometry(file.name, file);
      const { scene } = await parse(descriptor.gltf);
      const original = scene.getObjectByName("node_0");
      if (!(original instanceof Mesh)) throw new Error("expected the published grid");
      const vertices = original.geometry.getAttribute("position");
      const data = await bakeVertexAnimation3D(file, {
        clips: ["Turn"],
        fps: 2,
        maxTextureSize: 16,
      });
      const packed = new Uint8Array(data.length + 1);
      packed.set(data, 1);
      const bake = readVertexAnimation3D(packed.subarray(1), file.name);
      expect(bake.source).toBe(descriptor.resources[0]!.path);
      const [clip] = bake.clips,
        [part] = bake.parts;
      expect(clip!.frames).toBe(3);
      expect(part).toMatchObject({ width: 16, vertices: 25, rowsPerFrame: 4, texels: 2 });
      for (let i = 0; i < vertices.count; i++) {
        const base = new Vector3().fromBufferAttribute(vertices, i);
        const start = 4 * (2 * part!.width * part!.rowsPerFrame + i * 2);
        const decoded = new Vector3();
        for (let k = 0; k < 3; k++)
          decoded.setComponent(
            k,
            base.getComponent(k) +
              clip!.deltaMin[k]! +
              clip!.deltaSpan[k]! * DataUtils.fromHalfFloat(part!.data[start + k]!),
          );
        expect(decoded.distanceTo(new Vector3(base.z, base.y, -base.x))).toBeLessThan(0.003);
        expect(DataUtils.fromHalfFloat(part!.data[start + 4]!)).toBeCloseTo(1, 2);
        expect(DataUtils.fromHalfFloat(part!.data[start + 6]!)).toBeCloseTo(-1, 2);
      }
      data[data.length - 7] = data[data.length - 7]! ^ 1;
      expect(() => readVertexAnimation3D(data, file.name)).toThrow(/turn.glb.*checksum/);
    },
  );
}

test("a bake rejects unknown clips, invalid sample rates and impossible texture dimensions", async () => {
  const file = await turningGrid(true);
  await expect(bakeVertexAnimation3D(file, { clips: ["Absent"], fps: 15 })).rejects.toThrow(
    /Absent/,
  );
  await expect(bakeVertexAnimation3D(file, { clips: ["Turn"], fps: NaN })).rejects.toThrow(/fps/);
  await expect(
    bakeVertexAnimation3D(file, { clips: ["Turn"], fps: 30, maxTextureSize: 16 }),
  ).rejects.toThrow(/exceeds texture size/);
});
