import {
  Material,
  Matrix4,
  MeshStandardMaterial,
  NoBlending,
  ShaderChunk,
  ShaderMaterial,
  type Vector4,
  type WebGLRenderer,
  type WebGLRenderTarget,
} from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { VisibilityUniforms, type SurfaceBackend } from "./surface";
import type { ViewInputs } from "./viewMaterials";
import { spatialDepthGLSL } from "./depth";
import { outlineFloodGL } from "./outlinesGL";
import { bindWeatherBlocksGL } from "./weatherGL";

const encode = `
vec2 tkOct(vec3 n) {
  n /= max(dot(abs(n),vec3(1.0)),1e-8);
  if (n.z < 0.0) n.xy = (1.0-abs(n.yx))*mix(vec2(-1),vec2(1),step(vec2(0),n.xy));
  return n.xy*0.5+0.5;
}`;

export const decodeVisibilityNormalGL = `
#ifndef TK_VISIBILITY_NORMAL
#define TK_VISIBILITY_NORMAL
vec3 tkDecodeVisibilityNormal(vec2 packedNormal) {
  vec2 f = packedNormal*2.0-1.0;
  vec3 n = vec3(f,1.0-abs(f.x)-abs(f.y));
  n.xy -= mix(vec2(-1),vec2(1),step(vec2(0),n.xy))*max(-n.z,0.0);
  return normalize(n);
}
#endif
`;

export function geometryGL(
  source: Material,
  caster: boolean,
  edge?: boolean,
  seed?: Vector4 | "instances" | "occluder",
  albedo = false,
) {
  const material = source.clone();
  material.stencilWrite = false;
  const key =
    source.customProgramCacheKey() +
    "/surface/" +
    caster +
    "/" +
    (typeof seed === "string" ? seed : seed ? "outline" : edge) +
    "/" +
    albedo;
  material.customProgramCacheKey = () => key;
  material.onBeforeRender = source.onBeforeRender;
  // The geometry pass cuts off before direct lighting and needs no light block.
  material.defines = { ...material.defines, TK_SURFACE_PASS: 1 };
  if (seed) material.defines.TK_COVERAGE_ONLY = 1;
  else bindWeatherBlocksGL(source, material);
  if (material instanceof ShaderMaterial && source instanceof ShaderMaterial)
    material.uniforms = seed ? { ...source.uniforms } : source.uniforms;
  material.onBeforeCompile = function (shader, renderer) {
    // Coverage callbacks resolve per-view uniforms by the original material's identity.
    source.onBeforeCompile(shader, renderer);
    const flag = caster ? "128.0" : "0.0";
    const lit = source instanceof MeshStandardMaterial;
    const custom = source instanceof ShaderMaterial;
    let fragment = shader.fragmentShader;
    if (custom) {
      // The managed unlit path has already run the material's coverage test.
      fragment = fragment.slice(0, fragment.lastIndexOf("}"));
    } else {
      const end = lit
        ? "#include <lights_physical_fragment>"
        : fragment.includes("#include <specularmap_fragment>")
          ? "#include <specularmap_fragment>"
          : "#include <normal_fragment_begin>";
      fragment = fragment.slice(0, fragment.indexOf(end));
      if (!lit && !seed) {
        shader.vertexShader =
          "varying vec3 tkP;\n" +
          shader.vertexShader.replace(
            "#include <project_vertex>",
            "#include <project_vertex>\ntkP=mvPosition.xyz;",
          );
        fragment = "varying vec3 tkP;\n" + fragment;
      }
    }
    if (source.transparent && seed)
      fragment += `\nif (${custom ? "gl_FragColor" : "diffuseColor"}.a <= 0.0) discard;\n`;
    if (seed === "instances") {
      shader.vertexShader =
        "attribute vec3 tkPickId; varying vec3 vTkPickId;\n" +
        shader.vertexShader.replace("#include <project_vertex>", "$&\n vTkPickId = tkPickId;");
      shader.fragmentShader =
        "precision highp float;\nvarying vec3 vTkPickId;\n" +
        fragment +
        "\ngl_FragColor=vec4(vTkPickId,1.0);\n}";
      return;
    }
    if (seed === "occluder") {
      shader.fragmentShader =
        "precision highp float;\nlayout(location=1) out highp vec4 tkProfile;\n" +
        fragment +
        "\ngl_FragColor=tkProfile=vec4(0.0);\n}";
      return;
    }
    if (seed) {
      shader.uniforms.tkSeed = { value: seed };
      shader.fragmentShader =
        "precision highp float;\nuniform vec4 tkSeed;\n" + fragment + "\ngl_FragColor=tkSeed;\n}";
      return;
    }
    const normal = lit ? "normal" : custom ? "tkNormal" : "cross(dFdx(tkP),dFdy(tkP))";
    const roughness = lit
      ? "any(greaterThan(totalEmissiveRadiance,vec3(0.0))) ? 1.0 : roughnessFactor"
      : "1.0";
    const metal = lit ? "round(127.0*clamp(metalnessFactor,0.0,1.0))" : "0.0";
    shader.fragmentShader =
      "precision highp float;\n" +
      (edge === undefined ? "" : "layout(location=1) out highp float tkSilhouette;\n") +
      (albedo ? `layout(location=${edge === undefined ? 1 : 2}) out highp vec4 tkDiffuse;\n` : "") +
      encode +
      "\n" +
      fragment +
      `
      gl_FragColor=vec4(tkOct(${normal}),${roughness},(${flag}+${metal})/255.0);
      ${edge === undefined ? "" : edge ? "tkSilhouette=1.0;" : "tkSilhouette=0.0;"}
      ${albedo ? (lit ? "tkDiffuse=vec4(diffuseColor.rgb*(1.0-metalnessFactor),1.0);" : "tkDiffuse=vec4(0.0);") : ""}
    }`;
  };
  return material;
}

