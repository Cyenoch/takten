import { spatialShading, type QualityTier } from "@takten/render";
import { ShaderChunk, type Material } from "three";

export function installShadingGL(material: Material, tier: QualityTier) {
  const { specularAaVariance, specularAaThreshold } = spatialShading[tier];
  const compile = material.onBeforeCompile;
  const key = material.customProgramCacheKey() + "/shading/" + tier;
  material.customProgramCacheKey = () => key;
  material.onBeforeCompile = function (stage, renderer) {
    compile.call(this, stage, renderer);
    if (stage.defines?.TK_SURFACE_PASS) return;
    if (stage.numRectAreaLights) {
      // At normal incidence the projected view direction is zero. Any tangent
      // spans the isotropic LTC lobe, including for a separate clearcoat normal.
      stage.fragmentShader = stage.fragmentShader
        .replace(
          "#include <lights_physical_pars_fragment>",
          ShaderChunk.lights_physical_pars_fragment,
        )
        .replace(
          "T1 = normalize( V - N * dot( V, N ) );",
          `T1 = V - N * dot(V, N);
          if (dot(T1, T1) < 1e-12)
            T1 = cross(abs(N.y) < 0.9 ? vec3(0,1,0) : vec3(1,0,0), N);
          T1 = normalize(T1);`,
        );
    }
    // Retain the chunk for physical extensions. Replace its additive geometric
    // roughness with variance in GGX alpha squared, using the final mapped normal.
    const filter = specularAaVariance
      ? `
    highp vec3 tkNormalDx=dFdx(normal);
    highp vec3 tkNormalDy=dFdy(normal);
    highp float tkKernel=min(${2 * specularAaVariance}*(dot(tkNormalDx,tkNormalDx)+dot(tkNormalDy,tkNormalDy)),${specularAaThreshold});
    highp float tkAlpha=roughnessFactor*roughnessFactor;
    material.roughness=clamp(sqrt(sqrt(tkAlpha*tkAlpha+tkKernel)),0.045,1.0);`
      : "material.roughness=clamp(roughnessFactor,0.045,1.0);";
    stage.fragmentShader = stage.fragmentShader
      .replace("#include <lights_physical_fragment>", "$&\n" + filter)
      .replace(
        "#include <lights_fragment_end>",
        `
        #if defined(USE_ENVMAP) || defined(TK_REFLECTION_PROBE)
        highp vec3 tkReflect=reflect(-geometryViewDir,normal);
        highp float tkHorizon=clamp(1.0+1.3*dot(tkReflect,nonPerturbedNormal),0.0,1.0);
        radiance*=tkHorizon*tkHorizon;
        #endif
        #include <lights_fragment_end>`,
      );
  };
}
