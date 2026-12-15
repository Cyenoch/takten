/** Draws every picture: `bun scripts/art.ts` in this folder writes assets/*.png. */
import { createRng } from "@takten/math";

import {
  blend,
  both,
  Canvas,
  circle,
  ellipse,
  limb,
  mix,
  polygon,
  rect,
  round,
  union,
  without,
  type Area,
  type Shape,
} from "./paint";

const INK = 0x1d1728;
const AMBER = 0xffb54a;
const FLAME = 0xfff3cc;
const TILE = 96;
const OUTLINE = 4;

const assets = new URL("../assets/", import.meta.url);

/** With an ink line around it, lit from the top left. */
function solid(a: Area, shape: Shape, colour: number, { line = OUTLINE, shade = 0.45 } = {}): void {
  if (line > 0) a.fill(round(shape, line), INK);
  const dark = mix(colour, INK, shade);
  const light = mix(colour, 0xfff6e0, 0.28);
  a.fill(shape, colour);
  // Two flat steps, like cut paper: shade on the lower right, light along the upper left.
  a.fill(
    without(shape, (x, y) => shape(x + 7, y + 9)),
    dark,
    0.55,
  );
  a.fill(
    without(shape, (x, y) => shape(x - 3, y - 4)),
    light,
    0.6,
  );
}

async function picture(
  name: string,
  width: number,
  height: number,
  draw: (a: Area) => void,
): Promise<void> {
  const canvas = new Canvas(width, height);
  draw(canvas.area(0, 0, width, height));
  await canvas.save(new URL(`${name}.png`, assets));
}

// ---- Tiles ----

interface Room {
  readonly floor: number;
  readonly joint: number;
  readonly top: number;
  readonly rim: number;
  readonly face: number;
  /** Floor tiles laid across the cell. */
  readonly slabs: readonly (readonly [x: number, y: number, w: number, h: number])[][];
  details(a: Area, variant: number, random: () => number): void;
  faceDetails(a: Area, variant: number): void;
}

/** Row 0: floors. Row 1: wall faces. Rows 2 and 3: wall tops by open sides (1 north, 2 east, 4 south, 8 west). */
async function tiles(name: string, room: Room): Promise<void> {
  const canvas = new Canvas(8 * TILE, 4 * TILE);
  const random = createRng(11);
  const cell = (column: number, row: number) => canvas.area(column * TILE, row * TILE, TILE, TILE);
  const whole = rect(TILE / 2, TILE / 2, TILE + 4, TILE + 4);

  for (let variant = 0; variant < 8; variant++) {
    const a = cell(variant, 0);
    a.fill(whole, room.joint);
    for (const [x, y, w, h] of room.slabs[variant % room.slabs.length]!) {
      const tone = mix(room.floor, random() < 0.5 ? INK : 0xffffff, random() * 0.09);
      const slab = rect(x + w / 2, y + h / 2, w - 5, h - 5, 7);
      a.fill(slab, mix(tone, INK, 0.16));
      a.fill(rect(x + w / 2 - 1, y + h / 2 - 2, w - 8, h - 9, 6), tone);
    }
    room.details(a, variant, random);
  }

  for (let variant = 0; variant < 4; variant++) {
    const a = cell(variant, 1);
    a.fill(whole, mix(room.face, INK, 0.5));
    for (let row = 0; row < 3; row++) {
      for (let column = -1; column < 3; column++) {
        const x = column * 48 + (row % 2 ? 24 : 0) + 24;
        const tone = mix(room.face, random() < 0.5 ? INK : 0xffffff, random() * 0.1);
        a.fill(rect(x, 22 + row * 27, 44, 23, 5), mix(tone, INK, 0.2));
        a.fill(rect(x - 1, 21 + row * 27, 41, 19, 5), tone);
      }
    }
    a.soft((_x, y) => Math.max(0, 1 - y / 26) * 0.55, INK);
    a.soft((_x, y) => Math.max(0, (y - 78) / 18) * 0.5, INK);
    room.faceDetails(a, variant);
  }

  for (let open = 0; open < 16; open++) {
    const a = cell(open % 8, 2 + Math.floor(open / 8));
    a.fill(whole, room.top);
    const sides: readonly Shape[] = [
      (_x, y) => y - 9,
      (x) => TILE - 9 - x,
      (_x, y) => TILE - 9 - y,
      (x) => x - 9,
    ];
    const open_ = sides.filter((_side, i) => open & (1 << i));
    for (const side of open_) a.fill((x, y) => side(x, y) - 4, INK);
    for (const side of open_) a.fill(side, room.rim);
  }
  await canvas.save(new URL(`${name}.png`, assets));
}

