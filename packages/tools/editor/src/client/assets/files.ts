import type { CommandCall } from "@takten/commands";
import type { Vec2 } from "@takten/math";
import { DocumentError, documentKind, isObject, own } from "@takten/scene";

import { createEntities, type Place } from "../createEntity";
import type { EditorService } from "../editor";
import { imageSize } from "../imageSize";
import { t } from "../messages";
import { assetNames, withoutEnding, type FileKind, type Template } from "./kinds";

/** A file of a kind that has templates, under a name that is free, and the command that writes it. */
export function newFile(
  editor: EditorService,
  kind: FileKind,
  template: Template,
): { readonly file: string; readonly command: CommandCall } {
  const { files, create } = kind;
  if (!create || typeof files !== "string") {
    throw new Error(`[editor] no new files can be made of ${kind.title}`);
  }
  const { documents, data } = editor.connection.state;
  const fileOf = (n: number) => `${create.path}${n === 1 ? "" : `-${n}`}${files}`;
  const isTaken = (file: string) =>
    documents.has(file) || data.has(file) || assetNames(editor).has(editor.assetPathOf(file) ?? "");
  let n = 1;
  while (isTaken(fileOf(n))) n++;
  const file = fileOf(n);
  return {
    file,
    command: { name: "document.write", input: { file, document: template.document } },
  };
}

/** Makes a file of a template and opens it, or says which one it is if nothing can open it. */
export async function createFile(
  editor: EditorService,
  kind: FileKind,
  template: Template,
): Promise<void> {
  const { file, command } = newFile(editor, kind, template);
  if (!(await editor.run(command.name, command.input))) return;
  if (editor.canOpen(file)) editor.open(file);
  else editor.notices.add({ type: "done", title: t.files.created(kind.title), description: file });
}

/** Width of what has no picture, when several are put beside each other. */
export const DEFAULT_PLACEMENT_SIZE = 32;

export interface PlacementBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PlacementLayout {
  readonly at: Vec2;
  readonly offsets: readonly number[];
  readonly boxes: readonly PlacementBox[];
}

function entitiesFrom(editor: EditorService, file: string) {
  const kind = editor.kindOf(file);
  const { data } = editor.connection.state;
  return kind?.place?.(editor.assetPathOf(file) ?? file, data.get(file)) ?? [];
}

/** Horizontal center offsets relative to the placement point for items laid side by side. */
export function filePlacementOffsets(widths: readonly number[]): readonly number[] {
  let before = 0;
  const first = widths[0] ?? 0;
  return widths.map((width) => {
    const offset = before + (width - first) / 2;
    before += width;
    return offset;
  });
}

function entityFootprint(components: Readonly<Record<string, unknown>>): {
  readonly width: number;
  readonly height: number;
} {
  const nineSlice = own(components, "NineSlice");
  if (
    isObject(nineSlice) &&
    typeof nineSlice["width"] === "number" &&
    typeof nineSlice["height"] === "number"
  ) {
    return { width: Math.max(1, nineSlice["width"]), height: Math.max(1, nineSlice["height"]) };
  }
  const primitive = own(components, "Primitive2D");
  if (
    isObject(primitive) &&
    typeof primitive["width"] === "number" &&
    typeof primitive["height"] === "number"
  ) {
    return { width: Math.max(1, primitive["width"]), height: Math.max(1, primitive["height"]) };
  }
  const collider = own(components, "Collider2D");
  if (isObject(collider)) {
    const shape = collider["shape"];
    if (shape === "circle" || shape === 1) {
      const r = typeof collider["radius"] === "number" ? collider["radius"] : 8;
      return { width: Math.max(1, 2 * r), height: Math.max(1, 2 * r) };
    }
    if (typeof collider["halfWidth"] === "number" && typeof collider["halfHeight"] === "number") {
      return {
        width: Math.max(1, 2 * collider["halfWidth"]),
        height: Math.max(1, 2 * collider["halfHeight"]),
      };
    }
  }
  return { width: DEFAULT_PLACEMENT_SIZE, height: DEFAULT_PLACEMENT_SIZE };
}

