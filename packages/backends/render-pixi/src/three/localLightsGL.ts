import {
  clusteredLightLimits,
  LightClusters,
  spotConeLimit,
  spatialLightLimits,
  type PhysicalResourceLedger,
} from "@takten/render";
import {
  DynamicDrawUsage,
  Material,
  OrthographicCamera,
  PerspectiveCamera,
  PointLight,
  ShaderChunk,
  SpotLight,
  Uniform,
  UniformsGroup,
  Vector2,
  Vector3,
  type Camera,
  type IUniform,
  type Matrix3,
  type Matrix4,
  type Color,
  type Vector4,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer,
} from "three";
import { localLightBounds, localShadowCoverage } from "./lights";
import type { LightingView } from "./lightingView";

const compactCapacity = spatialLightLimits.high.lights;
const vector = new Vector3();
// A Takten surface hook preserves the built-in lighting chunks. An external
// onBeforeCompile hook may replace them and need Three's own light arrays.
export const surfaceProgramsGL = new WeakSet<Material>();

const blockName = "TkLocalLights";
const rowsName = "TkLocalRows";

function maskWords(capacity: number) {
  return (16 * 9 + 24) * Math.ceil(capacity / 32);
}

// A frame with only automatic cameras can create the compact table on demand.
export function lightCapacity(view?: LightingView) {
  return view && (view.expanded ?? view.mode !== "auto")
    ? Math.max(compactCapacity, clusteredLightLimits[view.quality])
    : undefined;
}

function block(name: string, data: Float32Array) {
  return new UniformsGroup().setName(name).setUsage(DynamicDrawUsage).add(new Uniform(data));
}

function nativeProjection(light: PointLight | SpotLight) {
  // Three resolves parented helper targets from matrixWorld during traversal.
  return (
    light.castShadow ||
    (light instanceof SpotLight && (light.map !== null || light.target.parent !== null))
  );
}

// A model can be warmed outside its display scene. Its shader still needs a
// bound, empty block. Keep that block and the physical ledger per GL device.
const devices = new WeakMap<WebGLRenderer, LocalLightBuffers>();

export class LocalLightBuffers {
  private readonly empty = new Map<number, LocalLightsGL>();
  private readonly groups = new Map<UniformsGroup, number | undefined>();
  private ledger?: PhysicalResourceLedger;

  private constructor(private readonly renderer: WebGLRenderer) {}

  static for(renderer: WebGLRenderer) {
    let buffers = devices.get(renderer);
    if (!buffers) devices.set(renderer, (buffers = new LocalLightBuffers(renderer)));
    return buffers;
  }

  backfill(ledger?: PhysicalResourceLedger) {
    this.ledger = ledger;
    if (ledger?.tracking)
      for (const [group, id] of this.groups) {
        if (!ledger.isLive(id)) this.track(group);
      }
  }

  private track(group: UniformsGroup) {
    this.groups.set(
      group,
      this.ledger?.tracking
        ? this.ledger.create({
            resourceClass: "buffer",
            owner: "spatial.localLights",
            bytes: group.uniforms
              .flat()
              .reduce((size, uniform) => size + uniform.value.byteLength, 0),
            pass: "world3D",
          })
        : undefined,
    );
  }

  private readonly release = ({ target }: { target: UniformsGroup }) => {
    const id = this.groups.get(target);
    if (id !== undefined) this.ledger?.release(id);
    this.groups.delete(target);
    target.removeEventListener("dispose", this.release);
  };

  neutral(capacity: number) {
    let table = this.empty.get(capacity);
    if (!table) this.empty.set(capacity, (table = new LocalLightsGL(capacity)));
    return table;
  }

  use(group: UniformsGroup) {
    if (!this.groups.has(group)) {
      this.track(group);
      group.addEventListener("dispose", this.release);
    }
  }

  dispose() {
    devices.delete(this.renderer);
    for (const group of this.groups.keys()) group.dispose();
  }
}

/** r188 checks uniformsGroups for built-in materials too. Bind the actual
 * material being rendered, including view variants that inherit the hook. */
