import {
  CommandError,
  EditSession,
  emptyInput,
  defineCommand,
  locate,
  setFields,
  type DataObject,
  type Draft,
} from "@takten/commands";
import {
  entitiesOf,
  jsonPointer,
  layerOf,
  own,
  prefabFile,
  resolveDocument,
  textOf,
  type ComponentRegistry,
  type DocumentIssue,
  type DocumentSet,
  type JsonObject,
  type ResolvedDocument,
  type ResolvedEntity,
  type SourceDocument,
} from "@takten/scene";
import { Schema } from "effect";

import type { Tilemap } from "../map";
import { generatedMapOf, tilemapOf, requireNativeMap } from "./kinds";

const ALLOWED_COMPONENTS = new Set(["TileLayer", "Transform2D"]);

/** One entity that shows a tile map layer, or blocks deleting that layer. */
export interface LayerEntityUse {
  readonly file: string;
  readonly entity: string;
  readonly children: readonly string[];
  readonly otherComponents: readonly string[];
  readonly isPrefabRoot: boolean;
  readonly overriddenToOtherLayer: boolean;
  /** Deleted together with its prefab's entity rather than directly in this document. */
  readonly inherited: boolean;
}

export interface LayerDeletePlan {
  /** Every entity in scenes and prefabs that shows this layer. */
  readonly uses: readonly LayerEntityUse[];
  /** Entities that prevent deleting this layer; empty when deletion is allowed. */
  readonly blockers: readonly LayerEntityUse[];
}

/** Asset path of a map file as components write it, or null if the file is outside `assetsDir`. */
export function mapPathOf(file: string, assetsDir: string): string | null {
  if (assetsDir === "") return file;
  const prefix = `${assetsDir}/`;
  return file.startsWith(prefix) ? file.slice(prefix.length) : null;
}

/** Where layer `index` stands after layer `from` is moved to `to`. */
export function movedIndex(index: number, from: number, to: number): number {
  if (index === from) return to;
  if (from < to && index > from && index <= to) return index - 1;
  if (to < from && index >= to && index < from) return index + 1;
  return index;
}

interface ResolvedTileLayer {
  readonly map: string;
  readonly index: number;
  readonly layer: string;
  readonly zIndex: number;
}

interface TileLayerTarget {
  readonly index: number;
  readonly zIndex?: number;
}

