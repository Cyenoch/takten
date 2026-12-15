import type { RenderApi, TextureSize } from "./contract";

/**
 * Minimal backend-agnostic handle for an external 2D or shared canvas
 * (DOM `HTMLCanvasElement`, `OffscreenCanvas`, mini-game `sharedCanvas`, etc.).
 */
export interface CanvasHandle {
  readonly width: number;
  readonly height: number;
}

export type CanvasTextureScaleMode = "linear" | "nearest";

export interface CanvasTextureOptions {
  /** Logical display width in pixels. Defaults to `canvas.width / pixelRatio`. */
  readonly width?: number;
  /** Logical display height in pixels. Defaults to `canvas.height / pixelRatio`. */
  readonly height?: number;
  /** Backing canvas pixel ratio, clamped to `[1, maxPixelRatio]`. Default: `1`. */
  readonly pixelRatio?: number;
  /** Maximum pixel ratio cap to limit mobile VRAM usage. Default: `2`. */
  readonly maxPixelRatio?: number;
  /** Texture filtering mode. Default: `"linear"`. */
  readonly scaleMode?: CanvasTextureScaleMode;
  /** Minimum milliseconds between GPU uploads when marked dirty. Default: `0`. */
  readonly minUploadIntervalMs?: number;
  /**
   * Forces the 6-argument `gl.texImage2D(target, 0, RGBA, RGBA, UNSIGNED_BYTE, resource)` WebGL upload path
   * needed for cross-context mini-game canvases such as WeChat `sharedCanvas`.
   * Defaults to `true` on mini-game platforms (`wechat` / `douyin`), `false` elsewhere.
   */
  readonly sharedCanvas?: boolean;
  /** Optional visibility gate; when it returns `false`, uploads are skipped until visible again. */
  readonly isVisible?: () => boolean;
  /** Optional label for diagnostics. */
  readonly label?: string;
}

export interface CanvasTexture {
  /** Texture asset handle usable by `Sprite.texture`, `Material.map`, `UiImage.texture`, etc. */
  readonly handle: number;
  /** The backing external canvas handle. */
  readonly canvas: CanvasHandle;
  /** Logical width in pixels. */
  readonly width: number;
  /** Logical height in pixels. */
  readonly height: number;
  /** Effective pixel ratio (`1..maxPixelRatio`). */
  readonly pixelRatio: number;
  /** Monotonic generation incremented after each completed GPU upload / resize. */
  readonly version: number;
  /** Total number of GPU uploads performed so far. */
  readonly uploads: number;
  /** True while unuploaded changes are pending. */
  readonly dirty: boolean;
  /** True after `dispose()` has been called. */
  readonly disposed: boolean;
  /** Marks the canvas dirty so the next eligible visible frame uploads it to the GPU. */
  markDirty(): void;
  /**
   * Opens a timed dirty window (e.g. for async external painters like WeChat open-data `sharedCanvas`),
   * uploading at most once every `intervalMs` (defaults to `minUploadIntervalMs`) while visible.
   * Passing `durationMs <= 0` closes any active window immediately.
   */
  markDirtyWindow(durationMs: number, intervalMs?: number): void;
  /** Immediately stops all future uploads, drops callbacks, and releases the GPU texture. Idempotent. */
  dispose(): void;
}

const PREFIX = "canvas:";
const CANVAS_HANDLE_BIT = 0x8000_0000;
const CANVAS_HANDLE_MASK = 0x7fff_ffff;
const CANVAS_HANDLE_SPAN = 0x8000_0000;

/** For backends: this texture path is backed by a live external canvas, not loaded from a file. */
export const isCanvasTexturePath = (path: string): boolean => path.startsWith(PREFIX);

/**
 * True when `handle` has bit 31 set (`0x8000_0000..0xffff_ffff`), the `u32` partition reserved
 * exclusively for live `CanvasTexture` handles and mathematically disjoint from `Assets` (`0x0000_0001..0x7fff_ffff`).
 */
export const isCanvasTextureHandle = (handle: number): boolean =>
  Number.isInteger(handle) && handle >= CANVAS_HANDLE_BIT && handle <= 0xffff_ffff;

