import type { PhysicalResourceLedger } from "@takten/render";
import {
  DataTexture,
  DataUtils,
  EquirectangularReflectionMapping,
  HalfFloatType,
  LinearFilter,
  LinearSRGBColorSpace,
  NearestFilter,
  RepeatWrapping,
  RGBAFormat,
  UnsignedByteType,
  type CubeTexture,
  type RenderTarget,
  type Texture,
} from "three";
import type { EnvironmentPipeline } from "./environmentPass";
import type { TargetFactory } from "./hiz";
import { bytesOf } from "./measure";

export interface ProbeMaps {
  readonly cube: CubeTexture;
  readonly harmonics: Texture;
}

/** Preserve chromaticity while fitting each linear RGB triple into the host's range. */
function compressRadiance(source: Uint16Array) {
  const bytes = new Uint8Array(source.length);
  for (let i = 0; i < source.length; i += 4) {
    const r = DataUtils.fromHalfFloat(source[i]!);
    const g = DataUtils.fromHalfFloat(source[i + 1]!);
    const b = DataUtils.fromHalfFloat(source[i + 2]!);
    const scale = 255 / (1 + Math.max(r, g, b));
    bytes[i] = Math.round(r * scale);
    bytes[i + 1] = Math.round(g * scale);
    bytes[i + 2] = Math.round(b * scale);
    bytes[i + 3] = 255;
  }
  return bytes;
}

export function panoramaTexture(
  data: Uint16Array,
  width: number,
  height: number,
  halfFloat: boolean,
) {
  const map = new DataTexture(
    halfFloat ? data : compressRadiance(data),
    width,
    height,
    RGBAFormat,
    halfFloat ? HalfFloatType : UnsignedByteType,
  );
  map.colorSpace = LinearSRGBColorSpace;
  map.mapping = EquirectangularReflectionMapping;
  map.minFilter = map.magFilter = LinearFilter;
  map.wrapS = RepeatWrapping;
  return map;
}

export interface EnvironmentFilter<Cube extends RenderTarget> {
  fromEquirectangular(source: Texture, previous?: Cube): Cube;
  dispose(): void;
}

function cubeBytes(size: number, bytesPerPixel: number, levels = Infinity) {
  let bytes = 0;
  for (let level = 0; level < levels && size > 0; level++, size >>= 1)
    bytes += 6 * size * size * bytesPerPixel;
  return bytes;
}

interface Filtered<Cube> {
  readonly target: Cube;
  readonly bytes: number;
  version: number;
  id?: number;
  global?: boolean;
  diffuse?: {
    target: RenderTarget;
    maps: ProbeMaps;
    version: number;
    used: boolean;
    id?: number;
  };
}

/** One generator per device. An image owns its filtered cube until that image is retired. */
export class EnvironmentMaps<Cube extends RenderTarget> {
  private readonly cubes = new Map<Texture, Filtered<Cube>>();
  private generator?: EnvironmentFilter<Cube>;
  private scratchBytes = 0;
  private scratchId?: number;
  private ledger?: PhysicalResourceLedger;

  constructor(
    private readonly create: () => EnvironmentFilter<Cube>,
    private readonly enter: () => void,
    private readonly leave: () => void,
  ) {}

  get bytes() {
    let bytes = this.scratchBytes;
    for (const cube of this.cubes.values()) {
      bytes += cube.bytes;
      if (cube.diffuse) bytes += bytesOf(cube.diffuse.target.texture);
    }
    return bytes;
  }

  private track(cube: Filtered<Cube>) {
    const { ledger } = this;
    if (!ledger?.tracking) return;
    if (!ledger.isLive(cube.id))
      cube.id = ledger.create({
        resourceClass: "texture",
        owner: "spatial.environment",
        bytes: cube.bytes,
      });
    const { diffuse } = cube;
    if (diffuse && !ledger.isLive(diffuse.id))
      diffuse.id = ledger.create({
        resourceClass: "texture",
        owner: "spatial.reflectionProbe.sh",
        bytes: bytesOf(diffuse.target.texture),
      });
    if (this.scratchBytes && !ledger.isLive(this.scratchId))
      this.scratchId = ledger.create({
        resourceClass: "target",
        owner: "spatial.environment.scratch",
        bytes: this.scratchBytes,
      });
  }

