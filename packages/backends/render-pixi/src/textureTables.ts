import type { TextureSource } from "pixi.js";

/** More than a game needs that has few loose images; the oldest goes first. */
const MAX_TABLES = 32;

interface Table {
  /** By slot. */
  readonly sources: TextureSource[];
  /** Pixi gives a source a new one when its texture on the GPU is gone. */
  readonly ids: number[];
}

/**
 * Gives every image a place that stays, so that batches share bind groups whatever they draw first and whether they draw
 * all of it. Pixi numbers the images of a batch as they come, and then every change of the order is a new bind group.
 */
export class TextureTables {
  private readonly tables: Table[] = [];

  /** Forgets tables with an image that left the GPU: binding them would send it again. */
  clean(): void {
    const { tables } = this;
    for (let i = tables.length - 1; i >= 0; i--) {
      const { sources, ids } = tables[i] as Table;
      if (sources.some((source, slot) => source._resourceId !== ids[slot])) tables.splice(i, 1);
    }
  }

  /**
   * All images, at most `size`, of a table that has the first `count` of `wanted`. Undefined if one of them is no image: what a camera
   * draws into must not be bound while it does, not even unread.
   */
  withAll(
    wanted: readonly TextureSource[],
    count: number,
    size: number,
  ): readonly TextureSource[] | undefined {
    for (let i = 0; i < count; i++) if (!wanted[i]?.resource) return undefined;
    let roomy: Table | undefined;
    for (const table of this.tables) {
      let missing = 0;
      for (let i = 0; i < count; i++) {
        if (!table.sources.includes(wanted[i] as TextureSource)) missing++;
      }
      if (missing === 0) return table.sources;
      if (table.sources.length + missing <= size) roomy ??= table;
    }
    if (!roomy) {
      roomy = { sources: [], ids: [] };
      if (this.tables.push(roomy) > MAX_TABLES) this.tables.shift();
    }
    for (let i = 0; i < count; i++) {
      const source = wanted[i] as TextureSource;
      if (roomy.sources.includes(source)) continue;
      roomy.sources.push(source);
      roomy.ids.push(source._resourceId);
    }
    return roomy.sources;
  }
}
