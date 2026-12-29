import { Document, NodeIO, type GLTF, type TypedArray } from "@gltf-transform/core";
import sharp from "sharp";

function sheet(
  name: string,
  opacity: number,
  vertex: number,
  texel: number,
  cutoff: number,
  covered: boolean,
) {
  return { name, opacity, vertex, texel, cutoff, covered };
}

// The same GLB panels exercise baking, display, shadow casting and picking.
// Vertex and texture alpha are exact byte inputs. Each triplet steps the cutoff
// one float32 value below, at and above the expected sample.
export const maskCases = [
  sheet("tri-low", 0.9, 187, 170, 0.4399999976158142, true),
  sheet("tri-equal", 0.9, 187, 170, 0.4400000274181366, true),
  sheet("tri-high", 0.9, 187, 170, 0.440000057220459, false),
  sheet("tri-dark-low", 0.95, 190, 167, 0.4635678231716156, true),
  sheet("tri-dark-equal", 0.95, 190, 167, 0.463567852973938, true),
  sheet("tri-dark-high", 0.95, 190, 167, 0.4635678827762604, false),
  sheet("tex-low", 0.8, 255, 187, 0.5866666436195374, true),
  sheet("tex-equal", 0.8, 255, 187, 0.5866667032241821, true),
  sheet("tex-high", 0.8, 255, 187, 0.5866667628288269, false),
  sheet("tex-dark-low", 0.65, 255, 184, 0.4690195620059967, true),
  sheet("tex-dark-equal", 0.65, 255, 184, 0.4690195918083191, true),
  sheet("tex-dark-high", 0.65, 255, 184, 0.4690196216106415, false),
  // The bits distinguish the first multiplication: material × texture,
  // texture × vertex, or material × vertex. The middle bit is the expected coverage.
  sheet("order-100", 0.85, 68, 170, 0.15111114084720612, false),
  sheet("order-101", 0.9, 128, 153, 0.2710588574409485, false),
  sheet("order-110", 0.85, 187, 170, 0.41555559635162354, true),
  sheet("order-001", 0.85, 170, 68, 0.15111114084720612, false),
  sheet("order-011", 0.85, 170, 187, 0.41555559635162354, true),
  sheet("order-010", 0.95, 85, 170, 0.2111111283302307, true),
] as const;

export function panelModel(z: number) {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const attr = (type: GLTF.AccessorType, values: TypedArray) =>
    doc.createAccessor("", buffer).setType(type).setArray(values);
  const material = doc.createMaterial("sheet").setMetallicFactor(0).setDoubleSided(true);
  const primitive = doc
    .createPrimitive()
    .setMaterial(material)
    .setAttribute("POSITION", attr("VEC3", Float32Array.of(-3, -3, z, 3, -3, z, 3, 3, z, -3, 3, z)))
    .setIndices(attr("SCALAR", Uint16Array.of(0, 2, 1, 0, 3, 2)));
  const node = doc.createNode().setMesh(doc.createMesh().addPrimitive(primitive));
  doc.createScene("room").addChild(node);
  return { doc, material, primitive, node, attr };
}

export async function maskSheet({ opacity, vertex, texel, cutoff }: (typeof maskCases)[number]) {
  const { doc, material, primitive, attr } = panelModel(0.5);
  const image = await sharp(Buffer.from([255, 255, 255, texel]), {
    raw: { width: 1, height: 1, channels: 4 },
  })
    .png()
    .toBuffer();
  material
    .setAlphaMode("MASK")
    .setAlphaCutoff(cutoff)
    .setBaseColorFactor([0, 0, 0, opacity])
    .setBaseColorTexture(doc.createTexture().setMimeType("image/png").setImage(image));
  material
    .getBaseColorTextureInfo()!
    .setMagFilter(9728)
    .setMinFilter(9728)
    .setWrapS(33071)
    .setWrapT(33071);
  primitive.setAttribute("TEXCOORD_0", attr("VEC2", Float32Array.of(0, 0, 1, 0, 1, 1, 0, 1)));
  if (vertex !== 255) {
    const colors = Float32Array.from({ length: 16 }, (_, i) => (i % 4 === 3 ? vertex / 255 : 1));
    primitive.setAttribute("COLOR_0", attr("VEC4", colors));
  }
  return new NodeIO().writeBinary(doc);
}
