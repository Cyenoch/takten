import { DynamicDrawUsage, type Material, Uniform, UniformsGroup } from "three";
import { indoorRows, maxPixelRadius, roomRows, surfaceOffset } from "./indoor";

const block = "TkIndoorSky";
const declarations = `precision highp float;
layout(std140) uniform ${block} {
  highp vec4 tkRooms[${indoorRows}];
};

vec2 tkSkyVisibility(vec4 point) {
  vec2 visibility = vec2(1.0);
  for (int room = 0; room < int(tkRooms[0].x); ++room) {
    int base = 1 + room * ${roomRows};
    vec3 p = vec3(dot(tkRooms[base], point), dot(tkRooms[base + 1], point),
                  dot(tkRooms[base + 2], point));
    vec4 box = tkRooms[base + 3];
    // A covered sample at a wall joint can be inside while its pixel centre lies outside.
    vec3 edge = min(fwidth(p) * 0.5, vec3(${maxPixelRadius}));
    if (any(greaterThan(abs(p), box.xyz + edge))) continue;

    vec3 openings = tkRooms[base + 4].xyz;
    float nearest = 1.0;
    for (int i = int(openings.x); i < int(openings.y); i += 2) {
      vec4 center = tkRooms[i];
      vec3 delta = max(abs(p - center.xyz) - tkRooms[i + 1].xyz, 0.0) * center.w;
      nearest = min(nearest, dot(delta, delta));
    }
    visibility = min(visibility, mix(vec2(1.0), vec2(box.w, openings.z), smoothstep(0.0, 1.0, sqrt(nearest))));
  }
  return visibility;
}
`;

export function indoorBlockGL(table: Float32Array) {
  return new UniformsGroup().setName(block).setUsage(DynamicDrawUsage).add(new Uniform(table));
}

export function installIndoorGL(
  material: Material & { uniformsGroups?: UniformsGroup[] },
  group: UniformsGroup,
  weather: boolean,
) {
  // Three r188 binds uniformsGroups on built-in materials as well as ShaderMaterial.
  material.uniformsGroups = [...(material.uniformsGroups ?? []), group];
  const compile = material.onBeforeCompile;
  const key = material.customProgramCacheKey();
  material.customProgramCacheKey = () => key + "/indoor";
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    if (shader.defines?.TK_SURFACE_PASS && (!weather || shader.defines.TK_COVERAGE_ONLY)) return;
    shader.fragmentShader =
      declarations +
      shader.fragmentShader
        .replace(
          "#include <emissivemap_fragment>",
          `$&
         vec2 tkIndoorVisibility = tkSkyVisibility(vec4(-vViewPosition + nonPerturbedNormal * ${surfaceOffset}, 1.0));`,
        )
        .replace(
          "#include <lights_fragment_end>",
          `irradiance *= tkIndoorVisibility.x;
       #ifdef USE_LIGHTMAP
         irradiance += lightMapIrradiance * (1.0 - tkIndoorVisibility.x);
       #endif
       radiance *= tkIndoorVisibility.x;
       clearcoatRadiance *= tkIndoorVisibility.x;
       #include <lights_fragment_end>`,
        );
  };
}
