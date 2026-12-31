import { DirectionalLight, type Material, type Matrix4, type Scene, ShaderChunk } from "three";
import type { BakedShadow } from "./bakedShadow";

// r188 partitions the visible lights by shadow casting before it uploads them.
// Shadow matrices retain identity. The unshadowed partition keeps the order of
// the camera's visible light traversal, independently of the sorted draw lists.
export function lightSlot(
  scene: Scene,
  bake: Pick<BakedShadow, "light" | "camera">,
  matrices: Matrix4[],
  count: number,
) {
  if (bake.light.castShadow) return matrices.indexOf(bake.light.shadow.matrix);
  if (count === matrices.length + 1) return matrices.length;
  let index = matrices.length;
  let found = false;
  scene.traverseVisible((object) => {
    if (object === bake.light) found = true;
    else if (
      !found &&
      object instanceof DirectionalLight &&
      !object.castShadow &&
      object.layers.test(bake.camera.layers)
    )
      index++;
  });
  return found ? index : -1;
}

const declarations = `precision highp float;
uniform highp sampler2DArray tkBakedMap;
uniform highp int tkBakedSlot;
uniform vec4 tkBakedProjection;
uniform vec3 tkBakedLive;

vec2 tkBakedRow(ivec3 tile, int x, float receiver) {
  vec4 a = texelFetch(tkBakedMap, tile + ivec3(x >> 1, 0, 0), 0);
  vec4 b = texelFetch(tkBakedMap, tile + ivec3((x + 1) >> 1, 0, 0), 0);
  vec4 bytes = round(((x & 1) == 0 ? a : vec4(a.ba, b.rg)) * 255.0);
  vec2 code = bytes.xz + bytes.yw * 256.0;
  vec2 heights = (code - 32768.0) * tkBakedProjection.w;
  return step(vec2(0.5), code) * vec2(greaterThan(heights, vec2(receiver)));
}

float tkBakedLoss(vec3 position) {
  float weight = tkBakedLive.z;
  if (tkBakedLive.y > tkBakedLive.x)
    weight *= 1.0 - smoothstep(tkBakedLive.x, tkBakedLive.y, -position.z);
  if (weight >= 1.0) return 0.0;
  vec3 world = cameraPosition + position * mat3(viewMatrix);
  vec2 q = (world.xz - world.y * tkBakedProjection.xy) / tkBakedProjection.z;
  vec2 page = floor(q / 30.0);
  ivec3 size = textureSize(tkBakedMap, 0);
  vec2 address = page + vec2(size.xy / 2);
  if (any(lessThan(address, vec2(0))) || any(greaterThanEqual(address, vec2(size.xy)))) return 0.0;
  ivec3 tile = ivec3(round(texelFetch(tkBakedMap, ivec3(ivec2(address), 0), 0).rgb * 255.0));
  if (tile.z == 0 || any(greaterThanEqual(tile, size / ivec3(16,32,1)))) return 0.0;
  vec2 tex = q - page * 30.0 + 0.5;
  ivec2 i = ivec2(floor(tex));
  tile.xy *= ivec2(16,32);
  tile.y += i.y;
  float receiver = world.y + max(2.0 * tkBakedProjection.w, 0.75 * tkBakedProjection.z);
  vec2 a = tkBakedRow(tile, i.x, receiver);
  vec2 b = tkBakedRow(tile + ivec3(0,1,0), i.x, receiver);
  vec2 pair = mix(a, b, fract(tex.y));
  return (1.0 - weight) * mix(pair.x, pair.y, fract(tex.x));
}
`;

// Three and the cascade hook already return 1 - w + w * PCF. Replace only
// the unshadowed remainder with (1 - w) * baked, keeping contact independent.
export function installBakedShadowGL(material: Material, bake: BakedShadow, scene: Scene) {
  const compile = material.onBeforeCompile;
  const key = material.customProgramCacheKey();
  material.customProgramCacheKey = () => key + "/bakedSun";
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    const lights = shader.uniforms.directionalLights!;
    const matrices = shader.uniforms.directionalShadowMatrix!;
    shader.uniforms.tkBakedSlot = {
      get value() {
        return (bake.slot ??= lightSlot(scene, bake, matrices.value, lights.value.length));
      },
    };
    shader.uniforms.tkBakedMap = {
      get value() {
        return bake.texture;
      },
    };
    shader.uniforms.tkBakedProjection = { value: bake.projection };
    shader.uniforms.tkBakedLive = { value: bake.live };
    const fragment = shader.fragmentShader.replace(
      "#include <lights_fragment_begin>",
      ShaderChunk.lights_fragment_begin,
    );
    // The atlas can change the shadow predicate, and contact visibility may already
    // attenuate this light. Capture only the final factor in the directional block.
    const combined = fragment.replace(
      /(#if [^\n]*UNROLLED_LOOP_INDEX < NUM_DIR_LIGHT_SHADOWS\b[^#]*?)directLight\.color \*= ([^;]+;)\s*#endif/,
      `{
        float tkLive = 1.0;
        $1tkLive = $2
        #endif
        if (receiveShadow && tkBakedSlot == UNROLLED_LOOP_INDEX)
          tkLive = max(0.0, tkLive - tkBakedLoss(geometryPosition));
        directLight.color *= tkLive;
      }`,
    );
    if (combined === fragment)
      throw new Error(
        "Baked directional shadow requires a directional shadow block in " + material.type,
      );
    shader.fragmentShader = declarations + combined;
  };
}
