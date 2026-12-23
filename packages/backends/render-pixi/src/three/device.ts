import type { SurfaceProgram } from "./programs";
import { activeDiagnostic } from "../diagnostics";
import {
  type FrameSubmissions,
  type SpatialShader,
  effectLimits,
  pickQuality,
  qualityRenderProfile,
  type GpuCaps,
  type QualityTier,
} from "@takten/render";
import { RenderTexture, Sprite, type Renderer, type Texture } from "pixi.js";
import {
  DepthTexture,
  type Material,
  EquirectangularReflectionMapping,
  ExternalTexture,
  HalfFloatType,
  LinearFilter,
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
  readonly view?: import("@takten/render").View3D;
  readonly programs?: readonly SurfaceProgram[];
  readonly clearColor: number;
  readonly clearAlpha: number;
  readonly exposure: number;
  readonly filmic: boolean;
}

export interface SpatialDevice {
  /** Retire scene resources before Three replaces its WebGL renderer in place. */
  onContextLoss?(release: () => void): () => void;
  readonly volumes?: import("../fields/volume").FluidVolumes;
  readonly particleCompute?: import("../compute/runtime").ParticleCompute;
  readonly captures: number;
  readonly skippedSceneInputs: readonly string[];
  createProgram(shader: SpatialShader, vertexColors?: boolean): SurfaceProgram;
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
  sample(texture: Texture, role?: "color" | "data" | "environment"): ThreeTexture;
  retainCoverage(texture: ThreeTexture): (() => void) | undefined;
  targetBytes(): number;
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
  borrow(texture: RenderTexture): GPUTexture | WebGLTexture;
  decode(source: ExternalTexture, data: boolean): void;
  encode(source: ThreeTexture, options: ViewColor): void;
}

interface Picture<T> {
  opaque?: T;
  linear: T;
  display: T;
  published?: Published;
}

interface Sample<T> {
  target: T;
  borrowed?: ExternalTexture;
  references: number;
  dirty: boolean;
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
  const inputs = {
    color: new Map<Texture, Sample<T>>(),
    data: new Map<Texture, Sample<T>>(),
    environment: new Map<Texture, Sample<T>>(),
  };
  const inputMaps = Object.values(inputs);
  // Coverage reads may outlive their input, especially for a frozen portrait.
  const versions = new Map<ThreeTexture, Sample<T>>();
  const environments = new Map<Sample<T>, Cube>();
  let filter: EnvironmentFilter<Cube> | undefined;
  let filterBytes = 0;
  let capabilities: GpuCaps | undefined;
  let quality: QualityTier | undefined;

  function caps() {
    return (capabilities ??= transfer.caps());
  }

  function release(key: object) {
    const picture = pictures.get(key);
    if (!picture) return;
    pictures.delete(key);
    picture.published?.dispose();
    picture.display.dispose();
    picture.linear.dispose();
    picture.opaque?.dispose();
  }

  function restore() {
    capabilities = undefined;
    for (const key of pictures.keys()) release(key);
    for (const map of inputMaps) {
      for (const sample of map.values()) sample.dispose();
    }
  }

  function createSample(texture: Texture, map: Map<Texture, Sample<T>>): Sample<T> {
    const { source } = texture;
    const invalidate = () => {
      sample.dirty = true;
    };
    const dispose = () => {
      map.delete(texture);
      texture.off("destroy", dispose).off("update", dispose);
      source.off("unload", dispose).off("update", invalidate);
      sample.borrowed?.dispose();
      releaseVersion(sample);
    };
    const sample: Sample<T> = {
      target: new Target(
        Math.round(texture.width * source.resolution),
        Math.round(texture.height * source.resolution),
        { type: caps().halfFloatTargets ? HalfFloatType : UnsignedByteType, depthBuffer: false },
      ),
      references: 1,
      dirty: true,
      dispose,
    };
    texture.on("destroy", dispose).on("update", dispose);
    source.on("unload", dispose).on("update", invalidate);
    map.set(texture, sample);
    versions.set(sample.target.texture, sample);
    return sample;
  }

