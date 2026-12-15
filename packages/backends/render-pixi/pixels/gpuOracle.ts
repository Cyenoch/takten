import type { RenderStats } from "@takten/render";

import { GlOracle } from "./glOracle";
import { BACKEND } from "./scene";

type Expected = Omit<RenderStats, "drawn" | "culled">;
type Method = (this: unknown, ...args: never[]) => unknown;

const BYTES: Record<string, number> = {
  rgba8unorm: 4,
  bgra8unorm: 4,
  rgba16float: 8,
  r32float: 4,
};

function bytesOf({ format, width, height }: GPUTexture): number {
  const block = /^astc-(\d+)x(\d+)/.exec(format);
  if (block) return Math.ceil(width / Number(block[1])) * Math.ceil(height / Number(block[2])) * 16;
  const bytes = BYTES[format];
  if (bytes === undefined) throw new Error(`[pixels] texture format ${format}`);
  return width * height * bytes;
}

/** `GlOracle` for WebGPU: works out `RenderApi.stats` from the calls on the prototypes of its classes. */
export class GpuOracle {
  private readonly restore: (() => void)[] = [];
  private readonly textures = new Set<GPUTexture>();
  private readonly textureOf = new WeakMap<GPUTextureView, GPUTexture>();
  /** Textures that the GPU fills itself. Not the multisampled picture of the canvas, which the engine does not count. */
  private readonly attached = new Set<GPUTexture>();
  private readonly ofCanvas = new Set<GPUTexture>();
  private passes: { pass: unknown; draws: number[] }[] = [];
  private masks = 0;
  private uploads = 0;
  private pipelines = 0;

  constructor() {
    const draw = (pass: unknown, [count, instances = 1]: number[]) =>
      this.passes.find((p) => p.pass === pass)?.draws.push((count as number) * instances);
    this.after(GPURenderPassEncoder.prototype, "draw", draw);
    this.after(GPURenderPassEncoder.prototype, "drawIndexed", draw);
    this.after(GPURenderPassEncoder.prototype, "setStencilReference", () => this.masks++);
    this.after(GPURenderPassEncoder.prototype, "setScissorRect", () => this.masks++);
    this.after(GPUCommandEncoder.prototype, "beginRenderPass", (_encoder, [descriptor], pass) => {
      this.passes.push({ pass, draws: [] });
      const { colorAttachments } = descriptor as unknown as GPURenderPassDescriptor;
      for (const attachment of colorAttachments) {
        if (!attachment) continue;
        const texture = this.textureOf.get(attachment.view as GPUTextureView);
        const resolved = attachment.resolveTarget as GPUTextureView | undefined;
        if (!texture) continue;
        if (resolved && !this.textures.has(this.textureOf.get(resolved) as GPUTexture)) {
          this.ofCanvas.add(texture);
        } else this.attached.add(texture);
        const into = resolved && this.textureOf.get(resolved);
        if (into) this.attached.add(into);
      }
    });
    // With MSAA, Pixi copies a picture aside before a second pass draws onto it.
    this.after(GPUCommandEncoder.prototype, "copyTextureToTexture", (_encoder, args) => {
      const { texture } = args[1] as unknown as GPUTexelCopyTextureInfo;
      this.attached.add(texture);
    });
    this.after(GPUTexture.prototype, "createView", (texture, _args, view) =>
      this.textureOf.set(view as GPUTextureView, texture as GPUTexture),
    );
    this.after(GPUTexture.prototype, "destroy", (t) => this.textures.delete(t as GPUTexture));
    this.after(GPUDevice.prototype, "createTexture", (_device, _args, texture) =>
      this.textures.add(texture as GPUTexture),
    );
    this.after(GPUDevice.prototype, "createRenderPipeline", () => this.pipelines++);
    this.after(GPUDevice.prototype, "createBuffer", (_device, [descriptor]) => {
      const { mappedAtCreation, size } = descriptor as unknown as GPUBufferDescriptor;
      if (mappedAtCreation) this.uploads += size;
    });
    this.after(GPUQueue.prototype, "writeBuffer", (_queue, args) => {
      const [, , data, from = 0, size] = args as unknown as [0, 0, Uint8Array, number?, number?];
      const element = data.BYTES_PER_ELEMENT ?? 1;
      this.uploads += (size ?? data.byteLength / element - from) * element;
    });
    this.after(GPUQueue.prototype, "writeTexture", (_queue, args) => {
      this.uploads += (args[1] as unknown as Uint8Array).byteLength;
    });
    this.after(GPUQueue.prototype, "copyExternalImageToTexture", (_queue, args) => {
      const { width, height } = args[2] as unknown as { width: number; height: number };
      this.uploads += width * height * 4;
    });
  }

  stop(): void {
    for (const restore of this.restore) restore();
  }

  restart(): void {
    this.passes = [];
    this.masks = this.uploads = this.pipelines = 0;
  }

  expected(): Expected {
    const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
    const kept = [...this.textures].filter(
      (t) => !this.ofCanvas.has(t) && !/depth|stencil/.test(t.format),
    );
    const bytes = (textures: GPUTexture[]) => sum(textures.map((t) => bytesOf(t) * t.sampleCount));
    return {
      draws: sum(this.passes.map((p) => p.draws.length)),
      vertices: sum(this.passes.flatMap((p) => p.draws)),
      passes: this.passes.filter((p) => p.draws.length > 0).length,
      targetSwitches: this.passes.length,
      maskSwitches: this.masks,
      uploadBytes: this.uploads,
      programsCompiled: this.pipelines,
      textureBytes: bytes(kept.filter((t) => !this.attached.has(t))),
      targetBytes: bytes(kept.filter((t) => this.attached.has(t))),
    };
  }

  private after<T extends object>(
    prototype: T,
    name: keyof T & string,
    seen: (self: unknown, args: number[], result: unknown) => void,
  ): void {
    const methods = prototype as Record<string, Method>;
    const original = methods[name] as Method;
    methods[name] = function (this: unknown, ...args: never[]) {
      const result = original.apply(this, args);
      seen(this, args, result);
      return result;
    };
    this.restore.push(() => (methods[name] = original));
  }
}

/** What counts the calls of the API that the suite draws with. */
export const createOracle = (): GlOracle | GpuOracle =>
  BACKEND === "webgpu" ? new GpuOracle() : new GlOracle();
