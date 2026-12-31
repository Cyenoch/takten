import { NodeIO } from "@gltf-transform/core";
import {
  ALL_EXTENSIONS,
  KHRMaterialsAnisotropy,
  KHRMaterialsIOR,
  KHRMaterialsIridescence,
  KHRMaterialsSheen,
  KHRMaterialsSpecular,
  KHRMaterialsTransmission,
  KHRMaterialsVolume,
} from "@gltf-transform/extensions";
import sharp from "sharp";
import { grid } from "./gridFixture";

/** The two grids cover the same plane. UV1 mirrors UV0 horizontally. */
export async function physicalGrid(side: number) {
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  const doc = await io.readBinary(await grid(false, 1, side));
  const primitive = doc.getRoot().listMeshes()[0]!.listPrimitives()[0]!;
  const uv = primitive.getAttribute("TEXCOORD_0")!;
  primitive.setAttribute(
    "TEXCOORD_1",
    uv
      .clone()
      .setArray(Float32Array.from(uv.getArray()!, (value, i) => (i % 2 ? value : 1 - value))),
  );
  const image = async (background: string) =>
    doc
      .createTexture()
      .setImage(
        await sharp({ create: { width: 4, height: 4, channels: 3, background } })
          .png()
          .toBuffer(),
      )
      .setMimeType("image/png");
  const shared = await image("#a08060");
  const surface = doc
    .createMaterial("Finish")
    .setBaseColorTexture(shared)
    .setNormalTexture(await image("#8080ff"))
    .setMetallicFactor(0.1)
    .setRoughnessFactor(0.55);
  const extensions = [
    doc.createExtension(KHRMaterialsIOR).createIOR().setIOR(1.35),
    doc
      .createExtension(KHRMaterialsSpecular)
      .createSpecular()
      .setSpecularColorTexture(shared)
      .setSpecularTexture(shared)
      .setSpecularFactor(0.6),
    doc
      .createExtension(KHRMaterialsSheen)
      .createSheen()
      .setSheenColorFactor([0.45, 0.2, 0.1])
      .setSheenColorTexture(shared)
      .setSheenRoughnessTexture(shared)
      .setSheenRoughnessFactor(0.45),
    doc
      .createExtension(KHRMaterialsIridescence)
      .createIridescence()
      .setIridescenceFactor(0.4)
      .setIridescenceTexture(shared)
      .setIridescenceThicknessTexture(shared),
    doc
      .createExtension(KHRMaterialsAnisotropy)
      .createAnisotropy()
      .setAnisotropyTexture(shared)
      .setAnisotropyStrength(0.55),
    doc
      .createExtension(KHRMaterialsTransmission)
      .createTransmission()
      .setTransmissionTexture(shared)
      .setTransmissionFactor(0.5),
    doc
      .createExtension(KHRMaterialsVolume)
      .createVolume()
      .setThicknessTexture(shared)
      .setThicknessFactor(0.35)
      .setAttenuationDistance(1)
      .setAttenuationColor([0.2, 0.4, 0.95]),
  ];
  for (const extension of extensions) surface.setExtension(extension.extensionName, extension);
  primitive.setMaterial(surface);
  return io.writeBinary(doc);
}
