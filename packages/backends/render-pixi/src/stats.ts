import {
  summarizeRenderDiagnostic,
  type GpuTimingUnavailableReason,
  type RenderPassRecord,
  type RenderStats,
  type SpatialLightingCost,
  type PhysicalResourceLedger,
} from "@takten/render";
import { Texture, type TextureSource, type WebGLRenderer, type WebGPURenderer } from "pixi.js";

import type { PassTimestampRange } from "./diagnostics";
import { textureUploadOwners } from "./textures";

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

export interface TimestampReadResult {
  readonly gpuMs?: number;
  readonly disjoint?: boolean;
  readonly unavailable?: GpuTimingUnavailableReason;
  readonly passGpuMs?: ReadonlyMap<number, number>;
  readonly shadowGpuMs?: ReadonlyMap<Readonly<SpatialLightingCost>, number>;
}

/**
 * Counts what reaches the GPU by standing in front of the functions of its API, because Pixi draws particles and
 * resolves MSAA past its own systems.
 */
export abstract class FrameCounter {
  protected draws = 0;
  protected indirect = 0;
  protected vertices = 0;
  protected triangles = 0;
  get triangleCount() {
    return this.triangles;
  }
  protected passes = 0;
  protected targetSwitches = 0;
  protected maskSwitches = 0;
  protected uploadBytes = 0;
  private uploads: { owner: string; bytes: number; id: number }[] | undefined;

  protected uploaded(source: unknown, bytes: number) {
    this.uploadBytes += bytes;
    if (!source || typeof source !== "object" || !bytes) return;
    const owner = textureUploadOwners.get(source);
    if (owner && (this.uploads?.length ?? 0) < 64) (this.uploads ??= []).push({ ...owner, bytes });
  }
  protected programsCompiled = 0;
  private readonly restore: (() => void)[] = [];

  constructor(private readonly shown: GpuRenderer) {}

  get drawCount(): number {
    return this.draws;
  }

  get compilationCount(): number {
    return this.programsCompiled;
  }

  get indirectDrawCount(): number {
    return this.indirect;
  }

  get passCount(): number {
    return this.passes;
  }

  get vertexCount(): number {
    return this.vertices;
  }

  get supportsGpuTiming(): boolean {
    return false;
  }

  get hasPendingTimestamps(): boolean {
    return false;
  }

  currentTimestampSlot?(): number;
  beginTimestamps?(): void;
  finishTimestamps?(): void;
  disarmTimestamps?(): void;
  pollTimestamps?(): void;
  cancelTimestamp?(frameSeq: number): void;
  cancelAllTimestamps?(reason?: "expired" | "interrupted"): void;
  readTimestamps?(
    passes: RenderPassRecord[],
    ranges: readonly PassTimestampRange[],
    onComplete?: (result: TimestampReadResult) => void,
    frameSeq?: number,
  ): void;

