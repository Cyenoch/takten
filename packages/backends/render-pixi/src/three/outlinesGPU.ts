import { NoBlending, type Texture } from "three";
import { NodeMaterial, QuadMesh, type Node, type WebGPURenderer } from "three/webgpu";
import { bool, float, screenCoordinate, uniform, uniformTexture, wgslFn } from "three/tsl";
import type { OutlineField, OutlineFlood } from "./outlines";

const nearest = wgslFn<Record<string, Node>>(`
fn tkNearest(pixel:vec2f,field:texture_2d<f32>,jump:f32)->vec4f {
  let size = vec2i(textureDimensions(field));
  let p = vec2i(pixel);
  var best = vec4i(0);
  var bestDistance = 32768;
  var bestRank = 0;
  for (var y=-1; y<=1; y++) {
    for (var x=-1; x<=1; x++) {
      let shift = vec2i(x,y) * i32(jump);
      let q = p + shift;
      if (any(q < vec2i(0)) || any(q >= size)) { continue; }
      let seed = vec4i(round(textureLoad(field,q,0)*255.0));
      let rank = seed.z + seed.w * 256;
      if (rank == 0) { continue; }
      let delta = seed.xy - 127 + shift;
      let d = dot(delta,delta);
      if (d<bestDistance || (d==bestDistance && rank>bestRank)) {
        bestDistance = d;
        bestRank = rank;
        best = vec4i(delta+127,seed.zw);
      }
    }
  }
  return vec4f(best)/255.0;
}`);

export function outlineFloodGPU(renderer: WebGPURenderer, first: Texture): OutlineFlood {
  const field = uniformTexture(first);
  const jump = uniform(1);
  const material = new NodeMaterial();
  material.fragmentNode = nearest({ pixel: screenCoordinate, field, jump });
  material.depthTest = material.depthWrite = false;
  material.blending = NoBlending;
  const quad = new QuadMesh(material);
  return {
    draw(input, step) {
      field.value = input;
      jump.value = step;
      quad.render(renderer);
    },
    dispose() {
      material.dispose();
    },
  };
}

const resolve = wgslFn<Record<string, Node>>(`
fn tkOutline(pixel:vec2f,mapped:vec4f,encoded:vec4f,selected:texture_depth_2d,scene:texture_depth_2d,palette:texture_2d<f32>,reversed:bool)->vec4f {
  let seed = vec4i(round(encoded*255.0));
  let rank = seed.z + seed.w * 256;
  let delta = seed.xy - 127;
  if (rank==0 || all(delta==vec2i(0))) { return mapped; }
  let line = textureLoad(palette,vec2i(0,rank-1),0);
  let coverage = saturate(line.w+1.0-length(vec2f(delta)));
  if (coverage==0.0) { return mapped; }
  let p = vec2i(pixel);
  let q = p+delta;
  let depth = textureLoad(selected,q,0);
  let a = textureLoad(scene,p,0);
  let b = textureLoad(scene,q,0);
  // Matching skin vertices can round differently in the lit and mask pipelines.
  // Keep the foreground test at the destination exact.
  let sourceAhead = select((b < depth), (b > depth), reversed) &&
    abs(bitcast<i32>(b)-bitcast<i32>(depth)) > 8;
  let hidden = select((a < depth), (a > depth), reversed) || sourceAhead;
  let opacity = textureLoad(palette,vec2i(1,rank-1),0).xy;
  return mix(mapped,vec4f(line.rgb,1.0),coverage * select(opacity.x,opacity.y,hidden));
}`);

export function outlineGPU(first: OutlineField, reversed: boolean) {
  const field = uniformTexture(first.seeds);
  const selected = uniformTexture(first.selectedDepth);
  const scene = uniformTexture(first.sceneDepth);
  const palette = uniformTexture(first.palette);
  const encoded = nearest({ pixel: screenCoordinate, field, jump: float(1) });
  return {
    bind(next: OutlineField) {
      field.value = next.seeds;
      selected.value = next.selectedDepth;
      scene.value = next.sceneDepth;
      palette.value = next.palette;
    },
    apply(mapped: Node<"vec4">) {
      return resolve({
        pixel: screenCoordinate,
        mapped,
        encoded,
        selected,
        scene,
        palette,
        reversed: bool(reversed),
      }) as Node<"vec4">;
    },
  };
}
