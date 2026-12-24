import { defineRawResource, type World } from "@takten/ecs";
import { detHypot } from "@takten/math";

import { BLOCKS, type Block } from "./blocks";
import type { NavigationDevice } from "./contract";

const HEADER = 2;
/** What the last step saw of the map: `general`, `version`, then `hash` and `open` of every block. */
export const NavSeenMap = defineRawResource("NavSeenMap", 4 * (HEADER + 2 * BLOCKS));

/** With more new squares than this, any of them may make a path shorter. */
const MAX_OPENED = 64;
const FEW = 16;

/**
 * Where the map has changed since the last step. What the last step saw is in the Arena, so every machine finds the same
 * changes, also after a rollback.
 */
export class MapChanges {
  /** Something may be walkable now that was not, or cheaper. */
  opened = false;
  /** So little that what was found out about the map is cheap to bring up to date. */
  little = false;
  private everywhere = false;
  private readonly marked = new Uint8Array(BLOCKS);
  private readonly squares: Block[] = [];
  private readonly seen: Uint32Array;

  constructor(
    private readonly device: NavigationDevice,
    private readonly world: World,
  ) {
    const bytes = world.rawResource(NavSeenMap);
    this.seen = new Uint32Array(bytes.buffer, bytes.byteOffset, HEADER + 2 * BLOCKS);
  }

  /** Compares the map with what the last step saw, and remembers it. Returns whether it is another one. */
  look(): boolean {
    const { device, seen, marked, squares } = this;
    const { general, version } = device;
    const { hash, open } = device.blocks;
    if (seen[0] === general && seen[1] === version) return false;
    this.everywhere = seen[0] !== general;
    this.opened = this.everywhere;
    squares.length = 0;
    let count = 0;
    for (let i = 0; i < BLOCKS; i++) {
      const changed = seen[HEADER + i] !== hash[i];
      marked[i] = changed ? 1 : 0;
      if (changed) count++;
      // A block that closes in one place and opens less in another counts as closed.
      if (!changed || this.everywhere) continue;
      if ((((open[i] as number) - (seen[HEADER + BLOCKS + i] as number)) | 0) < 0) continue;
      this.opened = true;
      squares.push(...device.squaresOf(i));
      if (squares.length > MAX_OPENED) this.everywhere = true;
    }
    this.little = !this.everywhere && count <= FEW;
    if (this.everywhere) marked.fill(1);
    this.world.markMutated();
    seen[0] = general;
    seen[1] = version;
    seen.set(hash, HEADER);
    seen.set(open, HEADER + BLOCKS);
    return true;
  }

  /** Whether the map has changed along a line, for a body of `radius`. */
  crosses(x0: number, y0: number, x1: number, y1: number, radius: number): boolean {
    const { blocks } = this.device;
    return blocks.touches(this.marked, x0, y0, x1, y1, this.device.reachOf(radius));
  }

  /** Whether a way through what has opened could be cheaper than `cost`. */
  mayShorten(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    cost: number,
    radius: number,
  ): boolean {
    if (!this.opened || this.everywhere) return this.opened;
    const { size, originX, originY } = this.device.blocks;
    const reach = this.device.reachOf(radius);
    const limit = (cost * (1 - 1e-6)) / this.device.leastCost;
    return this.squares.some(({ col, row }) => {
      const left = originX + col * size;
      const top = originY + row * size;
      const to = (x: number, y: number) =>
        detHypot(Math.max(left - x, 0, x - left - size), Math.max(top - y, 0, y - top - size));
      return to(x0, y0) + to(x1, y1) - 2 * reach < limit;
    });
  }
}
