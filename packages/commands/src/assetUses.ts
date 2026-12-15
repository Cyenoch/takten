import { splitReference } from "@takten/assets";
import {
  eachComponentIn,
  entitiesOf,
  jsonPointer,
  layerOf,
  prefabFile,
  textOf,
  type ComponentRegistry,
  type DocumentSet,
  type JsonObject,
  type SourceDocument,
} from "@takten/scene";

import type { DataKind, DataSet, DataValue } from "./data";

const NOT_FILES: ReadonlySet<string> = new Set(["part", "sequence", "string"]);

/** Whether fields with the hint `asset: kind` name a file. Parts, sequences and texts only have a name. */
export const isFileKind = (kind: string): boolean => !NOT_FILES.has(kind);

/** Where a data file names an asset. */
export interface DataAsset {
  /** Keys from the top of the file; the index for a list item. */
  readonly path: readonly string[];
  /** As it is written there, relative to the assets folder. */
  readonly asset: string;
  /** Project-relative document path, including its extension. */
  readonly projectRelative?: true;
  /** The name is not the value at `path` but its last key. */
  readonly key?: true;
}

/** For `DataKind.assets`: the texts in `data` that `names` picks by where they are, or by what they are. */
export function findAssets(
  data: DataValue,
  names: (path: readonly string[], text: string) => boolean,
): DataAsset[] {
  const found: DataAsset[] = [];
  const visit = (value: DataValue, path: readonly string[]): void => {
    if (typeof value === "string") {
      if (names(path, value)) found.push({ path, asset: value });
    } else if (typeof value === "object" && value !== null) {
      for (const [key, item] of Object.entries(value)) visit(item as DataValue, [...path, key]);
    }
  };
  visit(data, []);
  return found;
}

/** Everything that can name files of the project. `EditSession` fits. */
export interface AssetUsers {
  readonly documents: DocumentSet;
  readonly data: DataSet;
  readonly registry: ComponentRegistry;
  readonly kindOf: (file: string) => DataKind | undefined;
  /** Project path of the assets folder. */
  readonly assetsDir: string;
}

/** One place in a document or data file that names a file. */
export interface AssetUse {
  readonly file: string;
  /** Id in that document. Absent in data files, and for the base of a prefab variant. */
  readonly entity?: string;
  /** E.g. `Sprite.texture`, or `prefab` and `base`. In data files the keys on the way there, e.g. `sounds.step`. */
  readonly field: string;
  /** JSON pointer. */
  readonly path: string;
}

/** A place together with what is written there. */
export interface Reference {
  readonly use: Omit<AssetUse, "path">;
  readonly path: readonly string[];
  readonly key: boolean;
  readonly written: string;
  readonly kind: "asset" | "prefab" | "project";
}

/** Project path to project path. */
export type ChangePath = (file: string) => string;

const decoded = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    // Not written by `fontPath`, so it is no path.
    return text;
  }
};

/** What `fontPath` of `@takten/text` writes before the path of another file. */
const FILE_OPTION = /^(?:bold|italic|boldItalic)=/;

/** One file reference slot inside a string value (`""` for the main file, or a font style option like `"italic"`). */
export interface FileSlot {
  readonly slot: string;
  readonly file: string;
}

/**
 * `written` with every file it names passed to `change(file, slot)`. A font can name more files after `#`, each with
 * options of its own, as in `text.ttf#italic=text-italic.ttf`; the region of a texture, which is there too, names none.
 */
