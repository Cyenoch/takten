import {
  DataTexture,
  Material,
  Matrix4,
  NoBlending,
  RGBAFormat,
  RGFormat,
  type Vector4,
  type RenderTarget,
} from "three";
import {
  EnvironmentNode,
  MeshStandardNodeMaterial,
  NodeMaterial,
  QuadMesh,
  type Node,
  type NodeBuilder,
  type WebGPURenderer,
} from "three/webgpu";
import {
  attribute,
  cameraWorldMatrix,
  context,
  diffuseContribution,
  float,
  Discard,
  Fn,
  materialAlphaTest,
  materialEmissive,
  materialMetalness,
  materialRoughness,
  normalView,
  normalViewGeometry,
  normalWorld,
  outputStruct,
  pmremTexture,
  screenCoordinate,
  textureLoad,
  uniform,
  uniformTexture,
  vec3,
  vec4,
  wgslFn,
} from "three/tsl";
import { VisibilityUniforms, type SurfaceBackend } from "./surface";
import type { ViewInputs } from "./viewMaterials";
import { outlineFloodGPU } from "./outlinesGPU";

const packed = wgslFn<Record<string, Node>>(`
fn tkPack(normal:vec3f,rough:f32,metal:f32,emission:vec3f,flag:f32)->vec4f {
  let n = normal / max(dot(abs(normal),vec3f(1.0)),1e-8);
  let fold = (1.0-abs(n.yx))*select(vec2f(-1.0),vec2f(1.0),n.xy>=vec2f(0.0));
  let oct = select(n.xy,fold,n.z<0.0);
  let r = select(rough,1.0,any(emission>vec3f(0.0)));
  return vec4f(oct*0.5+0.5,r,(flag+round(127.0*clamp(metal,0.0,1.0)))/255.0);
}`);

export function geometryGPU(
  renderer: WebGPURenderer,
  source: Material,
  caster: boolean,
  edge?: boolean,
  seed?: Vector4 | "instances" | "occluder",
  albedo = false,
) {
  const material = renderer.library.fromMaterial(source.clone());
  material.stencilWrite = false;
  material.mrtNode = null;
  material.backdropNode = material.backdropAlphaNode = null;
  material.lights = material.fog = false;
  // Match the color pass transform without sampling its visibility mask.
  // r188's declarations omit ContextNode.getFlowContextData().
  const scope = material.contextNode as {
    getFlowContextData(): { modelViewMatrix?: Node<"mat4"> };
  } | null;
  const modelViewMatrix = scope?.getFlowContextData().modelViewMatrix;
  material.contextNode = modelViewMatrix ? context({ modelViewMatrix }) : null;
  const lit = material instanceof MeshStandardNodeMaterial;
  const pixel =
    seed === "instances"
      ? vec4(attribute("tkPickId", "vec3"), 1)
      : seed
        ? seed === "occluder"
          ? vec4(0)
          : uniform(seed)
        : (packed({
            normal: lit ? normalView : normalViewGeometry,
            rough: lit ? (material.roughnessNode ?? materialRoughness) : float(1),
            metal: lit ? (material.metalnessNode ?? materialMetalness) : float(0),
            emission: lit ? (material.emissiveNode ?? materialEmissive) : vec3(0),
            flag: float(caster ? 128 : 0),
          }) as Node<"vec4">);
  const pack = (value: Node) => {
    if (seed === "occluder") return outputStruct(value, vec4(0));
    const outputs = [value];
    if (edge !== undefined) outputs.push(float(Number(edge)));
    if (albedo) outputs.push(lit ? vec4(diffuseContribution, 1) : vec4(0));
    return outputs.length === 1 ? value : outputStruct(...outputs);
  };
  if (material.fragmentNode) {
    // The managed unlit pass supplies its own coverage. The view cutaway
    // still applies when the caster keeps the uncut silhouette.
    const coverage = material.maskShadowNode as Node<"bool"> | null;
    const cut = material.maskNode as Node<"bool"> | null;
    const fragment = material.fragmentNode as Node<"vec4">;
    const covered = Fn(() => {
      if (coverage) Discard(coverage.not());
      if (cut) Discard(cut.not());
      if (source.transparent && seed) Discard(fragment.a.lessThanEqual(0));
      return pixel;
    })();
    material.fragmentNode = pack(covered);
  } else {
    if (source.transparent && seed) {
      const threshold = (material.alphaTestNode ?? materialAlphaTest) as Node<"float">;
      material.alphaTestNode = threshold.max(0);
    }
    material.outputNode = pack(pixel);
  }
  return material;
}