await tiles("cellar", {
  floor: 0x8d84a6,
  joint: 0x4d4562,
  top: 0x2b2438,
  rim: 0x6b5f86,
  face: 0x7a6d95,
  slabs: [
    [
      [0, 0, 56, 48],
      [56, 0, 40, 48],
      [0, 48, 38, 48],
      [38, 48, 58, 48],
    ],
    [
      [0, 0, 96, 40],
      [0, 40, 50, 56],
      [50, 40, 46, 56],
    ],
    [
      [0, 0, 48, 96],
      [48, 0, 48, 44],
      [48, 44, 48, 52],
    ],
  ],
  details(a, variant, random) {
    if (variant === 3) {
      a.fill(limb(22, 18, 40, 44, 2), 0x4d4562);
      a.fill(limb(40, 44, 34, 66, 2, 1), 0x4d4562);
    }
    if (variant === 4) {
      a.fill(rect(48, 48, 60, 60, 8), INK);
      for (let i = 0; i < 4; i++) a.fill(rect(27 + i * 14, 48, 6, 54, 3), 0x5d5674);
    }
    if (variant === 5) {
      for (let i = 0; i < 5; i++)
        a.fill(circle(20 + random() * 56, 20 + random() * 56, 2 + random() * 4), 0x655c7d);
    }
  },
  faceDetails(a, variant) {
    if (variant === 2) {
      // A small shelf with jars.
      solid(a, rect(48, 70, 66, 7, 2), 0x8a5f45, { line: 3 });
      solid(a, rect(32, 54, 16, 22, 6), 0x5f93a0, { line: 3 });
      solid(a, rect(58, 57, 20, 17, 6), 0xb07355, { line: 3 });
    }
    if (variant === 3) {
      solid(a, limb(12, 26, 84, 26, 5), 0x9a6b4c, { line: 3 });
      solid(a, limb(66, 26, 66, 88, 5), 0x9a6b4c, { line: 3 });
    }
  },
});

await tiles("glasshouse", {
  floor: 0x8fa68a,
  joint: 0x4f6b58,
  top: 0x1c2f35,
  rim: 0x5fa08c,
  face: 0x5f8d8a,
  slabs: [
    [
      [0, 0, 48, 48],
      [48, 0, 48, 48],
      [0, 48, 48, 48],
      [48, 48, 48, 48],
    ],
    [
      [0, 0, 48, 96],
      [48, 0, 48, 48],
      [48, 48, 48, 48],
    ],
  ],
  details(a, variant, random) {
    const leaf = (x: number, y: number, turn: number, colour: number) =>
      solid(a, limb(x, y, x + Math.cos(turn) * 15, y + Math.sin(turn) * 15, 7, 2), colour, {
        line: 3,
      });
    if (variant === 2 || variant === 3) {
      const blobs = Array.from({ length: 6 }, () =>
        circle(14 + random() * 68, 14 + random() * 68, 8 + random() * 11),
      );
      a.fill(union(...blobs), 0x6f9c62);
      a.fill(round(union(...blobs), -4), 0x83b06c);
    }
    if (variant === 4) {
      for (let i = 0; i < 5; i++) leaf(48, 52, (i / 5) * Math.PI * 2 + 0.4, 0x5fa060);
      solid(a, circle(48, 52, 6), 0xe9b7d2, { line: 3 });
    }
    if (variant === 5) {
      leaf(28, 30, 0.6, 0xb58a4e);
      leaf(66, 62, 2.5, 0xc79a55);
    }
  },
  faceDetails(a, variant) {
    if (variant === 1 || variant === 2) {
      // A window pane with a bar.
      solid(a, rect(48, 50, 64, 60, 8), 0x8fd0c8, { line: 4, shade: 0.3 });
      a.fill(limb(34, 66, 56, 34, 4), 0xd6fff2, 0.5);
      a.fill(rect(48, 50, 5, 62), INK);
      if (variant === 2) a.fill(rect(48, 50, 66, 5), INK);
    }
    if (variant === 3) {
      for (let i = 0; i < 4; i++)
        solid(a, limb(14 + i * 22, 6, 18 + i * 22, 34 + (i % 2) * 22, 8, 4), 0x5fa060, { line: 3 });
    }
  },
});