export function changeFileSlots(
  { kind, written }: Pick<Reference, "kind" | "written">,
  assetsDir: string,
  change: (file: string, slot: string) => string,
  prefix = "",
): string {
  if (kind === "project") return change(written, prefix);
  if (kind === "prefab") {
    const suffix = prefabFile("").length;
    return change(prefabFile(written), prefix).slice(0, -suffix);
  }
  const folder = assetsDir === "" ? "" : `${assetsDir}/`;
  const one = (asset: string, slot: string) => {
    const to = change(folder + asset, slot);
    return to === folder + asset ? asset : to.slice(folder.length);
  };
  const { file, fragment } = splitReference(written);
  if (fragment === undefined) return one(file, prefix);
  const changed = fragment.split("&").map((option) => {
    if (!FILE_OPTION.test(option)) return option;
    const at = option.indexOf("=") + 1;
    const name = option.slice(0, at - 1);
    const value = decoded(option.slice(at));
    const slot = prefix === "" ? name : `${prefix}.${name}`;
    const to = changeFileSlots({ kind, written: value }, assetsDir, change, slot);
    return to === value
      ? option
      : option.slice(0, at) + to.replace(/[%&#]/g, (c) => encodeURIComponent(c));
  });
  return `${one(file, prefix)}#${changed.join("&")}`;
}

/**
 * `written` with every file it names changed. A font can name more files after `#`, each with options of its own, as in
 * `text.ttf#italic=text-italic.ttf`; the region of a texture, which is there too, names none.
 */
export const changeFiles = (
  reference: Pick<Reference, "kind" | "written">,
  assetsDir: string,
  change: ChangePath,
): string => changeFileSlots(reference, assetsDir, (file) => change(file));

/** The files named at one place, each with its slot. */
export function fileSlots(
  reference: Pick<Reference, "kind" | "written">,
  assetsDir: string,
): readonly FileSlot[] {
  const slots: FileSlot[] = [];
  changeFileSlots(reference, assetsDir, (file, slot) => {
    slots.push({ slot, file });
    return file;
  });
  return slots;
}

function eachPrefabIn(
  doc: SourceDocument,
  visit: (name: "prefab" | "base", prefab: string, path: readonly string[]) => void,
): void {
  const layer = (source: JsonObject, path: readonly string[]) => {
    for (const name of ["prefab", "base"] as const) {
      const prefab = textOf(source, name);
      if (prefab !== undefined) visit(name, prefab, [...path, name]);
    }
    for (const [key, entity] of Object.entries(layerOf(source).added)) {
      layer(entity, [...path, "added", key]);
    }
  };
  layer(doc, []);
  for (const [id, entity] of Object.entries(entitiesOf(doc))) layer(entity, ["entities", id]);
}

/** The path to an entity names its section before every part of its id. */
export const entityAt = (path: readonly string[]): string =>
  path.filter((_, i) => i % 2 === 1).join("/");

/** Every reference in every file, in no particular order. */
export function eachReference(
  { documents, data, registry, kindOf }: Omit<AssetUsers, "assetsDir">,
  visit: (reference: Reference) => void,
): void {
  for (const [file, doc] of documents) {
    eachPrefabIn(doc, (field, written, path) => {
      const entity = entityAt(path.slice(0, -1));
      const use = { file, field, ...(entity !== "" && { entity }) };
      visit({ use, path, key: false, written, kind: "prefab" });
    });
    eachComponentIn(doc, (name, fields, path) => {
      const type = registry.get(name);
      for (const [field, value] of Object.entries(fields)) {
        const fieldType = type?.fields.get(field);
        const item = fieldType?.kind === "list" ? fieldType.item : fieldType;
        if (item?.kind !== "asset" || !isFileKind(item.asset)) continue;
        const values = typeof value === "object" ? Object.entries(value ?? {}) : [[null, value]];
        for (const [id, written] of values as [string | null, unknown][]) {
          if (typeof written !== "string" || written === "") continue;
          visit({
            use: { file, entity: entityAt(path.slice(0, -1)), field: `${name}.${field}` },
            path: [...path, field, ...(id === null ? [] : [id])],
            key: false,
            written,
            kind: "asset",
          });
        }
      }
    });
  }
  for (const [file, content] of data) {
    for (const { path, asset, key = false, projectRelative } of kindOf(file)?.assets?.(content) ??
      []) {
      if (asset === "") continue;
      visit({
        use: { file, field: path.join(".") },
        path,
        key,
        written: asset,
        kind: projectRelative ? "project" : "asset",
      });
    }
  }
}

/** `path` itself, or a file in the folder `path`. */
export const isWithin = (path: string, file: string): boolean =>
  file === path || file.startsWith(`${path}/`);

/** The files that are named at one place, as project paths. */
export function filesAt(
  reference: Pick<Reference, "kind" | "written">,
  assetsDir: string,
): readonly string[] {
  const files: string[] = [];
  changeFiles(reference, assetsDir, (file) => {
    files.push(file);
    return file;
  });
  return files;
}

/** Every file that one of `users` names. */
export function filesNamedIn(users: AssetUsers): ReadonlySet<string> {
  const files = new Set<string>();
  eachReference(users, (reference) => {
    for (const file of filesAt(reference, users.assetsDir)) files.add(file);
  });
  return files;
}

/** Where documents and data files name the file `path`, or any file in the folder `path`. Both are project paths. */
export function assetUses(users: AssetUsers, path: string): AssetUse[] {
  const uses: AssetUse[] = [];
  // Comparing every path in full takes longer than finding them. In a font's options it may be encoded.
  const folder = users.assetsDir === "" ? 0 : users.assetsDir.length + 1;
  const asset = isWithin(users.assetsDir, path) ? path.slice(folder) : path;
  eachReference(users, (reference) => {
    const { kind, written } = reference;
    if (kind === "asset" && !written.includes(asset) && !written.includes("#")) return;
    if (!filesAt(reference, users.assetsDir).some((file) => isWithin(path, file))) return;
    uses.push({ ...reference.use, path: jsonPointer(reference.path) });
  });
  return uses;
}

/** A line that names a file. */
export interface CodeUse {
  readonly file: string;
  /** From 1. */
  readonly line: number;
  /** From 1. */
  readonly column: number;
  readonly text: string;
}

/**
 * Lines of `texts` that name the file `path`, or anything in the folder `path`: code, `takten.json`, and whatever else
 * is not a document. `asset.rename` does not change them. A path that the code puts together is not found, unless it
 * begins with the folder, like `enemies/${name}.png`.
 */
export function codeUses(
  texts: Iterable<{ readonly file: string; readonly text: string }>,
  path: string,
  { assetsDir, isFolder }: Pick<AssetUsers, "assetsDir"> & { readonly isFolder: boolean },
): CodeUse[] {
  const prefab = prefabFile("");
  // Code names prefabs as scenes do.
  const name = path.endsWith(prefab) ? path.slice(0, -prefab.length) : path;
  const names = [name];
  if (assetsDir !== "" && isWithin(assetsDir, path) && path !== assetsDir) {
    names.push(path.slice(assetsDir.length + 1));
  }
  const end = isFolder ? "/" : String.raw`(?![\p{L}\p{N}_/-]|\.[\p{L}\p{N}])`;
  const patterns = names.map((each) => {
    const literal = each.replace(/[\\^$.*+?()[\]{}|/]/g, String.raw`\$&`);
    return new RegExp(String.raw`(?<![\p{L}\p{N}_/.-])(?:\.{1,2}/)*${literal}${end}`, "u");
  });
  const uses: CodeUse[] = [];
  for (const { file, text } of texts) {
    if (!names.some((each) => text.includes(each))) continue;
    text.split("\n").forEach((line, i) => {
      let bestIndex = -1;
      for (const pattern of patterns) {
        const match = pattern.exec(line);
        if (match && (bestIndex < 0 || match.index < bestIndex)) {
          bestIndex = match.index;
        }
      }
      if (bestIndex >= 0) {
        uses.push({ file, line: i + 1, column: bestIndex + 1, text: line.trim() });
      }
    });
  }
  return uses;
}
