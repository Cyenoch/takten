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

function createMaterial(data: Surface) {
  const common = {
    color: data.color,
    side: sides[data.side],
    transparent: data.alphaMode === "blend",
    depthWrite: data.alphaMode !== "blend",
    alphaTest: data.alphaMode === "mask" ? data.alphaCutoff : 0,
    opacity: data.opacity,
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
  used: boolean;
  view: number;
  ready: boolean;
}

/** Share identical descriptions. Only texture bindings change, after earlier views have published their targets. */
export class Surfaces {
  private readonly entries = new Map<string, SurfaceBinding>();
  private view = 0;

  constructor(
    private readonly device: Pick<SpatialDevice, "sample">,
    private readonly textureOf: (handle: number) => PixiTexture | undefined,
  ) {}

  surface(data?: Surface): SurfaceBinding {
    if (!data) return this.acquire("default", () => new MeshStandardMaterial(), 0);
    const key = [
      data.kind,
      data.color,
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
      data.opacity,
      data.alphaCutoff,
    ].join("/");
    return this.acquire(
      key,
      () => createMaterial(data),
      data.texture,
      data.kind === "basic" ? 0 : data.normalMap,
      data.kind === "basic" ? 0 : data.emissiveMap,
    );
  }

  billboard(texture: number): SurfaceBinding {
    return this.acquire(
      `billboard/${texture}`,
      () => new MeshBasicMaterial({ transparent: true, depthWrite: false }),
      texture,
    );
  }

  private acquire(
    key: string,
    create: () => SurfaceBinding["material"],
    texture: number,
    normal = 0,
    emissive = 0,
  ) {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        material: create(),
        handles: [texture, normal, emissive],
        used: true,
        view: -1,
        ready: false,
      };
      this.entries.set(key, entry);
    }
    entry.used = true;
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
    for (const [key, entry] of this.entries) {
      if (!entry.used) {
        entry.material.dispose();
        this.entries.delete(key);
      }
      entry.used = false;
    }
  }

  dispose(): void {
    for (const { material } of this.entries.values()) material.dispose();
    this.entries.clear();
  }
}
