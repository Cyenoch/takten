import { weatherSurfaceRows, weatherSurfaceSize } from "@takten/graphics3d";
import { DynamicDrawUsage, type Material, Uniform, UniformsGroup } from "three";

const block = "TkWeather";
const declarations = `precision highp float;
layout(std140) uniform ${block} {
  highp vec4 tkClimate[${weatherSurfaceRows}];
};

// Keep the sample and receiver response in step with weatherSurfaceWGSL.
vec4 tkWeather(vec3 point, float up, float rough, float metal) {
  vec4 grid = tkClimate[0];
  vec4 weather = tkClimate[1];
  vec2 offset = (point.xz - grid.xy) * grid.z;
  vec2 outside = abs(offset - vec2(29.5));
  float edge = 1.0 - smoothstep(27.0, 30.0, max(outside.x, outside.y));
  if (edge <= 0.0) return vec4(1.0, rough, metal, 0.0);
  vec2 center = floor(offset + 0.5);
  ivec2 coord = ivec2(clamp(center, vec2(0.0), vec2(${weatherSurfaceSize - 1}.0)));
  int id = coord.x + ${weatherSurfaceSize} * coord.y;
  float cell = tkClimate[2 + id / 4][id % 4];
  highp uint data = uint(abs(cell));
  float height = (float(data >> 8u) - 32768.0) / 128.0 + grid.w;
  if (cell < 0.0 && point.y + 0.005 < height) return vec4(1.0, rough, metal, 0.0);
  float porosity = float(data & 15u) / 15.0;
  float relief = float((data >> 4u) & 15u) / 15.0;
  float low = relief * (1.0 - smoothstep(0.01, 0.065, abs(point.y - height)));
  float excess = clamp((weather.x - 0.48 - 0.28 * porosity) / 0.24, 0.0, 1.0);
  float pond = low * excess * smoothstep(0.85, 0.98, up) * edge;
  float wet = weather.x * edge * (1.0 - metal) * smoothstep(-0.5, 0.45, up);
  float snow = weather.y * edge * smoothstep(0.55, 0.8, up);
  float film = mix(rough, min(rough, 0.26), wet);
  float gloss = mix(film, 0.065, pond);
  if (pond * weather.z > 0.0) {
    float phase = fract(weather.w * 1.5 + dot(center + grid.xy * grid.z, vec2(0.382, 0.718)));
    float radius = length(offset - center);
    gloss += pond * weather.z * 0.27 * (1.0 - phase) * (1.0 - smoothstep(0.018, 0.095, abs(radius - phase * 0.42)));
  }
  return vec4(1.0 - 0.3 * wet - 0.20 * pond, mix(gloss, 0.84, snow), metal * (1.0 - snow), snow);
}
`;

export function weatherBlockGL(table: Float32Array) {
  return new UniformsGroup().setName(block).setUsage(DynamicDrawUsage).add(new Uniform(table));
}

export function installWeatherGL(
  material: Material & { uniformsGroups?: UniformsGroup[] },
  group: UniformsGroup,
) {
  material.uniformsGroups = [...(material.uniformsGroups ?? []), group];
  const compile = material.onBeforeCompile;
  const key = material.customProgramCacheKey();
  material.customProgramCacheKey = () => key + "/weather";
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    if (shader.defines?.TK_SURFACE_PASS) return;
    const anchor = "#include <lights_physical_fragment>";
    shader.fragmentShader =
      declarations +
      shader.fragmentShader.replace(
        anchor,
        `
      mat3 tkToWorld = transpose(mat3(viewMatrix));
      vec3 tkWeatherPoint = cameraPosition - tkToWorld * vViewPosition;
      vec4 tkResponse = tkWeather(tkWeatherPoint, (tkToWorld * nonPerturbedNormal).y, roughnessFactor, metalnessFactor);
      diffuseColor.rgb = mix(diffuseColor.rgb * tkResponse.x, vec3(0.76, 0.84, 0.91), tkResponse.w);
      roughnessFactor = tkResponse.y;
      metalnessFactor = tkResponse.z;
      ${anchor}`,
      );
  };
}
