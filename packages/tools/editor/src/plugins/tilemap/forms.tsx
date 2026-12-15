import type { FieldType, JsonValue } from "@takten/scene";
import * as stylex from "@stylexjs/stylex";
import type { ReactNode } from "react";

import {
  Field,
  FieldPair,
  isPictureFieldType,
  t,
  useExtensions,
  type EditorService,
  type FieldBinding,
} from "../../client/api";
import { FieldLabel, FieldList, FieldRow, isComposing, TextInput, useDraft } from "../../ui";
import { space } from "../../ui/tokens.stylex";

const styles = stylex.create({
  form: { display: "grid", gap: space.l, width: 280, padding: space.xl },
});

export const TEXT = { kind: "asset", asset: "string", default: "" } as const;
export const COLOR = { kind: "color", default: "#ffffff", alpha: false } as const;
export const COLOR_ALPHA = { kind: "color", default: "#ffffffff", alpha: true } as const;
export const BOOLEAN = { kind: "boolean", default: false } as const;
export const numberType = (min: number, max: number, step?: number) =>
  ({ kind: "number", default: 0, min, max, ...(step !== undefined && { step }) }) as const;
export const integerType = (min: number, max: number) =>
  ({ kind: "integer", default: 0, min, max }) as const;
export const PIXELS = numberType(-4096, 4096, 1);

export const choiceType = (names: readonly string[]) =>
  ({
    kind: "enum",
    default: names[0] ?? "",
    values: Object.fromEntries(names.map((name, i) => [name, i])),
  }) as const;

/** A mask with the names of one of the project's lists; the first one by default. */
export function maskType(
  editor: EditorService,
  list: string,
): FieldType & { readonly kind: "flags" } {
  const names = editor.registry.nameLists[list] ?? [];
  const all = Array.isArray(names) ? (names as readonly string[]) : Object.keys(names);
  return {
    kind: "flags",
    default: all[0] ?? "",
    names: list,
    values: Object.fromEntries(all.map((name, i) => [name, i])),
  };
}

/** A value that lives in the interface until a form is sent. */
export const localField = <T extends JsonValue>(
  label: string,
  value: T,
  set: (value: T) => void,
): FieldBinding => ({
  label,
  value,
  readOnly: false,
  set: (next) => set(next as T),
  drag: () => ({ update: (next) => set(next as T), commit() {}, bail: () => set(value) }),
});

export function FormField({
  type,
  field,
}: {
  readonly type: FieldType;
  readonly field: FieldBinding;
}) {
  const fileKinds = useExtensions((state) => state.fileKinds);
  return (
    <FieldRow stacked={isPictureFieldType(fileKinds, type)}>
      <Field type={type} field={field} />
    </FieldRow>
  );
}

const AXES = ["X", "Y"] as const;
export const SIDES = t.components.sizeAxes;

/** Two numbers on one line. `fieldOf` binds one of them, with the name it gets here. */
export function PairField({
  type,
  label,
  unit = null,
  axes = AXES,
  fieldOf,
}: {
  readonly type: FieldType | readonly [FieldType, FieldType];
  readonly label: string;
  readonly unit?: string | null;
  readonly axes?: readonly [string, string];
  fieldOf(label: string, index: 0 | 1): FieldBinding;
}) {
  return (
    <FieldRow>
      <FieldPair
        field={{ label, unit }}
        axes={axes}
        parts={([0, 1] as const).map((i) => ({
          type: "kind" in type ? type : type[i],
          field: fieldOf(`${label} ${axes[i]}`, i),
        }))}
      />
    </FieldRow>
  );
}

/** Text on one line, where Enter is done instead of starting another one. */
export function NameField({ field }: { readonly field: FieldBinding }) {
  const { label, value } = field;
  const { input } = useDraft(typeof value === "string" ? value : "", field.set);
  return (
    <FieldRow>
      <FieldLabel>{label}</FieldLabel>
      <TextInput {...input} label={label} />
    </FieldRow>
  );
}

/** Fields in a popover. Renders a `<form>` when `onSubmit` is given so Enter submits cleanly. */
export function Form({
  submit,
  onSubmit,
  children,
}: {
  readonly submit?: ReactNode;
  onSubmit?(): void;
  readonly children: ReactNode;
}) {
  if (onSubmit) {
    return (
      <form
        onKeyDown={(event) => {
          if (!isComposing(event)) return;
          if (event.key === "Escape") event.stopPropagation();
          else if (event.key === "Enter") event.preventDefault();
        }}
        onSubmit={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onSubmit();
        }}
        {...stylex.props(styles.form)}
      >
        <FieldList>{children}</FieldList>
        {submit}
      </form>
    );
  }
  return (
    <div {...stylex.props(styles.form)}>
      <FieldList>{children}</FieldList>
      {submit}
    </div>
  );
}
