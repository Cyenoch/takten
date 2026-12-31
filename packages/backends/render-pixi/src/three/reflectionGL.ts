import { ShaderChunk, type Material } from "three";
import type { ReflectionBinding } from "./reflectionProbes";
import { irradianceShader, parallaxShader, reflectionWeightGL } from "./reflectionSampling";

// Preserve baked, ambient and analytic lighting. Only the global IBL uses the uncovered weight.
const exterior = ShaderChunk.lights_fragment_maps
  .replace("irradiance += getIBLIrradiance", "irradiance += tkExterior * getIBLIrradiance")
  .replace("radiance += iblRadiance;", "radiance += tkExterior * iblRadiance;")
  .replace(
    "clearcoatRadiance += getIBLRadiance",
    "clearcoatRadiance += tkExterior * getIBLRadiance",
  );

function specular(i: number, coat: boolean) {
  const normal = coat ? "geometryClearcoatNormal" : "radianceNormal";
  const roughness = coat ? "material.clearcoatRoughness" : "material.roughness";
  const output = coat ? "clearcoatRadiance" : "radiance";
  return `{
    highp float rough = ${roughness};
    highp vec3 ray = normalize(mix(reflect(-geometryViewDir, ${normal}), ${normal}, pow4(rough)));
    highp float visibility = 1.0;
    #ifdef TK_BENT_NORMAL
      visibility = tkCone(ray, rough);
      ray = normalize(mix(ray, tkBent, 0.5 * rough * (1.0 - tkMask.g)));
    #endif
    highp vec3 captureRay = mat3(tkCapture${i}) * ray;
    highp vec3 direction = tkBoxRay(tkPoint${i}, captureRay, tkToLocal${i}, tkExtent${i}.xyz, tkParams${i}.y);
    highp float lod = tkParams${i}.z * rough * (2.0 - rough);
    ${output} += textureLod(tkCube${i}, direction, lod).rgb * (power * visibility);
  }`;
}

export function installReflectionsGL(material: Material, probes: readonly ReflectionBinding[]) {
  const compile = material.onBeforeCompile;
  const key = material.customProgramCacheKey() + "/reflections/" + probes.length;
  material.customProgramCacheKey = () => key;
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    if (shader.defines?.TK_SURFACE_PASS) return;
    let declarations = `precision highp float;
#define TK_REFLECTION_PROBE
${reflectionWeightGL}
${parallaxShader("glsl")}
${irradianceShader("glsl")}
`;
    let weights = "highp float tkExterior = 1.0;\n";
    let light = "";
    for (const [i, probe] of probes.entries()) {
      shader.uniforms["tkCube" + i] = {
        get value() {
          return probe.maps.cube;
        },
      };
      shader.uniforms["tkSH" + i] = {
        get value() {
          return probe.maps.harmonics;
        },
      };
      shader.uniforms["tkCapture" + i] = { value: probe.capture };
      shader.uniforms["tkToLocal" + i] = { value: probe.toLocal };
      shader.uniforms["tkExtent" + i] = { value: probe.extent };
      shader.uniforms["tkParams" + i] = { value: probe.params };
      declarations += `
uniform highp samplerCube tkCube${i};
uniform highp sampler2D tkSH${i};
uniform highp mat4 tkCapture${i};
uniform highp mat3 tkToLocal${i};
uniform highp vec4 tkExtent${i}, tkParams${i};
`;
      weights += `
  highp vec3 tkPoint${i} = (tkCapture${i} * vec4(geometryPosition, 1.0)).xyz;
  highp float tkWeight${i} = tkExterior * tkReflectionWeight(tkToLocal${i} * tkPoint${i}, tkExtent${i}, tkParams${i}.y);
  tkExterior -= tkWeight${i};
`;
      light += `
  if (tkWeight${i} > 0.0) {
    highp float power = tkWeight${i} * tkParams${i}.x;
    highp vec3 diffuseNormal = geometryNormal;
    #ifdef TK_BENT_NORMAL
      diffuseNormal = normalize(mix(tkBent, diffuseNormal, 0.25));
    #endif
    highp vec3 n = normalize(mat3(tkCapture${i}) * diffuseNormal);
    irradiance += tkLocalIrradiance(tkSH${i}, n, tkParams${i}.w) * power;
    ${specular(i, false)}
    #ifdef USE_CLEARCOAT
      ${specular(i, true)}
    #endif
  }
`;
    }
    // Install after room visibility has attenuated the exterior, before the BRDF.
    shader.fragmentShader =
      declarations +
      shader.fragmentShader
        .replace("#include <lights_fragment_maps>", weights + exterior)
        .replace("#include <lights_fragment_end>", light + "#include <lights_fragment_end>");
  };
}
