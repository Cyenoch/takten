import { clusteredLightLimits } from "./quality";

const COLUMNS = 16;
const ROWS = 9;
const TILES = COLUMNS * ROWS;
const SLICES = 24;
const MASKS = TILES + SLICES;
const CELLS = TILES * SLICES;
const MAX_LIGHTS = clusteredLightLimits.high;
// Allow for f32 conversion, projection, division and rounding at tile and slice edges.
const F32_GUARD = 2 ** -19;

function cell(value: number, count: number): number {
  return Math.max(0, Math.min(count - 1, Math.floor(value)));
}

/** Horizontal half-width of an ellipse at a normalized vertical coordinate in [-1, 1]. */
function halfChord(widthSquared: number, y: number): number {
  return Math.sqrt(Math.max(0, widthSquared * (1 - y * y)));
}

/** Reusable candidate masks for one view's admitted local lights. */
export class LightClusters {
  static readonly columns = COLUMNS;
  static readonly rows = ROWS;
  static readonly slices = SLICES;

  /** Look up a view-space depth using the coefficients from a live or captured table. */
  static depthSlice(
    depth: number,
    ortho: boolean,
    near: number,
    depthScale: number,
    depthBias: number,
    padding = 0,
  ): number {
    const value = ortho ? depth : Math.log2(Math.max(depth, near));
    return cell(value * depthScale + depthBias + padding, SLICES);
  }

  /** 16 × 9 bottom-up tiles followed by 24 depth bands. Upload only the first 168 × words elements. */
  readonly masks = new Uint32Array(MASKS * Math.ceil(MAX_LIGHTS / 32));
  words = 0;
  depthScale = 0;
  depthBias = 0;
  private count = 0;
  private coveredCells = 0;
  private ortho = false;
  private near = 0;
  private far = 0;
  private scaleX = 0;
  private scaleY = 0;
  private offsetX = 0;
  private offsetY = 0;
  private padX = 0;
  private padY = 0;
  private padZ = 0;

  /** Prefer the full light loop when the masks skip at most one eighth of all light-cell pairs. */
  get dense(): boolean {
    return this.count > 0 && this.coveredCells >= this.count * CELLS * (7 / 8);
  }

  /** Start a fresh table. NDC = view.xy * scale / (ortho ? 1 : -view.z) + offset, with Y up. */
  begin(
    count: number,
    ortho: boolean,
    near: number,
    far: number,
    scaleX: number,
    scaleY: number,
    offsetX = 0,
    offsetY = 0,
  ): void {
    if (!Number.isInteger(count) || count < 0 || count > MAX_LIGHTS) {
      throw new RangeError(
        `[render] local light count ${count} must be an integer in 0..${MAX_LIGHTS}`,
      );
    }
    this.count = count;
    this.coveredCells = 0;
    this.words = Math.ceil(count / 32);
    this.masks.fill(0, 0, this.words * MASKS);
    this.ortho = ortho;
    this.near = near;
    this.far = far;
    this.scaleX = scaleX * (COLUMNS / 2);
    this.scaleY = scaleY * (ROWS / 2);
    this.offsetX = (1 + offsetX) * (COLUMNS / 2);
    this.offsetY = (1 + offsetY) * (ROWS / 2);
    this.padX = (COLUMNS + Math.abs(this.offsetX)) * F32_GUARD;
    this.padY = (ROWS + Math.abs(this.offsetY)) * F32_GUARD;
    const start = ortho ? near : Math.log2(near);
    const end = ortho ? far : Math.log2(far);
    const scale = Math.fround(SLICES / (end - start));
    // Use one band if the clip interval is too narrow to encode the scale.
    this.depthScale = Number.isFinite(scale) ? scale : 0;
    this.depthBias = Math.fround(-start * this.depthScale);
    // Account for cancellation with the bias and the absolute error of log2 near one.
    this.padZ = (SLICES + Math.abs(this.depthBias) + (ortho ? 0 : this.depthScale)) * F32_GUARD;
  }

