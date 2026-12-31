import { weatherSurfaceRows, weatherSurfaceSize } from "@takten/graphics3d";
import {
  ArrayElementNode,
  type BufferNode,
  type MeshStandardNodeMaterial,
  type Node,
} from "three/webgpu";
import {
  buffer,
  cameraViewMatrix,
  diffuseColor,
  float,
  int,
  mat3,
  materialMetalness,
  materialNormal,
  materialRoughness,
  mix,
  negateOnBackSide,
  normalViewGeometry,
  normalWorldGeometry,
  positionWorld,
  renderGroup,
  uniform,
  vec4,
  wgslFn,
} from "three/tsl";
import { weatherShader, type WeatherReceiver } from "./weather";

const buffers = new WeakMap<Float32Array, BufferNode<"vec4", Float32Array>>();
const weather = wgslFn<Record<string, Node>>(weatherShader("wgsl"));

function sampleGround(table: Float32Array) {
  let rows = buffers.get(table);
  if (!rows) {
    rows = buffer(table, "vec4" as const, weatherSurfaceRows).setGroup(renderGroup);
    buffers.set(table, rows);
  }
  const row = (index: Node<"int">) => new ArrayElementNode<"vec4">(rows, index);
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
  return { grid, cell };
}

export function weatherAlbedoGPU(
  material: MeshStandardNodeMaterial,
  { table, levels, shape, color, mask }: WeatherReceiver,
  shelter?: Node<"float">,
) {
  const normal = material.flatShading ? normalWorldGeometry : negateOnBackSide(normalWorldGeometry);
  const geometric = material.flatShading
    ? normalViewGeometry
    : negateOnBackSide(normalViewGeometry);
  const response = (
    weather({
      point: positionWorld,
      up: normal.y,
      base: diffuseColor.rgb,
      rough: material.roughnessNode ?? materialRoughness,
      metal: material.metalnessNode ?? materialMetalness,
      exposure: shelter ? shelter.mul(uniform(mask)) : uniform(mask),
      levels: uniform(levels).setGroup(renderGroup),
      shape: uniform(shape).setGroup(renderGroup),
      cover: uniform(color).setGroup(renderGroup),
      ...(table ? sampleGround(table) : { grid: vec4(0), cell: float(0) }),
    }) as Node<"mat3">
  ).toVar();
  const factors = new ArrayElementNode<"vec3">(response, int(1));
  const ripple = new ArrayElementNode<"vec3">(response, int(2));
  const baseNormal = (material.normalNode ?? materialNormal) as Node<"vec3">;
  material.normalNode = mix(baseNormal, geometric, factors.z.mul(0.3))
    .add(mat3(cameraViewMatrix).mul(ripple))
    .normalize();
  material.roughnessNode = factors.x;
  material.metalnessNode = factors.y;
  return new ArrayElementNode<"vec3">(response, int(0));
}
