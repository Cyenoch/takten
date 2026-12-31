import type { AutoExposure } from "../backend";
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
  Matrix4,
  Vector2,
  Vector3,
  Vector4,
  type Camera,
  type RenderTarget,
  type Texture,
} from "three";
import { uniformSlots } from "@takten/render";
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

export interface ExposureMeter {
  readonly bytes: number;
  update(source: Texture, settings: AutoExposure, seconds: number, reset: boolean): Texture;
  dispose(): void;
}

export interface SceneEntry {
  readonly shader: import("@takten/render").ShaderDef;
  readonly values: Float32Array;
  readonly map?: Texture;
  readonly associateMap?: boolean;
  readonly scale: number;
  readonly time: number;
}

/** Per-program values shared by ShaderMaterial uniforms and Three's uniform nodes. */
export function sceneParameters(shader: SceneEntry["shader"]) {
  const size = new Vector2();
  const inverse = new Matrix4();
  const slots = uniformSlots(shader.uniforms, shader.name).map(({ name, size, offset }) => ({
    name,
    offset,
    value: size === 1 ? 0 : size === 2 ? new Vector2() : size === 3 ? new Vector3() : new Vector4(),
  }));
  return {
    size,
    inverse,
    slots,
    update(camera: Camera, target: RenderTarget, values: Float32Array) {
      size.set(target.width, target.height);
      if (shader.post!.reads.includes("inverseViewProjection"))
        inverse.multiplyMatrices(camera.matrixWorld, camera.projectionMatrixInverse);
      for (const slot of slots) {
        if (typeof slot.value === "number") slot.value = values[slot.offset]!;
        else slot.value.fromArray(values, slot.offset);
      }
    },
  };
}

export interface OpticsPipeline<T extends RenderTarget> {
  scene(
    entry: SceneEntry,
    camera: Camera,
    source: Texture,
    depth: Texture | undefined,
    target: T,
  ): void;
  meter(): ExposureMeter;
  readonly uniforms: OpticsUniforms;
  focus(source: Texture, depth: Texture, target: T): void;
  prefilter(source: Texture, target: T): void;
  down(source: Texture, target: T): void;
  up(source: Texture, target: T): void;
  combine(source: Texture, bloom: Texture, target: T, ev?: Texture): void;
  dispose(): void;
}

/** One view's scratch storage. Its scene image remains available for linear inspection. */
export class OpticsTargets<T extends RenderTarget> {
  private readonly attachments: { target: T; name: string; bytes: number; id?: number }[] = [];
  private readonly levels: T[] = [];
  private readonly stages: T[] = [];
  private readonly scales: number[] = [];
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
    entries?: readonly SceneEntry[],
  ) {
    const { width, height, texture } = linear;
    const create = (name: string, w = width, h = height, type = texture.type) => {
      const target = new Target(w, h, { type, depthBuffer: false });
      const bytes = bytesOf(target.texture);
      this.bytes += bytes;
      this.attachments.push({ target, name, bytes });
      return target;
    };
    if (entries) {
      for (const { scale } of entries) {
        const w = Math.max(1, Math.floor(width * scale));
        const h = Math.max(1, Math.floor(height * scale));
        const previous = this.stages.at(-1);
        const reused = this.stages.find(
          (target) => target !== previous && target.width === w && target.height === h,
        );
        this.stages.push(reused ?? create("scenePost", w, h));
        this.scales.push(scale);
      }
    }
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

  matches(
    tier: QualityTier,
    focus: boolean,
    bloom: boolean,
    curve: boolean,
    entries?: readonly SceneEntry[],
  ) {
    return (
      this.tier === tier &&
      this.scales.length === (entries?.length ?? 0) &&
      this.scales.every((scale, i) => entries![i]!.scale === scale) &&
      !!this.focused === focus &&
      this.levels.length > 0 === bloom &&
      !!this.combined === (bloom || curve)
    );
  }

  scene(
    pipeline: OpticsPipeline<T>,
    entries: readonly SceneEntry[],
    camera: Camera,
    source: Texture,
    depth?: Texture,
  ) {
    for (let i = 0; i < entries.length; i++) {
      const target = this.stages[i]!;
      pipeline.scene(entries[i]!, camera, source, depth, target);
      source = target.texture;
    }
    return source;
  }

  render(
    pipeline: OpticsPipeline<T>,
    source: Texture,
    depth: Texture | null | undefined,
    post: SpatialCameraPost,
    reversed: boolean,
    exposure: number,
    ev: Texture | undefined,
    entries: readonly SceneEntry[] | undefined,
    camera: Camera,
  ): Texture {
    const u = pipeline.uniforms;
    if (this.focused) {
      const lens = post.dof!;
      u.lens.set(lens.focusDistance, lens.cocScale, lens.maxBlurRadius, Number(reversed));
      u.clip.set(lens.near, lens.far);
      pipeline.focus(source, depth!, this.focused);
      source = this.focused.texture;
    }
    if (entries) source = this.scene(pipeline, entries, camera, source, depth ?? undefined);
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
    pipeline.combine(source, first?.texture ?? source, this.combined, ev);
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
