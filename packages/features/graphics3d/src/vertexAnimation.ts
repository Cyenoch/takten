import type { App } from "@takten/core";
import { xxHash32Words } from "@takten/math";

export interface VertexAnimationClip3D {
  /** Index in the compiled model's clip table. The last sample includes the endpoint. */
  readonly index: number;
  readonly firstFrame: number;
  readonly frames: number;
  /** Model-space bounds over all decoded vertices and all interpolated samples. */
  readonly min: Float32Array;
  readonly max: Float32Array;
  readonly deltaMin: Float32Array;
  readonly deltaSpan: Float32Array;
}

export interface VertexAnimationPart3D {
  readonly vertices: number;
  /** Interleaved RGBA16F position, normal and optional tangent deltas. */
  readonly texels: number;
  readonly width: number;
  readonly rowsPerFrame: number;
  readonly data: Uint16Array;
}

export interface VertexAnimation3D {
  /** The first compiled buffer path includes the delivery's content revision. */
  readonly source: string;
  readonly scene: number;
  readonly clips: readonly VertexAnimationClip3D[];
  readonly parts: readonly VertexAnimationPart3D[];
}

// TKVA, version, UTF-16 path length, scene, clip count, primitive count.
// A trailing checksum covers the header, clip bounds and all texture data.
const magic = 0x41564b54;
const header = 6;
const clipWords = 14;
const partWords = 3;

export function encodeVertexAnimation3D({ source, scene, clips, parts }: VertexAnimation3D) {
  const prefix = header + Math.ceil(source.length / 2);
  const length =
    prefix +
    clips.length * clipWords +
    parts.reduce((n, part) => n + partWords + part.data.length / 2, 0);
  const words = new Uint32Array(length + 1);
  const floats = new Float32Array(words.buffer);
  const shorts = new Uint16Array(words.buffer);
  words.set([magic, 1, source.length, scene, clips.length, parts.length]);
  for (let i = 0; i < source.length; i++) shorts[header * 2 + i] = source.charCodeAt(i);
  let at = prefix;
  for (const clip of clips) {
    words.set([clip.index, clip.frames], at);
    for (const values of [clip.min, clip.max, clip.deltaMin, clip.deltaSpan]) {
      floats.set(values, at + 2);
      at += 3;
    }
    at += 2;
  }
  for (const part of parts) {
    words.set([part.vertices, part.texels, part.width], at);
    at += partWords;
    shorts.set(part.data, 2 * at);
    at += part.data.length / 2;
  }
  words[at] = xxHash32Words(words.subarray(0, at));
  return new Uint8Array(words.buffer);
}

/** The app owns the immutable bytes. A renderer can borrow each primitive's image directly. */
export function readVertexAnimation3D(input: Uint8Array, name: string): VertexAnimation3D {
  const fail = (reason: string): never => {
    throw new Error("[graphics3D] " + name + ": invalid vertex animation " + reason);
  };
  if (input.byteLength % 4 || input.byteLength < (header + 1) * 4) fail("length");
  const bytes = input.byteOffset % 4 ? Uint8Array.from(input) : input;
  const length = bytes.byteLength / 4 - 1;
  const words = new Uint32Array(bytes.buffer, bytes.byteOffset, length);
  const floats = new Float32Array(bytes.buffer, bytes.byteOffset, length);
  const shorts = new Uint16Array(bytes.buffer, bytes.byteOffset, length * 2);
  if (words[0] !== magic || words[1] !== 1) fail("header");
  if (xxHash32Words(words) !== new Uint32Array(bytes.buffer, bytes.byteOffset + length * 4, 1)[0])
    fail("checksum");
  const characters = words[2]!,
    scene = words[3]!,
    count = words[4]!,
    primitives = words[5]!;
  let at = header + Math.ceil(characters / 2);
  if (
    !characters ||
    !count ||
    !primitives ||
    at + count * clipWords + primitives * partWords > length
  )
    fail("table");
  let source = "";
  for (const code of shorts.subarray(header * 2, header * 2 + characters))
    source += String.fromCharCode(code);
  const clips: VertexAnimationClip3D[] = [];
  let firstFrame = 0;
  const seen = new Set<number>();
  for (let i = 0; i < count; i++) {
    const index = words[at]!,
      frames = words[at + 1]!;
    const min = floats.subarray(at + 2, at + 5),
      max = floats.subarray(at + 5, at + 8);
    const deltaMin = floats.subarray(at + 8, at + 11),
      deltaSpan = floats.subarray(at + 11, at + 14);
    if (
      frames < 2 ||
      seen.has(index) ||
      !floats.subarray(at + 2, at + clipWords).every(Number.isFinite) ||
      min.some((value, axis) => value > max[axis]!) ||
      deltaSpan.some((value) => value < 0)
    )
      fail("clip " + i);
    seen.add(index);
    clips.push({ index, firstFrame, frames, min, max, deltaMin, deltaSpan });
    at += clipWords;
    firstFrame += frames;
  }
  const parts: VertexAnimationPart3D[] = [];
  for (let i = 0; i < primitives; i++) {
    const vertices = words[at]!,
      texels = words[at + 1]!,
      width = words[at + 2]!;
    at += partWords;
    const rowsPerFrame = Math.ceil((vertices * texels) / width);
    const end = at + 2 * width * rowsPerFrame * firstFrame;
    if (!vertices || (texels !== 2 && texels !== 3) || !width || end > length)
      fail("primitive " + i);
    const data = shorts.subarray(2 * at, 2 * end);
    if (data.some((value) => (value & 0x7c00) === 0x7c00))
      fail("non-finite texel in primitive " + i);
    parts.push({ vertices, texels, width, rowsPerFrame, data });
    at = end;
  }
  if (at !== length) fail("trailing data");
  return { source, scene, clips, parts };
}

const sources = new WeakMap<App, ReadonlyMap<string, VertexAnimation3D>>();

export function registerVertexAnimations(app: App, files?: Readonly<Record<string, Uint8Array>>) {
  if (!files) return;
  const entries = new Map<string, VertexAnimation3D>();
  for (const [path, bytes] of Object.entries(files))
    entries.set(path, readVertexAnimation3D(bytes, path));
  sources.set(app, entries);
}

export function tryVertexAnimation3D(app: App, path: string) {
  return sources.get(app)?.get(path);
}
