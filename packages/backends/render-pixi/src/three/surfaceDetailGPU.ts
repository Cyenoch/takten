import { DataTexture, type MeshBasicMaterial, type MeshStandardMaterial } from "three";
import {
  ArrayElementNode,
  MeshStandardNodeMaterial,
  type MeshBasicNodeMaterial,
  type Node,
} from "three/webgpu";
import {
  cameraViewMatrix,
  context,
  float,
  Fn,
  int,
  lightTargetDirection,
  mat3,
  materialColor,
  negateOnBackSide,
  normalViewGeometry,
  positionLocal,
  positionView,
  positionViewDirection,
  positionWorld,
  reference,
  textureMatrix,
  uniform,
  uniformTexture,
  uv,
  vec3,
  vec4,
  wgslFn,
  cameraProjectionMatrixInverse,
  cameraWorldMatrix,
  diffuseColor,
  getViewPosition,
  isBackgroundDepth,
  materialNormal,
  materialOpacity,
  materialRoughness,
  mix,
  screenCoordinate,
  screenUV,
  textureLoad,
} from "three/tsl";
import { detailShader } from "./detailShader";
import type { Deblock } from "./deblock";
import type { DetailView } from "./surfaceDetail";
import { fallbackDepthTexture } from "./depth";

const terrainLayout = new DataTexture(null, 1, 1);
const groundNormal = wgslFn<Record<string, Node>>(`
fn tkGroundNormal(encoded:vec2f)->vec3f {
  let f = encoded * 2.0 - 1.0;
  let z = 1.0 - abs(f.x) - abs(f.y);
  let correction = select(vec2f(-1), vec2f(1), f >= vec2f(0)) * max(-z, 0.0);
  return normalize(vec3f(f - correction, z));
}`);

export function installDetailGPU(
  material: MeshBasicNodeMaterial | MeshStandardNodeMaterial,
  finish: DetailView,
  deblock?: Deblock,
) {
  const { code, maps, vectors, sampling, filter } = detailShader(
    false,
    material as unknown as MeshBasicMaterial | MeshStandardMaterial,
    finish,
    deblock,
  );
  const { sun } = finish;
  const lit = material instanceof MeshStandardNodeMaterial;
  const coord = uv(sampling?.channel ?? 0);
  const inputs: Record<string, Node> = {
    uv: sampling ? textureMatrix(sampling).mul(vec3(coord, 1)).xy : coord,
    point: positionView,
    geometric: lit ? negateOnBackSide(normalViewGeometry) : vec3(0, 0, 1),
    eye: positionViewDirection,
    sun: sun ? lightTargetDirection(sun) : vec3(0),
    view: mat3(cameraViewMatrix),
    world: positionWorld,
    local: positionLocal,
  };
  if (filter) inputs.pixel = screenCoordinate.x;
  for (const [name, vector] of Object.entries(vectors)) inputs[name] = uniform(vector);
  const textures = Object.entries(maps).map(([name, image]) => {
    const node = uniformTexture(image);
    inputs[name] = inputs[name + "Sampler"] = node;
    return node;
  });
  const entry = wgslFn<Record<string, Node>>(code);
  const result = Fn((builder) => {
    for (const image of textures) builder.addSamplerNode(image);
    return entry(inputs) as Node<"mat4">;
  })().toVar();
  const base = new ArrayElementNode<"vec4">(result, int(0));
  const normal = new ArrayElementNode<"vec4">(result, int(1));
  const factors = new ArrayElementNode<"vec4">(result, int(2));
  const source = (material.colorNode ?? materialColor) as Node<"vec4">;
  if (maps.paint) {
    const alpha =
      material.transparent || material.alphaTest || material.alphaHash ? source.a : base.a;
    material.colorNode = vec4(base.rgb.mul(reference("color", "color", material)), alpha);
  } else material.colorNode = source.mul(base);
  if (!lit) return;
  if (maps.rough || finish.terrain)
    material.roughnessNode = reference("roughness", "float", material).mul(factors.x);
  if (maps.metal) material.metalnessNode = reference("metalness", "float", material).mul(factors.y);
  if (maps.occlusion || finish.terrain)
    material.aoNode = maps.occlusion
      ? float(1).sub(factors.z.oneMinus().mul(reference("aoMapIntensity", "float", material)))
      : factors.z;
  if (maps.normals || maps.detailNormalMap || finish.terrain) material.normalNode = normal.xyz;
  const { contact } = finish;
  if (contact) {
    const depth = textureLoad(fallbackDepthTexture(material), screenCoordinate).onObjectUpdate(
      () => contact.target?.depthTexture ?? undefined,
    ).r;
    // Both attachments start with the same layout, but must retain independent bindings.
    const packed = textureLoad(uniformTexture(terrainLayout), screenCoordinate).onObjectUpdate(
      () => contact.target?.texture,
    );
    const paint = textureLoad(uniformTexture(terrainLayout), screenCoordinate).onObjectUpdate(
      () => contact.target?.textures[1],
    );
    const background = isBackgroundDepth(depth);
    const terrain = getViewPosition(
      screenUV,
      background.select(0.5, depth),
      cameraProjectionMatrixInverse,
    );
    const gap = cameraWorldMatrix.mul(vec4(positionView.sub(terrain), 0)).y.abs();
    const weight = background.select(0, gap.smoothstep(0, uniform(finish.settings).w).oneMinus());
    const surfaceNormal = groundNormal({ encoded: packed.xy }) as Node<"vec3">;
    const baseNormal = (material.normalNode ?? materialNormal) as Node<"vec3">;
    material.normalNode = mix(baseNormal, surfaceNormal, weight).normalize();
    material.roughnessNode = mix(
      (material.roughnessNode ?? materialRoughness) as Node<"float">,
      packed.z,
      weight,
    );
    const opacity = material.opacityNode ?? materialOpacity;
    material.opacityNode = Fn(() => {
      diffuseColor.rgb.assign(mix(diffuseColor.rgb, paint.rgb, weight));
      return opacity;
    })();
  }
  if (sun) {
    const relief = { tkParallax: { sun, visibility: normal.w } };
    material.contextNode = material.contextNode
      ? context(material.contextNode, relief)
      : context(relief);
  }
}
