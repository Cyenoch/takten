import { Document, NodeIO } from "@gltf-transform/core";
import { EXTMeshGPUInstancing } from "@gltf-transform/extensions";

export async function grove(center = 0) {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const position = doc
    .createAccessor("", buffer)
    .setType("VEC3")
    .setArray(new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0.5, 0.5, center]));
  const color = doc
    .createAccessor("", buffer)
    .setType("VEC4")
    .setArray(
      new Uint8Array([
        0, 0, 0, 255, 255, 0, 0, 255, 255, 255, 0, 255, 0, 255, 0, 255, 128, 128, 0, 255,
      ]),
    )
    .setNormalized(true);
  const uv = doc
    .createAccessor("", buffer)
    .setType("VEC2")
    .setArray(new Uint16Array([0, 0, 65535, 0, 65535, 65535, 0, 65535, 32768, 32768]))
    .setNormalized(true);
  const index = doc
    .createAccessor("", buffer)
    .setType("SCALAR")
    .setArray(new Uint16Array([0, 1, 4, 1, 2, 4, 2, 3, 4, 3, 0, 4]));
  const face = (name: string) =>
    doc
      .createPrimitive()
      .setAttribute("POSITION", position)
      .setAttribute("TEXCOORD_0", uv)
      .setAttribute("COLOR_0", color)
      .setIndices(index)
      .setMaterial(doc.createMaterial(name));
  const leaf = face("Leaf");
  leaf.getMaterial()!.setAlphaMode("MASK").setAlphaCutoff(0.43);
  const prop = face("Prop").setExtras({ taktenParts: [{ part: "handle", start: 3, count: 6 }] });
  const mesh = doc
    .createMesh("Trees")
    .addPrimitive(face("Trunk"))
    .addPrimitive(leaf)
    .addPrimitive(prop);
  const ext = doc.createExtension(EXTMeshGPUInstancing).setRequired(true);
  const batch = ext
    .createInstancedMesh()
    .setAttribute(
      "TRANSLATION",
      doc
        .createAccessor("", buffer)
        .setType("VEC3")
        .setArray(new Float32Array([1, 2, 3, -1, 2, 4])),
    )
    .setAttribute(
      "SCALE",
      doc
        .createAccessor("", buffer)
        .setType("VEC3")
        .setArray(new Float32Array([1, 1, 1, 1, 2, 3])),
    );
  const node = doc
    .createNode("Plant")
    .setMesh(mesh)
    .setExtension(EXTMeshGPUInstancing.EXTENSION_NAME, batch);
  const water = face("Water");
  water.getMaterial()!.setAlphaMode("BLEND");
  const pond = doc.createNode("Pond").setMesh(doc.createMesh().addPrimitive(water));
  doc.createScene("Grove").addChild(node).addChild(pond);
  // An opaque stem samples a single texel. The neighboring cutout uses a full UV rectangle.
  const stems = doc
    .createPrimitive()
    .setMaterial(doc.createMaterial().setAlphaMode("MASK").setAlphaCutoff(0.43))
    .setAttribute(
      "POSITION",
      doc
        .createAccessor()
        .setType("VEC3")
        .setArray(
          new Float32Array([
            0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0.5, 0.5, 0, 2, 2, 0, 3, 2, 0, 3, 3, 0, 2, 3, 0,
          ]),
        ),
    )
    .setAttribute(
      "TEXCOORD_0",
      doc
        .createAccessor()
        .setType("VEC2")
        .setNormalized(true)
        .setArray(
          new Uint16Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 65535, 0, 65535, 65535, 0, 65535]),
        ),
    )
    .setAttribute(
      "_TAKTEN_FOLIAGE",
      doc
        .createAccessor()
        .setType("SCALAR")
        .setArray(new Float32Array([0, 0, 1, 1, 0.5, 0, 0, 1, 1])),
    )
    .setIndices(
      doc
        .createAccessor()
        .setArray(new Uint16Array([0, 1, 4, 1, 2, 4, 2, 3, 4, 3, 0, 4, 5, 6, 7, 5, 7, 8])),
    );
  const bank = doc
    .createNode("Rushes")
    .setExtras({ taktenPart: "hedge" })
    .setMesh(doc.createMesh().addPrimitive(stems));
  doc.createScene("Bank").addChild(bank);
  return new NodeIO().registerExtensions([EXTMeshGPUInstancing]).writeBinary(doc);
}
