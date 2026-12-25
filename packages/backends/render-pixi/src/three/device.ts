import { bytesOf } from "./measure";
import { bindDestination, destinationReaders } from "./blend";
import type { Sampling } from "./materials";
import { TargetPool } from "../pool";
import { textureStorage } from "./modelTextures";
import type { DeviceProgram } from "./programs";
import { activeDiagnostic, type DiagnosticSession } from "../diagnostics";
import {
  type PhysicalResourceLedger,
  type SurfaceProgram,
  effectLimits,
  pickQuality,
  qualityRenderProfile,
  type GpuCaps,
  type QualityTier,
} from "@takten/render";
import { RenderTexture, Sprite, Texture, type Renderer, type TextureSource } from "pixi.js";
import {
  DepthTexture,
  FramebufferTexture,
  type Material,
  EquirectangularReflectionMapping,
  ExternalTexture,
  HalfFloatType,
  SRGBColorSpace,
  LinearFilter,
  LinearMipmapLinearFilter,
  ClampToEdgeWrapping,
  RepeatWrapping,
  MirroredRepeatWrapping,
  Mesh,
  UnsignedByteType,
  type Camera,
  type RenderTarget,
  type RenderTargetOptions,
  type Scene,
  type Texture as ThreeTexture,
  type WebGLRenderer,
} from "three";
import type { WebGPURenderer } from "three/webgpu";

export interface ViewColor {
  readonly quality?: QualityTier;
  readonly view?: import("@takten/render").View3D;
  readonly programs?: readonly DeviceProgram[];
  readonly clearColor: number;
  readonly clearAlpha: number;
  readonly exposure: number;
  readonly filmic: boolean;
  readonly linearOutput?: boolean;
}

type TextureRole = "color" | "premultiplied" | "data" | "environment";

export interface SpatialDevice {
  /** Retire scene resources before Three replaces its WebGL renderer in place. */
  onContextLoss?(release: () => void): () => void;
  /** Optional physical resource ledger for lifetime attribution. */
  attachLedger?(ledger: PhysicalResourceLedger): void;
  backfillResources?(): void;
  readonly volumes?: import("../fields/volume").FluidVolumes;
  readonly particleCompute?: import("../compute/runtime").ParticleCompute;
  readonly captures: number;
  readonly skippedSceneInputs: readonly string[];
  viewMaterial?(source: Material, inputs: import("./viewMaterials").ViewInputs): Material;
  createProgram(shader: SurfaceProgram, vertexColors?: boolean): DeviceProgram;
  readonly available: boolean;
  readonly renderer: WebGLRenderer | WebGPURenderer;
  beginFrame(seconds: number, quality?: QualityTier): void;
  draw(
    scene: Scene,
    camera: Camera,
    key: object,
    width: number,
    height: number,
    options: ViewColor,
  ): Texture;
  release(key: object): void;
  bindModelTextures?(resources: readonly object[]): void;
  uploadModelTexture?(texture: ThreeTexture): void;
  sample(texture: Texture, role?: TextureRole, sampling?: Sampling): ThreeTexture;
  retainCoverage(texture: ThreeTexture): (() => void) | undefined;
  targetBytes(): number;
  textureCosts?(): {
    scratchBytes: number;
    environmentBytes: number;
    conversionBytes: number;
    retiredBytes: number;
  };
  /** Physical target metrics of a single view's current render targets. */
  viewTargetInfo?(key: object):
    | {
        readonly bytes: number;
        readonly hdr: boolean;
        readonly samples: number;
        readonly resolveBytes: number;
        readonly depthBytes: number;
        readonly multisampleBytes: number;
      }
    | undefined;
  /** A named Pixi target has just been redrawn. */
  refresh(texture: Texture): void;
  enter(): void;
  leave(): void;
  restore(): void;
  dispose(): void | Promise<void>;
}

interface Published {
  readonly texture: Texture;
  update(): void;
  dispose(): void;
}

interface EnvironmentFilter<Cube extends RenderTarget> {
  fromEquirectangular(source: ThreeTexture, previous?: Cube): Cube;
  dispose(): void;
}

