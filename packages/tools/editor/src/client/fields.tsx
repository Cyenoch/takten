import { utf8ByteLength } from "@takten/ecs";
import { isFileKind, type CommandCall, type DataRoot } from "@takten/commands";
import {
  compareKeys,
  fixedArrayEntries,
  fixedArrayIndex,
  isObject,
  type FieldType,
  type JsonObject,
  type JsonValue,
  type ScalarFieldType,
} from "@takten/scene";
import * as stylex from "@stylexjs/stylex";
import { useState, type DragEvent, type ReactNode } from "react";

import { withoutItems } from "./componentFields";

import {
  AxisField,
  Checkbox,
  CheckboxRow,
  Choice,
  ColorInput,
  FieldButton,
  FieldLabel,
  FieldList,
  FieldRow,
  IconButton,
  NumberField,
  Pair,
  PictureFieldButton,
  Popover,
  ReadOnlyPicture,
  ReadOnlyValue,
  shared,
  TextArea,
  TextInput,
  useDraft,
  type Drag,
  type PickerItem,
} from "../ui";
import { color, radius, size, space } from "../ui/tokens.stylex";
import { useFileDrop } from "./assets/drag";
import { newFile } from "./assets/files";
import { assetsOfKind, isPictureAsset, isPictureFieldType } from "./assets/kinds";
import type { ItemName } from "./editor";
import { useDocument, useEditor, useExtensions, useSession } from "./hooks";
import { useImageSize } from "./imageSize";
import { t } from "./messages";
import { panelsUxText } from "./messages/panelsUx";
import { editorDragId, readEntityDrag } from "./tree";
import { flagsText, numberText, valueName, type ValueTitles } from "./values";

const styles = stylex.create({
  count: {
    display: "flex",
    alignItems: "center",
    // In one column with the values in the fields.
    paddingInlineStart: space.m,
    color: color.muted,
  },
  items: {
    gridColumn: "1 / -1",
    paddingBlock: size.field,
  },
  file: {
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    minWidth: 0,
    borderRadius: radius.control,
  },
  pictureWrap: {
    gridColumn: "1 / -1",
    width: "100%",
  },
  fileControl: { flex: "1 1 0", minWidth: 0 },
  over: { outline: `2px solid ${color.accent}`, outlineOffset: -2 },
  flags: { display: "grid", maxHeight: 300, paddingInline: space.xl, paddingBlock: space.m },
});

/** The value of one field, possibly of several entities at once. */
export interface FieldBinding {
  readonly label: string;
  readonly assetIssue?: (data: DataRoot | undefined) => string | undefined;
  /** Its names in code, for the tooltip. */
  readonly hint?: string;
  readonly unit?: string | null;
  /** Of an enum or mask. */
  readonly titles?: ValueTitles | undefined;
  /** Undefined when the entities have different values. */
  readonly value: JsonValue | undefined;
  readonly readOnly: boolean;
  /** It differs from the prefab. */
  readonly changed?: boolean;
  /** One undo step. */
  set(value: JsonValue): void;
  /** Also runs the command that makes the file it names, in the same step. Without it, the field offers no new files. */
  setNew?(value: string, file: CommandCall): void;
  /** Starts a change that is one undo step however many values it goes through. */
  drag(): Drag<JsonValue>;
  /** Resets this field to its inherited/schema default across the active selection. */
  reset?(): void;
}

type ChoiceBinding = Pick<FieldBinding, "label" | "titles" | "value" | "readOnly" | "set">;

type NumberType = Extract<ScalarFieldType, { kind: "number" | "integer" }>;

const isNumber = (type: ScalarFieldType): type is NumberType =>
  type.kind === "number" || type.kind === "integer";

/** In the unit the field is stored in. */
function stepOf(type: NumberType): number {
  if (type.step !== undefined) return type.step;
  if (type.angle) return Math.PI / 180;
  if (type.kind === "integer") return 1;
  // Without limits it is usually a distance, where 0.1 is too little to see, unless it is a factor.
  if (type.max - type.min > 100) return type.default === 1 ? 0.05 : 1;
  return 0.1;
}

const switchText = (value: JsonValue | undefined) =>
  value === undefined ? t.components.mixed : value === true ? t.components.on : t.components.off;

/** What shows that the entities have different values. */
const mixedText = ({ value }: Pick<FieldBinding, "value">) =>
  value === undefined ? t.components.mixed : undefined;

