import type { RenderStats } from "@takten/render";

type Call = readonly [name: string, args: readonly unknown[]];
type Gl = WebGL2RenderingContext;

const BYTES: Record<string, number> = {
  RGBA8: 4,
  RGBA: 4,
  RGBA16F: 8,
  RGBA32F: 16,
  R8: 1,
  R32F: 4,
};

/**
 * Writes down every WebGL call under the engine, on the prototype of the context, and works out from that list
 * what `RenderApi.stats` should say.
 */
export class GlOracle {
  private calls: Call[] = [];
  private readonly originals = new Map<string, unknown>();
  private readonly bound = new Map<number, WebGLTexture | null>();
  private unit = 0;
  private renderbuffer: WebGLRenderbuffer | null = null;
  private readonly textures = new Map<WebGLTexture, number>();
  private readonly multisampled = new Map<WebGLRenderbuffer, number>();
  private readonly attached = new Set<WebGLTexture>();

  constructor() {
    const proto = WebGL2RenderingContext.prototype as unknown as Record<string, unknown>;
    for (const name of Object.getOwnPropertyNames(proto)) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, name);
      if (typeof descriptor?.value !== "function" || name === "constructor") continue;
      const original = descriptor.value as (...args: unknown[]) => unknown;
      this.originals.set(name, original);
      const record = (gl: Gl, args: unknown[]) => {
        this.calls.push([name, args]);
        this.follow(gl, name, args);
      };
      proto[name] = function (this: Gl, ...args: unknown[]) {
        record(this, args);
        return original.apply(this, args);
      };
    }
  }

  stop(): void {
    Object.assign(WebGL2RenderingContext.prototype, Object.fromEntries(this.originals));
  }

  restart(): void {
    this.calls = [];
  }

  expected(): Omit<RenderStats, "drawn" | "culled"> {
    const { calls } = this;
    const count = (...names: string[]) => calls.filter(([name]) => names.includes(name)).length;
    const of = (name: string) => calls.filter((c) => c[0] === name).map((c) => c[1] as number[]);
    const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
    const passes: unknown[] = [];
    let target: unknown = null;
    for (const [name, args] of calls) {
      if (name === "bindFramebuffer" && args[0] !== WebGL2RenderingContext.READ_FRAMEBUFFER) {
        target = args[1];
      }
      const draws = name.startsWith("drawArrays") || name.startsWith("drawElements");
      if (draws && (passes.length === 0 || passes.at(-1) !== target)) passes.push(target);
    }
    const pictures = [...of("texImage2D"), ...of("texSubImage2D")] as unknown[][];
    return {
      draws: count("drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced"),
      vertices:
        sum(of("drawArrays").map((a) => a[2] as number)) +
        sum(of("drawElements").map((a) => a[1] as number)) +
        sum(of("drawArraysInstanced").map((a) => (a[2] as number) * (a[3] as number))) +
        sum(of("drawElementsInstanced").map((a) => (a[1] as number) * (a[4] as number))),
      passes: passes.length,
      targetSwitches: count("bindFramebuffer"),
      maskSwitches: count("stencilFunc", "scissor"),
      uploadBytes:
        sum(
          of("bufferData").map((a) =>
            typeof a[1] === "number" ? 0 : (a[1] as unknown as ArrayBufferView).byteLength,
          ),
        ) +
        sum(
          of("bufferSubData").map((a) => {
            const [, , data, , length] = a as unknown as [0, 0, Uint8Array, number?, number?];
            return (length || data.length) * data.BYTES_PER_ELEMENT;
          }),
        ) +
        sum(pictures.map((a) => imageBytes(a.at(-1)))),
      programsCompiled: count("linkProgram"),
      textureBytes: sum([...this.textures].map(([t, n]) => (this.attached.has(t) ? 0 : n))),
      targetBytes:
        sum([...this.textures].map(([t, n]) => (this.attached.has(t) ? n : 0))) +
        sum([...this.multisampled.values()]),
    };
  }

  private follow(gl: Gl, name: string, args: readonly unknown[]): void {
    const texture = this.bound.get(this.unit);
    switch (name) {
      case "activeTexture":
        this.unit = args[0] as number;
        break;
      case "bindTexture":
        this.bound.set(this.unit, args[1] as WebGLTexture | null);
        break;
      case "deleteTexture":
        this.textures.delete(args[0] as WebGLTexture);
        break;
      case "texImage2D": {
        if (!texture || args[1] !== 0) break;
        const image = args.at(-1) as ImageBitmap;
        const sized = args.length > 6;
        const [width, height] = sized
          ? (args.slice(3, 5) as number[])
          : [image.width, image.height];
        const bytes = BYTES[formatName(gl, args[2] as number)];
        if (bytes === undefined) throw new Error(`[pixels] texture format ${args[2]}`);
        this.textures.set(texture, (width as number) * (height as number) * bytes);
        break;
      }
      case "framebufferTexture2D":
        if (args[3]) this.attached.add(args[3] as WebGLTexture);
        break;
      case "bindRenderbuffer":
        this.renderbuffer = args[1] as WebGLRenderbuffer | null;
        break;
      case "deleteRenderbuffer":
        this.multisampled.delete(args[0] as WebGLRenderbuffer);
        break;
      case "renderbufferStorageMultisample": {
        const bytes = BYTES[formatName(gl, args[2] as number)];
        // Depth and stencil are not counted.
        if (!this.renderbuffer || bytes === undefined) break;
        const [samples, , width, height] = args.slice(1) as [number, number, number, number];
        this.multisampled.set(this.renderbuffer, samples * width * height * bytes);
        break;
      }
    }
  }
}

const formatName = (gl: Gl, value: number): string =>
  Object.keys(BYTES).find((name) => gl[name as "RGBA8"] === value) ?? "";

/** Uploads of the engine are RGBA, 8 bits each, whole images or exactly sized arrays. */
function imageBytes(image: unknown): number {
  if (image === null) return 0;
  if (ArrayBuffer.isView(image)) return image.byteLength;
  const { width, height } = image as ImageBitmap;
  return width * height * 4;
}