// Keep Three's roughness- and view-dependent specular occlusion, clearcoat
// and multi-bounce terms. Combine the two sources before applying them once.
const ambient = ShaderChunk.aomap_fragment
  .replace("#ifdef USE_AOMAP", "#if 1\n#ifdef USE_AOMAP")
  .replace(
    "#if defined( STANDARD )",
    `#else
    float ambientOcclusion = 1.0;
  #endif
  ambientOcclusion *= tkMask.g;
  #if defined( STANDARD )`,
  );

// Integrate the overlap of the unoccluded and reflection cones (Oat & Sander).
// Match EnvironmentNode: test the roughness-adjusted ray, then steer the lookup.
const environment =
  `
#define TK_BENT_NORMAL
${decodeVisibilityNormalGL}
vec4 tkMask;
vec3 tkBent;
float tkCone(vec3 reflected,float rough) {
  if (tkMask.g >= 1.0) return 1.0;
  float aperture=sqrt(1.0-tkMask.g);
  float lobe=exp2(-3.321928*rough*rough);
  float a=acos(aperture), b=acos(lobe);
  float distance=acos(clamp(dot(tkBent,reflected),-1.0,1.0));
  float overlap=1.0-smoothstep(abs(a-b),max(abs(a-b)+1e-5,a+b),distance);
  return overlap*(1.0-max(aperture,lobe))/max(1.0-lobe,1e-5);
}
` +
  ShaderChunk.envmap_physical_pars_fragment
    .replace(
      "transformNormalByInverseViewMatrix( normal, viewMatrix )",
      "transformNormalByInverseViewMatrix( normalize(mix(tkBent,normal,0.25)), viewMatrix )",
    )
    .replace(
      "reflectVec = normalize( mix( reflectVec, normal, pow4( roughness ) ) );",
      `$&
      float tkOverlap=tkCone(reflectVec,roughness);
      reflectVec=normalize(mix(reflectVec,tkBent,0.5*roughness*(1.0-tkMask.g)));`,
    )
    .replace(
      "return envMapColor.rgb * envMapIntensity;",
      "return envMapColor.rgb * envMapIntensity * tkOverlap;",
    );

