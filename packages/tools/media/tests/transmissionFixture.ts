import { NodeIO } from "@gltf-transform/core";
import {
  ALL_EXTENSIONS,
  KHRMaterialsTransmission,
  KHRMaterialsVolume,
  KHRTextureTransform,
} from "@gltf-transform/extensions";
import sharp from "sharp";
import { grid } from "./gridFixture";

/** Red uses UV0. Green uses mirrored UV1 shifted right by one texel. */
export async function transmissionGrid() {
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  const doc = await io.readBinary(await grid(false, 1, 2));
  const primitive = doc.getRoot().listMeshes()[0]!.listPrimitives()[0]!;
  const uv = primitive.getAttribute("TEXCOORD_0")!;
  primitive.setAttribute(
    "TEXCOORD_1",
    uv
      .clone()
      .setArray(Float32Array.from(uv.getArray()!, (value, i) => (i % 2 ? value : 1 - value))),
  );
  const image = await sharp(Buffer.from([0, 0, 0, 255, 128, 0, 255, 255, 0, 255, 0, 0]), {
    raw: { width: 4, height: 1, channels: 3 },
  })
    .png()
    .toBuffer();
  const packed = doc.createTexture().setImage(image).setMimeType("image/png");
  const transmission = doc
    .createExtension(KHRMaterialsTransmission)
    .createTransmission()
    .setTransmissionFactor(1)
    .setTransmissionTexture(packed);
  const volume = doc
    .createExtension(KHRMaterialsVolume)
    .createVolume()
    .setThicknessFactor(1)
    .setThicknessTexture(packed)
    .setAttenuationDistance(1)
    .setAttenuationColor([1, 1 / 16, 1 / 256]);
  const transform = doc
    .createExtension(KHRTextureTransform)
    .createTransform()
    .setTexCoord(1)
    .setOffset([0.25, 0]);
  volume.getThicknessTextureInfo()!.setExtension(transform.extensionName, transform);
  for (const info of [
    transmission.getTransmissionTextureInfo()!,
    volume.getThicknessTextureInfo()!,
  ])
    info.setMagFilter(9728).setMinFilter(9728);
  primitive.setMaterial(
    doc
      .createMaterial("Glass")
      .setMetallicFactor(0)
      .setRoughnessFactor(0)
      .setExtension(transmission.extensionName, transmission)
      .setExtension(volume.extensionName, volume),
  );
  return io.writeBinary(doc);
}