/** A mask: the names that are in it, separated by spaces. */
function FlagsField({
  names,
  field,
}: {
  readonly names: readonly string[];
  readonly field: FieldBinding;
}) {
  const on = typeof field.value === "string" ? field.value.split(" ").filter(Boolean) : undefined;
  const summary = flagsText(names, field.titles, on ?? []);
  const toggle = (name: string, add: boolean) =>
    field.set(
      [...(on ?? []).filter((n) => n !== name), ...(add ? [name] : [])].sort(compareKeys).join(" "),
    );
  const shown = mixedText(field) ?? summary;
  if (field.readOnly) return <ReadOnlyValue label={field.label}>{shown}</ReadOnlyValue>;
  return (
    <Popover label={field.label} trigger={<FieldButton label={field.label} shown={shown} />}>
      {() => (
        <div {...stylex.props(styles.flags)}>
          {/* Names the project no longer has can still be taken out. */}
          {[...new Set([...names, ...(on ?? [])])].map((name) => (
            <CheckboxRow
              key={name}
              label={valueName(field.titles, name)}
              checked={on?.includes(name) ?? false}
              onChange={(checked) => toggle(name, checked)}
            />
          ))}
        </div>
      )}
    </Popover>
  );
}

export function ChoiceField({
  field,
  items,
  isPath = false,
  groupByFolder = false,
  scrollMemoryKey,
  defaultViewMode,
  pictureOf,
  isPictureCard = false,
  pictureMeta,
  none,
  more = [],
  onMore,
}: {
  readonly field: ChoiceBinding;
  readonly items: readonly string[];
  /** The kind of a data file is clear from the field, so it is not shown. */
  readonly isPath?: boolean;
  readonly groupByFolder?: boolean;
  readonly scrollMemoryKey?: string;
  readonly defaultViewMode?: "list" | "grid";
  /** The address of a picture of an item. */
  readonly pictureOf?: (id: string) => string;
  readonly isPictureCard?: boolean;
  readonly pictureMeta?: string | undefined;
  /** The row that clears the field and the value it stands for. */
  readonly none?: { readonly title: string; readonly value: JsonValue };
  /** Entries that are no values. */
  readonly more?: readonly PickerItem[];
  onMore?(id: string): void;
}) {
  const { value } = field;
  const isNone = none !== undefined && value === none.value;
  const name = mixedText(field) ?? (isNone ? none.title : valueName(field.titles, String(value)));
  const shownPath = isPath ? name.replace(/\.(?:\w+\.json|scene|prefab|messages)$/, "") : name;
  const shown = (() => {
    if (!isPath || value === undefined || isNone) return shownPath;
    const slash = shownPath.lastIndexOf("/");
    return slash >= 0 ? shownPath.slice(slash + 1) : shownPath;
  })();
  const currentPicture =
    pictureOf && value !== undefined && !isNone && typeof value === "string" && value !== ""
      ? pictureOf(value)
      : undefined;
  const pictureLeaf = (() => {
    if (!isPictureCard) return shown;
    if (value === undefined) return t.components.mixed;
    if (isNone) return none.title;
    const raw = typeof value === "string" ? value : shown;
    const slash = raw.lastIndexOf("/");
    return slash >= 0 ? raw.slice(slash + 1) : raw;
  })();
  const cardMeta = !isPictureCard
    ? undefined
    : value === undefined
      ? panelsUxText.inspector.mixedAssetHint
      : isNone
        ? field.readOnly
          ? undefined
          : panelsUxText.inspector.pickOrDropImage
        : pictureMeta;
  if (field.readOnly) {
    if (isPictureCard) {
      return (
        <ReadOnlyPicture
          label={field.label}
          title={name}
          picture={currentPicture}
          meta={cardMeta}
          muted={isNone || value === undefined}
        >
          {pictureLeaf}
        </ReadOnlyPicture>
      );
    }
    return (
      <ReadOnlyValue label={field.label} title={name} picture={currentPicture} isPath={isPath}>
        {shown}
      </ReadOnlyValue>
    );
  }
  const trigger = isPictureCard ? (
    <PictureFieldButton
      label={field.label}
      shown={pictureLeaf}
      title={name}
      picture={currentPicture}
      meta={cardMeta}
      muted={isNone || value === undefined}
    />
  ) : undefined;
  return (
    <Choice
      label={field.label}
      shown={shown}
      title={name}
      picture={currentPicture}
      isPath={isPath}
      muted={isNone || value === undefined}
      trigger={trigger}
      scrollMemoryKey={scrollMemoryKey}
      defaultViewMode={defaultViewMode}
      items={[
        ...(none ? [{ id: "", title: none.title }] : []),
        ...items.map((id) => {
          const slash = id.lastIndexOf("/");
          const folder = slash > 0 ? id.slice(0, slash) : t.assets.project;
          const leaf = slash >= 0 ? id.slice(slash + 1) : id;
          return {
            id,
            title: groupByFolder ? leaf : valueName(field.titles, id),
            keywords: id,
            ...(groupByFolder && { group: folder }),
            ...(pictureOf && { picture: pictureOf(id) }),
          };
        }),
        ...more,
      ]}
      empty={t.entities.noMatch}
      current={isNone ? "" : String(value)}
      onPick={(id) => {
        if (more.some((entry) => entry.id === id)) onMore?.(id);
        else field.set(id === "" && none ? none.value : id);
      }}
    />
  );
}