export function installVisibilityGL(material: Material, inputs: ViewInputs) {
  const compile = material.onBeforeCompile;
  const { contact, aoStrength } = inputs.lighting!;
  const key = material.customProgramCacheKey() + "/visibility/" + !!contact + "/" + !!aoStrength;
  material.customProgramCacheKey = () => key;
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    if (shader.defines?.TK_SURFACE_PASS) return;
    shader.uniforms.tkVisibility = {
      get value() {
        return inputs.lighting!.visibility;
      },
    };
    let fragment =
      "precision highp float;\nprecision highp int;\nuniform highp sampler2D tkVisibility;\n" +
      shader.fragmentShader;
    if (aoStrength)
      fragment = fragment
        .replace("#include <envmap_physical_pars_fragment>", environment)
        .replace(
          "#include <lights_fragment_maps>",
          `tkMask=texelFetch(tkVisibility,ivec2(gl_FragCoord.xy),0);
           tkBent=tkMask.g>=1.0 ? geometryNormal : tkDecodeVisibilityNormal(tkMask.ba);
           #include <lights_fragment_maps>`,
        )
        .replace("#include <aomap_fragment>", ambient);
    if (contact) {
      const matrices = shader.uniforms.directionalShadowMatrix!;
      shader.uniforms.tkPrimary = {
        get value() {
          return matrices.value.indexOf(contact.light.shadow.matrix);
        },
      };
      // Atmosphere can have expanded the builtin chunk for cascades already.
      fragment =
        "uniform highp int tkPrimary;\n" +
        fragment
          .replace("#include <lights_fragment_begin>", ShaderChunk.lights_fragment_begin)
          .replace(
            "directionalLightShadow = directionalLightShadows[ i ];",
            `directionalLightShadow = directionalLightShadows[ i ];
          if (receiveShadow && tkPrimary == UNROLLED_LOOP_INDEX)
            directLight.color *= texelFetch(tkVisibility,ivec2(gl_FragCoord.xy),0).r;`,
          );
    }
    shader.fragmentShader = fragment;
  };
}

export const visibilityGLSL = `precision highp float;
precision highp int;
${encode}
${decodeVisibilityNormalGL}
${spatialDepthGLSL}
uniform highp sampler2D tkDepth, tkSurface, tkOcclusion;
uniform mat4 tkProjection, tkInverse;
uniform vec3 tkSun;
uniform vec4 tkTrace, tkFade, tkAo;
vec3 viewPoint(ivec2 p,float depth) {
  vec2 ndc = (vec2(p)+0.5)*2.0/vec2(textureSize(tkDepth,0))-1.0;
  vec4 v = tkInverse * vec4(ndc,tkDepthNdc(depth),1.0);
  return v.xyz/v.w;
}
vec3 normalAt(ivec2 p) {
  return tkDecodeVisibilityNormal(texelFetch(tkSurface,p,0).rg);
}
float noise(ivec2 p) {
  return fract(52.982*fract(dot(vec2(p),vec2(0.06711,0.00584))));
}
bool outside(ivec2 p,ivec2 size) {
  return any(lessThan(p,ivec2(0))) || any(greaterThanEqual(p,size));
}
bool emptyDepth(float d) { return d == tkDepthClear; }
`;

const contact = `
float contactShadow(ivec2 p,vec3 origin,vec3 normal) {
  if(tkTrace.x == 0.0 || dot(normal,tkSun) <= 0.0) return 1.0;
  float strength = tkTrace.w;
  if (tkFade.y > tkFade.x)
    strength *= 1.0-smoothstep(tkFade.x,tkFade.y,-origin.z);
  if (strength <= 0.0) return 1.0;
  ivec2 size = textureSize(tkDepth,0);
  float jitter = noise(p);
  float coverage = 0.0;
  float bias = max(0.001,-origin.z*0.00005);
  for (int i=0;i<int(tkTrace.z);i++) {
    float t = (float(i)+0.25+0.75*jitter)/tkTrace.z;
    vec3 ray = origin+tkSun*(t*tkTrace.x);
    vec4 clip = tkProjection*vec4(ray,1.0);
    if (clip.w <= 0.0) break;
    ivec2 q = ivec2(floor((clip.xy/clip.w*0.5+0.5)*vec2(size)));
    if (outside(q,size)) break;
    float d = texelFetch(tkDepth,q,0).r;
    if (emptyDepth(d)) continue;
    vec3 hit = viewPoint(q,d);
    float gap = hit.z-ray.z;
    if (gap>bias && gap<tkTrace.y && dot(hit-origin,normal)>bias && texelFetch(tkSurface,q,0).a>=0.5) {
      coverage=max(coverage,(1.0-smoothstep(0.72,1.0,t))*(1.0-smoothstep(0.75,1.0,gap/tkTrace.y)));
      if (coverage>=1.0) break;
    }
  }
  return 1.0-strength*coverage;
}`;

