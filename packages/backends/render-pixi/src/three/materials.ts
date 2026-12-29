import type { ReadonlyCursor } from "@takten/ecs";
import { SurfaceField, type SurfaceOverride3D, Surface3D } from "@takten/graphics3d";
import type { PhysicalResourceLedger, SpatialMaterialValues, SurfaceProgram } from "@takten/render";
import type { Texture as PixiTexture } from "pixi.js";
import {
  NoBlending,
  NormalBlending,
  BackSide,
  Color,
  DoubleSide,
  FrontSide,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  type Texture,
  type Material,
} from "three";
import { setBlend } from "./blend";
import type { SpatialDevice } from "./device";
import type { ProgramBinding, DeviceProgram } from "./programs";
import type { ParticleShader } from "./particleShaders";

export type Surface = ReadonlyCursor<typeof Surface3D.schema>;
export const defaultSurface = Object.fromEntries(
  Object.entries(Surface3D.schema).map(([key, field]) => [key, field.defaultValue]),
) as Surface;
const repeatSampling: Sampling = {
  uvScaleX: 1,
  uvScaleY: 1,
  uvOffsetX: 0,
  uvOffsetY: 0,
  anisotropy: 0,
  wrapU: "repeat",
  wrapV: "repeat",
};
export type Override = ReadonlyCursor<typeof SurfaceOverride3D.schema>;
export type Sampling = Pick<
  Surface,
  "uvScaleX" | "uvScaleY" | "uvOffsetX" | "uvOffsetY" | "wrapU" | "wrapV" | "anisotropy"
>;
function sampler(data?: Sampling) {
  if (!data) return;
  const { uvScaleX, uvScaleY, uvOffsetX, uvOffsetY, wrapU, wrapV, anisotropy } = data;
  if (
    uvScaleX === 1 &&
    uvScaleY === 1 &&
    !uvOffsetX &&
    !uvOffsetY &&
    wrapU === "clamp" &&
    wrapV === "clamp" &&
    !anisotropy
  )
    return;
  return { uvScaleX, uvScaleY, uvOffsetX, uvOffsetY, wrapU, wrapV, anisotropy };
}

export function modifySurface(data: Surface, override: Override) {
  const { fields } = override;
  return {
    ...data,
    color:
      fields & SurfaceField.Tint
        ? new Color(data.color).multiply(new Color(override.tint)).getHex()
        : data.color,
    opacity: data.opacity * (fields & SurfaceField.Opacity ? override.opacity : 1),
    emissiveIntensity:
      data.emissiveIntensity * (fields & SurfaceField.Emission ? override.emission : 1),
    roughness: fields & SurfaceField.Roughness ? override.roughness : data.roughness,
    metalness: fields & SurfaceField.Metalness ? override.metalness : data.metalness,
    alphaCutoff: fields & SurfaceField.Cutoff ? override.cutoff : data.alphaCutoff,
  };
}
const sides = { front: FrontSide, back: BackSide, double: DoubleSide };

