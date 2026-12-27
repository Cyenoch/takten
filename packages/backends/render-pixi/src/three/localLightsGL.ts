import { spatialLightLimits } from "@takten/render";
import { PointLight, ShaderChunk, SpotLight, Vector2, Vector3, type Camera } from "three";

const capacity = spatialLightLimits.high.lights;
const vector = new Vector3();

/** The view has already admitted these lights. Keep Three's ordering within each kind. */
export class LocalLightsGL {
  readonly entries: (PointLight | SpotLight)[] = [];
  readonly counts = new Vector2();
  readonly data = new Float32Array(capacity * 16);
  private readonly masks: number[] = [];

  bind(camera: Camera) {
    const { data, counts } = this;
    counts.set(0, 0);
    for (let i = 0; i < this.entries.length; i++) {
      const light = this.entries[i]!;
      this.masks[i] = light.layers.mask;
      if (!light.visible || !light.layers.test(camera.layers)) continue;
      // Points grow from the front and spots from the back of the same table.
      const row = light instanceof PointLight ? counts.x++ : capacity - 1 - counts.y++;
      const start = row * 16;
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
uniform highp ivec2 tkLocalCounts;
uniform highp vec4 tkLocalData[${capacity * 4}];
`;

function loop(kind: "point" | "spot") {
  const point = kind === "point";
  return `
#ifdef RE_Direct
  for (int n = 0; n < tkLocalCounts.${point ? "x" : "y"}; ++n) {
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