// Integrate the cosine-weighted arc between the two horizons in each
// slice (Jimenez et al., GTAO, eq. 7). Normalize by the unoccluded arcs
// at the same azimuths to keep open sloping planes neutral with few slices.
const horizons = `
void main() {
  ivec2 size=textureSize(tkDepth,0);
  ivec2 p=ivec2(gl_FragCoord.xy)*2;
  float d=texelFetch(tkDepth,p,0).r;
  if (emptyDepth(d)) {gl_FragColor=vec4(1.0); return;}
  vec3 point=viewPoint(p,d);
  bool perspective=tkProjection[3][3]==0.0;
  vec3 eye=perspective ? normalize(-point) : vec3(0,0,1);
  vec3 n=normalAt(p);
  float radius=tkAo.x;
  float projected=0.5*float(size.y)*tkProjection[1][1]/(perspective ? -point.z : 1.0);
  if (radius*projected<1.0) {gl_FragColor=vec4(n*0.5+0.5,1.0); return;}
  float azimuth=noise(p);
  float offset=noise(p.yx+ivec2(31,7));
  vec3 origin=point+eye*max(0.0005,-point.z*0.0002);
  float total=0.0;
  float openArc=0.0;
  vec3 bend=vec3(0.0);
  for (int i=0;i<int(tkAo.z);++i) {
    float angle=3.14159265*(float(i)+azimuth)/tkAo.z;
    vec2 dir=vec2(cos(angle),sin(angle));
    vec3 plane=vec3(dir,0.0);
    vec3 tangent=normalize(plane-eye*dot(plane,eye));
    vec2 projectedN=vec2(max(0.0,dot(n,eye)),dot(n,tangent));
    float weight=max(length(projectedN),1e-6);
    vec2 cs=projectedN/weight;
    float gamma=sign(cs.y)*acos(clamp(cs.x,0.0,1.0));
    vec2 horizon=vec2(-cs.y,cs.y);
    for (int j=0;j<int(tkAo.w);++j) {
      float u=(float(j)+0.25+0.75*offset)/tkAo.w;
      ivec2 delta=ivec2(round(dir*max(1.0,radius*projected*u*u)));
      for(int side=0;side<2;side++) {
        ivec2 q=p+(side==0 ? delta : -delta);
        if (outside(q,size)) continue;
        float z=texelFetch(tkDepth,q,0).r;
        if (emptyDepth(z)) continue;
        vec3 ray=viewPoint(q,z)-origin;
        float r2=dot(ray,ray);
        // Subpixel direction rounding and RG8 octahedral normals can put a coplanar
        // tap just above the analytic horizon. Do not bend an open plane toward it.
        if (dot(n,ray)<=0.018*sqrt(r2)) continue;
        float fade=min(1.0,r2/(radius*radius));
        float sampleCos=dot(eye,ray)*inversesqrt(max(r2,1e-12));
        horizon[side]+=max(0.0,sampleCos-horizon[side])*(1.0-fade);
      }
    }
    vec2 h=acos(clamp(horizon,-1.0,1.0))*vec2(1.0,-1.0);
    vec2 arc=cs.x-cos(2.0*h-gamma)+2.0*h*cs.y;
    total+=weight*0.25*(arc.x+arc.y);
    openArc+=weight*(cs.x+gamma*cs.y);
    // Rotate the normal by the shift of the visible arc's midpoint from the open arc.
    float shift=0.5*(h.x+h.y)-gamma;
    bend+=weight*sin(shift)*(tangent*cs.x-eye*cs.y);
  }
  float visibility=openArc>1e-5 ? clamp(total/openArc,0.0,1.0) : 1.0;
  vec3 bent=normalize(n+bend*(2.0/tkAo.z));
  gl_FragColor=vec4(bent*0.5+0.5,visibility);
}`;

// Filter at half resolution horizontally, then reconstruct the two
// bracketing columns at full resolution while filtering vertically.
const bilateral = `
// Native depth is affine across a projected triangle. Limit the slope to
// the smaller one-sided change to keep the plane on this side of a silhouette.
vec3 planeTangent(ivec2 p,ivec2 axis,float d,vec3 center) {
  ivec2 last=textureSize(tkDepth,0)-1;
  float a=d-texelFetch(tkDepth,max(p-axis,ivec2(0)),0).r;
  float b=texelFetch(tkDepth,min(p+axis,last),0).r-d;
  float slope=0.5*(sign(a)+sign(b))*min(abs(a),abs(b));
  return viewPoint(p+axis,d+slope)-center;
}
vec4 filterAO(ivec2 p,float d,vec3 center) {
  vec3 tangentX=planeTangent(p,ivec2(1,0),d,center);
  vec3 tangentY=planeTangent(p,ivec2(0,1),d,center);
  vec3 normal=normalize(cross(tangentX,tangentY));
  ivec2 size=textureSize(tkOcclusion,0);
  vec2 source=vec2(p)*0.5;
  float tolerance=max(0.002,tkAo.x*0.035);
  vec4 result=vec4(0.0);
  float weights=0.0;
  #ifdef TK_HORIZONTAL
  for (int i=-2;i<=2;i++) {
    ivec2 q=ivec2(source)+ivec2(i,0);
    float weight=i==0 ? 6.0 : (abs(i)==1 ? 4.0 : 1.0);
  #else
  for (int i=0;i<8;i++) {
    ivec2 q=ivec2(source)+ivec2(i%2,i/2-1);
    vec2 dx=abs(vec2(q)-source);
    float weight=(1.0-dx.x)*max(0.0,1.0-dx.y*0.5);
  #endif
    if (weight<=0.0 || outside(q,size)) continue;
    float z=texelFetch(tkDepth,q*2,0).r;
    if (emptyDepth(z)) continue;
    float distanceToPlane=abs(dot(normal,viewPoint(q*2,z)-center));
    weight*=1.0-smoothstep(tolerance,2.0*tolerance,distanceToPlane);
    result+=texelFetch(tkOcclusion,q,0)*weight;
    weights+=weight;
  }
  return weights>0.00001 ? result/weights : vec4(normalAt(p)*0.5+0.5,1.0);
}`;

