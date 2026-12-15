import { entityDepth, type DataValue } from "@takten/commands";
import { isObject, type JsonValue } from "@takten/scene";
import type { ConflictPlace } from "@takten/session";

import { placeOf } from "./changes";
import type { EditorService, UiState } from "./editor";
import { t } from "./messages";
import { componentName, dataText, fieldName, valueText } from "./values";

const words = t.problems;

/** Of a whole entity or component. What an instance removes from its prefab is written down as `true`. */
function presence(path: ConflictPlace["path"], value: DataValue | undefined): string {
  const isRemoval = path[entityDepth(path) - 2] === "removed";
  return (isRemoval ? value === true : value === undefined) ? words.removed : words.exists;
}

/** Of an entity that both sides have, but not as an instance of the same prefab. */
const kindText = (value: DataValue | undefined) =>
  isObject(value) && typeof value.prefab === "string"
    ? t.entities.instance(value.prefab.replace(/^.*\//, ""))
    : words.noInstance;

/** Of something in an instance that both sides keep: one has added its own, and the other one has that of the prefab. */
function ownerText(value: DataValue | undefined, isEntity: boolean): string {
  const added = isObject(value) ? value.added : undefined;
  if (added === undefined) return words.fromPrefab;
  return isEntity ? kindText(added) : words.exists;
}

/** Lists are only told apart by what is in them. */
const itemsText = (value: object) =>
  Object.values(value)
    .map((item) => (typeof item === "object" ? JSON.stringify(item) : String(item)))
    .join(", ");

const none = (value: DataValue | undefined) =>
  value === undefined ? t.components.noAsset : String(value);

export interface PlaceText {
  readonly title: string;
  /** The values of both sides. */
  readonly editor: string;
  readonly disk: string;
  /** What to select to see it; null if it is not there now. */
  readonly entity: string | null;
  readonly focus: UiState["focus"];
}

function describeData(
  editor: EditorService,
  file: string,
  { path, editor: mine, disk }: ConflictPlace,
) {
  const kind = editor.extensions.state.dataFiles.find(({ suffix }) => file.endsWith(suffix));
  const name = kind?.valueName?.(path, mine, disk);
  const text = (value: DataValue | undefined) => {
    if (value === undefined) return t.components.noAsset;
    if (typeof value === "object" && value !== null) return itemsText(value);
    return name ? dataText(name, value) : String(value);
  };
  const title = name?.title ?? path.join(" · ");
  return { title, editor: text(mine), disk: text(disk) };
}

/** One value that both the editor and the disk have changed, as people read it. */
export function describePlace(
  editor: EditorService,
  file: string,
  place: ConflictPlace,
): PlaceText {
  const { path, editor: mine, disk } = place;
  const { registry } = editor;
  if (editor.connection.state.data.has(file)) {
    return { ...describeData(editor, file, place), entity: null, focus: null };
  }
  const { entity: id, component, field } = placeOf(path);
  const name = editor.nameOf(file, id);
  const { entities, instances } = editor.sourceDocument(file);
  const entity = entities.has(id) ? id : (instances.get(id) ?? null);
  const both = (text: (value: DataValue | undefined) => string) => ({
    editor: text(mine),
    disk: text(disk),
  });
  const [last = ""] = path.slice(-1);
  if (Object.hasOwn(words.keys, last) && field === undefined) {
    const title = [name, words.keys[last]].filter(Boolean).join(" · ");
    return { title, ...both(none), entity, focus: null };
  }
  const isOther = isObject(mine) && isObject(disk);
  const isOfPrefab = path[entityDepth(path) - 2] === "removed";
  const present = (value: DataValue | undefined) =>
    isOther && isOfPrefab ? ownerText(value, component === undefined) : presence(path, value);
  if (component === undefined) {
    const isKind = isOther && !isOfPrefab;
    return { title: name, ...both(isKind ? kindText : present), entity, focus: null };
  }
  const type = registry.get(component);
  const title = [name, componentName(registry, component)];
  if (field === undefined || !type) {
    return { title: title.join(" · "), ...both(present), entity, focus: { component } };
  }
  const isOverride = path.includes("overrides");
  const fallback = isOverride ? undefined : type.fields.get(field)?.default;
  return {
    title: [...title, fieldName(registry, component, field)].join(" · "),
    ...both((value) => {
      const shown = (value ?? fallback) as JsonValue | undefined;
      if (shown === undefined) return words.fromPrefab;
      return isObject(shown) ? itemsText(shown) : valueText(type, field, shown);
    }),
    entity,
    focus: { component, field },
  };
}
