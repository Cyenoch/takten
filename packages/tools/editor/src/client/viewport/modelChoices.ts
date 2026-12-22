import { DataError, validateModelSelection3D, type ModelDescriptor3D } from "@takten/assets";

/** A model can contain several scenes that share only some clips and materials. */
export function modelChoices(model: ModelDescriptor3D, scene: string, blend = false) {
  const valid = (selection: { clip: string } | { material: string; blend: boolean }) => {
    try {
      validateModelSelection3D("model", model, { scene, ...selection });
      return true;
    } catch (error) {
      if (!(error instanceof DataError || (error instanceof Error && error.constructor === Error)))
        throw error;
      return false;
    }
  };
  return {
    clips: model.clips.filter(({ name }) => valid({ clip: name })),
    materials: model.materials.filter((material) => valid({ material, blend })),
  };
}
