import {
  ArrayElementNode,
  EnvironmentNode,
  type BufferNode,
  IrradianceNode,
  type LightingNode,
  type MeshStandardNodeMaterial,
  type Node,
  type NodeBuilder,
} from "three/webgpu";
import {
  buffer,
  context,
  float,
  Fn,
  If,
  int,
  Loop,
  mix,
  negateOnBackSide,
  normalViewGeometry,
  positionView,
  renderGroup,
  smoothstep,
  vec2,
  vec3,
  vec4,
} from "three/tsl";

import { indoorRows, maxPixelRadius, roomRows, surfaceOffset } from "./indoor";
import { ReflectionLighting } from "./reflectionGPU";

const buffers = new WeakMap<Float32Array, BufferNode<"vec4", Float32Array>>();

export function installIndoorGPU(material: MeshStandardNodeMaterial, table: Float32Array) {
  let rows = buffers.get(table);
  if (!rows) {
    rows = buffer(table, "vec4" as const, indoorRows).setGroup(renderGroup);
    buffers.set(table, rows);
  }
  const row = (index: Node<"int">) => new ArrayElementNode<"vec4">(rows, index);
  const transmission = Fn(() => {
    const normal = material.flatShading ? normalViewGeometry : negateOnBackSide(normalViewGeometry);
    const point = vec4(positionView.add(normal.mul(surfaceOffset)), 1).toVar();
    const visibility = vec2(1).toVar();
    Loop(int(row(int(0)).x), ({ i }) => {
      const base = i.mul(int(roomRows)).add(int(1)).toVar();
      const p = vec3(
        row(base).dot(point),
        row(base.add(int(1))).dot(point),
        row(base.add(int(2))).dot(point),
      ).toVar();
      const box = row(base.add(int(3))).toVar();
      const edge = p.fwidth().mul(0.5).min(maxPixelRadius);
      If(p.abs().lessThanEqual(box.xyz.add(edge)).all(), () => {
        const openings = row(base.add(int(4))).xyz.toVar();
        const nearest = float(1).toVar();
        Loop({ start: int(openings.x), end: int(openings.y), update: 2 }, ({ i: index }) => {
          const center = row(index).toVar();
          const halfSize = row(index.add(int(1))).xyz;
          const delta = p.sub(center.xyz).abs().sub(halfSize).max(0).mul(center.w).toVar();
          nearest.assign(nearest.min(delta.dot(delta)));
        });
        visibility.assign(
          visibility.min(mix(vec2(1), vec2(box.w, openings.z), smoothstep(0, 1, nearest.sqrt()))),
        );
      });
    });
    return visibility;
  });

  const visibility = transmission().toVar();
  const indoor = { tkSky: visibility.x };
  material.contextNode = material.contextNode
    ? context(material.contextNode, indoor)
    : context(indoor);
  return visibility.y;
}

/** Called by the scene's LightsNode before the physical material evaluates its indirect lobes. */
export function setupIndoorLightsGPU(
  builder: NodeBuilder,
  nodes: LightingNode[],
  setup: (lights: LightingNode[]) => void,
) {
  const { tkSky, irradiance, radiance, lightingModel } = builder.context as {
    tkSky?: Node<"float">;
    irradiance: Node<"vec3">;
    radiance: Node<"vec3">;
    lightingModel: { clearcoatRadiance?: Node<"vec3"> };
  };
  const local = nodes.find((node) => node instanceof ReflectionLighting);
  if (!tkSky && !local) return setup(nodes);
  const global = local && nodes.find((node) => node instanceof EnvironmentNode);
  if (local && global) {
    // Only replace the environment term. Preserve hemisphere and other analytic lights.
    global.build(builder);
    irradiance.mulAssign(local.exterior);
    radiance.mulAssign(local.exterior);
    lightingModel.clearcoatRadiance?.mulAssign(local.exterior);
  }
  // The material light map or probe already accounts for its local occluders.
  const baked = nodes.find((node) => node instanceof IrradianceNode);
  setup(nodes.filter((node) => node !== baked && node !== local && node !== global));
  if (tkSky) {
    const sky = tkSky.toVar();
    irradiance.mulAssign(sky);
    radiance.mulAssign(sky);
    lightingModel.clearcoatRadiance?.mulAssign(sky);
  }
  local?.build(builder);
  baked?.build(builder);
}
