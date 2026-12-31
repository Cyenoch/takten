import { NoBlending, WebGLRenderer, type Texture } from "three";
import { MeshBasicNodeMaterial, NodeMaterial, QuadMesh, type Node } from "three/webgpu";
import {
  screenCoordinate,
  uniform,
  uniformTexture,
  textureMatrix,
  uv,
  vec2,
  vec3,
  wgslFn,
} from "three/tsl";
import { DebugViews, type DebugFactory } from "./debugViews";
import { LightClusters } from "@takten/render";

const { columns, rows, slices } = LightClusters;

const gpuFragment = `fn tkDebug(pixel:vec2f, surfaceMap:texture_2d<f32>, depthMap:texture_depth_2d,
  radiance:texture_2d<f32>, extraMap:texture_2d<f32>, clip:vec4f, controls:vec4f, ends:vec4f, fades:vec4f)->vec4f{
  let p=vec2i(pixel);
  if(controls.x>=10.0){
    let sampleColor=textureLoad(extraMap,p,0);
    if(controls.x==12.0 && sampleColor.a==0.0){discard;}
    return vec4f(sampleColor.rgb,1.0);
  }
  let size=textureDimensions(surfaceMap);
  let uv=pixel/vec2f(size);
  let s=textureLoad(surfaceMap,p,0);
  let xy=s.rg*2.0-1.0;
  let nz=1.0-abs(xy.x)-abs(xy.y);
  let n=normalize(vec3f(xy-sign(xy)*max(-nz,0.0),nz));
  let z=1.0-textureLoad(depthMap,p,0);
  let d=select(clip.x*clip.y/mix(clip.y,clip.x,z),mix(clip.x,clip.y,z),clip.z>0.0);
  let mode=i32(controls.x);
  var c=n*0.5+0.5;
  if(mode==1){c=vec3f(s.b);}
  if(mode==2){c=vec3f((round(s.a*255.0)%128.0)/127.0);}
  if(mode==3){c=vec3f((d-clip.x)/(clip.y-clip.x));}
  if(mode==4){
    let palette=array<vec3f,4>(vec3f(0,1,0),vec3f(1,1,0),vec3f(1,0.45,0),vec3f(1,0,0));
    c=palette[0];
    for(var i=0;i<3 && ends[i]>0.0;i++){c=mix(c,palette[i+1],saturate((d-fades[i])/max(1e-6,ends[i]-fades[i])));}
    c=mix(textureLoad(radiance,p,0).rgb,c,0.65);
  }
  if(mode==5 || mode==6){
    var value=0.0;
    if(mode==5){
      let band=clamp(floor(select(log2(d),d,clip.z>0.0)*controls.y+controls.z),0.0,${slices - 1}.0);
      let cell=vec2i(uv*vec2f(${columns},${rows}));
      value=textureLoad(extraMap,cell+vec2i(0,i32(band)*${rows}),0).r;
    }else{value=round(textureLoad(extraMap,p,0).r*255.0)/16.0;}
    c=saturate(vec3f(2.0*value-0.5,1.5-abs(3.0*value-1.5),1.5-3.0*value));
    if(value>1.0){c=vec3f(1,0,1);}
    if(mode==6 && value==0.0){c=vec3f(0);}
  }
  if(mode==7 && controls.w>0.0){
    let oct=textureLoad(extraMap,p,0).ba*2.0-1.0;
    let zBent=1.0-abs(oct.x)-abs(oct.y);
    c=normalize(vec3f(oct-sign(oct)*max(-zBent,0.0),zBent))*0.5+0.5;
  }
  if(mode==8 || mode==9){
    c=vec3f(0);
    if(controls.w>0.0){
      let tap=select(p/2,vec2i(p.x/2,(i32(size.y)-1)/2-(i32(size.y)-1-p.y)/2),mode==8);
      c=textureLoad(extraMap,tap,0).rgb;
    }
  }
  if(mode!=6 && z==1.0){c=vec3f(0);}
  return vec4f(c,1);
}`;

const density = wgslFn<Record<string, Node>>(`fn tkMip(texel: vec2f) -> vec4f {
  let x = dpdx(texel); let y = dpdy(texel);
  let mip = clamp(0.5*log2(max(1e-6,max(dot(x,x),dot(y,y)))),-1.0,1.0);
  return vec4f(max(mip,0.0),1.0-abs(mip),max(-mip,0.0),1.0);
}`);

function mipMaterial(map: Texture | null) {
  const material = new MeshBasicNodeMaterial();
  const size = vec2(map?.width ?? 1, map?.height ?? 1);
  const coords = map ? textureMatrix(map).mul(vec3(uv(map.channel), 1)).xy : uv();
  material.fragmentNode = density({ texel: coords.mul(size) }) as Node<"vec4">;
  return material;
}

export const createDebugViews: DebugFactory = (renderer, Target, bind) => {
  if (renderer instanceof WebGLRenderer)
    throw new Error("[render-pixi] expected a WebGPU debug renderer");
  return new DebugViews(renderer, Target, bind, (params) => {
    const surfaceMap = uniformTexture(),
      depthMap = uniformTexture(),
      radiance = uniformTexture(),
      extraMap = uniformTexture();
    const material = new NodeMaterial();
    material.fragmentNode = wgslFn<Record<string, Node>>(gpuFragment)({
      pixel: screenCoordinate,
      surfaceMap,
      depthMap,
      radiance,
      extraMap,
      clip: uniform(params.clip),
      controls: uniform(params.controls),
      ends: uniform(params.ends),
      fades: uniform(params.fades),
    }) as Node<"vec4">;
    material.depthTest = material.depthWrite = false;
    material.blending = NoBlending;
    const quad = new QuadMesh(material);

    return {
      mipMaterial,
      composite(surface, color, extra) {
        surfaceMap.value = surface.texture;
        depthMap.value = surface.depthTexture!;
        radiance.value = color;
        extraMap.value = extra;
        quad.render(renderer);
      },
      dispose() {
        material.dispose();
      },
    };
  });
};
