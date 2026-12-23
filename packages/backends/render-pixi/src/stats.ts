import { summarizeRenderDiagnostic, type RenderPassRecord, type RenderStats } from "@takten/render";
import { Texture, type TextureSource, type WebGLRenderer, type WebGPURenderer } from "pixi.js";

import type { PassTimestampRange } from "./diagnostics";

export { summarizeRenderDiagnostic };

type GpuRenderer = WebGLRenderer | WebGPURenderer;

/** 4 samples, as Pixi asks for, besides the texture they are resolved into. */
const MSAA_SAMPLES = 4;

export const bytesPerPixel = (format: string): number => {
  const [, channels = "rgba", bits = "8"] = /^(rgba|bgra|rg|r)(8|16|32)/.exec(format) ?? [];
  return (channels.length * Number(bits)) / 8;
};

function bytesOf(source: TextureSource): number {
  if (source.uploadMethodId === "compressed") {
    return (source.resource as Uint8Array[]).reduce((sum, level) => sum + level.byteLength, 0);
  }
  const bytes = source.pixelWidth * source.pixelHeight * bytesPerPixel(source.format);
  return source.mipLevelCount > 1 ? Math.round((bytes * 4) / 3) : bytes;
}

/** Bytes in the pixels that a `texImage2D` or `texSubImage2D` uploads. */
function pixelBytes(
  gl: WebGL2RenderingContext,
  size: readonly unknown[],
  rest: readonly unknown[],
): number {
  const [format, type, image] = rest;
  // Without an image it only makes room, and without a size that of the image counts.
  if (image === null) return 0;
  const { width, height } = image as ImageBitmap;
  const pixels = size.length === 0 ? width * height : Number(size[0]) * Number(size[1]);
  const channels = format === gl.RED ? 1 : format === gl.RG ? 2 : 4;
  return pixels * channels * (type === gl.FLOAT ? 4 : type === gl.HALF_FLOAT ? 2 : 1);
}

/**
 * Counts what reaches the GPU by standing in front of the functions of its API, because Pixi draws particles and
 * resolves MSAA past its own systems.
 */
export abstract class FrameCounter {
  protected draws = 0;
  protected indirect = 0;
  protected vertices = 0;
  protected passes = 0;
  protected targetSwitches = 0;
  protected maskSwitches = 0;
  protected uploadBytes = 0;
  protected programsCompiled = 0;
  private readonly restore: (() => void)[] = [];

  constructor(private readonly shown: GpuRenderer) {}

  get drawCount(): number {
    return this.draws;
  }

  get indirectDrawCount(): number {
    return this.indirect;
  }

  get vertexCount(): number {
    return this.vertices;
  }

  currentTimestampSlot?(): number;
  beginTimestamps?(): void;
  finishTimestamps?(): void;
  disarmTimestamps?(): void;
  readTimestamps?(passes: RenderPassRecord[], ranges: readonly PassTimestampRange[]): void;

  reset(): void {
    this.draws = 0;
    this.indirect = 0;
    this.vertices = 0;
    this.passes = 0;
    this.targetSwitches = 0;
    this.maskSwitches = 0;
    this.uploadBytes = 0;
    this.programsCompiled = 0;
  }

  write(stats: RenderStats, { drawn, culled }: Pick<RenderStats, "drawn" | "culled">): void {
    stats.drawn = drawn;
    stats.culled = culled;
    stats.draws = this.draws;
    stats.indirectDraws = this.indirect;
    stats.vertices = this.vertices;
    stats.passes = this.passes;
    stats.targetSwitches = this.targetSwitches;
    stats.maskSwitches = this.maskSwitches;
    stats.uploadBytes = this.uploadBytes;
    stats.programsCompiled = this.programsCompiled;
    stats.textureBytes = 0;
    stats.targetBytes = 0;
    const { texture, view } = this.shown;
    // Pixi leaves a null where a texture was freed.
    for (const source of texture.managedTextures as (TextureSource | null)[]) {
      if (!source || source === view.texture.source) continue;
      // WebGL has no texture for these, so WebGPU's are not counted either.
      if (source.format.startsWith("depth") || source.format.startsWith("stencil")) continue;
      const bytes = bytesOf(source);
      // Textures without a picture to upload are there to be drawn into, except the one that stands for none.
      if (source.uploadMethodId !== "unknown" || source === Texture.EMPTY.source)
        stats.textureBytes += bytes;
      else stats.targetBytes += source.antialias ? bytes * (1 + MSAA_SAMPLES) : bytes;
    }
  }

