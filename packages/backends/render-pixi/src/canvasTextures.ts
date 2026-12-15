import {
  resolveCanvasTextureSize,
  type CanvasHandle,
  type CanvasTextureDescriptor,
  type CanvasTextureScaleMode,
} from "@takten/render";
import {
  ExtensionType,
  Texture,
  TextureSource,
  extensions,
  gpuUploadImageResource,
  type GlTexture,
  type GPU as PixiGpu,
  type Renderer,
} from "pixi.js";

export const SHARED_CANVAS_UPLOAD = "sharedCanvas";
export const UNUPLOADED_CANVAS_UPLOAD = "unuploadedCanvas";

/**
 * No-op uploader kept on live canvas `TextureSource`s at rest so Pixi's lazy `_initSource` /
 * context-restore paths can never upload an external canvas outside `CanvasTextureRegistry.syncFrame`.
 */
export const unuploadedCanvasUploader = {
  id: UNUPLOADED_CANVAS_UPLOAD,
  type: UNUPLOADED_CANVAS_UPLOAD,
  upload(): void {},
};

extensions.add({
  type: ExtensionType.TextureUploaderWebGL,
  name: UNUPLOADED_CANVAS_UPLOAD,
  ref: unuploadedCanvasUploader,
});

extensions.add({
  type: ExtensionType.TextureUploaderWebGPU,
  name: UNUPLOADED_CANVAS_UPLOAD,
  ref: unuploadedCanvasUploader,
});

/**
 * Dedicated 6-argument WebGL `texImage2D` uploader for cross-context mini-game canvases
 * (e.g. WeChat open-data `sharedCanvas` on iOS high-performance WKWebView and Android WebGL2).
 * Pixi's default 9-argument `RGBA8` `texImage2D` / 7-argument `texSubImage2D` renders pure black
 * or stops updating on those hosts.
 */
export const sharedCanvasUploader = {
  id: SHARED_CANVAS_UPLOAD,
  upload(
    source: TextureSource,
    glTexture: GlTexture,
    gl: WebGL2RenderingContext,
    _version: number,
    targetOverride?: number,
  ): void {
    const target = targetOverride || glTexture.target;
    const resource = source.resource as TexImageSource | null;
    const width = source.pixelWidth;
    const height = source.pixelHeight;
    if (!resource || width <= 0 || height <= 0) return;
    gl.texImage2D(target, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, resource);
    glTexture.width = width;
    glTexture.height = height;
  },
};

extensions.add({
  type: ExtensionType.TextureUploaderWebGL,
  name: SHARED_CANVAS_UPLOAD,
  ref: sharedCanvasUploader,
});

export const gpuSharedCanvasUploader = {
  type: SHARED_CANVAS_UPLOAD,
  upload(source: TextureSource, gpuTexture: GPUTexture, gpu: PixiGpu): void {
    gpuUploadImageResource.upload(source, gpuTexture, gpu);
  },
};

extensions.add({
  type: ExtensionType.TextureUploaderWebGPU,
  name: SHARED_CANVAS_UPLOAD,
  ref: gpuSharedCanvasUploader,
});

interface StagingSurface {
  canvas: { width: number; height: number };
  readonly ctx: {
    clearRect(x: number, y: number, w: number, h: number): void;
    drawImage(image: unknown, dx: number, dy: number, dw: number, dh: number): void;
  };
}

interface PixiCanvasEntry {
  readonly source: TextureSource;
  readonly texture: Texture;
  readonly useSharedUploader: boolean;
  uploaded: boolean;
  uploadedRendererUid: number | undefined;
  version: number;
  staging: StagingSurface | null | undefined;
}

function missingStagingError(
  rawW: number,
  rawH: number,
  targetPixelW: number,
  targetPixelH: number,
  logicalWidth: number,
  logicalHeight: number,
  pixelRatio: number,
): Error {
  return new Error(
    `[render-pixi] CanvasTexture requires a 2D staging canvas (platform.createCanvas) to resample ${rawW}x${rawH} into ${targetPixelW}x${targetPixelH} (${logicalWidth}x${logicalHeight} @${pixelRatio}x)`,
  );
}

/**
 * Owns the Pixi `TextureSource` and dynamic `Texture` backing each live `CanvasTexture`.
 * Never mutates the caller's external `canvas` dimensions or pixels, and never silently alters
 * requested logical dimensions or `pixelRatio`; when resampling is needed, blits into a private
 * 2D staging canvas during gated uploads (or throws explicitly if the host has no 2D canvas).
 */
export class PixiCanvasTextureStore {
  private readonly entries = new Map<number, PixiCanvasEntry>();
  private readonly sourceToHandle = new Map<TextureSource, number>();
  private stagingSupported: boolean | undefined;
  private spareStaging: StagingSurface | undefined;
  private structureChanged = false;

  constructor(private readonly createCanvas?: (width: number, height: number) => CanvasHandle) {}

  get count(): number {
    return this.entries.size;
  }

  handleOfSource(source: TextureSource | null | undefined): number | undefined {
    return source ? this.sourceToHandle.get(source) : undefined;
  }