/** Chooses a file that a field with the hint `asset` can name, makes a new one, or takes one that is dropped. */
export function AssetField({
  asset,
  field,
  files,
  none = t.components.noAsset,
}: {
  readonly asset: string;
  readonly field: ChoiceBinding & Pick<FieldBinding, "setNew" | "assetIssue">;
  /** By default every one of the kind. */
  readonly files?: readonly string[];
  /** The row that clears the field; null if there has to be a file. */
  readonly none?: string | null;
}) {
  const editor = useEditor();
  useSession((state) => state.assets);
  useSession((state) => state.data);
  const fileKinds = useExtensions((state) => state.fileKinds);
  const kind = fileKinds.find((known) => known.asset === asset);
  const isPicture = isPictureAsset(fileKinds, asset);
  const picturePath = isPicture && typeof field.value === "string" ? field.value : "";
  const imageDims = useImageSize(picturePath);
  const pictureMeta = (() => {
    if (!isPicture || picturePath === "") return undefined;
    const slash = picturePath.lastIndexOf("/");
    const folder = slash > 0 ? picturePath.slice(0, slash) : "";
    const dot = picturePath.lastIndexOf(".");
    const ext = dot >= 0 ? picturePath.slice(dot + 1).toUpperCase() : "";
    const dims = imageDims ? `${imageDims.width} × ${imageDims.height}` : "";
    return [dims, folder].filter(Boolean).join(" · ") || ext;
  })();
  const choices = files ?? assetsOfKind(editor, asset);
  const { assetIssue } = field;
  const items = assetIssue
    ? choices.filter(
        (name) => !assetIssue(editor.connection.state.data.get(editor.assetFileOf(name))),
      )
    : choices;
  const pathOf = ([file, ...others]: readonly string[]) =>
    (file !== undefined && others.length === 0 && editor.assetPathOf(file)) || "";
  const { isOver, handlers } = useFileDrop(
    (dropped) => !field.readOnly && items.includes(pathOf(dropped)),
    (dropped) => field.set(pathOf(dropped)),
  );
  const { setNew } = field;
  const available = (setNew && !field.readOnly && kind?.create?.templates) || [];
  const templates = assetIssue
    ? available.filter((template) => !assetIssue(template.document))
    : available;
  const canClear =
    none !== null && !field.readOnly && typeof field.value === "string" && field.value !== "";
  return (
    <div
      {...stylex.props(styles.file, isPicture && styles.pictureWrap, isOver && styles.over)}
      {...handlers}
    >
      <div {...stylex.props(styles.fileControl)}>
        <ChoiceField
          field={field}
          items={items}
          isPath
          groupByFolder
          isPictureCard={isPicture}
          pictureMeta={pictureMeta}
          scrollMemoryKey={`asset:${asset}`}
          {...(none !== null && { none: { title: none, value: "" } })}
          {...(isPicture && { pictureOf: (path: string) => editor.assetUrl(path) })}
          more={templates.map(({ title }) => ({
            id: `new:${title}`,
            title: templates.length > 1 ? `${t.files.new}: ${title}` : t.files.new,
            icon: "plus",
          }))}
          onMore={(id) => {
            const template = templates.find(({ title }) => id === `new:${title}`);
            if (!kind || !template) return;
            const { file, command } = newFile(editor, kind, template);
            setNew?.(editor.assetPathOf(file) as string, command);
          }}
        />
      </div>
      {canClear && (
        <IconButton
          small
          icon="close"
          label={t.components.clearAsset}
          onClick={() => field.set("")}
        />
      )}
    </div>
  );
}

