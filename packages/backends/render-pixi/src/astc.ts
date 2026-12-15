import { blockDataMap, type TEXTURE_FORMATS } from "pixi.js";

const HEADER = 16;
const MAGIC = 0x5ca1ab13;
/** Bytes of a block, whatever its size in pixels. */
const BLOCK = 16;

/** `width` and `height` are those of the image; the texture on the GPU is made of whole blocks. */
export interface AstcImage {
  readonly width: number;
  readonly height: number;
  readonly texture: {
    readonly width: number;
    readonly height: number;
    readonly format: TEXTURE_FORMATS;
    readonly resource: Uint8Array[];
  };
}

/** Reads what `Platform.compressedTexture` gives; `path` is for the error. */
export function astcFile(file: Uint8Array<ArrayBuffer>, path: string): AstcImage {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  if (file.byteLength < HEADER || view.getUint32(0, true) !== MAGIC) {
    throw new Error(`[render-pixi] the compressed form of "${path}" is not an .astc file`);
  }
  const size = (at: number) => view.getUint16(at, true) | (view.getUint8(at + 2) << 16);
  const [width, height] = [size(7), size(10)];
  const [blockWidth, blockHeight] = [view.getUint8(4), view.getUint8(5)];
  const blocks = file.subarray(HEADER);
  const columns = Math.ceil(width / blockWidth);
  const rows = Math.ceil(height / blockHeight);
  const expected = columns * rows * BLOCK;
  // The GPU would only note an error, and the image would stay black.
  if (blocks.byteLength !== expected) {
    throw new Error(
      `[render-pixi] the compressed form of "${path}" has ${blocks.byteLength} bytes of blocks, but ${width}x${height} pixels in blocks of ${blockWidth}x${blockHeight} need ${expected}`,
    );
  }
  const format = `astc-${blockWidth}x${blockHeight}-unorm` as TEXTURE_FORMATS;
  // Pixi's WebGPU upload only knows blocks of 4x4 and takes others for plain pixels.
  blockDataMap[format] ??= { blockBytes: BLOCK, blockWidth, blockHeight };
  const texture = { width: columns * blockWidth, height: rows * blockHeight };
  return { width, height, texture: { ...texture, format, resource: [blocks] } };
}
