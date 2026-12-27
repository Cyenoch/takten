import type { ComponentSnapshot } from "@takten/ecs";
import type { Fog3D } from "@takten/graphics3d";
import type { View3D } from "@takten/render";
import {
  Color,
  Matrix3,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PointLight,
  ShaderChunk,
  SpotLight,
  Texture,
  Vector2,
  Vector4,
  type Material,
  type Object3D,
  type Scene,
} from "three";
import type { CascadedShadow } from "./cascades";
import { isAdditive } from "./blend";
import { LocalLightsGL, localLightingGL } from "./localLightsGL";
import { skyGLSL, skyRotation } from "./sky";

// Built-in materials shade in the linear target, before the display transfer.
const declarations = `precision highp float;
varying vec3 tkViewPoint;
uniform vec4 tkFog;
uniform vec4 tkRange;
uniform vec3 tkFogColor;
uniform vec3 tkClearColor;
uniform sampler2D tkSky;
uniform mat3 tkSkyRotation;
uniform float tkSkyScale;
uniform float tkSkyMip;
${skyGLSL}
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
    #ifdef TK_ASSOCIATED
      float tkFogCoverage = diffuseColor.a;
    #else
      float tkFogCoverage = 1.0;
    #endif
    outgoingLight = mix(tkFogColor * tkFogCoverage, outgoingLight, tkFogTrans);
  #endif
  if (tkRange.y > tkRange.x && -tkViewPoint.z > tkRange.x) {
    float tkHorizon = 1.0 - smoothstep(tkRange.x, tkRange.y, -tkViewPoint.z);
    #ifdef TK_ADDITIVE
      outgoingLight *= tkHorizon;
    #else
      vec3 tkColor = tkClearColor;
      if (tkSkyScale >= 0.0) {
        vec3 skyDir = tkSkyDirection(tkSkyRotation * tkWorldRay);
        tkColor = textureLod(tkSky, equirectUv(skyDir), tkSkyMip).rgb * tkSkyScale;
      }
      outgoingLight = mix(tkColor * tkFogCoverage, outgoingLight, tkHorizon);
    #endif
  }
  #include <opaque_fragment>
`;
const directionalShadows = `
#include <shadowmap_pars_fragment>
#if defined(USE_SHADOWMAP) && NUM_DIR_LIGHT_SHADOWS > 0
struct TkCascades {
  vec2 atlasSize;
  mat4 matrices[4];
  vec4 slices[4];
};
uniform TkCascades tkCascades[NUM_DIR_LIGHT_SHADOWS];
float tkShadow(int slot, highp sampler2DShadow map, DirectionalLightShadow light, vec4 coord, vec3 n, vec3 sun) {
  float strength = light.shadowIntensity * tkShadowWeight();
  if (tkCascades[slot].atlasSize.x == 0.0)
    return getShadow(map, light.shadowMapSize, strength, light.shadowBias, light.shadowRadius, coord);
  vec3 world = cameraPosition + tkViewPoint * mat3(viewMatrix);
  float cosine = dot(n, sun);
  vec3 offset = (n * mat3(viewMatrix)) * sqrt(max(0.0, 1.0 - cosine * cosine));
  float depth = -tkViewPoint.z;
  float visibility = 1.0;
  for (int j = 3; j >= 0; --j) {
    vec4 slice = tkCascades[slot].slices[j];
    if (depth >= slice.x && depth < slice.y) {
      vec4 uvz = tkCascades[slot].matrices[j] * vec4(world + offset * slice.w, 1.0);
      float lit = getShadow(map, tkCascades[slot].atlasSize, 1.0, light.shadowBias, light.shadowRadius, uvz);
      float blend = depth > slice.z ? (depth - slice.z) / (slice.y - slice.z) : 0.0;
      visibility = mix(lit, visibility, blend);
    }
  }
  return mix(1.0, visibility, strength);
}
#endif
`;
const singleLights = ShaderChunk.lights_fragment_begin.replace(
  "directionalLightShadow.shadowIntensity,",
  "directionalLightShadow.shadowIntensity * tkShadowWeight(),",
);
// Three unrolls its directional light loop after the material hook. Retain
// the literal sampler index required by GLSL ES, even with several shadow maps.
const cascadeLights = ShaderChunk.lights_fragment_begin.replace(
  /getShadow\( directionalShadowMap\[ i \][^;]*?\)/,
  "tkShadow(UNROLLED_LOOP_INDEX, directionalShadowMap[ i ], directionalLightShadow, vDirectionalShadowCoord[ i ], geometryNormal, directLight.direction)",
);
const single = {
  atlasSize: new Vector2(),
  matrices: Array.from({ length: 4 }, () => new Matrix4()),
  slices: Array.from({ length: 4 }, () => new Vector4(0, 0, 0, 0)),
};