/** A name that stands for something inside of a file, e.g. a part of an animated figure. */
function NameField({ field }: { readonly field: FieldBinding }) {
  const { label, value, readOnly } = field;
  const { input } = useDraft(typeof value === "string" ? value : "", (text) => field.set(text));
  return <TextInput {...input} label={label} placeholder={mixedText(field)} readOnly={readOnly} />;
}

/** Single-line inline short string backed by an ECS `shortString` field with UTF-8 byte validation. */
function ShortStringField({
  field,
  maxBytes,
}: {
  readonly field: FieldBinding;
  readonly maxBytes: number;
}) {
  const { label, value, readOnly } = field;
  const shown = typeof value === "string" ? value : "";
  const { text, discard, input } = useDraft(shown, (next) => {
    if (utf8ByteLength(next) <= maxBytes) field.set(next);
  });
  const draft = text ?? shown;
  const bytes = utf8ByteLength(draft);
  const overLimit = bytes > maxBytes;
  return (
    <TextInput
      value={draft}
      label={label}
      placeholder={mixedText(field)}
      readOnly={readOnly}
      invalid={overLimit}
      title={overLimit ? `Exceeds ${maxBytes} UTF-8 bytes (${bytes}/${maxBytes})` : undefined}
      onChange={input.onChange}
      onBlur={() => {
        if (overLimit) discard();
        else input.onBlur();
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" && overLimit) {
          event.preventDefault();
          return;
        }
        input.onKeyDown(event);
      }}
    />
  );
}

function EntityField({ field }: { readonly field: FieldBinding }) {
  const editor = useEditor();
  const open = useDocument();
  const [isOver, setOver] = useState(false);
  const items = open.kind === "ok" ? [...open.resolved.entities.keys()] : [];
  const none = { title: t.components.noEntity, value: null };
  const resolveDraggedId = (rawId: string | undefined): string | null => {
    if (rawId === undefined || open.kind !== "ok") return null;
    const candidate = open.resolved.instances.get(rawId) ?? rawId;
    return items.includes(candidate) ? candidate : null;
  };
  const draggedEntityFromEvent = (event: DragEvent): string | null => {
    if (field.readOnly || open.kind !== "ok") return null;
    const ids = readEntityDrag(event, { editorId: editorDragId(editor), file: open.file });
    if (!ids) return null;
    return resolveDraggedId(ids[0]);
  };
  const canClear = !field.readOnly && typeof field.value === "string" && field.value !== "";
  return (
    <div
      data-entity-field=""
      {...stylex.props(styles.file, isOver && styles.over)}
      onDragOver={(event: DragEvent) => {
        if (draggedEntityFromEvent(event) === null) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = "link";
        setOver(true);
      }}
      onDragLeave={({ currentTarget, relatedTarget }) => {
        if (!currentTarget.contains(relatedTarget as Node | null)) setOver(false);
      }}
      onDrop={(event: DragEvent) => {
        setOver(false);
        const targetId = draggedEntityFromEvent(event);
        if (targetId === null) return;
        event.preventDefault();
        event.stopPropagation();
        field.set(targetId);
      }}
    >
      <div {...stylex.props(styles.fileControl)}>
        <ChoiceField field={field} items={items} isPath none={none} />
      </div>
      {canClear && (
        <IconButton
          small
          icon="close"
          label={panelsUxText.inspector.clearEntity}
          onClick={() => field.set(null)}
        />
      )}
    </div>
  );
}

/** Every kind but numbers, whose label can be dragged. */
function control(type: Exclude<ScalarFieldType, NumberType>, field: FieldBinding): ReactNode {
  const { label, value, readOnly } = field;
  switch (type.kind) {
    case "boolean":
      if (readOnly) return <ReadOnlyValue label={label}>{switchText(value)}</ReadOnlyValue>;
      return (
        <Checkbox
          label={label}
          checked={value === undefined ? undefined : value === true}
          onChange={(checked) => field.set(checked)}
        />
      );
    case "enum":
      return <ChoiceField field={field} items={Object.keys(type.values)} />;
    case "asset":
      if (isFileKind(type.asset)) return <AssetField asset={type.asset} field={field} />;
      if (type.asset === "string") {
        return type.maxBytes !== undefined ? (
          <ShortStringField field={field} maxBytes={type.maxBytes} />
        ) : (
          <TextArea
            label={label}
            value={typeof value === "string" ? value : ""}
            placeholder={mixedText(field)}
            readOnly={readOnly}
            onCommit={(text) => field.set(text)}
          />
        );
      }
      return <NameField field={field} />;
    case "flags":
      return <FlagsField names={Object.keys(type.values)} field={field} />;
    case "entity":
      return <EntityField field={field} />;
    case "color":
      return (
        <ColorInput
          label={label}
          {...(type.alpha && { alphaLabel: t.components.alpha(label) })}
          value={typeof value === "string" ? value : undefined}
          placeholder={mixedText(field)}
          readOnly={readOnly}
          onChange={(next) => field.set(next)}
          onDrag={() => field.drag()}
        />
      );
  }
}

