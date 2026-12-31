import type { Material } from "three";
import type { LandscapeInputs } from "./landscape";

const wind = `
uniform vec4 tkWind, tkMotion, tkPinFade;
uniform vec3 tkEye;
uniform vec2 tkBendOrigin;
uniform highp sampler2D tkBend;
vec3 tkFoliageOffset(vec3 world, float localY, vec2 atlas) {
  if (tkPinFade.x >= 0.0 && all(lessThanEqual(abs(atlas - tkPinFade.xy), vec2(0.000031)))) return vec3(0.0);
  float h = max(localY - tkMotion.x, 0.0);
  float weight = min(h * tkMotion.y, 1.0);
  if (weight <= 0.0) return vec3(0.0);
  float phase = dot(world.xz, vec2(0.53, 0.37)) - tkWind.w * 1.71;
  float flutter = dot(world, vec3(2.37, 1.43, -1.81)) - tkWind.w * 3.67;
  float gust = clamp(tkWind.z * 0.25, 0.0, 1.0) * (0.56 + 0.31 * sin(phase) + 0.13 * sin(flutter));
  vec2 st = (world.xz - tkBendOrigin) / 48.0;
  vec2 push = vec2(0.0);
  if (all(greaterThan(st, vec2(0.0))) && all(lessThan(st, vec2(1.0))))
    push = (textureLod(tkBend, st, 0.0).rg * 255.0 - 128.0) / 127.0;
  vec2 lean = (tkWind.xy * (tkMotion.z * gust) + push * tkMotion.w) * (weight * weight);
  vec2 dxz = lean * min(1.0, 0.94 * h * inversesqrt(max(dot(lean, lean), 1e-12)));
  float drop = h - sqrt(max(h * h - dot(dxz, dxz), 0.0));
  float fade = tkPinFade.w > tkPinFade.z ? smoothstep(tkPinFade.z, tkPinFade.w, distance(world, tkEye)) : 0.0;
  return vec3(dxz.x, -mix(drop, min(h, 1.0 / tkMotion.y), fade), dxz.y);
}
`;

const coverage = `precision highp float;
uniform vec3 tkLodCoverage;
uniform float tkLodHeight;
bool tkDetailVisible(vec2 pixel, float coverage) {
  uvec2 p = uvec2(floor(pixel));
  uint i = (p.x ^ p.y) & 7u;
  uint j = p.y & 7u;
  uint rank = ((i & 1u) << 5u) | ((j & 1u) << 4u) | ((i & 2u) << 2u) |
    ((j & 2u) << 1u) | ((i & 4u) >> 1u) | ((j & 4u) >> 2u);
  return (float(rank) + 0.5 < abs(coverage) * 64.0) == (coverage > 0.0);
}
`;

/** Work in the original local basis so Three's camera, depth and shadow chunks see the same tip. */
export function installLandscapeGL(material: Material, inputs: LandscapeInputs, shadow = false) {
  const { foliage } = inputs;
  const detail = shadow ? (inputs.caster ?? inputs.detail) : inputs.detail;
  const compile = material.onBeforeCompile;
  const key =
    material.customProgramCacheKey() + "/landscape/" + (foliage?.heights ?? "-") + "/" + !!detail;
  material.customProgramCacheKey = () => key;
  material.onBeforeCompile = function (stage, renderer) {
    compile.call(this, stage, renderer);
    if (foliage) {
      Object.assign(stage.uniforms, {
        tkWind: { value: foliage.wind },
        tkMotion: { value: foliage.motion },
        tkPinFade: { value: foliage.mask },
        tkEye: { value: foliage.eye },
        tkBendOrigin: { value: foliage.origin },
        tkBend: { value: foliage.field },
      });
      const height = foliage.heights ? "_takten_foliage + tkMotion.x" : "position.y";
      stage.vertexShader =
        (foliage.heights ? "attribute float _takten_foliage;\n" : "") +
        wind +
        stage.vertexShader.replace(
          "#include <project_vertex>",
          `
          mat4 tkPlant = modelMatrix;
          #ifdef USE_INSTANCING
            tkPlant *= instanceMatrix;
          #endif
          vec2 tkAtlas = uv;
          #ifdef USE_MAP
            tkAtlas = vMapUv;
          #endif
          vec3 tkPlantPoint = (tkPlant * vec4(transformed, 1.0)).xyz;
          vec3 tkOffset = tkFoliageOffset(tkPlantPoint, ${height}, tkAtlas);
          if (determinant(mat3(tkPlant)) != 0.0) transformed += inverse(mat3(tkPlant)) * tkOffset;
          #include <project_vertex>`,
        );
    }
    if (detail) {
      stage.uniforms.tkLodCoverage = { value: detail };
      // Match WebGPU's top-left pixel origin on each target, including 1px picks and shadows.
      stage.uniforms.tkLodHeight = {
        get value() {
          return renderer.getRenderTarget()?.height ?? renderer.domElement.height;
        },
      };
      stage.fragmentShader =
        coverage +
        stage.fragmentShader.replace(
          "void main() {",
          `void main() {
          vec2 tkPixel = vec2(gl_FragCoord.x, tkLodHeight - gl_FragCoord.y);
          if (!tkDetailVisible(tkPixel + tkLodCoverage.yz, tkLodCoverage.x)) discard;`,
        );
    }
  };
}