// r188 specializes texture width and sampler bindings before the first object update.
const maskLayout = new DataTexture(null, 1, 1, RGFormat);
const bentLayout = new DataTexture(null, 1, 1, RGBAFormat);

export function installVisibilityGPU(material: NodeMaterial, inputs: ViewInputs) {
  const { contact, aoStrength } = inputs.lighting!;
  const mask = textureLoad(aoStrength ? bentLayout : maskLayout, screenCoordinate).onObjectUpdate(
    () => inputs.lighting!.visibility,
  );
  const visibility = {
    ...(contact && { shadowLight: contact.light, shadow: mask.r }),
    ...(aoStrength && { ao: mask.g, tkBentMask: mask }),
  };
  material.contextNode = material.contextNode
    ? context(material.contextNode, visibility)
    : context(visibility);
}

export const visibilityWGSL = `
fn tkPoint(p:vec2i,d:f32,size:vec2i,inv:mat4x4f)->vec3f {
  let ndc=(vec2f(p)+0.5)*2.0/vec2f(size)-1.0;
  let v=inv*vec4f(ndc.x,-ndc.y,d,1.0);
  return v.xyz/v.w;
}
fn tkNormal(rg:vec2f)->vec3f {
  let f=rg*2.0-1.0;
  let z=1.0-abs(f.x)-abs(f.y);
  let correction=select(vec2f(-1.0),vec2f(1.0),f>=vec2f(0.0))*max(-z,0.0);
  return normalize(vec3f(f-correction,z));
}
fn tkNoise(p:vec2i)->f32 {
  return fract(52.982*fract(dot(vec2f(p),vec2f(0.06711,0.00584))));
}
fn tkOutside(p:vec2i,size:vec2i)->bool {
  return any(p<vec2i(0)) || any(p>=size);
}`;

const bendEnvironment = wgslFn<Record<string, Node>>(`
fn tkBentEnvironment(mask:vec4f, direction:vec3f, world:mat4x4f, rough:f32)->vec4f {
  if (mask.g>=1.0) {return vec4f(direction,1.0);}
  let bent=(world*vec4f(tkNormal(mask.ba),0.0)).xyz;
  if (rough<0.0) {return vec4f(normalize(mix(bent,direction,0.25)),1.0);}
  let aperture=sqrt(1.0-mask.g);
  let lobe=exp2(-3.321928*rough*rough);
  let a=acos(aperture);
  let b=acos(lobe);
  let separation=acos(clamp(dot(bent,direction),-1.0,1.0));
  let overlap=1.0-smoothstep(abs(a-b),max(abs(a-b)+1e-5,a+b),separation);
  let visibility=overlap*(1.0-max(aperture,lobe))/max(1.0-lobe,1e-5);
  return vec4f(normalize(mix(direction,bent,0.5*rough*(1.0-mask.g))),visibility);
}
${visibilityWGSL}`);

export function bentEnvironmentDirection(
  mask: Node<"vec4">,
  direction: Node<"vec3">,
  rough?: Node<"float">,
) {
  return bendEnvironment({
    mask,
    direction,
    world: cameraWorldMatrix,
    rough: rough ?? float(-1),
  }) as Node<"vec4">;
}

// EnvironmentNode retains the physical material's irradiance, clearcoat and anisotropy contexts.
// Override just the PMREM lookup, keeping its rotation, mip selection and intensity.
export function bentEnvironmentGPU(builder: NodeBuilder, original: EnvironmentNode | null) {
  const { tkBentMask } = builder.context as { tkBentMask?: Node<"vec4"> };
  const texture = builder.scene?.environment;
  if (!tkBentMask || !original || !texture) return original;
  const sky = pmremTexture(texture);
  return new EnvironmentNode(
    Fn((contextBuilder) => {
      const sampling = contextBuilder.context as {
        getUV(): Node<"vec3">;
        getTextureLevel(): Node<"float">;
      };
      const direction = sampling.getUV();
      const level = sampling.getTextureLevel();
      const bent = bentEnvironmentDirection(
        tkBentMask,
        direction,
        direction === normalWorld ? undefined : level,
      ).toVar();
      return sky.context({ getUV: () => bent.xyz }).mul(bent.w);
    })(),
  );
}

