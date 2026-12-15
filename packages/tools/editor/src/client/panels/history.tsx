import type { HistoryItem } from "@takten/session/client";
import * as stylex from "@stylexjs/stylex";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useMemo, useRef } from "react";

import { Badge, ContextMenu, Empty, MenuItems, RowButton, shared, useScrollFade } from "../../ui";
import { color, radius, size, space } from "../../ui/tokens.stylex";
import { changedEntities } from "../changes";
import type { EditorService } from "../editor";
import { useEditor, useSession } from "../hooks";
import { t } from "../messages";
import { shownEntities, stepText, travelTo } from "../steps";
import { useStore } from "../store";

type SourceKind = keyof typeof t.history.source;

const styles = stylex.create({
  scroller: { height: "100%", padding: space.s, overflow: "auto", scrollbarGutter: "stable" },
  list: { position: "relative" },
  item: { position: "absolute", top: 0, insetInline: 0, scrollMarginTop: 28 },
  undone: { color: color.muted, textDecorationLine: "line-through" },
  superseded: { opacity: 0.55 },
  time: { flexShrink: 0, width: 40, color: color.muted },
  source: { flexShrink: 0, width: 48, color: color.muted },
  fileChip: {
    flexShrink: 0,
    maxWidth: 132,
    paddingInline: 5,
    paddingBlock: 1,
    borderRadius: radius.sm,
    backgroundColor: color.field,
    color: color.muted,
    fontSize: size.small,
    lineHeight: 1.35,
  },
  tag: { flexShrink: 0, color: color.muted },
});

const contains = (a: readonly string[], b: readonly string[]) =>
  a.every((key, i) => key === b[i]) || b.every((key, i) => key === a[i]);

/** Why the step cannot be taken back on its own, as far as it can be seen here; the session checks all of it. */
function whyNot(history: readonly HistoryItem[], item: HistoryItem): string | null {
  if (!item.applied) return t.history.blocked.undone;
  if (item.moves.length > 0) return t.history.blocked.moved;
  const isLater = history
    .filter((other) => other.applied && other.id > item.id)
    .some((other) =>
      other.values.some((a) =>
        item.values.some((b) => a.file === b.file && contains(a.path, b.path)),
      ),
    );
  return isLater ? t.history.blocked.later : null;
}

const timeText = (time: number) =>
  new Date(time).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });

function StepMenu({ item }: { readonly item: HistoryItem }) {
  const editor = useEditor();
  const reason = whyNot(
    useSession((state) => state.history),
    item,
  );
  const undo = () =>
    void editor.attempt(editor.connection.request({ type: "undoStep", step: item.id }));
  return (
    <MenuItems
      items={[
        {
          id: "undo",
          title: t.history.undoStep,
          icon: "undo",
          disabled: reason !== null,
          ...(reason !== null && { hint: reason }),
          run: undo,
        },
      ]}
    />
  );
}

/** Returns IDs of undone history entries from `currentSource` that have been superseded by newer edits. */
export function supersededHistoryIds(
  history: readonly HistoryItem[],
  currentSource: string | null,
  canRedo: boolean,
  redoIds?: readonly number[] | null,
): ReadonlySet<number> {
  const superseded = new Set<number>();
  if (currentSource === null) return superseded;
  const liveRedoSet = canRedo && Array.isArray(redoIds) ? new Set(redoIds) : null;
  let lastAppliedId = -Infinity;
  if (canRedo && liveRedoSet === null) {
    for (const item of history) {
      if (item.source === currentSource && item.applied && item.id > lastAppliedId) {
        lastAppliedId = item.id;
      }
    }
  }
  for (const item of history) {
    if (item.source !== currentSource || item.applied) continue;
    if (!canRedo || (liveRedoSet !== null ? !liveRedoSet.has(item.id) : item.id < lastAppliedId)) {
      superseded.add(item.id);
    }
  }
  return superseded;
}

const fileBasename = (path: string) => {
  const slash = path.lastIndexOf("/");
  return slash >= 0 ? path.slice(slash + 1) : path;
};

