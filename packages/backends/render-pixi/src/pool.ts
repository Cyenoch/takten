import {
  physicalSpecKey,
  type CompiledRenderGraph,
  type PhysicalResourceLedger,
} from "@takten/render";
import { RenderTexture, type TEXTURE_FORMATS, type Texture, type TextureSource } from "pixi.js";

import type { Drawable } from "./device";
import { bytesPerPixel } from "./stats";

declare const ENGINE_WEBGPU: boolean | undefined;

export interface TargetSpec {
  readonly width: number;
  readonly height: number;
  /** Physical pixels per unit of `width` and `height`. Default 1. */
  readonly resolution?: number;
  readonly format?: TEXTURE_FORMATS;
  readonly scaleMode?: "linear" | "nearest";
  readonly antialias?: boolean;
}

/** Frames without use after which a texture is freed. */
const KEEP = 60;

interface PooledTarget {
  readonly texture: RenderTexture;
  usedAt: number;
}

interface TransientEntry {
  readonly texture: RenderTexture;
  readonly width: number;
  readonly height: number;
  readonly resolution: number;
  readonly format: TEXTURE_FORMATS;
  readonly antialias: boolean;
  inUse: boolean;
  usedAt: number;
}

/**
 * Textures that are written and read within one view, so views of the same size share them. `use` tells apart
 * the ones a single view needs at the same time; `acquire`/`release` manage scoped transient targets such as
 * nested `CanvasGroup`s.
 */
export class TargetPool {
  private readonly entries = new Map<string, PooledTarget>();
  private warmups?: Set<ReadonlySet<Texture>>;
  private readonly transient: TransientEntry[] = [];
  private readonly slotToKey: string[] = [];
  private readonly slotOwners: (string | undefined)[] = [];
  private readonly specCounts = new Map<string, number>();
  private readonly resolvedScratch: (RenderTexture | undefined)[] = [];
  private readonly sourceIds = new WeakMap<
    TextureSource,
    { readonly id: number; readonly generation: number }
  >();
  private readonly outputs = new Set<TextureSource>();
  private frame = 0;
  private lastResize = 0;

  constructor(private ledger?: PhysicalResourceLedger) {}

  attachLedger(ledger: PhysicalResourceLedger) {
    this.ledger = ledger;
  }

  get transientBytes(): number {
    let bytes = 0;
    for (const {
      texture: { source },
    } of this.transient)
      bytes += attachmentBytes(source.pixelWidth, source.pixelHeight, source);
    return bytes;
  }

  physicalIdOf(source: TextureSource | undefined): number | undefined {
    if (!source) return undefined;
    const rec = this.sourceIds.get(source);
    if (!rec) return undefined;
    if (this.ledger && rec.generation !== this.ledger.deviceGeneration) return undefined;
    return rec.id;
  }

  /** Invalidates generation-bound physical IDs after device loss so recovered draws register fresh IDs. */
  onDeviceGenerationChanged(): void {
    for (const { texture } of this.entries.values()) {
      this.sourceIds.delete(texture.source);
    }
    for (let i = 0; i < this.transient.length; i++) {
      this.sourceIds.delete(this.transient[i]!.texture.source);
    }
  }

  /** Include idle pool entries when a trace starts after warmup. */
  backfill(): void {
    for (const [key, entry] of this.entries)
      this.ensureTracked(entry.texture.source, "compositor.pool:" + key);
    for (const entry of this.transient)
      this.ensureTracked(entry.texture.source, "compositor.transient");
  }

  trackOutput(source: TextureSource, handle: number): void {
    if (!this.ledger?.tracking) return;
    if (!this.outputs.has(source)) {
      this.outputs.add(source);
      source.on("resize", this.releaseOutput, this).on("unload", this.releaseOutput, this);
    }
    this.ensureTracked(source, "camera.output:" + handle);
  }

  private releaseOutput(source: TextureSource): void {
    this.outputs.delete(source);
    source.off("resize", this.releaseOutput, this).off("unload", this.releaseOutput, this);
    this.trackDestroyed(source);
  }

  private ensureTracked(source: TextureSource, owner: string): void {
    if (!this.ledger?.tracking) return;
    const currentGen = this.ledger.deviceGeneration;
    const existing = this.sourceIds.get(source);
    if (existing && existing.generation === currentGen) return;
    const bytes = attachmentBytes(source.pixelWidth, source.pixelHeight, source);
    const id = this.ledger.create({
      resourceClass: "target",
      owner,
      bytes,
      deviceGeneration: currentGen,
    });
    this.sourceIds.set(source, { id, generation: currentGen });
  }

