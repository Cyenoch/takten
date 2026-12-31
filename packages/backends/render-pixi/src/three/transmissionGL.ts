import type { MeshPhysicalMaterial, Texture } from "three";
import { transmissionInputs } from "./pyramid";

/** Reuse Three's physical shading and UV transforms, but sample our opaque pass. */
export function installTransmissionGL(material: MeshPhysicalMaterial) {
  const {
    transmission,
    transmissionMap,
    thicknessMap,
    thickness,
    attenuationColor,
    attenuationDistance,
  } = material;
  const scene = { value: null as Texture | null };
  const maxLod = { value: 0 };
  transmissionInputs.set(material, (texture, lod) => {
    scene.value = texture;
    maxLod.value = lod;
  });
  // Three classifies a positive transmission as a request to render its own opaque scene.
  material.transmission = 0;
  material.transparent = true;
  material.depthWrite = false;
  const compile = material.onBeforeCompile;
  const key = [
    material.customProgramCacheKey(),
    "glass",
    transmissionMap?.channel,
    thicknessMap?.channel,
  ].join("/");
  material.customProgramCacheKey = () => key;
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    if (shader.defines?.TK_SURFACE_PASS) return;
    const uniforms = shader.uniforms;
    uniforms.tkGlassScene = scene;
    uniforms.tkGlassMaxLod = maxLod;
    uniforms.tkGlassFactor = { value: transmission };
    uniforms.tkThickness = { value: thickness };
    uniforms.tkAttenuation = { value: attenuationColor };
    uniforms.tkInvDistance = { value: attenuationDistance > 0 ? 1 / attenuationDistance : 0 };
    let defines = "";
    const channels = new Set<number>();
    for (const [name, map] of Object.entries({ transmissionMap, thicknessMap })) {
      if (!map) continue;
      if (map.matrixAutoUpdate) map.updateMatrix();
      uniforms[name] = { value: map };
      uniforms[name + "Transform"] = { value: map.matrix };
      const flag = name.toUpperCase();
      defines +=
        "#define USE_" + flag + "\n#define " + flag + "_UV uv" + (map.channel || "") + "\n";
      if (map.channel) channels.add(map.channel);
    }
    let attributes = "";
    for (const channel of channels)
      attributes += "#ifndef USE_UV" + channel + "\nattribute vec2 uv" + channel + ";\n#endif\n";
    shader.vertexShader =
      attributes +
      defines +
      "varying highp vec3 tkGlassScale;\n" +
      shader.vertexShader.replace(
        "#include <project_vertex>",
        `
        #include <project_vertex>
        mat4 tkGlassMatrix = modelMatrix;
        #ifdef USE_INSTANCING
          tkGlassMatrix *= instanceMatrix;
        #endif
        tkGlassScale = vec3(length(tkGlassMatrix[0].xyz), length(tkGlassMatrix[1].xyz), length(tkGlassMatrix[2].xyz));
      `,
      );
    shader.fragmentShader =
      "precision highp float;\n" +
      defines +
      `
      varying highp vec3 tkGlassScale;
      uniform highp sampler2D tkGlassScene;
      uniform highp float tkGlassMaxLod, tkGlassFactor, tkThickness, tkInvDistance;
      uniform highp vec3 tkAttenuation;
      uniform highp mat4 projectionMatrix;
      #ifdef USE_TRANSMISSIONMAP
        uniform sampler2D transmissionMap;
      #endif
      #ifdef USE_THICKNESSMAP
        uniform sampler2D thicknessMap;
      #endif
    ` +
      shader.fragmentShader.replace(
        "#include <transmission_fragment>",
        `
      {
        float tkFactor = tkGlassFactor;
        float tkDistance = tkThickness;
        #ifdef USE_TRANSMISSIONMAP
          tkFactor *= texture2D(transmissionMap, vTransmissionMapUv).r;
        #endif
        #ifdef USE_THICKNESSMAP
          tkDistance *= texture2D(thicknessMap, vThicknessMapUv).g;
        #endif
        vec3 tkRay = refract(-geometryViewDir, normal, 1.0 / material.ior);
        vec3 tkWorldRay = (tkRay * mat3(viewMatrix)) * tkGlassScale * tkDistance;
        vec3 tkExit = -vViewPosition + mat3(viewMatrix) * tkWorldRay;
        vec4 tkClip = projectionMatrix * vec4(tkExit, 1.0);
        vec2 tkUv = tkClip.xy / max(tkClip.w, 1e-6) * 0.5 + 0.5;
        float tkBlur = clamp((material.roughness - 0.045) / 0.955, 0., 1.) * clamp(2.0 * material.ior - 2.0, 0., 1.);
        vec4 tkLight = textureLod(tkGlassScene, tkUv, tkGlassMaxLod * tkBlur);
        vec3 tkAbsorption = exp(log(max(tkAttenuation, vec3(1e-8))) * (length(tkWorldRay) * tkInvDistance));
        vec3 tkF = EnvironmentBRDF(normal, geometryViewDir, material.specularColorBlended, material.specularF90, material.roughness);
        vec3 tkTransmittance = tkAbsorption * material.diffuseContribution;
        totalDiffuse = mix(totalDiffuse, (1.0 - tkF) * tkLight.rgb * tkTransmittance, tkFactor);
        diffuseColor.a *= 1.0 - (1.0 - tkLight.a) * dot(tkTransmittance, vec3(1.0 / 3.0)) * tkFactor;
      }
    `,
      );
  };
}
