import { isFileKind, type DataRoot, type DataSet } from "@takten/commands";
import { documentKind, prefabFile, type FieldType, type JsonObject } from "@takten/scene";
import type { DuplicateRegistrationError } from "@takten/tools-host/plugins";
import { Effect, type Scope } from "effect";
import type { ComponentType as ReactComponent } from "react";

import type { IconSource } from "../../ui";
import type { NewEntity } from "../createEntity";
import type { EditorRegistrationError, EditorService } from "../editor";
import { t } from "../messages";

/** The content a new file begins with. */
export interface Template {
  readonly title: string;
  readonly document: JsonObject;
}

/** Everything the editor knows about one kind of file of the project. */
export interface FileKind {
  /** How its files end, with the first dot, e.g. `.tileset.json`; a pattern if there are several ways. */
  readonly files: string | RegExp;
  /** Optional exact predicate (e.g. restricting `.csv` / `.messages` to `ContentMeta` managed paths). */
  matches?(file: string, editor: EditorService): boolean;
  /** What fields that name such a file call it, e.g. `texture`. */
  readonly asset?: string;
  readonly title: string;
  readonly icon: IconSource;
  /** The file itself can be shown as a picture. */
  readonly isPicture?: true;
  /** Shown in the place of the viewport while such a file is open. */
  readonly view?: ReactComponent<{ readonly file: string }>;
  readonly create?: {
    /** File of the project without its ending. A number is added if it is taken. */
    readonly path: string;
    /** Each is a command of the palette and an entry of fields. */
    readonly templates?: readonly Template[];
    /** For files that need some answers first. It also opens what it made. */
    readonly form?: ReactComponent<{ close(): void }>;
  };
  /**
   * What it becomes on the canvas. `path` is the name that components use, or that of the file outside the assets
   * folder. It cannot be put there while the project has no preset of that name.
   */
  place?(path: string, data: DataRoot | undefined): readonly NewEntity[];
  /** Check a derived asset in the same session snapshot used for placement. */
  validatePlacement?(file: string, revision: string): Promise<void>;
}

export const isOfKind = (kind: FileKind, file: string, editor?: EditorService): boolean => {
  const suffixMatches =
    typeof kind.files === "string" ? file.endsWith(kind.files) : kind.files.test(file);
  if (!suffixMatches) return false;
  return kind.matches && editor ? kind.matches(file, editor) : true;
};

/** True when `asset` names a registered picture kind (textures, sprites, images). */
export const isPictureAsset = (fileKinds: readonly FileKind[], asset: string): boolean =>
  fileKinds.some((knownKind) => knownKind.asset === asset && knownKind.isPicture === true);

/** True when `type` is a file-backed picture asset field (eligible for stacked preview rows). */
export const isPictureFieldType = (
  fileKinds: readonly FileKind[],
  type: Pick<FieldType, "kind"> & { readonly asset?: string },
): boolean =>
  type.kind === "asset" &&
  typeof type.asset === "string" &&
  isFileKind(type.asset) &&
  isPictureAsset(fileKinds, type.asset);

/** The path without the ending that says what it is. */
export const withoutEnding = ({ files }: FileKind, file: string): string =>
  typeof files === "string" ? file.slice(0, -files.length) : file.replace(files, "");

const known = new WeakMap<
  EditorService,
  {
    readonly assets: readonly string[];
    readonly data: DataSet;
    readonly names: ReadonlySet<string>;
  }
>();

/** Every file of the assets folder by the name that components use, also what is not saved yet. */
export function assetNames(editor: EditorService): ReadonlySet<string> {
  const { assets, data } = editor.connection.state;
  const last = known.get(editor);
  if (last?.assets === assets && last.data === data) return last.names;
  const unsaved = [...data.keys()].flatMap((file) => editor.assetPathOf(file) ?? []);
  const next = new Set([...assets, ...unsaved].sort());
  // The files change with every stroke of a brush, their names do not.
  const isSame = last && last.names.size === next.size && [...next].every((n) => last.names.has(n));
  const names = isSame ? last.names : next;
  known.set(editor, { assets, data, names });
  return names;
}

/** Those that a field with the hint `asset` can name. Of a kind that nobody knows, every file could be one. */
export function assetsOfKind(editor: EditorService, asset: string): readonly string[] {
  if (asset === "prefab") {
    return [...editor.connection.state.documents.keys()]
      .filter((file) => documentKind(file) === "prefab")
      .sort();
  }
  const kinds = editor.extensions.state.fileKinds.filter((known) => known.asset === asset);
  const names = [...assetNames(editor)];
  return kinds.length
    ? names.filter((name) => kinds.some((kind) => isOfKind(kind, name, editor)))
    : names;
}

const GRADIENT = { path: "M2.5 4h11v8h-11zM6 4v8M9 4v8M11.5 4v8" };

/** Files of the engine that have no tools of their own. */
export function engineKinds(
  editor: EditorService,
  owner = "editor-documents",
): Effect.Effect<void, DuplicateRegistrationError | EditorRegistrationError, Scope.Scope> {
  const { files } = t;
  const kinds: readonly FileKind[] = [
    {
      files: ".scene",
      title: t.app.scenes,
      icon: "scene",
      create: {
        path: "scenes/scene",
        templates: [{ title: files.empty, document: { entities: {} } }],
      },
    },
    {
      files: prefabFile(""),
      title: t.app.prefabs,
      icon: "prefab",
      create: {
        path: "prefabs/prefab",
        templates: [{ title: files.empty, document: { root: "root", entities: { root: {} } } }],
      },
      place: (file) => [{ prefab: file.slice(0, -prefabFile("").length) }],
    },
    {
      files: /\.(?:png|jpe?g|webp|avif|gif|svg)$/i,
      asset: "texture",
      title: files.texture,
      icon: "sprite",
      isPicture: true,
      place: (texture) => [{ preset: "sprite/sprite", components: { Sprite: { texture } } }],
    },
    {
      files: /\.(?:mp3|ogg|wav|m4a|aac)$/i,
      asset: "sound",
      title: files.sound,
      icon: "audioSource",
      place: (sound) => [{ preset: "audio/source", components: { AudioSource2D: { sound } } }],
    },
    { files: /\.(?:ttf|otf|woff2?|fnt)$/i, asset: "font", title: files.font, icon: "text" },
    { files: ".curve.json", asset: "curve", title: files.curve, icon: "line" },
    { files: ".gradient.json", asset: "gradient", title: files.gradient, icon: GRADIENT },
    { files: ".shader.json", asset: "shader", title: files.shader, icon: "settings" },
    { files: ".shape.json", asset: "shape", title: files.shape, icon: "polygon" },
    {
      files: /\.glb$/i,
      asset: "model3d",
      title: "3D Model",
      icon: "mesh",
      place: (source) => [{ preset: "graphics3d/model", components: { Model3D: { source } } }],
    },
    { files: ".mesh.json", asset: "mesh", title: files.mesh, icon: "mesh" },
    { files: ".tree.json", asset: "behaviorTree", title: files.behaviorTree, icon: "aiAgent" },
  ];
  return Effect.forEach(kinds, (kind) => editor.fileKind(kind, owner), { discard: true });
}
