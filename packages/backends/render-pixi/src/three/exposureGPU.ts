import { ExternalTexture, HalfFloatType, LinearFilter, type Texture } from "three";
import type { WebGPURenderer } from "three/webgpu";
import type { ExposureMeter } from "./optics";

// Interpolate the two nearest bins to avoid a half-stop jump at bin boundaries.
const histogram = `@group(0) @binding(0) var scene: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> bins: array<atomic<u32>, 64>;
var<workgroup> localBins: array<atomic<u32>, 64>;

@compute @workgroup_size(8, 8)
fn meter(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  let size = textureDimensions(scene);
  if (all(id.xy < size)) {
    let c = textureLoad(scene, id.xy, 0);
    let y = dot(c.rgb, vec3f(0.2126, 0.7152, 0.0722)) / max(c.a, 1e-6);
    let index = clamp(log2(max(y, 1e-4)) * 2.0 + 28.0, 0.0, 63.0);
    let lo = u32(index);
    let r = (vec2f(id.xy) + 0.5) / vec2f(size) - 0.5;
    // Even a full-frame constant color must fit in a single u32 bin.
    let scale = min(255u, 0xffffffffu / (size.x * size.y));
    let weight = round(saturate(c.a) * (1.0 - dot(r,r)) * f32(scale));
    let high = round(weight * fract(index));
    atomicAdd(&localBins[lo], u32(weight - high));
    atomicAdd(&localBins[min(lo + 1u, 63u)], u32(high));
  }
  workgroupBarrier();
  let count = atomicLoad(&localBins[lane]);
  if (count != 0u) { atomicAdd(&bins[lane], count); }
}`;

const adaptation = `struct Settings { bounds: vec2f, speed: vec2f, seconds: f32 }
@group(0) @binding(0) var<storage, read> bins: array<u32, 64>;
@group(0) @binding(1) var<uniform> params: Settings;
@group(0) @binding(2) var previous: texture_2d<f32>;
@group(0) @binding(3) var outputEv: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(1)
fn adapt() {
  var sum = 0.0;
  var count = 0.0;
  for (var i = 0u; i < 64u; i++) {
    let weight = f32(bins[i]);
    sum += weight * (f32(i) * 0.5 - 14.0);
    count += weight;
  }
  // Empty coverage supplies no luminance sample. Hold the history or start neutral.
  var ev = 0.0;
  if (params.seconds >= 0.0) { ev = textureLoad(previous, vec2u(0), 0).r; }
  if (count > 0.0) {
    let wanted = clamp(log2(0.18) - sum / count, params.bounds.x, params.bounds.y);
    let rate = select(params.speed.y, params.speed.x, wanted > ev);
    if (params.seconds < 0.0) { ev = wanted; }
    else { ev = mix(ev, wanted, 1.0 - exp(-rate * params.seconds)); }
  }
  ev = clamp(ev, params.bounds.x, params.bounds.y);
  textureStore(outputEv, vec2u(0), vec4f(ev, 0.0, 0.0, 1.0));
}`;

/** Share compute pipelines across views. Each output keeps its own adaptation history. */
export function exposureGPU(renderer: WebGPURenderer, device: GPUDevice) {
  const pipeline = (code: string, entryPoint: string) =>
    device.createComputePipeline({
      label: entryPoint,
      layout: "auto",
      compute: { module: device.createShaderModule({ code }), entryPoint },
    });
  const measure = pipeline(histogram, "meter");
  const adapt = pipeline(adaptation, "adapt");
  const backend = renderer.backend as unknown as { get(source: Texture): { texture: GPUTexture } };
  return (): ExposureMeter => {
    const bins = device.createBuffer({
      size: 256,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const params = device.createBuffer({
      size: 24,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const values = new Float32Array(6);
    const states = [0, 1].map(() => {
      const resource = device.createTexture({
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      });
      const texture = new ExternalTexture(resource);
      texture.type = HalfFloatType;
      texture.generateMipmaps = false;
      texture.minFilter = LinearFilter;
      return { resource, texture, view: resource.createView() };
    });
    const adaptationGroups = states.map(({ view }, i) =>
      device.createBindGroup({
        layout: adapt.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: bins } },
          { binding: 1, resource: { buffer: params } },
          { binding: 2, resource: states[1 - i]!.view },
          { binding: 3, resource: view },
        ],
      }),
    );
    let current = 0;
    let last: GPUTexture | undefined;
    let input: GPUBindGroup | undefined;
    return {
      bytes: bins.size + params.size + 16,
      update(source, settings, seconds, reset) {
        const scene = backend.get(source).texture;
        if (last !== scene || !input) {
          input = device.createBindGroup({
            layout: measure.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: scene.createView() },
              { binding: 1, resource: { buffer: bins } },
            ],
          });
          last = scene;
        }
        values[0] = settings.minEv;
        values[1] = settings.maxEv;
        values[2] = settings.speedUp;
        values[3] = settings.speedDown;
        values[4] = reset ? -1 : seconds;
        device.queue.writeBuffer(params, 0, values);
        const commands = device.createCommandEncoder();
        commands.clearBuffer(bins);
        const pass = commands.beginComputePass();
        pass.setPipeline(measure);
        pass.setBindGroup(0, input);
        pass.dispatchWorkgroups(Math.ceil(scene.width / 8), Math.ceil(scene.height / 8));
        pass.setPipeline(adapt);
        pass.setBindGroup(0, adaptationGroups[current]!);
        pass.dispatchWorkgroups(1);
        pass.end();
        device.queue.submit([commands.finish()]);
        const result = states[current]!.texture;
        current = 1 - current;
        return result;
      },
      dispose() {
        for (const { texture, resource } of states) {
          texture.dispose();
          resource.destroy();
        }
        bins.destroy();
        params.destroy();
      },
    };
  };
}
