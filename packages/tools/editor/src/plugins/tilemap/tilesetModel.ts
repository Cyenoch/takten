import type { JsonValue } from "@takten/scene";
import type { TileRef, TileSet, TileSetDef } from "@takten/tilemap";
import {
  terrainZones,
  tileDefOf,
  withTerrainZone,
  withTiles,
  type TerrainZone,
  type TileChange,
} from "@takten/tilemap/editing";

import type { EditorService, FieldBinding } from "../../client/api";
import { tilesetCommand, writeTileset } from "./model";

/** What a press on the atlas does: choose tiles, or give them something. */
export type TilesetMode =
  | { readonly kind: "select" }
  | { readonly kind: "collision" | "occlusion" | "areas"; readonly name: string }
  | { readonly kind: "data"; readonly name: string; readonly value: string | number | boolean }
  | { readonly kind: "terrain"; readonly set: string; readonly terrain: string };

export type ShapePart = "collision" | "occlusion";

/** Reads and changes one tile set file. */
export interface TilesetEditing {
  readonly file: string;
  readonly def: TileSetDef;
  readonly tileset: TileSet;
  write(def: TileSetDef): Promise<boolean>;
  /** A field whose every value is another version of the tile set. */
  field(
    label: string,
    value: JsonValue | undefined,
    change: (value: JsonValue) => TileSetDef,
  ): FieldBinding;
}

export function tilesetEditing(
  editor: EditorService,
  file: string,
  tileset: TileSet,
): TilesetEditing {
  const write = (def: TileSetDef) => writeTileset(editor, file, def);
  return {
    file,
    tileset,
    def: tileset.def,
    write,
    field: (label, value, change) => ({
      label,
      value,
      readOnly: false,
      set: (next) => void write(change(next)),
      drag: () => {
        const drag = editor.connection.drag("tilemap.tileset");
        return {
          update: (next) => drag.update([tilesetCommand(file, change(next))]),
          commit: () => void editor.commit(drag),
          bail: () => void editor.attempt(drag.bail()),
        };
      },
    }),
  };
}

/** Undefined where the file says nothing, so that defaults stay out of it. */
export const unless = <T>(value: T, fallback: T): T | undefined =>
  value === fallback ? undefined : value;

/** Adds, replaces or (with undefined) removes one entry of a record. */
export function withEntry<T>(
  record: Readonly<Record<string, T>> = {},
  key: string,
  value: T | undefined,
): Record<string, T> {
  const { [key]: _, ...others } = record;
  return value === undefined ? others : { ...others, [key]: value };
}

/** Properties of tiles; undefined ones go back to their defaults. */
export const tileChange = (change: Readonly<Record<string, unknown>>) => change as TileChange;

export const zonesOf = ({ grid, def }: TileSet, set: string) =>
  terrainZones(grid, def.terrains?.[set]?.match ?? "sides");

/** Even-odd rule. */
export function containsPoint(polygon: readonly number[], x: number, y: number): boolean {
  let inside = false;
  const n = polygon.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const [xi, yi] = [polygon[i * 2] as number, polygon[i * 2 + 1] as number];
    const [xj, yj] = [polygon[j * 2] as number, polygon[j * 2 + 1] as number];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** The terrain of one zone of a tile. */
export function zoneTerrain(
  def: TileSetDef,
  ref: TileRef,
  set: string,
  zone: TerrainZone,
): string | undefined {
  const { terrain } = tileDefOf(def, ref);
  if (terrain?.set !== set) return undefined;
  if (zone === "middle") return terrain.terrain;
  return "side" in zone ? terrain.sides?.[zone.side] : terrain.corners?.[zone.corner];
}

export interface AtlasHit {
  readonly ref: TileRef;
  /** From the middle of the tile's cell, in pixels of the image. */
  readonly x: number;
  readonly y: number;
}

/**
 * What a drag over the atlas does to the tiles it passes. The first tile decides: if it already has what is being
 * given, the drag takes it away everywhere.
 */
export function tilePainter({ def, tileset }: TilesetEditing, mode: TilesetMode, first: AtlasHit) {
  const visited = new Set<string>();
  let now = def;
  const zoneAt = (set: string, { x, y }: AtlasHit) =>
    zonesOf(tileset, set).find(({ polygon }) => containsPoint(polygon, x, y))?.zone;
  const has = (hit: AtlasHit): boolean => {
    const tile = tileDefOf(def, hit.ref);
    switch (mode.kind) {
      case "select":
        return false;
      case "collision":
      case "occlusion":
        return tile[mode.kind]?.[mode.name] !== undefined;
      case "areas":
        return tile.area === mode.name;
      case "data":
        return tile.data?.[mode.name] === mode.value;
      case "terrain": {
        const zone = zoneAt(mode.set, hit);
        return zone !== undefined && zoneTerrain(def, hit.ref, mode.set, zone) === mode.terrain;
      }
    }
  };
  const remove = has(first);
  const change = (hit: AtlasHit): void => {
    const { ref } = hit;
    let zone: TerrainZone | undefined;
    if (mode.kind === "select") return;
    if (mode.kind === "terrain") {
      zone = zoneAt(mode.set, hit);
      if (zone === undefined) return;
    }
    const key = `${ref.source}:${ref.column},${ref.row}:${JSON.stringify(zone)}`;
    if (visited.has(key)) return;
    visited.add(key);
    if (mode.kind === "terrain" && zone !== undefined) {
      now = withTerrainZone(now, ref, zone, mode.set, remove ? null : mode.terrain);
      return;
    }
    now = withTiles(now, [ref], (tile) => {
      if (mode.kind === "collision" || mode.kind === "occlusion") {
        // Drawn shapes are not replaced by painting over them.
        const value = remove ? undefined : (tile[mode.kind]?.[mode.name] ?? true);
        return tileChange({
          [mode.kind]: withEntry(
            tile[mode.kind] as Readonly<Record<string, unknown>>,
            mode.name,
            value,
          ),
        });
      }
      if (mode.kind === "areas") return tileChange({ area: remove ? undefined : mode.name });
      if (mode.kind === "data") {
        const isDefault = mode.value === def.data?.[mode.name];
        return tileChange({
          data: withEntry(tile.data, mode.name, remove || isDefault ? undefined : mode.value),
        });
      }
      return {};
    });
  };
  change(first);
  return {
    to: change,
    get def() {
      return now;
    },
  };
}