function createMaterial(data: Surface, forceSinglePass: boolean) {
  const common = {
    side: sides[data.side],
    transparent: data.alphaMode === "blend",
    depthWrite: data.alphaMode !== "blend",
    forceSinglePass,
    polygonOffset: !!(data.polygonOffsetFactor || data.polygonOffsetUnits),
    polygonOffsetFactor: data.polygonOffsetFactor,
    polygonOffsetUnits: data.polygonOffsetUnits,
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
  readonly sampling?: Sampling;
  readonly material: MeshBasicMaterial | MeshStandardMaterial;
  readonly handles: readonly number[];
  readonly particle?: ParticleShader;
  view: number;
  ready: boolean;
}

interface SurfaceGroup {
  readonly bindings: SurfaceBinding[];
  readonly samples: Map<string, SurfaceBinding>;
}

// View variants are keyed by the source version. A batch owns its own source,
// so it must publish the same texture changes as an individual draw.
export function bindLitMaps(
  material: Material,
  normalMap: Texture | null,
  emissiveMap: Texture | null,
) {
  if (!(material instanceof MeshStandardMaterial || "isMeshStandardNodeMaterial" in material))
    return;
  const lit = material as MeshStandardMaterial;
  if (lit.normalMap === normalMap && lit.emissiveMap === emissiveMap) return;
  lit.normalMap = normalMap;
  lit.emissiveMap = emissiveMap;
  lit.needsUpdate = true;
}

/** Reuse each material across frames, sharing only equal samples within a frame. */
export class Surfaces {
  private readonly inherited = new Map<
    Material,
    Map<string, { material: Material; used: boolean }>
  >();
  private readonly entries = new Map<string, SurfaceGroup>();
  private readonly programs = new Map<string, { items: DeviceProgram[]; used: number }>();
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

  inherit(original: Material, override: Override) {
    let group = this.inherited.get(original);
    if (!group) this.inherited.set(original, (group = new Map()));
    const { fields } = override;
    // A quality change can replace the imported texture views held by a clone.
    const key = original.version + "/" + JSON.stringify(override);
    const existing = group.get(key);
    if (existing) {
      existing.used = true;
      return existing.material;
    }
    const material = original.clone();
    if (fields & SurfaceField.Opacity) material.opacity *= override.opacity;
    if (fields & SurfaceField.Cutoff && original.alphaTest > 0)
      material.alphaTest = override.cutoff;
    if (
      fields & SurfaceField.Tint &&
      (material instanceof MeshStandardMaterial || material instanceof MeshBasicMaterial)
    )
      material.color.multiply(this.tint.setHex(override.tint));
    if (material instanceof MeshStandardMaterial) {
      if (fields & SurfaceField.Emission) material.emissiveIntensity *= override.emission;
      if (fields & SurfaceField.Roughness) material.roughness = override.roughness;
      if (fields & SurfaceField.Metalness) material.metalness = override.metalness;
    }
    this.trackMaterial(material, "spatial.slot");
    group.set(key, { material, used: true });
    return material;
  }

  /** A distinct uniform set per draw, shared by every view of that draw. */
  program(
    { shader, values }: { shader: SurfaceProgram; values: SpatialMaterialValues },
    kind: "mesh" | "terrain" | "plane" | "strip" | "refinement" = "mesh",
    color = 0xffffff,
    opacity = 1,
    mode = 0,
    sourceAlpha: Surface["sourceAlpha"] = shader.lighting === "pbr" ? "straight" : "premultiplied",
    data?: Surface,
    vertexColors = kind === "strip",
    imported?: Texture,
  ): ProgramBinding {
    const key = [
      shader.sourceFile,
      shader.sourceHash,
      kind,
      mode,
      sourceAlpha,
      data?.alphaMode,
      data?.side,
      vertexColors,
      imported?.channel,
    ].join("/");
    let group = this.programs.get(key);
    if (!group) this.programs.set(key, (group = { items: [], used: 0 }));
    let program = group.items[group.used];
    if (!program) {
      if (!this.device.createProgram)
        throw new Error(`[render-pixi] missing spatial shader provider for ${shader.name}`);
      program = this.device.createProgram(shader, vertexColors, imported?.channel);
      // Three enables vertex tangents for normal maps. A managed terrain
      // channel supplies its own normal through the same geometry frame.
      if (
        kind === "terrain" &&
        shader.channels?.includes("tangentNormal") &&
        program.material instanceof MeshStandardMaterial
      )
        program.material.defines = { ...program.material.defines, USE_TANGENT: "" };
      if (kind === "plane" || kind === "strip") {
        program.material.side = DoubleSide;
        program.material.forceSinglePass = true;
      }
      if (!data || data.alphaMode === "blend") setBlend(program.material, mode, sourceAlpha);
      else {
        program.material.transparent = false;
        program.material.depthWrite = true;
        program.material.blending = shader.lighting === "pbr" ? NormalBlending : NoBlending;
      }
      group.items.push(program);
    }
    if (this.ledger?.tracking)
      this.trackMaterial(program.material, "spatial.program:" + shader.name);
    group.used++;
    const material = program.material;
    if (data) {
      material.side = sides[data.side];
      material.polygonOffset = !!(data.polygonOffsetFactor || data.polygonOffsetUnits);
      material.polygonOffsetFactor = data.polygonOffsetFactor;
      material.polygonOffsetUnits = data.polygonOffsetUnits;
      material.alphaTest = data.alphaMode === "mask" ? data.alphaCutoff : 0;
      if ("isMeshStandardMaterial" in material || "isMeshStandardNodeMaterial" in material) {
        const lit = material as MeshStandardMaterial;
        lit.roughness = data.roughness;
        lit.metalness = data.metalness;
        lit.emissive.setHex(data.emissive);
        lit.emissiveIntensity = data.emissiveIntensity;
      }
    }
    const { r, g, b } = this.tint.setHex(color);
    program.tint.set(r, g, b, opacity);
    const handles = [
      shader.spatial.map ? (values.map ?? 0) : 0,
      shader.lighting === "pbr" ? (data?.normalMap ?? 0) : 0,
      shader.lighting === "pbr" ? (data?.emissiveMap ?? 0) : 0,
    ];
    if (shader.spatial.detail || shader.spatial.layers)
      handles.push(shader.spatial.detail ? values.detail! : 0);
    if (shader.spatial.layers) handles.push(values.layers!);
    return {
      program,
      imported,
      material: program.material,
      sampling: sampler(data) ?? (!data && shader.spatial.map ? repeatSampling : undefined),
      handles,
      values,
    };
  }

  terrainSlot(
    input: { shader: SurfaceProgram; values: SpatialMaterialValues },
    source: Material,
    location: string,
    refined: boolean,
  ) {
    if (
      !(source instanceof MeshStandardMaterial) ||
      source.transparent ||
      source.alphaTest ||
      !source.map
    )
      throw new Error(location + " requires a textured opaque lit material");
    const data = {
      ...defaultSurface,
      side:
        source.side === DoubleSide
          ? ("double" as const)
          : source.side === BackSide
            ? ("back" as const)
            : ("front" as const),
      emissive: source.emissive.getHex(),
      emissiveIntensity: source.emissiveIntensity,
      roughness: source.roughness,
      metalness: source.metalness,
    };
    // Refinements are acquired during selection, after the ordinary draw pool is published.
    const binding = this.program(
      input,
      refined ? "refinement" : "mesh",
      0xffffff,
      source.opacity,
      0,
      "straight",
      data,
      source.vertexColors,
      source.map,
    );
    const { r, g, b } = source.color;
    binding.program.tint.set(r, g, b, source.opacity);
    return binding;
  }

  surface(data?: Surface, plane = false, vertexColors = false): SurfaceBinding {
    if (!data)
      return this.acquire(
        vertexColors ? "default/colors" : "default",
        () => new MeshStandardMaterial({ vertexColors }),
        0,
      );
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
      data.blend,
      data.sourceAlpha,
      data.polygonOffsetFactor,
      data.polygonOffsetUnits,
      JSON.stringify(sampler(data)),
      singlePass,
      vertexColors,
    ].join("/");
    return this.acquire(
      key,
      () => {
        const material = createMaterial(data, singlePass);
        material.vertexColors = vertexColors;
        if (material.transparent) setBlend(material, data.blend, data.sourceAlpha);
        return material;
      },
      data.texture,
      data,
      data.alphaMode === "mask" ? data.alphaCutoff : 0,
      data.kind === "basic" ? 0 : data.normalMap,
      data.kind === "basic" ? 0 : data.emissiveMap,
      sampler(data),
    );
  }

  billboard(texture: number, tint?: Surface): SurfaceBinding {
    return this.acquire(
      `billboard/${texture}/${tint?.blend}/${tint?.sourceAlpha}/${JSON.stringify(sampler(tint))}`,
      () => {
        const material = new MeshBasicMaterial();
        setBlend(material, tint?.blend ?? 0, tint?.sourceAlpha);
        return material;
      },
      texture,
      tint,
      0,
      0,
      0,
      sampler(tint),
    );
  }

  particle({
    texture = 0,
    lit = false,
    blend = false,
    mode = 0,
    sourceAlpha = "straight",
    plane = false,
    vertexColors = false,
    particle,
    color = 0xffffff,
    opacity = 1,
  }: {
    texture?: number;
    lit?: boolean;
    blend?: boolean;
    mode?: number;
    sourceAlpha?: Surface["sourceAlpha"];
    plane?: boolean;
    vertexColors?: boolean;
    particle?: ParticleShader;
    color?: number;
    opacity?: number;
  }) {
    return this.acquire(
      `particle/${texture}/${lit}/${blend}/${mode}/${sourceAlpha}/${plane}/${vertexColors}/${JSON.stringify(particle)}`,
      () => {
        const Material = lit ? MeshStandardMaterial : MeshBasicMaterial;
        const material = new Material({
          transparent: blend,
          depthWrite: !blend,
          vertexColors,
          side: plane ? DoubleSide : FrontSide,
          forceSinglePass: plane,
        });
        if (blend) setBlend(material, mode, sourceAlpha);
        return material;
      },
      texture,
      { color, opacity, particle },
    );
  }

  private acquire(
    key: string,
    create: () => SurfaceBinding["material"],
    texture: number,
    tint?: Pick<Surface, "color" | "opacity"> & { particle?: ParticleShader },
    cutoff = 0,
    normal = 0,
    emissive = 0,
    sampling?: Sampling,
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
      // Propagate the built-in encoding to view clones. Managed PBR shades straight RGB
      // even for an associated source and applies coverage after lighting and fog.
      if (material.transparent && !material.premultipliedAlpha)
        material.userData.tkAssociatedColor = true;
      entry = {
        layout: key,
        particle: tint?.particle,
        sampling,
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

  beginView(): void {
    this.view++;
  }

  private sample(
    handle: number,
    role: "color" | "data" | "premultiplied" | "layers",
    sampling?: Sampling,
  ): Texture | null {
    if (!handle) return null;
    const source = this.textureOf(handle);
    if (!source) return null;
    return this.device.sample(source, role, sampling);
  }

  bind(entry: SurfaceBinding | ProgramBinding): boolean {
    if ("view" in entry && entry.view === this.view) return entry.ready;
    const { material, handles } = entry;
    const [texture = 0, normal = 0, emissive = 0, detailHandle, layerHandle] = handles;
    // Built-in tint and texture each contribute coverage once. Managed map() always reads straight RGB.
    const map = this.sample(
      texture,
      material.userData.tkAssociatedColor ? "premultiplied" : "color",
      entry.sampling,
    );
    const normalMap = this.sample(normal, "data", entry.sampling);
    const emissiveMap = this.sample(emissive, "color", entry.sampling);
    const ready = (!texture || !!map) && (!normal || !!normalMap) && (!emissive || !!emissiveMap);
    if ("program" in entry) {
      if (!ready) return false;
      const anisotropy = entry.sampling?.anisotropy;
      const detail = detailHandle
        ? this.sample(
            detailHandle,
            "color",
            anisotropy ? { ...repeatSampling, anisotropy } : repeatSampling,
          )
        : undefined;
      if (detailHandle && !detail) return false;
      const layers = layerHandle ? this.sample(layerHandle, "layers") : undefined;
      if (layerHandle && !layers) return false;
      entry.map = entry.imported ?? map ?? undefined;
      entry.detail = detail ?? undefined;
      entry.layers = layers ?? undefined;
      entry.program.update(
        entry.values,
        entry.map,
        entry.detail,
        entry.layers,
        entry.sampling,
        entry.imported,
      );
    } else {
      entry.view = this.view;
      entry.ready = ready;
      if (entry.material.map !== map) {
        entry.material.map = map;
        entry.material.needsUpdate = true;
      }
    }
    bindLitMaps(material, normalMap, emissiveMap);
    return ready;
  }

  endFrame(): void {
    for (const [source, group] of this.inherited) {
      for (const [key, item] of group) {
        if (item.used) {
          item.used = false;
          continue;
        }
        this.releaseMaterial(item.material);
        item.material.dispose();
        group.delete(key);
      }
      if (!group.size) this.inherited.delete(source);
    }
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
    for (const group of this.inherited.values())
      for (const { material } of group.values()) {
        this.releaseMaterial(material);
        material.dispose();
      }
    this.inherited.clear();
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