/** Creates a live external canvas texture owned by the given renderer. */
export function createCanvasTexture(
  render: Pick<RenderApi, "createCanvasTexture">,
  canvas: CanvasHandle,
  options?: CanvasTextureOptions,
): CanvasTexture {
  return render.createCanvasTexture(canvas, options);
}

/** Marks an external canvas texture dirty so its next visible frame uploads to the GPU. */
export function markCanvasTextureDirty(texture: CanvasTexture): void {
  texture.markDirty();
}

export interface CanvasTextureDimensions {
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly logicalWidth: number;
  readonly logicalHeight: number;
  readonly dpr: number;
}

/**
 * Single source of truth for quantized integer backing pixels and derived logical dimensions
 * shared by `CanvasTexture` (`@takten/render`) and GPU uploaders (`@takten/render-pixi`).
 */
export function resolveCanvasTextureSize(
  rawLogicalWidth: number,
  rawLogicalHeight: number,
  dpr: number,
): CanvasTextureDimensions {
  const resolvedDpr = Math.max(1, Number.isFinite(dpr) ? dpr : 1);
  const pixelWidth = Math.max(1, Math.round(rawLogicalWidth * resolvedDpr));
  const pixelHeight = Math.max(1, Math.round(rawLogicalHeight * resolvedDpr));
  return {
    pixelWidth,
    pixelHeight,
    logicalWidth: pixelWidth / resolvedDpr,
    logicalHeight: pixelHeight / resolvedDpr,
    dpr: resolvedDpr,
  };
}

export interface CanvasTextureDescriptor {
  readonly handle: number;
  readonly canvas: CanvasHandle;
  readonly width: number;
  readonly height: number;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly pixelRatio: number;
  readonly scaleMode: CanvasTextureScaleMode;
  readonly sharedCanvas: boolean | undefined;
  readonly label: string | undefined;
}

export interface CanvasTextureHooks {
  onCreate?(desc: CanvasTextureDescriptor): void;
  onUpload?(desc: CanvasTextureDescriptor): boolean | void;
  onDispose?(desc: CanvasTextureDescriptor): void;
}

interface LiveCanvasEntry {
  readonly desc: CanvasTextureDescriptor;
  readonly minUploadIntervalMs: number;
  isVisible: (() => boolean) | undefined;
  dirty: boolean;
  disposed: boolean;
  seenThisFrame: boolean;
  version: number;
  uploads: number;
  elapsedMs: number;
  lastUploadMs: number;
  lastUploadedCanvasWidth: number;
  lastUploadedCanvasHeight: number;
  windowUntilMs: number;
  windowIntervalMs: number;
}

function hasPendingChanges(entry: LiveCanvasEntry): boolean {
  if (entry.disposed) return false;
  if (entry.dirty) return true;
  return entry.elapsedMs > entry.lastUploadMs && entry.lastUploadMs < entry.windowUntilMs;
}

/** Tracks live external canvas textures, dirty throttling, visibility gating, and disposal for `RenderBase`. */
export class CanvasTextureRegistry {
  private readonly entries = new Map<number, LiveCanvasEntry>();
  private nextSeq = 0;

  constructor(private readonly hooks: CanvasTextureHooks = {}) {}

  get count(): number {
    return this.entries.size;
  }

  has(handle: number): boolean {
    return this.entries.has(handle);
  }

  versionOf(handle: number): number {
    return this.entries.get(handle)?.version ?? 0;
  }

  private allocateHandle(): number {
    for (let tried = 0; tried < CANVAS_HANDLE_SPAN; tried++) {
      const slot = this.nextSeq & CANVAS_HANDLE_MASK;
      this.nextSeq = (this.nextSeq + 1) & CANVAS_HANDLE_MASK;
      const candidate = (CANVAS_HANDLE_BIT | slot) >>> 0;
      if (this.entries.has(candidate)) continue;
      return candidate;
    }
    throw new Error("[render] CanvasTexture handle space exhausted");
  }