  versionOf(handle: number): number {
    return this.entries.get(handle)?.version ?? 0;
  }

  isUploaded(handle: number, rendererUid?: number): boolean {
    const entry = this.entries.get(handle);
    if (!entry || !entry.uploaded) return false;
    return rendererUid === undefined || entry.uploadedRendererUid === rendererUid;
  }

  hasUnuploaded(rendererUid?: number): boolean {
    for (const entry of this.entries.values()) {
      if (
        !entry.uploaded ||
        (rendererUid !== undefined && entry.uploadedRendererUid !== rendererUid)
      ) {
        return true;
      }
    }
    return false;
  }

  beginSync(): void {
    this.structureChanged = false;
  }

  consumeStructureChanged(): boolean {
    const changed = this.structureChanged;
    this.structureChanged = false;
    return changed;
  }

  /**
   * Unloads GPU bindings via Pixi's standard `TextureSource.unload()` lifecycle (detaching retired
   * renderer/GC listeners cleanly before resetting `_gpuData`) so a new or restored renderer performs
   * clean initial and subsequent uploads without dangling listener callbacks.
   */
  invalidateForRenderer(): void {
    for (const entry of this.entries.values()) {
      entry.source.unload();
      entry.uploaded = false;
      entry.uploadedRendererUid = undefined;
      entry.source.uploadMethodId = UNUPLOADED_CANVAS_UPLOAD;
    }
  }

  private allocateStaging(pixelW: number, pixelH: number): StagingSurface | null {
    if (!this.createCanvas || this.stagingSupported === false) {
      this.stagingSupported = false;
      return null;
    }
    try {
      const created = this.createCanvas(pixelW, pixelH) as {
        width: number;
        height: number;
        getContext?: (kind: string) => unknown;
      };
      const ctx = created?.getContext?.("2d") as StagingSurface["ctx"] | null | undefined;
      if (!ctx || typeof ctx.drawImage !== "function" || typeof ctx.clearRect !== "function") {
        this.stagingSupported = false;
        return null;
      }
      this.stagingSupported = true;
      return { canvas: created, ctx };
    } catch {
      this.stagingSupported = false;
      return null;
    }
  }

  private canStage(pixelW: number, pixelH: number): boolean {
    if (!this.createCanvas) return false;
    if (this.stagingSupported !== undefined) return this.stagingSupported;
    const probed = this.allocateStaging(pixelW, pixelH);
    if (probed) this.spareStaging = probed;
    return this.stagingSupported === true;
  }

  private resolveStaging(
    entry: { staging: StagingSurface | null | undefined },
    pixelW: number,
    pixelH: number,
  ): StagingSurface | null {
    if (entry.staging !== undefined) {
      if (entry.staging) {
        if (entry.staging.canvas.width !== pixelW) entry.staging.canvas.width = pixelW;
        if (entry.staging.canvas.height !== pixelH) entry.staging.canvas.height = pixelH;
      }
      return entry.staging;
    }
    if (this.spareStaging) {
      const taken = this.spareStaging;
      this.spareStaging = undefined;
      if (taken.canvas.width !== pixelW) taken.canvas.width = pixelW;
      if (taken.canvas.height !== pixelH) taken.canvas.height = pixelH;
      entry.staging = taken;
      return taken;
    }
    const created = this.allocateStaging(pixelW, pixelH);
    entry.staging = created;
    return created;
  }

  private prepareUploadSurface(
    entry: { staging: StagingSurface | null | undefined },
    canvas: CanvasHandle,
    width: number,
    height: number,
    pixelRatio: number,
  ): {
    readonly resource: unknown;
    readonly logicalWidth: number;
    readonly logicalHeight: number;
    readonly resolution: number;
  } {
    const dims = resolveCanvasTextureSize(width, height, pixelRatio);
    const {
      pixelWidth: targetPixelW,
      pixelHeight: targetPixelH,
      logicalWidth,
      logicalHeight,
      dpr,
    } = dims;
    const rawW = Math.max(1, canvas.width);
    const rawH = Math.max(1, canvas.height);

    if (rawW !== targetPixelW || rawH !== targetPixelH) {
      const staging = this.resolveStaging(entry, targetPixelW, targetPixelH);
      if (!staging) {
        throw missingStagingError(
          rawW,
          rawH,
          targetPixelW,
          targetPixelH,
          logicalWidth,
          logicalHeight,
          dpr,
        );
      }
      staging.ctx.clearRect(0, 0, targetPixelW, targetPixelH);
      staging.ctx.drawImage(canvas, 0, 0, targetPixelW, targetPixelH);
      return {
        resource: staging.canvas,
        logicalWidth,
        logicalHeight,
        resolution: dpr,
      };
    }

    return {
      resource: canvas,
      logicalWidth,
      logicalHeight,
      resolution: dpr,
    };
  }

