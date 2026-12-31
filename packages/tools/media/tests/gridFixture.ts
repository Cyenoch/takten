import { Document, NodeIO } from "@gltf-transform/core";
import { compileModel } from "../src/models/compile";

export async function grid(skinned: boolean, width = 1, side = 32) {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const positions: number[] = [],
    normals: number[] = [],
    uv: number[] = [];
  const indices: number[] = [];
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const u = x / (side - 1),
        v = y / (side - 1);
      positions.push((2 * u - 1) * width, 2 * v - 1, 0);
      normals.push(0, 0, 1);
      uv.push(u, v);
      if (!x || !y) continue;
      const i = y * side + x;
      indices.push(i - side - 1, i - side, i, i - side - 1, i, i - 1);
    }
  }
  const primitive = doc
    .createPrimitive()
    .setAttribute(
      "POSITION",
      doc.createAccessor("", buffer).setType("VEC3").setArray(new Float32Array(positions)),
    )
    .setAttribute(
      "NORMAL",
      doc.createAccessor("", buffer).setType("VEC3").setArray(new Float32Array(normals)),
    )
    .setAttribute(
      "TEXCOORD_0",
      doc.createAccessor("", buffer).setType("VEC2").setArray(new Float32Array(uv)),
    )
    .setIndices(
      doc.createAccessor("", buffer).setType("SCALAR").setArray(new Uint16Array(indices)),
    );
  const mesh = doc.createNode("Grid").setMesh(doc.createMesh().addPrimitive(primitive));
  const scene = doc.createScene("Grid").addChild(mesh);
  if (skinned) {
    const joint = doc.createNode("Joint");
    scene.addChild(joint);
    mesh.setSkin(doc.createSkin().addJoint(joint));
    primitive.setAttribute(
      "JOINTS_0",
      doc
        .createAccessor("", buffer)
        .setType("VEC4")
        .setArray(new Uint8Array(side * side * 4)),
    );
    primitive.setAttribute(
      "WEIGHTS_0",
      doc
        .createAccessor("", buffer)
        .setType("VEC4")
        .setArray(Float32Array.from({ length: side * side * 4 }, (_, i) => (i % 4 === 0 ? 1 : 0))),
    );
  }
  return new NodeIO().writeBinary(doc);
}

export async function compressedGrid(path: string) {
  return compileModel(path, await grid(false), undefined, undefined, undefined, "meshopt");
}

/** The child moves away from the center while its instanced root stays put. */
export async function slidingGate() {
  const io = new NodeIO();
  const doc = await io.readBinary(await grid(false, 1, 2));
  const root = doc.getRoot();
  const node = root.listNodes()[0]!;
  const panel = node.getMesh()!.listPrimitives()[0]!;
  panel.setMaterial(doc.createMaterial("Gate").setEmissiveFactor([1, 0, 0]));
  const field = () => doc.createAccessor("", root.listBuffers()[0]!);
  const sampler = doc
    .createAnimationSampler()
    .setInput(
      field()
        .setType("SCALAR")
        .setArray(new Float32Array([0, 1])),
    )
    .setOutput(
      field()
        .setType("VEC3")
        .setArray(new Float32Array([0, 0, 0, 1.5, 0, 0])),
    );
  doc
    .createAnimation("Open")
    .addSampler(sampler)
    .addChannel(
      doc
        .createAnimationChannel()
        .setSampler(sampler)
        .setTargetNode(node)
        .setTargetPath("translation"),
    );
  return io.writeBinary(doc);
}