export function bindLocalBlock(
  renderer: WebGLRenderer,
  material: Material & { uniformsGroups?: UniformsGroup[] },
  capacity: number,
  local?: LocalLightsGL,
) {
  if (material.defines?.TK_SURFACE_PASS) return;
  const buffers = LocalLightBuffers.for(renderer);
  const table = local ?? buffers.neutral(capacity);
  const groups = (material.uniformsGroups ??= []);
  for (const group of table.groups) {
    buffers.use(group);
    if (groups.includes(group)) continue;
    const i = groups.findIndex((value) => value.name === group.name);
    if (i === -1) groups.push(group);
    else {
      groups[i] = group;
      if (table.groups.length === 1 && groups.length > 1) {
        const stale = groups.findIndex((value) => value.name === rowsName);
        if (stale !== -1) groups.splice(stale, 1);
      }
    }
  }
  table.recordUpload(renderer);
}

/** The view has already admitted these lights. Keep Three's ordering within each kind. */
export class LocalLightsGL {
  readonly entries: (PointLight | SpotLight)[] = [];
  readonly spots: SpotLight[] = [];
  readonly spotLimits: Vector2[] = [];
  private readonly projected: SpotLight[] = [];
  readonly groups: readonly UniformsGroup[];
  private readonly header: Float32Array;
  private readonly rows: Float32Array;
  private readonly viewOffset: number;
  private readonly clusters?: LightClusters;
  private readonly bytes: number;
  private readonly slots: (PointLight | SpotLight)[] = [];
  private readonly savedLayers: number[] = [];
  private readonly nativeLights = new Set<PointLight | SpotLight>();
  private uploadedFrame = -1;
  view?: LightingView;
  nativeLayers = 0;

  constructor(readonly capacity: number = compactCapacity) {
    if (capacity === compactCapacity) {
      this.viewOffset = 4 + capacity * 16;
      this.header = this.rows = new Float32Array(this.viewOffset + 5 * 4);
      this.groups = [block(blockName, this.header)];
      this.bytes = this.header.byteLength;
    } else {
      // At 256 lights the rows alone fill a portable WebGL2 16 KiB block.
      this.viewOffset = 4;
      this.header = new Float32Array(32);
      this.rows = new Float32Array(capacity * 16);
      this.clusters = new LightClusters();
      const masks = this.clusters.masks.subarray(0, maskWords(capacity));
      // r188 WebGLUniformsGroups uses uniform.type to select its upload array.
      const grid = block(blockName, this.header).add(
        Object.assign(new Uniform(masks), { type: "uint" }),
      );
      this.groups = [grid, block(rowsName, this.rows)];
      this.bytes = this.header.byteLength + masks.byteLength + this.rows.byteLength;
    }
  }

  recordUpload(renderer: WebGLRenderer) {
    const capture = this.view?.diagnostic;
    if (!capture) return;
    // Three updates typed array groups once per renderer.render, on first use.
    const frame = renderer.info.render.frame;
    if (this.uploadedFrame === frame && capture.cost.tableBytes !== undefined) return;
    this.uploadedFrame = frame;
    const { cost } = capture;
    cost.tableBytes = this.bytes;
    cost.uploadBytes = (cost.uploadBytes ?? 0) + this.bytes;
    if (this.view?.mode === "clustered") {
      if (this.clusters && this.header[2]) capture.clusters(this.clusters, this.slots);
      else if (this.slots.length <= compactCapacity) capture.report.directReason = "few";
      else if (this.clusters?.dense) capture.report.directReason = "dense";
    }
  }

  // The same view supplies these values to every physical material. Keep them
  // out of the default block, even with all shadow samplers and decal runs active.
  setView(
    fog: Vector4,
    range: Vector4,
    fogColor: Color,
    clear: Color,
    skyRotation: Matrix3,
    skyMip: number,
    intensity: number,
  ) {
    const { header, viewOffset } = this;
    fog.toArray(header, viewOffset);
    range.toArray(header, viewOffset + 4);
    fogColor.toArray(header, viewOffset + 8);
    clear.toArray(header, viewOffset + 12);
    // Only the yaw changes. The two varying matrix entries reconstruct
    // the same rotation in the shader without a second CPU transform.
    header[viewOffset + 16] = skyRotation.elements[0];
    header[viewOffset + 17] = skyRotation.elements[2];
    header[viewOffset + 18] = skyMip;
    header[viewOffset + 19] = intensity;
  }