  create(canvas: CanvasHandle, options: CanvasTextureOptions = {}): CanvasTexture {
    const maxPixelRatio = options.maxPixelRatio ?? 2;
    if (!Number.isFinite(maxPixelRatio) || maxPixelRatio < 1) {
      throw new Error(
        `[render] CanvasTexture maxPixelRatio must be >= 1, got ${String(maxPixelRatio)}`,
      );
    }
    const rawDpr = options.pixelRatio ?? 1;
    const sourceDpr = Math.max(1, Number.isFinite(rawDpr) ? rawDpr : 1);
    const dpr = Math.min(maxPixelRatio, sourceDpr);
    const initialRawWidth = options.width ?? (canvas.width > 0 ? canvas.width / sourceDpr : 1);
    const initialRawHeight = options.height ?? (canvas.height > 0 ? canvas.height / sourceDpr : 1);
    if (
      !Number.isFinite(initialRawWidth) ||
      initialRawWidth <= 0 ||
      !Number.isFinite(initialRawHeight) ||
      initialRawHeight <= 0
    ) {
      throw new Error(
        `[render] CanvasTexture size must be positive, got ${initialRawWidth}x${initialRawHeight}`,
      );
    }
    const minUploadIntervalMs = options.minUploadIntervalMs ?? 0;
    if (!Number.isFinite(minUploadIntervalMs) || minUploadIntervalMs < 0) {
      throw new Error(
        `[render] CanvasTexture minUploadIntervalMs must be >= 0, got ${String(minUploadIntervalMs)}`,
      );
    }

    const initialCanvasWidth = canvas.width;
    const initialCanvasHeight = canvas.height;
    const canvasScaleX = initialCanvasWidth > 0 ? initialCanvasWidth / initialRawWidth : sourceDpr;
    const canvasScaleY =
      initialCanvasHeight > 0 ? initialCanvasHeight / initialRawHeight : sourceDpr;
    const currentDims = () =>
      resolveCanvasTextureSize(
        canvas.width === initialCanvasWidth
          ? initialRawWidth
          : canvas.width > 0
            ? canvas.width / canvasScaleX
            : initialRawWidth,
        canvas.height === initialCanvasHeight
          ? initialRawHeight
          : canvas.height > 0
            ? canvas.height / canvasScaleY
            : initialRawHeight,
        dpr,
      );

    const handle = this.allocateHandle();
    const scaleMode = options.scaleMode ?? "linear";
    const { sharedCanvas, label } = options;

    const desc: CanvasTextureDescriptor = {
      handle,
      canvas,
      get width() {
        return currentDims().logicalWidth;
      },
      get height() {
        return currentDims().logicalHeight;
      },
      get pixelWidth() {
        return currentDims().pixelWidth;
      },
      get pixelHeight() {
        return currentDims().pixelHeight;
      },
      pixelRatio: dpr,
      scaleMode,
      sharedCanvas,
      label,
    };
    const entry: LiveCanvasEntry = {
      desc,
      minUploadIntervalMs,
      isVisible: options.isVisible,
      dirty: true,
      disposed: false,
      seenThisFrame: false,
      version: 0,
      uploads: 0,
      elapsedMs: 0,
      lastUploadMs: -Infinity,
      lastUploadedCanvasWidth: initialCanvasWidth,
      lastUploadedCanvasHeight: initialCanvasHeight,
      windowUntilMs: -Infinity,
      windowIntervalMs: minUploadIntervalMs,
    };
    this.hooks.onCreate?.(desc);
    this.entries.set(handle, entry);

    const dispose = () => {
      if (entry.disposed) return;
      entry.disposed = true;
      entry.dirty = false;
      entry.seenThisFrame = false;
      entry.windowUntilMs = -Infinity;
      entry.isVisible = undefined;
      this.entries.delete(handle);
      this.hooks.onDispose?.(desc);
    };

    return {
      handle,
      canvas,
      get width() {
        return currentDims().logicalWidth;
      },
      get height() {
        return currentDims().logicalHeight;
      },
      pixelRatio: dpr,
      get version() {
        return entry.version;
      },
      get uploads() {
        return entry.uploads;
      },
      get dirty() {
        return hasPendingChanges(entry);
      },
      get disposed() {
        return entry.disposed;
      },
      markDirty() {
        if (entry.disposed) return;
        entry.dirty = true;
      },
      markDirtyWindow(durationMs: number, intervalMs?: number) {
        if (entry.disposed) return;
        if (!(durationMs > 0)) {
          entry.windowUntilMs = -Infinity;
          return;
        }
        entry.windowUntilMs = Math.max(entry.windowUntilMs, entry.elapsedMs + durationMs);
        entry.windowIntervalMs = Math.max(0, intervalMs ?? entry.minUploadIntervalMs);
        entry.dirty = true;
      },
      dispose,
    };
  }

