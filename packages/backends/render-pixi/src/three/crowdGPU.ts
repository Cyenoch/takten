import type { CrowdBinding } from "./crowd";
import type { Node } from "three/webgpu";
import {
  attribute,
  Fn,
  floor,
  fract,
  int,
  ivec2,
  mat3,
  mat4,
  min,
  mix,
  vertexIndex,
  normalGeometry,
  normalLocal,
  positionGeometry,
  referenceAttribute,
  tangentGeometry,
  tangentLocal,
  textureLoad,
  transformNormal,
  transpose,
  vec4,
} from "three/tsl";

// r188 evaluates positionNode after instancing. Start with geometry attributes
// so the pose precedes the instance transform, including normals and tangents.
export function skinningNode({ texture: image, vertex }: CrowdBinding) {
  return Fn((builder) => {
    const instance = referenceAttribute("instanceMatrix", "mat4") as unknown as Node<"mat4">;
    const row = int(attribute("tkSkinRow", "float"));
    if (vertex) {
      const { width, rowsPerFrame, texels } = vertex.part;
      const clip = attribute("tkClipTime", "vec2");
      const frame = clip.x.mul(clip.y);
      const current = int(floor(frame));
      const next = int(min(floor(frame).add(1), clip.y));
      const delta = (channel: number) => {
        const offset = int(vertexIndex).mul(int(texels)).add(int(channel));
        const y = offset.div(int(width));
        const point = ivec2(offset.sub(y.mul(int(width))), y.add(row.mul(int(rowsPerFrame))));
        const a = textureLoad(image, point.add(ivec2(0, current.mul(int(rowsPerFrame))))).xyz;
        const b = textureLoad(image, point.add(ivec2(0, next.mul(int(rowsPerFrame))))).xyz;
        return mix(a, b, fract(frame));
      };
      if (builder.geometry?.hasAttribute("normal"))
        normalLocal.assign(transformNormal(normalGeometry.add(delta(1)), instance));
      if (builder.geometry?.hasAttribute("tangent"))
        tangentLocal.assign(mat3(instance).mul(tangentGeometry.xyz.add(delta(2))));
      const displacement = attribute("tkDeltaMin", "vec3").add(
        delta(0).mul(attribute("tkDeltaSpan", "vec3")),
      );
      return instance.mul(vec4(positionGeometry.add(displacement), 1)).xyz;
    }
    const indices = attribute("skinIndex", "uvec4");
    const weights = attribute("skinWeight", "vec4");
    function bone(index: Node<"uint">) {
      const x = int(index).mul(4);
      return mat4(
        textureLoad(image, ivec2(x, row)),
        textureLoad(image, ivec2(x.add(1), row)),
        textureLoad(image, ivec2(x.add(2), row)),
        textureLoad(image, ivec2(x.add(3), row)),
      );
    }
    const inverse = transpose(
      mat4(
        attribute("tkBind0", "vec4"),
        attribute("tkBind1", "vec4"),
        attribute("tkBind2", "vec4"),
        vec4(0, 0, 0, 1),
      ),
    ).toVar();
    const a = bone(indices.x).mul(weights.x).toVar();
    const b = bone(indices.y).mul(weights.y).toVar();
    const c = bone(indices.z).mul(weights.z).toVar();
    const d = bone(indices.w).mul(weights.w).toVar();
    const position = vec4(positionGeometry, 1);
    const skinned = a.mul(position).add(b.mul(position)).add(c.mul(position)).add(d.mul(position));
    const skin = inverse.mul(a.add(b).add(c).add(d)).toVar();
    if (builder.geometry?.hasAttribute("normal"))
      normalLocal.assign(transformNormal(mat3(skin).mul(normalGeometry), instance));
    if (builder.geometry?.hasAttribute("tangent"))
      tangentLocal.assign(mat3(instance).mul(mat3(skin).mul(tangentGeometry.xyz)));
    return instance.mul(vec4(inverse.mul(skinned).xyz, 1)).xyz;
  })();
}
