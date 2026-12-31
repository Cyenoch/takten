import { weatherSurfaceRows, weatherSurfaceSize } from "@takten/graphics3d";
import { DynamicDrawUsage, type Material, Uniform, UniformsGroup } from "three";
import { weatherShader, type WeatherReceiver } from "./weather";

const block = "TkWeather";
const ground = `
layout(std140) uniform ${block} {
  highp vec4 tkClimate[${weatherSurfaceRows}];
};
float tkWeatherCell(vec3 point, vec4 grid) {
  vec2 center = floor((point.xz - grid.xy) * grid.z + 0.5);
  ivec2 coord = ivec2(clamp(center, vec2(0.0), vec2(${weatherSurfaceSize - 1}.0)));
  int id = coord.x + ${weatherSurfaceSize} * coord.y;
  return tkClimate[2 + id / 4][id % 4];
}
`;
const declarations =
  weatherShader("glsl") +
  `
uniform highp vec4 tkWeatherLevels, tkWeatherShape;
uniform highp vec3 tkSnowColor;
uniform highp float tkWeatherMask;
`;

export function weatherBlockGL(table: Float32Array) {
  return new UniformsGroup().setName(block).setUsage(DynamicDrawUsage).add(new Uniform(table));
}

type Receiver = Material & { uniformsGroups?: UniformsGroup[] };
const surfaceBlocks = new WeakMap<Material, UniformsGroup[]>();

/** Built-in material clones omit uniform blocks. A depth-normal pass needs
 * the same weather and shelter inputs as the color pass, but no light data. */
export function bindWeatherBlocksGL(source: Material, surface: Receiver) {
  const groups = surfaceBlocks.get(source);
  if (groups) surface.uniformsGroups = groups;
}

export function installWeatherGL(
  material: Receiver,
  { levels, shape, color, mask }: WeatherReceiver,
  indoor?: UniformsGroup,
  group?: UniformsGroup,
) {
  const groups = [];
  if (indoor) groups.push(indoor);
  if (group) {
    groups.push(group);
    material.uniformsGroups = [...(material.uniformsGroups ?? []), group];
  }
  if (groups.length) surfaceBlocks.set(material, groups);
  const compile = material.onBeforeCompile;
  const key = material.customProgramCacheKey() + "/weather/" + !!group;
  material.customProgramCacheKey = () => key;
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    if (shader.defines?.TK_COVERAGE_ONLY) return;
    shader.uniforms.tkWeatherLevels = { value: levels };
    shader.uniforms.tkWeatherShape = { value: shape };
    shader.uniforms.tkSnowColor = { value: color };
    shader.uniforms.tkWeatherMask = { value: mask };
    const anchor = "#include <lights_physical_fragment>";
    shader.fragmentShader =
      declarations +
      (group ? ground : "") +
      shader.fragmentShader.replace(
        anchor,
        `
      mat3 tkToWorld = transpose(mat3(viewMatrix));
      vec3 tkWeatherPoint = cameraPosition - tkToWorld * vViewPosition;
      mat3 tkResponse = tkWeather(tkWeatherPoint, (tkToWorld * nonPerturbedNormal).y,
        diffuseColor.rgb, roughnessFactor, metalnessFactor,
        tkWeatherMask${indoor ? " * tkIndoorVisibility.y" : ""}, tkWeatherLevels, tkWeatherShape,
        tkSnowColor, ${group ? "tkClimate[0], tkWeatherCell(tkWeatherPoint, tkClimate[0])" : "vec4(0.0), 0.0"});
      diffuseColor.rgb = tkResponse[0];
      roughnessFactor = tkResponse[1].x;
      metalnessFactor = tkResponse[1].y;
      normal = normalize(mix(normal, nonPerturbedNormal, 0.3 * tkResponse[1].z) + mat3(viewMatrix) * tkResponse[2]);
      ${anchor}`,
      );
  };
}