  bind(camera: Camera) {
    this.bindRows(camera);
    // r188 sorts visible native lights by shadow, then by projector map.
    // Stable order within each class preserves the scene traversal order.
    const { projected, spotLimits } = this;
    for (const light of this.spots) {
      if (light.visible && light.layers.test(camera.layers)) projected.push(light);
    }
    projected.sort(
      (a, b) => Number(b.castShadow) - Number(a.castShadow) || Number(!!b.map) - Number(!!a.map),
    );
    for (let i = 0; i < projected.length; i++) {
      const light = projected[i]!;
      (spotLimits[i] ??= new Vector2()).set(
        spotConeLimit(light.angle),
        spotConeLimit(light.angle * (1 - light.penumbra)),
      );
    }
    projected.length = 0;
  }

  private bindRows(camera: Camera) {
    const { header, rows: data, slots, clusters, capacity, view } = this;
    header[0] = header[1] = header[2] = 0;
    const native = this.nativeLayers & camera.layers.mask;
    if (native && (!clusters || this.entries.length <= compactCapacity)) return;
    const diagnostic = view?.diagnostic;
    const startTime = diagnostic ? performance.now() : 0;
    // External shaders can read Three's native arrays directly. Reserve the
    // compact budget for them, including every real projection. Takten's lit
    // receivers add the remaining lamps through the same expanded table.
    const { nativeLights } = this;
    if (native) {
      for (const light of this.entries) {
        if (light.visible && light.layers.test(camera.layers) && nativeProjection(light))
          nativeLights.add(light);
      }
      // Admission order is independent of removal and reattachment in the Three scene.
      for (const light of view?.admitted ?? this.entries) {
        if (nativeLights.size >= compactCapacity) break;
        if (light.visible && light.layers.test(camera.layers)) nativeLights.add(light);
      }
    }
    if (camera.matrixAutoUpdate) camera.updateWorldMatrix(true, false);
    let points = 0;
    let spots = 0;
    for (let i = 0; i < this.entries.length; i++) {
      const light = this.entries[i]!;
      if (!light.visible || !light.layers.test(camera.layers) || nativeProjection(light)) continue;
      if (native && nativeLights.has(light)) continue;
      const index = slots.length;
      if (index === capacity) break;
      // The compact block stores points and spots at opposite ends. Expanded
      // rows are dense so mask bit i and diagnostic slot i name the same lamp.
      const row = light instanceof PointLight ? points++ : capacity - 1 - spots++;
      const start = clusters ? index * 16 : 4 + row * 16;
      vector.copy(light.position).applyMatrix4(camera.matrixWorldInverse).toArray(data, start);
      data[start + 3] = light.distance;
      data[start + 4] = light.color.r * light.intensity;
      data[start + 5] = light.color.g * light.intensity;
      data[start + 6] = light.color.b * light.intensity;
      data[start + 7] = light.decay;
      if (light instanceof SpotLight) {
        vector
          .subVectors(light.position, light.target.position)
          .transformDirection(camera.matrixWorldInverse)
          .toArray(data, start + 8);
        data[start + 11] = spotConeLimit(light.angle);
        data[start + 12] = spotConeLimit(light.angle * (1 - light.penumbra));
      } else if (clusters) data[start + 11] = -2; // Squared cone limits are nonnegative.
      // Exclude this row from Three's native direct-light loops until the draw ends.
      this.savedLayers[index] = light.layers.mask;
      slots.push(light);
      light.layers.disableAll();
    }
    header[0] = points;
    header[1] = spots;
    if (
      clusters &&
      view?.mode === "clustered" &&
      slots.length > compactCapacity &&
      (camera instanceof OrthographicCamera || camera instanceof PerspectiveCamera)
    )
      this.bin(camera, clusters);
    if (diagnostic) {
      diagnostic.cost.buildCpuMs = performance.now() - startTime;
      if (native && slots.length) diagnostic.report.nativeMaterialLightLimit = compactCapacity;
    }
  }

  private bin(camera: OrthographicCamera | PerspectiveCamera, clusters: LightClusters) {
    const { header, rows, slots } = this;
    const ortho = camera instanceof OrthographicCamera;
    const m = camera.projectionMatrix.elements;
    header[24] = m[0];
    header[25] = m[5];
    header[26] = ortho ? m[12] : -m[8];
    header[27] = ortho ? m[13] : -m[9];
    clusters.begin(
      slots.length,
      ortho,
      camera.near,
      camera.far,
      header[24],
      header[25],
      header[26],
      header[27],
    );
    for (let i = 0; i < slots.length; i++) {
      const light = slots[i]!;
      if (light instanceof PointLight) {
        // Reuse the exact view-space sphere the shader sees.
        const offset = i * 16;
        clusters.add(i, rows[offset]!, rows[offset + 1]!, -rows[offset + 2]!, rows[offset + 3]!);
      } else {
        const bounds = localLightBounds(light);
        const center = bounds.center.applyMatrix4(camera.matrixWorldInverse);
        clusters.add(i, center.x, center.y, -center.z, bounds.radius);
      }
    }
    // An all-light scan avoids per-bit overhead in saturated views.
    if (clusters.dense) return;
    header[2] = clusters.words;
    header[28] = clusters.depthScale;
    header[29] = clusters.depthBias;
    header[30] = camera.near;
  }

