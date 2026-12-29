import { NoBlending, ShaderMaterial, type Texture, type WebGLRenderer } from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import type { OutlineFlood } from "./outlines";

const nearest = `
uniform highp sampler2D tkSeeds;
ivec4 tkNearest(ivec2 p, int jump) {
  ivec2 size = textureSize(tkSeeds,0);
  ivec4 best = ivec4(0);
  int bestDistance = 32768;
  int bestRank = 0;
  for (int y=1; y>=-1; --y) {
    for (int x=-1; x<=1; ++x) {
      ivec2 shift = ivec2(x,y) * jump;
      ivec2 q = p + shift;
      if (any(lessThan(q,ivec2(0))) || any(greaterThanEqual(q,size))) continue;
      ivec4 sampleValue = ivec4(round(255.0 * texelFetch(tkSeeds,q,0)));
      int rank = sampleValue.z + sampleValue.w * 256;
      if (rank==0) continue;
      ivec2 delta = sampleValue.xy - 127 + shift;
      int d = delta.x * delta.x + delta.y * delta.y;
      if (d<bestDistance || (d==bestDistance && rank>bestRank)) {
        bestDistance = d;
        bestRank = rank;
        best = ivec4(delta+127,sampleValue.zw);
      }
    }
  }
  return best;
}`;

export function outlineFloodGL(renderer: WebGLRenderer): OutlineFlood {
  const tkSeeds = { value: null as Texture | null };
  const tkJump = { value: 1 };
  const material = new ShaderMaterial({
    uniforms: { tkSeeds, tkJump },
    depthTest: false,
    depthWrite: false,
    blending: NoBlending,
    toneMapped: false,
    vertexShader: "void main(){gl_Position=vec4(position.xy,0.0,1.0);}",
    fragmentShader: `precision highp float;
precision highp int;
${nearest}
uniform int tkJump;
void main(){
  gl_FragColor=vec4(tkNearest(ivec2(gl_FragCoord.xy),tkJump))/255.0;
}`,
  });
  const quad = new FullScreenQuad(material);
  return {
    draw(input, step) {
      tkSeeds.value = input;
      tkJump.value = step;
      quad.render(renderer);
    },
    dispose() {
      quad.dispose();
      material.dispose();
    },
  };
}

export const outlineGL = `
${nearest}
uniform highp sampler2D tkSelectedDepth, tkSceneDepth, tkPalette;
vec4 tkOutline(vec2 uv, vec4 mapped) {
  ivec2 p = ivec2(uv * vec2(textureSize(tkSeeds, 0)));
  ivec4 seed = tkNearest(p,1);
  int rank = seed.z + seed.w * 256;
  ivec2 delta = seed.xy - 127;
  if (rank==0 || all(equal(delta,ivec2(0)))) return mapped;
  vec4 line = texelFetch(tkPalette,ivec2(0,rank-1),0);
  float coverage = clamp(line.w+1.0-length(vec2(delta)),0.0,1.0);
  if (coverage==0.0) return mapped;
  ivec2 q = p+delta;
  float depth = texelFetch(tkSelectedDepth,q,0).r;
  bool hidden = tkDepthInFront(texelFetch(tkSceneDepth,p,0).r,depth)
             || tkDepthInFront(texelFetch(tkSceneDepth,q,0).r,depth);
  vec2 opacity = texelFetch(tkPalette,ivec2(1,rank-1),0).xy;
  return mix(mapped,vec4(line.rgb,1.0),coverage * (hidden ? opacity.y : opacity.x));
}`;
