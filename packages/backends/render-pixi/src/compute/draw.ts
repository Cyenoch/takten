import { blendModes } from "@takten/render";
import { setBlend } from "../three/blend";
import { Color, Mesh, PlaneGeometry, WebGLCoordinateSystem, type Camera, type Scene } from "three";
import { IndirectStorageBufferAttribute, NodeMaterial, StorageBufferAttribute } from "three/webgpu";
import {
  cameraProjectionMatrix,
  cameraViewMatrix,
  instanceIndex,
  positionLocal,
  storage,
  vec3,
  vec4,
} from "three/tsl";
import type { ComputePlan } from "@takten/particles";
import type { ParticleBuffers } from "./kernels";

export function orderCapacity(capacity: number) {
  return Math.max(256, 2 ** Math.ceil(Math.log2(capacity)));
}

export const cameraBytes = 160;
export const drawArguments = [6, 0, 0, 0, 0];

export function createBillboards(
  buffers: ParticleBuffers,
  attribute: StorageBufferAttribute,
  rows: GPUBuffer,
  output: NonNullable<ComputePlan["output"]>,
) {
  const { kernels } = buffers;
  const { device } = kernels;
  const size = orderCapacity(rows.size / 32);
  const sorted = new StorageBufferAttribute(new Uint32Array(size * 4), 4);
  const indirect = new IndirectStorageBufferAttribute(
    new Uint32Array(drawArguments),
    drawArguments.length,
  );
  const order = buffers.attribute(sorted);
  const draw = buffers.attribute(indirect);
  const view = buffers.buffer("camera", cameraBytes, GPUBufferUsage.UNIFORM);
  const data = new Float32Array(cameraBytes / 4);
  const { x, y, z } = output.origin ?? { x: 0, y: 0, z: 0 };
  data.set([x, y, z], 36);
  const count = new Uint32Array(data.buffer);
  const cull = kernels.bind(kernels.cull, { 0: rows, 1: view, 2: order, 3: draw });
  const passes = kernels.sorting
    .filter((stage) => stage.width <= size)
    .map((stage) => kernels.bind(stage.pipeline, { 2: order }, stage.offset));
  const geometry = new PlaneGeometry(1, 1);
  geometry.setIndirect(indirect);
  const material = new NodeMaterial();
  setBlend(material, blendModes[output.blend ?? "normal"], output.sourceAlpha);
  material.toneMapped = false;
  const index = storage(sorted, "uvec4").toReadOnly().element(instanceIndex).z;
  const position = storage(attribute, "vec4").toReadOnly().element(index.mul(2)).xyz;
  const center = cameraViewMatrix.mul(vec4(position.add(vec3(x, y, z)), 1));
  material.vertexNode = cameraProjectionMatrix.mul(
    center.add(vec4(positionLocal.xy.mul(output.size), 0, 0)),
  );
  material.fragmentNode = vec4(new Color(output.color), output.opacity ?? 1);
  const mesh = new Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.name = "Takten resident particles";
  return {
    order,
    draw,
    mesh,
    layer: output.layer,
    prepare(scene: Scene, camera: Camera, live: number) {
      camera.matrixWorldInverse.toArray(data, 0);
      camera.projectionMatrix.toArray(data, 16);
      data[32] = output.size;
      count[33] = live;
      // Three converts a new camera to WebGPU coordinates inside render(), after culling.
      data[34] = camera.coordinateSystem === WebGLCoordinateSystem ? -1 : 0;
      device.queue.writeBuffer(view, 0, data);
      const encoder = device.createCommandEncoder({ label: "particle view" });
      encoder.clearBuffer(draw, 4, 4);
      const pass = encoder.beginComputePass();
      cull(pass, size / 256);
      for (const sort of passes) sort(pass, size / 256);
      pass.end();
      device.queue.submit([encoder.finish()]);
      scene.add(mesh);
    },
    dispose() {
      mesh.removeFromParent();
      geometry.dispose();
      material.dispose();
    },
  };
}