const unitOf = (type: FieldType | undefined) =>
  type?.kind === "number" && type.angle ? "°" : undefined;

const numberProps = (type: NumberType, field: FieldBinding) => ({
  label: field.label,
  value: typeof field.value === "number" ? field.value : undefined,
  min: type.min,
  max: type.max,
  step: stepOf(type),
  integer: type.kind === "integer",
  // Angles are stored in radians.
  ...(type.angle && { scale: 180 / Math.PI, unit: "°" }),
  placeholder: mixedText(field),
  readOnly: field.readOnly,
  onChange: (next: number) => field.set(next),
  onDrag: () => field.drag(),
  ...(field.reset && { onReset: field.reset }),
});

function Scalar({ type, field }: { readonly type: ScalarFieldType; readonly field: FieldBinding }) {
  const { label, hint, unit, changed } = field;
  if (isNumber(type)) {
    return (
      <NumberField
        {...(typeof unit === "string" && { unit })}
        unitPlacement="input"
        {...numberProps(type, field)}
        hint={hint}
        changed={changed}
      />
    );
  }
  return (
    <>
      <FieldLabel hint={hint} changed={changed}>
        {label}
      </FieldLabel>
      {control(type, field)}
    </>
  );
}

/** Two numbers or switches on one line. `field` has what they share. */
export function FieldPair({
  field: { label, hint, unit, changed },
  axes,
  parts,
}: {
  readonly field: Pick<FieldBinding, "label" | "hint" | "unit" | "changed">;
  readonly axes: readonly [string, string];
  readonly parts: readonly { readonly type: FieldType; readonly field: FieldBinding }[];
}) {
  return (
    <>
      <FieldLabel hint={hint} unit={unit ?? unitOf(parts[0]?.type)} changed={changed}>
        {label}
      </FieldLabel>
      <Pair>
        {parts.map(({ type, field }, index) => {
          const axis = axes[index] as string;
          if (type.kind === "boolean") {
            if (field.readOnly) {
              return (
                <ReadOnlyValue key={axis} label={field.label}>
                  {`${axis} ${switchText(field.value)}`}
                </ReadOnlyValue>
              );
            }
            return (
              <CheckboxRow
                key={axis}
                label={axis}
                name={field.label}
                checked={field.value === undefined ? undefined : field.value === true}
                onChange={(checked) => field.set(checked)}
              />
            );
          }
          if (type.kind !== "number" && type.kind !== "integer") return null;
          return <AxisField key={axis} axis={axis} {...numberProps(type, field)} />;
        })}
      </Pair>
    </>
  );
}

/** Item ids sort like numbers as long as there are fewer than a million. */
function nextItemId(items: object): string {
  const numbers = Object.keys(items).map((id) => Number(id));
  const next = Math.max(0, ...numbers.filter(Number.isFinite)) + 1;
  return String(next).padStart(3, "0");
}

/**
 * The generated editor of one field: its label and its value, for a `FieldRow`. `perItem` numbers of a list are one
 * item, e.g. 2 for points.
 */
