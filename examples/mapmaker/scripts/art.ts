/** Draws the tiles: `bun scripts/art.ts` in this folder writes assets/*.png. 16x16 points each, four pixels wide. */
import { deflateSync } from "node:zlib";
import { createRng } from "@takten/math";

const SIZE = 16;
const ZOOM = 4;
const COLUMNS = 8;

type Paint = (x: number, y: number, width: number, height: number, colour: number) => void;
type Picture = (fill: Paint, random: () => number) => void;

const specks = (fill: Paint, random: () => number, colour: number, count: number) => {
  for (let i = 0; i < count; i++) {
    fill(Math.floor(random() * 15), Math.floor(random() * 15), 2, 1, colour);
  }
};
const disc = (fill: Paint, cx: number, cy: number, r: number, colour: number) => {
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      if (Math.hypot(x + 0.5 - cx, y + 0.5 - cy) < r) fill(x, y, 1, 1, colour);
    }
  }
};

const GRASS = 0x86b05c;
const SAND = 0xdec492;
const EDGE = 0xb0926a;
const grass: Picture = (fill, random) => {
  fill(0, 0, SIZE, SIZE, GRASS);
  specks(fill, random, 0x7ca654, 6);
};
/** The same on both sides, so that it can be turned and mirrored. Open sides: right, below, left, above. */
const road =
  (...open: readonly boolean[]): Picture =>
  (fill) => {
    fill(0, 0, SIZE, SIZE, GRASS);
    for (const [half, colour] of [
      [5, EDGE],
      [4, SAND],
    ] as const) {
      fill(8 - half, 8 - half, 2 * half, 2 * half, colour);
      if (open[0]) fill(8, 8 - half, 8, 2 * half, colour);
      if (open[1]) fill(8 - half, 8, 2 * half, 8, colour);
      if (open[2]) fill(0, 8 - half, 8, 2 * half, colour);
      if (open[3]) fill(8 - half, 0, 2 * half, 8, colour);
    }
  };

const country: Picture[] = [
  grass,
  road(false, true, false, true),
  road(true, true, false, false),
  road(true, true, true, false),
  road(true, true, true, true),
  (fill, random) => {
    grass(fill, random);
    disc(fill, 8, 12, 4.5, 0x62924a);
    disc(fill, 8, 7, 6.8, 0x3a6a40);
    disc(fill, 6.5, 5.5, 4.2, 0x52864c);
  },
  (fill, random) => {
    grass(fill, random);
    fill(2, 7, 12, 8, 0xeedebe);
    fill(7, 10, 3, 5, 0x6e4a34);
    for (let y = 0; y < 6; y++)
      fill(4 - Math.min(y, 4), 2 + y, 8 + 2 * Math.min(y, 4), 1, 0xbc5442);
  },
  (fill) => {
    fill(0, 0, SIZE, SIZE, 0xc4a454);
    for (let y = 1; y < SIZE; y += 4) fill(0, y, SIZE, 2, 0xac8a40);
  },
];

const floor: Picture = (fill) => {
  fill(0, 0, SIZE, SIZE, 0xb2a490);
  fill(1, 1, 14, 14, 0xbeb09c);
};
const crypt: Picture[] = [
  (fill) => {
    fill(0, 0, SIZE, SIZE, 0x3a3450);
    for (let row = 0; row < 4; row++) {
      fill(0, row * 4, SIZE, 1, 0x2a2540);
      fill((row % 2) * 8 + 3, row * 4, 1, 4, 0x2a2540);
    }
  },
  floor,
  (fill) => {
    fill(0, 0, SIZE, SIZE, 0x5a3a26);
    fill(1, 1, 14, 14, 0x92603a);
    for (const at of [5, 10]) {
      fill(at, 1, 1, 14, 0x70462a);
      fill(1, at, 14, 1, 0x70462a);
    }
  },
  (fill, random) => {
    floor(fill, random);
    disc(fill, 8, 8, 7, 0x928474);
    disc(fill, 8, 7, 5.5, 0xe4dacc);
  },
  (fill) => {
    fill(0, 0, SIZE, SIZE, 0x4e8aa8);
    fill(3, 5, 6, 1, 0x80b4c8);
    fill(8, 11, 5, 1, 0x80b4c8);
  },
];

async function atlas(name: string, pictures: readonly Picture[]): Promise<void> {
  const [width, height] = [COLUMNS * SIZE * ZOOM, SIZE * ZOOM];
  const pixels = new Uint8Array(width * height * 4);
  pictures.forEach((picture, column) => {
    const fill: Paint = (x, y, w, h, colour) => {
      for (let py = y * ZOOM; py < (y + h) * ZOOM; py++) {
        for (let px = x * ZOOM; px < (x + w) * ZOOM; px++) {
          const at = (py * width + column * SIZE * ZOOM + px) * 4;
          pixels.set([colour >> 16, (colour >> 8) & 255, colour & 255, 255], at);
        }
      }
    };
    picture(fill, createRng(column + 1));
  });
  await Bun.write(new URL(`../assets/${name}.png`, import.meta.url), png(width, height, pixels));
}

function png(width: number, height: number, pixels: Uint8Array): Uint8Array {
  const rows = new Uint8Array(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) {
    rows.set(pixels.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  }
  const chunk = (type: string, data: Uint8Array) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(Bun.hash.crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", head),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", new Uint8Array()),
  ]);
}

await atlas("country", country);
await atlas("crypt", crypt);