const contact = `
fn tkContact(p:vec2i,origin:vec3f,normal:vec3f,depth:texture_depth_2d,surfaces:texture_2d<f32>,proj:mat4x4f,inv:mat4x4f,sun:vec3f,trace:vec4f,fade:vec4f)->f32 {
  if (trace.x == 0.0 || dot(normal,sun)<=0.0) {return 1.0;}
  var strength = trace.w;
  if (fade.y>fade.x) {
    strength *= 1.0-smoothstep(fade.x,fade.y,-origin.z);
  }
  if (strength<=0.0) {return 1.0;}
  let size=vec2i(textureDimensions(depth));
  let jitter=tkNoise(tkAnchor(p,size));
  var coverage=0.0;
  let bias=max(0.001,-origin.z*0.00005);
  for (var i=0;i<i32(trace.z);i++) {
    let t=(f32(i)+0.25+0.75*jitter)/trace.z;
    let ray=origin+sun*(t*trace.x);
    let clip=proj*vec4f(ray,1.0);
    if (clip.w<=0.0) {break;}
    let q=vec2i(floor((clip.xy/clip.w*vec2f(0.5,-0.5)+0.5)*vec2f(size)));
    if (tkOutside(q,size)) {break;}
    let d=textureLoad(depth,q,0);
    if (d==1.0-fade.z) {continue;}
    let hit=tkPoint(q,d,size,inv);
    let gap=hit.z-ray.z;
    if (gap>bias && gap<trace.y && dot(hit-origin,normal)>bias && textureLoad(surfaces,q,0).a>=0.5) {
      coverage=max(coverage,(1.0-smoothstep(0.72,1.0,t))*(1.0-smoothstep(0.75,1.0,gap/trace.y)));
      if (coverage>=1.0) {break;}
    }
  }
  return 1.0-strength*coverage;
}`;

const signature =
  "pixel:vec2f,depth:texture_depth_2d,surfaces:texture_2d<f32>,proj:mat4x4f,inv:mat4x4f,sun:vec3f,trace:vec4f,fade:vec4f,ao:vec4f";
// Pixel lattice and IGN match the lower-left GL grid, including odd sizes.
export const visibilityGridWGSL = `
fn tkGrid(p:vec2i,size:vec2i)->vec2i {
  return p*2+vec2i(0,1-size.y%2);
}
fn tkAnchor(p:vec2i,size:vec2i)->vec2i {
  return vec2i(p.x,size.y-1-p.y);
}`;

