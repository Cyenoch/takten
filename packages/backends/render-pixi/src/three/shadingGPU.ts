import { spatialShading, type QualityTier } from "@takten/render";
import {
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  type Node,
  type NodeBuilder,
} from "three/webgpu";
import { float, materialRoughness, normalView, roughness } from "three/tsl";
import { bentEnvironmentGPU } from "./visibilityGPU";
import { ReflectionLighting } from "./reflectionGPU";
import type { ReflectionBinding } from "./reflectionProbes";
import type { ToonProfile } from "./toon";
import { ToonLighting } from "./toonGPU";

function filterSpecular(material: MeshStandardNodeMaterial, tier: QualityTier) {
  const { specularAaVariance, specularAaThreshold } = spatialShading[tier];
  const base = material.roughnessNode
    ? float(material.roughnessNode as Node<"float">)
    : materialRoughness;
  if (!specularAaVariance) {
    roughness.assign(base.clamp(0.045, 1));
    return;
  }
  const dx = normalView.dFdx(),
    dy = normalView.dFdy();
  const variance = dx
    .dot(dx)
    .add(dy.dot(dy))
    .mul(2 * specularAaVariance)
    .min(specularAaThreshold);
  const alpha = base.mul(base);
  roughness.assign(alpha.mul(alpha).add(variance).sqrt().sqrt().clamp(0.045, 1));
}

// setupVariants runs after the normal map and before Three's DFG lookup and BRDFs.
class FilteredStandard extends MeshStandardNodeMaterial {
  tier: QualityTier = "high";
  // r188 NodeMaterial.copy skips undefined destination fields. Diffuse
  // scattering clones need the same lighting model as the visible surface.
  toon: ToonProfile | null = null;
  override setupLightingModel() {
    return this.toon ? new ToonLighting(this.toon) : super.setupLightingModel();
  }
  probes?: ReflectionLighting;
  override setupMaterialLightings(builder: NodeBuilder) {
    const nodes = super.setupMaterialLightings(builder);
    if (this.probes) nodes.push(this.probes);
    return nodes;
  }
  override setupEnvironment(builder: NodeBuilder) {
    return bentEnvironmentGPU(builder, super.setupEnvironment(builder));
  }
  override setupVariants(builder: NodeBuilder) {
    super.setupVariants(builder);
    filterSpecular(this, this.tier);
  }
  override customProgramCacheKey() {
    const style = this.toon;
    const variant = style ? "/toon/" + !!style.ramp + "/" + (style.bands.z > 0) : "";
    return super.customProgramCacheKey() + "/shading/" + this.tier + variant;
  }
}
class FilteredPhysical extends MeshPhysicalNodeMaterial {
  tier: QualityTier = "high";
  probes?: ReflectionLighting;
  override setupMaterialLightings(builder: NodeBuilder) {
    const nodes = super.setupMaterialLightings(builder);
    if (this.probes) nodes.push(this.probes);
    return nodes;
  }
  override setupEnvironment(builder: NodeBuilder) {
    return bentEnvironmentGPU(builder, super.setupEnvironment(builder));
  }
  override setupVariants(builder: NodeBuilder) {
    super.setupVariants(builder);
    filterSpecular(this, this.tier);
  }
  override customProgramCacheKey() {
    return super.customProgramCacheKey() + "/shading/" + this.tier;
  }
}
export function filteredMaterial(
  source: MeshStandardNodeMaterial,
  tier: QualityTier,
  probes?: readonly ReflectionBinding[],
  toon?: ToonProfile,
) {
  const material =
    source instanceof MeshPhysicalNodeMaterial ? new FilteredPhysical() : new FilteredStandard();
  material.copy(source);
  material.tier = tier;
  if (material instanceof FilteredStandard) material.toon = toon ?? null;
  if (probes) material.probes = new ReflectionLighting(probes);
  return material;
}
