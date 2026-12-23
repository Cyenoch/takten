import type { ReadonlyCursor } from "@takten/ecs";
import type { Surface3D } from "@takten/graphics3d";
import type { Texture as PixiTexture } from "pixi.js";
import {
  BackSide,
  DoubleSide,
  FrontSide,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  type Texture,
} from "three";
import type { SpatialDevice } from "./device";

type Surface = ReadonlyCursor<typeof Surface3D.schema>;
const sides = { front: FrontSide, back: BackSide, double: DoubleSide };

function createMaterial(data: Surface, forceSinglePass: boolean) {
  const common = {
    side: sides[data.side],
    transparent: data.alphaMode === "blend",
    depthWrite: data.alphaMode !== "blend",
    forceSinglePass,
  };
  if (data.kind === "basic") return new MeshBasicMaterial(common);
  const lit = {
    ...common,
    roughness: data.roughness,
    metalness: data.metalness,
    emissive: data.emissive,
    emissiveIntensity: data.emissiveIntensity,
  };
  if (data.kind === "standard") return new MeshStandardMaterial(lit);
  return new MeshPhysicalMaterial({
    ...lit,
    clearcoat: data.clearcoat,
    clearcoatRoughness: data.clearcoatRoughness,
  });
}

export interface SurfaceBinding {
  readonly material: MeshBasicMaterial | MeshStandardMaterial;
  readonly handles: readonly number[];
  view: number;
  ready: boolean;
}

interface SurfaceGroup {
  readonly bindings: SurfaceBinding[];
  readonly samples: Map<string, SurfaceBinding>;
}

/** Reuse each material across frames, sharing only equal samples within a frame. */
export class Surfaces {
  private readonly entries = new Map<string, SurfaceGroup>();
  private view = 0;

  constructor(
    private readonly device: Pick<SpatialDevice, "sample">,
    private readonly textureOf: (handle: number) => PixiTexture | undefined,
  ) {}

  surface(data?: Surface, plane = false): SurfaceBinding {
    if (!data) return this.acquire("default", () => new MeshStandardMaterial(), 0);
    // A flat quad has only one visible side per camera, even when both sides are enabled.
    const singlePass = plane && data.side === "double" && data.alphaMode === "blend";
    const key = [
      data.kind,
      data.texture,
      data.roughness,
      data.metalness,
      data.normalMap,
      data.emissive,
      data.emissiveMap,
      data.emissiveIntensity,
      data.clearcoat,
      data.clearcoatRoughness,
      data.side,
      data.alphaMode,
      singlePass,
    ].join("/");
    return this.acquire(
      key,
      () => createMaterial(data, singlePass),
      data.texture,
      data,
      data.alphaMode === "mask" ? data.alphaCutoff : 0,
      data.kind === "basic" ? 0 : data.normalMap,
      data.kind === "basic" ? 0 : data.emissiveMap,
    );
  }

  billboard(texture: number, tint?: Surface): SurfaceBinding {
    return this.acquire(
      `billboard/${texture}`,
      () => new MeshBasicMaterial({ transparent: true, depthWrite: false }),
      texture,
      tint,
    );
  }

  private acquire(
    key: string,
    create: () => SurfaceBinding["material"],
    texture: number,
    tint?: Surface,
    cutoff = 0,
    normal = 0,
    emissive = 0,
  ) {
    let group = this.entries.get(key);
    if (!group) {
      group = { bindings: [], samples: new Map() };
      this.entries.set(key, group);
    }
    const { color = 0xffffff, opacity = 1 } = tint ?? {};
    const sample = `${color}/${opacity}/${cutoff}`;
    const shared = group.samples.get(sample);
    if (shared) return shared;
    let entry = group.bindings[group.samples.size];
    if (!entry) {
      entry = {
        material: create(),
        handles: [texture, normal, emissive],
        view: -1,
        ready: false,
      };
      group.bindings.push(entry);
    }
    entry.material.color.setHex(color);
    entry.material.opacity = opacity;
    entry.material.alphaTest = cutoff;
    group.samples.set(sample, entry);
    return entry;
  }

  beginView(): void {
    this.view++;
  }

  private sample(handle: number, data = false): Texture | null {
    if (!handle) return null;
    const source = this.textureOf(handle);
    if (!source) return null;
    return data ? this.device.sample(source, "data") : this.device.sample(source);
  }

  bind(entry: SurfaceBinding): boolean {
    if (entry.view === this.view) return entry.ready;
    const { material, handles } = entry;
    const [texture = 0, normal = 0, emissive = 0] = handles;
    const map = this.sample(texture);
    const normalMap = this.sample(normal, true);
    const emissiveMap = this.sample(emissive);
    entry.view = this.view;
    entry.ready = (!texture || !!map) && (!normal || !!normalMap) && (!emissive || !!emissiveMap);
    let changed = material.map !== map;
    material.map = map;
    if (material instanceof MeshStandardMaterial) {
      changed ||= material.normalMap !== normalMap || material.emissiveMap !== emissiveMap;
      material.normalMap = normalMap;
      material.emissiveMap = emissiveMap;
    }
    if (changed) material.needsUpdate = true;
    return entry.ready;
  }

  endFrame(): void {
    for (const [key, { bindings, samples }] of this.entries) {
      while (bindings.length > samples.size) bindings.pop()!.material.dispose();
      if (!bindings.length) this.entries.delete(key);
      samples.clear();
    }
  }

  dispose(): void {
    for (const { bindings } of this.entries.values()) {
      for (const { material } of bindings) material.dispose();
    }
    this.entries.clear();
  }
}