  backfill(ledger: PhysicalResourceLedger | undefined) {
    this.ledger = ledger;
    for (const cube of this.cubes.values()) this.track(cube);
  }

  private filtered(source: Texture) {
    let cube = this.cubes.get(source);
    if (cube?.version === source.pmremVersion) return cube;
    this.enter();
    let target: Cube;
    try {
      this.generator ??= this.create();
      target = this.generator.fromEquirectangular(source, cube?.target);
    } catch (error) {
      if (!this.cubes.size) this.disposeGenerator();
      throw error;
    } finally {
      this.leave();
    }
    // Three r188 generates the complete source mip chain and a truncated roughness chain.
    // The RGBA8 fallback integrates the panorama directly and needs no intermediate cube.
    const halfFloat = target.texture.type === HalfFloatType;
    const scratch = halfFloat ? cubeBytes(target.width, 8) : 0;
    if (scratch !== this.scratchBytes) {
      if (this.scratchId !== undefined) this.ledger?.release(this.scratchId);
      this.scratchBytes = scratch;
      this.scratchId = undefined;
    }
    if (!cube) {
      const bytes = cubeBytes(target.width, halfFloat ? 8 : 4, target.texture.mipmaps.length);
      cube = { target, bytes, version: source.pmremVersion };
      this.cubes.set(source, cube);
    } else cube.version = source.pmremVersion;
    this.track(cube);
    return cube;
  }

  filter(source: Texture) {
    const cube = this.filtered(source);
    cube.global = true;
    return cube.target.texture;
  }

  probe(source: Texture, Target: TargetFactory<RenderTarget>, pass: EnvironmentPipeline) {
    const cube = this.filtered(source);
    if (!cube.diffuse) {
      const target = new Target(9, 1, {
        depthBuffer: false,
        type: cube.target.texture.type,
        minFilter: NearestFilter,
        magFilter: NearestFilter,
      });
      cube.diffuse = {
        target,
        version: -1,
        used: true,
        maps: { cube: cube.target.texture as CubeTexture, harmonics: target.texture },
      };
      this.track(cube);
    }
    const diffuse = cube.diffuse;
    diffuse.used = true;
    if (diffuse.version !== cube.version) {
      this.enter();
      try {
        pass.uniforms.sky = source;
        pass.draw(
          diffuse.target.texture.type === HalfFloatType ? "harmonics" : "harmonics8",
          diffuse.target,
        );
        diffuse.version = cube.version;
      } finally {
        pass.uniforms.sky = undefined;
        this.leave();
      }
    }
    return diffuse.maps;
  }

  // Scene and staging views can share images. Only retire a probe after an entire
  // frame with no readers. A global environment retains its own filtered cube.
  beginFrame() {
    for (const [source, cube] of this.cubes) {
      if (!cube.diffuse) continue;
      if (cube.diffuse.used) cube.diffuse.used = false;
      else if (cube.global) this.releaseDiffuse(cube);
      else this.release(source);
    }
  }

  private releaseDiffuse(cube: Filtered<Cube>) {
    if (!cube.diffuse) return;
    if (cube.diffuse.id !== undefined) this.ledger?.release(cube.diffuse.id);
    cube.diffuse.target.dispose();
    cube.diffuse = undefined;
  }

  release(source: Texture) {
    const cube = this.cubes.get(source);
    if (!cube) return;
    this.cubes.delete(source);
    this.releaseDiffuse(cube);
    if (cube.id !== undefined) this.ledger?.release(cube.id);
    cube.target.dispose();
    if (!this.cubes.size) this.disposeGenerator();
  }

  private disposeGenerator() {
    this.generator?.dispose();
    this.generator = undefined;
    if (this.scratchId !== undefined) this.ledger?.release(this.scratchId);
    this.scratchId = undefined;
    this.scratchBytes = 0;
  }

  dispose() {
    for (const source of this.cubes.keys()) this.release(source);
    this.disposeGenerator();
  }
}