/** Renders one step button inside HistoryPanel. */
function HistoryStepRow({
  editor,
  item,
  file,
  showFile,
  superseded,
  text,
}: {
  readonly editor: EditorService;
  readonly item: HistoryItem;
  readonly file: string | null;
  readonly showFile: boolean;
  readonly superseded: boolean;
  readonly text: string;
}) {
  const kind = item.source.slice(0, item.source.indexOf(":")) as SourceKind;
  return (
    <RowButton
      disabled={superseded}
      title={superseded ? t.history.unreachable : undefined}
      style={[!item.applied && styles.undone, superseded && styles.superseded]}
      onPress={() => {
        if (superseded) return;
        if (file !== null && editor.canOpen(file)) {
          editor.goTo(file, shownEntities(editor, item));
        }
        void editor.attempt(travelTo(editor, item));
      }}
    >
      <time
        title={new Date(item.time).toLocaleString("en-US")}
        {...stylex.props(styles.time, shared.number)}
      >
        {timeText(item.time)}
      </time>
      <span {...stylex.props(styles.source)}>{t.history.source[kind]}</span>
      {showFile && file !== null && (
        <span title={file} {...stylex.props(styles.fileChip, shared.ellipsis)}>
          {fileBasename(file)}
        </span>
      )}
      <span data-selectable="true" {...stylex.props(shared.grow, shared.ellipsis)}>
        {text}
      </span>
      {!item.applied &&
        (superseded ? (
          <Badge look="subtle">Superseded</Badge>
        ) : (
          <span {...stylex.props(styles.tag)}>{t.history.undone}</span>
        ))}
    </RowButton>
  );
}

/** Every step, the latest first. */
export function HistoryPanel() {
  const editor = useEditor();
  const history = useSession((state) => state.history);
  const currentSource = useSession((state) => state.source);
  const canRedo = useSession((state) => state.status.canRedo);
  const redoIds = useSession((state) => state.status.redoIds);
  // They have the names that the texts use.
  useStore(editor.extensions, (state) => state.dataFiles);
  const mark = (entities: readonly string[]) => editor.marks.set({ entities });
  useEffect(() => () => mark([]), [editor]);
  const items = useMemo(() => history.toReversed(), [history]);
  const supersededIds = useMemo(
    () => supersededHistoryIds(history, currentSource, canRedo, redoIds),
    [history, currentSource, canRedo, redoIds],
  );
  const fileById = useMemo(
    () => new Map(items.map((item) => [item.id, changedEntities(item).file])),
    [items],
  );
  const showFileChips = useMemo(() => {
    const distinctFiles = new Set<string>();
    for (const file of fileById.values()) {
      if (file !== null) distinctFiles.add(file);
      if (distinctFiles.size > 1) return true;
    }
    return false;
  }, [fileById]);
  const scroller = useRef<HTMLDivElement>(null);
  const scrollerRef = useScrollFade(scroller, "y");
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => 26,
    getItemKey: (index) => items[index]?.id ?? index,
    overscan: 8,
  });
  if (items.length === 0) return <Empty>{t.history.empty}</Empty>;
  return (
    <div ref={scrollerRef} {...stylex.props(styles.scroller)}>
      <ol {...stylex.props(styles.list)} style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((virtualRow) => {
          const item = items[virtualRow.index];
          if (!item) return null;
          const text = stepText(editor, item);
          const file = fileById.get(item.id) ?? null;
          const superseded = supersededIds.has(item.id);
          return (
            <ContextMenu
              key={virtualRow.key}
              trigger={
                <li
                  data-index={virtualRow.index}
                  data-history-superseded={superseded ? "true" : undefined}
                  ref={virtualizer.measureElement}
                  {...stylex.props(styles.item)}
                  style={{ transform: `translateY(${virtualRow.start}px)` }}
                  onPointerEnter={() => mark(shownEntities(editor, item))}
                  onPointerLeave={() => mark([])}
                  onFocus={() => mark(shownEntities(editor, item))}
                  onBlur={() => mark([])}
                >
                  <HistoryStepRow
                    editor={editor}
                    item={item}
                    file={file}
                    showFile={showFileChips}
                    superseded={superseded}
                    text={text}
                  />
                </li>
              }
            >
              <StepMenu item={item} />
            </ContextMenu>
          );
        })}
      </ol>
    </div>
  );
}