interface Transfer<T extends RenderTarget, Cube extends RenderTarget> extends Pick<
  SpatialDevice,
  | "available"
  | "onContextLoss"
  | "renderer"
  | "createProgram"
  | "viewMaterial"
  | "beginFrame"
  | "enter"
  | "leave"
  | "dispose"
  | "particleCompute"
  | "volumes"
> {
  readonly pixi: Renderer;
  caps(): GpuCaps;
  readonly samples: number;
  readonly Target: new (width: number, height: number, options: RenderTargetOptions) => T;
  createFilter(): EnvironmentFilter<Cube>;
  bind(target: T): void;
  publish(target: T): Published;
  borrow(texture: Texture): GPUTexture | WebGLTexture;
  bindSampler(texture: ExternalTexture, owner: ThreeTexture): () => void;
  decode(source: ExternalTexture, role: TextureRole): void;
  encode(source: ThreeTexture, options: ViewColor): void;
}

interface Picture<T> {
  opaque?: T;
  destination?: FramebufferTexture;
  destinationId?: number;
  linear: T;
  display: T;
  published?: Published;
  linearId?: number;
  displayId?: number;
  publishedId?: number;
  opaqueId?: number;
}

interface Sample<T> {
  target: T;
  environmentId?: number;
  borrowed?: ExternalTexture;
  readonly producer: Texture;
  readonly map: Map<Texture, Sample<T>>;
  references: number;
  state: "dirty" | "published" | "retired";
  ledgerId?: number;
  baselineReaders?: number;
  dispose(): void;
}

// Both r188 PMREM generators use six RGBA16F faces. The reusable source includes
// the whole mip chain, while the filtered result declares its own levels.
function cubeBytes(size: number, levels = Infinity) {
  let bytes = 0;
  for (let level = 0; level < levels && size > 0; level++, size >>= 1) {
    bytes += 6 * size * size * 8;
  }
  return bytes;
}

