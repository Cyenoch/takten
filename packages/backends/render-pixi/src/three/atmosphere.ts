import type { ComponentSnapshot } from "@takten/ecs";
import type { Fog3D } from "@takten/graphics3d";
import type { View3D } from "@takten/render";
import {
  AdditiveBlending,
  Color,
  Matrix3,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  ShaderChunk,
  Vector4,
  type Material,
  type Scene,
  type Texture,
} from "three";

// Built-in materials shade in the linear target, before the display transfer.
const declarations = `precision highp float;
varying vec3 tkViewPoint;
uniform vec4 tkFog;
uniform vec4 tkRange;
uniform vec3 tkFogColor;
uniform vec3 tkClearColor;
uniform samplerCube tkSky;
uniform mat3 tkSkyRotation;
uniform float tkSkyScale;
float tkShadowWeight() {
  if (tkRange.w <= tkRange.z) return 1.0;
  return 1.0 - smoothstep(tkRange.z, tkRange.w, -tkViewPoint.z);
}
float tkTransmission(float distanceAlongRay, float endHeight, float rise) {
  float span = distanceAlongRay - tkFog.y;
  if (tkFog.x <= 0.0 || span <= 0.0) return 1.0;
  float dy = rise * span / distanceAlongRay;
  float slope = abs(tkFog.w * dy);
  // Evaluate from the denser end in log space, including the horizontal limit.
  float ratio = slope < 0.0001 ? 1.0 - 0.5 * slope : (1.0 - exp(-slope)) / slope;
  float logDepth = log(tkFog.x) + log(span) + log(ratio)
    - tkFog.w * (min(endHeight, endHeight - dy) - tkFog.z);
  return exp(-exp(min(logDepth, 4.0)));
}
`;
const attenuation = `
  vec3 tkRay = isOrthographic ? vec3(0.0,0.0,tkViewPoint.z) : tkViewPoint;
  vec3 tkWorldRay = tkRay * mat3(viewMatrix);
  float tkHeight = cameraPosition.y + (tkViewPoint * mat3(viewMatrix)).y;
  float tkFogTrans = tkTransmission(length(tkRay), tkHeight, tkWorldRay.y);
  #ifdef TK_ADDITIVE
    outgoingLight *= tkFogTrans;
  #else
    outgoingLight = mix(tkFogColor, outgoingLight, tkFogTrans);
  #endif
  if (tkRange.y > tkRange.x) {
    float tkHorizon = 1.0 - smoothstep(tkRange.x, tkRange.y, -tkViewPoint.z);
    #ifdef TK_ADDITIVE
      outgoingLight *= tkHorizon;
    #else
      vec3 tkColor = tkClearColor;
      if (tkSkyScale >= 0.0) tkColor = textureCube(tkSky, tkSkyRotation * normalize(tkWorldRay)).rgb * tkSkyScale;
      outgoingLight = mix(tkColor, outgoingLight, tkHorizon);
    #endif
  }
  #include <opaque_fragment>
`;
const lights = ShaderChunk.lights_fragment_begin.replace(
  "directionalLightShadow.shadowIntensity,",
  "directionalLightShadow.shadowIntensity * tkShadowWeight(),",
);

const bindings = new WeakMap<Material, Atmosphere>();
export class Atmosphere {
  private readonly uniforms = {
    tkFog: { value: new Vector4() },
    tkRange: { value: new Vector4() },
    tkFogColor: { value: new Color() },
    tkClearColor: { value: new Color() },
    tkSky: { value: null as Texture | null },
    tkSkyRotation: { value: new Matrix3() },
    tkSkyScale: { value: -1 },
  };
  private install(material: Material) {
    if (!(material instanceof MeshBasicMaterial || material instanceof MeshStandardMaterial))
      return;
    if (bindings.get(material) === this) return;
    bindings.set(material, this);
    const compile = material.onBeforeCompile;
    const base = material.customProgramCacheKey();
    material.onBeforeCompile = (shader, renderer) => {
      compile.call(material, shader, renderer);
      Object.assign(shader.uniforms, this.uniforms);
      shader.vertexShader =
        "varying vec3 tkViewPoint;\n" +
        shader.vertexShader.replace(
          "#include <project_vertex>",
          "#include <project_vertex>\ntkViewPoint = mvPosition.xyz;",
        );
      shader.fragmentShader =
        declarations +
        (material.blending === AdditiveBlending ? "#define TK_ADDITIVE\n" : "") +
        shader.fragmentShader
          .replace("#include <lights_fragment_begin>", lights)
          .replace("#include <opaque_fragment>", attenuation);
    };
    material.customProgramCacheKey = () =>
      base + (material.blending === AdditiveBlending ? "tk-atmosphere-add" : "tk-atmosphere");
    material.needsUpdate = true;
  }
  bind(scene: Scene, view: View3D, fog: ComponentSnapshot<typeof Fog3D.schema> | undefined) {
    const { tkFog, tkRange, tkFogColor, tkClearColor, tkSky, tkSkyRotation, tkSkyScale } =
      this.uniforms;
    const range = view.range;
    tkFog.value.set(
      fog?.density ?? 0,
      fog?.mode === "height" ? 0 : (fog?.start ?? 0),
      fog?.baseY ?? 0,
      fog?.mode === "distance" ? 0 : (fog?.falloff ?? 0),
    );
    tkRange.value.set(
      range?.horizonStart ?? 0,
      range?.horizonEnd ?? 0,
      range?.shadowFadeStart ?? 0,
      range?.shadowDistance ?? 0,
    );
    tkFogColor.value.setHex(fog?.color ?? view.clearColor);
    tkClearColor.value.setHex(view.clearColor);
    tkSky.value =
      scene.background && !(scene.background instanceof Color) ? scene.background : null;
    tkSkyScale.value = tkSky.value ? scene.backgroundIntensity : -1;
    const yaw = scene.backgroundRotation.y;
    const c = Math.cos(yaw),
      s = Math.sin(yaw);
    tkSkyRotation.value.set(c, 0, -s, 0, 1, 0, s, 0, c);
    if (!fog && !range) return;
    scene.traverseVisible((object) => {
      if (!(object instanceof Mesh)) return;
      if (Array.isArray(object.material))
        for (const material of object.material) this.install(material);
      else this.install(object.material);
    });
  }
}
