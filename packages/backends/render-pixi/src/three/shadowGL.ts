import {
  Matrix4,
  ShaderChunk,
  Vector4,
  type Material,
  type WebGLProgramParametersWithUniforms,
} from "three";
import type { CascadedShadow } from "./cascades";
import type { ShadowCache } from "./casterCache";
import { shadowSamples } from "./shadowAtlas";
import { shadowFilterGL } from "./shadowFilter";

const projections = `
#if defined(USE_SHADOWMAP) && NUM_DIR_LIGHT_SHADOWS > 0
struct TkSun {
  vec4 bounds[4];
  vec4 depth[4];
  vec2 filterSize;
  vec2 fade;
  mat4 matrices[4];
  vec4 slices[4];
};
uniform TkSun tkShadowTiles[NUM_DIR_LIGHT_SHADOWS];
float tkSun(int slot, DirectionalLightShadow light, vec4 coord, vec3 viewPoint, vec3 n, vec3 sun) {
  vec2 fade = tkShadowTiles[slot].fade;
  float distance = -viewPoint.z;
  float strength = light.shadowIntensity;
  if (fade.y > fade.x) strength *= 1.0 - smoothstep(fade.x, fade.y, distance);
  vec2 radii = tkShadowTiles[slot].filterSize;
  if (tkShadowTiles[slot].slices[0].y == 0.0) {
    vec3 p = coord.xyz / coord.w;
    return mix(1.0, tkAtlasPCF(p, tkReceiverPlane(p), light.shadowBias,
      tkShadowTiles[slot].bounds[0], tkShadowTiles[slot].depth[0], radii, false), strength);
  }
  vec3 world = cameraPosition + viewPoint * mat3(viewMatrix);
  float cosine = dot(n, sun);
  vec3 offset = (n * mat3(viewMatrix)) * sqrt(max(0.0, 1.0 - cosine * cosine));
  float visibility = 1.0;
  for (int j = 3; j >= 0; --j) {
    vec4 slice = tkShadowTiles[slot].slices[j];
    vec3 p = (tkShadowTiles[slot].matrices[j] * vec4(world + offset * slice.w, 1.0)).xyz;
    vec2 slope = tkReceiverPlane(p);
    if (distance >= slice.x && distance < slice.y) {
      float lit = tkAtlasPCF(p, slope, light.shadowBias,
        tkShadowTiles[slot].bounds[j], tkShadowTiles[slot].depth[j], radii, false);
      float blend = distance > slice.z ? (distance - slice.z) / (slice.y - slice.z) : 0.0;
      visibility = mix(lit, visibility, blend);
    }
  }
  return mix(1.0, visibility, strength);
}
#endif
#if defined(USE_SHADOWMAP) && NUM_SPOT_LIGHT_SHADOWS > 0
struct TkSpot { vec4 bounds; vec4 depth; vec2 filterSize; };
uniform TkSpot tkSpotTiles[NUM_SPOT_LIGHT_SHADOWS];
float tkSpot(int slot, SpotLightShadow light, vec4 coord) {
  vec3 p = coord.xyz / max(coord.w, 1e-20);
  vec2 slope = tkReceiverPlane(p);
  vec4 depth = tkSpotTiles[slot].depth;
  float lit = coord.w > depth.x && coord.w < depth.y
    ? tkAtlasPCF(p, slope, light.shadowBias, tkSpotTiles[slot].bounds, depth,
      tkSpotTiles[slot].filterSize, true) : depth.w;
  return mix(1.0, lit, light.shadowIntensity);
}
#endif
#if defined(USE_SHADOWMAP) && NUM_POINT_LIGHT_SHADOWS > 0
struct TkPoint { vec4 bounds[6]; vec4 depth; vec2 filterSize; };
uniform TkPoint tkPointTiles[NUM_POINT_LIGHT_SHADOWS];
float tkPoint(int slot, PointLightShadow light, vec3 ray) {
  vec3 a = abs(ray);
  float distance = max(max(a.x, a.y), a.z);
  vec4 depth = tkPointTiles[slot].depth;
  int face;
  vec2 uv;
  if (distance == a.x) {
    face = ray.x >= 0.0 ? 0 : 1;
    uv = vec2(sign(ray.x) * ray.z, ray.y);
  } else if (distance == a.y) {
    face = ray.y >= 0.0 ? 2 : 3;
    uv = vec2(-ray.x, -sign(ray.y) * ray.z);
  } else {
    face = ray.z >= 0.0 ? 4 : 5;
    uv = vec2(-sign(ray.z) * ray.x, ray.y);
  }
  float d = max(distance, depth.x);
  float z = (depth.y - (depth.x * depth.y) / d) / (depth.y - depth.x);
  vec3 p = vec3(0.5 + 0.5 * uv / d, tkDirection > 0.0 ? z : 1.0 - z);
  vec2 slope = tkReceiverPlane(p);
  float lit = distance > depth.x && distance < depth.y
    ? tkAtlasPCF(p, slope, light.shadowBias, tkPointTiles[slot].bounds[face], depth,
      tkPointTiles[slot].filterSize, true) : depth.w;
  return mix(1.0, lit, light.shadowIntensity);
}
#endif
`;

