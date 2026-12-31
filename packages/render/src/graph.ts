import type { World } from "@takten/ecs";

import type { QualityTier } from "./quality";
import type { View } from "./view";

export type RenderPassHook =
  "beforeWorld" | "afterOpaque" | "afterWorld" | "beforePost" | "afterPost" | "afterUI";

/** Execution scope for `afterUI` `RenderFeature` passes across multi-view frames. */
export type PostScope = "per-view" | "screen";

export type TransientTextureFormat = "rgba8unorm" | "rgba16float" | "r32float";

export type ColorEncoding = "linear" | "srgb" | "data";
export type TextureUse = "attachment" | "sample" | "copySrc" | "copyDst";
export type TargetFormat =
  TransientTextureFormat | "r8unorm" | "rg8unorm" | "depth24plus" | "depth24plus-stencil8";

/** Physical storage and interpretation. A subresource is selected at bind time. */
export interface ViewAttachment {
  readonly width: number;
  readonly height: number;
  readonly format: TargetFormat;
  readonly samples: 1 | 2 | 4;
  readonly usage: readonly TextureUse[];
  readonly encoding: ColorEncoding;
  readonly alpha: "opaque" | "straight" | "premultiplied" | "none";
}

export interface TransientTextureDesc extends Partial<ViewAttachment> {
  readonly width: number;
  readonly height: number;
  readonly resolution: number;
  readonly format: TargetFormat;
  /** The producer supplies the sampled image and owns its lifetime outside the graph pool. */
  readonly external?: boolean;
  readonly mipLevelCount?: number;
  readonly arrayLayerCount?: number;
  readonly viewDimension?: "2d" | "2d-array" | "cube";
  readonly scaleMode?: "linear" | "nearest";
  readonly antialias?: boolean;
}

export interface RenderPassContext {
  /** Resolves a graph texture handle (transient or output) to the backend texture object. */
  texture<T = unknown>(handle: number): T;
}

export interface RenderPassSpec {
  readonly name: string;
  readonly reads: readonly number[];
  readonly writes: readonly number[];
  readonly execute: (ctx: RenderPassContext) => void;
}

type TexturePlan =
  TransientTextureDesc | ((passes: readonly RenderPassSpec[]) => TransientTextureDesc);

export interface RenderGraphBuilder {
  /** A view-local handle. A storage callback runs once after dead-pass culling and before aliasing. */
  createTexture(debugName: string, desc: TexturePlan): number;
  /** Declares a pass reading and writing texture handles for dead-pass culling and aliasing. */
  declarePass(spec: RenderPassSpec): void;
}

export interface FeatureRecordContext {
  readonly view: View;
  readonly world: World;
  readonly tier: QualityTier;
  /** Current scene color target handle (equals `outputTarget` when no intermediate target is needed). */
  readonly colorTarget: number;
  /** Final output target handle (backbuffer or `RenderTarget2D`). */
  readonly outputTarget: number;
  readonly pixelRatio: number;
  readonly width: number;
  readonly height: number;
}

export interface RenderFeature {
  readonly id: string;
  readonly hook: RenderPassHook;
  /** Scope for `afterUI` passes across views. Defaults to `"screen"`. */
  readonly postScope?: PostScope;
  /** When false, recording is skipped completely for zero runtime overhead. */
  isActive(view: View, world: World, tier: QualityTier): boolean;
  record(builder: RenderGraphBuilder, ctx: FeatureRecordContext): void;
  /** Optional cleanup hook invoked when the feature is removed or replaced. */
  dispose?(): void;
}

export interface CompiledTransientTexture {
  readonly handle: number;
  readonly debugName: string;
  readonly desc: TransientTextureDesc;
  /** Inclusive live pass indices [firstPass, lastPass] in `CompiledRenderGraph.passes`. */
  readonly firstPass: number;
  readonly lastPass: number;
  /** Physical aliasing slot; non-overlapping textures with matching specs share the same slot. */
  readonly aliasSlot: number;
}

export interface CompiledRenderPass {
  readonly name: string;
  readonly reads: readonly number[];
  readonly writes: readonly number[];
  readonly execute: (ctx: RenderPassContext) => void;
}

export interface CompiledRenderGraph {
  readonly outputHandle: number;
  readonly passes: readonly CompiledRenderPass[];
  readonly culledPassCount: number;
  readonly textures: readonly CompiledTransientTexture[];
  readonly physicalSlotCount: number;
}

interface PendingTexture {
  readonly handle: number;
  readonly debugName: string;
  readonly desc: TexturePlan;
}

interface PhysicalSlot {
  readonly id: number;
  readonly specKey: string;
  lastPass: number;
}

export function physicalSpecKey(desc: TransientTextureDesc): string {
  const samples = desc.samples ?? (desc.antialias ? 4 : 1);
  const usage = desc.usage ? [...new Set(desc.usage)].sort().join(",") : "attachment,sample";
  return [
    desc.width,
    desc.height,
    desc.resolution,
    desc.format,
    desc.scaleMode ?? "linear",
    samples,
    desc.encoding ?? "srgb",
    desc.alpha ?? "premultiplied",
    usage,
    desc.mipLevelCount ?? 1,
    desc.arrayLayerCount ?? 1,
    desc.viewDimension ?? "2d",
  ].join(":");
}

/**
 * Records and compiles a declarative 2D RenderGraph with backward dead-pass culling from `outputHandle`
 * and interval-based physical memory aliasing for non-overlapping transient textures.
 */
