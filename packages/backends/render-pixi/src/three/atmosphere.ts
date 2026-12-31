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
import type { ShadowCache } from "./casterCache";
import { shadowLightingGL } from "./shadowGL";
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
import type { AerialPerspective } from "./physicalSky";

// Built-in materials shade in the linear target, before the display transfer.
const declarations = (aerial: GLView["aerial"]) => `precision highp float;
${aerial ? "#define TK_AERIAL_" + aerial.toUpperCase() : ""}
varying vec3 tkViewPoint;
uniform highp sampler2D tkSky;
#ifdef TK_AERIAL_VOLUME
uniform highp sampler3D tkAir;
#elif defined(TK_AERIAL_HEIGHT)
uniform highp sampler2D tkAir;
#endif
uniform vec4 tkAirParams;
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
  #if defined(TK_AERIAL_VOLUME) || defined(TK_AERIAL_HEIGHT)
  if (tkAirParams.y != 0.0) {
    #ifdef TK_AERIAL_VOLUME
      float z = sqrt(clamp(length(tkRay) * tkAirParams.y, 0.0, 1.0));
      vec4 air = textureLod(tkAir, vec3(gl_FragCoord.xy * tkAirParams.zw, (z*31.0+0.5)/32.0), 0.0);
    #else
      // Derive local extinction from the zenith optical depth at the ray midpoint.
      float altitude = clamp(tkAirParams.x + 0.0005 * tkWorldRay.y, 0.0, 100.0);
      vec3 column = textureLod(tkAir, vec2(1.0, sqrt(altitude * 0.01)), 0.0).rgb;
      float transmission = pow(clamp(dot(column, vec3(0.2126,0.7152,0.0722)), 1e-6, 1.0), length(tkRay)/8000.0);
      vec3 radiance = textureLod(tkSky, equirectUv(tkSkyDirection(tkWorldRay)), 0.0).rgb;
      vec4 air = vec4(radiance * (1.0 - transmission), transmission);
    #endif
    outgoingLight *= air.a;
    #ifndef TK_ADDITIVE
      outgoingLight += air.rgb * tkSkyScale * tkFogCoverage;
    #endif
  }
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
    tkAir: { value: null as Texture | null },
    tkAirParams: { value: new Vector4(0, 0, 0, 0) },
  };
}

export type CreateAtmosphereGPU = (
  inputs: ReturnType<typeof atmosphereUniforms>,
  aerial?: "volume" | "height",
) => () => NonNullable<Scene["fogNode"]>;

interface GLView {
  aerial?: "volume" | "height";
  readonly spotLimits: Vector2[];
  uniforms: ReturnType<typeof atmosphereUniforms>;
  cascades: ReadonlyMap<Matrix4, CascadedShadow>;
  shadows?: ShadowCache;
  atmosphere: boolean;
}

// Display and preparation scenes can share one glTF material. Its shader hooks
// live with the material, while the scene that is drawing supplies the values.
interface Binding {
  aerial?: "volume" | "height";
  cameraWorld?: Matrix4;
  atlas: boolean;
  pcss: boolean;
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
  return inputs?.hasLocal || inputs?.atmosphere || inputs?.shadows ? inputs : undefined;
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
  atmosphere: false,
};
const skyField = ["tkSky", "tkAir", "tkAirParams"] as const;
const aerialNodes = new WeakSet<NonNullable<Scene["fogNode"]>>();
const fields = Object.keys(neutral.uniforms) as (keyof GLView["uniforms"])[];

export class Atmosphere {
  private readonly uniforms = atmosphereUniforms();
  private updateGPU?: ReturnType<CreateAtmosphereGPU>;
  private updateAerial?: ReturnType<CreateAtmosphereGPU>;

  // The panorama binding survives subsequent views with neutral fog values.
  static samplesPanorama(scene: Scene, material: Material) {
    const gl = bindings.get(material.onBeforeRender);
    return (
      Number(!!scene.fogNode || !!gl?.atmosphere) +
      Number(scene.fogNode ? aerialNodes.has(scene.fogNode) : !!gl?.aerial)
    );
  }

  /** Release the previous frame's lights and capture while retaining the warmed blocks. */
  static retire(scene: Scene) {
    views.get(scene)?.table.retire();
  }

  static localLights(scene: Scene, helpers = false) {
    const inputs = views.get(scene);
    if (!inputs?.hasLocal && !inputs?.shadows) return;
    // Helpers and inspectors can change materials after the view was prepared.
    if (helpers || scene.overrideMaterial || inputs.helpers) collect(scene, inputs, helpers);
    return inputs.hasLocal ? inputs.table : undefined;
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
      if (!view.hasLocal && !view.shadows && !previous?.localCapacity) return;
      // Stock lit shaders share Three's RE_Direct interface. A custom shader
      // can read its own light arrays and needs the native roster intact.
      if (
        material instanceof ShadowMaterial ||
        (material instanceof ShaderMaterial && material.lights)
      ) {
        if (view.shadows) installNativeCoverage(material, view);
        return "native";
      }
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
      if (view.hasLocal || view.shadows) installNativeCoverage(material, view);
      return "native";
    }
    const atlas = !!view.shadows && !basic;
    const pcss = atlas && !!view.shadows?.pcss;
    const localCapacity =
      !basic && (view.hasLocal || previous?.localCapacity) ? view.table.capacity : 0;
    const atmosphere = view.atmosphere && (physical || basic);
    const aerial = atmosphere ? view.aerial : undefined;
    if (!atmosphere && !localCapacity && !atlas && !previous?.atlas && !previous?.aerial) return;
    if (previous) {
      // Upgrade a shared material once per feature, even across camera switches.
      if (
        atlas !== previous.atlas ||
        pcss !== previous.pcss ||
        (atmosphere && !previous.atmosphere) ||
        aerial !== previous.aerial ||
        localCapacity !== previous.localCapacity
      ) {
        previous.atlas = atlas;
        previous.pcss = pcss;
        previous.atmosphere ||= atmosphere;
        previous.aerial = aerial;
        previous.localCapacity = localCapacity;
        material.needsUpdate = true;
      }
      return;
    }
    const binding: Binding = { atlas, pcss, atmosphere, aerial, localCapacity, view };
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
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <lights_fragment_begin>",
        ShaderChunk.lights_fragment_begin,
      );
      if (!basic) shadowLightingGL(shader, this, () => binding.view, binding.pcss);
      if (binding.atmosphere) {
        for (const field of binding.localCapacity ? skyField : fields)
          shader.uniforms[field] = {
            get value() {
              return binding.view.uniforms[field].value;
            },
          };
        shader.vertexShader =
          "varying vec3 tkViewPoint;\n" +
          shader.vertexShader.replace(
            "#include <project_vertex>",
            "#include <project_vertex>\ntkViewPoint = mvPosition.xyz;",
          );
        shader.fragmentShader =
          declarations(binding.aerial) +
          (isAdditive(material) ? "#define TK_ADDITIVE\n" : "") +
          (associated ? "#define TK_ASSOCIATED\n" : "") +
          shader.fragmentShader.replace("#include <opaque_fragment>", attenuation);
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
      (binding.aerial ?? "") +
      (binding.localCapacity ? "-local" + binding.localCapacity : "") +
      (isAdditive(material) ? "-add" : "") +
      (associated ? "-associated" : "") +
      (binding.atlas ? (binding.pcss ? "-pcss" : "-pcf") : "");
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
    aerial?: AerialPerspective,
    width = view.viewport.width,
    height = view.viewport.height,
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
    const mode = aerial && (aerial.volume ? "volume" : "height");
    this.uniforms.tkAir.value = aerial?.volume ?? aerial?.transmittance ?? null;
    this.uniforms.tkAirParams.value.set(
      aerial?.height ?? 0,
      aerial ? (aerial.volume ? 0.001 / aerial.distanceKm : -1) : 0,
      1 / width,
      1 / height,
    );
    if (this.createGPU) {
      if (mode) {
        this.updateAerial ??= this.createGPU(this.uniforms, mode);
        scene.fogNode = this.updateAerial();
        aerialNodes.add(scene.fogNode);
        return;
      }
      // After the first atmospheric view, an unbounded view uses neutral inputs.
      // Switching scene nodes between cameras would invalidate Three's pipeline cache.
      if (fog || range) this.updateGPU ??= this.createGPU(this.uniforms);
      if (this.updateGPU || this.updateAerial) scene.fogNode = this.updateGPU?.() ?? null;
      return;
    }
    const lighting = lightingView(scene);
    const capacity = lightCapacity(lighting);
    // Warm the shared frame layout even if the first camera has no lights.
    hasLocal ||= capacity !== undefined;
    const atmosphere = !!fog || !!range || !!aerial;
    if (!atmosphere && !hasLocal && !lighting?.shadows && !views.has(scene)) return;
    const inputs = views.get(scene) ?? this.registerGL(scene, capacity);
    if (capacity !== undefined && capacity > inputs.table.capacity) {
      inputs.table.dispose();
      inputs.table = new LocalLightsGL(capacity);
    }
    inputs.table.view = lighting;
    inputs.shadows = lighting?.shadows;
    inputs.atmosphere = atmosphere;
    const previousAerial = inputs.aerial;
    inputs.aerial = mode;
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
    if (atmosphere || inputs.hasLocal || inputs.shadows || previousAerial) collect(scene, inputs);
  }

  clear(scene: Scene) {
    this.uniforms.tkSky.value = null;
    this.uniforms.tkAir.value = null;
    this.updateAerial = undefined;
    scene.fogNode = null;
    const inputs = views.get(scene);
    if (inputs) {
      inputs.uniforms = neutral.uniforms;
      inputs.table.dispose();
      inputs.shadows = undefined;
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