function prefabFootprint(
  editor: EditorService,
  file: string,
): { readonly width: number; readonly height: number } {
  if (documentKind(file) !== "prefab" || !editor.connection.state.documents.has(file)) {
    return { width: DEFAULT_PLACEMENT_SIZE, height: DEFAULT_PLACEMENT_SIZE };
  }
  try {
    const doc = editor.sourceDocument(file);
    const rootT =
      doc.root !== null
        ? (doc.entities.get(doc.root)?.components["Transform2D"] as
            { readonly x?: number; readonly y?: number } | undefined)
        : undefined;
    const originX = typeof rootT?.x === "number" ? rootT.x : 0;
    const originY = typeof rootT?.y === "number" ? rootT.y : 0;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const entity of doc.entities.values()) {
      const t = entity.components["Transform2D"] as
        { readonly x?: number; readonly y?: number } | undefined;
      if (!t) continue;
      const cx = (typeof t.x === "number" ? t.x : 0) - originX;
      const cy = (typeof t.y === "number" ? t.y : 0) - originY;
      const { width, height } = entityFootprint(entity.components);
      minX = Math.min(minX, cx - width / 2);
      minY = Math.min(minY, cy - height / 2);
      maxX = Math.max(maxX, cx + width / 2);
      maxY = Math.max(maxY, cy + height / 2);
    }
    if (Number.isFinite(minX) && Number.isFinite(minY)) {
      return {
        width: Math.max(DEFAULT_PLACEMENT_SIZE, maxX - minX),
        height: Math.max(DEFAULT_PLACEMENT_SIZE, maxY - minY),
      };
    }
  } catch (error) {
    if (!(error instanceof DocumentError)) throw error;
  }
  return { width: DEFAULT_PLACEMENT_SIZE, height: DEFAULT_PLACEMENT_SIZE };
}

/**
 * Shared placement layout separating horizontal placement spacing (matching `placeFiles`)
 * from each item's visual preview footprint.
 */
export function computePlacementLayout(
  editor: EditorService,
  files: readonly string[],
  at: Vec2,
  imageSizes: ReadonlyMap<string, { readonly width: number; readonly height: number }> = new Map(),
): PlacementLayout {
  const spacingWidths = files.map((file) => {
    const path = editor.assetPathOf(file);
    const isPicture = editor.kindOf(file)?.isPicture && path !== null;
    return (
      (isPicture && path !== null ? imageSizes.get(path)?.width : undefined) ||
      DEFAULT_PLACEMENT_SIZE
    );
  });
  const offsets = filePlacementOffsets(spacingWidths);
  const footprints = files.map((file) => {
    const path = editor.assetPathOf(file);
    if (editor.kindOf(file)?.isPicture && path !== null) {
      return (
        imageSizes.get(path) ?? {
          width: DEFAULT_PLACEMENT_SIZE,
          height: DEFAULT_PLACEMENT_SIZE,
        }
      );
    }
    return prefabFootprint(editor, file);
  });
  return {
    at,
    offsets,
    boxes: footprints.map(({ width, height }, index) => ({
      x: at.x + (offsets[index] ?? 0) - width / 2,
      y: at.y - height / 2,
      width,
      height,
    })),
  };
}

/** Whether something of every file can be put into the open document. */
export function canPlace(editor: EditorService, files: readonly string[]): boolean {
  const open = editor.document;
  if (open.kind !== "ok" || open.live) return false;
  return files.every((file) => {
    if (file === open.file) return false;
    const entities = entitiesFrom(editor, file);
    return (
      entities.length > 0 &&
      entities.every(({ preset }) => preset === undefined || editor.registry.preset(preset))
    );
  });
}

/** Puts them into the open document, beside each other, as one undo step. */
export async function placeFiles(
  editor: EditorService,
  files: readonly string[],
  place: Place = {},
): Promise<void> {
  const targetFile =
    place.file ?? (editor.document.kind === "ok" ? editor.document.file : undefined);
  if (
    targetFile !== undefined &&
    (editor.document.kind !== "ok" || editor.document.file !== targetFile)
  ) {
    return;
  }
  const checks = files.flatMap((file) => {
    const verify = editor.kindOf(file)?.validatePlacement;
    return verify ? [(revision: string) => verify(file, revision)] : [];
  });
  if (checks.length) {
    try {
      const { revision } = await editor.connection.request({ type: "list" });
      await Promise.all(checks.map((check) => check(revision)));
      place = { ...place, expectedRevision: revision };
    } catch (error) {
      editor.report(error);
      return;
    }
  }
  const widths = await Promise.all(
    files.map(async (file) => {
      const path = editor.assetPathOf(file);
      const isPicture = editor.kindOf(file)?.isPicture && path !== null;
      return (
        (isPicture && (await imageSize(editor.assetUrl(path)))?.width) || DEFAULT_PLACEMENT_SIZE
      );
    }),
  );
  if (
    targetFile !== undefined &&
    (editor.document.kind !== "ok" || editor.document.file !== targetFile)
  ) {
    return;
  }
  const offsets = filePlacementOffsets(widths);
  await createEntities(
    editor,
    files.flatMap((file, index) => {
      const kind = editor.kindOf(file);
      const path = kind ? withoutEnding(kind, file) : file;
      const name = path.slice(path.lastIndexOf("/") + 1);
      return entitiesFrom(editor, file).map((entity) => ({
        name,
        ...entity,
        offset: { x: offsets[index] ?? 0, y: 0 },
      }));
    }),
    targetFile === undefined ? place : { ...place, file: targetFile },
  );
}
