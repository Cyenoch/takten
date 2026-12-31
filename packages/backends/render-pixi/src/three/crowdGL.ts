import type { Material } from "three";
import type { CrowdBinding } from "./crowd";

// Keep r188's skinbase, skinnormal and skinning chunks in all passes.
const palette = /* glsl */ `
#define USE_SKINNING
attribute vec4 skinIndex;
attribute vec4 skinWeight;
attribute float tkSkinRow;
uniform highp sampler2D tkBonePalette;
const mat4 bindMatrix = mat4(1.0);
mat4 getBoneMatrix(const in float joint) {
  ivec2 p = ivec2(int(joint) * 4, int(tkSkinRow));
  return mat4(texelFetch(tkBonePalette, p, 0),
              texelFetch(tkBonePalette, p + ivec2(1,0), 0),
              texelFetch(tkBonePalette, p + ivec2(2,0), 0),
              texelFetch(tkBonePalette, p + ivec2(3,0), 0));
}
attribute vec4 tkBind0;
attribute vec4 tkBind1;
attribute vec4 tkBind2;
#define bindMatrixInverse transpose(mat4(tkBind0,tkBind1,tkBind2,vec4(0.0,0.0,0.0,1.0)))
`;

const vertexAnimation = /* glsl */ `
attribute float tkSkinRow;
attribute vec2 tkClipTime;
attribute vec3 tkDeltaMin;
attribute vec3 tkDeltaSpan;
uniform highp sampler2D tkBonePalette;
vec3 tkVertexDelta(int channel) {
  int width = textureSize(tkBonePalette,0).x;
  int offset = gl_VertexID * TK_TEXELS + channel;
  float frame = tkClipTime.x * tkClipTime.y;
  int current = int(floor(frame));
  int next = min(current + 1, int(tkClipTime.y));
  ivec2 point = ivec2(offset % width, offset / width + int(tkSkinRow) * TK_ROWS);
  vec3 a = texelFetch(tkBonePalette,point+ivec2(0,current*TK_ROWS),0).xyz;
  vec3 b = texelFetch(tkBonePalette,point+ivec2(0,next*TK_ROWS),0).xyz;
  return mix(a,b,fract(frame));
}
`;

export function installCrowdGL(material: Material, { texture, vertex }: CrowdBinding) {
  const compile = material.onBeforeCompile;
  const key = material.customProgramCacheKey();
  const variant = vertex
    ? "/vat/" + vertex.part.rowsPerFrame + "/" + vertex.part.texels
    : "/instancedSkin";
  material.customProgramCacheKey = () => key + variant;
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    shader.uniforms.tkBonePalette = { value: texture };
    if (vertex) {
      const { texels, rowsPerFrame } = vertex.part;
      const declarations = vertexAnimation
        .replaceAll("TK_ROWS", String(rowsPerFrame))
        .replaceAll("TK_TEXELS", String(texels));
      shader.vertexShader = shader.vertexShader
        .replace("#include <skinning_pars_vertex>", declarations)
        .replace(
          "#include <skinning_vertex>",
          "transformed += tkDeltaMin + tkVertexDelta(0) * tkDeltaSpan;",
        )
        .replace(
          "#include <skinnormal_vertex>",
          "objectNormal += tkVertexDelta(1);\n#ifdef USE_TANGENT\nobjectTangent += tkVertexDelta(2);\n#endif",
        );
      return;
    }
    shader.vertexShader = shader.vertexShader.replace("#include <skinning_pars_vertex>", palette);
  };
}
