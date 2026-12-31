import type { CubeTexture } from "three";
import { NodeMaterial, type Node } from "three/webgpu";
import {
  cameraWorldMatrix,
  float,
  normalViewGeometry,
  positionView,
  positionViewDirection,
  positionWorld,
  uniform,
  uniformCubeTexture,
  vec2,
  vec3,
  vec4,
  wgslFn,
} from "three/tsl";
import { parallaxShader, reflectionWeightWGSL } from "./reflectionSampling";
import type { PlaneUniforms } from "./water";
import { sampled, waterOpticsGPU } from "./waterOpticsGPU";

const coverage = wgslFn<Record<string, Node>>(reflectionWeightWGSL);
const project = wgslFn<Record<string, Node>>(parallaxShader("wgsl"));

function cube(inputs: PlaneUniforms, read: () => PlaneUniforms["sky"]) {
  const image = uniformCubeTexture();
  const empty = image.value;
  inputs.textures.push(() => {
    image.value = (read() as CubeTexture | undefined) ?? empty;
  });
  return image;
}

function incoming(
  inputs: PlaneUniforms,
  ray: Node<"vec3">,
  distortion: Node<"vec2">,
  world: Node<"vec3">,
  view: Node<"vec3">,
) {
  const mirror = uniform(inputs.mirror);
  const planar = sampled(inputs, () => inputs.planar);
  const clip = uniform(inputs.mirrorProjection).mul(vec4(world, 1));
  const uv = clip.xy.div(clip.w.max(1e-6)).mul(vec2(0.5, -0.5)).add(0.5).add(distortion);
  const edge = uv.min(uv.oneMinus());
  const inside = edge.x.min(edge.y).greaterThanEqual(0);
  const environment = uniform(inputs.environment);
  const rough = environment.z.mul(float(2).sub(environment.z));
  let exterior: Node<"float"> = float(1);
  let indirect: Node<"vec3"> = vec3(0);
  for (const probe of inputs.probes) {
    const capture = uniform(probe.capture);
    const toLocal = uniform(probe.toLocal);
    const extent = uniform(probe.extent);
    const params = uniform(probe.params);
    const point = capture.mul(vec4(view, 1)).xyz;
    const p = toLocal.mul(point);
    const weight = exterior
      .mul(coverage({ p, extent, kind: params.y }) as Node<"float">)
      .mul(params.x.greaterThan(0).select(1, 0));
    const direction = capture.mul(vec4(ray, 0)).xyz;
    const uvw = project({
      point,
      direction,
      toLocal,
      extent: extent.xyz,
      kind: params.y,
    }) as Node<"vec3">;
    const light = cube(inputs, () => probe.cube)
      .sample(uvw)
      .level(params.z.mul(rough)).rgb;
    indirect = indirect.add(light.mul(params.x).mul(weight));
    exterior = exterior.sub(weight);
  }
  const direction = uniform(inputs.rotation).mul(cameraWorldMatrix.mul(vec4(ray, 0)).xyz);
  const sky = cube(inputs, () => inputs.sky)
    .sample(direction)
    .level(environment.y.mul(rough)).rgb;
  const light = environment.x
    .greaterThan(0)
    .select(sky.mul(environment.x), uniform(inputs.background));
  const fallback = indirect.add(light.mul(exterior));
  return mirror.x
    .greaterThan(0)
    .and(clip.w.greaterThan(0))
    .and(inside)
    .select(vec4(planar.sample(uv).level(mirror.y).rgb, 1), vec4(fallback, 0));
}

export function planeGPU(inputs: PlaneUniforms) {
  const material = new NodeMaterial();
  if (inputs.water) {
    material.name = "Water3D";
    const { point, world, bed, fresnel, hit, ray, distortion } = waterOpticsGPU(material, inputs);
    const reflected = incoming(inputs, ray, distortion, world, point);
    const screen = hit(reflected.a);
    const light = screen ? screen.rgb.add(reflected.rgb.mul(screen.a.oneMinus())) : reflected.rgb;
    const color = fresnel.mix(bed.rgb.mul(uniform(inputs.tint)), light);
    material.fragmentNode = vec4(bed.a.mix(color, vec3(0.92, 0.97, 1)), 1);
    return material;
  }
  material.name = "PlanarReflection3D";
  const ray = positionViewDirection.negate().reflect(normalViewGeometry);
  material.fragmentNode = vec4(
    incoming(inputs, ray, vec2(0), positionWorld, positionView).rgb.mul(uniform(inputs.tint)),
    1,
  );
  return material;
}