// ---- Characters ----

await picture("hero-body", 104, 120, (a) => {
  // A cloak like a drop, with a deep hood and a scarf.
  const cloak = blend(circle(52, 46, 30), ellipse(52, 84, 38, 27), 26);
  solid(a, cloak, 0xc4523f);
  a.fill(both(cloak, ellipse(52, 108, 46, 13)), 0x8f3540);
  solid(a, polygon([44, 22], [52, 4], [66, 10], [62, 26]), 0xc4523f, { line: 0 });
  a.fill(ellipse(56, 48, 22, 19), INK);
  solid(a, limb(30, 68, 76, 68, 8), 0xf0c04c, { line: 3 });
  solid(a, limb(32, 70, 22, 92, 8, 5), 0xf0c04c, { line: 3 });
  a.fill(ellipse(52, 48, 4.5, 6.5), FLAME);
  a.fill(ellipse(67, 48, 4.5, 6.5), FLAME);
});

/** Held at the bottom, the lantern is at the top. */
await picture("hero-pole", 56, 136, (a) => {
  solid(a, limb(28, 40, 28, 130, 4), 0x8a5f45, { line: 3 });
  solid(a, limb(28, 6, 28, 12, 5), 0x8a7a66, { line: 3 });
  solid(a, rect(28, 34, 32, 38, 9), AMBER, { line: 4, shade: 0.1 });
  a.fill(ellipse(28, 36, 9, 13), FLAME);
  solid(a, rect(28, 14, 38, 7, 3), 0x6f6258, { line: 3 });
  solid(a, rect(28, 54, 34, 7, 3), 0x6f6258, { line: 3 });
});

await picture("moth-body", 56, 64, (a) => {
  solid(a, limb(28, 26, 28, 48, 13, 7), 0xd9cbe8);
  for (const s of [-1, 1]) {
    a.fill(limb(28 + s * 5, 15, 28 + s * 13, 4, 2.4), INK);
    a.fill(circle(28 + s * 13, 5, 4), INK);
    a.fill(circle(28 + s * 6, 24, 5), INK);
    a.fill(circle(28 + s * 6, 23.5, 2.8), 0x9df5df);
  }
  a.fill(limb(19, 40, 37, 40, 2), 0x9a86b8);
  a.fill(limb(21, 47, 35, 47, 2), 0x9a86b8);
});

/** Grows from its left edge. */
await picture("moth-wing", 68, 72, (a) => {
  solid(a, blend(ellipse(36, 26, 27, 19), ellipse(26, 50, 18, 15), 10), 0xb39bd6);
  solid(a, circle(42, 25, 7), 0x6f5399, { line: 0 });
  a.fill(circle(42, 25, 3), 0xf4dfff);
  a.fill(circle(27, 51, 4.5), 0x6f5399);
});

/** A candle snuffer that walks: a heavy bell with one slit to look through. */
await picture("snuffer-bell", 168, 184, (a) => {
  solid(a, circle(84, 18, 11), 0x9bc9b8);
  const bell = blend(ellipse(84, 78, 44, 56), rect(84, 136, 112, 44, 20), 46);
  solid(a, bell, 0x5f7390);
  a.fill(both(bell, rect(84, 60, 200, 7)), 0x3d4a66);
  solid(a, rect(84, 154, 138, 20, 10), 0x9bc9b8);
  for (let i = 0; i < 5; i++) a.fill(circle(36 + i * 24, 154, 3.5), 0x3f6a66);
  a.fill(rect(84, 92, 62, 22, 11), INK);
});

await picture("snuffer-eye", 40, 24, (a) => {
  a.fill(ellipse(20, 12, 16, 8), 0x62e0d0);
  a.fill(ellipse(20, 12, 9, 5), 0xeafffa);
});

// ---- Things in the rooms ----

const post = (a: Area) => {
  solid(a, ellipse(48, 142, 28, 11), 0x5e566f);
  solid(a, limb(48, 78, 48, 138, 7, 9), 0x6d6480);
  solid(a, limb(34, 82, 62, 82, 5), 0x8a7fa2);
};
const lampTop = (a: Area) => {
  solid(a, polygon([22, 30], [48, 8], [74, 30]), 0x6d6480);
  solid(a, circle(48, 8, 5), 0x8a7fa2, { line: 3 });
};
await picture("lamp-cold", 96, 160, (a) => {
  post(a);
  solid(a, polygon([28, 32], [68, 32], [60, 76], [36, 76]), 0x46566e, { shade: 0.3 });
  a.fill(limb(36, 42, 41, 68, 3), 0x8ba4bd, 0.7);
  a.fill(limb(48, 62, 48, 74, 2.5), INK);
  lampTop(a);
});
await picture("lamp-lit", 96, 160, (a) => {
  post(a);
  solid(a, polygon([28, 32], [68, 32], [60, 76], [36, 76]), AMBER, { shade: 0.1 });
  a.fill(blend(circle(48, 62, 10), limb(48, 60, 48, 42, 7, 1), 6), FLAME);
  lampTop(a);
});