const horizons = wgslFn<Record<string, Node>>(`
fn tkGTAO(${signature})->vec4f {
  let size=vec2i(textureDimensions(depth));
  let p=tkGrid(vec2i(pixel),size);
  let d=textureLoad(depth,p,0);
  if (d==1.0-fade.z) {return vec4f(1.0);}
  let point=tkPoint(p,d,size,inv);
  let perspective=proj[3][3]==0.0;
  let eye=select(vec3f(0.0,0.0,1.0),normalize(-point),perspective);
  let n=tkNormal(textureLoad(surfaces,p,0).rg);
  let radius=ao.x;
  let projected=0.5*f32(size.y)*proj[1][1]/select(1.0,-point.z,perspective);
  if (radius*projected<1.0) {return vec4f(n*0.5+0.5,1.0);}
  let grid=tkAnchor(p,size);
  let azimuth=tkNoise(grid);
  let offset=tkNoise(grid.yx+vec2i(31,7));
  let origin=point+eye*max(0.0005,-point.z*0.0002);
  var total=0.0;
  var openArc=0.0;
  var bend=vec3f(0.0);
  for (var i=0;i<i32(ao.z);i++) {
    let angle=3.14159265*(f32(i)+azimuth)/ao.z;
    let dir=vec2f(cos(angle),sin(angle));
    let plane=vec3f(dir,0.0);
    let tangent=normalize(plane-eye*dot(plane,eye));
    let projectedN=vec2f(max(0.0,dot(n,eye)),dot(n,tangent));
    let weight=max(length(projectedN),1e-6);
    let cs=projectedN/weight;
    let gamma=sign(cs.y)*acos(clamp(cs.x,0.0,1.0));
    var horizon=vec2f(-cs.y,cs.y);
    for (var j=0;j<i32(ao.w);j++) {
      let u=(f32(j)+0.25+0.75*offset)/ao.w;
      let delta=vec2i(round(dir*vec2f(1.0,-1.0)*max(1.0,radius*projected*u*u)));
      for(var side=0;side<2;side++) {
        let q=p+select(-delta,delta,side==0);
        if (tkOutside(q,size)) {continue;}
        let z=textureLoad(depth,q,0);
        if (z==1.0-fade.z) {continue;}
        let ray=tkPoint(q,z,size,inv)-origin;
        let r2=dot(ray,ray);
        if (dot(n,ray)<=0.018*sqrt(r2)) {continue;}
        let falloff=min(1.0,r2/(radius*radius));
        let sampleCos=dot(eye,ray)*inverseSqrt(max(r2,1e-12));
        horizon[side]+=max(0.0,sampleCos-horizon[side])*(1.0-falloff);
      }
    }
    let h=acos(clamp(horizon,vec2f(-1.0),vec2f(1.0)))*vec2f(1.0,-1.0);
    let arc=cs.x-cos(2.0*h-gamma)+2.0*h*cs.y;
    total+=weight*0.25*(arc.x+arc.y);
    openArc+=weight*(cs.x+gamma*cs.y);
    let shift=0.5*(h.x+h.y)-gamma;
    bend+=weight*sin(shift)*(tangent*cs.x-eye*cs.y);
  }
  let visibility=select(1.0,clamp(total/max(openArc,1e-5),0.0,1.0),openArc>1e-5);
  return vec4f(normalize(n+bend*(2.0/ao.z))*0.5+0.5,visibility);
}
${visibilityWGSL}
${visibilityGridWGSL}`);

// Estimate the local plane from depth. A normal map can tilt the shading
// normal far enough to reject every tap on alternating rows.
const bilateral = `
fn tkTangent(p:vec2i,axis:vec2i,d:f32,center:vec3f,depth:texture_depth_2d,inv:mat4x4f)->vec3f {
  let size=vec2i(textureDimensions(depth));
  let a=d-textureLoad(depth,max(p-axis,vec2i(0)),0);
  let b=textureLoad(depth,min(p+axis,size-1),0)-d;
  let slope=0.5*(sign(a)+sign(b))*min(abs(a),abs(b));
  return tkPoint(p+axis,d+slope,size,inv)-center;
}
fn tkFilter(p:vec2i,d:f32,center:vec3f,depth:texture_depth_2d,src:texture_2d<f32>,inv:mat4x4f,fade:vec4f,ao:vec4f,horizontal:bool)->vec4f {
  let tangentX=tkTangent(p,vec2i(1,0),d,center,depth,inv);
  let tangentY=tkTangent(p,vec2i(0,1),d,center,depth,inv);
  let normal=normalize(cross(tangentX,tangentY));
  let full=vec2i(textureDimensions(depth));
  let size=vec2i(textureDimensions(src,0));
  let at=vec2f(tkAnchor(p,full))*0.5;
  let tolerance=max(0.002,ao.x*0.035);
  var sum=vec4f(0.0);
  var weights=0.0;
  for(var i=0;i<select(8,5,horizontal);i++) {
    var q=vec2i(at);
    var weight=0.0;
    if(horizontal) {
      q.x+=i-2;
      weight=select(select(1.0,4.0,abs(i-2)==1),6.0,i==2);
    } else {
      q+=vec2i(i%2,i/2-1);
      let dx=abs(vec2f(q)-at);
      weight=(1.0-dx.x)*max(0.0,1.0-dx.y*0.5);
    }
    if(weight<=0.0 || tkOutside(q,size)) {continue;}
    q=tkAnchor(q,size);
    let sampleAt=tkGrid(q,full);
    let z=textureLoad(depth,sampleAt,0);
    if(z==1.0-fade.z) {continue;}
    let distanceToPlane=abs(dot(normal,tkPoint(sampleAt,z,full,inv)-center));
    weight*=1.0-smoothstep(tolerance,2.0*tolerance,distanceToPlane);
    sum+=textureLoad(src,q,0)*weight;
    weights+=weight;
  }
  if (weights<=0.00001) {return vec4f(1.0);}
  return sum/weights;
}`;

