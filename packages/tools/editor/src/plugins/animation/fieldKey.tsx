import { canAnimate } from "@takten/animation/editing";
import { memo } from "react";

import { t, useStore, type FieldControl, type FieldControlProps } from "../../client/api";
import { IconButton } from "../../ui";
import type { ClipEditing } from "./editing";
import { DIAMOND, FULL_DIAMOND, HALF_DIAMOND } from "./rows";

const words = t.animation;

const sameTarget = (a: FieldControlProps, b: FieldControlProps): boolean =>
  a.component === b.component &&
  a.fields === b.fields &&
  a.entities.length === b.entities.length &&
  a.entities.every((id, i) => id === b.entities[i]);

/** Beside a field while a clip shows: whether the clip changes it, and a way to begin with that. */
export function fieldKey(editing: ClipEditing): FieldControl {
  const { editor } = editing;
  const FieldKey = memo(function FieldKey({ component, fields: all, entities }: FieldControlProps) {
    // The inspector says why the others can't be changed.
    const fields = all.filter((field) =>
      entities.every((entity) => !editing.isImported(entity, component, field)),
    );
    const statesNow = () => entities.map((entity) => editing.fieldKeys(entity, component, fields));
    // Not for every moment: only when what it shows changes.
    useStore(editing.state, () => JSON.stringify(statesNow()));
    const states = statesNow();
    if (fields.length === 0) return null;
    const common = { small: true, tabIndex: 0 } as const;
    const [first = ""] = entities;
    if (states.some((state) => state?.needsPrefab)) {
      const label = words.openPrefab;
      return (
        <IconButton
          {...common}
          icon={DIAMOND}
          label={label}
          onClick={() => editing.openPrefab(first)}
        />
      );
    }
    const hasTracks = states.every((state) => state?.hasTracks);
    const hasSome = states.some((state) => state?.hasSome);
    const hasKey = states.every((state) => state?.hasKey);
    return (
      <IconButton
        {...common}
        icon={hasTracks ? FULL_DIAMOND : hasSome ? HALF_DIAMOND : DIAMOND}
        label={hasKey ? words.removeKey : hasSome ? words.addKey : words.firstKey}
        pressed={hasKey}
        onClick={() => editing.toggleFields(entities, component, fields)}
      />
    );
  }, sameTarget);
  return {
    locked: (entity, component, field) =>
      editing.isImported(entity, component, field) ? words.importedField : null,
    fits: (component, fields) =>
      editing.isShown &&
      fields.every((field) => canAnimate(editor.registry, component, field)) &&
      editor.ui.state.selection.every((id) => editing.canHold(id, component)),
    render: FieldKey,
  };
}