function atmosphereUniforms() {
  return {
    tkFog: { value: new Vector4() },
    tkRange: { value: new Vector4(0, 0, 0, 0) },
    tkFogColor: { value: new Color() },
    tkClearColor: { value: new Color() },
    tkSky: { value: null as Texture | null },
    tkSkyRotation: { value: new Matrix3() },
    tkSkyScale: { value: -1 },
    tkSkyMip: { value: 0 },
  };
}

export type CreateAtmosphereGPU = (
  inputs: ReturnType<typeof atmosphereUniforms>,
) => () => NonNullable<Scene["fogNode"]>;

interface GLView {
  uniforms: ReturnType<typeof atmosphereUniforms>;
  cascades: ReadonlyMap<Matrix4, CascadedShadow>;
  slots: (typeof single)[];
  atmosphere: boolean;
  local?: LocalLightsGL;
}

// Display and preparation scenes can share one glTF material. Its shader hooks
// live with the material, while the scene that is drawing supplies the values.
const bindings = new WeakMap<
  Material,
  { cascaded: boolean; atmosphere: boolean; local: boolean; view: GLView }
>();
const views = new WeakMap<Scene, GLView & { visit: (object: Object3D) => void }>();
const emptyLights = new LocalLightsGL();
const neutral: GLView = {
  uniforms: atmosphereUniforms(),
  cascades: new Map(),
  slots: [],
  atmosphere: false,
};
const fields = Object.keys(neutral.uniforms) as (keyof GLView["uniforms"])[];

export class Atmosphere {
  private readonly uniforms = atmosphereUniforms();
  private updateGPU?: ReturnType<CreateAtmosphereGPU>;

  // The panorama binding survives subsequent views with neutral fog values.
  static samplesPanorama(scene: Scene, material: Material) {
    return !!scene.fogNode || !!bindings.get(material)?.atmosphere;
  }

  static localLights(scene: Scene) {
    return views.get(scene)?.local;
  }

  inheritLightLayout(displayed: Scene, staging: Scene) {
    // The last light can disappear before a reload. Warm the same shader
    // layout as the displayed scene, with independent, initially empty data.
    if (views.get(displayed)?.local) this.registerGL(staging).local = new LocalLightsGL();
  }

  constructor(
    private readonly cascades: ReadonlyMap<Matrix4, CascadedShadow>,
    private readonly createGPU?: CreateAtmosphereGPU,
  ) {}