export function spatialDevice<T extends RenderTarget, Cube extends RenderTarget>(
  transfer: Transfer<T, Cube>,
): SpatialDevice {
  const { pixi, Target, samples, enter, leave } = transfer;
  let captures = 0;
  const skippedSceneInputs: string[] = [];
  const pictures = new Map<object, Picture<T>>();
  const samplers = new Map<ExternalTexture, () => void>();
  const inputs = {
    color: new Map<Texture, Sample<T>>(),
    premultiplied: new Map<Texture, Sample<T>>(),
    data: new Map<Texture, Sample<T>>(),
    environment: new Map<Texture, Sample<T>>(),
  };
  const inputMaps = new Set(Object.values(inputs));
  const transformed = new Map<string, Map<Texture, Sample<T>>>();
  const usedSamplers = new Set<string>();
  const wraps = {
    clamp: ClampToEdgeWrapping,
    repeat: RepeatWrapping,
    mirror: MirroredRepeatWrapping,
  };
  const regions = new WeakMap<TextureSource, Map<string, { input: Texture; users: number }>>();
  const regionRefs = new Map<Texture, { input: Texture; release: () => void }>();

  // Multiple asset handles may describe exactly the same rectangle on an atlas.
  // Its stable representative outlives any one handle, including the first one.
  function regionOf(texture: Texture) {
    if (texture instanceof RenderTexture) return texture;
    const ref = regionRefs.get(texture);
    if (ref) return ref.input;
    const { source, frame, orig, trim, rotate } = texture;
    const key = [
      frame.x,
      frame.y,
      frame.width,
      frame.height,
      orig.width,
      orig.height,
      trim?.x,
      trim?.y,
      trim?.width,
      trim?.height,
      rotate,
    ].join("/");
    let byRegion = regions.get(source);
    if (!byRegion) regions.set(source, (byRegion = new Map()));
    let region = byRegion.get(key);
    if (!region) {
      const input = new Texture({
        source,
        frame: frame.clone(),
        orig: orig.clone(),
        trim: trim?.clone(),
        rotate,
      });
      byRegion.set(key, (region = { input, users: 0 }));
    }
    region.users++;
    const release = () => {
      texture.off("update", release).off("destroy", release);
      source.off("unload", release);
      regionRefs.delete(texture);
      if (--region.users === 0) {
        byRegion.delete(key);
        region.input.destroy();
      }
    };
    regionRefs.set(texture, { input: region.input, release });
    source.on("unload", release);
    texture.on("update", release).on("destroy", release);
    return region.input;
  }
  // Coverage reads may outlive their input, especially for a frozen portrait.
  const versions = new Map<ThreeTexture, Sample<T>>();
  const environments = new Map<Sample<T>, Cube>();
  let filter: EnvironmentFilter<Cube> | undefined;
  let filterBytes = 0;
  let filterId: number | undefined;
  const scratch = new TargetPool();
  const converted = new Set<T>();
  const free = new Map<Texture, T>();
  const ids = new WeakMap<T, number>();
  const conversionBytes = (target: T) => bytesOf(target.texture);
  function dropTarget(target: T) {
    if (!converted.delete(target)) return;
    const id = ids.get(target);
    if (id !== undefined) ledger?.release(id);
    target.dispose();
  }
  function dropFree(texture: Texture) {
    const target = free.get(texture);
    if (!target) return;
    free.delete(texture);
    texture.off("destroy", dropFree).off("update", dropFree);
    dropTarget(target);
  }
  let capabilities: GpuCaps | undefined;
  let quality: QualityTier | undefined;
  let ledger: PhysicalResourceLedger | undefined;
  let nextReaderId = 1;

  function trackPicture(picture: Picture<T>): void {
    if (!ledger?.tracking) return;
    const { linear, display, opaque } = picture;
    const pixels = linear.width * linear.height;
    const colorBytes = linear.texture.type === HalfFloatType ? 8 : 4;
    const displayBytes = display.texture.type === HalfFloatType ? 8 : 4;
    if (!ledger.isLive(picture.linearId)) {
      picture.linearId = ledger.create({
        resourceClass: "target",
        owner: "spatial.view.linear",
        bytes: pixels * (colorBytes * (1 + linear.samples) + 4 * Math.max(1, linear.samples)),
        pass: "world3D",
      });
      picture.displayId = ledger.create({
        resourceClass: "target",
        owner: "spatial.view.display",
        bytes: pixels * displayBytes,
        pass: "world3D.encode",
      });
    }
    if (picture.published && pixi.name === "webgpu" && !ledger.isLive(picture.publishedId))
      picture.publishedId = ledger.create({
        resourceClass: "texture",
        owner: "spatial.view.published",
        bytes: pixels * displayBytes,
      });
    if (picture.destination && !ledger.isLive(picture.destinationId))
      picture.destinationId = ledger.create({
        resourceClass: "texture",
        owner: "spatial.view.destination",
        bytes: pixels * colorBytes,
      });
    if (opaque && !ledger.isLive(picture.opaqueId))
      picture.opaqueId = ledger.create({
        resourceClass: "target",
        owner: "spatial.view.opaque",
        bytes: pixels * (colorBytes + 4),
        pass: "world3D.opaque",
      });
  }

  function trackConversion(target: T) {
    if (!ledger?.tracking) return;
    const previous = ids.get(target);
    if (ledger.isLive(previous)) return previous;
    const id = ledger.create({
      resourceClass: "texture",
      owner: "spatial.sample",
      bytes: conversionBytes(target),
    });
    ids.set(target, id);
    return id;
  }

  function trackSample(sample: Sample<T>) {
    if (!ledger?.tracking || !converted.has(sample.target)) return;
    const cube = environments.get(sample);
    if (cube && !ledger.isLive(sample.environmentId))
      sample.environmentId = ledger.create({
        resourceClass: "texture",
        owner: "spatial.environment",
        bytes: cubeBytes(cube.width, cube.texture.mipmaps.length),
      });
    if (filterBytes && !ledger.isLive(filterId))
      filterId = ledger.create({
        resourceClass: "target",
        owner: "spatial.environment.scratch",
        bytes: filterBytes,
      });
    if (ledger.isLive(sample.ledgerId)) return;
    sample.ledgerId = trackConversion(sample.target);
    sample.baselineReaders = 0;
  }

  function pictureBytes(picture: Picture<T>): number {
    const { linear, display, published, opaque } = picture;
    const pixels = linear.width * linear.height;
    const color = linear.texture.type === HalfFloatType ? 8 : 4;
    const displayBytes = display.texture.type === HalfFloatType ? 8 : 4;
    let bytes = pixels * (color * (1 + linear.samples) + 4 * Math.max(1, linear.samples));
    if (opaque) bytes += pixels * (color + 4);
    if (picture.destination) bytes += pixels * color;
    bytes += display.width * display.height * displayBytes;
    if (published && pixi.name === "webgpu") bytes += pixels * displayBytes;
    return bytes;
  }

  function caps() {
    return (capabilities ??= transfer.caps());
  }

  function release(key: object) {
    const picture = pictures.get(key);
    if (!picture) return;
    pictures.delete(key);
    if (picture.linearId !== undefined) ledger?.release(picture.linearId);
    if (picture.displayId !== undefined) ledger?.release(picture.displayId);
    if (picture.publishedId !== undefined) ledger?.release(picture.publishedId);
    if (picture.opaqueId !== undefined) ledger?.release(picture.opaqueId);
    if (picture.destinationId !== undefined) ledger?.release(picture.destinationId);
    picture.destination?.dispose();
    picture.published?.dispose();
    picture.display.dispose();
    picture.linear.dispose();
    picture.opaque?.dispose();
  }

  function restore() {
    capabilities = undefined;
    for (const ref of regionRefs.values()) ref.release();
    for (const release of samplers.values()) release();
    for (const key of pictures.keys()) release(key);
    for (const map of inputMaps) {
      for (const sample of map.values()) sample.dispose();
    }
    for (const texture of free.keys()) dropFree(texture);
    for (const map of transformed.values()) inputMaps.delete(map);
    transformed.clear();
    usedSamplers.clear();
    for (const target of converted) dropTarget(target);
    versions.clear();
    scratch.dispose();
  }

  function createSample(
    texture: Texture,
    map: Map<Texture, Sample<T>>,
    role: TextureRole,
    sampling?: Sampling,
  ): Sample<T> {
    const { source } = texture;
    const invalidate = () => {
      sample.state = "dirty";
    };
    const dispose = () => {
      if (sample.state === "retired") return;
      sample.state = "retired";
      map.delete(texture);
      texture.off("destroy", dispose).off("update", dispose);
      source.off("unload", unload).off("update", invalidate);
      sample.borrowed?.dispose();
      sample.borrowed = undefined;
      releaseVersion(sample);
    };
    const unload = () => {
      dropFree(texture);
      dispose();
    };
    const targetWidth = Math.round(texture.width * source.resolution);
    const targetHeight = Math.round(texture.height * source.resolution);
    const environment = map === inputs.environment;
    const sampleType = environment && caps().halfFloatTargets ? HalfFloatType : UnsignedByteType;
    let target = map === inputs.color ? free.get(texture) : undefined;
    if (target && (target.width !== targetWidth || target.height !== targetHeight)) {
      dropFree(texture);
      target = undefined;
    }
    if (target) {
      texture.off("destroy", dropFree).off("update", dropFree);
      free.delete(texture);
    } else {
      target = new Target(targetWidth, targetHeight, {
        type: sampleType,
        depthBuffer: false,
        ...((role === "color" || role === "premultiplied") && { colorSpace: SRGBColorSpace }),
        ...(sampling && {
          generateMipmaps: true,
          minFilter: LinearMipmapLinearFilter,
          wrapS: wraps[sampling.wrapU],
          wrapT: wraps[sampling.wrapV],
        }),
      });
      if (sampling) {
        target.texture.repeat.set(sampling.uvScaleX, sampling.uvScaleY);
        target.texture.offset.set(sampling.uvOffsetX, sampling.uvOffsetY);
        target.texture.updateMatrix();
      }
      converted.add(target);
    }
    const sample: Sample<T> = {
      target,
      producer: texture,
      map,
      references: 1,
      state: "dirty",
      dispose,
    };
    texture.on("destroy", dispose).on("update", dispose);
    source.on("unload", unload).on("update", invalidate);
    map.set(texture, sample);
    versions.set(sample.target.texture, sample);
    return sample;
  }

  function releaseVersion(sample: Sample<T>) {
    if (--sample.references > 0) {
      if (sample.state === "retired" && sample.ledgerId !== undefined) {
        ledger?.retire(sample.ledgerId);
      }
      return;
    }
    versions.delete(sample.target.texture);
    if (sample.environmentId !== undefined) ledger?.release(sample.environmentId);
    const environment = environments.get(sample);
    if (environment) {
      environments.delete(sample);
      environment.dispose();
    }
    if (filter && !environments.size) {
      filter.dispose();
      filter = undefined;
      filterBytes = 0;
      if (filterId !== undefined) ledger?.release(filterId);
      filterId = undefined;
    }
    const { target, producer, map } = sample;
    const active = map.get(producer);
    if (
      map === inputs.color &&
      active &&
      !producer.destroyed &&
      converted.has(target) &&
      active.target.width === target.width &&
      active.target.height === target.height &&
      !free.has(producer)
    ) {
      free.set(producer, target);
      producer.once("destroy", dropFree).once("update", dropFree);
      if (sample.ledgerId !== undefined) ledger?.reuse(sample.ledgerId);
    } else dropTarget(target);
  }

  function prefilter(sample: Sample<T>) {
    enter();
    try {
      filter ??= transfer.createFilter();
      const source = sample.target.texture;
      source.mapping = EquirectangularReflectionMapping;
      const result = filter.fromEquirectangular(source, environments.get(sample));
      environments.set(sample, result);
      filterBytes = cubeBytes(result.width);
      trackSample(sample);
    } finally {
      leave();
    }
  }

  function borrow(input: Texture) {
    const borrowed = new ExternalTexture(transfer.borrow(input));
    borrowed.generateMipmaps = false;
    borrowed.minFilter = LinearFilter;
    return borrowed;
  }

  function decode(borrowed: ExternalTexture, target: T, role: TextureRole) {
    enter();
    try {
      transfer.bind(target);
      transfer.decode(borrowed, role);
    } finally {
      leave();
    }
  }

  function convert(texture: Texture, sample: Sample<T>, role: TextureRole) {
    const { target } = sample;
    const { source, frame } = texture;
    if (
      !source.antialias &&
      !texture.trim &&
      !texture.rotate &&
      frame.x === 0 &&
      frame.y === 0 &&
      frame.width === source.width &&
      frame.height === source.height &&
      (texture instanceof RenderTexture ||
        (source.alphaMode !== "no-premultiply-alpha" && source.uploadMethodId === "image"))
    ) {
      sample.borrowed ??= borrow(texture);
      decode(sample.borrowed, target, role);
      return;
    }
    // Let Pixi expand trimmed/rotated atlas frames and resolve multisample renderbuffers.
    const { width, height } = target;
    const input = scratch.acquire({ width, height });
    const sprite = new Sprite({ texture, width, height });
    let borrowed: ExternalTexture | undefined;
    try {
      pixi.render({ container: sprite, target: input, clear: true, clearColor: [0, 0, 0, 0] });
      borrowed = borrow(input);
      decode(borrowed, target, role);
    } finally {
      borrowed?.dispose();
      sprite.destroy();
      // GlRenderTargetSystem.resetState keeps the current target. Shader warmup
      // reads its color attachments before another Pixi draw can replace it.
      if (pixi.name === "webgl" && transfer.available)
        pixi.renderTarget.bind({ target: pixi.view.texture, clear: false });
      scratch.release(input);
    }
  }

  return {
    uploadModelTexture(texture) {
      enter();
      try {
        transfer.renderer.initTexture(texture);
      } finally {
        leave();
      }
    },
    bindModelTextures(resources) {
      for (const texture of resources) {
        if (!(texture instanceof ExternalTexture) || samplers.has(texture)) continue;
        const owner = textureStorage(texture);
        if (owner === texture) continue;
        enter();
        try {
          const detach = transfer.bindSampler(texture, owner);
          const release = () => {
            samplers.delete(texture);
            texture.removeEventListener("dispose", release);
            detach();
            texture.sourceTexture = null;
          };
          samplers.set(texture, release);
          texture.addEventListener("dispose", release);
          texture.needsUpdate = true;
        } finally {
          leave();
        }
      }
    },
    attachLedger(nextLedger) {
      ledger = nextLedger;
      scratch.attachLedger(nextLedger);
      this.backfillResources?.();
    },
    backfillResources() {
      scratch.backfill();
      for (const target of converted) trackConversion(target);
      for (const picture of pictures.values()) trackPicture(picture);
      for (const sample of versions.values()) {
        trackSample(sample);
        if (!ledger?.tracking || sample.ledgerId === undefined) continue;
        const readers = sample.references - (sample.state === "retired" ? 0 : 1);
        const missing = readers - ledger.readersOf(sample.ledgerId).length;
        for (let i = 0; i < missing; i++) {
          sample.baselineReaders = (sample.baselineReaders ?? 0) + 1;
          ledger.addReader(sample.ledgerId, "coverage:baseline:" + sample.baselineReaders);
        }
        if (sample.state === "retired") ledger.retire(sample.ledgerId);
      }
    },
    createProgram: transfer.createProgram,
    viewMaterial: transfer.viewMaterial,
    onContextLoss: transfer.onContextLoss,
    particleCompute: transfer.particleCompute,
    volumes: transfer.volumes,
    skippedSceneInputs,
    get captures() {
      return captures;
    },
    get available() {
      return transfer.available;
    },
    get renderer() {
      return transfer.renderer;
    },
    enter,
    leave,
    release,
    restore,
    viewTargetInfo(key) {
      const picture = pictures.get(key);
      if (!picture) return undefined;
      return {
        bytes: pictureBytes(picture),
        depthBytes:
          picture.linear.width *
          picture.linear.height *
          4 *
          (Math.max(1, picture.linear.samples) + (picture.opaque ? 1 : 0)),
        resolveBytes: picture.linear.samples
          ? picture.linear.width *
            picture.linear.height *
            (picture.linear.texture.type === HalfFloatType ? 8 : 4)
          : 0,
        multisampleBytes:
          picture.linear.width *
          picture.linear.height *
          picture.linear.samples *
          (picture.linear.texture.type === HalfFloatType ? 8 : 4),
        hdr: picture.linear.texture.type === HalfFloatType,
        samples: Math.max(1, picture.linear.samples || 1),
      };
    },
    textureCosts() {
      let environmentBytes = filterBytes;
      for (const cube of environments.values())
        environmentBytes += cubeBytes(cube.width, cube.texture.mipmaps.length);
      let conversion = 0;
      let retiredBytes = 0;
      for (const target of converted) conversion += conversionBytes(target);
      for (const sample of versions.values())
        if (sample.state === "retired" && converted.has(sample.target))
          retiredBytes += conversionBytes(sample.target);
      return {
        scratchBytes: scratch.transientBytes,
        environmentBytes,
        conversionBytes: conversion,
        retiredBytes,
      };
    },
    targetBytes() {
      let bytes = scratch.transientBytes + filterBytes + (transfer.volumes?.bytes() ?? 0);
      for (const cube of environments.values()) {
        bytes += cubeBytes(cube.width, cube.texture.mipmaps.length);
      }
      for (const picture of pictures.values()) {
        bytes += pictureBytes(picture);
      }
      for (const target of converted) bytes += conversionBytes(target);
      return bytes;
    },
    retainCoverage(texture) {
      const sample = versions.get(texture);
      if (!sample) return;
      sample.references++;
      const trackedId = ledger?.tracking ? sample.ledgerId : undefined;
      const readerId = nextReaderId++;
      if (trackedId !== undefined) ledger?.addReader(trackedId, "coverage:" + readerId);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (sample.ledgerId !== undefined) {
          if (trackedId === sample.ledgerId)
            ledger?.removeReader(trackedId, "coverage:" + readerId);
          else if (sample.baselineReaders)
            ledger?.removeReader(sample.ledgerId, "coverage:baseline:" + sample.baselineReaders--);
        }
        releaseVersion(sample);
      };
    },
    beginFrame(seconds, tier) {
      for (const [key, map] of transformed)
        if (!usedSamplers.has(key)) {
          for (const sample of map.values()) sample.dispose();
          transformed.delete(key);
          inputMaps.delete(map);
        }
      usedSamplers.clear();
      scratch.endFrame();
      captures = 0;
      quality = tier;
      transfer.beginFrame(seconds);
      transfer.volumes?.beginFrame();
    },
    draw(scene, camera, key, width, height, options) {
      const tier = options.quality ?? quality ?? pickQuality(caps());
      const profile = qualityRenderProfile(tier, caps().halfFloatTargets);
      const type = profile.linearHdr ? HalfFloatType : UnsignedByteType;
      const displayType =
        options.linearOutput && profile.linearHdr ? HalfFloatType : UnsignedByteType;
      const readers = destinationReaders(scene);
      const multisampling = readers.length ? 0 : samples;
      let picture = pictures.get(key);
      if (
        !picture ||
        !!picture.destination !== !!readers.length ||
        picture.linear.texture.type !== type ||
        picture.display.texture.type !== displayType ||
        picture.display.width !== width ||
        picture.display.height !== height ||
        picture.published?.texture.destroyed
      ) {
        release(key);
        picture = {
          linear: new Target(width, height, { type, samples: multisampling }),
          display: new Target(width, height, { type: displayType, depthBuffer: false }),
        };
        if (readers.length) {
          picture.destination = new FramebufferTexture(width, height);
          picture.destination.type = type;
        }
        pictures.set(key, picture);
      }
      trackPicture(picture);
      enter();
      try {
        transfer.renderer.setClearColor(options.clearColor, options.clearAlpha);
        let programs = options.programs;
        let volume = transfer.volumes?.select(camera, options.view);
        skippedSceneInputs.length = 0;
        // Preparation visits each shader independently. At runtime only consumers
        // of an unavailable view input yield, while the base scene still draws.
        if (options.view && captures >= effectLimits[tier].scenePasses) {
          if (volume) {
            skippedSceneInputs.push("volume");
            volume = false;
          }
          programs = programs?.filter(({ shader, material }) => {
            if (!shader.spatial.color && !shader.spatial.depth) return true;
            skippedSceneInputs.push(shader.sourceFile);
            material.visible = false;
            return false;
          });
        }
        const depth = volume || (programs?.some(({ shader }) => shader.spatial.depth) ?? false);
        const capture = depth || programs?.some(({ shader }) => shader.spatial.color);
        if (picture.opaque && (!capture || !!picture.opaque.depthTexture !== depth)) {
          if (picture.opaqueId !== undefined) {
            ledger?.release(picture.opaqueId);
            picture.opaqueId = undefined;
          }
          picture.opaque.dispose();
          picture.opaque = undefined;
        }
        if (programs)
          for (const program of programs)
            if (!program.material.transparent) program.bind(camera, width, height);
        if (capture) {
          // Keep the sampled pass single-sample on both devices. WebGPU has no
          // automatic multisample depth resolve. The final pass keeps its MSAA.
          if (!picture.opaque) {
            picture.opaque = new Target(width, height, {
              type,
              ...(depth && { depthTexture: new DepthTexture(width, height) }),
            });
            trackPicture(picture);
          }
          transfer.bind(picture.opaque);
          drawOpaque(transfer.renderer, scene, camera);
          captures++;
        }
        if (programs)
          for (const program of programs)
            if (program.material.transparent) program.bind(camera, width, height, picture.opaque);
        transfer.bind(picture.linear);
        const reset = picture.destination && bindDestination(readers, picture.destination);
        try {
          if (volume) transfer.volumes!.draw(scene, picture.opaque!.depthTexture!);
          transfer.particleCompute?.draw(scene, camera, options.view);
          const diagnostic = options.view && activeDiagnostic(pixi);
          if (diagnostic) drawTracked(transfer.renderer, scene, camera, diagnostic);
          else transfer.renderer.render(scene, camera);
        } finally {
          reset?.();
          transfer.particleCompute?.detach();
        }
        transfer.bind(picture.display);
        transfer.encode(picture.linear.texture, options);
        if (!picture.published) {
          picture.published = transfer.publish(picture.display);
          trackPicture(picture);
        }
        picture.published.update();
        return picture.published.texture;
      } catch (error) {
        release(key);
        throw error;
      } finally {
        transfer.volumes?.detach();
        leave();
      }
    },
    refresh(texture) {
      texture = regionRefs.get(texture)?.input ?? texture;
      for (const map of inputMaps) {
        const sample = map.get(texture);
        if (sample) sample.state = "dirty";
      }
    },
    sample(texture, role = "color", sampling) {
      texture = regionOf(texture);
      let map = inputs[role];
      if (sampling) {
        const key = role + JSON.stringify(sampling);
        usedSamplers.add(key);
        const prior = transformed.get(key);
        if (prior) map = prior;
        else {
          map = new Map();
          transformed.set(key, map);
          inputMaps.add(map);
        }
      }
      const prior = map.get(texture);
      if (prior?.state === "dirty" && prior.references > 1) prior.dispose();
      const sample = map.get(texture) ?? createSample(texture, map, role, sampling);
      trackSample(sample);
      activeDiagnostic(pixi)?.read(texture.source);
      if (sample.state === "dirty") {
        try {
          convert(texture, sample, role);
          if (role === "environment") prefilter(sample);
          sample.state = "published";
        } catch (error) {
          sample.dispose();
          throw error;
        }
      }
      return role === "environment" ? environments.get(sample)!.texture : sample.target.texture;
    },
    dispose() {
      restore();
      transfer.particleCompute?.dispose();
      transfer.volumes?.dispose();
      return transfer.dispose();
    },
  };
}