export function Field({
  type,
  field,
  perItem = 1,
  itemLimits,
  minimumLength = 0,
  itemNames = null,
}: {
  readonly type: FieldType;
  readonly field: FieldBinding;
  readonly perItem?: number;
  readonly itemLimits?:
    { readonly min: number; readonly max: number; readonly next: JsonObject | null } | undefined;
  readonly minimumLength?: number;
  /** For numbers that only a system writes. The list can have room for more. */
  readonly itemNames?: readonly ItemName[] | null;
}) {
  const fileKinds = useExtensions((state) => state.fileKinds);
  if (type.kind !== "list") return <Scalar type={type} field={field} />;
  const unit = field.unit ?? undefined;
  const items = isObject(field.value) ? field.value : undefined;
  const entries = items ? fixedArrayEntries(type, items, minimumLength) : [];
  if (typeof entries === "string") {
    return (
      <>
        <FieldLabel hint={field.hint}>{field.label}</FieldLabel>
        <ReadOnlyValue label={field.label}>{entries}</ReadOnlyValue>
      </>
    );
  }
  const numbers = entries.map(([, value]) => value).filter((value) => typeof value === "number");
  if (field.readOnly && itemNames) {
    return (
      <>
        <FieldLabel hint={field.hint}>{field.label}</FieldLabel>
        <div {...stylex.props(styles.items)}>
          <FieldList>
            {itemNames.map(({ title, isSwitch }, index) => {
              const value = numbers[index] ?? 0;
              return (
                <FieldRow key={title} indent>
                  <FieldLabel>{title}</FieldLabel>
                  <ReadOnlyValue label={title}>
                    {isSwitch ? switchText(value !== 0) : numberText(value, 4)}
                  </ReadOnlyValue>
                </FieldRow>
              );
            })}
          </FieldList>
        </div>
      </>
    );
  }
  // A running game has long ones that would push everything else out of view.
  if (field.readOnly && perItem === 1 && numbers.length > 0) {
    return (
      <>
        <FieldLabel hint={field.hint} unit={unit} changed={field.changed}>
          {field.label}
        </FieldLabel>
        <ReadOnlyValue label={field.label}>
          {numbers.map((value) => numberText(value, 4)).join(", ")}
        </ReadOnlyValue>
      </>
    );
  }
  const rows = Array.from({ length: Math.ceil(entries.length / perItem) }, (_, row) =>
    entries.slice(row * perItem, (row + 1) * perItem),
  );
  const capacity = itemLimits?.max ?? Math.floor(type.capacity / perItem);
  const withItem = (id: string, value: JsonValue) => ({
    ...Object.fromEntries(entries),
    [id]: value,
  });
  const add = () => {
    if (itemLimits) {
      if (itemLimits.next) field.set(itemLimits.next);
      return;
    }
    let next: Readonly<Record<string, JsonValue>> = items ?? {};
    const positional = fixedArrayIndex(entries[0]?.[0] ?? "") !== undefined;
    for (let n = 0; n < perItem; n++) {
      const id = positional ? `slot-${entries.length + n}` : nextItemId(next);
      next = { ...next, [id]: type.item.default };
    }
    field.set(next);
  };
  const bindingOf = (label: string, id: string, value: JsonValue): FieldBinding => ({
    label,
    value,
    readOnly: field.readOnly,
    set: (next) => field.set(withItem(id, next)),
    drag: () => {
      const live = field.drag();
      return { ...live, update: (next) => live.update(withItem(id, next)) };
    },
  });
  return (
    <>
      <FieldLabel hint={field.hint} unit={unit} changed={field.changed}>
        {field.label}
      </FieldLabel>
      <span {...stylex.props(styles.count)}>
        <span {...stylex.props(shared.grow, shared.number)}>
          {items ? `${rows.length} / ${capacity}` : t.components.mixed}
        </span>
        {items && !field.readOnly && rows.length < capacity && itemLimits?.next !== null && (
          <IconButton small icon="plus" label={t.components.addItem} onClick={add} />
        )}
      </span>
      {rows.length > 0 && (
        <div {...stylex.props(styles.items)}>
          <FieldList>
            {rows.map((row, index) => {
              const number = String(index + 1);
              const name = `${field.label} ${number}`;
              const ids = row.map(([id]) => id);
              const stackedItem = row.length !== 2 && isPictureFieldType(fileKinds, type.item);
              return (
                <FieldRow
                  key={ids[0]}
                  indent
                  stacked={stackedItem}
                  actions={
                    !field.readOnly &&
                    rows.length > (itemLimits?.min ?? 0) && (
                      <IconButton
                        small
                        icon="close"
                        label={`${t.components.removeItem}: ${name}`}
                        onClick={() =>
                          field.set(withoutItems(type, items ?? {}, ids, minimumLength))
                        }
                      />
                    )
                  }
                >
                  {row.length === 2 ? (
                    <FieldPair
                      field={{ label: number }}
                      axes={["X", "Y"]}
                      parts={row.map(([id, value], axis) => ({
                        type: type.item,
                        field: bindingOf(`${name} ${"XY"[axis]}`, id, value),
                      }))}
                    />
                  ) : (
                    row.map(([id, value]) => (
                      <Scalar key={id} type={type.item} field={bindingOf(number, id, value)} />
                    ))
                  )}
                </FieldRow>
              );
            })}
          </FieldList>
        </div>
      )}
    </>
  );
}