  restore() {
    this.nativeLights.clear();
    for (let i = 0; i < this.slots.length; i++) this.slots[i]!.layers.mask = this.savedLayers[i]!;
    this.slots.length = 0;
  }

  retire() {
    this.entries.length = 0;
    this.spots.length = 0;
    this.view = undefined;
    this.nativeLayers = 0;
    this.header.fill(0, 0, 3);
  }

  dispose() {
    this.retire();
    for (const group of this.groups) group.dispose();
  }
}

// Keep Three's light structs and attenuation functions even when the number of
// shadow lights is zero. Only the native uniform arrays require a positive size.
const parameters = ShaderChunk.lights_pars_begin
  .replace("#if NUM_POINT_LIGHTS > 0", "#if 1")
  .replace("#if NUM_SPOT_LIGHTS > 0", "#if 1")
  // A cosine rounds to one for small cones. Match the half-angle's chord
  // against the separation of the two unit directions instead.
  .replace(
    "float angleCos = dot( light.direction, spotLight.direction );",
    "vec3 delta = light.direction - spotLight.direction;",
  )
  .replace(
    "float spotAttenuation = getSpotAttenuation( spotLight.coneCos, spotLight.penumbraCos, angleCos );",
    `float separation = dot(delta, delta);
    float outerLimit = spotLight.coneCos;
    float innerLimit = spotLight.penumbraCos;
    float spotAttenuation = 0.0;
    if (separation < outerLimit || separation == 0.0) {
      spotAttenuation = innerLimit < outerLimit ? 1.0 - smoothstep(innerLimit, outerLimit, separation) : 1.0;
    }`,
  )
  .replace(
    "uniform PointLight pointLights[ NUM_POINT_LIGHTS ];",
    "#if NUM_POINT_LIGHTS > 0\n$&\n#endif",
  )
  .replace(
    "uniform SpotLight spotLights[ NUM_SPOT_LIGHTS ];",
    "#if NUM_SPOT_LIGHTS > 0\n$&\nuniform vec2 tkSpotLimits[ NUM_SPOT_LIGHTS ];\n#endif",
  );

const declarations = `precision highp float;
#ifndef TK_SURFACE_PASS
#define TK_LOCAL_BLOCK
layout(std140) uniform TkLocalLights {
  highp vec4 tkLocalCounts;
  highp vec4 tkLocalData[${compactCapacity * 4}];
  highp vec4 tkLocalView[5];
};
#endif
`;

function clusterDeclarations(capacity: number) {
  return `precision highp float;
precision highp int;
#ifndef TK_SURFACE_PASS
#define TK_LOCAL_BLOCK
layout(std140) uniform TkLocalLights {
  highp vec4 tkLocalCounts;
  highp vec4 tkLocalView[5];
  highp vec4 tkClusterProjection;
  highp vec4 tkClusterDepth;
  highp uvec4 tkLocalMasks[${maskWords(capacity) / 4}];
};
layout(std140) uniform TkLocalRows {
  highp vec4 tkLocalData[${capacity * 4}];
};
uint tkMaskWord(int index) {
  return tkLocalMasks[index / 4][index % 4];
}
// GLSL ES 3.00 has no findLSB. An isolated bit is an exact power of two,
// including 0x80000000, so its float exponent is the bit index plus 127.
int tkLowestBit(uint bits) {
  return int(floatBitsToUint(float(bits & (0u - bits))) >> 23u) - 127;
}
#endif
`;
}

// Use the same range, cone and BRDF equations in both layouts. The compact
// layout already separates light types, so it can skip the per-row type test.
const readLight = `vec4 origin = tkLocalData[row];
    vec3 delta = origin.xyz - geometryPosition;
    float squared = dot(delta, delta);
    if (squared == 0.0 || (origin.w > 0.0 && squared >= origin.w * origin.w)) continue;
    vec4 emitted = tkLocalData[row + 1];`;