const horizontal = `
#define TK_HORIZONTAL
${bilateral}
void main() {
  ivec2 p=ivec2(gl_FragCoord.xy)*2;
  float d=texelFetch(tkDepth,p,0).r;
  if (emptyDepth(d)) {gl_FragColor=vec4(1.0); return;}
  gl_FragColor=filterAO(p,d,viewPoint(p,d));
}`;

const combine = `
void main() {
  ivec2 p=ivec2(gl_FragCoord.xy);
  float d=texelFetch(tkDepth,p,0).r;
  if (emptyDepth(d)) {gl_FragColor=vec4(1.0); return;}
  vec3 v=viewPoint(p,d);
  vec3 n=normalAt(p);
  float visibility=contactShadow(p,v,n);
  float ao=1.0;
  #ifdef TK_GTAO
    vec4 data=filterAO(p,d,v);
    ao=mix(1.0,data.a,tkAo.y);
    if (ao<1.0) n=mix(n,data.rgb*2.0-1.0,tkAo.y);
  #endif
  gl_FragColor=vec4(visibility,ao,tkOct(n));
}`;

export function surfaceGL(renderer: WebGLRenderer): SurfaceBackend<WebGLRenderTarget> {
  return {
    material: geometryGL,
    flood: () => outlineFloodGL(renderer),
    visibility(surface) {
      const inputs = new VisibilityUniforms();
      const inverse = new Matrix4(),
        projection = new Matrix4();
      const depth = { value: surface.target.depthTexture };
      const normals = { value: surface.target.texture };
      const passes: {
        output: "mask" | "horizons" | "filtered";
        quad: FullScreenQuad;
        material: ShaderMaterial;
      }[] = [];
      function pass(output: "mask" | "horizons" | "filtered", shader: string) {
        const material = new ShaderMaterial({
          name: "SpatialVisibility",
          vertexShader: "void main(){gl_Position=vec4(position.xy,0.0,1.0);}",
          fragmentShader: visibilityGLSL + shader,
          uniforms: {
            tkDepth: depth,
            tkSurface: normals,
            tkOcclusion: { value: null },
            tkProjection: { value: projection },
            tkInverse: { value: inverse },
            tkSun: { value: inputs.sun },
            tkTrace: { value: inputs.trace },
            tkFade: { value: inputs.fade },
            tkAo: { value: inputs.ao },
          },
          depthTest: false,
          depthWrite: false,
          blending: NoBlending,
        });
        passes.push({ output, quad: new FullScreenQuad(material), material });
      }
      if (surface.horizons) {
        pass("horizons", horizons);
        pass("filtered", horizontal);
        pass("mask", "\n#define TK_GTAO\n" + bilateral + contact + combine);
      } else pass("mask", contact + combine);
      return {
        render(active, camera, settings) {
          depth.value = active.target.depthTexture;
          normals.value = active.target.texture;
          inputs.update(camera, settings);
          projection.copy(camera.projectionMatrix);
          inverse.copy(camera.projectionMatrixInverse);
          for (const { output, quad, material } of passes) {
            material.uniforms.tkOcclusion!.value =
              output === "filtered" ? active.horizons!.texture : active.filtered?.texture;
            renderer.setRenderTarget(active[output]!);
            quad.render(renderer);
          }
        },
        dispose() {
          for (const { material, quad } of passes) {
            material.dispose();
            quad.dispose();
          }
        },
      };
    },
  };
}
