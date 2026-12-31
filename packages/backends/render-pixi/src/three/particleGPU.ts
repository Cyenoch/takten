import type { DirectionalLight, Texture } from "three";
import { MeshStandardNodeMaterial, PhysicalLightingModel } from "three/webgpu";
import type { Node, NodeMaterial } from "three/webgpu";
import {
  attribute,
  cameraProjectionMatrix,
  cameraProjectionMatrixInverse,
  cameraViewMatrix,
  cameraWorldMatrix,
  diffuseColor,
  normalView,
  positionViewDirection,
  Fn,
  If,
  float,
  getViewPosition,
  modelViewMatrix,
  normalLocal,
  output,
  positionGeometry,
  positionView,
  premultiplyAlpha,
  screenCoordinate,
  referenceAttribute,
  screenUV,
  texture,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
  wgslFn,
} from "three/tsl";
import { deblockShader, type Deblock } from "./deblock";
import { fallbackDepthTexture } from "./depth";
import { particleDepth, type ParticleShader } from "./particleShaders";

type Smoke = NonNullable<ParticleShader["smoke"]>;

class SmokeLighting extends PhysicalLightingModel {
  constructor(
    private readonly sun: DirectionalLight,
    private readonly smoke: Smoke,
  ) {
    super();
  }

  override direct(...args: Parameters<PhysicalLightingModel["direct"]>) {
    const [input] = args;
    if ((input.lightNode as { light?: DirectionalLight }).light !== this.sun)
      return super.direct(...args);
    const { wrap, forwardScatter } = this.smoke;
    const direction = input.lightDirection as Node<"vec3">;
    const incident = input.lightColor as Node<"vec3">;
    const diffuse = normalView
      .dot(direction)
      .add(wrap)
      .max(0)
      .div((1 + wrap) ** 2);
    // Henyey-Greenstein with g = 0.6. The incoming ray points away from the source.
    const phase = positionViewDirection.dot(direction).mul(1.2).add(1.36);
    const scatter = float(forwardScatter * 0.16).div(phase.mul(phase.sqrt()));
    (input.reflectedLight.directDiffuse as Node<"vec3">).addAssign(
      incident.mul(diffuseColor.rgb).mul(diffuse.add(scatter).div(Math.PI)),
    );
  }
}

export class SmokeMaterial extends MeshStandardNodeMaterial {
  constructor(
    private readonly sun: DirectionalLight,
    private readonly smoke: Smoke,
  ) {
    super();
  }
  override setupLightingModel() {
    return new SmokeLighting(this.sun, this.smoke);
  }
  override customProgramCacheKey() {
    return (
      super.customProgramCacheKey() +
      "/smoke/" +
      this.sun.id +
      "/" +
      this.smoke.wrap +
      "/" +
      this.smoke.forwardScatter
    );
  }
}

