import type { CompiledSpatialSequence, SpatialSequenceDoc } from "@takten/animation";
import type { ReactNode } from "react";

import { AssetField } from "../../client/api";
import { sequenceWords as w } from "../../client/messages/sequence";
import { FieldLabel, FieldRow, NumberField, TextInput, useDraft, type Drag } from "../../ui";
import type { SequenceTransport } from "./sequenceTransport";

import type { SequenceEdit } from "./sequenceEditing";

/** The inspector displays hundredths of a millimetre. Ignore sub-display rounding noise. */
export function showsPenetration(metres: number) {
  return Math.round(metres * 100_000) > 0;
}

export type Change = SpatialSequenceDoc | SequenceEdit;
export interface SequenceEditor {
  readonly doc: SpatialSequenceDoc;
  readonly sequence: CompiledSpatialSequence;
  readonly clock: SequenceTransport;
  apply(change: () => Change, clear?: boolean): Promise<boolean>;
  gesture<T>(change: (value: T) => Change, clear?: boolean): Drag<T>;
}

export function TextEdit({
  label,
  value,
  onCommit,
  placeholder,
}: {
  label: string;
  value: string;
  onCommit: (text: string) => void;
  placeholder?: string;
}) {
  const draft = useDraft(value, onCommit);
  return (
    <FieldRow>
      <FieldLabel>{label}</FieldLabel>
      <TextInput label={label} placeholder={placeholder} {...draft.input} />
    </FieldRow>
  );
}

export function SoundEdit({
  value,
  onChange,
}: {
  value: string;
  onChange: (path: string) => void;
}) {
  return (
    <FieldRow>
      <FieldLabel>{w.sound}</FieldLabel>
      <AssetField
        asset="sound"
        none={null}
        field={{ label: w.sound, readOnly: false, value, set: (next) => onChange(String(next)) }}
      />
    </FieldRow>
  );
}

export function NumberEdit({
  editor,
  label,
  value,
  change,
  integer = false,
  min = -Infinity,
  max = Infinity,
  unit = "",
  step = integer ? 1 : 0.01,
  tools,
  placeholder,
  clear = false,
}: {
  editor: SequenceEditor;
  label: string;
  value: number | undefined;
  change: (next: number) => Change;
  integer?: boolean;
  min?: number;
  max?: number;
  unit?: string;
  step?: number;
  tools?: ReactNode;
  placeholder?: string;
  clear?: boolean;
}) {
  return (
    <FieldRow tools={tools}>
      <NumberField
        label={label}
        value={value}
        min={min}
        max={max}
        integer={integer}
        step={step}
        unit={unit}
        unitPlacement="input"
        placeholder={placeholder}
        cancelOnCaptureLoss
        onChange={(next) => void editor.apply(() => change(next), clear)}
        onDrag={() => editor.gesture(change, clear)}
      />
    </FieldRow>
  );
}

export function choices<T extends string>(items: readonly T[]) {
  return items.map((value) => ({ value, title: value }));
}
