/** Extension slots shared by the model compiler, texture compressor and loader. */
export const MODEL_MATERIAL_TEXTURES = {
  KHR_materials_anisotropy: ["anisotropyTexture"],
  KHR_materials_clearcoat: [
    "clearcoatTexture",
    "clearcoatNormalTexture",
    "clearcoatRoughnessTexture",
  ],
  KHR_materials_emissive_strength: [],
  KHR_materials_ior: [],
  KHR_materials_iridescence: ["iridescenceTexture", "iridescenceThicknessTexture"],
  KHR_materials_sheen: ["sheenColorTexture", "sheenRoughnessTexture"],
  KHR_materials_specular: ["specularTexture", "specularColorTexture"],
  KHR_materials_transmission: ["transmissionTexture"],
  KHR_materials_unlit: [],
  KHR_materials_volume: ["thicknessTexture"],
} as const;

/** Only RGB in these slots uses the sRGB transfer function. Alpha stays linear. */
export function modelColorTexture(slot: string) {
  return (
    slot === "baseColorTexture" ||
    slot === "emissiveTexture" ||
    slot === "specularColorTexture" ||
    slot === "sheenColorTexture"
  );
}
