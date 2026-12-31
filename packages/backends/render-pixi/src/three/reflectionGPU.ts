import { LightingNode, type LightingModel, type Node, type NodeBuilder } from "three/webgpu";
import {
  cameraViewMatrix,
  float,
  normalWorld,
  positionView,
  renderGroup,
  uniform,
  uniformCubeTexture,
  uniformTexture,
  vec4,
  wgslFn,
} from "three/tsl";
import type { ReflectionBinding } from "./reflectionProbes";
import { irradianceShader, parallaxShader, reflectionWeightWGSL } from "./reflectionSampling";
import { bentEnvironmentDirection } from "./visibilityGPU";

const coverage = wgslFn<Record<string, Node>>(reflectionWeightWGSL);
const project = wgslFn<Record<string, Node>>(parallaxShader("wgsl"));
const irradianceAt = wgslFn<Record<string, Node>>(irradianceShader("wgsl"));

function sample(probe: ReflectionBinding, exterior: Node<"float">) {
  const capture = uniform(probe.capture).setGroup(renderGroup);
  const toLocal = uniform(probe.toLocal).setGroup(renderGroup);
  const extent = uniform(probe.extent).setGroup(renderGroup);
  const params = uniform(probe.params).setGroup(renderGroup);
  const cube = uniformCubeTexture(probe.maps.cube).onRenderUpdate(() => probe.maps.cube);
  const sh = uniformTexture(probe.maps.harmonics)
    .setSampler(false)
    .onRenderUpdate(() => probe.maps.harmonics);
  const point = capture.mul(vec4(positionView, 1)).xyz;
  const p = toLocal.mul(point);
  const weight = exterior.mul(coverage({ p, extent, kind: params.y }) as Node<"float">);
  return { capture, toLocal, extent, params, cube, sh, point, weight };
}

/** Three runs material lighting nodes even with no scene lights or exterior environment. */
export class ReflectionLighting extends LightingNode {
  private readonly samples: ReturnType<typeof sample>[] = [];
  readonly exterior: Node<"float">;

  constructor(probes: readonly ReflectionBinding[]) {
    super();
    let exterior: Node<"float"> = float(1);
    for (const probe of probes) {
      const row = sample(probe, exterior);
      this.samples.push(row);
      exterior = exterior.sub(row.weight);
    }
    this.exterior = exterior;
  }

  override setup(builder: NodeBuilder) {
    const { tkBentMask, irradiance, lightingModel } = builder.context as {
      tkBentMask?: Node<"vec4">;
      irradiance: Node<"vec3">;
      lightingModel: LightingModel;
    };
    const normal = tkBentMask ? bentEnvironmentDirection(tkBentMask, normalWorld).xyz : normalWorld;
    const viewNormal = cameraViewMatrix.mul(vec4(normal, 0)).xyz;
    for (const row of this.samples) {
      const { capture, toLocal, params, extent, cube, sh, point, weight } = row;
      const power = weight.mul(params.x);
      const n = capture.mul(vec4(viewNormal, 0)).xyz.normalize();
      const diffuse = irradianceAt({ sh, n, encoded: params.w }) as Node<"vec3">;
      irradiance.addAssign(diffuse.mul(power));
      // Delegate lobe directions, anisotropy and clearcoat to Three's physical lighting model.
      lightingModel.indirectRadiance((direction, roughness) => {
        const bent = tkBentMask
          ? bentEnvironmentDirection(tkBentMask, direction, roughness)
          : undefined;
        const ray = capture.mul(cameraViewMatrix.mul(vec4(bent?.xyz ?? direction, 0))).xyz;
        const uv = project({
          point,
          direction: ray,
          toLocal,
          extent: extent.xyz,
          kind: params.y,
        }) as Node<"vec3">;
        const lod = params.z.mul(roughness).mul(float(2).sub(roughness));
        const specular = cube.sample(uv).level(lod).rgb.mul(power);
        return bent ? specular.mul(bent.w) : specular;
      }, builder);
    }
    return null;
  }
}
