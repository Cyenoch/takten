import type { ReadonlyCursor } from "@takten/ecs";
import type { Surface3D } from "@takten/graphics3d";
import type { PhysicalResourceLedger, SpatialMaterialValues, SpatialShader } from "@takten/render";
import type { Texture as PixiTexture } from "pixi.js";
import {
  BackSide,
  Color,
  DoubleSide,
  FrontSide,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  type Texture,
} from "three";
import type { SpatialDevice } from "./device";
import type { ProgramBinding, SurfaceProgram } from "./programs";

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
  readonly layout: string;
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
  private readonly programs = new Map<string, { items: SurfaceProgram[]; used: number }>();
  private readonly materialIds = new WeakMap<object, number>();
  private readonly tint = new Color();
  private view = 0;

  constructor(
    private readonly device: Pick<SpatialDevice, "sample"> &
      Partial<Pick<SpatialDevice, "createProgram">>,
    private readonly textureOf: (handle: number) => PixiTexture | undefined,
    private readonly ledger?: PhysicalResourceLedger,
  ) {}

  private trackMaterial(material: object, owner: string): void {
    if (!this.ledger?.tracking || this.ledger.isLive(this.materialIds.get(material))) return;
    const id = this.ledger.create({ resourceClass: "material", owner, bytes: 0 });
    this.materialIds.set(material, id);
  }

  private releaseMaterial(material: object): void {
    if (!this.ledger) return;
    const id = this.materialIds.get(material);
    if (id !== undefined) {
      this.materialIds.delete(material);
      this.ledger.release(id);
    }
  }

  /** A distinct uniform set per draw, shared by every view of that draw. */
  program(
    { shader, values }: { shader: SpatialShader; values: SpatialMaterialValues },
    kind: "mesh" | "plane" | "strip" = "mesh",
    color = 0xffffff,
    opacity = 1,
  ): ProgramBinding {
    const key = `${shader.sourceFile}/${shader.sourceHash}/${kind}`;
    let group = this.programs.get(key);
    if (!group) this.programs.set(key, (group = { items: [], used: 0 }));
    let program = group.items[group.used];
    if (!program) {
      if (!this.device.createProgram)
        throw new Error(`[render-pixi] missing spatial shader provider for ${shader.name}`);
      program = this.device.createProgram(shader, kind === "strip");
      if (kind !== "mesh") {
        program.material.side = DoubleSide;
        program.material.forceSinglePass = true;
      }
      group.items.push(program);
    }
    if (this.ledger?.tracking)
      this.trackMaterial(program.material, "spatial.program:" + shader.name);
    group.used++;
    const { r, g, b } = this.tint.setHex(color);
    program.tint.set(r, g, b, opacity);
    return {
      program,
      material: program.material,
      handles: shader.spatial.map ? [values.map!] : [],
      values,
    };
  }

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

  particle({
    texture = 0,
    lit = false,
    blend = false,
    plane = false,
    vertexColors = false,
    color = 0xffffff,
    opacity = 1,
  }: {
    texture?: number;
    lit?: boolean;
    blend?: boolean;
    plane?: boolean;
    vertexColors?: boolean;
    color?: number;
    opacity?: number;
  }) {
    return this.acquire(
      `particle/${texture}/${lit}/${blend}/${plane}/${vertexColors}`,
      () => {
        const Material = lit ? MeshStandardMaterial : MeshBasicMaterial;
        return new Material({
          transparent: blend,
          depthWrite: !blend,
          vertexColors,
          side: plane ? DoubleSide : FrontSide,
          forceSinglePass: plane,
        });
      },
      texture,
      { color, opacity },
    );
  }

  private acquire(
    key: string,
    create: () => SurfaceBinding["material"],
    texture: number,
    tint?: Pick<Surface, "color" | "opacity">,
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
    if (shared) {
      if (this.ledger?.tracking) this.trackMaterial(shared.material, "spatial.surface:" + key);
      return shared;
    }
    let entry = group.bindings[group.samples.size];
    if (!entry) {
      const material = create();
      entry = {
        layout: key,
        material,
        handles: [texture, normal, emissive],
        view: -1,
        ready: false,
      };
      group.bindings.push(entry);
    }
    if (this.ledger?.tracking) this.trackMaterial(entry.material, "spatial.surface:" + key);
    entry.material.color.setHex(color);
    entry.material.opacity = opacity;
    entry.material.alphaTest = cutoff;
    group.samples.set(sample, entry);
    return entry;
  }

  /** White base for a run whose RGB tint is supplied by instanceColor. */
  instanced(binding: SurfaceBinding) {
    const { material, handles, layout } = binding;
    return this.acquire(
      layout,
      () => material.clone(),
      handles[0]!,
      { color: 0xffffff, opacity: material.opacity },
      material.alphaTest,
      handles[1],
      handles[2],
    );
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
    for (const [key, group] of this.programs) {
      while (group.items.length > group.used) {
        const dropped = group.items.pop()!;
        this.releaseMaterial(dropped.material);
        dropped.material.dispose();
      }
      if (!group.used) this.programs.delete(key);
      group.used = 0;
    }
    for (const [key, { bindings, samples }] of this.entries) {
      while (bindings.length > samples.size) {
        const dropped = bindings.pop()!;
        this.releaseMaterial(dropped.material);
        dropped.material.dispose();
      }
      if (!bindings.length) this.entries.delete(key);
      samples.clear();
    }
  }

  dispose(): void {
    for (const { items } of this.programs.values()) {
      for (const program of items) {
        this.releaseMaterial(program.material);
        program.material.dispose();
      }
    }
    this.programs.clear();
    for (const { bindings } of this.entries.values()) {
      for (const { material } of bindings) {
        this.releaseMaterial(material);
        material.dispose();
      }
    }
    this.entries.clear();
  }
}