  function releaseVersion(sample: Sample<T>) {
    if (--sample.references) return;
    versions.delete(sample.target.texture);
    const environment = environments.get(sample);
    if (environment) {
      environments.delete(sample);
      environment.dispose();
    }
    if (filter && !environments.size) {
      filter.dispose();
      filter = undefined;
      filterBytes = 0;
    }
    sample.target.dispose();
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
    } finally {
      leave();
    }
  }

  function borrow(input: RenderTexture) {
    const borrowed = new ExternalTexture(transfer.borrow(input));
    borrowed.generateMipmaps = false;
    borrowed.minFilter = LinearFilter;
    return borrowed;
  }

  function decode(borrowed: ExternalTexture, target: T, data: boolean) {
    enter();
    try {
      transfer.bind(target);
      transfer.decode(borrowed, data);
    } finally {
      leave();
    }
  }

  function convert(texture: Texture, sample: Sample<T>, data: boolean) {
    const { target } = sample;
    if (texture instanceof RenderTexture && !texture.source.antialias) {
      sample.borrowed ??= borrow(texture);
      decode(sample.borrowed, target, data);
      return;
    }
    // Let Pixi expand trimmed/rotated atlas frames and resolve multisample renderbuffers.
    const { width, height } = target;
    const input = RenderTexture.create({ width, height });
    const sprite = new Sprite({ texture, width, height });
    let borrowed: ExternalTexture | undefined;
    try {
      pixi.render({ container: sprite, target: input, clear: true, clearColor: [0, 0, 0, 0] });
      borrowed = borrow(input);
      decode(borrowed, target, data);
    } finally {
      borrowed?.dispose();
      sprite.destroy();
      // GlRenderTargetSystem.resetState keeps the current target. Shader warmup
      // reads its color attachments before another Pixi draw can replace it.
      if (pixi.name === "webgl" && transfer.available)
        pixi.renderTarget.bind({ target: pixi.view.texture, clear: false });
      input.destroy(true);
    }
  }

  return {
    createProgram: transfer.createProgram,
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
    targetBytes() {
      let bytes = filterBytes + (transfer.volumes?.bytes() ?? 0);
      for (const cube of environments.values()) {
        bytes += cubeBytes(cube.width, cube.texture.mipmaps.length);
      }
      for (const { linear, display, published, opaque } of pictures.values()) {
        const pixels = linear.width * linear.height;
        const color = linear.texture.type === HalfFloatType ? 8 : 4;
        // Resolved color, optional MSAA color, depth, display, and WebGPU's separate copy.
        bytes += pixels * (color * (1 + linear.samples) + 4 * Math.max(1, linear.samples));
        if (opaque) bytes += pixels * (color + 4);
        bytes += display.width * display.height * 4;
        if (published && pixi.name === "webgpu") bytes += pixels * 4;
      }
      for (const { target } of versions.values()) {
        bytes += target.width * target.height * (target.texture.type === HalfFloatType ? 8 : 4);
      }
      return bytes;
    },
    retainCoverage(texture) {
      const sample = versions.get(texture);
      if (!sample) return;
      sample.references++;
      return () => releaseVersion(sample);
    },
    beginFrame(seconds, tier) {
      captures = 0;
      quality = tier;
      transfer.beginFrame(seconds);
      transfer.volumes?.beginFrame();
    },
    draw(scene, camera, key, width, height, options) {
      const tier = quality ?? pickQuality(caps());
      const profile = qualityRenderProfile(tier, caps().halfFloatTargets);
      const type = profile.linearHdr ? HalfFloatType : UnsignedByteType;
      let picture = pictures.get(key);
      if (
        !picture ||
        picture.linear.texture.type !== type ||
        picture.display.width !== width ||
        picture.display.height !== height ||
        picture.published?.texture.destroyed
      ) {
        release(key);
        picture = {
          linear: new Target(width, height, { type, samples }),
          display: new Target(width, height, { depthBuffer: false }),
        };
        pictures.set(key, picture);
      }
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
          picture.opaque.dispose();
          picture.opaque = undefined;
        }
        if (capture) {
          // Keep the sampled pass single-sample on both devices. WebGPU has no
          // automatic multisample depth resolve. The final pass keeps its MSAA.
          picture.opaque ??= new Target(width, height, {
            type,
            ...(depth && { depthTexture: new DepthTexture(width, height) }),
          });
          transfer.bind(picture.opaque);
          drawOpaque(transfer.renderer, scene, camera);
          captures++;
        }
        if (programs)
          for (const program of programs) program.bind(camera, width, height, picture.opaque);
        transfer.bind(picture.linear);
        try {
          if (volume) transfer.volumes!.draw(scene, picture.opaque!.depthTexture!);
          transfer.particleCompute?.draw(scene, camera, options.view);
          const submissions = options.view && activeDiagnostic(pixi)?.submissions;
          if (submissions) drawTracked(transfer.renderer, scene, camera, submissions);
          else transfer.renderer.render(scene, camera);
        } finally {
          transfer.particleCompute?.detach();
        }
        transfer.bind(picture.display);
        transfer.encode(picture.linear.texture, options);
        picture.published ??= transfer.publish(picture.display);
        picture.published.update();
        return picture.published.texture;
      } finally {
        transfer.volumes?.detach();
        leave();
      }
    },
    refresh(texture) {
      for (const map of inputMaps) {
        const sample = map.get(texture);
        if (sample) sample.dirty = true;
      }
    },
    sample(texture, role = "color") {
      const map = inputs[role];
      const prior = map.get(texture);
      if (prior?.dirty && prior.references > 1) prior.dispose();
      const sample = map.get(texture) ?? createSample(texture, map);
      if (sample.dirty) {
        convert(texture, sample, role === "data");
        if (role === "environment") prefilter(sample);
        sample.dirty = false;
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
  submissions: FrameSubmissions,
) {
  const previous = new Map<Mesh, Mesh["onAfterRender"]>();
  try {
    for (const root of scene.children) {
      const { world, entity, entities, particles } = root.userData;
      if (world !== submissions.world && !particles) continue;
      root.traverseVisible((mesh) => {
        if (!(mesh instanceof Mesh)) return;
        const after = mesh.onAfterRender;
        previous.set(mesh, after);
        mesh.onAfterRender = function (...args) {
          after.apply(this, args);
          if (args[2] !== camera) return;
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