const pointInfo =
  "getPointLightInfo(PointLight(origin.xyz, emitted.rgb, origin.w, emitted.w), geometryPosition, directLight);";
const spotInfo =
  "getSpotLightInfo(SpotLight(origin.xyz, cone.xyz, emitted.rgb, origin.w, emitted.w, cone.w, tkLocalData[row + 3].x), geometryPosition, directLight);";
const shade = `if (directLight.visible)
      RE_Direct(directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight);`;

function loop(kind: "point" | "spot") {
  const point = kind === "point";
  return `
#ifdef RE_Direct
  for (int n = 0; n < int(tkLocalCounts.${point ? "x" : "y"}); ++n) {
    int row = 4 * (${point ? "n" : compactCapacity + " - 1 - n"});
    ${readLight}
    ${point ? pointInfo : "vec4 cone = tkLocalData[row + 2];\n    " + spotInfo}
    ${shade}
  }
#endif
`;
}

const points = loop("point");
const spots = loop("spot");

// One lighting loop serves both the full reference and the mask traversal.
// Project the interpolated view position to avoid framebuffer origins, target
// sizes, viewport flips and the hardware depth convention.
const expanded = `
#ifdef RE_Direct
  {
    int words = int(tkLocalCounts.z);
    int tile = 0;
    int band = 0;
    if (words > 0) {
      float depth = -geometryPosition.z;
      vec2 ndc = geometryPosition.xy * tkClusterProjection.xy / (isOrthographic ? 1.0 : depth)
        + tkClusterProjection.zw;
      ivec2 cell = ivec2(clamp(floor((ndc + 1.0) * vec2(8.0, 4.5)), vec2(0.0), vec2(15.0, 8.0)));
      float d = isOrthographic ? depth : log2(max(depth, tkClusterDepth.z));
      tile = (cell.y * 16 + cell.x) * words;
      band = (144 + int(clamp(floor(d * tkClusterDepth.x + tkClusterDepth.y), 0.0, 23.0))) * words;
    }
    int word = 0;
    uint bits = 0u;
    int count = int(tkLocalCounts.x + tkLocalCounts.y);
    for (int n = 0; n < count; ++n) {
      int index = n;
      if (words > 0) {
        while (bits == 0u && word < words) {
          bits = tkMaskWord(tile + word) & tkMaskWord(band + word);
          ++word;
        }
        if (bits == 0u) break;
        index = (word - 1) * 32 + tkLowestBit(bits);
        bits &= bits - 1u;
      }
      int row = 4 * index;
      ${readLight}
      vec4 cone = tkLocalData[row + 2];
      if (cone.w < -1.0) {
        ${pointInfo}
      } else {
        ${spotInfo}
      }
      ${shade}
    }
  }
#endif
`;

// Three orders shadow slots independently for each light type and camera.
// External projectors have no Takten policy and keep Three's own sampling.
const externalShadow = new Vector3();
function shadowCoverage(matrices: IUniform<Matrix4[]>) {
  const slots: Vector3[] = [];
  return {
    get value() {
      const bound = matrices.value;
      for (let i = 0; i < bound.length; i++)
        slots[i] = localShadowCoverage.get(bound[i]!) ?? externalShadow;
      return slots;
    },
  };
}

const coverage = `precision highp float;
#if defined(USE_SHADOWMAP) && NUM_POINT_LIGHT_SHADOWS > 0
uniform vec3 tkPointCoverage[NUM_POINT_LIGHT_SHADOWS];
bool tkPointCovered(vec3 ray, vec3 bounds) {
  vec3 d = abs(ray);
  float depth = max(max(d.x, d.y), d.z);
  return bounds.x == 0.0 || (depth > bounds.x && depth < bounds.y);
}
#endif
#if defined(USE_SHADOWMAP) && NUM_SPOT_LIGHT_SHADOWS > 0
uniform vec3 tkSpotCoverage[NUM_SPOT_LIGHT_SHADOWS];
bool tkSpotCovered(vec4 p, vec3 bounds) {
  return bounds.x == 0.0 || (p.w > bounds.x && p.w < bounds.y &&
    all(greaterThanEqual(p.xy, vec2(0.0))) && all(lessThanEqual(p.xy, vec2(p.w))));
}
#endif
`;