/** Observe Three's final color pass after layer selection, material checks and frustum culling. */
function drawTracked(
  renderer: SpatialDevice["renderer"],
  scene: Scene,
  camera: Camera,
  diagnostic: DiagnosticSession,
) {
  const { submissions } = diagnostic;
  const previous = new Map<Mesh, Mesh["onAfterRender"]>();
  try {
    for (const root of scene.children) {
      const { world, entity, entities, particles, modelInstance } = root.userData;
      if (!modelInstance && (!submissions || (world !== submissions.world && !particles))) continue;
      root.traverseVisible((mesh) => {
        if (!(mesh instanceof Mesh)) return;
        const after = mesh.onAfterRender;
        previous.set(mesh, after);
        mesh.onAfterRender = function (...args) {
          after.apply(this, args);
          if (args[2] !== camera) return;
          if (modelInstance) diagnostic.recordModel(modelInstance.path);
          if (!submissions || (world !== submissions.world && !particles)) return;
          if (particles) submissions.particles.add(particles);
          else if (entities) for (const id of entities) submissions.entities.add(id);
          else submissions.entities.add(entity);
        };
      });
    }
    renderer.render(scene, camera);
  } finally {
    for (const [mesh, after] of previous) mesh.onAfterRender = after;
  }
}

/** Hide transparent slots, including mixed materials in imported mesh groups. */
function drawOpaque(renderer: SpatialDevice["renderer"], scene: Scene, camera: Camera) {
  const hidden: Material[] = [];
  function hide(material: Material) {
    if (material.visible && material.transparent) {
      hidden.push(material);
      material.visible = false;
    }
  }
  try {
    scene.traverseVisible((object) => {
      const material = (object as { material?: Material | Material[] }).material;
      if (Array.isArray(material)) material.forEach(hide);
      else if (material) hide(material);
    });
    renderer.render(scene, camera);
  } finally {
    for (const material of hidden) material.visible = true;
  }
}