const doorway = rect(96, 70, 168, 130, 18);
await picture("gate", 192, 136, (a) => {
  a.fill(round(doorway, OUTLINE), INK);
  for (let i = 0; i < 6; i++) solid(a, rect(27 + i * 27.6, 72, 13, 124, 6), 0x7f8ba3, { line: 3 });
  solid(a, rect(96, 42, 170, 13, 5), 0x9bb0b8, { line: 3 });
  solid(a, rect(96, 100, 170, 13, 5), 0x9bb0b8, { line: 3 });
  solid(a, circle(96, 70, 17), 0xd09a4a);
  a.fill(union(circle(96, 66, 5), limb(96, 68, 96, 78, 3)), INK);
});
await picture("doorway", 192, 136, (a) => {
  solid(a, round(doorway, 3), 0x6d6480);
  a.fill(doorway, 0x120e1c);
  for (let i = 0; i < 4; i++)
    a.fill(rect(96, 130 - i * 20, 156 - i * 14, 15, 3), mix(0x75698f, 0x120e1c, i / 4));
});

await picture("barrel", 88, 104, (a) => {
  solid(a, blend(ellipse(44, 54, 34, 42), rect(44, 54, 52, 78, 12), 12), 0xa87148);
  for (const y of [32, 76]) a.fill(both(ellipse(44, 54, 36, 43), rect(44, y, 90, 8)), 0x55506a);
  a.fill(ellipse(44, 17, 23, 8), 0x7f5238);
});
await picture("fern", 116, 108, (a) => {
  for (const [x, y, tone] of [
    [12, 40, 0x4d8f5c],
    [104, 42, 0x4d8f5c],
    [26, 14, 0x5fa869],
    [90, 14, 0x5fa869],
    [58, 6, 0x78bd72],
  ] as const)
    solid(a, limb(58, 80, x, y, 10, 4), tone, { line: 3 });
  solid(a, polygon([32, 72], [84, 72], [76, 102], [40, 102]), 0xb8694e);
  solid(a, rect(58, 72, 62, 11, 4), 0xcd7d5c, { line: 3 });
});

// ---- Light, dust and marks ----

await picture("shadow", 96, 40, (a) =>
  a.soft(
    (x, y) => Math.min(1, Math.max(0, 1 - Math.hypot((x - 48) / 46, (y - 20) / 18)) * 2) * 0.5,
    INK,
  ),
);
await picture("glow", 128, 128, (a) =>
  a.soft((x, y) => Math.max(0, 1 - Math.hypot(x - 64, y - 64) / 62) ** 2, 0xffffff),
);
await picture("spark", 32, 12, (a) => a.fill(limb(8, 6, 28, 6, 4.5, 0.6), 0xffffff));
await picture("puff", 48, 48, (a) => a.fill(circle(24, 24, 21), 0xffffff));
await picture("ring", 256, 256, (a) =>
  a.soft((x, y) => {
    const d = Math.hypot(x - 128, y - 128);
    return d > 124 ? 0 : Math.max(0, (d - 84) / 40) ** 2;
  }, 0xffffff),
);
/** A crescent around the middle of its left edge, opening from top to bottom. */
await picture("slash", 176, 256, (a) => {
  const crescent = without(circle(30, 128, 120), circle(2, 128, 112));
  a.soft((x, y) => {
    const inside = Math.min(1, Math.max(0, 0.5 - crescent(x, y)));
    return inside * Math.min(1, Math.max(0, (x - 36) / 70));
  }, 0xffffff);
});
await picture("flame", 40, 52, (a) => {
  solid(a, blend(circle(20, 33, 14), limb(20, 30, 23, 7, 10, 1), 8), AMBER, {
    line: 3,
    shade: 0.1,
  });
  a.fill(blend(circle(20, 36, 7), limb(20, 34, 21, 22, 5, 1), 4), FLAME);
});
