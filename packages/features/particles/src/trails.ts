import { multiplyColors, v2 } from "@takten/math";
import type { MeshData } from "@takten/render";

import type { ParticleBudget, ParticlePriority } from "./budget";
import { readColors, readTable, type ParticleTrail } from "./effect";
import { particleLook, type ParticleLook, type EffectView } from "./view";

/** Where one particle was, newest first from `head` on. It outlives its particle until it has run out. */
interface Trail {
  seed: number;
  alive: boolean;
  color: number;
  /** The particle itself. */
  x: number;
  y: number;
  time: number;
  readonly xs: Float32Array;
  readonly ys: Float32Array;
  readonly times: Float64Array;
  head: number;
  count: number;
}

/** Vertices across the ribbon: both edges, and where they have faded in. */
const ACROSS = 4;

/** The ribbons behind the particles of one emitter. */
export class ParticleTrails {
  private readonly trails: Trail[] = [];
  private readonly spare: Trail[] = [];
  private readonly look: ParticleLook = {
    x: 0,
    y: 0,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    color: 0,
    frame: 0,
  };
  private now = 0;
  private data: MeshData | undefined;
  /** Ribbons `data` has room for, and how many of them it shows. */
  private room = 0;
  private written = 0;

  constructor(
    private readonly options: ParticleTrail,
    private readonly budget: ParticleBudget,
    private readonly priority: ParticlePriority,
  ) {}

  get points() {
    return this.trails.length * this.options.points;
  }
  omitted = 0;

  get empty(): boolean {
    return this.trails.length === 0;
  }

  /** Call it after the particles have moved by `dt`. */
  record(dt: number, view: EffectView): void {
    this.now += dt;
    const { trails, look, now } = this;
    const { columns, base, count } = view;
    const end = base + count;
    // Rows move up when particles end, but stay in order: what is missing in between has ended.
    let row = base;
    for (const trail of trails) {
      if (!trail.alive) continue;
      trail.alive = row < end && columns.seed[row] === trail.seed;
      if (trail.alive) this.follow(trail, particleLook(look, view, row++ - base));
    }
    let kept = 0;
    for (const trail of trails) {
      if (now - trail.time < this.options.seconds) trails[kept++] = trail;
      else {
        this.budget.trailPoints -= this.options.points;
        this.spare.push(trail);
      }
    }
    trails.length = kept;
    // A contiguous prefix keeps the seed match above valid when the tier is full.
    for (; row < end; row++) {
      if (!this.budget.takeTrail(this.priority, this.options.points)) break;
      const trail = this.spare.pop() ?? this.create();
      trail.seed = columns.seed[row] as number;
      trail.alive = true;
      trail.count = 0;
      this.follow(trail, particleLook(look, view, row - base));
      trails.push(trail);
    }
    this.omitted = end - row;
  }

  /**
   * The ribbons as one mesh in the particles' units. `pixel` is the size of a device pixel there, over which the
   * edges fade out. The arrays are written again by every call, and replaced when there are more ribbons.
   */
  mesh(scale: number, pixel: number): MeshData | undefined {
    if (this.trails.length > this.room) this.grow();
    const { data, options } = this;
    if (!data) return undefined;
    this.trails.forEach((trail, i) => this.write(data, i, trail, options.width * scale, pixel));
    // What was used before collapses to a point.
    const size = (options.points + 2) * ACROSS * 2;
    data.positions.fill(0, this.trails.length * size, this.written * size);
    this.written = this.trails.length;
    return data;
  }

  private create(): Trail {
    const size = this.options.points + 1;
    return {
      seed: 0,
      alive: true,
      color: 0,
      x: 0,
      y: 0,
      time: 0,
      xs: new Float32Array(size),
      ys: new Float32Array(size),
      times: new Float64Array(size),
      head: 0,
      count: 0,
    };
  }

  private follow(trail: Trail, look: ParticleLook): void {
    const { now } = this;
    const { seconds, points } = this.options;
    trail.x = look.x;
    trail.y = look.y;
    trail.time = now;
    trail.color = look.color;
    const size = trail.xs.length;
    if (trail.count > 0 && now - (trail.times[trail.head] as number) < seconds / points) return;
    trail.head = (trail.head + size - 1) % size;
    trail.count = Math.min(size, trail.count + 1);
    trail.xs[trail.head] = look.x;
    trail.ys[trail.head] = look.y;
    trail.times[trail.head] = now;
  }