const horizontal = wgslFn<Record<string, Node>>(`
fn tkHorizontal(${signature},src:texture_2d<f32>)->vec4f {
  let size=vec2i(textureDimensions(depth));
  let p=tkGrid(vec2i(pixel),size);
  let d=textureLoad(depth,p,0);
  if(d==1.0-fade.z) {return vec4f(1.0);}
  let point=tkPoint(p,d,size,inv);
  return tkFilter(p,d,point,depth,src,inv,fade,ao,true);
}
${visibilityWGSL}
${visibilityGridWGSL}
${bilateral}`);

function combine(filter: boolean) {
  return wgslFn<Record<string, Node>>(`
fn tkVisibility(${signature}${filter ? ",src:texture_2d<f32>" : ""})->vec4f {
  let p=vec2i(pixel);
  let d=textureLoad(depth,p,0);
  if (d==1.0-fade.z) {return vec4f(1.0);}
  let v=tkPoint(p,d,vec2i(textureDimensions(depth)),inv);
  let n=tkNormal(textureLoad(surfaces,p,0).rg);
  let visibility=tkContact(p,v,n,depth,surfaces,proj,inv,sun,trace,fade);
  let data=${filter ? "tkFilter(p,d,v,depth,src,inv,fade,ao,false)" : "vec4f(1.0)"};
  let indirect=mix(1.0,data.a,ao.y);
  let bent=select(n,mix(n,data.rgb*2.0-1.0,ao.y),indirect<1.0);
  let unit=bent/max(dot(abs(bent),vec3f(1.0)),1e-8);
  let fold=(1.0-abs(unit.yx))*select(vec2f(-1.0),vec2f(1.0),unit.xy>=vec2f(0));
  return vec4f(visibility,indirect,select(unit.xy,fold,unit.z<0.0)*0.5+0.5);
}
${visibilityWGSL}
${visibilityGridWGSL}
${filter ? bilateral : ""}
${contact}`);
}

export function surfaceGPU(renderer: WebGPURenderer): SurfaceBackend<RenderTarget> {
  return {
    material: (source, caster, edge, seed, albedo) =>
      geometryGPU(renderer, source, caster, edge, seed, albedo),
    flood: (first) => outlineFloodGPU(renderer, first),
    visibility(surface) {
      const values = new VisibilityUniforms();
      const inverse = new Matrix4(),
        projection = new Matrix4();
      const { target } = surface;
      const inputs = {
        pixel: screenCoordinate,
        depth: uniformTexture(target.depthTexture!),
        surfaces: uniformTexture(target.texture),
        proj: uniform(projection),
        inv: uniform(inverse),
        sun: uniform(values.sun),
        trace: uniform(values.trace),
        fade: uniform(values.fade),
        ao: uniform(values.ao),
      };
      const passes: {
        output: "mask" | "horizons" | "filtered";
        quad: QuadMesh;
        material: NodeMaterial;
      }[] = [];
      function pass(output: "mask" | "horizons" | "filtered", fragment: Node) {
        const material = new NodeMaterial();
        material.fragmentNode = fragment;
        material.depthWrite = material.depthTest = false;
        material.blending = NoBlending;
        passes.push({ output, quad: new QuadMesh(material), material });
      }
      const raw = surface.horizons && uniformTexture(surface.horizons.texture);
      const smooth = surface.filtered && uniformTexture(surface.filtered.texture);
      if (raw && smooth) {
        pass("horizons", horizons(inputs));
        pass("filtered", horizontal({ ...inputs, src: raw }));
        pass("mask", combine(true)({ ...inputs, src: smooth }));
      } else pass("mask", combine(false)(inputs));
      return {
        render(active, camera, settings) {
          if (raw && smooth) {
            raw.value = active.horizons!.texture;
            smooth.value = active.filtered!.texture;
          }
          inputs.depth.value = active.target.depthTexture!;
          inputs.surfaces.value = active.target.texture;
          values.update(camera, settings);
          projection.copy(camera.projectionMatrix);
          inverse.copy(camera.projectionMatrixInverse);
          for (const { output, quad } of passes) {
            renderer.setRenderTarget(active[output]!);
            quad.render(renderer);
          }
        },
        dispose() {
          for (const { material } of passes) material.dispose();
        },
      };
    },
  };
}
