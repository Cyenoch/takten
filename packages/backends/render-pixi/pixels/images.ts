/** Test images as RGBA pixels, so that the browser draws them and the atlas build packs the very same ones. */
export interface Pixels {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray<ArrayBuffer>;
}

function paint(width: number, height: number, at: (x: number, y: number) => number[]): Pixels {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(at(x, y), (y * width + x) * 4);
  }
  return { width, height, data };
}

const disc = (color: readonly number[]): Pixels =>
  paint(48, 48, (x, y) => {
    const edge = Math.min(Math.max(21 - Math.hypot(x - 23.5, y - 23.5), 0), 2) / 2;
    return [...color, edge * 255];
  });

/** Slopes of the two 16x16 tiles in `slopes`: right and up, of a normal of length 1. */
export const SLOPES = [
  [0.6, 0.3],
  [-0.3, 0.6],
] as const;

const encode = (x: number, y: number): number[] =>
  [x, y, Math.sqrt(Math.max(0, 1 - x * x - y * y))].map((v) => Math.round((v * 0.5 + 0.5) * 255));

/** Stones of 64x64 that repeat: 0 in the cracks, up to 1, and which stone. */
function cobble(x: number, y: number): { height: number; stone: number } {
  let [first, second, stone] = [Infinity, Infinity, 0];
  for (let i = 0; i < 16; i++) {
    const cx = (i % 4) * 16 + 8 + Math.sin(i * 12.9) * 5;
    const cy = Math.floor(i / 4) * 16 + 8 + Math.sin(i * 78.2) * 5;
    const dx = Math.abs(((x - cx + 96) % 64) - 32);
    const dy = Math.abs(((y - cy + 96) % 64) - 32);
    const away = Math.hypot(dx, dy);
    if (away < first) [second, first, stone] = [first, away, i];
    else if (away < second) second = away;
  }
  return { height: Math.sqrt(Math.min(1, (second - first) / 7)), stone };
}

/** Rows of the `terrains` image. */
export const TERRAIN_COLORS = {
  rock: [70, 66, 82],
  floor: [196, 170, 130],
  water: [52, 110, 190],
  sand: [226, 204, 140],
  grass: [104, 170, 84],
} as const;
export const TERRAIN_EDGE = [30, 26, 36] as const;
/** Bits of the column: the sides on which the terrain goes on. The others have an edge. */
export const TERRAIN_SIDES = ["right", "bottom", "left", "top"] as const;

export const IMAGES = {
  white: () => paint(16, 16, () => [255, 255, 255, 255]),
  /** Red top-left, green top-right, blue bottom-left, white bottom-right. */
  quad: () =>
    paint(64, 64, (x, y) =>
      y < 32
        ? x < 32
          ? [255, 0, 0, 255]
          : [0, 255, 0, 255]
        : x < 32
          ? [0, 0, 255, 255]
          : [255, 255, 255, 255],
    ),
  /** Pixel art: columns of 1 to 3 pixels, black and white in turn. */
  columns: () => {
    const widths = [1, 2, 1, 3, 1, 1, 2, 3];
    const colors = widths.flatMap((w, i) => Array<number>(w).fill(i % 2 === 0 ? 255 : 0));
    return paint(14 * 16, 64, (x) => [...Array<number>(3).fill(colors[x % 14] as number), 255]);
  },
  /** An odd size: the middle is inside a pixel. */
  odd: () => paint(15, 15, () => [255, 0, 0, 255]),
  /** Left half red, right half green. */
  halves: () => paint(16, 16, (x) => (x < 8 ? [255, 0, 0, 255] : [0, 255, 0, 255])),
  /** A colour table that inverts. */
  lut: () =>
    paint(256, 16, (x, y) => [255 - (x % 16) * 17, 255 - y * 17, 255 - (x >> 4) * 17, 255]),
  /** A dome, as an OpenGL-style normal map. */
  dome: () =>
    paint(64, 64, (x, y) => {
      const nx = (x - 31.5) / 32;
      const ny = -(y - 31.5) / 32;
      const r = nx * nx + ny * ny;
      const nz = Math.sqrt(Math.max(0, 1 - r));
      return r < 1
        ? [(nx * 0.5 + 0.5) * 255, (ny * 0.5 + 0.5) * 255, (nz * 0.5 + 0.5) * 255, 255]
        : [128, 128, 255, 255];
    }),
  /** Two white tiles of 16x16, and their normal map. */
  pair: () => paint(32, 16, () => [255, 255, 255, 255]),
  slopes: () =>
    paint(32, 16, (x) => [...encode(...(SLOPES[x >> 4] as readonly [number, number])), 255]),
  /** A normal map without any slope, of any layout. */
  level: () => paint(64, 64, () => [128, 128, 255, 255]),
  /** White with a hole of 8x8 in the middle. */
  frame: () =>
    paint(16, 16, (x, y) => [255, 255, 255, x > 3 && x < 12 && y > 3 && y < 12 ? 0 : 255]),
  /** A floor of 4x4 tiles of 16x16 and its normal map. */
  cobbles: () =>
    paint(64, 64, (x, y) => {
      const { height, stone } = cobble(x, y);
      const light = (0.45 + 0.55 * Math.min(1, height * 1.6)) * (0.85 + 0.15 * Math.sin(stone * 5));
      return [150 * light, 140 * light, 128 * light, 255];
    }),
  cobbleNormals: () =>
    paint(64, 64, (x, y) => {
      const slope = (dx: number, dy: number) =>
        (cobble(x - dx, y - dy).height - cobble(x + dx, y + dy).height) * 1.6;
      const [right, down] = [slope(1, 0), slope(0, 1)];
      const length = Math.hypot(right, down, 1);
      return [...encode(right / length, -down / length), 255];
    }),
  /** A disc with a soft edge, and the same one in white. */
  ball: () => disc([220, 40, 30]),
  ballWhite: () => disc([255, 255, 255]),
  /** 16x16 pixels per tile; see `TERRAIN_SIDES` and `TERRAIN_COLORS`. */
  terrains: () => {
    const colors = Object.values(TERRAIN_COLORS);
    return paint(256, 16 * colors.length, (x, y) => {
      const [tx, ty] = [x & 15, y & 15];
      const isEdge = [tx > 12, ty > 12, tx < 3, ty < 3].some(
        (near, i) => near && !((x >> 4) & (1 << i)),
      );
      return [...(isEdge ? TERRAIN_EDGE : (colors[y >> 4] as readonly number[])), 255];
    });
  },
  /** Neighbours on an atlas page, in colours no check expects. */
  magenta: () => paint(40, 40, () => [255, 0, 255, 255]),
  yellow: () => paint(24, 24, () => [255, 255, 0, 255]),
} as const;

export type ImageName = keyof typeof IMAGES;

/** The generated image behind a texture path, with or without ".png". */
export const imageAt = (path: string): Pixels | undefined =>
  IMAGES[path.replace(/\.png$/, "") as ImageName]?.();

/** Images the atlas build packs onto one page, as <name>.png. */
export const PACKED: readonly ImageName[] = [
  "white",
  "magenta",
  "halves",
  "yellow",
  "lut",
  "ball",
  "ballWhite",
  "dome",
  "pair",
  "slopes",
];

/** The runner serves `swap.shader.json` with this definition. */
export const SWAP_SHADER = {
  name: "swap-file",
  uniforms: { amount: "float" },
  fragment: "vec4 effect(vec2 uv) { vec4 c = source(uv); return mix(c, c.bgra, amount); }",
  wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { let c = source(uv); return mix(c, c.bgra, amount); }",
} as const;
