import { createRng, detCos, detSin } from "@takten/math";

/** Entries of the table per side. It repeats without a seam. */
const SIDE = 64;
/** Entries from one whirl to the next. */
const WHIRL = 8;

/** Smooth noise that repeats after `cells` cells, as gradient noise over a table of `SIDE` entries. */
function noise(cells: number, seed: number): (x: number, y: number) => number {
  const random = createRng(seed);
  const angles = Array.from({ length: cells * cells }, () => random() * 2 * Math.PI);
  const ease = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
  return (x, y) => {
    const u = (x * cells) / SIDE;
    const v = (y * cells) / SIDE;
    const [i, j] = [Math.floor(u), Math.floor(v)];
    const corner = (di: number, dj: number) => {
      const angle = angles[((j + dj) % cells) * cells + ((i + di) % cells)] as number;
      return detCos(angle) * (u - i - di) + detSin(angle) * (v - j - dj);
    };
    const s = ease(u - i);
    const top = corner(0, 0) + s * (corner(1, 0) - corner(0, 0));
    const bottom = corner(0, 1) + s * (corner(1, 1) - corner(0, 1));
    return top + ease(v - j) * (bottom - top);
  };
}

/**
 * Velocities x, y, x, y, ... that go round whirls: the curl of noise, so particles neither gather nor leave gaps.
 * The fastest has length 1.
 */
function createField(): Float32Array {
  const large = noise(SIDE / WHIRL, 1);
  const small = noise((2 * SIDE) / WHIRL, 2);
  const height = (x: number, y: number) => {
    const [i, j] = [x & (SIDE - 1), y & (SIDE - 1)];
    return large(i, j) + small(i, j) / 4;
  };
  const field = new Float32Array(2 * SIDE * SIDE);
  let fastest = 0;
  for (let y = 0; y < SIDE; y++) {
    for (let x = 0; x < SIDE; x++) {
      const vx = height(x, y + 1) - height(x, y - 1);
      const vy = height(x - 1, y) - height(x + 1, y);
      field[2 * (y * SIDE + x)] = vx;
      field[2 * (y * SIDE + x) + 1] = vy;
      fastest = Math.max(fastest, Math.sqrt(vx * vx + vy * vy));
    }
  }
  return field.map((v) => v / fastest);
}

let table: Float32Array | undefined;

/** Velocity at a place, with a whirl about every unit: at most 1 long. */
export function turbulenceAt(out: { x: number; y: number }, x: number, y: number): void {
  const field = (table ??= createField());
  const u = x * WHIRL;
  const v = y * WHIRL;
  const i = Math.floor(u);
  const j = Math.floor(v);
  const fx = u - i;
  const fy = v - j;
  const left = 2 * (i & (SIDE - 1));
  const right = 2 * ((i + 1) & (SIDE - 1));
  const top = 2 * SIDE * (j & (SIDE - 1));
  const bottom = 2 * SIDE * ((j + 1) & (SIDE - 1));
  const a = (1 - fx) * (1 - fy);
  const b = fx * (1 - fy);
  const c = (1 - fx) * fy;
  const d = fx * fy;
  out.x =
    a * (field[top + left] as number) +
    b * (field[top + right] as number) +
    c * (field[bottom + left] as number) +
    d * (field[bottom + right] as number);
  out.y =
    a * (field[top + left + 1] as number) +
    b * (field[top + right + 1] as number) +
    c * (field[bottom + left + 1] as number) +
    d * (field[bottom + right + 1] as number);
}
