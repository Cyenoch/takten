import type { ModelPart3D } from "@takten/assets";
import type { OutlineStyle3D } from "@takten/graphics3d";
import { type Affine3D } from "@takten/math";
import type { SpatialSurfaceCapture } from "@takten/render";

import type { CameraOutput } from "./backend";
import { constantShadowCoverage, type NativeSpatialGpu, type SpatialMaterial } from "./spatialGpu";
import { SHADOW_ONLY, STATIC_CASTER } from "./batch";

interface Draw {
  mesh: number;
  transform: Readonly<Affine3D>;
  material: SpatialMaterial & { readonly order?: number };
  palette?: Float32Array;
  shadowFlags: number;
  caster: number;
  receive: boolean;
  edgeShadow: boolean;
  outline?: OutlineStyle3D;
  ranges?: readonly ModelPart3D[];
  presentation: boolean;
  detailCoverage: number;
  depth: number;
}

/** Group identical mesh/material pairs before submitting. Only blended draws need a depth sort. */
export class SpatialDraws {
  private readonly solid = new Map<number, Map<SpatialMaterial, Draw[]>>();
  private readonly blended: Draw[] = [];
  private readonly pool: Draw[] = [];
  private count = 0;

  add(
    mesh: number,
    transform: Readonly<Affine3D>,
    material: Draw["material"],
    depth: number,
    palette?: Float32Array,
    shadowFlags = 0,
    receive = false,
    edgeShadow = false,
    caster = 0,
    outline?: OutlineStyle3D,
    ranges?: readonly ModelPart3D[],
    presentation = false,
    detailCoverage = 0,
    shadowCoverage = detailCoverage,
  ) {
    const shadowOnly = (shadowFlags & SHADOW_ONLY) !== 0;
    // One instance row has one signed mask. Split only when the passes disagree.
    if (shadowOnly) detailCoverage = shadowCoverage;
    else if (shadowFlags && shadowCoverage !== detailCoverage) {
      this.add(
        mesh,
        transform,
        material,
        depth,
        palette,
        shadowFlags | SHADOW_ONLY,
        false,
        false,
        caster,
        undefined,
        undefined,
        presentation,
        shadowCoverage,
      );
      shadowFlags = 0;
      caster = 0;
    }
    if (
      shadowFlags & STATIC_CASTER &&
      (palette ||
        (material.program && !constantShadowCoverage(material)) ||
        material.cutaway?.shadow ||
        material.morph ||
        material.foliage ||
        detailCoverage)
    ) {
      shadowFlags &= ~STATIC_CASTER;
    }
    const draw = (this.pool[this.count] ??= {
      mesh,
      transform,
      material,
      depth,
      palette,
      shadowFlags,
      caster,
      receive,
      edgeShadow,
      presentation,
      detailCoverage,
    });
    this.count++;
    draw.mesh = mesh;
    draw.transform = transform;
    draw.material = material;
    draw.depth = depth;
    draw.palette = palette;
    draw.shadowFlags = shadowFlags;
    draw.caster = caster;
    draw.receive = receive;
    draw.edgeShadow = edgeShadow;
    draw.outline = outline;
    draw.ranges = ranges;
    draw.presentation = presentation;
    draw.detailCoverage = detailCoverage;
    if (!shadowOnly && material.alphaMode === "blend") {
      this.blended.push(draw);
      return;
    }
    let group = this.solid.get(mesh);
    if (!group) this.solid.set(mesh, (group = new Map()));
    let instances = group.get(material);
    if (!instances) group.set(material, (instances = []));
    instances.push(draw);
  }

  submit(
    gpu: NativeSpatialGpu,
    palettes: Map<Float32Array, number>,
    allowCapture: boolean,
    canSample?: CameraOutput["canSample"],
    surfaces?: SpatialSurfaceCapture,
  ) {
    // Palette data shares the frame buffer with instances. Write it before the
    // first draw so successive characters stay in one contiguous instance range.
    let transitioning = false;
    for (let i = 0; i < this.count; i++) {
      const { palette, detailCoverage } = this.pool[i]!;
      if (detailCoverage) transitioning = true;
      if (palette && !palettes.has(palette)) palettes.set(palette, gpu.palette(palette));
    }
    gpu.reserveOrigins(this.count, transitioning);
    let captured = false;
    let skipped: Set<string> | undefined;
    const draw = (entry: Draw) => {
      const { mesh, transform, palette, shadowFlags, receive } = entry;
      let { material } = entry;
      if (canSample) {
        const program = material.program;
        if (program) {
          const input = program.shader.sourceFile;
          if (program.map) canSample(program.map, input);
          if (program.detail) canSample(program.detail, input);
          if (program.layers) canSample(program.layers, input);
        } else if (material.texture && !canSample(material.texture)) return;
        if (material.normalMap && !canSample(material.normalMap)) return;
        if (material.emissiveMap && !canSample(material.emissiveMap)) return;
      }
      const shader = material.program?.shader;
      const reader = shader?.spatial.color || shader?.spatial.depth;
      if (!(shadowFlags & SHADOW_ONLY) && (reader || material.softDepthRange)) {
        if (allowCapture) captured = true;
        else {
          if (surfaces) (skipped ??= new Set()).add(reader ? shader.sourceFile : "softParticles");
          if (reader) return;
          material = { ...material, softDepthRange: 0 };
        }
      }
      if (surfaces && !(shadowFlags & SHADOW_ONLY)) {
        surfaces.particles += material.particleCount ?? 0;
        const program = material.program?.shader;
        if (program)
          surfaces.material(program.lighting === "unlit" ? "managedUnlit" : "managedLit");
        else if (material.kind === "basic") surfaces.material("unlit");
        else surfaces.material(material.kind === "physical" ? "physical" : "lit");
      }
      gpu.draw(
        mesh,
        transform,
        material,
        palette && palettes.get(palette),
        shadowFlags,
        receive,
        entry.edgeShadow,
        entry.caster,
        entry.outline,
        entry.ranges,
        entry.presentation,
        entry.detailCoverage,
      );
    };
    for (const group of this.solid.values()) {
      for (const instances of group.values()) {
        // The host can instance every compatible caster in one draw per face.
        // Blended color draws keep their independent back-to-front ordering.
        if (instances.length > 1) instances.sort((a, b) => a.shadowFlags - b.shadowFlags);
        for (const entry of instances) draw(entry);
      }
    }
    this.blended.sort(
      (a, b) => (a.material.order ?? 0) - (b.material.order ?? 0) || b.depth - a.depth,
    );
    for (const entry of this.blended) draw(entry);
    return { captured, skipped: skipped && [...skipped] };
  }

  reset() {
    this.pool.length = this.count;
    this.solid.clear();
    this.blended.length = 0;
    this.count = 0;
  }
}
