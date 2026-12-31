import { ShaderChunk, type Material } from "three";
import type { ToonProfile } from "./toon";

const declarations = `
uniform highp vec3 tkShadowTint, tkRimColor;
uniform highp vec4 tkBands;
#ifdef TK_RAMP
uniform highp sampler2D tkRamp;
#endif
#ifdef TK_HAIR
#ifndef USE_TANGENT
varying highp float tkStrandU;
#endif
vec3 tkStrand;
#endif

vec3 tkDiffuseBand(float cosine) {
  #ifdef TK_RAMP
    ivec2 size = textureSize(tkRamp,0);
    if (size.x == 1) return texelFetch(tkRamp,ivec2(0,size.y/2),0).rgb;
    float count = float(size.x);
  #else
    float count = tkBands.x;
  #endif
  float x = cosine * count;
  float edge = clamp(floor(x+0.5),1.0,count-1.0);
  float aa = clamp(0.5*fwidth(x),0.0001,0.5);
  float weight = smoothstep(edge-aa,edge+aa,x);
  #ifdef TK_RAMP
    ivec2 right = ivec2(int(edge),size.y/2);
    return mix(texelFetch(tkRamp,right-ivec2(1,0),0).rgb,texelFetch(tkRamp,right,0).rgb,weight);
  #else
    return vec3((edge-1.0+weight)/(count-1.0));
  #endif
}

float tkHighlight(vec3 n, vec3 h) {
  float lobe = clamp(dot(n,h),0.0,1.0);
  #ifdef TK_HAIR
    float alignment = dot(tkStrand,h);
    float hair = sqrt(max(0.0,1.0-alignment*alignment));
    lobe = mix(lobe,hair,tkBands.z);
  #endif
  float aa = max(0.0001,0.5*fwidth(lobe));
  return tkBands.y < 1.0 ? smoothstep(tkBands.y-aa,tkBands.y+aa,lobe) : 0.0;
}
`;

/** Keep Three's indirect lighting, material channels and the common incoming
 * light (including atlas shadows and clustered attenuation). */
export function installToonGL(
  material: Material,
  { bands, shadow, rim, ramp }: ToonProfile,
  tangents: boolean,
) {
  const before = material.onBeforeCompile;
  const hair = bands.z > 0;
  if (tangents && !("normalMap" in material && material.normalMap))
    material.defines = { ...material.defines, USE_TANGENT: "" };
  const key = material.customProgramCacheKey() + "/toon/" + !!ramp + "/" + hair + "/" + tangents;
  material.customProgramCacheKey = () => key;
  material.onBeforeCompile = function (stage, renderer) {
    before.call(this, stage, renderer);
    if (stage.defines?.TK_SURFACE_PASS) return;
    const { uniforms } = stage;
    uniforms.tkBands = { value: bands };
    uniforms.tkShadowTint = { value: shadow };
    uniforms.tkRimColor = { value: rim };
    if (ramp) uniforms.tkRamp = { value: ramp };
    if (hair && !tangents)
      stage.vertexShader =
        "varying highp float tkStrandU;\n" +
        stage.vertexShader.replace("#include <uv_vertex>", "$&\n tkStrandU=uv.x;");
    stage.fragmentShader =
      "precision highp float;\n" +
      (ramp ? "#define TK_RAMP\n" : "") +
      (hair ? "#define TK_HAIR\n" : "") +
      declarations +
      stage.fragmentShader
        .replace(
          "#include <lights_physical_pars_fragment>",
          ShaderChunk.lights_physical_pars_fragment,
        )
        .replace(
          "reflectedLight.directSpecular += irradiance * specularBRDF * material.multiScatteringCompensation;",
          `vec3 tkH = directLight.direction + geometryViewDir;
           tkH *= inversesqrt(max(dot(tkH,tkH),1e-10));
           reflectedLight.directSpecular += irradiance * material.specularColorBlended * tkHighlight(geometryNormal,tkH);`,
        )
        .replace(
          "reflectedLight.directDiffuse += irradiance * diffuseBRDF * ( 1.0 - F );",
          "reflectedLight.directDiffuse += directLight.color * tkDiffuseBand(dotNL) * (1.0-tkShadowTint) * diffuseBRDF;",
        )
        .replace(
          "#include <lights_physical_fragment>",
          `$&
        #ifdef TK_HAIR
          #ifdef USE_TANGENT
            vec3 tkT = vTangent * faceDirection;
          #else
            vec3 tkT = cross(dFdy(-vViewPosition),normal)*dFdx(tkStrandU)
                     + cross(normal,dFdx(-vViewPosition))*dFdy(tkStrandU);
          #endif
          tkT -= normal * dot(normal,tkT);
          tkT *= inversesqrt(max(dot(tkT,tkT),1e-20));
          tkStrand = normalize(tkT + normal * 0.15);
        #endif
        vec3 tkV = isOrthographic ? vec3(0,0,1) : normalize(vViewPosition);
        reflectedLight.directDiffuse += material.diffuseContribution * tkShadowTint;
        reflectedLight.directSpecular += tkRimColor * pow(1.0-clamp(dot(normal,tkV),0.0,1.0),tkBands.w);`,
        );
  };
}
