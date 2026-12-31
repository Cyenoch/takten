import type { PhysicalResourceLedger } from "@takten/render";
import {
  type FloatType,
  UnsignedIntType,
  RedIntegerFormat,
  RGIntegerFormat,
  RGFormat,
  NearestFilter,
  NearestMipmapNearestFilter,
  RedFormat,
  type RenderTarget,
  type RenderTargetOptions,
  type Texture,
} from "three";
import { bytesOf } from "./measure";

export type TargetFactory<T extends RenderTarget> = new (
  width: number,
  height: number,
  options: RenderTargetOptions,
) => T;

export interface DepthReducer<T extends RenderTarget> {
  readonly type: typeof FloatType | typeof UnsignedIntType;
  reduce(
    source: Texture,
    lod: number,
    target: T,
    level: number,
    maximum: boolean,
    nearest?: Texture,
  ): void;
  dispose(): void;
}

export type DepthChannels = "nearest" | "farthest" | "both";

/** Level zero is the caller's raw scene depth. Alternating native mip levels
 * avoids sampling an attached texture on either graphics API. */
export class DepthPyramid<T extends RenderTarget> {
  /** Entry zero is the first reduced level. The caller owns the full-resolution source. */
  readonly levels: { target: T; lod: number }[] = [];
  private readonly storage: { target: T; bytes: number; id?: number }[] = [];
  bytes = 0;

  constructor(
    Target: TargetFactory<T>,
    width: number,
    height: number,
    type: DepthReducer<T>["type"],
    readonly channels: DepthChannels,
  ) {
    const dual = channels === "both";
    const format =
      type === UnsignedIntType
        ? dual
          ? RGIntegerFormat
          : RedIntegerFormat
        : dual
          ? RGFormat
          : RedFormat;
    const count = Math.floor(Math.log2(Math.max(width, height)));
    for (let base = 1; base <= Math.min(2, count); base++) {
      const target = new Target(Math.max(1, width >> base), Math.max(1, height >> base), {
        format,
        type,
        depthBuffer: false,
        minFilter: NearestMipmapNearestFilter,
        magFilter: NearestFilter,
      });
      // r188 allocates manual target levels from width/height descriptors, as in
      // PMREMGenerator. An automatic mip generator would average the depths.
      const mips = [];
      let bytes = 0;
      const last = count - ((count - base) & 1);
      for (let level = base; level <= last; level++) {
        const w = Math.max(1, width >> level);
        const h = Math.max(1, height >> level);
        mips.push({ width: w, height: h });
        if ((level - base) % 2 === 0) this.levels[level - 1] = { target, lod: level - base };
        bytes += bytesOf(target.texture, w, h);
      }
      target.texture.mipmaps = mips as Texture["mipmaps"];
      this.storage.push({ target, bytes });
      this.bytes += bytes;
    }
  }

  build(pass: DepthReducer<T>, depth: Texture, reversed: boolean, nearest?: Texture) {
    // R carries the requested extremum. A paired G always carries the opposite one.
    const maximum = this.channels === "farthest" ? !reversed : reversed;
    let source = depth;
    let lod = 0;
    for (const level of this.levels) {
      // SSR already has the complete surface prepass, including late draws.
      // Only the first reduction reads that input alongside phase-one depth.
      pass.reduce(source, lod, level.target, level.lod, maximum, nearest);
      nearest = undefined;
      source = level.target.texture;
      lod = level.lod;
    }
  }

  track(ledger: PhysicalResourceLedger) {
    for (const allocation of this.storage) {
      if (!ledger.isLive(allocation.id))
        allocation.id = ledger.create({
          resourceClass: "target",
          owner: "spatial.view.hiz",
          pass: "world3D",
          bytes: allocation.bytes,
        });
    }
  }

  dispose(ledger?: PhysicalResourceLedger) {
    for (const { target, id } of this.storage) {
      if (id !== undefined) ledger?.release(id);
      target.dispose();
    }
  }
}
