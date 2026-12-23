import { freeName, type CommandCall } from "@takten/commands";
import { GlobalTransform3D } from "@takten/transform";
import { affine3D, mat2d, type Vec2, type Vec3 } from "@takten/math";
import {
  isLocalId,
  prefabFile,
  type ComponentMap,
  type PresetType,
  type ResolvedDocument,
} from "@takten/scene";

import type { EditorService } from "./editor";

/** Something to put into the open document: an instance of a prefab, or an entity made from a preset or from nothing. */
export interface NewEntity {
  /** Path of a prefab without its ending. */
  readonly prefab?: string;
  readonly preset?: string;
  /** Replaces fields of the preset. */
  readonly components?: ComponentMap;
  /** A number is added if it is taken. By default it is called after the prefab or preset. */
  readonly name?: string;
  /** From the place they all go to. */
  readonly offset?: Vec2;
}

export interface Place {
  /** In the world. By default the middle of the view, or where `parent` is. */
  readonly at?: Vec2;
  readonly spatialAt?: Vec3;
  /** When the asset has been verified, guard the edit against intervening changes. */
  readonly expectedRevision?: string;
  /** As commands take it. By default the root of a prefab, and nothing in a scene. */
  readonly parent?: string;
  /** When set, cancels placement if the open document changed before commands are dispatched. */
  readonly file?: string;
}

const lastPart = (path: string) => path.slice(path.lastIndexOf("/") + 1);

const tidy = (value: number) => Number(value.toFixed(3)) + 0;

/** Something new that lies under a floor or a wall looks as if nothing had happened. What is made for the back stays there. */
function inFront(editor: EditorService, parts: ComponentMap, at: Vec2): ComponentMap {
  if ("TileLayer" in parts || "Parallax" in parts) return {};
  const layer = editor.view.state.current?.layerAbove(at) ?? null;
  const drawn = Object.keys(parts).filter((name) => {
    const type = editor.registry.get(name)?.fields.get("layer");
    return type?.kind === "enum" && type.names === "layer" && !("layer" in (parts[name] ?? {}));
  });
  return layer === null ? {} : Object.fromEntries(drawn.map((name) => [name, { layer }]));
}

const merged = (...all: readonly ComponentMap[]): ComponentMap => {
  const result: Record<string, ComponentMap[string]> = {};
  for (const components of all) {
    for (const [name, fields] of Object.entries(components)) {
      result[name] = { ...result[name], ...fields };
    }
  }
  return result;
};

/** A name nothing in the document has, and nothing that `taken` has. */
function freeId(
  { entities, instances }: ResolvedDocument,
  wanted: string,
  taken: ReadonlySet<string>,
): string {
  return freeName(
    isLocalId(wanted) ? wanted : "entity",
    (id) =>
      taken.has(id) ||
      entities.has(id) ||
      instances.has(id) ||
      [...instances.keys()].some((instance) => instance.startsWith(`${id}/`)),
  );
}

/** Puts all of them into the open document as one undo step, and selects them. */
export async function createEntities(
  editor: EditorService,
  what: readonly NewEntity[],
  place: Place = {},
): Promise<void> {
  const open = editor.document;
  if (open.kind !== "ok" || open.live) return;
  const { file, resolved } = open;
  if (place.file !== undefined && file !== place.file) return;
  const view = editor.view.state.current;
  const parent = place.parent ?? resolved.root;
  const at = place.spatialAt
    ? undefined
    : (place.at ?? (parent === null ? view?.center : undefined));
  let spatialAt = place.spatialAt;
  if (spatialAt && parent !== null) {
    const root = resolved.instances.get(parent) ?? parent;
    const entity = view?.entity(root);
    if (view && entity !== undefined && resolved.entities.get(root)?.components.Transform3D) {
      const inverse = affine3D.invert(
        affine3D.identity(),
        view.app.world.get(entity, GlobalTransform3D),
      );
      spatialAt = affine3D.transformPoint({ x: 0, y: 0, z: 0 }, inverse, spatialAt);
    }
  }
  const matrix =
    (!place.spatialAt &&
      parent !== null &&
      view?.matrix(resolved.instances.get(parent) ?? parent)) ||
    null;
  // Below a parent without an extent there is no way to a point of the world.
  const toParent = matrix && !mat2d.isFlat(matrix) ? mat2d.invert(mat2d.identity(), matrix) : null;

  const ids = new Set<string>();
  const commands = what.map((one): CommandCall => {
    const { prefab, preset, components = {}, name, offset = { x: 0, y: 0 } } = one;
    const entity = freeId(resolved, name ?? lastPart(prefab ?? preset ?? "entity"), ids);
    ids.add(entity);
    const spot = at && { x: at.x + offset.x, y: at.y + offset.y };
    const local =
      spot &&
      (matrix ? toParent && mat2d.transformPoint({ x: 0, y: 0 }, toParent, spot.x, spot.y) : spot);
    const transform: ComponentMap = local
      ? { Transform2D: { x: tidy(local.x), y: tidy(local.y) } }
      : {};
    const input = { file, entity, ...(parent !== null && { parent }) };
    if (prefab !== undefined) {
      const source = editor.sourceDocument(prefabFile(prefab));
      const root = source.root === null ? undefined : source.entities.get(source.root);
      const overrides = root && "Transform2D" in root.components && local;
      return {
        name: "prefab.instantiate",
        input: { ...input, prefab, ...(overrides && { overrides: { [root.id]: transform } }) },
      };
    }
    const parts = merged(
      (preset !== undefined && editor.registry.preset(preset)?.components) || {},
      components,
    );
    const drawnAt = spot ?? (matrix && { x: matrix.tx, y: matrix.ty });
    return {
      name: "entity.create",
      input: {
        ...input,
        ...(preset !== undefined && { preset }),
        components: merged(
          components,
          "Transform2D" in parts ? transform : {},
          spatialAt && "Transform3D" in parts ? { Transform3D: { ...spatialAt } } : {},
          drawnAt ? inFront(editor, parts, drawnAt) : {},
        ),
      },
    };
  });
  const created = await editor.runAll("entity.create", commands, place.expectedRevision);
  if (!created) return;
  const now = editor.document;
  if (now.kind !== "ok") return;
  editor.select([...ids].map((id) => now.resolved.instances.get(id) ?? id));
}

/** The names of a preset and its group in all languages, and of what is in it. */
export function presetKeywords({ registry }: EditorService, preset: PresetType): string {
  const { en, "zh-CN": zh } = registry.groupTitle(preset.category);
  const parts = Object.keys(preset.components).flatMap((name) => {
    const title = registry.get(name)?.title;
    return title ? [title.en, title["zh-CN"]] : [];
  });
  return [preset.title.en, en, zh, ...parts].join(" ");
}