  reset(): void {
    this.draws = 0;
    this.indirect = 0;
    this.vertices = 0;
    this.triangles = 0;
    this.passes = 0;
    this.targetSwitches = 0;
    this.maskSwitches = 0;
    this.uploadBytes = 0;
    this.uploads = undefined;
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
    stats.textureUploads = this.uploads;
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

interface ExtDisjointTimerQueryWebGL2 {
  readonly TIME_ELAPSED_EXT: number;
  readonly GPU_DISJOINT_EXT: number;
}

const MAX_PENDING_GL_QUERIES = 600;
const MAX_GL_ASYNC_POLLS = 60;

export class GlFrameCounter extends FrameCounter {
  private readonly gl: WebGL2RenderingContext;
  private timerCanvas?: WebGLRenderer["canvas"];
  private target: WebGLFramebuffer | null = null;
  /** `undefined` until something is drawn. */
  private drawnInto: WebGLFramebuffer | null | undefined;
  private timerExtChecked = false;
  private timerExt: ExtDisjointTimerQueryWebGL2 | null = null;
  private activeQuery: WebGLQuery | null = null;
  private endedQuery: WebGLQuery | null = null;
  private stopped = false;
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingQueries: {
    readonly frameSeq: number;
    readonly query: WebGLQuery;
    readonly onComplete: (result: TimestampReadResult) => void;
    polls: number;
  }[] = [];

  constructor(private readonly renderer: WebGLRenderer) {
    super(renderer);
    const { gl } = renderer;
    this.gl = gl;
    this.before(gl, "drawArrays", (mode, _first, count) => this.drew(mode, count));
    this.before(gl, "drawElements", (mode, count) => this.drew(mode, count));
    this.before(gl, "drawArraysInstanced", (mode, _first, count, n) => this.drew(mode, count, n));
    this.before(gl, "drawElementsInstanced", (mode, count, _type, _at, n) =>
      this.drew(mode, count, n),
    );
    this.before(gl, "stencilFunc", () => this.maskSwitches++);
    this.before(gl, "scissor", () => this.maskSwitches++);
    this.before(gl, "linkProgram", () => this.programsCompiled++);
    let readTarget: WebGLFramebuffer | null = null;
    this.before(gl, "bindFramebuffer", (target: number, framebuffer: WebGLFramebuffer | null) => {
      this.targetSwitches++;
      if (target !== gl.READ_FRAMEBUFFER) this.target = framebuffer;
      if (target !== gl.DRAW_FRAMEBUFFER) readTarget = framebuffer;
    });
    // Three renders successive mip levels into a single scratch framebuffer.
    // Replacing its color image starts a new pass even without another bind.
    const images = new WeakMap<
      WebGLFramebuffer,
      { texture: WebGLTexture | null; face: number; level: number }
    >();
    const attach: WebGL2RenderingContext["framebufferTexture2D"] = (
      target,
      attachment,
      face,
      texture,
      level,
    ) => {
      const buffer = target === gl.READ_FRAMEBUFFER ? readTarget : this.target;
      if (!buffer || attachment !== gl.COLOR_ATTACHMENT0) return;
      const last = images.get(buffer);
      if (last?.texture === texture && last.face === face && last.level === level) return;
      images.set(buffer, { texture, face, level });
      if (buffer === this.drawnInto) this.drawnInto = undefined;
    };
    this.before(gl, "framebufferTexture2D", attach);
    this.before(gl, "bufferData", (_target, data: number | ArrayBufferView) => {
      if (typeof data !== "number") this.uploadBytes += data.byteLength;
    });
    this.before(gl, "bufferSubData", (_target, _to, data: Uint8Array, _from, length: number) => {
      this.uploadBytes += length ? length * data.BYTES_PER_ELEMENT : data.byteLength;
    });
    this.before(gl, "compressedTexImage2D", (...args: unknown[]) => {
      this.uploaded(args[6], (args[6] as Uint8Array).byteLength);
    });
    this.before(gl, "texImage2D", (...args) => {
      const sized = args.length > 6;
      this.uploaded(
        args[sized ? 8 : 5],
        pixelBytes(gl, sized ? args.slice(3, 5) : [], args.slice(sized ? 6 : 3)),
      );
    });
    this.before(gl, "texSubImage2D", (...args) => {
      const sized = args.length > 7;
      this.uploaded(
        args[sized ? 8 : 6],
        pixelBytes(gl, sized ? args.slice(4, 6) : [], args.slice(sized ? 6 : 4)),
      );
    });
  }

  override reset(): void {
    super.reset();
    this.drawnInto = undefined;
  }

  override get supportsGpuTiming(): boolean {
    return this.resolveTimerExt() !== null;
  }

  override get hasPendingTimestamps(): boolean {
    return this.activeQuery !== null || this.endedQuery !== null || this.pendingQueries.length > 0;
  }

  private resolveTimerExt(): ExtDisjointTimerQueryWebGL2 | null {
    if (!this.timerExtChecked) {
      this.timerExtChecked = true;
      try {
        this.timerExt =
          (this.gl.getExtension(
            "EXT_disjoint_timer_query_webgl2",
          ) as ExtDisjointTimerQueryWebGL2 | null) ?? null;
      } catch {
        this.timerExt = null;
      }
      if (this.timerExt) {
        this.timerCanvas = this.renderer.canvas ?? this.gl.canvas;
        this.timerCanvas.addEventListener?.("webglcontextlost", this.onLoss);
      }
    }
    return this.timerExt;
  }

  override beginTimestamps(): void {
    const ext = this.resolveTimerExt();
    if (!ext || typeof this.gl.createQuery !== "function") return;
    const query = this.gl.createQuery();
    if (!query) return;
    this.gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
    this.activeQuery = query;
  }

  override finishTimestamps(): void {
    if (!this.activeQuery || !this.timerExt) return;
    this.gl.endQuery(this.timerExt.TIME_ELAPSED_EXT);
    this.endedQuery = this.activeQuery;
    this.activeQuery = null;
  }

  override disarmTimestamps(): void {
    this.finishTimestamps();
    if (this.endedQuery) {
      this.gl.deleteQuery(this.endedQuery);
      this.endedQuery = null;
    }
  }

  override readTimestamps(
    _passes: RenderPassRecord[],
    _ranges: readonly PassTimestampRange[],
    onComplete?: (result: TimestampReadResult) => void,
    frameSeq = -1,
  ): void {
    const query = this.endedQuery;
    this.endedQuery = null;
    if (!query) {
      onComplete?.({ unavailable: "unsupported" });
      return;
    }
    if (!onComplete) {
      this.gl.deleteQuery(query);
      return;
    }
    while (this.pendingQueries.length >= MAX_PENDING_GL_QUERIES) {
      const oldest = this.pendingQueries.shift()!;
      this.gl.deleteQuery(oldest.query);
      oldest.onComplete({ unavailable: "expired" });
    }
    this.pendingQueries.push({ frameSeq, query, onComplete, polls: 0 });
    this.pollPendingQueries();
    if (this.pendingQueries.length > 0) this.scheduleAsyncPoll();
  }

  override pollTimestamps(): void {
    this.pollPendingQueries();
  }

  override cancelTimestamp(frameSeq: number): void {
    for (let i = this.pendingQueries.length - 1; i >= 0; i--) {
      const entry = this.pendingQueries[i]!;
      if (entry.frameSeq !== frameSeq) continue;
      this.pendingQueries.splice(i, 1);
      this.gl.deleteQuery(entry.query);
    }
    if (this.pendingQueries.length === 0) this.clearAsyncPoll();
  }

  override cancelAllTimestamps(reason: "expired" | "interrupted" = "interrupted"): void {
    this.clearAsyncPoll();
    this.disarmTimestamps();
    const pending = this.pendingQueries.splice(0, this.pendingQueries.length);
    for (let i = 0; i < pending.length; i++) {
      const entry = pending[i]!;
      this.gl.deleteQuery(entry.query);
      entry.onComplete({ unavailable: reason });
    }
  }

  // The host destroys all queries on loss. Pixi's contextChange runs after restoration,
  // when deleting even an old query from the same canvas is an INVALID_OPERATION.
  private readonly onLoss = () => {
    this.clearAsyncPoll();
    this.activeQuery = this.endedQuery = null;
    this.timerExt = null;
    const pending = this.pendingQueries.splice(0);
    for (const entry of pending) entry.onComplete({ unavailable: "loss" });
  };

  private scheduleAsyncPoll(): void {
    if (this.stopped || this.pollTimer !== undefined || this.pendingQueries.length === 0) return;
    if (typeof setTimeout !== "function") return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      if (this.stopped) return;
      this.pollPendingQueries(true);
      if (this.pendingQueries.length > 0) this.scheduleAsyncPoll();
    }, 4);
  }

