import type { ComponentSnapshot } from "@takten/ecs";
import type { Fog3D } from "@takten/graphics3d";
import type { View3D } from "@takten/render";
import {
  Color,
  Matrix3,
  Matrix4,
  MeshBasicMaterial,
  MeshLambertMaterial,
  MeshPhongMaterial,
  MeshToonMaterial,
  ShadowMaterial,
  ShaderMaterial,
  MeshStandardMaterial,
  PointLight,
  ShaderChunk,
  SpotLight,
  Texture,
  Vector2,
  Vector4,
  Material,
  type Object3D,
  type Scene,
} from "three";
import type { CascadedShadow } from "./cascades";
import { destinationInputs, isAdditive } from "./blend";
import { lightingView } from "./lightingView";
import {
  bindLocalBlock,
  installNativeCoverage,
  lightCapacity,
  LocalLightsGL,
  localLightingGL,
  surfaceProgramsGL,
} from "./localLightsGL";
import { skyGLSL, skyRotation } from "./sky";

// Built-in materials shade in the linear target, before the display transfer.
const declarations = `precision highp float;
varying vec3 tkViewPoint;
uniform sampler2D tkSky;
#ifdef TK_LOCAL_BLOCK
#define tkFog tkLocalView[0]
#define tkRange tkLocalView[1]
#define tkFogColor tkLocalView[2].xyz
#define tkClearColor tkLocalView[3].xyz
#define tkSkyRotation mat3(tkLocalView[4].x, 0.0, tkLocalView[4].y, 0.0, 1.0, 0.0, -tkLocalView[4].y, 0.0, tkLocalView[4].x)
#define tkSkyMip tkLocalView[4].z
#define tkSkyScale tkLocalView[4].w
#else
uniform vec4 tkFog;
uniform vec4 tkRange;
uniform vec3 tkFogColor;
uniform vec3 tkClearColor;
uniform mat3 tkSkyRotation;
uniform float tkSkyScale;
uniform float tkSkyMip;
#endif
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
// Project the receiver from view space. A narrow spot can be smaller than a
// single float32 step in world space, even with the camera inside the cone.
const spotParameters = ShaderChunk.shadowmap_pars_vertex.replace(
  "spotLightMatrix",
  "tkSpotFromView",
);
const shadowVertex = ShaderChunk.shadowmap_vertex
  .replace("shadowWorldPosition = worldPosition;", "shadowWorldPosition = mvPosition;")
  .replace(
    "shadowWorldNormal * spotLightShadows",
    "mat3(viewMatrix) * shadowWorldNormal * spotLightShadows",
  )
  .replace("spotLightMatrix", "tkSpotFromView");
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
  readonly spotLimits: Vector2[];
  uniforms: ReturnType<typeof atmosphereUniforms>;
  cascades: ReadonlyMap<Matrix4, CascadedShadow>;
  slots: (typeof single)[];
  atmosphere: boolean;
}

// Display and preparation scenes can share one glTF material. Its shader hooks
// live with the material, while the scene that is drawing supplies the values.
interface Binding {
  cameraWorld?: Matrix4;
  cascaded: boolean;
  atmosphere: boolean;
  localCapacity: number;
  view: GLView;
}
const bindings = new WeakMap<Material["onBeforeRender"], Binding>();
interface SceneInputs extends GLView {
  table: LocalLightsGL;
  hasLocal: boolean;
  helpers: boolean;
  scene?: Scene;
  visit(object: Object3D): void;
}
const views = new WeakMap<Scene, SceneInputs>();

// A scene that stopped using fog can draw a shared receiver without collecting
// it. Its old table must not override the layout prepared by the active scene.
function activeInputs(scene: Scene) {
  const inputs = views.get(scene);
  return inputs?.hasLocal || inputs?.atmosphere ? inputs : undefined;
}

function collect(scene: Scene, inputs: SceneInputs, helpers = false) {
  inputs.table.entries.length = 0;
  inputs.table.spots.length = 0;
  inputs.table.nativeLayers = 0;
  inputs.helpers = helpers || !!scene.overrideMaterial;
  inputs.scene = scene;
  try {
    scene.traverseVisible(inputs.visit);
  } finally {
    inputs.scene = undefined;
  }
}

const neutral: GLView = {
  spotLimits: [],
  uniforms: atmosphereUniforms(),
  cascades: new Map(),
  slots: [],
  atmosphere: false,
};
const skyField = ["tkSky"] as const;
const fields = Object.keys(neutral.uniforms) as (keyof GLView["uniforms"])[];

export class Atmosphere {
  private readonly uniforms = atmosphereUniforms();
  private updateGPU?: ReturnType<CreateAtmosphereGPU>;

  // The panorama binding survives subsequent views with neutral fog values.
  static samplesPanorama(scene: Scene, material: Material) {
    return !!scene.fogNode || !!bindings.get(material.onBeforeRender)?.atmosphere;
  }

  /** Release the previous frame's lights and capture while retaining the warmed blocks. */
  static retire(scene: Scene) {
    views.get(scene)?.table.retire();
  }

  static localLights(scene: Scene, helpers = false) {
    const inputs = views.get(scene);
    if (!inputs?.hasLocal) return;
    // Helpers and inspectors can change materials after the view was prepared.
    if (helpers || scene.overrideMaterial || inputs.helpers) collect(scene, inputs, helpers);
    return inputs.table;
  }

  // r188 compiles all mesh materials, but gathers lights only from visible
  // objects. Install the same shader layout on the hidden subtrees too.
  static prepare(scene: Scene) {
    const inputs = activeInputs(scene);
    if (!inputs) return;
    scene.traverse((object) => {
      const material = (object as { material?: Material | Material[] }).material;
      if (Array.isArray(material)) {
        for (const slot of material) Atmosphere.install(slot, inputs);
      } else if (material) Atmosphere.install(material, inputs);
    });
    return Atmosphere.localLights(scene);
  }

  inheritLightLayout(displayed: Scene, staging: Scene) {
    // The last light can disappear before a reload. Warm the same shader
    // layout as the displayed scene, with independent, initially empty data.
    const active = views.get(displayed);
    if (active?.hasLocal) this.registerGL(staging, active.table.capacity).hasLocal = true;
  }

  constructor(
    private readonly cascades: ReadonlyMap<Matrix4, CascadedShadow>,
    private readonly createGPU?: CreateAtmosphereGPU,
  ) {}

  private static install(material: Material, view: SceneInputs): "native" | void {
    const physical = material instanceof MeshStandardMaterial;
    const basic = material instanceof MeshBasicMaterial;
    const previous = bindings.get(material.onBeforeRender);
    if (!physical && !basic) {
      if (!view.hasLocal && !previous?.localCapacity) return;
      // Stock lit shaders share Three's RE_Direct interface. A custom shader
      // can read its own light arrays and needs the native roster intact.
      if (
        material instanceof ShadowMaterial ||
        (material instanceof ShaderMaterial && material.lights)
      )
        return "native";
      if (!(
        material instanceof MeshLambertMaterial ||
        material instanceof MeshPhongMaterial ||
        material instanceof MeshToonMaterial
      ))
        return;
    }
    if (
      !basic &&
      !previous &&
      material.onBeforeCompile !== Material.prototype.onBeforeCompile &&
      !surfaceProgramsGL.has(material) &&
      !destinationInputs.has(material)
    ) {
      if (view.hasLocal) installNativeCoverage(material);
      return "native";
    }
    const cascaded = view.cascades.size > 0 && physical;
    const localCapacity =
      !basic && (view.hasLocal || previous?.localCapacity) ? view.table.capacity : 0;
    const atmosphere = view.atmosphere && (physical || basic);
    if (!atmosphere && !localCapacity) return;
    if (previous) {
      // Upgrade a shared material once per feature, even across camera switches.
      if (
        (cascaded && !previous.cascaded) ||
        (atmosphere && !previous.atmosphere) ||
        localCapacity !== previous.localCapacity
      ) {
        previous.cascaded ||= cascaded;
        previous.atmosphere ||= atmosphere;
        previous.localCapacity = localCapacity;
        material.needsUpdate = true;
      }
      return;
    }
    const binding: Binding = { cascaded, atmosphere, localCapacity, view };
    const render = material.onBeforeRender;
    const compile = material.onBeforeCompile;
    const base = material.customProgramCacheKey();
    const associated = material.userData.tkAssociatedColor;
    material.onBeforeRender = function (renderer, scene, camera, geometry, object, group) {
      render.call(this, renderer, scene, camera, geometry, object, group);
      const inputs = activeInputs(scene);
      binding.view = inputs ?? neutral;
      binding.cameraWorld = camera.matrixWorld;
      if (binding.localCapacity)
        bindLocalBlock(renderer, this, binding.localCapacity, inputs?.table);
    };
    bindings.set(material.onBeforeRender, binding);
    material.onBeforeCompile = function (shader, renderer) {
      compile.call(this, shader, renderer);
      const lights = binding.cascaded
        ? cascadeLights
        : binding.atmosphere
          ? singleLights
          : ShaderChunk.lights_fragment_begin;
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <lights_fragment_begin>",
        lights,
      );
      if (binding.atmosphere) {
        for (const field of binding.localCapacity ? skyField : fields)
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
      }
      if (binding.localCapacity) {
        const matrices = shader.uniforms.spotLightMatrix!;
        const projections: Matrix4[] = [];
        shader.uniforms.tkSpotFromView = {
          get value() {
            // Three fills this array after updating shadow and projector maps.
            // Keep its actual slot order, including external projector lights.
            const bound: Matrix4[] = matrices.value;
            for (let i = 0; i < bound.length; i++)
              (projections[i] ??= new Matrix4()).multiplyMatrices(bound[i]!, binding.cameraWorld!);
            return projections;
          },
        };
        shader.vertexShader = shader.vertexShader
          .replace("#include <shadowmap_pars_vertex>", spotParameters)
          .replace("#include <shadowmap_vertex>", shadowVertex);
        shader.uniforms.tkSpotLimits = {
          get value() {
            return binding.view.spotLimits;
          },
        };
        shader.fragmentShader = localLightingGL(shader, binding.localCapacity);
      }
    };
    material.customProgramCacheKey = () =>
      base +
      (binding.atmosphere ? "tk-atmosphere" : "") +
      (binding.localCapacity ? "-local" + binding.localCapacity : "") +
      (isAdditive(material) ? "-add" : "") +
      (associated ? "-associated" : "") +
      (binding.cascaded ? "-cascades" : "");
    material.needsUpdate = true;
  }

  private registerGL(scene: Scene, capacity?: number) {
    function receiver(object: Object3D, source: Material) {
      const material = source.allowOverride ? (inputs.scene?.overrideMaterial ?? source) : source;
      if (Atmosphere.install(material, inputs) === "native" && source.visible)
        inputs.table.nativeLayers |= object.layers.mask;
    }
    const inputs: SceneInputs = {
      get spotLimits() {
        return this.table.spotLimits;
      },
      table: new LocalLightsGL(capacity),
      hasLocal: false,
      helpers: false,
      uniforms: this.uniforms,
      cascades: this.cascades,
      slots: [],
      atmosphere: false,
      visit(object: Object3D) {
        if (object instanceof SpotLight) inputs.table.spots.push(object);
        if (
          inputs.hasLocal &&
          object.parent === inputs.scene &&
          (object instanceof PointLight || object instanceof SpotLight)
        )
          inputs.table.entries.push(object);
        const material = (object as { material?: Material | Material[] }).material;
        if (Array.isArray(material)) for (const slot of material) receiver(object, slot);
        else if (material) receiver(object, material);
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
    const lighting = lightingView(scene);
    const capacity = lightCapacity(lighting);
    // Warm the shared frame layout even if the first camera has no lights.
    hasLocal ||= capacity !== undefined;
    const atmosphere = !!fog || !!range || this.cascades.size > 0;
    if (!atmosphere && !hasLocal && !views.has(scene)) return;
    const inputs = views.get(scene) ?? this.registerGL(scene, capacity);
    if (capacity !== undefined && capacity > inputs.table.capacity) {
      inputs.table.dispose();
      inputs.table = new LocalLightsGL(capacity);
    }
    inputs.table.view = lighting;
    inputs.atmosphere = atmosphere;
    // A shared material can retain its local layout in a staging view with no lights.
    inputs.hasLocal ||= hasLocal;
    inputs.table.setView(
      tkFog.value,
      tkRange.value,
      tkFogColor.value,
      tkClearColor.value,
      tkSkyRotation.value,
      skyMip,
      tkSkyScale.value,
    );
    if (atmosphere || inputs.hasLocal) collect(scene, inputs);
  }

  clear(scene: Scene) {
    this.uniforms.tkSky.value = null;
    const inputs = views.get(scene);
    if (inputs) {
      inputs.uniforms = neutral.uniforms;
      inputs.table.dispose();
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
