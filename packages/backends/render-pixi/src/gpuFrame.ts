import { BufferUsage } from "pixi.js";

import type { FrameScope } from "./device";

/** Bytes the buffer for uploads starts with. It doubles when a frame needs more. */
const FIRST_SIZE = 1 << 18;

/** Where a `writeBuffer` reads: offsets and sizes are in elements of a typed array, and in bytes of a buffer. */
function bytesOf(data: ArrayBuffer | ArrayBufferView, from = 0, size?: number): Uint8Array {
  const element = "BYTES_PER_ELEMENT" in data ? Number(data.BYTES_PER_ELEMENT) : 1;
  const [buffer, start] = ArrayBuffer.isView(data) ? [data.buffer, data.byteOffset] : [data, 0];
  const length = size === undefined ? data.byteLength - from * element : size * element;
  return new Uint8Array(buffer, start + from * element, length);
}

/**
 * Sends a frame to the GPU with one upload and one submit. Pixi submits after every `render`, of which a frame with
 * bloom has 14, and writes to its buffers between them.
 *
 * A write reaches the queue at once and a submit at the end would not, so every pass would read the last values. The
 * writes of a frame therefore go into one buffer, and commands in front of each `render` copy them from there. This
 * stands in front of the functions of the device, because Pixi has no other place for it.
 */
export class FrameSubmit implements FrameScope {
  private open = false;
  private readonly finished: GPUCommandBuffer[] = [];
  private readonly destroyed: (() => void)[] = [];
  /** Copies for the `render` that is being recorded. */
  private copies: GPUCommandEncoder | undefined;
  private bytes = new Uint8Array(FIRST_SIZE);
  private used = 0;
  private uploads: GPUBuffer;
  private readonly api: GPUQueue;

  constructor(private readonly device: GPUDevice) {
    const { queue } = device;
    // Not bound: tools may stand in front of the prototype later.
    this.api = Object.getPrototypeOf(queue) as GPUQueue;
    const { api } = this;
    this.uploads = this.createUploads();
    queue.submit = (buffers) => this.submit(buffers);
    queue.writeBuffer = (...args: Parameters<GPUQueue["writeBuffer"]>) => this.write(args);
    queue.writeTexture = (to, data, layout, size) => {
      this.beforeTexture();
      api.writeTexture.call(queue, to, data, layout, size as Iterable<number>);
    };
    queue.copyExternalImageToTexture = (from, to, size) => {
      this.beforeTexture();
      api.copyExternalImageToTexture.call(queue, from, to, size as Iterable<number>);
    };
    const createBuffer = device.createBuffer.bind(device);
    const createTexture = device.createTexture.bind(device);
    device.createBuffer = (descriptor) => this.outliveFrame(createBuffer(descriptor));
    device.createTexture = (descriptor) => this.outliveFrame(createTexture(descriptor));
  }

  begin(): void {
    this.open = true;
  }

  end(): void {
    this.open = false;
    this.flush();
    for (const destroy of this.destroyed) destroy();
    this.destroyed.length = 0;
  }

  private submit(buffers: Iterable<GPUCommandBuffer>): void {
    if (!this.open) {
      this.api.submit.call(this.device.queue, buffers);
      return;
    }
    this.finishCopies();
    this.finished.push(...buffers);
  }

  private write(args: Parameters<GPUQueue["writeBuffer"]>): void {
    if (!this.open) {
      this.api.writeBuffer.apply(this.device.queue, args);
      return;
    }
    const [buffer, to, data, from, size] = args;
    const bytes = bytesOf(data as ArrayBuffer | ArrayBufferView, from, size);
    const { length } = bytes;
    if (length === 0) return;
    if (this.used + length > this.bytes.length) this.grow(length);
    this.bytes.set(bytes, this.used);
    this.copies ??= this.device.createCommandEncoder();
    this.copies.copyBufferToBuffer(this.uploads, this.used, buffer, to, length);
    this.used += length;
  }

  /** Writes to textures do not wait for the submit, so what was drawn with the old picture has to go first. */
  private beforeTexture(): void {
    if (this.finished.length > 0) this.flush();
  }

  private finishCopies(): void {
    if (!this.copies) return;
    this.finished.push(this.copies.finish());
    this.copies = undefined;
  }

  private flush(): void {
    const { queue } = this.device;
    this.finishCopies();
    if (this.finished.length === 0) return;
    if (this.used > 0) {
      this.api.writeBuffer.call(queue, this.uploads, 0, this.bytes.buffer, 0, this.used);
    }
    this.api.submit.call(queue, this.finished);
    this.finished.length = 0;
    this.used = 0;
  }

  private grow(length: number): void {
    this.flush();
    this.bytes = new Uint8Array(Math.max(this.bytes.length * 2, 2 ** Math.ceil(Math.log2(length))));
    this.uploads.destroy();
    this.uploads = this.createUploads();
  }

  private createUploads(): GPUBuffer {
    const { COPY_SRC, COPY_DST } = BufferUsage;
    return this.device.createBuffer({
      label: "uploads of a frame",
      size: this.bytes.length,
      usage: COPY_SRC | COPY_DST,
    });
  }

  /** Commands that are not submitted yet may need it. */
  private outliveFrame<T extends GPUBuffer | GPUTexture>(object: T): T {
    const destroy = object.destroy.bind(object);
    object.destroy = () => {
      if (this.open) this.destroyed.push(destroy);
      else destroy();
      return undefined;
    };
    return object;
  }
}