  private grow(): void {
    const { points } = this.options;
    this.room = Math.max(8, 2 * this.trails.length);
    const rows = points + 2;
    const vertices = this.room * rows * ACROSS;
    const indices = new Uint32Array(this.room * (rows - 1) * (ACROSS - 1) * 6);
    let at = 0;
    for (let trail = 0; trail < this.room; trail++) {
      for (let row = 0; row < rows - 1; row++) {
        for (let k = 0; k < ACROSS - 1; k++) {
          const a = (trail * rows + row) * ACROSS + k;
          indices.set([a, a + 1, a + ACROSS + 1, a, a + ACROSS + 1, a + ACROSS], at);
          at += 6;
        }
      }
    }
    this.written = 0;
    this.data = {
      positions: new Float32Array(vertices * 2),
      uvs: new Float32Array(vertices * 2),
      indices,
      color: 0xffffffff,
      colors: new Uint32Array(vertices),
    };
  }

  private write(data: MeshData, index: number, t: Trail, width: number, pixel: number): void {
    const { seconds, points, widths, colors } = this.options;
    const size = t.xs.length;
    const rows = points + 2;
    const oldest = this.now - seconds;
    let [x, y, time] = [t.x, t.y, t.time];
    let [nx, ny] = [0, 0];
    let distance = 0;
    for (let row = 0; row < rows; row++) {
      // The next point back in time; the last one is cut off where the trail ends.
      let [nextX, nextY, nextTime] = [x, y, time];
      if (row < t.count) {
        const i = (t.head + row) % size;
        nextX = t.xs[i] as number;
        nextY = t.ys[i] as number;
        nextTime = t.times[i] as number;
        if (nextTime < oldest && time > nextTime) {
          const f = Math.max(0, (time - oldest) / (time - nextTime));
          nextX = v2.lerpScalar(x, nextX, f);
          nextY = v2.lerpScalar(y, nextY, f);
          nextTime = Math.min(time, oldest);
        }
      }
      const length = Math.hypot(nextX - x, nextY - y);
      if (length > 0) {
        // Halfway between the directions of both pieces, so that they meet.
        const [px, py] = [-(nextY - y) / length, (nextX - x) / length];
        const sum = Math.hypot(nx + px, ny + py);
        nx = sum > 0.1 ? (nx + px) / sum : px;
        ny = sum > 0.1 ? (ny + py) / sum : py;
      }
      const age = Math.min(1, Math.max(0, (this.now - time) / seconds));
      const half = (width * readTable(widths, age)) / 2;
      const faded = half < pixel / 2 ? (4 * half) / (2 * half + pixel) : 1;
      const color = multiplyColors(t.color, readColors(colors, age));
      const inside = ((color & 0xffffff00) | Math.round((color & 0xff) * faded)) >>> 0;
      const outside = (color & 0xffffff00) >>> 0;
      const inner = Math.max(0, half - pixel / 2);
      const outer = half + pixel / 2;
      const first = (index * rows + row) * ACROSS;
      for (let k = 0; k < ACROSS; k++) {
        const edge = k === 0 || k === ACROSS - 1;
        const offset = (edge ? outer : inner) * (k < ACROSS / 2 ? -1 : 1);
        data.positions[2 * (first + k)] = x + nx * offset;
        data.positions[2 * (first + k) + 1] = y + ny * offset;
        data.uvs[2 * (first + k)] = width > 0 ? distance / width : 0;
        data.uvs[2 * (first + k) + 1] = outer > 0 ? 0.5 + offset / (2 * outer) : 0.5;
        (data.colors as Uint32Array)[first + k] = edge ? outside : inside;
      }
      if (length > 0) {
        nx = -(nextY - y) / length;
        ny = (nextX - x) / length;
      }
      [x, y, time] = [nextX, nextY, nextTime];
      distance += length;
    }
  }
}
