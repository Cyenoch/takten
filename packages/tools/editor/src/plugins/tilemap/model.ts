import type { DataRoot, DataSet } from "@takten/commands";
import {
  DocumentError,
  prefabFamily,
  type DocumentSet,
  type JsonObject,
  type ResolvedEntity,
} from "@takten/scene";
import {
  createTileSet,
  type Tilemap,
  type TilemapDef,
  type TilemapLayer,
  type TileSet,
  type TileSetDef,
} from "@takten/tilemap";
import { generatedMapOf, tilemapOf } from "@takten/tilemap/editing";

import type { EditorService } from "../../client/api";

export { freeName } from "@takten/commands";

export const MAP_SUFFIX = ".tilemap.json";
export const SET_SUFFIX = ".tileset.json";

export interface PlacementSource {
  readonly documents: DocumentSet;
  readonly data: DataSet;
  readonly key: string;
}

export function matchesPlacement(source: PlacementSource, current: PlacementSource) {
  return (
    source.documents === current.documents &&
    source.data === current.data &&
    source.key === current.key
  );
}

export function placementVariants(documents: DocumentSet, prefab: string) {
  const base = prefabFamily(documents, prefab);
  const variants: string[] = [];
  for (const file of documents.keys()) {
    if (!file.endsWith(".prefab")) continue;
    const ref = file.slice(0, -7);
    try {
      if (prefabFamily(documents, ref) === base) variants.push(ref);
    } catch (error) {
      // A broken inheritance chain cannot be a selectable variant.
      if (!(error instanceof DocumentError)) throw error;
    }
  }
  return variants.sort();
}

/** What a file was read as, for as long as it stays the same. */
function perFile<T>(read: (data: DataRoot, file: string, editor: EditorService) => T) {
  const known = new WeakMap<DataRoot, T>();
  return (editor: EditorService, file: string): T | null => {
    const data = editor.connection.state.data.get(file);
    if (!data) return null;
    let value = known.get(data);
    if (value === undefined) {
      value = read(data, file, editor);
      known.set(data, value);
    }
    return value;
  };
}

/** Null for a generated map as well: there is nothing to paint on. */
export const mapOf = perFile<Tilemap | null>((data, file) =>
  generatedMapOf(data, file) ? null : tilemapOf(data, file),
);

/** Masks may name something that the project's code no longer has; only the project knows, not the format. */
const checkedTileset = perFile<TileSet | Error>((data, file, editor) => {
  try {
    return createTileSet(data as unknown as TileSetDef, file, editor.registry.nameLists);
  } catch (error) {
    return error as Error;
  }
});

export function tilesetOf(editor: EditorService, file: string): TileSet | null {
  const tileset = checkedTileset(editor, file);
  return tileset instanceof Error ? null : tileset;
}

/** Why a tile set cannot be used. */
export function tilesetProblem(editor: EditorService, file: string): string | null {
  const tileset = checkedTileset(editor, file);
  return tileset instanceof Error ? tileset.message : null;
}

/** A tile layer of the open document that can be painted on. */
export interface LayerTarget {
  readonly imported?: string;
  readonly entity: string;
  /** As components name it. */
  readonly path: string;
  readonly file: string;
  readonly index: number;
  readonly layer: TilemapLayer;
  readonly tilesetFile: string;
  readonly tileset: TileSet;
}

const fieldsOf = (entity: ResolvedEntity) => {
  const { map = "", index = 0 } = entity.components.TileLayer ?? {};
  return { path: map as string, index: index as number };
};

/** Entities of the open document that show a layer of a map, ordered by `TileLayer.index` within each map. */
export function tileLayers(editor: EditorService): readonly ResolvedEntity[] {
  const open = editor.document;
  if (open.kind !== "ok") return [];
  const all = [...open.resolved.entities.values()].filter(
    ({ components }) => "TileLayer" in components,
  );
  const mapOrder = new Map<string, number>();
  const docOrder = new Map<string, number>();
  all.forEach((entity, i) => {
    docOrder.set(entity.id, i);
    const { path } = fieldsOf(entity);
    if (!mapOrder.has(path)) mapOrder.set(path, mapOrder.size);
  });
  return [...all].sort((a, b) => {
    const fa = fieldsOf(a);
    const fb = fieldsOf(b);
    const groupDiff = (mapOrder.get(fa.path) ?? 0) - (mapOrder.get(fb.path) ?? 0);
    if (groupDiff !== 0) return groupDiff;
    if (fa.path !== "" && fa.index !== fb.index) return fa.index - fb.index;
    return (docOrder.get(a.id) ?? 0) - (docOrder.get(b.id) ?? 0);
  });
}

/** How many layers an editable map file currently has; 0 if missing or generated. */
export function mapLayerCount(editor: EditorService, file: string): number {
  return mapOf(editor, file)?.layers.length ?? 0;
}

/** Where a dragged layer lands when dropped before or after `overIndex`. */
export function dropIndex(
  from: number,
  overIndex: number,
  place: "before" | "after",
  count: number,
): number {
  const raw =
    place === "before"
      ? from < overIndex
        ? overIndex - 1
        : overIndex
      : from < overIndex
        ? overIndex
        : overIndex + 1;
  return Math.max(0, Math.min(count - 1, raw));
}

/** The layer an entity shows; null while its map or tile set is missing. */
export function targetOf(editor: EditorService, entity: ResolvedEntity): LayerTarget | null {
  const { path, index } = fieldsOf(entity);
  if (path === "") return null;
  const file = editor.assetFileOf(path);
  const layer = mapOf(editor, file)?.layers[index];
  if (!layer) return null;
  const tilesetFile = editor.assetFileOf(layer.tileset);
  const tileset = tilesetOf(editor, tilesetFile);
  const imported = (editor.connection.state.data.get(file) as unknown as TilemapDef).imported
    ?.source;
  return (
    tileset && {
      entity: entity.id,
      path,
      file,
      index,
      layer,
      tilesetFile,
      tileset,
      ...(imported && { imported }),
    }
  );
}

/** The selected layer while it can be edited. */
export function selectedTarget(editor: EditorService): LayerTarget | null {
  const open = editor.document;
  if (open.kind !== "ok" || open.live) return null;
  const [entity, ...others] = editor.selected;
  if (!entity || others.length > 0 || !("TileLayer" in entity.components)) return null;
  return targetOf(editor, entity);
}

/** Another version of a tile set file. It is compared value by value, so the history only has what changed. */
export const tilesetCommand = (file: string, def: TileSetDef) => ({
  name: "document.write",
  input: { file, document: def as unknown as JsonObject },
});

export const writeTileset = (
  editor: EditorService,
  file: string,
  def: TileSetDef,
): Promise<boolean> => {
  const drag = editor.connection.drag("tilemap.tileset");
  drag.update([tilesetCommand(file, def)]);
  return editor.commit(drag);
};

/** Readable label for an atlas source: uses custom name, or `<id> · <texture basename>` when empty/numeric. */
export function sourceLabel(source: {
  readonly id: number;
  readonly name: string;
  readonly texture?: string;
}): string {
  const trimmed = source.name.trim();
  if (trimmed !== "" && !/^\d+$/.test(trimmed)) return trimmed;
  const tex = source.texture ?? "";
  const leaf = tex.slice(tex.lastIndexOf("/") + 1);
  return leaf !== "" ? `${source.id} · ${leaf}` : String(source.id);
}
