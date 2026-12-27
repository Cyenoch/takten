import { spatialLightLimits, type PhysicalResourceLedger } from "@takten/render";
import {
  DynamicDrawUsage,
  PointLight,
  ShaderChunk,
  SpotLight,
  Uniform,
  UniformsGroup,
  Vector3,
  type Camera,
  type Matrix3,
  type Color,
  type Vector4,
  type Material,
  type WebGLRenderer,
} from "three";

const capacity = spatialLightLimits.high.lights;
const vector = new Vector3();
// A Takten surface hook preserves the built-in lighting chunks. An external
// onBeforeCompile hook may replace them and need Three's own light arrays.
export const surfaceProgramsGL = new WeakSet<Material>();

const blockName = "TkLocalLights";
const viewOffset = 4 + capacity * 16;
const floats = viewOffset + 5 * 4;

function block(data: Float32Array) {
  return new UniformsGroup().setName(blockName).setUsage(DynamicDrawUsage).add(new Uniform(data));
}

// A model can be warmed outside its display scene. Its shader still needs a
// bound, empty block. Keep that block and the physical ledger per GL device.
const devices = new WeakMap<WebGLRenderer, LocalLightBuffers>();

export class LocalLightBuffers {
  private empty?: UniformsGroup;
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
            bytes: floats * Float32Array.BYTES_PER_ELEMENT,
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

  use(group?: UniformsGroup) {
    group ??= this.empty ??= block(new Float32Array(floats));
    if (!this.groups.has(group)) {
      this.track(group);
      group.addEventListener("dispose", this.release);
    }
    return group;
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
  local?: LocalLightsGL,
) {
  if (material.defines?.TK_SURFACE_PASS) return;
  const group = LocalLightBuffers.for(renderer).use(local?.group);
  const groups = (material.uniformsGroups ??= []);
  if (groups[0] === group) return;
  const i = groups.findIndex((value) => value.name === blockName);
  if (i === -1) groups.push(group);
  else groups[i] = group;
}

/** The view has already admitted these lights. Keep Three's ordering within each kind. */
export class LocalLightsGL {
  readonly entries: (PointLight | SpotLight)[] = [];
  readonly data = new Float32Array(floats);
  readonly group = block(this.data);
  private readonly masks: number[] = [];
  nativeLayers = 0;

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
    fog.toArray(this.data, viewOffset);
    range.toArray(this.data, viewOffset + 4);
    fogColor.toArray(this.data, viewOffset + 8);
    clear.toArray(this.data, viewOffset + 12);
    // Only the yaw changes. The two varying matrix entries reconstruct
    // the same rotation in the shader without a second CPU transform.
    this.data[viewOffset + 16] = skyRotation.elements[0];
    this.data[viewOffset + 17] = skyRotation.elements[2];
    this.data[viewOffset + 18] = skyMip;
    this.data[viewOffset + 19] = intensity;
  }

  bind(camera: Camera) {
    const { data } = this;
    data[0] = data[1] = 0;
    if (this.nativeLayers & camera.layers.mask) return;
    if (camera.matrixAutoUpdate) camera.updateWorldMatrix(true, false);
    let points = 0;
    let spots = 0;
    for (let i = 0; i < this.entries.length; i++) {
      const light = this.entries[i]!;
      this.masks[i] = light.layers.mask;
      if (
        !light.visible ||
        !light.layers.test(camera.layers) ||
        light.castShadow ||
        (light instanceof SpotLight && light.map)
      )
        continue;
      if (points + spots === capacity) break;
      // Points grow from the front and spots from the back of the same table.
      const row = light instanceof PointLight ? points++ : capacity - 1 - spots++;
      const start = 4 + row * 16;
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
        data[start + 11] = Math.cos(light.angle);
        data[start + 12] = Math.cos(light.angle * (1 - light.penumbra));
      }
      // Only the actual shadow maps belong to Three's per-light shader layout.
      light.layers.disableAll();
    }
    data[0] = points;
    data[1] = spots;
  }

  restore() {
    for (let i = 0; i < this.masks.length; i++) this.entries[i]!.layers.mask = this.masks[i]!;
    this.masks.length = 0;
  }
}

// Keep Three's light structs and attenuation functions even when the number of
// shadow lights is zero. Only the native uniform arrays require a positive size.
const parameters = ShaderChunk.lights_pars_begin
  .replace("#if NUM_POINT_LIGHTS > 0", "#if 1")
  .replace("#if NUM_SPOT_LIGHTS > 0", "#if 1")
  .replace(
    "uniform PointLight pointLights[ NUM_POINT_LIGHTS ];",
    "#if NUM_POINT_LIGHTS > 0\n$&\n#endif",
  )
  .replace(
    "uniform SpotLight spotLights[ NUM_SPOT_LIGHTS ];",
    "#if NUM_SPOT_LIGHTS > 0\n$&\n#endif",
  );

const declarations = `precision highp float;
#ifndef TK_SURFACE_PASS
#define TK_LOCAL_BLOCK
layout(std140) uniform TkLocalLights {
  highp vec4 tkLocalCounts;
  highp vec4 tkLocalData[${capacity * 4}];
  highp vec4 tkLocalView[5];
};
#endif
`;

function loop(kind: "point" | "spot") {
  const point = kind === "point";
  return `
#ifdef RE_Direct
  for (int n = 0; n < int(tkLocalCounts.${point ? "x" : "y"}); ++n) {
    int row = 4 * (${point ? "n" : capacity + " - 1 - n"});
    vec4 origin = tkLocalData[row];
    vec3 delta = origin.xyz - geometryPosition;
    if (origin.w > 0.0 && dot(delta,delta) > origin.w * origin.w) continue;
    vec4 emitted = tkLocalData[row + 1];
    ${
      point
        ? "getPointLightInfo(PointLight(origin.xyz, emitted.rgb, origin.w, emitted.w), geometryPosition, directLight);"
        : `vec4 cone = tkLocalData[row + 2];
    getSpotLightInfo(SpotLight(origin.xyz, cone.xyz, emitted.rgb, origin.w, emitted.w, cone.w, tkLocalData[row + 3].x), geometryPosition, directLight);`
    }
    if (directLight.visible)
      RE_Direct(directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight);
  }
#endif
`;
}

const points = loop("point");
const spots = loop("spot");

export function localLightingGL(fragment: string) {
  // Direct-light multi-scattering compensation also applies to a data-only view.
  return (
    declarations +
    fragment
      .replace("#include <lights_pars_begin>", parameters)
      .replace("NUM_POINT_LIGHTS > 0 || NUM_SPOT_LIGHTS > 0", "1")
      .replace("#if ( NUM_SPOT_LIGHTS > 0 ) && defined( RE_Direct )", points + "\n$&")
      .replace("#if ( NUM_SUN_LIGHTS > 0 ) && defined( RE_Direct )", spots + "\n$&")
  );
}