  private static install(material: Material, view: GLView) {
    if (!(material instanceof MeshBasicMaterial || material instanceof MeshStandardMaterial))
      return;
    const lit = material instanceof MeshStandardMaterial;
    const cascaded = view.cascades.size > 0 && lit;
    const local = !!view.local && lit;
    const { atmosphere } = view;
    if (!atmosphere && !local) return;
    const previous = bindings.get(material);
    if (previous) {
      // Upgrade a shared material once per feature, even across camera switches.
      if (
        (cascaded && !previous.cascaded) ||
        (atmosphere && !previous.atmosphere) ||
        (local && !previous.local)
      ) {
        previous.cascaded ||= cascaded;
        previous.atmosphere ||= atmosphere;
        previous.local ||= local;
        material.needsUpdate = true;
      }
      return;
    }
    const binding = { cascaded, atmosphere, local, view };
    bindings.set(material, binding);
    const render = material.onBeforeRender;
    const compile = material.onBeforeCompile;
    const base = material.customProgramCacheKey();
    const associated = material.userData.tkAssociatedColor;
    material.onBeforeRender = function (renderer, scene, camera, geometry, object, group) {
      render.call(this, renderer, scene, camera, geometry, object, group);
      binding.view = views.get(scene) ?? neutral;
    };
    material.onBeforeCompile = (shader, renderer) => {
      compile.call(material, shader, renderer);
      const lights = binding.cascaded
        ? cascadeLights
        : binding.atmosphere
          ? singleLights
          : ShaderChunk.lights_fragment_begin;
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <lights_fragment_begin>",
        lights,
      );
      if (binding.local) {
        shader.uniforms.tkLocalData = {
          get value() {
            return (binding.view.local ?? emptyLights).data;
          },
        };
        shader.uniforms.tkLocalCounts = {
          get value() {
            return (binding.view.local ?? emptyLights).counts;
          },
        };
        shader.fragmentShader = localLightingGL(shader.fragmentShader);
      }
      if (!binding.atmosphere) return;
      for (const field of fields)
        shader.uniforms[field] = {
          get value() {
            return binding.view.uniforms[field].value;
          },
        };
      // Three binds the actual shadow matrices after onBeforeCompile. Resolve by
      // identity so other lights, render layers and sorting cannot shift the slots.
      const matrices = shader.uniforms.directionalShadowMatrix;
      if (binding.cascaded && matrices)
        shader.uniforms.tkCascades = {
          get value() {
            const { slots, cascades } = binding.view;
            const bound: Matrix4[] = matrices.value;
            slots.length = bound.length;
            for (let i = 0; i < bound.length; i++) slots[i] = cascades.get(bound[i]!) ?? single;
            return slots;
          },
        };
      shader.vertexShader =
        "varying vec3 tkViewPoint;\n" +
        shader.vertexShader.replace(
          "#include <project_vertex>",
          "#include <project_vertex>\ntkViewPoint = mvPosition.xyz;",
        );
      shader.fragmentShader =
        declarations +
        (isAdditive(material) ? "#define TK_ADDITIVE\n" : "") +
        (associated ? "#define TK_ASSOCIATED\n" : "") +
        shader.fragmentShader
          .replace(
            "#include <shadowmap_pars_fragment>",
            binding.cascaded ? directionalShadows : "#include <shadowmap_pars_fragment>",
          )
          .replace("#include <opaque_fragment>", attenuation);
    };
    material.customProgramCacheKey = () =>
      base +
      (binding.atmosphere ? "tk-atmosphere" : "") +
      (binding.local ? "-local" : "") +
      (isAdditive(material) ? "-add" : "") +
      (associated ? "-associated" : "") +
      (binding.cascaded ? "-cascades" : "");
    material.needsUpdate = true;
  }

  private registerGL(scene: Scene) {
    const inputs: GLView & { visit: (object: Object3D) => void } = {
      uniforms: this.uniforms,
      cascades: this.cascades,
      slots: [],
      atmosphere: false,
      visit(object: Object3D) {
        if (
          inputs.local &&
          object.parent === scene &&
          (object instanceof PointLight || object instanceof SpotLight) &&
          !object.castShadow
        )
          inputs.local.entries.push(object);
        if (!(object instanceof Mesh)) return;
        if (Array.isArray(object.material))
          for (const material of object.material) Atmosphere.install(material, inputs);
        else Atmosphere.install(object.material, inputs);
      },
    };
    views.set(scene, inputs);
    return inputs;
  }

  bind(
    scene: Scene,
    view: View3D,
    fog: ComponentSnapshot<typeof Fog3D.schema> | undefined,
    skyMip: number,
    hasLocal = false,
  ) {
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
    this.uniforms.tkSkyMip.value = skyMip;
    skyRotation(tkSkyRotation.value, scene.backgroundRotation.y);
    if (this.createGPU) {
      // After the first atmospheric view, an unbounded view uses neutral inputs.
      // Switching scene nodes between cameras would invalidate Three's pipeline cache.
      if (fog || range) this.updateGPU ??= this.createGPU(this.uniforms);
      if (this.updateGPU) scene.fogNode = this.updateGPU();
      return;
    }
    const atmosphere = !!fog || !!range || this.cascades.size > 0;
    if (!atmosphere && !hasLocal && !views.has(scene)) return;
    const inputs = views.get(scene) ?? this.registerGL(scene);
    inputs.atmosphere = atmosphere;
    if (hasLocal) inputs.local ??= new LocalLightsGL();
    if (inputs.local) inputs.local.entries.length = 0;
    if (!atmosphere && !inputs.local) return;
    scene.traverseVisible(inputs.visit);
  }

  clear(scene: Scene) {
    this.uniforms.tkSky.value = null;
    const inputs = views.get(scene);
    if (inputs) {
      inputs.uniforms = neutral.uniforms;
      inputs.local = undefined;
      inputs.slots.length = 0;
      inputs.cascades = neutral.cascades;
      views.delete(scene);
    }
    if (this.updateGPU) {
      this.updateGPU();
      this.updateGPU = undefined;
      scene.fogNode = null;
    }
  }
}
