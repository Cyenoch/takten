import type { DataValue, ExpectedValue } from "@takten/commands";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useMemo, useRef, type KeyboardEvent } from "react";

import {
  assetsOfKind,
  useStore,
  type EditorService,
  type TableColumnMeta,
  type TableMeta,
} from "../../client/api";
import {
  Button,
  Checkbox,
  Choice,
  Icon,
  IconButton,
  isComposing,
  Select,
  shared,
  TextInput,
  type PickerItem,
} from "../../ui";
import { color, font, motion, radius, size, space } from "../../ui/tokens.stylex";
import {
  formatCellDisplay,
  formatExpectedValue,
  parseCellDraft,
  type ActiveCell,
  type CellAdvance,
} from "./tableState";

const EMPTY_OPTION = "__engine_empty__";

const styles = stylex.create({
  cell: {
    position: "relative",
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    width: "100%",
    height: "100%",
    paddingInline: space.m,
    boxSizing: "border-box",
    minWidth: 0,
    cursor: "default",
    outlineWidth: 2,
    outlineStyle: { default: "none", ":focus-visible": "solid" },
    outlineColor: color.accent,
    outlineOffset: -2,
  },
  selected: {
    backgroundColor: color.accentSoft,
  },
  cellError: {
    boxShadow: `inset 0 0 0 1px ${color.error}`,
  },
  cellErrorFocused: {
    zIndex: 10,
  },
  errorDot: {
    flexShrink: 0,
    width: 6,
    height: 6,
    borderRadius: "50%",
    backgroundColor: color.error,
  },
  editing: {
    paddingInline: space.xs,
    backgroundColor: color.raised,
    zIndex: 10,
  },
  submitting: {
    paddingInline: space.xs,
    backgroundColor: color.raised,
    opacity: 0.72,
    zIndex: 10,
  },
  conflict: {
    paddingInline: space.xs,
    backgroundColor: color.runSoft,
    zIndex: 11,
  },
  highlighted: {
    boxShadow: `inset 0 0 0 2px ${color.accent}`,
  },
  valueText: {
    flexGrow: 1,
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  selectableText: {
    userSelect: "text",
    cursor: "text",
  },
  numeric: {
    textAlign: "end",
    fontVariantNumeric: "tabular-nums",
  },
  muted: {
    color: color.muted,
  },
  devNote: {
    color: color.muted,
    fontStyle: "italic",
  },
  thumb: {
    flexShrink: 0,
    width: 18,
    height: 18,
    borderRadius: 3,
    objectFit: "contain",
  },
  chipRow: {
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    flexGrow: 1,
    minWidth: 0,
    overflow: "hidden",
  },
  chip: {
    flexShrink: 0,
    maxWidth: 96,
    paddingInline: space.s,
    borderRadius: 4,
    backgroundColor: color.field,
    fontSize: size.small,
    lineHeight: "18px",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  jumpBtn: {
    flexShrink: 0,
    opacity: { default: 0.7, ":hover": 1 },
  },
  inlineInput: {
    height: 24,
    fontSize: size.text,
  },
  popoverCard: {
    position: "absolute",
    top: "calc(100% + 2px)",
    left: 0,
    zIndex: 20,
    minWidth: 260,
    maxWidth: 360,
    padding: space.l,
    borderRadius: radius.panel,
    backgroundColor: color.raised,
    boxShadow: color.shadow,
    display: "flex",
    flexDirection: "column",
    gap: space.m,
    fontSize: size.small,
  },
  errorPop: {
    position: "absolute",
    top: "calc(100% + 2px)",
    left: 0,
    zIndex: 20,
    maxWidth: 320,
    paddingInline: space.l,
    paddingBlock: space.s,
    borderRadius: radius.control,
    backgroundColor: color.error,
    color: color.panel,
    fontSize: size.small,
    boxShadow: color.shadow,
    whiteSpace: "normal",
  },
  conflictTitle: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    color: color.warning,
    fontWeight: font.strong,
  },
  conflictDiff: {
    display: "grid",
    gridTemplateColumns: "auto minmax(0, 1fr)",
    gap: `${space.xs} ${space.l}`,
    alignItems: "baseline",
  },
  conflictLabel: {
    color: color.muted,
    whiteSpace: "nowrap",
  },
  conflictVal: {
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontFamily: font.code,
  },
  conflictActions: {
    display: "flex",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: space.s,
    paddingTop: space.xs,
  },
  boolWrap: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    width: "100%",
  },
  controlFill: {
    flexGrow: 1,
    minWidth: 0,
  },
  selectField: {
    height: 24,
    transitionDuration: motion.fast,
  },
});

