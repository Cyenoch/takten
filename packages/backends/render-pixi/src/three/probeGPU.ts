import {
  probeOffsetError,
  probeSamplingWGSL,
  probeViewRows,
  volumeRows,
} from "@takten/graphics3d/probe-bindings";
import { ArrayElementNode, type MeshStandardNodeMaterial, type Node, Vector3 } from "three/webgpu";
import {
  Break,
  buffer,
  context,
  Fn,
  highpModelViewMatrix,
  If,
  int,
  Loop,
  modelPosition,
  modelWorldMatrix,
  normalWorld,
  positionLocal,
  renderGroup,
  uniform,
  uniformTexture,
  vec3,
  vec4,
  wgslFn,
} from "three/tsl";
import { modelResidual, probeNodes, type ProbeField } from "./probes";

const sample = wgslFn<Record<string, Node>>(probeSamplingWGSL("texture"));

function irradiance(field: ProbeField) {
  const rows = buffer(field.table, "vec4" as const, probeViewRows).setGroup(renderGroup);
  const row = (index: Node<"int">) => new ArrayElementNode<"vec4">(rows, index);
  const image = uniformTexture(field.texture)
    .setSampler(false)
    .onRenderUpdate(() => field.texture);
  const residual = uniform(new Vector3()).onObjectUpdate(({ object }, self) =>
    modelResidual(self.value, object!.matrixWorld),
  );
  return Fn(() => {
    const offset = modelWorldMatrix.mul(vec4(positionLocal, 0)).xyz.toVarying();
    // Finish normal mapping and any decal derivatives before the per-fragment volume test.
    const face = offset.dFdx().cross(offset.dFdy()).normalize().toVar();
    normalWorld.toStack();
    const result = vec3(0).toVar();
    Loop(int(row(int(0)).x), ({ i }) => {
      const at = i.mul(int(volumeRows)).add(int(1)).toVar();
      const x = row(at),
        y = row(at.add(int(1))),
        z = row(at.add(int(2)));
      const high = vec3(x.w, y.w, z.w);
      const low = vec3(row(at.add(int(3))).w, row(at.add(int(4))).w, row(at.add(int(5))).w);
      const cells = modelPosition.mul(0.25).floor().sub(high);
      const delta = cells.round().mul(4).add(residual.sub(low)).add(offset).toVar();
      const q = vec3(x.xyz.dot(delta), y.xyz.dot(delta), z.xyz.dot(delta)).toVar();
      const box = row(at.add(int(6))).toVar();
      If(q.abs().lessThanEqual(box.xyz.mul(0.5)).all(), () => {
        const localNormal = (normal: Node<"vec3">) =>
          vec3(
            row(at.add(int(3))).xyz.dot(normal),
            row(at.add(int(4))).xyz.dot(normal),
            row(at.add(int(5))).xyz.dot(normal),
          );
        const n = localNormal(normalWorld).normalize();
        const geometric = localNormal(face);
        const margin = offset.abs().mul(probeOffsetError).toVar();
        const error = vec3(
          x.xyz.abs().dot(margin),
          y.xyz.abs().dot(margin),
          z.xyz.abs().dot(margin),
        );
        result.assign(
          sample({
            field: image,
            point: q,
            n,
            geometric,
            error,
            box,
            grid: row(at.add(int(7))),
          }) as Node<"vec3">,
        );
        Break();
      });
    });
    return result;
  })();
}

/** r188 includes material irradiance even when the view contains no analytic lights. */
export function installProbesGPU(material: MeshStandardNodeMaterial, field: ProbeField) {
  let node = probeNodes.get(field.selection);
  if (!node) {
    node = irradiance(field);
    probeNodes.set(field.selection, node);
  }
  // Three's default GPU matrix product rounds both translations separately.
  const precision = { modelViewMatrix: highpModelViewMatrix };
  material.contextNode = material.contextNode
    ? context(material.contextNode, precision)
    : context(precision);
  material.lightMapNode = node;
}
