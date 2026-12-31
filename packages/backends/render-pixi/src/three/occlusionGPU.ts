import type { PhysicalResourceLedger, SpatialOcclusionDiagnostic } from "@takten/render";
import {
  InstancedMesh,
  Matrix4,
  type BufferGeometry,
  type Camera,
  type RenderTarget,
  type Texture,
} from "three";
import { IndirectStorageBufferAttribute, type WebGPURenderer } from "three/webgpu";
import { geometryBatches } from "./geometryBatch";
import type { DepthPyramid } from "./hiz";
import { OcclusionBatches, revealCommands, type GpuOcclusion } from "./occlusion";
import { occlusionWGSL } from "./occlusion.wgsl";

// Three r188 exposes these on WebGPUBackend. The common Backend declaration omits them.
interface Resources {
  createIndirectStorageAttribute(attribute: IndirectStorageBufferAttribute): void;
  get(attribute: IndirectStorageBufferAttribute): { buffer: GPUBuffer };
  get(texture: Texture): { texture: GPUTexture };
}

const commandWords = 5;
const boundsWords = 12;

function drawCount(geometry: BufferGeometry) {
  const available = geometry.index?.count ?? geometry.getAttribute("position").count;
  return Math.max(0, Math.min(available - geometry.drawRange.start, geometry.drawRange.count));
}

