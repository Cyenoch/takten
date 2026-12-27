import type { DirectionalLight } from "three";
import type { MeshStandardNodeMaterial, Node } from "three/webgpu";
import {
  positionView,
  positionWorld,
  renderGroup,
  uniform,
  uniformTexture,
  wgslFn,
} from "three/tsl";
import type { BakedShadow } from "./bakedShadow";

const bakedLoss = wgslFn<Record<string, Node>>(`
fn tkBakedLoss(field:texture_2d_array<f32>,world:vec3f,depth:f32,project:vec4f,live:vec3f)->f32 {
  var weight = live.z;
  if (live.y > live.x) {
    weight *= 1.0 - smoothstep(live.x, live.y, depth);
  }
  if (weight >= 1.0) { return 0.0; }
  let q = (world.xz - world.y * project.xy) / project.z;
  let page = floor(q / 30.0);
  let size = textureDimensions(field, 0);
  let address = page + vec2f(size / 2u);
  if (any(address < vec2f(0)) || any(address >= vec2f(size))) { return 0.0; }
  let tile = vec3u(round(textureLoad(field, vec2i(address), 0, 0).rgb * 255.0));
  if (tile.z == 0u || tile.z >= textureNumLayers(field) || any(tile.xy >= size / vec2u(16,32))) { return 0.0; }
  let tex = q - page * 30.0 + 0.5;
  let i = vec2i(floor(tex));
  let origin = vec2i(tile.xy) * vec2i(16,32) + vec2i(0,i.y);
  let receiver = world.y + max(2.0 * project.w, 0.75 * project.z);
  let a = tkBakedRow(field, origin, i.x, i32(tile.z), receiver, project.w);
  let b = tkBakedRow(field, origin + vec2i(0,1), i.x, i32(tile.z), receiver, project.w);
  let pair = mix(a, b, fract(tex.y));
  return (1.0 - weight) * mix(pair.x, pair.y, fract(tex.x));
}

fn tkBakedRow(field:texture_2d_array<f32>,tile:vec2i,x:i32,layer:i32,receiver:f32,unit:f32)->vec2f {
  let a = textureLoad(field, tile + vec2i(x >> 1u, 0), layer, 0);
  let b = textureLoad(field, tile + vec2i((x + 1) >> 1u, 0), layer, 0);
  let bytes = round(select(a, vec4f(a.ba,b.rg), (x & 1) != 0) * 255.0);
  let code = bytes.xz + bytes.yw * 256.0;
  let heights = (code - 32768.0) * unit;
  return select(vec2f(0), vec2f(1), (code > vec2f(0)) & (heights > vec2f(receiver)));
}
`);

function uniforms(bake: BakedShadow) {
  return {
    // Three r188 shares render-group uniforms by ID. Sampled textures have a
    // texture node instead, so keep the texture in its default binding group.
    field: uniformTexture(bake.texture).onRenderUpdate(() => bake.texture),
    project: uniform(bake.projection).setGroup(renderGroup),
    live: uniform(bake.live).setGroup(renderGroup),
  };
}

const bindings = new WeakMap<BakedShadow, ReturnType<typeof uniforms>>();

export function installBakedShadowGPU(material: MeshStandardNodeMaterial, bake: BakedShadow) {
  const { light } = bake;
  let inputs = bindings.get(bake);
  if (!inputs) {
    inputs = uniforms(bake);
    bindings.set(bake, inputs);
  }
  const { field, project, live } = inputs;
  const key = material.customProgramCacheKey;
  material.customProgramCacheKey = () => key.call(material) + "/bakedSun/" + light.id;
  const setup = material.setupLightingModel;
  material.setupLightingModel = () => {
    const model = setup.call(material);
    const direct = model.direct;
    model.direct = (input, builder) => {
      // r188 AnalyticLightNode retains the unshadowed input when setting up its live shadow.
      const node = input.lightNode as { light?: DirectionalLight; baseColorNode?: Node<"vec3"> };
      if (node.light === light) {
        const loss = bakedLoss({
          field,
          world: positionWorld,
          depth: positionView.z.negate(),
          project,
          live,
        }) as Node<"float">;
        const color = input.lightColor as Node<"vec3">;
        const { shadow, shadowLight } = builder.context as {
          shadow?: Node<"float">;
          shadowLight?: DirectionalLight;
        };
        const base = node.baseColorNode ?? color;
        const incident = shadow && shadowLight === light ? base.mul(shadow) : base;
        // Keep the live PCF term and replace just the (1 - liveWeight) remainder.
        input = { ...input, lightColor: color.sub(incident.mul(loss)).max(0) };
      }
      direct.call(model, input, builder);
    };
    return model;
  };
}
