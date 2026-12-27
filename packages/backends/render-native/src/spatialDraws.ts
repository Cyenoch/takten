import { type Affine3D } from "@takten/math";

import type { CameraOutput } from "./backend";
import type { NativeSpatialGpu, SpatialMaterial } from "./spatialGpu";

interface Draw {
  mesh: number;
  transform: Readonly<Affine3D>;
  material: SpatialMaterial & { readonly order?: number };
  palette?: Float32Array;
  cast: boolean;
  receive: boolean;
  shadowOnly: boolean;
  edgeShadow: boolean;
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
    cast = false,
    receive = false,
    shadowOnly = false,
    edgeShadow = false,
  ) {
    const draw = (this.pool[this.count] ??= {
      mesh,
      transform,
      material,
      depth,
      palette,
      cast,
      receive,
      shadowOnly,
      edgeShadow,
    });
    this.count++;
    draw.mesh = mesh;
    draw.transform = transform;
    draw.material = material;
    draw.depth = depth;
    draw.palette = palette;
    draw.cast = cast;
    draw.receive = receive;
    draw.shadowOnly = shadowOnly;
    draw.edgeShadow = edgeShadow;
    if (!shadowOnly && material.alphaMode === "blend") {
      this.blended.push(draw);
      return;
    }
    // The host emits separate color-only, color + shadow and shadow-only commands.
    const groupId = mesh * 3 + (shadowOnly ? 2 : cast ? 1 : 0);
    let group = this.solid.get(groupId);
    if (!group) this.solid.set(groupId, (group = new Map()));
    let instances = group.get(material);
    if (!instances) group.set(material, (instances = []));
    instances.push(draw);
  }

  submit(
    gpu: NativeSpatialGpu,
    palettes: Map<Float32Array, number>,
    canSample?: CameraOutput["canSample"],
  ) {
    // Palette data shares the frame buffer with instances. Write it before the
    // first draw so successive characters stay in one contiguous instance range.
    for (let i = 0; i < this.count; i++) {
      const palette = this.pool[i]!.palette;
      if (palette && !palettes.has(palette)) palettes.set(palette, gpu.palette(palette));
    }
    const draw = (entry: Draw) => {
      const { mesh, transform, material, palette, cast, receive, shadowOnly } = entry;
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
      gpu.draw(
        mesh,
        transform,
        material,
        palette && palettes.get(palette),
        cast,
        receive,
        shadowOnly,
        entry.edgeShadow,
      );
    };
    for (const group of this.solid.values()) {
      for (const instances of group.values()) {
        for (const entry of instances) draw(entry);
      }
    }
    this.blended.sort(
      (a, b) => (a.material.order ?? 0) - (b.material.order ?? 0) || b.depth - a.depth,
    );
    for (const entry of this.blended) draw(entry);
  }

  reset() {
    this.pool.length = this.count;
    this.solid.clear();
    this.blended.length = 0;
    this.count = 0;
  }
}
