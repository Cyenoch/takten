import {
  ShaderChunk,
  ShaderMaterial,
  type Material,
  type Texture,
  type WebGLRenderer,
  type WebGLRenderTarget,
  Vector2,
} from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { filterProfile, type ScatterFilter, type ScatteringInputs } from "./scattering";
import { geometryGL } from "./visibilityGL";

// Extend the common direct BRDF so atlas visibility and local-light attenuation have
// already been applied, including the clustered point and spot loops.
const backlight = ShaderChunk.lights_physical_pars_fragment.replace(
  "float dotNL = saturate( dot( geometryNormal, directLight.direction ) );",
  `$&
  vec3 tkHalf = normalize(directLight.direction + geometryNormal * 0.15);
  float tkFacing = saturate(dot(geometryViewDir, -tkHalf));
  float tkBack = saturate(-dot(geometryNormal, directLight.direction));
  reflectedLight.directDiffuse += directLight.color * tkScatter
    * ((pow4(tkFacing) + 0.05) * tkBack * RECIPROCAL_PI);`,
);

export function installScatteringGL(material: Material, profile: ScatteringInputs) {
  const { color, map } = profile;
  const compile = material.onBeforeCompile;
  const key = material.customProgramCacheKey() + "/scatter/" + profile.mode + "/" + !!map;
  material.customProgramCacheKey = () => key;
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    if (shader.defines?.TK_SURFACE_PASS) return;
    if (shader.defines?.TK_DIFFUSE_PASS) {
      shader.uniforms.tkScatterRadius = { value: profile.radius };
      shader.fragmentShader =
        `precision highp float;
        uniform highp float tkScatterRadius;
        layout(location=1) out highp vec4 tkProfile;
      ` +
        shader.fragmentShader.replace(
          "#include <opaque_fragment>",
          `
        tkProfile=vec4(normal,tkScatterRadius);
        gl_FragColor=vec4(totalDiffuse,vViewPosition.z);
        return;`,
        );
      return;
    }
    shader.uniforms.tkScatterColor = { value: color };
    let declarations =
      "precision highp float;\nuniform highp vec3 tkScatterColor;\nvec3 tkScatter;\n";
    if (map) {
      if (map.matrixAutoUpdate) map.updateMatrix();
      shader.uniforms.tkScatterMap = { value: map };
      shader.uniforms.tkScatterMatrix = { value: map.matrix };
      declarations += "uniform highp sampler2D tkScatterMap;\nvarying highp vec2 tkScatterUV;\n";
      shader.vertexShader =
        "uniform highp mat3 tkScatterMatrix;\nvarying highp vec2 tkScatterUV;\n" +
        shader.vertexShader.replace(
          "#include <uv_vertex>",
          "$&\ntkScatterUV=(tkScatterMatrix*vec3(uv,1.0)).xy;",
        );
    }
    const strength = map ? "(1.0-texture2D(tkScatterMap, tkScatterUV).r)" : "1.0";
    if (profile.mode === "thin") {
      shader.fragmentShader =
        declarations +
        shader.fragmentShader
          .replace("#include <lights_physical_pars_fragment>", backlight)
          .replace(
            "#include <lights_physical_fragment>",
            `tkScatter=tkScatterColor*${strength};\n$&`,
          );
      return;
    }
    shader.uniforms.tkScatterRadius = { value: profile.radius };
    shader.uniforms.tkScattered = profile;
    shader.fragmentShader =
      declarations +
      `
      uniform highp sampler2D tkScattered;
      uniform highp float tkScatterRadius;
    ` +
      shader.fragmentShader.replace(
        "#include <transmission_fragment>",
        `
      vec4 tkDiffuse = texelFetch(tkScattered,ivec2(gl_FragCoord.xy),0);
      if (tkDiffuse.a>0.0 && abs(tkDiffuse.a-vViewPosition.z)<tkScatterRadius) {
        totalDiffuse=mix(totalDiffuse,tkDiffuse.rgb,tkScatterColor*${strength});
      }
      #include <transmission_fragment>`,
      );
  };
}

export function scatterFilterGL(renderer: WebGLRenderer): ScatterFilter<WebGLRenderTarget> {
  const image = () => ({ value: null as Texture | null });
  const uniforms = {
    profile: image(),
    source: image(),
    projection: { value: new Vector2() },
    vertical: { value: false },
  };
  const material = new ShaderMaterial({
    ...filterProfile,
    name: "DiffuseScattering",
    uniforms,
    vertexShader: "void main(){gl_Position=vec4(position.xy,0.0,1.0);}",
    fragmentShader: `precision highp float;
precision highp int;
uniform highp sampler2D profile, source;
uniform vec2 projection;
uniform bool vertical;
void main() {
  ivec2 p=ivec2(gl_FragCoord.xy);
  ivec2 size=textureSize(source,0);
  vec4 surface=texelFetch(source,p,0);
  vec4 scattering=texelFetch(profile,p,0);
  vec3 n=normalize(scattering.xyz);
  float radius=scattering.a;
  float pixels=min(float(max(size.x,size.y)),radius*projection.x/(projection.y==0.0 ? surface.a : 1.0));
  vec3 sum=vec3(0), weights=vec3(0);
  for (int i=-4;i<=4;i++) {
    float x=float(i)*0.25;
    int offset=int(round(x*pixels));
    ivec2 q=p+(vertical ? ivec2(0,offset) : ivec2(offset,0));
    if (any(lessThan(q,ivec2(0))) || any(greaterThanEqual(q,size))) continue;
    vec4 tap=texelFetch(source,q,0);
    if (tap.a<=0.0 || abs(tap.a-surface.a)>=radius) continue;
    vec3 other=normalize(texelFetch(profile,q,0).xyz);
    float w=smoothstep(0.5,0.95,dot(n,other))*(1.0-smoothstep(0.5,1.0,abs(tap.a-surface.a)/radius));
    vec3 g=exp(-x*x*vec3(60.0,8.0,2.0));
    vec3 kernel=w*(g.x*vec3(0.30,0.50,0.70)+g.y*vec3(0.42,0.40,0.25)+g.z*vec3(0.28,0.10,0.05));
    sum+=tap.rgb*kernel;
    weights+=kernel;
  }
  vec3 blurred=sum/max(weights,vec3(1e-6));
  gl_FragColor=vec4(blurred,surface.a);
}`,
  });
  const quad = new FullScreenQuad(material);
  return {
    material(source, radius) {
      if (!radius) return geometryGL(source, false, undefined, "occluder");
      const material = source.clone();
      if ("uniformsGroups" in source)
        Object.assign(material, { uniformsGroups: source.uniformsGroups });
      material.defines = { ...material.defines, TK_DIFFUSE_PASS: 1 };
      material.onBeforeCompile = source.onBeforeCompile;
      material.onBeforeRender = source.onBeforeRender;
      material.customProgramCacheKey = () => source.customProgramCacheKey() + "/diffuse";
      return material;
    },
    draw({ source, horizontal, vertical }, projection) {
      try {
        uniforms.profile.value = source.textures[1]!;
        uniforms.projection.value.copy(projection);
        uniforms.source.value = source.texture;
        uniforms.vertical.value = false;
        renderer.setRenderTarget(horizontal);
        quad.render(renderer);
        uniforms.source.value = horizontal.texture;
        uniforms.vertical.value = true;
        renderer.setRenderTarget(vertical);
        quad.render(renderer);
      } finally {
        uniforms.profile.value = uniforms.source.value = null;
      }
    },
    dispose() {
      quad.dispose();
      material.dispose();
    },
  };
}
