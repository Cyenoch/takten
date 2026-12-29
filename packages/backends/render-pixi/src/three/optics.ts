import type {
  PhysicalResourceLedger,
  QualityRenderProfile,
  QualityTier,
  SpatialCameraPost,
} from "@takten/render";
import {
  Color,
  HalfFloatType,
  UnsignedByteType,
  Vector2,
  Vector4,
  type RenderTarget,
  type Texture,
} from "three";
import { planBloomLevels, type BloomLevelDesc } from "../bloom";
import type { TargetFactory } from "./hiz";
import { bytesOf } from "./measure";

export class OpticsUniforms {
  readonly lens = new Vector4();
  readonly clip = new Vector2();
  readonly threshold = new Vector2();
  readonly texel = new Vector2();
  readonly glow = new Color();
  readonly tone = new Vector2();
  gain = 1;
}

export interface OpticsPipeline<T extends RenderTarget> {
  readonly uniforms: OpticsUniforms;
  focus(source: Texture, depth: Texture, target: T): void;
  prefilter(source: Texture, target: T): void;
  down(source: Texture, target: T): void;
  up(source: Texture, target: T): void;
  combine(source: Texture, bloom: Texture, target: T): void;
  dispose(): void;
}

/** One view's scratch storage. Its scene image remains available for linear inspection. */
export class OpticsTargets<T extends RenderTarget> {
  private readonly attachments: { target: T; name: string; bytes: number; id?: number }[] = [];
  private readonly levels: T[] = [];
  private readonly focused?: T;
  private readonly combined?: T;
  bytes = 0;

  constructor(
    Target: TargetFactory<T>,
    linear: T,
    display: T,
    readonly tier: QualityTier,
    profile: QualityRenderProfile,
    focus: boolean,
    bloom: boolean,
    curve: boolean,
  ) {
    const { width, height, texture } = linear;
    const create = (name: string, w = width, h = height, type = texture.type) => {
      const target = new Target(w, h, { type, depthBuffer: false });
      const bytes = bytesOf(target.texture);
      this.bytes += bytes;
      this.attachments.push({ target, name, bytes });
      return target;
    };
    if (bloom || curve) this.combined = create("camera");
    // The display attachment is free until the transfer pass, and can serve as a
    // temporary lens image if the combine pass consumes it before that transfer.
    if (focus)
      this.focused =
        this.combined && display.texture.type === texture.type ? display : create("dof");
    if (bloom) {
      const levels: BloomLevelDesc[] = [];
      planBloomLevels(width, height, tier, profile.bloomFormat, levels);
      for (const level of levels)
        this.levels.push(
          create(
            "bloom",
            level.width,
            level.height,
            level.format === "rgba16float" ? HalfFloatType : UnsignedByteType,
          ),
        );
    }
  }

  matches(tier: QualityTier, focus: boolean, bloom: boolean, curve: boolean) {
    return (
      this.tier === tier &&
      !!this.focused === focus &&
      this.levels.length > 0 === bloom &&
      !!this.combined === (bloom || curve)
    );
  }

  render(
    pipeline: OpticsPipeline<T>,
    source: Texture,
    depth: Texture | null | undefined,
    post: SpatialCameraPost,
    reversed: boolean,
    exposure: number,
  ): Texture {
    const u = pipeline.uniforms;
    if (this.focused) {
      const lens = post.dof!;
      u.lens.set(lens.focusDistance, lens.cocScale, lens.maxBlurRadius, Number(reversed));
      u.clip.set(lens.near, lens.far);
      pipeline.focus(source, depth!, this.focused);
      source = this.focused.texture;
    }
    if (!this.combined) return source;
    const first = this.levels[0];
    if (first) {
      const bloom = post.bloom!;
      u.threshold.set(bloom.threshold, bloom.knee);
      u.texel.set(1 / first.width, 1 / first.height);
      u.gain = 0.3 + 0.7 * bloom.spread;
      u.glow.setHex(bloom.tint).multiplyScalar(bloom.intensity);
      pipeline.prefilter(source, first);
      for (let i = 1; i < this.levels.length; i++) {
        const from = this.levels[i - 1]!;
        u.texel.set(1 / from.width, 1 / from.height);
        pipeline.down(from.texture, this.levels[i]!);
      }
      for (let i = this.levels.length - 1; i > 0; i--) {
        const from = this.levels[i]!;
        u.texel.set(1 / from.width, 1 / from.height);
        pipeline.up(from.texture, this.levels[i - 1]!);
      }
    } else u.glow.setRGB(0, 0, 0);
    const curve = post.color?.tonemap ?? 0;
    u.tone.set(curve ? exposure : 1, curve);
    pipeline.combine(source, first?.texture ?? source, this.combined);
    return this.combined.texture;
  }

  track(ledger: PhysicalResourceLedger) {
    for (const attachment of this.attachments) {
      if (!ledger.isLive(attachment.id))
        attachment.id = ledger.create({
          resourceClass: "target",
          owner: "spatial.view." + attachment.name,
          bytes: attachment.bytes,
          pass: "world3D",
        });
    }
  }

  dispose(ledger?: PhysicalResourceLedger) {
    for (const { id, target } of this.attachments) {
      if (id !== undefined) ledger?.release(id);
      target.dispose();
    }
  }
}