  create(
    handle: number,
    canvas: CanvasHandle,
    width: number,
    height: number,
    pixelRatio: number,
    scaleMode: CanvasTextureScaleMode,
    useSharedUploader: boolean,
  ): Texture {
    const dims = resolveCanvasTextureSize(width, height, pixelRatio);
    const {
      pixelWidth: targetPixelW,
      pixelHeight: targetPixelH,
      logicalWidth,
      logicalHeight,
      dpr,
    } = dims;
    const rawW = Math.max(1, canvas.width);
    const rawH = Math.max(1, canvas.height);
    if (
      (rawW !== targetPixelW || rawH !== targetPixelH) &&
      !this.canStage(targetPixelW, targetPixelH)
    ) {
      throw missingStagingError(
        rawW,
        rawH,
        targetPixelW,
        targetPixelH,
        logicalWidth,
        logicalHeight,
        dpr,
      );
    }

    const source = new TextureSource({
      width: logicalWidth,
      height: logicalHeight,
      resolution: dpr,
      scaleMode,
      format: "rgba8unorm",
      addressMode: "clamp-to-edge",
      antialias: false,
      autoGenerateMipmaps: false,
    });
    // Pixi's `TextureSource` constructor computes `width * resolution` without `Math.round`
    // (e.g. `(29 / 1.1) * 1.1 === 28.999999999999996`); pin exact integer pixel dimensions before exposure.
    source.pixelWidth = targetPixelW;
    source.pixelHeight = targetPixelH;
    source.width = logicalWidth;
    source.height = logicalHeight;
    (source as unknown as { _refreshPOT?: () => void })._refreshPOT?.();
    source.uploadMethodId = UNUPLOADED_CANVAS_UPLOAD;
    const texture = new Texture({ source, dynamic: true });
    this.entries.set(handle, {
      source,
      texture,
      useSharedUploader,
      uploaded: false,
      uploadedRendererUid: undefined,
      version: 0,
      staging: undefined,
    });
    this.sourceToHandle.set(source, handle);
    return texture;
  }

  get(handle: number): Texture | undefined {
    return this.entries.get(handle)?.texture;
  }

  sourceOf(handle: number): TextureSource | undefined {
    return this.entries.get(handle)?.source;
  }

  upload(
    handle: number,
    desc: Pick<CanvasTextureDescriptor, "canvas" | "width" | "height" | "pixelRatio">,
    renderer?: Renderer,
  ): boolean {
    const entry = this.entries.get(handle);
    if (!entry) return false;
    const { canvas } = desc;
    if (!(canvas.width > 0 && canvas.height > 0)) return false;
    const { source } = entry;
    const prevWidth = source.width;
    const prevHeight = source.height;
    const prevPixelW = source.pixelWidth;
    const prevPixelH = source.pixelHeight;
    const wasUploadedForRenderer =
      entry.uploaded && (renderer === undefined || entry.uploadedRendererUid === renderer.uid);
    const prepared = this.prepareUploadSurface(
      entry,
      canvas,
      desc.width,
      desc.height,
      desc.pixelRatio,
    );
    const activeMethod = entry.useSharedUploader ? SHARED_CANVAS_UPLOAD : "image";
    source.resource = prepared.resource as Record<string, unknown>;
    source.uploadMethodId = activeMethod;
    try {
      const hasGpuData = renderer
        ? Boolean(
            (source as unknown as { _gpuData: Record<number, unknown> })._gpuData[renderer.uid],
          )
        : false;
      if (renderer && !hasGpuData) {
        source.resize(prepared.logicalWidth, prepared.logicalHeight, prepared.resolution);
        renderer.texture.initSource(source);
      } else {
        const didResize = source.resize(
          prepared.logicalWidth,
          prepared.logicalHeight,
          prepared.resolution,
        );
        // `source.resize(...)` already triggers a single GPU reallocation + upload on `GlTextureSystem`,
        // and on `GpuTextureSystem` whenever pixel dimensions changed; emit `"update"` only otherwise.
        if (
          !didResize ||
          (renderer?.name === "webgpu" &&
            prevPixelW === source.pixelWidth &&
            prevPixelH === source.pixelHeight)
        ) {
          source.emit("update", source);
        }
      }
    } finally {
      source.uploadMethodId = UNUPLOADED_CANVAS_UPLOAD;
    }
    entry.uploaded = true;
    entry.uploadedRendererUid = renderer?.uid;
    entry.version++;
    if (!wasUploadedForRenderer || source.width !== prevWidth || source.height !== prevHeight) {
      this.structureChanged = true;
    }
    return true;
  }

  private releaseStaging(entry: PixiCanvasEntry): void {
    if (entry.staging) {
      entry.staging.canvas.width = 0;
      entry.staging.canvas.height = 0;
      entry.staging = null;
    }
  }

  dispose(handle: number): void {
    const entry = this.entries.get(handle);
    if (!entry) return;
    this.entries.delete(handle);
    this.sourceToHandle.delete(entry.source);
    this.releaseStaging(entry);
    entry.texture.destroy(true);
  }

  disposeAll(): void {
    for (const entry of this.entries.values()) {
      this.releaseStaging(entry);
      entry.texture.destroy(true);
    }
    if (this.spareStaging) {
      this.spareStaging.canvas.width = 0;
      this.spareStaging.canvas.height = 0;
      this.spareStaging = undefined;
    }
    this.entries.clear();
    this.sourceToHandle.clear();
  }
}