  private trackDestroyed(source: TextureSource): void {
    if (!this.ledger) return;
    const rec = this.sourceIds.get(source);
    if (rec !== undefined) {
      this.sourceIds.delete(source);
      if (rec.generation === this.ledger.deviceGeneration) {
        this.ledger.release(rec.id);
      }
    }
  }

  get(use: string, spec: TargetSpec): RenderTexture {
    const {
      width,
      height,
      resolution = 1,
      format = "rgba8unorm",
      scaleMode = "linear",
      antialias = false,
    } = spec;
    const key = `${use}:${width}x${height}@${resolution}:${format}:${scaleMode}:${antialias}`;
    let entry = this.entries.get(key);
    if (!entry) {
      const texture = RenderTexture.create({
        width,
        height,
        resolution,
        format,
        scaleMode,
        antialias,
      });
      entry = { texture, usedAt: 0 };
      this.entries.set(key, entry);
    }
    if (this.ledger?.tracking) this.ensureTracked(entry.texture.source, `compositor.pool:${use}`);
    entry.usedAt = this.frame;
    return entry.texture;
  }

  /**
   * Resolves all live transient textures in a compiled `RenderGraph` into physical `RenderTexture`s,
   * sharing underlying GPU textures across non-overlapping `aliasSlot`s with matching physical specs.
   * Never shares or reallocates targets actively borrowed via `acquire`/`release`.
   */
  resolveGraph(
    graph: CompiledRenderGraph,
    out: (Texture | undefined)[] = this.resolvedScratch,
    outAliasedFrom?: (string | undefined)[],
  ): readonly (Texture | undefined)[] {
    out.length = 0;
    if (outAliasedFrom) {
      outAliasedFrom.length = 0;
      this.slotOwners.length = 0;
    }
    this.specCounts.clear();
    this.slotToKey.length = 0;
    const { textures } = graph;
    for (let i = 0; i < textures.length; i++) {
      const tex = textures[i]!;
      if (tex.desc.external) continue;
      if (outAliasedFrom) {
        const owner = this.slotOwners[tex.aliasSlot];
        if (owner === undefined) {
          this.slotOwners[tex.aliasSlot] = tex.debugName;
          outAliasedFrom[tex.handle] = undefined;
        } else {
          outAliasedFrom[tex.handle] = owner;
        }
      }
      let key = this.slotToKey[tex.aliasSlot];
      if (!key) {
        const specKey = physicalSpecKey(tex.desc);
        const rank = this.specCounts.get(specKey) ?? 0;
        this.specCounts.set(specKey, rank + 1);
        key = `${specKey}#${rank}`;
        this.slotToKey[tex.aliasSlot] = key;
      }
      let entry = this.entries.get(key);
      if (!entry) {
        const {
          width,
          height,
          resolution,
          format,
          scaleMode = "linear",
          samples,
          antialias,
          mipLevelCount,
          arrayLayerCount,
          viewDimension,
        } = tex.desc;
        // Pixi's shared WebGL/WebGPU color path exposes single sample and 4x MSAA.
        if (samples === 2)
          throw new Error(
            `[render-pixi] ${tex.debugName}: requested 2x MSAA, expected 1 or 4 samples`,
          );
        const texture = RenderTexture.create({
          width,
          height,
          resolution,
          format,
          scaleMode,
          antialias: samples === undefined ? (antialias ?? false) : samples > 1,
          mipLevelCount: mipLevelCount ?? 1,
          arrayLayerCount: arrayLayerCount ?? 1,
          viewDimension,
        });
        entry = { texture, usedAt: 0 };
        this.entries.set(key, entry);
      }
      if (this.ledger?.tracking)
        this.ensureTracked(entry.texture.source, `compositor.graph:${tex.debugName}`);
      entry.usedAt = this.frame;
      out[tex.handle] = entry.texture;
    }
    return out;
  }

  /** Keep only the targets of pending WebGPU pipeline requests past idle expiry. */
  retainForWarmup(drawables: readonly Drawable[], signal?: AbortSignal): (() => void) | undefined {
    if (typeof ENGINE_WEBGPU !== "undefined" && !ENGINE_WEBGPU) return;
    const pending = (this.warmups ??= new Set());
    const targets = new Set(drawables.map(({ target }) => target));
    pending.add(targets);
    const release = () => {
      pending.delete(targets);
      signal?.removeEventListener("abort", release);
    };
    signal?.addEventListener("abort", release);
    return release;
  }

  private preparing(texture: RenderTexture): boolean {
    if ((typeof ENGINE_WEBGPU === "undefined" || ENGINE_WEBGPU) && this.warmups?.size) {
      for (const targets of this.warmups) if (targets.has(texture)) return true;
    }
    return false;
  }