function defaultLayerOf(registry: ComponentRegistry): string {
  const value = registry.get("TileLayer")?.fields.get("layer")?.default;
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

function tileLayerOf(entity: ResolvedEntity, defaultLayer = ""): ResolvedTileLayer | null {
  const fields = own(entity.components, "TileLayer");
  if (!fields) return null;
  const map = own(fields, "map");
  const index = own(fields, "index");
  const layer = own(fields, "layer");
  const zIndex = own(fields, "zIndex");
  return {
    map: typeof map === "string" ? map : "",
    index: typeof index === "number" ? index : 0,
    layer:
      typeof layer === "string" ? layer : typeof layer === "number" ? String(layer) : defaultLayer,
    zIndex: typeof zIndex === "number" ? zIndex : 0,
  };
}

function referencedPrefabs(doc: SourceDocument): string[] {
  const refs = new Set<string>();
  const visit = (source: JsonObject) => {
    for (const key of ["prefab", "base"] as const) {
      const ref = textOf(source, key);
      if (ref !== undefined) refs.add(prefabFile(ref));
    }
    for (const entity of Object.values(layerOf(source).added)) visit(entity);
  };
  visit(doc);
  for (const entity of Object.values(entitiesOf(doc))) visit(entity);
  return [...refs];
}

/** Prefabs before every document that instantiates or extends them. */
function orderedDocuments(documents: DocumentSet): string[] {
  const order: string[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (file: string) => {
    if (visited.has(file) || visiting.has(file)) return;
    const doc = documents.get(file);
    if (!doc) return;
    visiting.add(file);
    for (const dep of referencedPrefabs(doc)) visit(dep);
    visiting.delete(file);
    visited.add(file);
    order.push(file);
  };
  for (const file of documents.keys()) visit(file);
  return order;
}

function isBlocking(use: LayerEntityUse): boolean {
  return (
    use.children.length > 0 ||
    use.otherComponents.length > 0 ||
    use.isPrefabRoot ||
    use.overriddenToOtherLayer
  );
}

/**
 * Inspects scenes and prefabs for every entity that shows layer `index` of `mapPath`, and whether
 * anything prevents deleting that layer cleanly.
 */
export function inspectLayerDelete(
  documents: DocumentSet,
  registry: ComponentRegistry,
  mapPath: string,
  index: number,
  resolveOf: (file: string) => ResolvedDocument = (file) =>
    resolveDocument(documents, registry, file),
): LayerDeletePlan {
  const order = orderedDocuments(documents);
  const uses: LayerEntityUse[] = [];
  const blockers: LayerEntityUse[] = [];
  const deletedInDoc = new Map<string, Set<string>>();

  for (const file of order) {
    const doc = documents.get(file) as SourceDocument;
    const resolved = resolveOf(file);
    const childrenByParent = new Map<string, string[]>();
    for (const entity of resolved.entities.values()) {
      if (entity.parent === null) continue;
      const list = childrenByParent.get(entity.parent) ?? [];
      list.push(entity.id);
      childrenByParent.set(entity.parent, list);
    }
    const deleted = new Set<string>();
    deletedInDoc.set(file, deleted);

    for (const entity of resolved.entities.values()) {
      const tile = tileLayerOf(entity);
      const showsTarget = tile !== null && tile.map === mapPath && tile.index === index;
      const at = locate(doc, entity.id);
      const fromDeletedPrefab =
        at?.kind === "inherited" && deletedInDoc.get(prefabFile(at.prefab))?.has(at.key) === true;

      if (!showsTarget && !fromDeletedPrefab) continue;

      const use: LayerEntityUse = {
        file,
        entity: entity.id,
        children: childrenByParent.get(entity.id) ?? [],
        otherComponents: Object.keys(entity.components).filter((c) => !ALLOWED_COMPONENTS.has(c)),
        isPrefabRoot: resolved.root === entity.id,
        overriddenToOtherLayer: !showsTarget && fromDeletedPrefab,
        inherited: fromDeletedPrefab,
      };
      if (showsTarget) {
        uses.push(use);
        deleted.add(entity.id);
      }
      if (isBlocking(use)) blockers.push(use);
    }
  }

  return { uses, blockers };
}

function blockerReason(use: LayerEntityUse): string {
  const parts: string[] = [];
  if (use.children.length > 0) parts.push(`has child ${use.children.join(", ")}`);
  if (use.otherComponents.length > 0) {
    parts.push(`has other component ${use.otherComponents.join(", ")}`);
  }
  if (use.isPrefabRoot) parts.push("is the root of its prefab");
  if (use.overriddenToOtherLayer) parts.push("overrides TileLayer to another layer");
  return parts.join("; ");
}

function snapshotTileLayers(
  draft: Draft,
  order: readonly string[],
  skip: ReadonlyMap<string, ReadonlySet<string>> | null,
  mapPath: string,
  remap: (index: number, file: string, entity: string) => number,
): Map<string, Map<string, TileLayerTarget>> {
  const targets = new Map<string, Map<string, TileLayerTarget>>();
  for (const file of order) {
    const skipped = skip?.get(file);
    const byEntity = new Map<string, TileLayerTarget>();
    for (const entity of draft.resolve(file).entities.values()) {
      if (skipped?.has(entity.id)) continue;
      const tile = tileLayerOf(entity);
      if (!tile) continue;
      byEntity.set(entity.id, {
        index: tile.map === mapPath ? remap(tile.index, file, entity.id) : tile.index,
      });
    }
    if (byEntity.size > 0) targets.set(file, byEntity);
  }
  return targets;
}

interface GroupedLayerEntity {
  readonly id: string;
  readonly newIndex: number;
  readonly presentEffZ: number;
  readonly layerZ: number;
  readonly docOrder: number;
}

function snapshotMoveTargets(
  draft: Draft,
  order: readonly string[],
  mapPath: string,
  map: Tilemap,
  from: number,
  to: number,
): Map<string, Map<string, TileLayerTarget>> {
  const defaultLayer = defaultLayerOf(draft.registry);
  const targets = new Map<string, Map<string, TileLayerTarget>>();
  const layerCount = map.layers.length;

  for (const file of order) {
    const byEntity = new Map<string, TileLayerTarget>();
    const groups = new Map<string, GroupedLayerEntity[]>();
    let docOrder = 0;

    for (const entity of draft.resolve(file).entities.values()) {
      const tile = tileLayerOf(entity, defaultLayer);
      if (!tile) continue;
      const orderSlot = docOrder++;
      const matches = tile.map === mapPath && tile.index >= 0 && tile.index < layerCount;
      const newIndex = matches ? movedIndex(tile.index, from, to) : tile.index;
      byEntity.set(entity.id, { index: newIndex, zIndex: tile.zIndex });

      if (!matches) continue;
      const sourceLayer = map.layers[tile.index];
      if (!sourceLayer || sourceLayer.ySort) continue;

      const parentKey = entity.parent === null ? "R" : `C:${entity.parent}`;
      const groupKey = `${parentKey}\0${tile.layer}`;
      const group = groups.get(groupKey) ?? [];
      group.push({
        id: entity.id,
        newIndex,
        presentEffZ: sourceLayer.zIndex + tile.zIndex,
        layerZ: sourceLayer.zIndex,
        docOrder: orderSlot,
      });
      groups.set(groupKey, group);
    }

    for (const group of groups.values()) {
      const places = group.map((item) => item.presentEffZ).sort((a, b) => a - b);
      group.sort(
        (a, b) =>
          a.newIndex - b.newIndex || a.presentEffZ - b.presentEffZ || a.docOrder - b.docOrder,
      );
      let prevIndex = -1;
      let prevLayerMaxZ = -Infinity;
      let minZForLayer = -Infinity;
      for (let i = 0; i < group.length; i++) {
        const item = group[i] as GroupedLayerEntity;
        if (item.newIndex !== prevIndex) {
          if (prevIndex !== -1) minZForLayer = prevLayerMaxZ + 1;
          prevIndex = item.newIndex;
          prevLayerMaxZ = -Infinity;
        }
        const targetEffZ = Math.max(places[i] as number, minZForLayer);
        prevLayerMaxZ = Math.max(prevLayerMaxZ, targetEffZ);
        byEntity.set(item.id, {
          index: item.newIndex,
          zIndex: targetEffZ - item.layerZ,
        });
      }
    }

    if (byEntity.size > 0) targets.set(file, byEntity);
  }
  return targets;
}

function applyTileLayerTargets(
  draft: Draft,
  file: string,
  targets: ReadonlyMap<string, TileLayerTarget> | undefined,
): void {
  if (!targets) return;
  const resolved = draft.resolve(file);
  for (const [id, target] of targets) {
    const entity = resolved.entities.get(id);
    if (!entity) continue;
    const tile = tileLayerOf(entity);
    if (!tile) continue;
    const fields: Record<string, number> = {};
    if (tile.index !== target.index) fields.index = target.index;
    if (target.zIndex !== undefined && tile.zIndex !== target.zIndex) {
      fields.zIndex = target.zIndex;
    }
    if (Object.keys(fields).length > 0) setFields(draft, file, id, "TileLayer", fields);
  }
}

/** Snapshot before any prefab changes so that instances using a different map keep their index. */
export function remapLayerReferences(
  draft: Draft,
  map: string,
  remap: (index: number, file: string, entity: string) => number,
): void {
  const order = orderedDocuments(draft.documents);
  const targets = snapshotTileLayers(draft, order, null, map, remap);
  for (const file of order) applyTileLayerTargets(draft, file, targets.get(file));
}

/** Follow source layer identities in prefab order, including instances overriding the map or index. */
export function remapImportedLayers(
  documents: DocumentSet,
  registry: ComponentRegistry,
  moves: ReadonlyMap<string, { before: readonly string[]; after: readonly string[] }>,
): DocumentSet {
  const update = defineCommand(
    "tilemap.remapImport",
    "Follow imported layer identities",
    emptyInput,
    (draft) => {
      for (const [map, { before, after }] of moves) {
        remapLayerReferences(draft, map, (index) => {
          const id = before[index];
          if (id === undefined) throw new Error(map + " has no layer at referenced index " + index);
          const target = after.indexOf(id);
          if (target < 0)
            throw new Error(
              map +
                " layer " +
                id +
                " is referenced by a scene or prefab. Detach or change the reference first.",
            );
          return target;
        });
      }
    },
  );
  const session = new EditSession({ documents, registry, commands: [update] });
  session.run(update.name, {}, "file:maps");
  return session.documents;
}

/** Moves one layer of a tile map and updates every `TileLayer.index` and draw-order `zIndex` referencing it. */
export const moveTileLayer = defineCommand(
  "tilemap.moveLayer",
  "Moves one layer of a tile map to another position and updates every TileLayer.index and zIndex that uses the map, in scenes and prefabs.",
  Schema.Struct({
    file: Schema.String.annotate({ description: "Tile map, e.g. assets/maps/cave.tilemap.json" }),
    from: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "Current index of the layer",
    }),
    to: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "New index of the layer",
    }),
  }),
  (draft, { file, from, to }) => {
    const fail = (message: string): never => {
      throw new CommandError({ code: "INVALID_INPUT", message: `tilemap.moveLayer: ${message}` });
    };
    const data = draft.dataFile(file);
    requireNativeMap(file, data, from);
    const generated = generatedMapOf(data, file);
    if (generated) {
      fail(`${file} cannot reorder layers: its cells come from "${generated.generator}"`);
    }
    const map = tilemapOf(data, file);
    if (from >= map.layers.length) {
      fail(`${file} has no layer at index ${from} (it has ${map.layers.length})`);
    }
    if (to >= map.layers.length) {
      fail(`${file} has no position ${to} (it has ${map.layers.length} layers)`);
    }
    if (from === to) return;

    const root = data as DataObject;
    const layers = root.layers as readonly DataObject[];
    const next = [...layers];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved as DataObject);

    const mapPath = mapPathOf(file, draft.assetsDir);
    if (mapPath !== null) {
      const order = orderedDocuments(draft.documents);
      const targets = snapshotMoveTargets(draft, order, mapPath, map, from, to);
      for (const docFile of order) applyTileLayerTargets(draft, docFile, targets.get(docFile));
    }
    draft.replaceData(file, { ...root, layers: next });
  },
  { kinds: [".tilemap.json"] },
);