export function installParticleGPU(
  material: NodeMaterial,
  particle: ParticleShader,
  flow?: Texture,
  deblock?: Deblock,
) {
  if (particle.flipbook) {
    const { cols, rows, blend } = particle.flipbook;
    const maximum = cols * rows - 1;
    const grid = vec2(cols, rows);
    const map = (material as NodeMaterial & { map: Texture }).map;
    const inset = vec2(0.5 / map.width, 0.5 / map.height);
    const tile = (frame: Node<"float">, coords: Node<"vec2">, margin: Node<"vec2">) => {
      const cell = vec2(frame.mod(cols), float(rows - 1).sub(frame.div(cols).floor()));
      return cell.div(grid).add(coords.div(grid).clamp(margin, vec2(1).div(grid).sub(margin)));
    };
    const cursor = attribute("tkParticleFrame", "float").clamp(0, maximum);
    const first = cursor.floor();
    const sheet = texture(map);
    const filter =
      deblock && wgslFn<Record<string, Node>>(deblockShader("wgsl", map, particle.flipbook));
    const motion = flow
      ? texture(flow, tile(first, uv(), vec2(0.5 / flow.width, 0.5 / flow.height)))
          .level(float(0))
          .rg.mul(2)
          .sub(1)
          .mul(particle.flowStrength ?? 1)
      : vec2(0);
    const t = cursor.fract();
    const frameColor = (frame: Node<"float">, coords: Node<"vec2">) => {
      const p = tile(frame, coords, inset);
      const value =
        filter && deblock
          ? Fn((builder) => {
              builder.addSamplerNode(sheet);
              return filter({
                tex: sheet,
                samp: sheet,
                p,
                grid: uniform(deblock.grid),
                inspect: uniform(deblock.inspection),
                pixel: screenCoordinate.x,
              }) as Node<"vec4">;
            })()
          : sheet.sample(p).level(float(0));
      return material.userData.tkAssociateMap ? premultiplyAlpha(value) : value;
    };
    const initial = frameColor(first, uv().sub(motion.mul(t)));
    const next = first.add(1).min(maximum);
    material.colorNode = blend
      ? t.mix(initial, frameColor(next, uv().add(motion.mul(t.oneMinus()))))
      : initial;
  }
  const range = particle.softDepthRange;
  if (range) {
    const empty = fallbackDepthTexture(material);
    const depth = texture(empty, screenUV);
    const inverseRange = uniform(0);
    particleDepth.set(material, (_, image) => {
      depth.value = image ?? empty;
      inverseRange.value = image ? 1 / range : 0;
    });
    material.outputNode = Fn(() => {
      const fade = float(1).toVar();
      If(inverseRange.greaterThan(0), () => {
        const solid = getViewPosition(screenUV, depth, cameraProjectionMatrixInverse);
        fade.assign(positionView.z.sub(solid.z).mul(inverseRange).smoothstep(0, 1));
      });
      return output.mul(fade);
    })();
  }
  if (particle.centerline) {
    material.positionNode = Fn(() => {
      const section = attribute("tkRibbon", "vec4");
      const tangent = cameraViewMatrix.mul(vec4(section.xyz, 0)).xyz;
      const eye = cameraViewMatrix.mul(vec4(positionGeometry, 1)).xyz.negate();
      const orthographic = cameraProjectionMatrix.mul(vec4(0, 0, 0, 1)).w.equal(1);
      const side = tangent.cross(orthographic.select(vec3(0, 0, 1), eye));
      const axis = tangent.y
        .abs()
        .lessThan(0.9)
        .select(vec3(0, 1, 0), vec3(1, 0, 0));
      const direction = side
        .dot(side)
        .lessThan(1e-10)
        .select(tangent.cross(axis), side)
        .normalize();
      if (particle.normal)
        normalLocal.assign(
          cameraWorldMatrix.mul(vec4(direction.cross(tangent).normalize(), 0)).xyz,
        );
      return positionGeometry.add(cameraWorldMatrix.mul(vec4(direction.mul(section.w), 0)).xyz);
    })();
  }
  if (particle.billboard) {
    // r188's declaration loses the explicitly supplied reference attribute type.
    const matrix = referenceAttribute("instanceMatrix", "mat4") as unknown as Node<"mat4">;
    let offset = matrix.mul(vec4(positionGeometry, 0));
    if (particle.billboard === "velocityStretched") {
      const velocity = attribute("tkParticleVelocity", "vec3");
      const screen = cameraViewMatrix.mul(vec4(velocity, 0)).xy;
      const speed = screen.length();
      const up = speed.lessThan(0.0001).select(vec2(0, 1), screen.div(speed.max(0.0001)));
      const right = vec2(up.y, up.x.negate());
      const length = matrix
        .mul(vec4(0, 1, 0, 0))
        .y.abs()
        .add(speed.mul(particle.stretchScale ?? 1))
        .max(particle.minLength ?? 0);
      offset = vec4(right.mul(offset.x).add(up.mul(positionGeometry.y).mul(length)), 0, 0);
    }
    const center = matrix.mul(vec4(0, 0, 0, 1)).xyz;
    material.positionNode = center.add(modelViewMatrix.transpose().mul(offset).xyz);
    material.normalNode = vec3(0, 0, 1);
  }
}