  /** Add each slot once, centered at (viewX, viewY, -depth). Zero radius means unlimited range. */
  add(index: number, viewX: number, viewY: number, depth: number, radius: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.count) {
      throw new RangeError(`[render] local light index ${index} outside ${this.count} slots`);
    }
    const { masks, words, scaleX, scaleY, near, far, ortho } = this;
    const word = index >>> 5;
    const bit = 1 << (index & 31);
    if (radius === 0) {
      this.coveredCells += CELLS;
      for (let i = word; i < MASKS * words; i += words) masks[i] = masks[i]! | bit;
      return;
    }
    const paddedRadius = radius * (1 + F32_GUARD);
    const depthRadius = paddedRadius + Math.abs(depth) * F32_GUARD;
    const front = Math.max(near, depth - depthRadius);
    const back = Math.min(far, depth + depthRadius);
    if (front > back) return;

    // Center the ellipse on the largest visible cross-section. Perspective divides the
    // section's squared radius by z², moving its peak from depth to depth - r²/depth.
    const r2 = depthRadius * depthRadius;
    const peak = ortho || depth <= near ? depth : depth - r2 / depth;
    const plane = Math.max(near, Math.min(far, peak));
    const section = Math.max(0, r2 - (depth - plane) ** 2);
    const radiusSquared = ortho
      ? Math.min(paddedRadius * paddedRadius, section)
      : section / (plane * plane);
    const divisor = ortho ? 1 : plane;
    let x = (viewX * scaleX) / divisor;
    let y = (viewY * scaleY) / divisor;
    // In reciprocal depth, the squared radius is bounded by R² - (1 + R²)(plane/z - 1)².
    // The section's center also moves along (x, y), stretching the ellipse in that direction.
    const spread = ortho ? 0 : radiusSquared / (1 + radiusSquared);
    const rx = Math.sqrt(scaleX * scaleX * radiusSquared + spread * x * x);
    const ry = Math.sqrt(scaleY * scaleY * radiusSquared + spread * y * y);
    const shear = ry > 0 ? (spread * x * y) / ry : 0;
    x += this.offsetX;
    y += this.offsetY;
    const bottom = Math.max(0, Math.floor(y - ry - this.padY));
    const top = Math.min(ROWS - 1, Math.floor(y + ry + this.padY));
    if (bottom > top || x - rx > COLUMNS + this.padX || x + rx < -this.padX) return;

    // At normalized height t the chord is centered at x + shear*t. Clamp its left and
    // right extrema to each tile row to skip the empty corners of the bounding box.
    const inverseY = ry > 0 ? 1 / ry : 0;
    const tangent = rx > 0 ? shear / rx : 0;
    const widthSquared = Math.max(0, rx * rx - shear * shear);
    let tiles = 0;
    for (let row = bottom; row <= top; row++) {
      const low = (row - y - this.padY) * inverseY;
      const high = (row + 1 - y + this.padY) * inverseY;
      const leftY = Math.max(low, Math.min(high, -tangent));
      const rightY = Math.max(low, Math.min(high, tangent));
      const minX = x + shear * leftY - halfChord(widthSquared, leftY);
      const maxX = x + shear * rightY + halfChord(widthSquared, rightY);
      const left = Math.max(0, Math.floor(minX - this.padX));
      const right = Math.min(COLUMNS - 1, Math.floor(maxX + this.padX));
      if (left > right) continue;
      tiles += right - left + 1;
      const start = (row * COLUMNS + left) * words + word;
      const end = start + (right - left) * words;
      for (let i = start; i <= end; i += words) masks[i] = masks[i]! | bit;
    }
    const first = this.slice(front, -this.padZ);
    const last = this.slice(back, this.padZ);
    this.coveredCells += tiles * (last - first + 1);
    for (let z = first; z <= last; z++) {
      const i = (TILES + z) * words + word;
      masks[i] = masks[i]! | bit;
    }
  }

  private slice(depth: number, padding?: number): number {
    const { ortho, near, depthScale, depthBias } = this;
    return LightClusters.depthSlice(depth, ortho, near, depthScale, depthBias, padding);
  }

  /** Test the same XY and Z intersection as the shader, before range and cone checks. */
  includes(index: number, ndcX: number, ndcY: number, depth: number): boolean {
    if (!Number.isInteger(index) || index < 0 || index >= this.count) return false;
    const { masks, words } = this;
    const col = cell((1 + ndcX) * (COLUMNS / 2), COLUMNS);
    const row = cell((1 + ndcY) * (ROWS / 2), ROWS);
    const word = index >>> 5;
    const xy = masks[(row * COLUMNS + col) * words + word]!;
    const z = masks[(TILES + this.slice(depth)) * words + word]!;
    return (xy & z & (1 << (index & 31))) !== 0;
  }
}