  stop(): void {
    for (const restore of this.restore) restore();
  }

  /** `seen` gets the arguments before the call, and `made` what it returned. */
  protected before<T extends object>(
    object: T,
    name: keyof T & string,
    seen: (...args: never[]) => void,
    made?: (result: never) => void,
  ): void {
    const own = object as Record<string, (...args: unknown[]) => unknown>;
    const call = own[name] as (...args: unknown[]) => unknown;
    const inherited = !Object.hasOwn(object, name);
    own[name] = (...args) => {
      (seen as (...args: unknown[]) => void)(...args);
      const result = call.apply(object, args);
      (made as ((result: unknown) => void) | undefined)?.(result);
      return result;
    };
    this.restore.push(() => {
      if (inherited) delete own[name];
      else own[name] = call;
    });
  }
}

export class GlFrameCounter extends FrameCounter {
  private target: WebGLFramebuffer | null = null;
  /** `undefined` until something is drawn. */
  private drawnInto: WebGLFramebuffer | null | undefined;

  constructor(renderer: WebGLRenderer) {
    super(renderer);
    const { gl } = renderer;
    this.before(gl, "drawArrays", (_mode, _first, count) => this.drew(count));
    this.before(gl, "drawElements", (_mode, count) => this.drew(count));
    this.before(gl, "drawArraysInstanced", (_mode, _first, count, n) => this.drew(count * n));
    this.before(gl, "drawElementsInstanced", (_mode, count, _type, _at, n) => this.drew(count * n));
    this.before(gl, "stencilFunc", () => this.maskSwitches++);
    this.before(gl, "scissor", () => this.maskSwitches++);
    this.before(gl, "linkProgram", () => this.programsCompiled++);
    this.before(gl, "bindFramebuffer", (target: number, framebuffer: WebGLFramebuffer | null) => {
      this.targetSwitches++;
      if (target !== gl.READ_FRAMEBUFFER) this.target = framebuffer;
    });
    this.before(gl, "bufferData", (_target, data: number | ArrayBufferView) => {
      if (typeof data !== "number") this.uploadBytes += data.byteLength;
    });
    this.before(gl, "bufferSubData", (_target, _to, data: Uint8Array, _from, length: number) => {
      this.uploadBytes += length ? length * data.BYTES_PER_ELEMENT : data.byteLength;
    });
    this.before(gl, "compressedTexImage2D", (...args: unknown[]) => {
      this.uploadBytes += (args[6] as Uint8Array).byteLength;
    });
    this.before(gl, "texImage2D", (...args) => {
      const sized = args.length > 6;
      this.uploadBytes += pixelBytes(gl, sized ? args.slice(3, 5) : [], args.slice(sized ? 6 : 3));
    });
    this.before(gl, "texSubImage2D", (...args) => {
      const sized = args.length > 7;
      this.uploadBytes += pixelBytes(gl, sized ? args.slice(4, 6) : [], args.slice(sized ? 6 : 4));
    });
  }

  override reset(): void {
    super.reset();
    this.drawnInto = undefined;
  }

  private drew(vertices: number): void {
    this.draws++;
    this.vertices += vertices;
    if (this.drawnInto === this.target) return;
    this.drawnInto = this.target;
    this.passes++;
  }
}
