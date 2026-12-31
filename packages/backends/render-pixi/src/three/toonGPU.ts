import {
  PhysicalLightingModel,
  type Material,
  type Node,
  type NodeBuilder,
  type NodeFrame,
} from "three/webgpu";
import {
  diffuseContribution,
  float,
  int,
  ivec2,
  mix,
  normalView,
  positionViewDirection,
  specularColorBlended,
  tangentView,
  textureSize,
  uniform,
  uniformTexture,
  vec3,
} from "three/tsl";
import type { ToonProfile } from "./toon";

// Three shares the lighting graph across materials with the same shader layout.
function currentToon({ material }: NodeFrame) {
  return (material as Material & { toon: ToonProfile }).toon;
}

/** Direct lighting receives shadowed radiance from the same lights as standard PBR. */
export class ToonLighting extends PhysicalLightingModel {
  private readonly bands;
  private readonly shadow;
  private readonly rim;
  private readonly ramp;
  private readonly hair;
  private strand?: Node<"vec3">;

  constructor(profile: ToonProfile) {
    super();
    this.bands = uniform(profile.bands).onObjectUpdate((frame) => currentToon(frame).bands);
    this.shadow = uniform(profile.shadow).onObjectUpdate((frame) => currentToon(frame).shadow);
    this.rim = uniform(profile.rim).onObjectUpdate((frame) => currentToon(frame).rim);
    this.hair = profile.bands.z > 0;
    if (profile.ramp) {
      this.ramp = uniformTexture(profile.ramp)
        .setSampler(false)
        .onObjectUpdate((frame) => currentToon(frame).ramp!);
    }
  }

  override isRequired() {
    return true;
  }

  override start(builder: NodeBuilder) {
    if (this.hair) {
      const t = tangentView.sub(normalView.mul(normalView.dot(tangentView))).toVar();
      this.strand = t
        .mul(t.dot(t).max(1e-20).inverseSqrt())
        .add(normalView.mul(0.15))
        .normalize()
        .toVar();
    }
    const { reflectedLight } = builder.context as {
      reflectedLight: { directDiffuse: Node<"vec3">; directSpecular: Node<"vec3"> };
    };
    reflectedLight.directDiffuse.addAssign(diffuseContribution.mul(this.shadow));
    const fresnel = normalView.dot(positionViewDirection).clamp().oneMinus().pow(this.bands.w);
    reflectedLight.directSpecular.addAssign(this.rim.mul(fresnel));
    super.start(builder);
  }

  private diffuseBand(cosine: Node<"float">) {
    const { ramp } = this;
    const size = ramp && textureSize(ramp);
    const count = size ? float(size.x).max(2) : this.bands.x;
    const x = cosine.mul(count);
    const edge = x.add(0.5).floor().clamp(1, count.sub(1));
    const aa = x.fwidth().mul(0.5).clamp(0.0001, 0.5);
    const weight = x.smoothstep(edge.sub(aa), edge.add(aa));
    if (!ramp || !size) return vec3(edge.sub(1).add(weight).div(count.sub(1)));
    // A one-texel ramp samples its only column on both sides of the band.
    const row = int(size.y).div(2);
    const left = ivec2(int(edge).sub(1), row);
    const right = ivec2(int(edge.min(float(size.x).sub(1))), row);
    return mix(ramp.load(left).rgb, ramp.load(right).rgb, weight);
  }

  override direct(input: Parameters<PhysicalLightingModel["direct"]>[0]) {
    const direction = input.lightDirection as Node<"vec3">;
    const incident = input.lightColor as Node<"vec3">;
    const cosine = normalView.dot(direction).clamp();
    const ramp = this.diffuseBand(cosine);
    (input.reflectedLight.directDiffuse as Node<"vec3">).addAssign(
      incident
        .mul(ramp)
        .mul(this.shadow.rgb.oneMinus())
        .mul(diffuseContribution)
        .mul(1 / Math.PI),
    );
    const sum = direction.add(positionViewDirection);
    const h = sum.mul(sum.dot(sum).max(1e-10).inverseSqrt());
    let lobe = normalView.dot(h).clamp();
    if (this.strand) {
      const alignment = this.strand.dot(h);
      lobe = mix(lobe, alignment.mul(alignment).oneMinus().max(0).sqrt(), this.bands.z);
    }
    const aa = lobe.fwidth().mul(0.5).max(0.0001);
    const threshold = this.bands.y;
    const band = threshold
      .lessThan(1)
      .select(lobe.smoothstep(threshold.sub(aa), threshold.add(aa)), 0);
    (input.reflectedLight.directSpecular as Node<"vec3">).addAssign(
      incident.mul(cosine).mul(specularColorBlended.rgb).mul(band),
    );
  }
}
