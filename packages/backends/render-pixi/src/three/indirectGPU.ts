import { NoBlending, type RenderTarget, type Texture } from "three";
import { NodeMaterial, QuadMesh, type Node, type WebGPURenderer } from "three/webgpu";
import { Fn, screenCoordinate, uniform, uniformTexture, wgslFn } from "three/tsl";
import { IndirectUniforms, type IndirectPipeline } from "./indirect";
import { resolveBlend } from "./reflections";
import { visibilityGridWGSL, visibilityWGSL } from "./visibilityGPU";

export const sectorMaskWGSL = `
fn tkSectors(arc:vec2f)->u32 {
  let limits=saturate(arc)*32.0;
  if (limits.x>=limits.y) {return 0u;}
  let first=u32(clamp(floor(limits.x),0.0,31.0));
  let last=u32(clamp(ceil(limits.y)-1.0,0.0,31.0));
  return (0xffffffffu << first) & (0xffffffffu >> (31u-last));
}`;

export function indirectGPU(renderer: WebGPURenderer): IndirectPipeline {
  const parameters = `pixel:vec2f,depth:texture_depth_2d,surfaces:texture_2d<f32>,inv:mat4x4f,
    settings:vec4f,grid:vec4f`;
  const trace = wgslFn<Record<string, Node>>(`
fn tkIndirect(${parameters},proj:mat4x4f,opaque:texture_2d<f32>,opaqueSampler:sampler)->vec4f {
  let size=vec2i(textureDimensions(depth));
  let p=tkGrid(vec2i(pixel),size);
  let d=textureLoad(depth,p,0);
  if (d==1.0-grid.x) {return vec4f(0.0);}
  let center=tkPoint(p,d,size,inv);
  let perspective=proj[3][3]==0.0;
  let eye=select(vec3f(0,0,1),normalize(-center),perspective);
  let n=tkNormal(textureLoad(surfaces,p,0).rg);
  let reach=0.5*f32(size.y)*proj[1][1]*settings.x/select(1.0,-center.z,perspective);
  let anchor=tkAnchor(p,size);
  let azimuth=tkNoise(anchor);
  let jitter=tkNoise(anchor.yx+vec2i(31,7));
  var radiance=vec3f(0);
  var occluded=0.0;
  for (var slice=0;slice<4;slice++) {
    let phi=3.14159265*(f32(slice)+azimuth)/4.0;
    let dir=vec2f(cos(phi),sin(phi));
    let tangent=normalize(vec3f(dir,0)-eye*dot(vec3f(dir,0),eye));
    let gamma=atan2(dot(n,tangent),max(1e-6,dot(n,eye)));
    var occupied=0u;
    for (var stepIndex=0;stepIndex<6;stepIndex++) {
      let t=(f32(stepIndex)+0.5+0.5*jitter)/6.0;
      let span=max(f32(stepIndex+1),reach*(exp2(3.0*t)-1.0)/7.0);
      let delta=vec2i(round(dir*vec2f(1,-1)*span));
      for (var side=-1;side<=1;side+=2) {
        let q=p+side*delta;
        if (tkOutside(q,size)) {continue;}
        let z=textureLoad(depth,q,0);
        if (z==1.0-grid.x) {continue;}
        let ray=tkPoint(q,z,size,inv)-center;
        let distanceToHit=length(ray);
        if (distanceToHit>=settings.x || distanceToHit<1e-5) {continue;}
        let incoming=ray/distanceToHit;
        let cosine=dot(n,incoming);
        if (cosine<=0.001) {continue;}
        let back=ray-eye*settings.y;
        let angle=acos(clamp(vec2f(dot(incoming,eye),dot(normalize(back),eye)),vec2f(-1),vec2f(1)));
        let arc=(f32(side)*angle-gamma)/3.14159265+0.5;
        let coverage=tkSectors(select(arc.yx,arc,side>0));
        let fresh=coverage & ~occupied;
        occupied |= coverage;
        if (fresh==0u) {continue;}
        let facing=max(0.0,dot(tkNormal(textureLoad(surfaces,q,0).rg),-incoming));
        let w=f32(countOneBits(fresh))*(cosine*facing)*(1.0-smoothstep(0.7,1.0,distanceToHit/settings.x));
        let lod=clamp(log2(max(span*0.125,1.0)),0.0,settings.w);
        radiance+=textureSampleLevel(opaque,opaqueSampler,(vec2f(q)+0.5)/vec2f(size),lod).rgb*w;
      }
    }
    occluded+=f32(countOneBits(occupied));
  }
  return vec4f(radiance*(settings.z/128.0),1.0-occluded/128.0);
}
${sectorMaskWGSL}
${visibilityWGSL}
${visibilityGridWGSL}`);

  const filter = (resolve: boolean) =>
    wgslFn<Record<string, Node>>(`
fn tkDenoise(${parameters},source:texture_2d<f32>${resolve ? ",albedo:texture_2d<f32>" : ""})->vec4f {
  let size=vec2i(textureDimensions(depth));
  let halfSize=vec2i(textureDimensions(source,0));
  let p=${resolve ? "vec2i(pixel)" : "tkGrid(vec2i(pixel),size)"};
  let d=textureLoad(depth,p,0);
  if (d==1.0-grid.x) {return vec4f(0.0);}
  let center=tkPoint(p,d,size,inv);
  let n=tkNormal(textureLoad(surfaces,p,0).rg);
  let tolerance=clamp(settings.y*0.25,0.002,settings.x*0.1+0.002);
  var sum=vec4f(0);
  var weights=0.0;
  ${
    resolve
      ? `
  let at=vec2f(tkAnchor(p,size))*0.5;
  for (var i=0;i<4;i++) {
    let cell=vec2i(at)+vec2i(i%2,i/2);
    let q=tkAnchor(cell,halfSize);
    let weight=1.0-abs(vec2f(cell)-at);
    var w=weight.x*weight.y;`
      : `
  for (var i=-2;i<=2;i++) {
    let q=vec2i(pixel)+i*vec2i(grid.yz);
    var w=select(select(1.0,4.0,abs(i)==1),6.0,i==0);`
  }
    if (w<=0.0 || tkOutside(q,halfSize)) {continue;}
    let sampleAt=tkGrid(q,size);
    let raw=textureLoad(depth,sampleAt,0);
    if (raw==1.0-grid.x) {continue;}
    let delta=tkPoint(sampleAt,raw,size,inv)-center;
    w*=smoothstep(0.8,1.0,dot(n,tkNormal(textureLoad(surfaces,sampleAt,0).rg)));
    w*=1.0-smoothstep(0.0,tolerance,abs(dot(n,delta)));
    w*=1.0-smoothstep(settings.x*0.1,settings.x*0.25,abs(delta.z));
    sum+=textureLoad(source,q,0)*w;
    weights+=w;
  }
  let value=sum/max(weights,1e-6);
  return ${resolve ? "vec4f(value.rgb*textureLoad(albedo,p,0).rgb,0.0)" : "value"};
}
${visibilityWGSL}
${visibilityGridWGSL}`);

  const uniforms = new IndirectUniforms();
  const depth = uniformTexture(),
    surfaces = uniformTexture(),
    opaque = uniformTexture();
  const source = uniformTexture(),
    albedo = uniformTexture();
  const empty = source.value;
  const common = {
    pixel: screenCoordinate,
    depth,
    surfaces,
    inv: uniform(uniforms.inverse),
    settings: uniform(uniforms.settings),
    grid: uniform(uniforms.grid),
  };
  function pass(name: string, fragment: Node) {
    const material = new NodeMaterial();
    material.name = name;
    material.depthTest = material.depthWrite = false;
    material.blending = NoBlending;
    material.fragmentNode = fragment;
    return material;
  }
  const gather = pass(
    "SSIL",
    Fn((builder) => {
      builder.addSamplerNode(opaque);
      return trace({
        ...common,
        proj: uniform(uniforms.projection),
        opaque,
        opaqueSampler: opaque,
      }) as Node<"vec4">;
    })(),
  );
  const blur = pass("SSILFilter", filter(false)({ ...common, source }));
  const add = Object.assign(
    pass("SSILResolve", filter(true)({ ...common, source, albedo })),
    resolveBlend,
  );
  const quad = new QuadMesh(gather);
  function render(material: NodeMaterial, target: RenderTarget, input?: Texture) {
    if (input) source.value = input;
    renderer.setRenderTarget(target);
    quad.material = material;
    quad.render(renderer);
  }
  return {
    uniforms,
    draw({ bounce, horizontal }, surface, color, linear, reuse) {
      depth.value = surface.target.depthTexture!;
      surfaces.value = surface.target.texture;
      albedo.value = surface.albedo!;
      opaque.value = color;
      const { autoClear } = renderer;
      try {
        renderer.autoClear = false;
        if (!reuse) {
          render(gather, bounce);
          uniforms.grid.y = 1;
          render(blur, horizontal, bounce.texture);
          uniforms.grid.y = 0;
          uniforms.grid.z = 1;
          render(blur, bounce, horizontal.texture);
        }
        render(add, linear, bounce.texture);
      } finally {
        depth.value = surfaces.value = albedo.value = opaque.value = source.value = empty;
        renderer.autoClear = autoClear;
      }
    },
    dispose() {
      for (const material of [gather, blur, add]) material.dispose();
    },
  };
}