function coveredLights(fragment: string) {
  return fragment
    .replace(
      /getPointShadow\( pointShadowMap\[ i \][^;]*?\)/,
      `(tkPointCovered(vPointShadowCoord[ i ].xyz, tkPointCoverage[ i ])
      ? $& : mix(1.0, tkPointCoverage[ i ].z, pointLightShadow.shadowIntensity))`,
    )
    .replace(
      /getShadow\( spotShadowMap\[ i \][^;]*?\)/,
      `(tkSpotCovered(vSpotLightCoord[ i ], tkSpotCoverage[ i ])
      ? $& : mix(1.0, tkSpotCoverage[ i ].z, spotLightShadow.shadowIntensity))`,
    );
}

function bindCoverage({ uniforms }: WebGLProgramParametersWithUniforms) {
  uniforms.tkPointCoverage = shadowCoverage(uniforms.pointShadowMatrix!);
  uniforms.tkSpotCoverage = shadowCoverage(uniforms.spotLightMatrix!);
}

type CompileHook = Material["onBeforeCompile"];
type ProgramKey = Material["customProgramCacheKey"];
const nativeHooks = new WeakMap<CompileHook, CompileHook>();
const nativeKeys = new WeakMap<ProgramKey, { hook: CompileHook; key: ProgramKey }>();
const nativeLights = coveredLights(ShaderChunk.lights_fragment_begin);
const lightLoop = /^[ \t]*#include +<lights_fragment_begin>/m;

/** A custom material may keep Three's own light loop and its native uniform arrays. */
export function installNativeCoverage(material: Material) {
  const previousKey = nativeKeys.get(material.customProgramCacheKey);
  if (previousKey?.hook === material.onBeforeCompile) return;
  // Inspectors may replace either hook between draws. Always compose with the author's hooks.
  const compile = nativeHooks.get(material.onBeforeCompile) ?? material.onBeforeCompile;
  const key = previousKey?.key ?? material.customProgramCacheKey;
  const source = compile.toString();
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    const { vertexShader, fragmentShader, uniforms } = shader;
    if (
      !uniforms.pointShadowMatrix ||
      !uniforms.spotLightMatrix ||
      !/^[ \t]*#include +<shadowmap_pars_vertex>/m.test(vertexShader) ||
      !/^[ \t]*#include +<shadowmap_vertex>/m.test(vertexShader) ||
      !/^[ \t]*#include +<lights_pars_begin>/m.test(fragmentShader) ||
      !/^[ \t]*#include +<shadowmap_pars_fragment>/m.test(fragmentShader) ||
      !lightLoop.test(fragmentShader)
    )
      return;
    bindCoverage(shader);
    shader.fragmentShader = coverage + fragmentShader.replace(lightLoop, nativeLights);
  };
  nativeHooks.set(material.onBeforeCompile, compile);
  material.customProgramCacheKey = function () {
    // Three's default key reads this.onBeforeCompile, including inside a custom key.
    const extra = key === Material.prototype.customProgramCacheKey ? "" : key.call(this);
    return source + "/localCoverage/" + extra;
  };
  nativeKeys.set(material.customProgramCacheKey, { hook: material.onBeforeCompile, key });
  material.needsUpdate = true;
}

export function localLightingGL(shader: WebGLProgramParametersWithUniforms, capacity: number) {
  bindCoverage(shader);
  // Direct-light multi-scattering compensation also applies to a data-only view.
  const lit =
    coverage +
    coveredLights(shader.fragmentShader)
      .replace("#include <lights_pars_begin>", parameters)
      .replace(
        "spotLight = spotLights[ i ];",
        `$&
    spotLight.coneCos = tkSpotLimits[ i ].x;
    spotLight.penumbraCos = tkSpotLimits[ i ].y;`,
      )
      .replace("NUM_POINT_LIGHTS > 0 || NUM_SPOT_LIGHTS > 0", "1");
  const sun = "#if ( NUM_SUN_LIGHTS > 0 ) && defined( RE_Direct )";
  if (capacity > compactCapacity)
    return clusterDeclarations(capacity) + lit.replace(sun, expanded + "\n$&");
  return (
    declarations +
    lit
      .replace("#if ( NUM_SPOT_LIGHTS > 0 ) && defined( RE_Direct )", points + "\n$&")
      .replace(sun, spots + "\n$&")
  );
}
