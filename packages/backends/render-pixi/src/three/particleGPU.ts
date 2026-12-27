import type { Texture } from "three";
import type { Node, NodeMaterial } from "three/webgpu";
import {
  attribute,
  cameraProjectionMatrix,
  cameraProjectionMatrixInverse,
  cameraViewMatrix,
  cameraWorldMatrix,
  Fn,
  If,
  float,
  getViewPosition,
  modelViewMatrix,
  normalLocal,
  output,
  positionGeometry,
  positionView,
  referenceAttribute,
  screenUV,
  texture,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} from "three/tsl";
import { fallbackDepthTexture } from "./depth";
import { particleDepth, type ParticleShader } from "./particleShaders";

export function installParticleGPU(material: NodeMaterial, particle: ParticleShader) {
  if (particle.flipbook) {
    const { cols, rows, blend } = particle.flipbook;
    const maximum = cols * rows - 1;
    const grid = vec2(cols, rows);
    const map = (material as NodeMaterial & { map: Texture }).map;
    const inset = vec2(0.5 / map.width, 0.5 / map.height);
    const offset = uv().div(grid).clamp(inset, vec2(1).div(grid).sub(inset));
    const cursor = attribute("tkParticleFrame", "float").clamp(0, maximum);
    const first = cursor.floor();
    const sheet = texture(map);
    function sample(frame: Node<"float">) {
      const cell = vec2(frame.mod(cols), float(rows - 1).sub(frame.div(cols).floor()));
      return sheet.sample(cell.div(grid).add(offset)).level(float(0));
    }
    const initial = sample(first);
    material.colorNode = blend
      ? cursor.fract().mix(initial, sample(first.add(1).min(maximum)))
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
