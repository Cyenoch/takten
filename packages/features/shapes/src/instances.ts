import { WHITE } from "@takten/math";

/** Numbers per instance: a, b, c, d, tx, ty, the colour and the four custom ones. */
export const INSTANCE_STRIDE = 11;

/**
 * Where the copies of an `InstancedMesh2D` are, relative to its entity. This is presentation data outside the
 * World: fill it once, or from a frame callback that reads the simulation.
 */
export class Instances {
  readonly capacity: number;
  /** For backends: `INSTANCE_STRIDE` values each, the colour as four bytes R, G, B, A. */
  readonly data: Float32Array<ArrayBuffer>;
  /** Goes up with every change. */
  version = 0;
  private readonly colors: DataView;
  private shown: number;

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error(`[shapes] instances need a whole capacity >= 1, got ${capacity}`);
    }
    this.capacity = capacity;
    this.shown = capacity;
    this.data = new Float32Array(capacity * INSTANCE_STRIDE);
    this.colors = new DataView(this.data.buffer);
    for (let i = 0; i < capacity; i++) {
      this.set(i, 0, 0);
      this.setColor(i, WHITE);
    }
  }

  /** How many are drawn, from the first on. */
  get count(): number {
    return this.shown;
  }

  set count(count: number) {
    if (!Number.isInteger(count) || count < 0 || count > this.capacity) {
      throw new Error(`[shapes] instance count must be 0 to ${this.capacity}, got ${count}`);
    }
    this.shown = count;
    this.version++;
  }

  set(i: number, x: number, y: number, rotation = 0, scaleX = 1, scaleY = scaleX): void {
    const at = this.offset(i);
    const cos = Math.cos(rotation);
    const sin = Math.sin(rotation);
    this.data[at] = cos * scaleX;
    this.data[at + 1] = sin * scaleX;
    this.data[at + 2] = -sin * scaleY;
    this.data[at + 3] = cos * scaleY;
    this.data[at + 4] = x;
    this.data[at + 5] = y;
    this.version++;
  }

  /** 0xRRGGBBAA, multiplied with the mesh and the entity's tint. */
  setColor(i: number, color: number): void {
    this.colors.setUint32((this.offset(i) + 6) * 4, color);
    this.version++;
  }

  /** Four numbers that the shader of the entity's `Material` reads as `vec4 custom`. */
  setCustom(i: number, x: number, y = 0, z = 0, w = 0): void {
    this.data.set([x, y, z, w], this.offset(i) + 7);
    this.version++;
  }

  private offset(i: number): number {
    if (!(i >= 0 && i < this.capacity)) {
      throw new Error(`[shapes] instance ${i} is outside 0 to ${this.capacity - 1}`);
    }
    return i * INSTANCE_STRIDE;
  }
}
