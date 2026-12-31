import {
  NoBlending,
  ShaderMaterial,
  type Texture,
  type WebGLRenderer,
  type WebGLRenderTarget,
} from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { IndirectUniforms, type IndirectPipeline } from "./indirect";
import { resolveBlend } from "./reflections";
import { visibilityGLSL } from "./visibilityGL";

export const sectorMaskGLSL = `
// GLSL ES 3.00 has no bitCount. SWAR counts all four bytes in parallel.
uint popcnt32(uint x) {
  x -= (x >> 1u) & 0x55555555u;
  x = (x & 0x33333333u) + ((x >> 2u) & 0x33333333u);
  return (((x + (x >> 4u)) & 0x0f0f0f0fu) * 0x01010101u) >> 24u;
}
uint sectors(vec2 arc) {
  vec2 limits=clamp(arc,0.0,1.0)*32.0;
  if (limits.x>=limits.y) return 0u;
  uint first=uint(clamp(floor(limits.x),0.0,31.0));
  uint last=uint(clamp(ceil(limits.y)-1.0,0.0,31.0));
  return (0xffffffffu << first) & (0xffffffffu >> (31u-last));
}`;

export function indirectGL(renderer: WebGLRenderer): IndirectPipeline<WebGLRenderTarget> {
  const trace = `
${sectorMaskGLSL}
void main() {
  ivec2 size=textureSize(tkDepth,0);
  ivec2 p=ivec2(gl_FragCoord.xy)*2;
  float d=texelFetch(tkDepth,p,0).r;
  if (emptyDepth(d)) {gl_FragColor=vec4(0.0); return;}
  vec3 center=viewPoint(p,d);
  bool perspective=tkProjection[3][3]==0.0;
  vec3 eye=perspective ? normalize(-center) : vec3(0,0,1);
  vec3 n=normalAt(p);
  float reach=0.5*float(size.y)*tkProjection[1][1]*tkTrace.x/(perspective ? -center.z : 1.0);
  float azimuth=noise(p), jitter=noise(p.yx+ivec2(31,7));
  vec3 radiance=vec3(0);
  float occluded=0.0;
  for (int slice=0;slice<4;slice++) {
    float phi=3.14159265*(float(slice)+azimuth)/4.0;
    vec2 dir=vec2(cos(phi),sin(phi));
    vec3 tangent=normalize(vec3(dir,0.0)-eye*dot(vec3(dir,0.0),eye));
    float gamma=atan(dot(n,tangent),max(1e-6,dot(n,eye)));
    uint occupied=0u;
    for (int stepIndex=0;stepIndex<6;stepIndex++) {
      float t=(float(stepIndex)+0.5+0.5*jitter)/6.0;
      float span=max(float(stepIndex+1),reach*(exp2(3.0*t)-1.0)/7.0);
      ivec2 delta=ivec2(round(dir*span));
      for(int side=-1;side<=1;side+=2) {
        ivec2 q=p+side*delta;
        if (outside(q,size)) continue;
        float z=texelFetch(tkDepth,q,0).r;
        if (emptyDepth(z)) continue;
        vec3 ray=viewPoint(q,z)-center;
        float distanceToHit=length(ray);
        if (distanceToHit>=tkTrace.x || distanceToHit<1e-5) continue;
        vec3 incoming=ray/distanceToHit;
        float cosine=dot(n,incoming);
        if (cosine<=0.001) continue;
        vec3 back=ray-eye*tkTrace.y;
        vec2 angle=acos(clamp(vec2(dot(incoming,eye),dot(normalize(back),eye)),-1.0,1.0));
        vec2 arc=(float(side)*angle-gamma)/3.14159265+0.5;
        uint coverage=sectors(side>0 ? arc : arc.yx);
        uint fresh=coverage & ~occupied;
        occupied |= coverage;
        if (fresh==0u) continue;
        float facing=max(0.0,dot(normalAt(q),-incoming));
        float w=float(popcnt32(fresh))*(cosine*facing)*(1.0-smoothstep(0.7,1.0,distanceToHit/tkTrace.x));
        float lod=clamp(log2(max(span*0.125,1.0)),0.0,tkTrace.w);
        radiance+=textureLod(tkOpaque,(vec2(q)+0.5)/vec2(size),lod).rgb*w;
      }
    }
    occluded+=float(popcnt32(occupied));
  }
  gl_FragColor=vec4(radiance*(tkTrace.z/128.0),1.0-occluded/128.0);
}`;

  const filter = `
void main() {
  ivec2 pixel=ivec2(gl_FragCoord.xy);
  #ifdef TK_RESOLVE
    ivec2 p=pixel;
  #else
    ivec2 p=pixel*2;
  #endif
  float d=texelFetch(tkDepth,p,0).r;
  if (emptyDepth(d)) {gl_FragColor=vec4(0.0); return;}
  vec3 center=viewPoint(p,d), n=normalAt(p);
  ivec2 size=textureSize(tkOcclusion,0);
  float tolerance=clamp(tkTrace.y*0.25,0.002,tkTrace.x*0.1+0.002);
  vec4 sum=vec4(0);
  float weights=0.0;
  #ifdef TK_RESOLVE
  for (int i=0;i<4;i++) {
    ivec2 q=p/2+ivec2(i%2,i/2);
    vec2 weight=1.0-abs(vec2(q)-vec2(p)*0.5);
    float w=weight.x*weight.y;
  #else
  for (int i=-2;i<=2;i++) {
    ivec2 q=pixel+i*tkAxis;
    float w=i==0 ? 6.0 : abs(i)==1 ? 4.0 : 1.0;
  #endif
    if (w<=0.0 || outside(q,size)) continue;
    float raw=texelFetch(tkDepth,q*2,0).r;
    if (emptyDepth(raw)) continue;
    vec3 delta=viewPoint(q*2,raw)-center;
    w*=smoothstep(0.8,1.0,dot(n,normalAt(q*2)));
    w*=1.0-smoothstep(0.0,tolerance,abs(dot(n,delta)));
    w*=1.0-smoothstep(tkTrace.x*0.1,tkTrace.x*0.25,abs(delta.z));
    sum+=texelFetch(tkOcclusion,q,0)*w;
    weights+=w;
  }
  vec4 value=sum/max(weights,1e-6);
  #ifdef TK_RESOLVE
    gl_FragColor=vec4(value.rgb*texelFetch(tkAlbedo,p,0).rgb,0.0);
  #else
    gl_FragColor=value;
  #endif
}`;
  const uniforms = new IndirectUniforms();
  const image = () => ({ value: null as Texture | null });
  const bindings = {
    tkDepth: image(),
    tkSurface: image(),
    tkOcclusion: image(),
    tkOpaque: image(),
    tkAlbedo: image(),
    tkTrace: { value: uniforms.settings },
    tkProjection: { value: uniforms.projection },
    tkInverse: { value: uniforms.inverse },
  };
  const pass = (name: string, shader: string) =>
    new ShaderMaterial({
      name,
      uniforms: bindings,
      depthTest: false,
      depthWrite: false,
      blending: NoBlending,
      vertexShader: "void main() { gl_Position=vec4(position.xy,0.0,1.0); }",
      fragmentShader: visibilityGLSL + "uniform highp sampler2D tkOpaque, tkAlbedo;\n" + shader,
    });
  const gather = pass("SSIL", trace);
  const horizontal = pass("SSILHorizontal", "const ivec2 tkAxis=ivec2(1,0);\n" + filter);
  const vertical = pass("SSILVertical", "const ivec2 tkAxis=ivec2(0,1);\n" + filter);
  const add = Object.assign(pass("SSILResolve", "#define TK_RESOLVE\n" + filter), resolveBlend);
  const quad = new FullScreenQuad(gather);
  function render(material: ShaderMaterial, target: WebGLRenderTarget, input: Texture | null) {
    bindings.tkOcclusion.value = input;
    renderer.setRenderTarget(target);
    quad.material = material;
    quad.render(renderer);
  }
  return {
    uniforms,
    draw({ bounce, horizontal: scratch }, surface, opaque, linear, reuse) {
      bindings.tkDepth.value = surface.target.depthTexture;
      bindings.tkSurface.value = surface.target.texture;
      bindings.tkAlbedo.value = surface.albedo!;
      bindings.tkOpaque.value = opaque;
      const { autoClear } = renderer;
      try {
        renderer.autoClear = false;
        if (!reuse) {
          render(gather, bounce, null);
          render(horizontal, scratch, bounce.texture);
          render(vertical, bounce, scratch.texture);
        }
        render(add, linear, bounce.texture);
      } finally {
        bindings.tkDepth.value = bindings.tkSurface.value = bindings.tkAlbedo.value = null;
        bindings.tkOpaque.value = bindings.tkOcclusion.value = null;
        renderer.autoClear = autoClear;
      }
    },
    dispose() {
      quad.dispose();
      for (const material of [gather, horizontal, vertical, add]) material.dispose();
    },
  };
}