export interface TableCellLookup {
  readonly refRowIdsByTable: ReadonlyMap<string, readonly string[]>;
  readonly refFileByTable: ReadonlyMap<string, string>;
  readonly messageFile: string | null;
  readonly messageEntries: ReadonlyMap<string, string>;
}

export interface CellEditorProps {
  readonly editor: EditorService;
  readonly tableMeta: TableMeta | undefined;
  readonly column: TableColumnMeta;
  readonly rowId: string;
  readonly value: DataValue | undefined;
  readonly expected: ExpectedValue;
  readonly activeCell: ActiveCell;
  readonly isSelected: boolean;
  readonly isFocusedCell?: boolean;
  readonly isHighlighted: boolean;
  readonly cellError?: string;
  readonly lookup: TableCellLookup;
  readonly onSelect: (shiftKey?: boolean) => void;
  readonly onStartEdit: () => void;
  readonly onChangeDraft: (text: string) => void;
  readonly onCommitDraft: (advance?: CellAdvance) => void;
  /** Commits a picked value (`Select` / `Choice`) using `activeCell.baseExpected` captured at edit start. */
  readonly onCommitActiveValue: (nextValue: DataValue | undefined) => void;
  /** Commits a single-click `bool` toggle directly from idle with its snapshot `expected`. */
  readonly onToggleBool: (nextValue: boolean, expected: ExpectedValue) => void;
  readonly onCancel: () => void;
  readonly onKeepExternal: () => void;
  readonly onOverwriteConflict: () => void;
}