/** Deletes one layer of a tile map together with the entities that show it, if none block deletion. */
export const deleteTileLayer = defineCommand(
  "tilemap.deleteLayer",
  "Deletes one layer of a tile map and the entities that show it in scenes and prefabs, shifting higher TileLayer.index values.",
  Schema.Struct({
    file: Schema.String.annotate({ description: "Tile map, e.g. assets/maps/cave.tilemap.json" }),
    index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "Index of the layer to delete",
    }),
  }),
  (draft, { file, index }) => {
    const fail = (message: string): never => {
      throw new CommandError({ code: "INVALID_INPUT", message: `tilemap.deleteLayer: ${message}` });
    };
    const data = draft.dataFile(file);
    requireNativeMap(file, data, index);
    const generated = generatedMapOf(data, file);
    if (generated) {
      fail(`${file} cannot delete layers: its cells come from "${generated.generator}"`);
    }
    const map = tilemapOf(data, file);
    if (index >= map.layers.length) {
      fail(`${file} has no layer at index ${index} (it has ${map.layers.length})`);
    }
    if (map.layers.length <= 1) {
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: `${file} must keep at least one layer`,
      });
    }

    const root = data as DataObject;
    const layers = root.layers as readonly DataObject[];
    const mapPath = mapPathOf(file, draft.assetsDir);
    if (mapPath !== null) {
      const plan = inspectLayerDelete(draft.documents, draft.registry, mapPath, index, (docFile) =>
        draft.resolve(docFile),
      );
      if (plan.blockers.length > 0) {
        const issues: DocumentIssue[] = plan.blockers.map((blocker) => ({
          file: blocker.file,
          path: jsonPointer(["entities", blocker.entity]),
          message: `"${blocker.entity}" ${blockerReason(blocker)}`,
        }));
        const detail = plan.blockers
          .map((b) => `${b.file} "${b.entity}" (${blockerReason(b)})`)
          .join(", ");
        throw new CommandError({
          code: "NOT_ALLOWED",
          message: `cannot delete layer ${index} of ${file}: ${detail}`,
          issues,
        });
      }

      const order = orderedDocuments(draft.documents);
      const doomedByFile = new Map<string, Set<string>>();
      const usesByFile = new Map<string, LayerEntityUse[]>();
      for (const use of plan.uses) {
        const ids = doomedByFile.get(use.file) ?? new Set<string>();
        ids.add(use.entity);
        doomedByFile.set(use.file, ids);
        const list = usesByFile.get(use.file) ?? [];
        list.push(use);
        usesByFile.set(use.file, list);
      }

      const targets = snapshotTileLayers(draft, order, doomedByFile, mapPath, (old) =>
        old > index ? old - 1 : old,
      );
      const beforeDocs = new Map(draft.documents);
      const beforeResolved = new Map(order.map((docFile) => [docFile, draft.resolve(docFile)]));

      for (const docFile of order) {
        const uses = usesByFile.get(docFile) ?? [];
        if (uses.length > 0) {
          const doc = beforeDocs.get(docFile) as SourceDocument;
          const resolved = beforeResolved.get(docFile) as ResolvedDocument;
          const ownPaths: (readonly string[])[] = [];
          const inheritedRemovals: { readonly layer: readonly string[]; readonly key: string }[] =
            [];
          const cleanupPaths: (readonly string[])[] = [];

          for (const use of uses) {
            const at = locate(doc, use.entity);
            if (!at) continue;
            if (use.inherited) {
              if (at.kind === "inherited") {
                for (const section of ["overrides", "added", "removed"] as const) {
                  cleanupPaths.push([...at.layer, section, at.key]);
                }
              }
              continue;
            }
            if (at.kind === "own") {
              ownPaths.push(at.path);
              continue;
            }
            const prefix = use.entity.slice(0, use.entity.length - at.key.length);
            if (at.layer.length > 0 && resolved.instances.get(prefix.slice(0, -1)) === use.entity) {
              ownPaths.push(at.layer);
            } else {
              for (const section of ["overrides", "added"] as const) {
                cleanupPaths.push([...at.layer, section, at.key]);
              }
              inheritedRemovals.push({ layer: at.layer, key: at.key });
            }
          }

          for (const path of cleanupPaths.sort((a, b) => b.length - a.length)) {
            if (draft.get(docFile, path) !== undefined) draft.set(docFile, path, undefined);
          }
          for (const { layer, key } of inheritedRemovals) {
            draft.set(docFile, [...layer, "removed", key], true);
          }
          for (const path of ownPaths.sort((a, b) => b.length - a.length)) {
            if (draft.get(docFile, path) !== undefined) draft.set(docFile, path, undefined);
          }
        }
        applyTileLayerTargets(draft, docFile, targets.get(docFile));
      }
    }

    draft.replaceData(file, { ...root, layers: layers.filter((_, i) => i !== index) });
  },
  { kinds: [".tilemap.json"] },
);
