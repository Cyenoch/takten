import { requireNativeMap } from "./kinds";
import {
  CommandError,
  defineCommand,
  setFields,
  type DataObject,
  type DataKind,
  type DataRoot,
  type Draft,
  type ProjectView,
} from "@takten/commands";
import { Schema } from "effect";
import type { TilemapDef } from "../map";
import { mapPathOf, remapLayerReferences } from "./layers";

const mapOf = (data: DataRoot | undefined) => data as unknown as TilemapDef | undefined;

export const importSource: NonNullable<DataKind["importSource"]> = (data) => {
  const revision = mapOf(data)?.imported;
  if (!revision) return undefined;
  return { owner: revision.source, commands: ["tilemap.detach", "tilemap.override"] };
};

/** Only layer sorting belongs to the native editor. All other fields are rebuilt on import. */
export const checkMapWrite: NonNullable<DataKind["checkWrite"]> = (
  file,
  before,
  after,
  command,
) => {
  const map = mapOf(before);
  if (!map?.imported || command === "tilemap.override") return;
  const next = mapOf(after);
  const index = map.layers.findIndex((layer, i) => {
    const incoming = next?.layers[i];
    if (!incoming) return true;
    return Object.keys({ ...layer, ...incoming }).some(
      (key) =>
        key !== "zIndex" &&
        key !== "ySort" &&
        layer[key as keyof typeof layer] !== incoming[key as keyof typeof layer],
    );
  });
  if (index < 0 && next?.layers.length === map.layers.length && next.imported === map.imported)
    return;
  requireNativeMap(file, before!, Math.max(0, index));
};

const detach = defineCommand(
  "tilemap.detach",
  "Copies the resolved imported layers to a new native map and switches selected TileLayer references.",
  Schema.Struct({
    file: Schema.String,
    to: Schema.String,
    references: Schema.Array(Schema.Struct({ file: Schema.String, entity: Schema.String })),
  }),
  (draft, { file, to, references }) => {
    const map = mapOf(draft.dataFile(file));
    const path = mapPathOf(to, draft.assetsDir);
    if (
      !map?.imported ||
      !path ||
      draft.kindOf(to)?.suffix !== ".tilemap.json" ||
      path.split("/").some((s) => !s || s === "." || s === "..") ||
      path.includes("\\")
    )
      throw new CommandError({
        code: "INVALID_INPUT",
        message:
          file + " needs an imported source and a native .tilemap.json destination under assets",
      });
    if (draft.data.has(to))
      throw new CommandError({ code: "TARGET_EXISTS", message: to + " already exists" });
    const original = mapPathOf(file, draft.assetsDir);
    for (const ref of references) {
      const tile = draft.resolve(ref.file).entities.get(ref.entity)?.components.TileLayer;
      if (!tile || tile.map !== original)
        throw new CommandError({
          code: "CONFLICT",
          message: ref.file + " " + ref.entity + " does not reference " + file,
        });
    }
    const copies = new Map<string, string>();
    const layers = map.layers.map((layer) => {
      let copy = copies.get(layer.tileset);
      if (!copy) {
        const prefix = draft.assetsDir ? draft.assetsDir + "/" : "";
        const source = prefix + layer.tileset;
        if (draft.kindOf(source)?.suffix !== ".tileset.json" || !draft.data.has(source))
          throw new CommandError({
            code: "CONFLICT",
            message: source + " must be loaded to detach the map and its tile sets",
          });
        const suffix = copies.size ? "-" + (copies.size + 1) : "";
        copy = path.slice(0, -".tilemap.json".length) + suffix + ".tileset.json";
        if (draft.data.has(prefix + copy))
          throw new CommandError({
            code: "TARGET_EXISTS",
            message: prefix + copy + " already exists",
          });
        const { imported: _, ...set } = draft.dataFile(source) as DataObject;
        draft.replaceData(prefix + copy, set);
        copies.set(layer.tileset, copy);
      }
      return { ...layer, tileset: copy };
    });
    draft.replaceData(to, { layers } as unknown as DataRoot);
    for (const ref of references)
      setFields(draft, ref.file, ref.entity, "TileLayer", { map: path });
  },
  { kinds: [".tilemap.json"] },
);

export const detachMap = {
  ...detach,
  restoreReferences(draft: Draft, current: ProjectView, goal: ProjectView, input: unknown) {
    const { file, to } = input as typeof detach.input.Type;
    const before = mapOf(goal.data.get(file))?.imported;
    const incoming = mapOf(draft.data.get(file))?.imported;
    const original = mapPathOf(file, draft.assetsDir);
    if (!before || before === incoming || original === null) return;
    const copy = mapPathOf(to, draft.assetsDir);
    remapLayerReferences(draft, original, (index, doc, entity) => {
      if (
        !current.documents.has(doc) ||
        current.resolve(doc).entities.get(entity)?.components.TileLayer?.map !== copy
      )
        return index;
      const layer =
        goal.documents.has(doc) && goal.resolve(doc).entities.get(entity)?.components.TileLayer;
      if (!layer || layer.map !== original || Number(layer.index ?? 0) !== index)
        throw new CommandError({
          code: "CONFLICT",
          message: doc + " " + entity + " changed its layer after detachment",
        });
      const id = before.ids[index];
      const target =
        incoming && incoming.source === before.source && id ? incoming.ids.indexOf(id) : -1;
      if (target < 0)
        throw new CommandError({
          code: "CONFLICT",
          message: file + " layer " + id + " no longer exists for " + doc + " " + entity,
        });
      return target;
    });
  },
};
