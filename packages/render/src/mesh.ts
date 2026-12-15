import { WHITE } from "@takten/math";

/** Triangles in local units. Backends draw it with a texture, or white. */
export interface MeshData {
  /** x0, y0, x1, y1, ... */
  readonly positions: Float32Array;
  /** u0, v0, ... 0..1 is one whole texture (or region); outside of it `TextureWrap` decides. */
  readonly uvs: Float32Array;
  readonly indices: Uint32Array;
  /** 0xRRGGBBAA multiplied with everything. */
  readonly color: number;
  /** 0xRRGGBBAA per vertex, when they differ. */
  readonly colors: Uint32Array | undefined;
}

/** What a texture shows where UVs leave 0..1. Works for regions of a sheet as well. */
export const TextureWrap = { Clamp: 0, Repeat: 1, Mirror: 2 } as const;

/** Collects the triangles of a mesh. */
export class MeshWriter {
  private readonly positions: number[] = [];
  private readonly uvs: number[] = [];
  private readonly indices: number[] = [];
  private readonly colors: number[] = [];

  /** Adds a vertex and returns its index. */
  vertex(x: number, y: number, u: number, v: number, color = WHITE): number {
    this.positions.push(x, y);
    this.uvs.push(u, v);
    return this.colors.push(color) - 1;
  }

  triangle(a: number, b: number, c: number): void {
    this.indices.push(a, b, c);
  }

  /** Corners in order around the quad. */
  quad(a: number, b: number, c: number, d: number): void {
    this.indices.push(a, b, c, a, c, d);
  }

  /** An upright rectangle from (x0, y0) to (x1, y1) showing the texture from (u0, v0) to (u1, v1). */
  rect(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    u0: number,
    v0: number,
    u1: number,
    v1: number,
  ): void {
    this.quad(
      this.vertex(x0, y0, u0, v0),
      this.vertex(x1, y0, u1, v0),
      this.vertex(x1, y1, u1, v1),
      this.vertex(x0, y1, u0, v1),
    );
  }

  build(): MeshData {
    const color = this.colors[0] ?? WHITE;
    const plain = this.colors.every((c) => c === color);
    return {
      positions: new Float32Array(this.positions),
      uvs: new Float32Array(this.uvs),
      indices: new Uint32Array(this.indices),
      color: plain ? color : WHITE,
      colors: plain ? undefined : new Uint32Array(this.colors),
    };
  }
}
