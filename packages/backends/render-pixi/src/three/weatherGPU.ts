import { weatherSurfaceRows, weatherSurfaceSize, weatherSurfaceWGSL } from "@takten/graphics3d";
import {
  ArrayElementNode,
  type BufferNode,
  type MeshStandardNodeMaterial,
  type Node,
} from "three/webgpu";
import {
  buffer,
  diffuseColor,
  Fn,
  int,
  materialMetalness,
  materialRoughness,
  mix,
  negateOnBackSide,
  normalWorldGeometry,
  positionWorld,
  renderGroup,
  vec3,
  wgslFn,
} from "three/tsl";

const buffers = new WeakMap<Float32Array, BufferNode<"vec4", Float32Array>>();
const weather = wgslFn<Record<string, Node>>(weatherSurfaceWGSL);

export function weatherAlbedoGPU(material: MeshStandardNodeMaterial, table: Float32Array) {
  let rows = buffers.get(table);
  if (!rows) {
    rows = buffer(table, "vec4" as const, weatherSurfaceRows).setGroup(renderGroup);
    buffers.set(table, rows);
  }
  const row = (index: Node<"int">) => new ArrayElementNode<"vec4">(rows, index);
  const rough = material.roughnessNode ?? materialRoughness;
  const metal = material.metalnessNode ?? materialMetalness;
  const normal = material.flatShading ? normalWorldGeometry : negateOnBackSide(normalWorldGeometry);
  const response = Fn(() => {
    const grid = row(int(0)).toVar();
    const coord = positionWorld.xz
      .sub(grid.xy)
      .mul(grid.z)
      .add(0.5)
      .floor()
      .clamp(0, weatherSurfaceSize - 1);
    const id = int(coord.x)
      .add(int(coord.y).mul(int(weatherSurfaceSize)))
      .toVar();
    const cell = new ArrayElementNode<"float">(row(id.div(int(4)).add(int(2))), id.bitAnd(int(3)));
    return weather({
      point: positionWorld,
      up: normal.y,
      rough,
      metal,
      grid,
      weather: row(int(1)),
      cell,
    }) as Node<"vec4">;
  })().toVar();
  material.roughnessNode = response.y;
  material.metalnessNode = response.z;
  return mix(diffuseColor.rgb.mul(response.x), vec3(0.76, 0.84, 0.91), response.w);
}
