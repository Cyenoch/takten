import type { CompiledRenderGraph } from "@takten/render";
import { RenderTexture, type TEXTURE_FORMATS } from "pixi.js";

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
  private readonly entries = new Map<string, { texture: RenderTexture; usedAt: number }>();
  private readonly transient: TransientEntry[] = [];
  private readonly slotToKey: string[] = [];
  private readonly slotOwners: (string | undefined)[] = [];
  private readonly specCounts = new Map<string, number>();
  private readonly resolvedScratch: (RenderTexture | undefined)[] = [];
  private frame = 0;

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
    out: (RenderTexture | undefined)[] = this.resolvedScratch,
    outAliasedFrom?: (string | undefined)[],
  ): readonly (RenderTexture | undefined)[] {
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
        const {
          width,
          height,
          resolution,
          format,
          scaleMode = "linear",
          antialias = false,
        } = tex.desc;
        const specKey = `${width}x${height}@${resolution}:${format}:${scaleMode}:${antialias}`;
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
          antialias = false,
        } = tex.desc;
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
      entry.usedAt = this.frame;
      out[tex.handle] = entry.texture;
    }
    return out;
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

  endFrame(): void {
    this.frame++;
    for (const [key, { texture, usedAt }] of this.entries) {
      if (this.frame - usedAt <= KEEP) continue;
      texture.destroy(true);
      this.entries.delete(key);
    }
    for (let i = this.transient.length - 1; i >= 0; i--) {
      const entry = this.transient[i]!;
      if (entry.inUse || this.frame - entry.usedAt <= KEEP) continue;
      entry.texture.destroy(true);
      this.transient.splice(i, 1);
    }
  }

  dispose(): void {
    for (const { texture } of this.entries.values()) texture.destroy(true);
    this.entries.clear();
    for (let i = 0; i < this.transient.length; i++) {
      this.transient[i]!.texture.destroy(true);
    }
    this.transient.length = 0;
  }
}