  /** Borrows an exclusive transient target matching `spec`; caller must return it via `release` in `finally`. */
  acquire(spec: TargetSpec): RenderTexture {
    const width = Math.max(1, spec.width);
    const height = Math.max(1, spec.height);
    const resolution = spec.resolution ?? 1;
    const format = spec.format ?? "rgba8unorm";
    const scaleMode = spec.scaleMode ?? "linear";
    const antialias = spec.antialias ?? false;
    for (let i = 0; i < this.transient.length; i++) {
      const entry = this.transient[i]!;
      if (
        !entry.inUse &&
        entry.width === width &&
        entry.height === height &&
        entry.resolution === resolution &&
        entry.format === format &&
        entry.texture.source.scaleMode === scaleMode &&
        entry.antialias === antialias
      ) {
        entry.inUse = true;
        entry.usedAt = this.frame;
        this.ensureTracked(entry.texture.source, "compositor.transient");
        return entry.texture;
      }
    }
    const texture = RenderTexture.create({
      width,
      height,
      resolution,
      format,
      scaleMode,
      antialias,
    });
    this.ensureTracked(texture.source, "compositor.transient");
    this.transient.push({
      texture,
      width,
      height,
      resolution,
      format,
      antialias,
      inUse: true,
      usedAt: this.frame,
    });
    return texture;
  }

  /** Returns a borrowed transient target to the pool for immediate reuse. */
  release(texture: RenderTexture): void {
    for (let i = 0; i < this.transient.length; i++) {
      const entry = this.transient[i]!;
      if (entry.texture === texture) {
        entry.inUse = false;
        return;
      }
    }
  }

  /** Force-returns any still-borrowed transient targets (e.g. after a mid-frame exception). */
  releaseAll(): void {
    for (let i = 0; i < this.transient.length; i++) {
      this.transient[i]!.inUse = false;
    }
  }

  get borrowedCount(): number {
    let count = 0;
    for (let i = 0; i < this.transient.length; i++) {
      if (this.transient[i]!.inUse) count++;
    }
    return count;
  }

  get pooledTransientCount(): number {
    return this.transient.length;
  }

  /** Let every view reclaim matching attachments before dropping the previous surface's idle set. */
  resized(): void {
    this.lastResize = this.frame;
  }

  endFrame(): void {
    this.frame++;
    const oldest = Math.max(this.lastResize, this.frame - KEEP);
    for (const [key, { texture, usedAt }] of this.entries) {
      if (usedAt >= oldest || this.preparing(texture)) continue;
      this.trackDestroyed(texture.source);
      texture.destroy(true);
      this.entries.delete(key);
    }
    for (let i = this.transient.length - 1; i >= 0; i--) {
      const entry = this.transient[i]!;
      if (entry.inUse || entry.usedAt >= oldest || this.preparing(entry.texture)) continue;
      this.trackDestroyed(entry.texture.source);
      entry.texture.destroy(true);
      this.transient.splice(i, 1);
    }
  }

  dispose(): void {
    for (const source of this.outputs) this.releaseOutput(source);
    for (const { texture } of this.entries.values()) {
      this.trackDestroyed(texture.source);
      texture.destroy(true);
    }
    this.entries.clear();
    this.warmups?.clear();
    for (let i = 0; i < this.transient.length; i++) {
      this.trackDestroyed(this.transient[i]!.texture.source);
      this.transient[i]!.texture.destroy(true);
    }
    this.transient.length = 0;
  }
}

/** Count each physical slot once, even when several passes reuse it within a view. */
export function graphAttachmentBytes(graph: CompiledRenderGraph | undefined): number {
  if (!graph?.textures.length) return 0;
  let bytes = 0;
  const slots = new Set<number>();
  for (const { aliasSlot, desc } of graph.textures) {
    if (desc.external || slots.has(aliasSlot)) continue;
    slots.add(aliasSlot);
    bytes += attachmentBytes(
      Math.round(desc.width * desc.resolution),
      Math.round(desc.height * desc.resolution),
      desc,
    );
  }
  return bytes;
}

export function attachmentBytes(
  width: number,
  height: number,
  desc: {
    format: string;
    samples?: number;
    antialias?: boolean;
    mipLevelCount?: number;
    arrayLayerCount?: number;
  },
) {
  const samples = desc.samples ?? (desc.antialias ? 4 : 1);
  let pixels = samples > 1 ? width * height * samples : 0;
  for (let i = 0; i < (desc.mipLevelCount ?? 1); i++) {
    pixels += width * height;
    width = Math.max(1, width >> 1);
    height = Math.max(1, height >> 1);
  }
  return pixels * (desc.arrayLayerCount ?? 1) * bytesPerPixel(desc.format);
}
