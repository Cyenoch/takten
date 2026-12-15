/** A rectangle around (x, y), turned by `rotation`. */
export interface Quad {
  readonly x: number;
  readonly y: number;
  readonly rotation: number;
  readonly width: number;
  readonly height: number;
}

const SAMPLES = 256;

const fraction = (n: number) => n - Math.floor(n);

/**
 * How often the pixels that quads cover are drawn: on average, and the most that was found. Estimated from points
 * spread evenly over the area of all quads, so it costs the same for small and large ones.
 */
export function overdrawOf(all: readonly Quad[]): {
  readonly average: number;
  readonly most: number;
} {
  const quads = all
    .map((q) => ({ ...q, cos: Math.cos(q.rotation), sin: Math.sin(q.rotation) }))
    .filter(({ width, height }) => width * height > 0);
  const total = quads.reduce((sum, { width, height }) => sum + width * height, 0);
  if (total === 0) return { average: 0, most: 0 };
  let [shares, most, i, before] = [0, 0, 0, 0];
  for (let k = 0; k < SAMPLES; k++) {
    const target = ((k + 0.5) / SAMPLES) * total;
    let own = quads[i] as (typeof quads)[number];
    while (i < quads.length - 1 && before + own.width * own.height < target) {
      before += own.width * own.height;
      own = quads[++i] as (typeof quads)[number];
    }
    // Steps that fill a square evenly, whatever their number.
    const u = (fraction(k * 0.7548776662) - 0.5) * own.width;
    const v = (fraction(k * 0.569840291) - 0.5) * own.height;
    const x = own.x + u * own.cos - v * own.sin;
    const y = own.y + u * own.sin + v * own.cos;
    let times = 0;
    for (const q of quads) {
      const [dx, dy] = [x - q.x, y - q.y];
      const inside =
        q === own ||
        (Math.abs(dx * q.cos + dy * q.sin) <= q.width / 2 &&
          Math.abs(dy * q.cos - dx * q.sin) <= q.height / 2);
      if (inside) times++;
    }
    // A place that is drawn n times is hit n times as often as one that is drawn once.
    shares += 1 / times;
    most = Math.max(most, times);
  }
  return { average: SAMPLES / shares, most };
}
