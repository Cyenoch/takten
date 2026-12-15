import {
  fixedArrayEntries,
  isObject,
  own,
  type ComponentType,
  type JsonValue,
} from "@takten/scene";
import * as stylex from "@stylexjs/stylex";

import { FieldRow, IconButton } from "../../ui";
import { color, radius, space } from "../../ui/tokens.stylex";
import { countedLength, withCounts, withoutItems } from "../componentFields";
import { fieldLines, partOf } from "../fieldLines";
import { Field, FieldPair, type FieldBinding } from "../fields";
import { useDocument, useEditor } from "../hooks";
import { t, titleText } from "../messages";
import { useStore } from "../store";
import { fieldValue } from "../values";
import type { EditView } from "./editView";
import { useDragHud } from "./hud";
import type { FieldTag } from "./types";

const styles = stylex.create({
  box: {
    position: "absolute",
    top: 0,
    left: 0,
    padding: space.m,
    borderRadius: radius.panel,
    backgroundColor: color.raised,
    boxShadow: color.shadow,
  },
  /** The pointer is on its way somewhere else. */
  dragging: { pointerEvents: "none" },
});

/** What a handle changes, beside it. */
export function Values({ view }: { readonly view: EditView }) {
  const { shown, dragging } = useStore(view.values, (state) => state);
  const dragHud = useDragHud(view);
  if (!shown || (dragging && dragHud !== null)) return null;
  return (
    <div
      ref={(box) => {
        view.valuesBox = box;
        return () => void (view.valuesBox = null);
      }}
      {...stylex.props(styles.box, dragging && styles.dragging)}
      onKeyDown={(event) => {
        if (event.key === "Escape") view.showValues(null);
        if (event.key === "Enter") view.focus();
      }}
    >
      {"content" in shown ? <shown.content /> : <FieldValues view={view} shown={shown} />}
    </div>
  );
}

type ShownFields = FieldTag & { readonly entity: string };

function FieldValues({ view, shown }: { readonly view: EditView; readonly shown: ShownFields }) {
  const editor = useEditor();
  const open = useDocument();
  useStore(editor.pose, (state) => state.values.get(shown.entity));
  if (open.kind !== "ok") return null;
  const type = editor.registry.get(shown.component);
  const values = own(open.resolved.entities.get(shown.entity)?.components ?? {}, shown.component);
  if (!type || !values) return null;
  return (
    <FieldRow
      alone={shown.items || shown.fields.length > 1 ? "two" : "one"}
      tools={
        shown.items &&
        shown.removable && (
          <IconButton
            small
            icon="close"
            label={t.viewport.removePoint}
            onClick={() => {
              const { entity, component, fields, items = [] } = shown;
              const [field] = fields;
              const fieldType = type.fields.get(field);
              if (fieldType?.kind !== "list") return;
              const length = countedLength(type, field, (name) => fieldValue(type, values, name));
              const list = withoutItems(fieldType, own(values, field) ?? {}, items, length);
              const input = { file: open.file, entity, component };
              view.showValues(null);
              void editor.run("component.set", {
                ...input,
                fields: withCounts(type, { [field]: list }),
              });
            }}
          />
        )
      }
    >
      <Line type={type} values={values} shown={shown} file={open.file} />
    </FieldRow>
  );
}

function Line({
  type,
  values,
  shown: { entity, component, fields, items },
  file,
}: {
  readonly type: ComponentType;
  readonly values: Readonly<Record<string, JsonValue>>;
  readonly shown: ShownFields;
  readonly file: string;
}) {
  const editor = useEditor();
  const [field, second] = fields;
  const whole = fieldLines(type).find((l) => l.fields.includes(field));
  const line = whole && partOf(type, whole, (name) => fields.some((f) => f === name));
  const fieldType = type.fields.get(field);
  if (!line || !fieldType) throw new Error(`[editor] ${component}.${field} is not shown anywhere`);
  const valueOf = (name: string) => fieldValue(type, values, name);
  const binding = (
    name: string,
    label: string,
    value: JsonValue,
    valueWith: (next: JsonValue) => JsonValue,
  ): FieldBinding => {
    const commands = (next: JsonValue) => [
      {
        name: "component.set",
        input: {
          file,
          entity,
          component,
          fields: withCounts(type, { [name]: valueWith(next) }),
        },
      },
    ];
    return {
      label,
      titles: type.labels.get(name)?.enumTitles,
      value,
      readOnly: false,
      set: (next) => void editor.runAll("component.set", commands(next)),
      drag: () => {
        const drag = editor.drag("component.set");
        return {
          update: (next) => drag.update(commands(next)),
          commit: () => void editor.commit(drag),
          bail: () => void editor.attempt(drag.bail()),
        };
      },
    };
  };
  const { unit } = line;
  // Several components can have a radius, but everything has only one position.
  const label =
    component === "Transform2D" ? line.label : `${titleText(type.title, component)} ${line.label}`;
  if (items && fieldType.kind === "list") {
    const list = valueOf(field);
    if (!isObject(list)) return null;
    const slots = fixedArrayEntries(fieldType, list, countedLength(type, field, valueOf));
    if (typeof slots === "string") return null;
    const entries = Object.fromEntries(slots);
    return (
      <FieldPair
        field={{ label, unit }}
        axes={["X", "Y"]}
        parts={items.map((id, axis) => ({
          type: fieldType.item,
          field: binding(
            field,
            `${label} ${"XY"[axis]}`,
            own(entries, id) ?? fieldType.item.default,
            (next) => ({
              ...entries,
              [id]: next,
            }),
          ),
        }))}
      />
    );
  }
  const single = (name: string, title: string) =>
    binding(name, title, valueOf(name), (next) => next);
  if (second !== undefined && line.axes) {
    const { axes } = line;
    return (
      <FieldPair
        field={{ label, unit }}
        axes={axes}
        parts={fields.map((name) => {
          const ownTitle = titleText(type.labels.get(name)?.title, name);
          return {
            type: type.fields.get(name) ?? fieldType,
            field: single(
              name,
              component === "Transform2D"
                ? ownTitle
                : `${titleText(type.title, component)} ${ownTitle}`,
            ),
          };
        })}
      />
    );
  }
  return <Field type={fieldType} field={{ ...single(field, label), unit }} />;
}