  private clearAsyncPoll(): void {
    if (this.pollTimer !== undefined && typeof clearTimeout === "function") {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private pollPendingQueries(fromTimer = false): void {
    const ext = this.timerExt;
    if (!ext || this.pendingQueries.length === 0) {
      this.clearAsyncPoll();
      return;
    }
    for (let i = 0; i < this.pendingQueries.length;) {
      const entry = this.pendingQueries[i]!;
      const available = this.gl.getQueryParameter(entry.query, this.gl.QUERY_RESULT_AVAILABLE);
      if (!available) {
        if (fromTimer && ++entry.polls >= MAX_GL_ASYNC_POLLS) {
          this.pendingQueries.splice(i, 1);
          this.gl.deleteQuery(entry.query);
          entry.onComplete({ unavailable: "expired" });
          continue;
        }
        i++;
        continue;
      }
      const disjoint = Boolean(this.gl.getParameter(ext.GPU_DISJOINT_EXT));
      const elapsedNs = Number(this.gl.getQueryParameter(entry.query, this.gl.QUERY_RESULT));
      this.gl.deleteQuery(entry.query);
      this.pendingQueries.splice(i, 1);
      if (disjoint) entry.onComplete({ disjoint: true });
      else entry.onComplete({ gpuMs: elapsedNs / 1_000_000 });
    }
    if (this.pendingQueries.length === 0) this.clearAsyncPoll();
  }

  override stop(): void {
    this.stopped = true;
    this.timerCanvas?.removeEventListener?.("webglcontextlost", this.onLoss);
    this.cancelAllTimestamps("interrupted");
    super.stop();
  }

  private drew(mode: number, vertices: number, instances = 1): void {
    this.draws++;
    this.vertices += vertices * instances;
    if (mode === this.gl.TRIANGLES) this.triangles += Math.floor(vertices / 3) * instances;
    else if (mode === this.gl.TRIANGLE_STRIP || mode === this.gl.TRIANGLE_FAN)
      this.triangles += Math.max(0, vertices - 2) * instances;
    if (this.drawnInto === this.target) return;
    this.drawnInto = this.target;
    this.passes++;
  }
}

/** Three and Pixi own the FBOs. Observe the actual handles, including resolves and
 * temporary draw targets. A single-sample Pixi target deletes its two aliases. */
export function observeFramebuffers(gl: WebGL2RenderingContext, ledger: PhysicalResourceLedger) {
  const live = new Map<WebGLFramebuffer, number | undefined>();
  const create = gl.createFramebuffer;
  const remove = gl.deleteFramebuffer;
  const ownCreate = Object.getOwnPropertyDescriptor(gl, "createFramebuffer");
  const ownDelete = Object.getOwnPropertyDescriptor(gl, "deleteFramebuffer");
  function track(framebuffer: WebGLFramebuffer) {
    live.set(
      framebuffer,
      ledger.tracking
        ? ledger.create({ resourceClass: "framebuffer", owner: "webgl.framebuffer", bytes: 0 })
        : undefined,
    );
  }
  gl.createFramebuffer = function () {
    const framebuffer = create.call(gl);
    if (framebuffer) track(framebuffer);
    return framebuffer;
  };
  gl.deleteFramebuffer = function (framebuffer) {
    if (framebuffer) {
      const id = live.get(framebuffer);
      if (id !== undefined) ledger.release(id);
      live.delete(framebuffer);
    }
    remove.call(gl, framebuffer);
  };
  return {
    backfill() {
      for (const [framebuffer, id] of live) if (id === undefined) track(framebuffer);
    },
    lost() {
      live.clear();
    },
    dispose() {
      if (ownCreate) Object.defineProperty(gl, "createFramebuffer", ownCreate);
      else Reflect.deleteProperty(gl, "createFramebuffer");
      if (ownDelete) Object.defineProperty(gl, "deleteFramebuffer", ownDelete);
      else Reflect.deleteProperty(gl, "deleteFramebuffer");
      for (const id of live.values()) if (id !== undefined) ledger.release(id);
      live.clear();
    },
  };
}