  /** Marks all entries unseen at the start of a frame before syncs run. */
  beginFrame(): void {
    for (const entry of this.entries.values()) entry.seenThisFrame = false;
  }

  /**
   * Resets all live entries to pending dirty and clears their previous device's throttle timestamp
   * when a GPU context or WebGPU renderer is replaced, so visible canvases re-upload immediately.
   */
  invalidateAllUploads(): void {
    for (const entry of this.entries.values()) {
      if (!entry.disposed) {
        entry.dirty = true;
        entry.lastUploadMs = -Infinity;
      }
    }
  }

  /** Records that a visible renderable or post pass referenced `handle` during the current frame. */
  touch(handle: number): boolean {
    const entry = this.entries.get(handle);
    if (!entry || entry.disposed) return false;
    entry.seenThisFrame = true;
    return true;
  }

  sizeOf(handle: number): TextureSize | undefined {
    const entry = this.entries.get(handle);
    if (!entry || entry.disposed) return undefined;
    return { width: entry.desc.width, height: entry.desc.height };
  }

  /**
   * Advances throttle timers and uploads entries that are visible, have pending dirty changes,
   * and are past their minimum upload interval. Dirty state is cleared only after `onUpload` succeeds.
   */
  syncFrame(dtMs: number, requireSeen: boolean): number {
    const stepMs = Number.isFinite(dtMs) && dtMs > 0 ? dtMs : 0;
    let uploaded = 0;
    for (const entry of Array.from(this.entries.values())) {
      if (entry.disposed) continue;
      entry.elapsedMs += stepMs;
      const { canvas } = entry.desc;
      if (
        canvas.width > 0 &&
        canvas.height > 0 &&
        (canvas.width !== entry.lastUploadedCanvasWidth ||
          canvas.height !== entry.lastUploadedCanvasHeight)
      ) {
        entry.dirty = true;
      }
      const inWindow = entry.elapsedMs <= entry.windowUntilMs;
      const windowPending =
        entry.elapsedMs > entry.lastUploadMs && entry.lastUploadMs < entry.windowUntilMs;
      if (!entry.dirty && !windowPending) continue;
      const visible =
        (!requireSeen || entry.seenThisFrame) && (entry.isVisible ? entry.isVisible() : true);
      if (!visible) continue;
      const interval =
        inWindow || windowPending ? entry.windowIntervalMs : entry.minUploadIntervalMs;
      if (entry.elapsedMs - entry.lastUploadMs < interval) continue;

      const didUpload = this.hooks.onUpload ? this.hooks.onUpload(entry.desc) !== false : true;
      if (!didUpload || entry.disposed) continue;

      entry.lastUploadMs = entry.elapsedMs;
      entry.lastUploadedCanvasWidth = canvas.width;
      entry.lastUploadedCanvasHeight = canvas.height;
      entry.dirty = false;
      entry.uploads++;
      entry.version++;
      uploaded++;
    }
    return uploaded;
  }

  disposeAll(): void {
    for (const entry of Array.from(this.entries.values())) {
      if (entry.disposed) continue;
      entry.disposed = true;
      entry.dirty = false;
      entry.seenThisFrame = false;
      entry.windowUntilMs = -Infinity;
      entry.isVisible = undefined;
      this.entries.delete(entry.desc.handle);
      this.hooks.onDispose?.(entry.desc);
    }
  }
}
