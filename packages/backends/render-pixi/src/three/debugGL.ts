import { MeshBasicMaterial, NoBlending, ShaderMaterial, WebGLRenderer, type Texture } from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { DebugViews, type DebugFactory } from "./debugViews";
import { LightClusters } from "@takten/render";

const { columns, rows, slices } = LightClusters;

// SurfaceTargets packs an octahedral normal, roughness and seven bits of metalness.
// Display the active visibility and filtered radiance attachments in their native grids.
const fragment = `precision highp float;
precision highp int;
uniform highp sampler2D surfaceMap, depthMap, radiance, extraMap;
uniform vec4 clip, controls, ends, fades;
float eyeDepth(ivec2 p){
  float z=texelFetch(depthMap,p,0).r;
  if(clip.w>0.0) z=1.0-z;
  return clip.z>0.0 ? mix(clip.x,clip.y,z) : clip.x*clip.y/mix(clip.y,clip.x,z);
}
void main(){
  ivec2 p=ivec2(gl_FragCoord.xy), size=textureSize(surfaceMap,0);
  // The shared WebGL display target uses Pixi's top-down texture coordinates.
  p.y=size.y-1-p.y;
  vec2 uv=(vec2(p)+0.5)/vec2(size);
  if (controls.x>=10.0) {
    vec4 sampleColor=texelFetch(extraMap,p,0);
    if (controls.x==12.0 && sampleColor.a==0.0) discard;
    gl_FragColor=vec4(sampleColor.rgb,1);
    return;
  }
  vec4 s=texelFetch(surfaceMap,p,0);
  vec2 xy=s.rg*2.0-1.0;
  vec3 n=vec3(xy,1.0-abs(xy.x)-abs(xy.y));
  n.xy-=sign(n.xy)*max(-n.z,0.0);
  n=normalize(n);
  float d=eyeDepth(p);
  int mode=int(controls.x);
  vec3 c=n*0.5+0.5;
  if(mode==1)c=vec3(s.b);
  if(mode==2)c=vec3(mod(round(s.a*255.0),128.0)/127.0);
  if(mode==3)c=vec3((d-clip.x)/(clip.y-clip.x));
  if(mode==4){
    vec3 palette[4]=vec3[4](vec3(0,1,0),vec3(1,1,0),vec3(1,0.45,0),vec3(1,0,0));
    c=palette[0];
    for(int i=0;i<3 && ends[i]>0.0;i++)c=mix(c,palette[i+1],clamp((d-fades[i])/max(1e-6,ends[i]-fades[i]),0.0,1.0));
    c=mix(texelFetch(radiance,p,0).rgb,c,0.65);
  }
  if(mode==5 || mode==6){
    float value;
    if(mode==5){
      float band=clamp(floor((clip.z>0.0?d:log2(d))*controls.y+controls.z),0.0,${slices - 1}.0);
      ivec2 cell=ivec2(vec2(uv.x,1.0-uv.y)*vec2(${columns},${rows}));
      value=texelFetch(extraMap,cell+ivec2(0,int(band)*${rows}),0).r;
    }else value=round(texelFetch(extraMap,p,0).r*255.0)/16.0;
    c=clamp(vec3(2.0*value-0.5,1.5-abs(3.0*value-1.5),1.5-3.0*value),0.0,1.0);
    if(value>1.0)c=vec3(1,0,1);
    if(mode==6 && value==0.0)c=vec3(0);
  }
  if(mode==7 && controls.w>0.0){
    vec2 oct=texelFetch(extraMap,p,0).ba*2.0-1.0;
    vec3 bent=vec3(oct,1.0-abs(oct.x)-abs(oct.y));
    bent.xy-=sign(bent.xy)*max(-bent.z,0.0);
    c=normalize(bent)*0.5+0.5;
  }
  if(mode==8 || mode==9)c=controls.w>0.0?texelFetch(extraMap,p/2,0).rgb:vec3(0);
  if (mode!=6 && texelFetch(depthMap,p,0).r==(clip.w>0.0?0.0:1.0)) c=vec3(0);
  gl_FragColor=vec4(c,1);
}`;

function mipMaterial(map: Texture | null) {
  const material = new MeshBasicMaterial();
  material.onBeforeCompile = (shader) => {
    shader.vertexShader =
      "varying vec2 tkUv;\n" +
      shader.vertexShader.replace(
        "#include <uv_vertex>",
        "#include <uv_vertex>\ntkUv=" + (map ? "vMapUv" : "uv") + ";",
      );
    shader.uniforms.tkExtent = { value: [map?.width ?? 1, map?.height ?? 1] };
    shader.fragmentShader = `precision highp float;
         varying vec2 tkUv;
         uniform vec2 tkExtent;
         void main(){
           vec2 x=dFdx(tkUv*tkExtent), y=dFdy(tkUv*tkExtent);
           float mip=clamp(0.5*log2(max(1e-6,max(dot(x,x),dot(y,y)))),-1.0,1.0);
           gl_FragColor=vec4(max(mip,0.0),1.0-abs(mip),max(-mip,0.0),1.0);
         }`;
  };

  return material;
}

export const createDebugViews: DebugFactory = (renderer, Target, bind) => {
  if (!(renderer instanceof WebGLRenderer))
    throw new Error("[render-pixi] expected a WebGL debug renderer");
  return new DebugViews(renderer, Target, bind, (params) => {
    const uniforms = {
      surfaceMap: { value: params.grid },
      depthMap: { value: params.grid },
      radiance: { value: params.grid },
      extraMap: { value: params.grid },
      clip: { value: params.clip },
      controls: { value: params.controls },
      ends: { value: params.ends },
      fades: { value: params.fades },
    };
    const material = new ShaderMaterial({
      uniforms,
      depthTest: false,
      depthWrite: false,
      blending: NoBlending,
      vertexShader: "void main(){gl_Position=vec4(position.xy,0.0,1.0);}",
      fragmentShader: fragment,
    });
    const quad = new FullScreenQuad(material);

    return {
      mipMaterial,
      composite(surface, color, extra) {
        uniforms.surfaceMap.value = surface.texture;
        uniforms.depthMap.value = surface.depthTexture!;
        uniforms.radiance.value = color;
        uniforms.extraMap.value = extra;
        quad.render(renderer);
      },
      dispose() {
        material.dispose();
        quad.dispose();
      },
    };
  });
};