export function occlusionGPU(renderer: WebGPURenderer, device: GPUDevice) {
  const backend = renderer.backend as unknown as Resources;
  const module = device.createShaderModule({ label: "Hi-Z occlusion", code: occlusionWGSL });
  const pipeline = (entryPoint: string) =>
    device.createComputePipeline({
      label: "Hi-Z " + entryPoint,
      layout: "auto",
      compute: { module, entryPoint },
    });
  const early = pipeline("phase1");
  const reveal = pipeline("phase2");

  function allocate(capacity: number) {
    const owned: GPUBuffer[] = [];
    const ids: number[] = [];
    const allocateBuffer = (name: string, size: number, usage: number = GPUBufferUsage.STORAGE) => {
      const buffer = device.createBuffer({
        label: "spatial.view.occlusion." + name,
        size,
        usage: usage | GPUBufferUsage.COPY_DST,
      });
      owned.push(buffer);
      return buffer;
    };
    const indirect = (name: string) => {
      const attribute = new IndirectStorageBufferAttribute(
        new Uint32Array(capacity * commandWords),
        commandWords,
      );
      attribute.name = "spatial.view.occlusion." + name;
      backend.createIndirectStorageAttribute(attribute);
      const { buffer } = backend.get(attribute);
      owned.push(buffer);
      return { attribute, buffer };
    };
    const data = new Float32Array(capacity * boundsWords);
    const meta = new Uint32Array(data.buffer);
    const parameters = new Float32Array(24);
    const settings = new Uint32Array(parameters.buffer);
    const view = allocateBuffer("camera", parameters.byteLength, GPUBufferUsage.UNIFORM);
    const bounds = allocateBuffer("bounds", data.byteLength);
    const words = Math.ceil(capacity / 32);
    const history = allocateBuffer("history", 2 * words * 4);
    const stats = allocateBuffer("counts", 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const candidates = allocateBuffer("candidates", 4 + capacity * 4);
    const dispatch = allocateBuffer(
      "dispatch",
      12,
      GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT,
    );
    device.queue.writeBuffer(dispatch, 0, new Uint32Array([0, 1, 1]));
    const first = indirect("phase1");
    const second = indirect("phase2");
    revealCommands.add(second.attribute);
    const bindings = (args: GPUBuffer) =>
      [view, bounds, history, args, stats, candidates].map((buffer, binding) => ({
        binding,
        resource: { buffer },
      }));
    const group = device.createBindGroup({
      layout: early.getBindGroupLayout(0),
      entries: [...bindings(first.buffer), { binding: 6, resource: { buffer: dispatch } }],
    });
    let source: DepthPyramid<RenderTarget> | undefined;
    let secondGroup: GPUBindGroup;
    let previous = 0;
    const projection = new Matrix4();
    return {
      capacity,
      first,
      second,
      stats,
      track(ledger: PhysicalResourceLedger) {
        for (const [i, buffer] of owned.entries()) {
          if (!ledger.isLive(ids[i]))
            ids[i] = ledger.create({
              resourceClass: "buffer",
              owner: buffer.label,
              pass: "world3D",
              bytes: buffer.size,
            });
        }
      },
      prepare(
        batches: OcclusionBatches,
        camera: Camera,
        hierarchy: DepthPyramid<RenderTarget>,
        target: RenderTarget,
        descriptor?: GPUComputePassDescriptor,
      ) {
        const next = previous ? 0 : words;
        projection
          .copy(camera.matrixWorldInverse)
          .setPosition(0, 0, 0)
          .premultiply(camera.projectionMatrix);
        projection.toArray(parameters);
        settings[16] = target.width;
        settings[17] = target.height;
        settings[18] = batches.rows.length;
        settings[19] = Number(camera.reversedDepth);
        settings[20] = hierarchy.levels.length;
        settings[21] = Number(hierarchy.channels === "both");
        settings[22] = previous;
        settings[23] = next;
        const eye = camera.matrixWorld.elements;
        for (const row of batches.rows) {
          const { mesh, bounds: box } = row;
          // r188 invokes onBeforeRender after command encoding. Compact the
          // packed index stream for this camera before reading its draw range.
          const packed = geometryBatches.get(mesh);
          const count = packed ? packed.compact(camera) : drawCount(mesh.geometry);
          const offset = row.slot * boundsWords;
          // Subtract the common world offset before rounding to float32.
          data[offset] = box.min.x - eye[12];
          data[offset + 1] = box.min.y - eye[13];
          data[offset + 2] = box.min.z - eye[14];
          meta[offset + 3] = mesh instanceof InstancedMesh ? mesh.count : 1;
          data[offset + 4] = box.max.x - eye[12];
          data[offset + 5] = box.max.y - eye[13];
          data[offset + 6] = box.max.z - eye[14];
          meta[offset + 7] = packed?.visible ?? row.members;
          meta[offset + 8] = count;
          meta[offset + 9] = mesh.geometry.drawRange.start;
          meta[offset + 10] = source ? row.previous : -1;
        }
        device.queue.writeBuffer(view, 0, parameters);
        device.queue.writeBuffer(bounds, 0, data, 0, batches.rows.length * boundsWords);
        const encoder = device.createCommandEncoder({ label: "Hi-Z visible batches" });
        encoder.clearBuffer(history, next * 4, words * 4);
        encoder.clearBuffer(stats);
        encoder.clearBuffer(candidates, 0, 4);
        encoder.clearBuffer(dispatch, 0, 4);
        encoder.clearBuffer(first.buffer);
        encoder.clearBuffer(second.buffer);
        const pass = encoder.beginComputePass(descriptor);
        pass.setPipeline(early);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(Math.ceil(batches.rows.length / 64));
        pass.end();
        device.queue.submit([encoder.finish()]);
        previous = next;
      },
      reveal(hierarchy: DepthPyramid<RenderTarget>, descriptor?: GPUComputePassDescriptor) {
        if (source !== hierarchy) {
          const odd = hierarchy.levels[0]!.target.texture;
          const even = hierarchy.levels[1]?.target.texture ?? odd;
          secondGroup = device.createBindGroup({
            layout: reveal.getBindGroupLayout(0),
            entries: [
              ...bindings(second.buffer),
              { binding: 7, resource: backend.get(odd).texture.createView() },
              { binding: 8, resource: backend.get(even).texture.createView() },
            ],
          });
          source = hierarchy;
        }
        const encoder = device.createCommandEncoder({ label: "Hi-Z current visibility" });
        const pass = encoder.beginComputePass(descriptor);
        pass.setPipeline(reveal);
        pass.setBindGroup(0, secondGroup);
        pass.dispatchWorkgroupsIndirect(dispatch, 0);
        pass.end();
        device.queue.submit([encoder.finish()]);
      },
      dispose(ledger?: PhysicalResourceLedger) {
        first.attribute.dispose();
        second.attribute.dispose();
        // The camera can retire before Three encounters an in-frustum draw.
        for (const buffer of owned) buffer.destroy();
        for (const id of ids) ledger?.release(id);
      },
    };
  }

  return (): GpuOcclusion<RenderTarget> => {
    const batches = new OcclusionBatches();
    let resources: ReturnType<typeof allocate> | undefined;
    return {
      batches,
      render(scene, camera, target, hierarchy, reducer, ledger, diagnostic, nearest) {
        const count = batches.rows.length;
        if (!resources || count > resources.capacity) {
          const next = allocate(2 ** Math.ceil(Math.log2(count)));
          resources?.dispose(ledger);
          resources = next;
        }
        const buffers = resources;
        if (ledger?.tracking) buffers.track(ledger);
        const previous = renderer.getRenderObjectFunction();
        const submit = previous ?? renderer.renderObject.bind(renderer);
        const { autoClear } = renderer;
        let commands = buffers.first;
        const renderObject: NonNullable<typeof previous> = (...args) => {
          const [object, root, eye, geometry] = args;
          const main = root === scene && eye === camera && renderer.getRenderTarget() === target;
          const row = main && batches.entry(object);
          if (!row) {
            if (!main || commands === buffers.first) submit(...args);
            return;
          }
          const { indirect, indirectOffset } = geometry;
          geometry.setIndirect(commands.attribute, row.slot * commandWords * 4);
          try {
            submit(...args);
          } finally {
            // Other meshes may borrow the same geometry, including another view's shadow pass.
            geometry.setIndirect(indirect, indirectOffset);
          }
        };
        try {
          buffers.prepare(batches, camera, hierarchy, target, diagnostic?.computeDescriptor());
          renderer.setRenderObjectFunction(renderObject);
          renderer.render(scene, camera);
          renderer.setRenderObjectFunction(previous);
          hierarchy.build(reducer, target.depthTexture!, camera.reversedDepth, nearest);
          buffers.reveal(hierarchy, diagnostic?.computeDescriptor());
          commands = buffers.second;
          renderer.autoClear = false;
          renderer.setRenderTarget(target);
          renderer.setRenderObjectFunction(renderObject);
          renderer.render(scene, camera);
        } finally {
          renderer.autoClear = autoClear;
          renderer.setRenderObjectFunction(previous);
          renderer.setRenderTarget(target);
        }
        if (!diagnostic) return undefined;
        const report: SpatialOcclusionDiagnostic = { mode: "two-phase", testedBatches: count };
        diagnostic.recordOcclusion(buffers.stats, report);
        return report;
      },
      track(ledger) {
        resources?.track(ledger);
      },
      dispose(ledger) {
        resources?.dispose(ledger);
      },
    };
  };
}