export function buildRenderGraph(
  record: (builder: RenderGraphBuilder, outputHandle: number) => void,
): CompiledRenderGraph {
  const outputHandle = 0;
  let nextHandle = 1;
  const pendingTextures: PendingTexture[] = [];
  const declaredPasses: RenderPassSpec[] = [];

  const validateHandles = (
    passName: string,
    role: "read" | "write",
    handles: readonly number[],
  ) => {
    for (let i = 0; i < handles.length; i++) {
      const h = handles[i]!;
      if (!Number.isInteger(h) || h < 0 || h >= nextHandle) {
        throw new Error(
          `[render-graph] pass "${passName}" ${role}s invalid texture handle ${String(h)} (valid range: 0..${nextHandle - 1})`,
        );
      }
    }
  };

  const builder: RenderGraphBuilder = {
    createTexture(debugName, desc) {
      const handle = nextHandle++;
      pendingTextures.push({ handle, debugName, desc });
      return handle;
    },
    declarePass(spec) {
      validateHandles(spec.name, "read", spec.reads);
      validateHandles(spec.name, "write", spec.writes);
      declaredPasses.push(spec);
    },
  };

  record(builder, outputHandle);

  // Backward reachability from `outputHandle` to cull dead passes and unused transient textures.
  const needed = new Uint8Array(nextHandle);
  const firstReader = Array.from<string | undefined>({ length: nextHandle });
  needed[outputHandle] = 1;
  const liveFlags = new Uint8Array(declaredPasses.length);
  let culledPassCount = 0;

  for (let i = declaredPasses.length - 1; i >= 0; i--) {
    const pass = declaredPasses[i]!;
    let isLive = false;
    for (let j = 0; j < pass.writes.length; j++) {
      const w = pass.writes[j]!;
      if (needed[w] === 1) {
        isLive = true;
        break;
      }
    }
    if (!isLive) {
      culledPassCount++;
      continue;
    }
    liveFlags[i] = 1;
    // Clear completely overwritten writes before marking reads as needed.
    for (let j = 0; j < pass.writes.length; j++) {
      const w = pass.writes[j]!;
      if (!pass.reads.includes(w)) {
        needed[w] = 0;
        firstReader[w] = undefined;
      }
    }
    for (let j = 0; j < pass.reads.length; j++) {
      const r = pass.reads[j]!;
      needed[r] = 1;
      firstReader[r] ??= pass.name;
    }
  }

  for (let h = 1; h < nextHandle; h++) {
    if (needed[h] === 1) {
      const pending = pendingTextures[h - 1]!;
      throw new Error(
        `[render-graph] transient texture "${pending.debugName}" (handle ${h}) is read by pass "${firstReader[h] ?? "unknown"}" without a preceding live write (cycle or unwritten resource)`,
      );
    }
  }

  const passes: CompiledRenderPass[] = [];
  const firstPass = new Int32Array(nextHandle);
  const lastPass = new Int32Array(nextHandle);
  firstPass.fill(0x7fffffff);
  lastPass.fill(-1);

  for (let i = 0; i < declaredPasses.length; i++) {
    if (liveFlags[i] === 0) continue;
    const passIndex = passes.length;
    const pass = declaredPasses[i]!;
    passes.push(pass);
    for (let j = 0; j < pass.reads.length; j++) {
      const h = pass.reads[j]!;
      if (h > 0 && h < nextHandle) {
        if (passIndex < firstPass[h]!) firstPass[h] = passIndex;
        if (passIndex > lastPass[h]!) lastPass[h] = passIndex;
      }
    }
    for (let j = 0; j < pass.writes.length; j++) {
      const h = pass.writes[j]!;
      if (h > 0 && h < nextHandle) {
        if (passIndex < firstPass[h]!) firstPass[h] = passIndex;
        if (passIndex > lastPass[h]!) lastPass[h] = passIndex;
      }
    }
  }

  // Collect live transient textures sorted by ascending firstPass for greedy interval aliasing.
  const liveTextures: Array<{
    readonly pending: PendingTexture;
    readonly firstPass: number;
    readonly lastPass: number;
  }> = [];
  for (let i = 0; i < pendingTextures.length; i++) {
    const pending = pendingTextures[i]!;
    const f = firstPass[pending.handle]!;
    const l = lastPass[pending.handle]!;
    if (l >= f) {
      liveTextures.push({ pending, firstPass: f, lastPass: l });
    }
  }
  liveTextures.sort((a, b) => a.firstPass - b.firstPass || a.lastPass - b.lastPass);

  const slots: PhysicalSlot[] = [];
  const textures: CompiledTransientTexture[] = [];
  for (let i = 0; i < liveTextures.length; i++) {
    const item = liveTextures[i]!;
    const storage = item.pending.desc;
    const desc = typeof storage === "function" ? storage(passes) : storage;
    const specKey = desc.external ? `external:${item.pending.handle}` : physicalSpecKey(desc);
    let assigned = -1;
    for (let s = 0; s < slots.length; s++) {
      const slot = slots[s]!;
      if (slot.specKey === specKey && slot.lastPass < item.firstPass) {
        assigned = slot.id;
        slot.lastPass = item.lastPass;
        break;
      }
    }
    if (assigned < 0) {
      assigned = slots.length;
      slots.push({ id: assigned, specKey, lastPass: item.lastPass });
    }
    textures.push({
      handle: item.pending.handle,
      debugName: item.pending.debugName,
      desc,
      firstPass: item.firstPass,
      lastPass: item.lastPass,
      aliasSlot: assigned,
    });
  }

  return {
    outputHandle,
    passes,
    culledPassCount,
    textures,
    physicalSlotCount: slots.length,
  };
}
