import { defineBinaryResource, f64, fixedArray, u32, u8, type Cursor } from "@takten/ecs";

/** Not walkable for anyone. */
export const AREA_BLOCKED = 0;
/** Normal ground: cost 1, layer 1. */
export const AREA_GROUND = 1;

export const MAX_AREAS = 64;
const COST_OVERRIDE = 1;
const LAYERS_OVERRIDE = 2;

export const NavAreaTable = defineBinaryResource("NavAreaTable", {
  cost: fixedArray(f64(1), MAX_AREAS),
  layers: fixedArray(u32(1), MAX_AREAS),
  configuredCost: fixedArray(f64(1), MAX_AREAS),
  configuredLayers: fixedArray(u32(1), MAX_AREAS),
  overrides: fixedArray(u8(0), MAX_AREAS),
});

export interface NavArea {
  /** Path cost per world unit, at least 1; paths prefer cheap ground. Rounded to sixteenths. */
  readonly cost?: number;
  /** Agents need one of these bits in their `layers`. 0 closes the area to everyone. */
  readonly layers?: number;
}

/**
 * What the kinds of ground mean. Cells and polygons only store an area number (1 to 63), so changing an area here
 * changes all of it at once: a frozen lake, a raised drawbridge.
 */
export class NavAreas {
  private readonly passableCosts = new Map<number, Float64Array>();

  constructor(
    private readonly table: Cursor<(typeof NavAreaTable)["schema"]>,
    private readonly onEdit: () => void,
    configured: Readonly<Record<number, NavArea>>,
  ) {
    for (const [key, settings] of Object.entries(configured)) {
      const area = Number(key);
      this.write(area, settings);
      table.configuredCost.set(area, this.cost(area));
      table.configuredLayers.set(area, this.layers(area));
    }
  }

  private write(area: number, { cost, layers }: NavArea): void {
    checkArea(area);
    if (area === AREA_BLOCKED) throw new Error("[navigation] area 0 is always blocked");
    if (cost !== undefined) {
      if (!(cost >= 1 && cost < Infinity)) {
        throw new Error(`[navigation] area ${area}: cost must be a number >= 1, got ${cost}`);
      }
      this.table.cost.set(area, Math.round(cost * 16) / 16);
    }
    if (layers !== undefined) this.table.layers.set(area, layers >>> 0);
  }

  /** A game edit takes precedence over terrain for just the fields it supplies. */
  set(area: number, settings: NavArea): void {
    this.write(area, settings);
    let flags = this.table.overrides.get(area);
    if (settings.cost !== undefined) flags |= COST_OVERRIDE;
    if (settings.layers !== undefined) flags |= LAYERS_OVERRIDE;
    this.table.overrides.set(area, flags);
    this.onEdit();
  }

  /** Replace all terrain definitions, falling back to the configured area when its source leaves. @internal */
  replaceTerrain(definitions: ReadonlyMap<number, NavArea>): void {
    const { table } = this;
    let changed = false;
    for (let area = 1; area < MAX_AREAS; area++) {
      const flags = table.overrides.get(area);
      const definition = definitions.get(area);
      const cost =
        flags & COST_OVERRIDE
          ? this.cost(area)
          : (definition?.cost ?? table.configuredCost.get(area));
      const layers =
        flags & LAYERS_OVERRIDE
          ? this.layers(area)
          : (definition?.layers ?? table.configuredLayers.get(area));
      if (cost === this.cost(area) && layers === this.layers(area)) continue;
      this.write(area, { cost, layers });
      changed = true;
    }
    if (changed) this.onEdit();
  }

  cost(area: number): number {
    return this.table.cost.get(area);
  }

  layers(area: number): number {
    return area === AREA_BLOCKED ? 0 : this.table.layers.get(area);
  }

  /** Bitmask of `layers` restricted to bits actually assigned to at least one area. @internal */
  effectiveLayers(layers: number): number {
    let activeMask = 0;
    for (let area = 1; area < MAX_AREAS; area++) {
      activeMask |= this.table.layers.get(area);
    }
    return ((layers >>> 0) & (activeMask >>> 0)) >>> 0;
  }

  /** Cost by area number for an agent with these layers; 0 where it may not walk. @internal */
  costsFor(layers: number): Float64Array {
    const key = this.effectiveLayers(layers);
    let costs = this.passableCosts.get(key);
    if (costs === undefined) {
      if (this.passableCosts.size >= MAX_AREAS) this.passableCosts.clear();
      costs = Float64Array.from({ length: MAX_AREAS }, (_, area) =>
        (this.layers(area) & key) !== 0 ? this.cost(area) : 0,
      );
      this.passableCosts.set(key, costs);
    }
    return costs;
  }

  /** Writes the table for comparison and forgets derived data. @internal */
  collect(out: number[]): void {
    this.passableCosts.clear();
    for (let i = 0; i < MAX_AREAS; i++) out.push(this.cost(i), this.layers(i));
  }
}

export function checkArea(area: number): void {
  if (!Number.isInteger(area) || area < 0 || area >= MAX_AREAS) {
    throw new Error(`[navigation] an area is an integer from 0 to ${MAX_AREAS - 1}, got ${area}`);
  }
}