const single = {
  matrices: Array.from({ length: 4 }, () => new Matrix4()),
  slices: Array.from({ length: 4 }, () => new Vector4(0, 0, 0, 0)),
};

export interface ShadowViewGL {
  readonly cascades: ReadonlyMap<Matrix4, CascadedShadow>;
  readonly shadows?: ShadowCache;
}

/** Three assigns uniform slots after onBeforeCompile. Resolve the actual matrices
 * on upload, including when material variants move between cameras. */
export function shadowLightingGL(
  shader: WebGLProgramParametersWithUniforms,
  material: Material,
  view: () => ShadowViewGL,
  pcss: boolean,
) {
  const { uniforms } = shader;
  if (!uniforms.directionalShadowMatrix) return;
  const table = (kind: "sun" | "point" | "spot", matrices: { value: Matrix4[] }) => {
    const slots: object[] = [];
    return {
      get value() {
        const bound = matrices.value;
        for (let i = 0; i < bound.length; i++) {
          const matrix = bound[i]!;
          const sample = shadowSamples.get(matrix);
          if (!sample) continue;
          const slot = (slots[i] ??= {});
          Object.assign(slot, {
            bounds: kind === "spot" ? sample.bounds[0] : sample.bounds,
            depth: kind === "sun" ? sample.depth : sample.depth[0],
            filterSize: sample.filter,
          });
          if (kind === "sun") {
            const { matrices, slices } = view().cascades.get(matrix) ?? single;
            Object.assign(slot, { fade: sample.fade, matrices, slices });
          }
        }
        return slots;
      },
    };
  };
  uniforms.tkShadowTiles = table("sun", uniforms.directionalShadowMatrix);
  uniforms.tkPointTiles = table("point", uniforms.pointShadowMatrix!);
  uniforms.tkSpotTiles = table("spot", uniforms.spotLightMatrix!);
  uniforms.tkShadowTexel = {
    get value() {
      const atlas = view().shadows!.active;
      if (view().shadows!.pcss) atlas.bindProgram(material);
      return 1 / atlas.side;
    },
  };
  // r188 reuses a material's most recent uniforms when an older program is
  // selected again. Keep the same table for shadowed and unshadowed variants.
  uniforms.tkShadowAtlas = {
    get value() {
      return view().shadows!.active.texture;
    },
  };
  // ShadowMaterial uses getShadowMask() outside the direct-light loop. Supply
  // its view-space receiver data for cascade selection and normal offset.
  const mask = shader.fragmentShader.includes("#include <shadowmask_pars_fragment>");
  if (mask) {
    const varyings = "varying vec3 tkMaskView; varying vec3 tkMaskNormal;\n";
    shader.vertexShader =
      varyings +
      shader.vertexShader.replace(
        "#include <project_vertex>",
        "$&\ntkMaskView = mvPosition.xyz; tkMaskNormal = transformedNormal;",
      );
    shader.fragmentShader =
      varyings +
      shader.fragmentShader.replace(
        "#include <shadowmask_pars_fragment>",
        ShaderChunk.shadowmask_pars_fragment,
      );
  }
  const receiver = mask
    ? "tkMaskView, normalize(tkMaskNormal), directionalLights[ i ].direction"
    : "geometryPosition, geometryNormal, directLight.direction";
  shader.fragmentShader = shader.fragmentShader
    .replace(
      "#include <shadowmap_pars_fragment>",
      "#include <shadowmap_pars_fragment>\n" +
        (pcss ? "#define TK_PCSS\n#define tkShadowAtlas tkShadowComparison\n" : "") +
        shadowFilterGL +
        projections,
    )
    .replace(
      /getShadow\( directionalShadowMap\[ i \], (\w+)\.[^;]*?\)/g,
      "tkSun(UNROLLED_LOOP_INDEX, $1, vDirectionalShadowCoord[ i ], " + receiver + ")",
    )
    .replace(
      /getShadow\( spotShadowMap\[ i \], (\w+)\.[^;]*?\)/g,
      "tkSpot(UNROLLED_LOOP_INDEX, $1, vSpotLightCoord[ i ])",
    )
    .replace(
      /getPointShadow\( pointShadowMap\[ i \], (\w+)\.[^;]*?\)/g,
      "tkPoint(UNROLLED_LOOP_INDEX, $1, vPointShadowCoord[ i ].xyz)",
    )
    .replaceAll("( directLight.visible && receiveShadow ) ?", "receiveShadow ?");
}