export function TableDataCell({
  editor,
  column,
  rowId,
  value,
  expected,
  activeCell,
  isSelected,
  isFocusedCell,
  isHighlighted,
  cellError,
  lookup,
  onSelect,
  onStartEdit,
  onChangeDraft,
  onCommitDraft,
  onCommitActiveValue,
  onToggleBool,
  onCancel,
  onKeepExternal,
  onOverwriteConflict,
}: CellEditorProps) {
  const isActive =
    activeCell.kind !== "idle" && activeCell.rowId === rowId && activeCell.column === column.name;
  const isEditing = isActive && activeCell.kind === "editing";
  const isSubmitting = isActive && activeCell.kind === "submitting";
  const isConflict = isActive && activeCell.kind === "conflict";
  const otherBusy =
    !isActive && (activeCell.kind === "submitting" || activeCell.kind === "conflict");

  const isSeeded = isEditing && activeCell.seeded === true;
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (isEditing && inputRef.current) {
      inputRef.current.focus();
      if (isSeeded) {
        const end = inputRef.current.value.length;
        inputRef.current.setSelectionRange?.(end, end);
      } else {
        inputRef.current.select?.();
      }
    }
  }, [isEditing, isSeeded]);

  const refItems = useMemo<readonly PickerItem[]>(() => {
    if (column.kind !== "ref" || !column.refTable) return [];
    const ids = lookup.refRowIdsByTable.get(column.refTable) ?? [];
    const items: PickerItem[] = [];
    if (column.optional) {
      items.push({ id: EMPTY_OPTION, title: "(Clear)" });
    }
    for (const id of ids) {
      items.push({ id, title: id });
    }
    return items;
  }, [column.kind, column.optional, column.refTable, lookup.refRowIdsByTable]);

  const isPickingAsset = (isEditing || isSubmitting) && column.kind === "asset";
  const prefabDocuments = useStore(editor.connection, (s) =>
    isPickingAsset && column.assetKind === "prefab" ? s.documents : undefined,
  );
  const assetItems = useMemo<readonly PickerItem[]>(() => {
    if (!isPickingAsset) return [];
    const names = assetsOfKind(editor, column.assetKind ?? "");
    const isTexture = column.assetKind === "texture";
    const items: PickerItem[] = [];
    if (column.optional) {
      items.push({ id: EMPTY_OPTION, title: "(Clear)" });
    }
    for (const name of names) {
      items.push({
        id: name,
        title: name,
        ...(isTexture ? { picture: editor.assetUrl(name) } : {}),
      });
    }
    return items;
  }, [column.assetKind, column.optional, editor, isPickingAsset, prefabDocuments]);

  const messageItems = useMemo<readonly PickerItem[]>(() => {
    if (column.kind !== "message") return [];
    const items: PickerItem[] = [];
    if (column.optional) {
      items.push({ id: EMPTY_OPTION, title: "(Clear)" });
    }
    for (const [key, preview] of lookup.messageEntries) {
      items.push({ id: key, title: key, hint: preview });
    }
    return items;
  }, [column.kind, column.optional, lookup.messageEntries]);

  const conflictPopover = isConflict
    ? (() => {
        const actualDisplay = formatExpectedValue(activeCell.actual, column);
        const selectableActual =
          activeCell.actual.kind !== "absent" &&
          formatCellDisplay(activeCell.actual.value, column) !== "";
        const selectableDraft = activeCell.draftText !== "";
        return (
          <div {...stylex.props(styles.popoverCard)} role="alert">
            <div {...stylex.props(styles.conflictTitle)}>
              <Icon name="problem" size={14} />
              <span>Cell modified externally</span>
            </div>
            <div {...stylex.props(styles.conflictDiff)}>
              <span {...stylex.props(styles.conflictLabel)}>External value</span>
              <span
                data-selectable={selectableActual ? "true" : undefined}
                {...stylex.props(styles.conflictVal, selectableActual && styles.selectableText)}
              >
                {actualDisplay}
              </span>
              <span {...stylex.props(styles.conflictLabel)}>Local draft</span>
              <span
                data-selectable={selectableDraft ? "true" : undefined}
                {...stylex.props(styles.conflictVal, selectableDraft && styles.selectableText)}
              >
                {selectableDraft ? activeCell.draftText : "(empty)"}
              </span>
            </div>
            <div {...stylex.props(styles.conflictActions)}>
              <Button look="quiet" onClick={onKeepExternal}>
                Keep External
              </Button>
              <Button look="primary" onClick={onOverwriteConflict}>
                Overwrite
              </Button>
            </div>
          </div>
        );
      })()
    : null;

  // Boolean column: direct checkbox toggle (disabled while another edit is submitting/conflicted).
  if (column.kind === "bool" && !isEditing) {
    const checked = typeof value === "boolean" ? value : undefined;
    const focusable = isFocusedCell ?? isSelected;
    return (
      <div
        role="gridcell"
        data-row-id={rowId}
        data-col={column.name}
        tabIndex={focusable ? 0 : -1}
        title={cellError}
        aria-invalid={cellError !== undefined ? true : undefined}
        onMouseDown={(event) => {
          if (event.shiftKey) event.preventDefault();
        }}
        onClick={(event) => onSelect(event.shiftKey)}
        {...stylex.props(
          styles.cell,
          isSelected && styles.selected,
          cellError !== undefined && styles.cellError,
          cellError !== undefined && isFocusedCell && styles.cellErrorFocused,
          isSubmitting && styles.submitting,
          isConflict && styles.conflict,
          isHighlighted && styles.highlighted,
        )}
      >
        <div {...stylex.props(styles.boolWrap)}>
          <Checkbox
            label={`${rowId}.${column.name}`}
            checked={checked}
            disabled={isSubmitting || otherBusy}
            onChange={(next) => onToggleBool(next, expected)}
          />
        </div>
        {cellError !== undefined && isFocusedCell && !isConflict && (
          <div
            role="alert"
            data-cell-error=""
            data-selectable="true"
            {...stylex.props(styles.errorPop, styles.selectableText)}
          >
            {cellError}
          </div>
        )}
        {conflictPopover}
      </div>
    );
  }

  // Enum column: Select control in editing/submitting mode commits with activeCell.baseExpected.
  if (
    column.kind === "enum" &&
    column.enumValues &&
    column.enumValues.length > 0 &&
    (isEditing || isSubmitting)
  ) {
    const selectItems = [
      ...(column.optional ? [{ value: EMPTY_OPTION, title: "(empty)" }] : []),
      ...column.enumValues.map((v) => ({ value: v, title: v })),
    ];
    const currentVal = activeCell.draftText !== "" ? activeCell.draftText : EMPTY_OPTION;
    return (
      <div
        role="gridcell"
        data-row-id={rowId}
        data-col={column.name}
        {...stylex.props(
          styles.cell,
          isSubmitting ? styles.submitting : styles.editing,
          isHighlighted && styles.highlighted,
        )}
      >
        <div {...stylex.props(styles.controlFill)}>
          <Select
            label={`${rowId}.${column.name}`}
            value={currentVal}
            items={selectItems}
            disabled={isSubmitting}
            style={styles.selectField}
            onChange={(next) => {
              onCommitActiveValue(next === EMPTY_OPTION ? undefined : next);
            }}
          />
        </div>
        <IconButton small icon="close" label="Cancel" disabled={isSubmitting} onClick={onCancel} />
        {isEditing && activeCell.error && (
          <div data-selectable="true" {...stylex.props(styles.errorPop, styles.selectableText)}>
            {activeCell.error}
          </div>
        )}
      </div>
    );
  }

  // Reference / Asset / Message columns in editing/submitting mode: commits with activeCell.baseExpected.
  if (
    (isEditing || isSubmitting) &&
    (column.kind === "ref" || column.kind === "asset" || column.kind === "message")
  ) {
    const items =
      column.kind === "ref" ? refItems : column.kind === "asset" ? assetItems : messageItems;
    const current = activeCell.draftText;
    const emptyText =
      column.kind === "ref"
        ? `No rows available in ${column.refTable ?? "table"}`
        : column.kind === "asset"
          ? "No matching assets"
          : "No message keys available";
    return (
      <div
        role="gridcell"
        data-row-id={rowId}
        data-col={column.name}
        {...stylex.props(
          styles.cell,
          isSubmitting ? styles.submitting : styles.editing,
          isHighlighted && styles.highlighted,
        )}
      >
        <div {...stylex.props(styles.controlFill)}>
          <Choice
            label={`${rowId}.${column.name}`}
            shown={current || "(empty)"}
            muted={current === ""}
            isPath={column.kind === "asset"}
            disabled={isSubmitting}
            items={items}
            empty={emptyText}
            current={current}
            onPick={(picked) => {
              onCommitActiveValue(picked === EMPTY_OPTION ? undefined : picked);
            }}
          />
        </div>
        <IconButton small icon="close" label="Cancel" disabled={isSubmitting} onClick={onCancel} />
        {isEditing && activeCell.error && (
          <div data-selectable="true" {...stylex.props(styles.errorPop, styles.selectableText)}>
            {activeCell.error}
          </div>
        )}
      </div>
    );
  }

  // Standard inline text editing / submitting (int, num, ratio, string, list, devNote).
  if (isEditing || isSubmitting) {
    const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
      if (isComposing(event) || isSubmitting) return;
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        onCommitDraft("enter");
      } else if (event.key === "Tab") {
        event.preventDefault();
        event.stopPropagation();
        onCommitDraft(event.shiftKey ? "shift-tab" : "tab");
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }
    };

    const inputMode =
      column.kind === "int"
        ? "numeric"
        : column.kind === "num" || column.kind === "ratio"
          ? "decimal"
          : undefined;

    const liveError = isEditing
      ? (activeCell.error ??
        (activeCell.draftText !== ""
          ? (() => {
              const parsed = parseCellDraft(column, activeCell.draftText);
              return parsed.ok ? undefined : parsed.error;
            })()
          : undefined))
      : undefined;

    return (
      <div
        role="gridcell"
        data-row-id={rowId}
        data-col={column.name}
        {...stylex.props(
          styles.cell,
          isSubmitting ? styles.submitting : styles.editing,
          isHighlighted && styles.highlighted,
        )}
      >
        <TextInput
          ref={(el) => {
            inputRef.current =
              el && (typeof HTMLInputElement === "undefined" || el instanceof HTMLInputElement)
                ? (el as HTMLInputElement)
                : null;
          }}
          label={`${rowId}.${column.name}`}
          value={activeCell.draftText}
          disabled={isSubmitting}
          invalid={liveError !== undefined}
          inputMode={inputMode}
          placeholder={column.kind === "list" ? "item1|item2" : undefined}
          style={[
            styles.inlineInput,
            (column.kind === "int" || column.kind === "num" || column.kind === "ratio") &&
              styles.numeric,
          ]}
          onChange={onChangeDraft}
          onKeyDown={handleKeyDown}
          onBlur={() => {
            if (isEditing && liveError === undefined) onCommitDraft();
          }}
        />
        {liveError && (
          <div data-selectable="true" {...stylex.props(styles.errorPop, styles.selectableText)}>
            {liveError}
          </div>
        )}
      </div>
    );
  }

  // Display mode (and conflict mode displaying draft + conflict resolution card).
  const display = formatCellDisplay(value, column);
  const isNumeric = column.kind === "int" || column.kind === "num" || column.kind === "ratio";
  const isTexture =
    column.kind === "asset" &&
    column.assetKind === "texture" &&
    typeof value === "string" &&
    value !== "";
  const refFile =
    column.kind === "ref" && column.refTable
      ? lookup.refFileByTable.get(column.refTable)
      : undefined;
  const messagePreview =
    column.kind === "message" && typeof value === "string"
      ? lookup.messageEntries.get(value)
      : undefined;

  const focusable = isFocusedCell ?? isSelected;
  const restingTitle =
    cellError ??
    (column.kind === "message" && messagePreview
      ? `${display} — ${messagePreview}`
      : display || undefined);

  return (
    <div
      role="gridcell"
      data-row-id={rowId}
      data-col={column.name}
      tabIndex={focusable ? 0 : -1}
      title={restingTitle}
      aria-invalid={cellError !== undefined ? true : undefined}
      onMouseDown={(event) => {
        if (event.shiftKey) event.preventDefault();
      }}
      onClick={(event) => onSelect(event.shiftKey)}
      onDoubleClick={onStartEdit}
      {...stylex.props(
        styles.cell,
        isSelected && styles.selected,
        cellError !== undefined && styles.cellError,
        cellError !== undefined && isFocusedCell && styles.cellErrorFocused,
        isConflict && styles.conflict,
        isHighlighted && styles.highlighted,
      )}
    >
      {cellError !== undefined && <span aria-hidden {...stylex.props(styles.errorDot)} />}
      {isTexture && (
        <img
          src={editor.assetUrl(value)}
          alt=""
          loading="lazy"
          {...stylex.props(shared.checker, styles.thumb)}
        />
      )}
      {column.kind === "list" && Array.isArray(value) && value.length > 0 ? (
        <div {...stylex.props(styles.chipRow)}>
          {value.slice(0, 3).map((item, idx) => (
            <span
              key={`${String(item)}-${idx}`}
              data-selectable="true"
              {...stylex.props(styles.chip, styles.selectableText)}
            >
              {String(item)}
            </span>
          ))}
          {value.length > 3 && (
            <span {...stylex.props(shared.small, styles.muted)}>+{value.length - 3}</span>
          )}
        </div>
      ) : (
        <span
          data-selectable={display !== "" ? "true" : undefined}
          {...stylex.props(
            styles.valueText,
            display !== "" && styles.selectableText,
            isNumeric && styles.numeric,
            display === "" && styles.muted,
            column.kind === "devNote" && styles.devNote,
          )}
        >
          {display === ""
            ? "—"
            : column.kind === "message" && messagePreview
              ? `${display} · ${messagePreview}`
              : display}
        </span>
      )}

      {column.kind === "ref" && refFile && typeof value === "string" && value !== "" && (
        <IconButton
          small
          icon="open"
          label={`Go to ${column.refTable}.${value}`}
          style={styles.jumpBtn}
          onClick={(event) => {
            event.stopPropagation();
            editor.focusCell(refFile, value);
          }}
        />
      )}

      {column.kind === "message" &&
        lookup.messageFile &&
        typeof value === "string" &&
        value !== "" && (
          <IconButton
            small
            icon="open"
            label={`Go to message ${value}`}
            style={styles.jumpBtn}
            onClick={(event) => {
              event.stopPropagation();
              if (lookup.messageFile) editor.focusCell(lookup.messageFile, value);
            }}
          />
        )}

      {cellError !== undefined && isFocusedCell && !isConflict && (
        <div
          role="alert"
          data-cell-error=""
          data-selectable="true"
          {...stylex.props(styles.errorPop, styles.selectableText)}
        >
          {cellError}
        </div>
      )}

      {conflictPopover}
    </div>
  );
}
