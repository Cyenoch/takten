import { AnimationPlayer } from "@takten/animation";
import type { ClipDoc, TrackRef } from "@takten/animation/documents";
import { cueStep } from "@takten/animation/editing";
import * as stylex from "@stylexjs/stylex";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  lazy,
  Suspense,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
} from "react";

import {
  assetsOfKind,
  isOfKind,
  shortcutLabel,
  t,
  useDocument,
  useEditor,
  useFileDrop,
  useSession,
  useStore,
  useUi,
} from "../../client/api";
import {
  Button,
  Empty,
  Icon,
  IconButton,
  MenuAt,
  MenuChoice,
  MenuItems,
  MenuSeparator,
  PanelToolbar,
  Picker,
  Popover,
  RowButton,
  ScrollFade,
  shared,
  useScrollFade,
  type PickerItem,
} from "../../ui";
import { Timeline } from "../../ui/timeline";
import { color, font, size, space } from "../../ui/tokens.stylex";
import { secondsAt } from "../../ui/timelineScale";
import { rowOf, type ClipEditing } from "./editing";
import { ClipFields } from "./keyFields";
import { clipProblems, closeTime, easeOptionLabel, keyEaseInfo, rowIssues, timesOf } from "./model";
import { shortNumber } from "./names";
import { DIAMOND, FULL_DIAMOND, refsOf, rowsOf, selectedIn, type ClipRow } from "./rows";

const words = t.animation;
const PREVIOUS = { path: "M4 4v8M12.5 4 7 8l5.5 4z" };
const NEXT = { path: "M12 4v8M3.5 4 9 8l-5.5 4z" };
const CURVE = { path: "M2.5 12.5c5 0 6-9 11-9" };

const styles = stylex.create({
  panel: {
    display: "grid",
    gridTemplateColumns: "144px minmax(0, 1fr) 264px",
    height: "100%",
    minHeight: 0,
    backgroundColor: color.panel,
    color: color.ink,
    cursor: "default",
  },
  listWrap: {
    display: "flex",
    flexDirection: "column",
    minWidth: 0,
    minHeight: 0,
    backgroundColor: color.panel,
    boxShadow: `inset -1px 0 0 ${color.line}`,
  },
  listToolbar: {
    backgroundColor: color.rail,
  },
  listHeading: {
    fontSize: size.small,
    fontWeight: font.strong,
    color: color.muted,
  },
  list: {
    flex: "1 1 0",
    minWidth: 0,
    minHeight: 0,
    padding: space.s,
    overflow: "auto",
    cursor: "default",
  },
  clipRows: { position: "relative" },
  clipRow: {
    position: "absolute",
    top: 0,
    insetInline: 0,
    minHeight: size.row,
    scrollMarginTop: 26,
  },
  clip: { paddingInline: space.m },
  fieldsWrap: {
    display: "flex",
    flexDirection: "column",
    minWidth: 0,
    minHeight: 0,
    backgroundColor: color.panel,
    boxShadow: `inset 1px 0 0 ${color.line}`,
    cursor: "default",
  },
  fields: {
    flex: "1 1 0",
    minWidth: 0,
    minHeight: 0,
    paddingInline: size.inset,
    paddingBottom: size.inset,
    overflow: "auto",
    scrollbarGutter: "stable",
  },
  now: { marginInlineStart: "auto", paddingInlineEnd: space.s, whiteSpace: "nowrap" },
  title: {
    flexGrow: 1,
    display: "flex",
    alignItems: "center",
    minWidth: 0,
    minHeight: size.row,
    paddingBlock: 3,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    cursor: "default",
  },
  nested: { paddingInlineStart: 22 },
  moment: { display: "flex", alignItems: "center", gap: space.m },
  warning: { color: color.warning },
  error: { color: color.error },
  problem: { display: "grid", placeItems: "center", width: 20, height: 20, color: color.error },
  key: { color: { default: color.muted, ":hover": color.ink } },
  hasKey: { color: { default: color.accent, ":hover": color.accent } },
  chevron: { transform: "none" },
  opened: { transform: "rotate(90deg)" },
  lock: { display: "grid", placeItems: "center", width: 20, height: 20, color: color.muted },
  emptyActions: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: space.s,
  },
});

function OpenClipPopover({
  editing,
  trigger,
}: {
  readonly editing: ClipEditing;
  readonly trigger: ReactElement;
}) {
  const editor = useEditor();
  return (
    <Popover label={words.openClip} ownScroll trigger={trigger}>
      {(close) => {
        const items: PickerItem[] = assetsOfKind(editor, "animation").map((path) => ({
          id: path,
          title: shortClip(path),
          hint: path,
        }));
        return (
          <Picker
            items={items}
            placeholder={words.searchClip}
            empty={words.noMatchingClips}
            onPick={(clip) => {
              close();
              void editing.openOrSelectClip(clip);
            }}
          />
        );
      }}
    </Popover>
  );
}

const ModelAnimation = lazy(() => import("./motionPanel"));

export function MotionFile({ file, editing }: { file: string; editing: ClipEditing }) {
  const data = useSession((state) => state.data.get(file));
  const model = data && "model" in data ? data.model : null;
  if (typeof model !== "string") return <Empty>{words.missing(file)}</Empty>;
  return (
    <Suspense fallback={<Empty>Loading animation…</Empty>}>
      <ModelAnimation key={model} model={model} close={() => editing.editor.closeTab(file)} />
    </Suspense>
  );
}

export function AnimationPanel({ editing }: { readonly editing: ClipEditing }) {
  const source = useStore(editing.model, (state) => state.source);
  const part = useStore(editing.model, (state) => state.part);
  if (source === null) return <ClipPanel editing={editing} />;
  return (
    <Suspense fallback={<Empty>Loading animation…</Empty>}>
      <ModelAnimation
        key={source}
        model={source}
        part={part}
        close={() => {
          editing.model.set({ source: null });
          editing.editor.workspace.look();
        }}
      />
    </Suspense>
  );
}

function ClipPanel({ editing }: { readonly editing: ClipEditing }) {
  const root = useStore(editing.state, (state) => state.root);
  const clip = useStore(editing.state, (state) => state.clip);
  useDocument();
  useEffect(() => {
    editing.state.set({ open: true });
    return () => editing.state.set({ open: false, playing: false });
  }, [editing]);
  if (root === null) return <Empty>{t.blocked.selection}</Empty>;
  return (
    <div {...stylex.props(styles.panel)}>
      <ClipList editing={editing} />
      {clip !== null && <Clip key={clip} editing={editing} clip={clip} />}
    </div>
  );
}

const shortClip = (clip: string) =>
  clip.slice(clip.lastIndexOf("/") + 1).replace(/\.clip\.json$/, "");

function ClipList({ editing }: { readonly editing: ClipEditing }) {
  const editor = useEditor();
  const chosen = useStore(editing.state, (state) => state.clip);
  const data = useSession((state) => state.data);
  const clips = useMemo(
    () =>
      chosen !== null && !editing.clips.includes(chosen)
        ? [...editing.clips, chosen]
        : editing.clips,
    [chosen, editing.clips],
  );
  const hasAnyClips = assetsOfKind(editor, "animation").length > 0;
  const scroller = useRef<HTMLDivElement>(null);
  const scrollerRef = useScrollFade(scroller, "y");
  const virtualizer = useVirtualizer({
    count: clips.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => 26,
    getItemKey: (index) => clips[index] ?? index,
    overscan: 6,
  });
  return (
    <div {...stylex.props(styles.listWrap)}>
      <PanelToolbar label={words.clips} style={styles.listToolbar}>
        <span {...stylex.props(styles.listHeading, shared.grow, shared.ellipsis)}>
          {words.clips}
        </span>
        {hasAnyClips && (
          <OpenClipPopover
            editing={editing}
            trigger={<IconButton small icon="open" label={words.openClip} />}
          />
        )}
        {editing.canCreate && clips.length > 0 && (
          <IconButton small icon="plus" label={t.files.new} onClick={() => void editing.create()} />
        )}
      </PanelToolbar>
      <div ref={scrollerRef} {...stylex.props(styles.list)}>
        {clips.length > 0 && (
          <div {...stylex.props(styles.clipRows)} style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map((virtualRow) => {
              const clip = clips[virtualRow.index];
              if (clip === undefined) return null;
              const exists = data.has(editor.assetFileOf(clip));
              return (
                <div
                  key={virtualRow.key}
                  data-index={virtualRow.index}
                  ref={virtualizer.measureElement}
                  {...stylex.props(styles.clipRow)}
                  style={{ transform: `translateY(${virtualRow.start}px)` }}
                >
                  <RowButton
                    title={exists ? clip : words.missing(clip)}
                    selected={clip === chosen}
                    disabled={!exists}
                    style={styles.clip}
                    onPress={() => editing.choose(clip === chosen ? null : clip)}
                  >
                    <span {...stylex.props(shared.grow, shared.ellipsis)}>{shortClip(clip)}</span>
                  </RowButton>
                </div>
              );
            })}
          </div>
        )}
        {clips.length === 0 && (
          <Empty
            action={
              editing.canCreate || hasAnyClips ? (
                <div {...stylex.props(styles.emptyActions)}>
                  {hasAnyClips && (
                    <OpenClipPopover
                      editing={editing}
                      trigger={
                        <Button look="quiet" icon="open">
                          {words.openClip}
                        </Button>
                      }
                    />
                  )}
                  {editing.canCreate && (
                    <Button look="quiet" icon="plus" onClick={() => void editing.create()}>
                      {t.files.new}
                    </Button>
                  )}
                </div>
              ) : undefined
            }
          >
            {words.noClips}
          </Empty>
        )}
      </div>
    </div>
  );
}

/** A set that changes with a press. */
function useToggles(): readonly [ReadonlySet<string>, (id: string) => void] {
  const [on, setOn] = useState<ReadonlySet<string>>(new Set());
  const toggle = useCallback((id: string) => {
    setOn((now) => {
      const next = new Set(now);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);
  return [on, toggle];
}

/** Makes it the row of the keyboard, and selects the entity and field that it changes. */
function activate(editing: ClipEditing, row: ClipRow): void {
  editing.state.set({ row: row.id });
  if (!row.path && !row.isGroup) return;
  const entity = editing.parts.get(row.path?.part ?? row.id.slice("part/".length));
  const field = row.path ? { component: row.path.component, field: row.path.field } : null;
  if (entity !== undefined) editing.editor.select([entity], field);
}

function Clip({ editing, clip }: { readonly editing: ClipEditing; readonly clip: string }) {
  const editor = useEditor();
  const { registry, project } = editor;
  const active = useStore(editing.state, (state) => state.row);
  const keys = useStore(editing.state, (state) => state.keys);
  const root = useStore(editing.state, (state) => state.root);
  const playing = useStore(editing.state, (state) => state.playing);
  useStore(editing.state, (state) => state.draft);
  const data = useSession((state) => state.data);
  useDocument();
  const view = useStore(editor.view, (state) => state.current);
  const [folded, toggleFold] = useToggles();
  const [curves, toggleCurve] = useToggles();
  const [contextPoint, setContextPoint] = useState<{ readonly x: number; readonly y: number }>({
    x: 0,
    y: 0,
  });
  const [easingMenuAt, setEasingMenuAt] = useState<{
    readonly x: number;
    readonly y: number;
  } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.querySelector<HTMLElement>("[role=application]")?.focus(), []);
  const liveTime = useMemo(
    () => ({ get: () => editing.state.state.time, subscribe: editing.state.subscribe }),
    [editing],
  );

  const { doc, stepDt, length } = editing;
  const { parts } = editing;
  const clipFile = editor.assetFileOf(clip);
  const committed = data.get(clipFile);
  const issues = useMemo(
    () =>
      committed
        ? rowIssues(
            clipProblems(
              clipFile,
              committed as never,
              { registry, events: project.animationEvents },
              view?.app ?? null,
            ),
          )
        : new Map<string, string>(),
    [committed, clipFile, registry, project, view],
  );
  const rows = useMemo(
    () =>
      doc && root !== null
        ? rowsOf(doc, {
            registry,
            events: project.animationEvents,
            parts,
            stepDt,
            root: root.slice(root.lastIndexOf("/") + 1),
            folded,
            curves,
            issues,
          })
        : [],
    [doc, registry, project, parts, stepDt, root, folded, curves, issues],
  );
  const selected = useMemo(
    () => (doc ? selectedIn(doc, rows, keys) : new Map<string, ReadonlySet<number>>()),
    [doc, rows, keys],
  );
  const { isOver, handlers } = useFileDrop(
    (files) =>
      files.every((file) =>
        editor.extensions.state.fileKinds.some((k) => k.isPicture && isOfKind(k, file)),
      ),
    (files, { clientX }) => {
      const app = box.current?.querySelector<HTMLElement>("[role=application]");
      const ruler = box.current?.querySelector("[data-ruler]");
      if (!app || !ruler) return;
      const view = { start: Number(app.dataset["start"]), scale: Number(app.dataset["scale"]) };
      editing.addPictures(files, secondsAt(view, clientX - ruler.getBoundingClientRect().left));
    },
  );
  // Its rows come into view, also if somebody selects it on the canvas.
  const [entity = ""] = useUi((state) => state.selection);
  useEffect(() => {
    const part = editing.partOf(entity);
    const group = rows.find((row) => row.id === `part/${part}`);
    if (!group || group.id === active) return;
    if (!group.tracks.some((ref) => rowOf(ref) === active)) editing.state.set({ row: group.id });
    // Not when the keyboard goes on from there.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, entity]);
  const at = useCallback(
    (seconds: number) => words.at(shortNumber(seconds, 3), shortNumber(seconds / stepDt, 1)),
    [stepDt],
  );
  const timelineWords = useMemo(
    () => ({
      seconds: words.seconds,
      steps: words.steps,
      at: (seconds: number, row: { readonly moments?: boolean } | null) =>
        row?.moments
          ? words.sentAt(shortNumber(seconds, 3), cueStep(seconds, stepDt))
          : at(seconds),
    }),
    [stepDt, at],
  );
  const foot = useMemo(() => <AddTrack editing={editing} />, [editing]);
  const count = keys.length;
  const canPaste = editing.canPaste;
  const easeInfo = useMemo(
    () => (doc ? keyEaseInfo(doc, keys, (path) => editing.typeOf(path)) : null),
    [doc, editing, keys],
  );
  const menu = useMemo(
    () => (
      <>
        <MenuItems
          items={[
            {
              id: "copy",
              title: t.action.copy,
              icon: "copy",
              hint: shortcutLabel("Mod+C"),
              disabled: count === 0,
              run: () => editing.copy(),
            },
            {
              id: "cut",
              title: t.action.cut,
              icon: "cut",
              hint: shortcutLabel("Mod+X"),
              disabled: count === 0,
              run: () => editing.cut(),
            },
            {
              id: "paste",
              title: t.action.paste,
              icon: "paste",
              hint: shortcutLabel("Mod+V"),
              disabled: !canPaste,
              run: () => editing.paste(),
            },
            {
              id: "delete",
              title: words.removeKeys,
              icon: "trash",
              hint: shortcutLabel("Delete"),
              disabled: count === 0,
              run: () => editing.remove(),
            },
          ]}
        />
        {easeInfo !== null && (
          <>
            <MenuSeparator />
            <MenuItems
              items={[
                {
                  id: "easing",
                  title: "Easing ▸",
                  icon: CURVE,
                  run: () => setEasingMenuAt(contextPoint),
                },
              ]}
            />
          </>
        )}
        <MenuSeparator />
        <MenuItems
          items={[
            {
              id: "all",
              title: words.selectAll,
              icon: "selectAll",
              hint: shortcutLabel("Mod+A"),
              run: () => editing.selectAll(),
            },
          ]}
        />
      </>
    ),
    [editing, count, canPaste, easeInfo, contextPoint],
  );
  if (!doc) return null;

  const loopMode = doc.loop ?? "none";
  const loopLabel =
    loopMode === "none" ? "Loop: Off" : loopMode === "loop" ? "Loop: On" : "Loop: Ping-Pong";
  const nextLoopMode = loopMode === "none" ? "loop" : loopMode === "loop" ? "pingPong" : "none";

  const rowById = (id: string | null) => rows.find((row) => row.id === id);
  const now = rowById(active);
  const keyDown = (event: KeyboardEvent) => {
    const { key, shiftKey } = event;
    const mod = event.metaKey || event.ctrlKey;
    const run = (): (() => void) | undefined => {
      if (mod) {
        const letter = { a: "selectAll", c: "copy", x: "cut", v: "paste" } as const;
        const name = !shiftKey && letter[key.toLowerCase() as keyof typeof letter];
        return name ? () => editing[name]() : undefined;
      }
      if (event.altKey) return undefined;
      const index = rows.findIndex((row) => row.id === active);
      const go = (to: number) => () => {
        const next = rows[Math.max(0, Math.min(rows.length - 1, to))];
        if (next) editing.state.set({ row: next.id });
      };
      switch (key) {
        case " ":
          return () => editing.toggle();
        case "ArrowLeft":
          return () => editing.seekSteps(shiftKey ? -10 : -1);
        case "ArrowRight":
          return () => editing.seekSteps(shiftKey ? 10 : 1);
        case "ArrowUp":
          return go(index - 1);
        case "ArrowDown":
          return go(index + 1);
        case "Home":
          return () => editing.seek(0);
        case "End":
          return () => editing.seek(length);
        case ",":
        case "<":
          return () => editing.seekKey(-1, shiftKey);
        case ".":
        case ">":
          return () => editing.seekKey(1, shiftKey);
        case "k":
        case "K":
          return () => now?.tracks.length === 1 && editing.toggleKey(now.tracks[0] as TrackRef);
        case "Enter":
          return () => {
            if (now?.isGroup) toggleFold(now.id);
            else if (now?.hasCurve) toggleCurve(now.id);
          };
        // Not the entity.
        case "Delete":
        case "Backspace":
          return () => editing.remove();
        case "Escape":
          return keys.length > 0 ? () => editing.select([]) : undefined;
      }
      return undefined;
    };
    const what = run();
    if (!what) return;
    event.preventDefault();
    event.stopPropagation();
    what();
  };
  return (
    <>
      <div
        ref={box}
        {...stylex.props(shared.grow)}
        style={{ display: "grid", minHeight: 0 }}
        onContextMenu={(event) => setContextPoint({ x: event.clientX, y: event.clientY })}
        {...handlers}
      >
        <Timeline
          label={words.timeline(shortClip(clip))}
          rows={rows}
          selected={selected}
          active={active}
          time={liveTime}
          length={length}
          stepDt={stepDt}
          headWidth={196}
          isOver={isOver}
          words={timelineWords}
          toolbar={
            <Button
              look="quiet"
              icon="rotate"
              pressed={loopMode !== "none"}
              disabled={doc.imported !== undefined}
              title={`Cycle loop mode (${loopLabel})`}
              onClick={() =>
                editing.set("clip.loop", (now) => {
                  const { loop: _, ...rest } = now;
                  return nextLoopMode === "none" ? rest : { ...rest, loop: nextLoopMode };
                })
              }
            >
              {loopLabel}
            </Button>
          }
          corner={
            <>
              <IconButton
                icon={playing ? "pause" : "play"}
                label={playing ? words.pause : words.play}
                shortcut="Space"
                onClick={() => editing.toggle()}
              />
              <IconButton
                icon={PREVIOUS}
                label={words.previousKey}
                shortcut=","
                onClick={() => editing.seekKey(-1)}
              />
              <IconButton
                icon={NEXT}
                label={words.nextKey}
                shortcut="."
                onClick={() => editing.seekKey(1)}
              />
              <PlayheadTime editing={editing} stepDt={stepDt} />
            </>
          }
          foot={foot}
          menu={menu}
          head={(shown) => {
            const row = rowById(shown.id) as ClipRow;
            return (
              <RowHead
                editing={editing}
                doc={doc}
                row={row}
                stepDt={stepDt}
                onFold={toggleFold}
                onCurve={toggleCurve}
              />
            );
          }}
          onSeek={(seconds, exact) => editing.seek(seconds, exact)}
          onActivate={(row) => editing.state.set({ row })}
          onSelect={(picked, how) => editing.select(refsOf(doc, rows, picked), how)}
          onAdd={(id, seconds) => editing.insert(rowById(id)?.tracks ?? [], seconds)}
          onDragKeys={(options) => editing.dragKeys(options)}
          onDragLength={() => editing.dragLength()}
          onKeyDown={keyDown}
        />
      </div>
      <MenuAt at={easeInfo !== null ? easingMenuAt : null} onClose={() => setEasingMenuAt(null)}>
        {easeInfo !== null && (
          <MenuChoice
            title="Easing"
            value={easeInfo.current ?? ""}
            items={easeInfo.options.map((id) => ({ value: id, title: easeOptionLabel(id) }))}
            closes
            onChange={(nextEase) => {
              setEasingMenuAt(null);
              editing.setEase(easeInfo.keys, nextEase);
            }}
          />
        )}
      </MenuAt>
      <div {...stylex.props(styles.fieldsWrap)}>
        <ScrollFade style={styles.fields}>
          <ClipFields editing={editing} doc={doc} row={now} />
        </ScrollFade>
      </div>
    </>
  );
}

function PlayheadTime({
  editing,
  stepDt,
}: {
  readonly editing: ClipEditing;
  readonly stepDt: number;
}) {
  const time = useStore(editing.state, (state) => state.time);
  return (
    <span {...stylex.props(styles.now, shared.number, shared.small)}>
      {words.at(shortNumber(time, 3), shortNumber(time / stepDt, 1))}
    </span>
  );
}

/** Only renders when the playhead lands on or leaves a key of this track. */
function RowKeyButton({
  editing,
  doc,
  track,
  stepDt,
}: {
  readonly editing: ClipEditing;
  readonly doc: ClipDoc;
  readonly track: TrackRef;
  readonly stepDt: number;
}) {
  const hasKey = useStore(
    editing.state,
    (state) => closeTime(timesOf(doc, track), state.time, stepDt) !== undefined,
  );
  return (
    <IconButton
      small
      tabIndex={-1}
      icon={hasKey ? FULL_DIAMOND : DIAMOND}
      label={hasKey ? words.removeKey : words.addKey}
      shortcut="K"
      style={hasKey ? styles.hasKey : styles.key}
      onClick={() => editing.toggleKey(track)}
    />
  );
}

/** It stays as it is while the playhead moves. */
const RowHead = memo(function RowHead({
  editing,
  doc,
  row,
  stepDt,
  onFold,
  onCurve,
}: {
  readonly editing: ClipEditing;
  readonly doc: ClipDoc;
  readonly row: ClipRow;
  readonly stepDt: number;
  onFold(id: string): void;
  onCurve(id: string): void;
}) {
  // The keyboard has keys for all of them, and the time line keeps the focus.
  const common = { small: true, tabIndex: -1 } as const;
  const hint = row.issue ?? (row.missing === null ? row.hint : words.noPart(row.missing));
  return (
    <>
      {row.isGroup && (
        <IconButton
          {...common}
          icon="chevron"
          label={row.folded ? t.entities.expand : t.entities.collapse}
          style={row.folded ? styles.chevron : styles.opened}
          onClick={() => onFold(row.id)}
        />
      )}
      <span
        title={hint}
        {...stylex.props(
          styles.title,
          row.nested && styles.nested,
          row.icon !== undefined && styles.moment,
          row.issue !== undefined ? styles.error : row.missing !== null && styles.warning,
        )}
        onClick={() => activate(editing, row)}
        onDoubleClick={() => row.isGroup && onFold(row.id)}
      >
        {row.icon && <Icon name={row.icon} size={14} />}
        <span {...stylex.props(shared.ellipsis)}>{row.title}</span>
      </span>
      {row.issue !== undefined && (
        <span title={row.issue} role="img" aria-label={row.issue} {...stylex.props(styles.problem)}>
          <Icon name="problem" size={12} />
        </span>
      )}
      {row.hasCurve && (
        <IconButton
          {...common}
          icon={CURVE}
          label={row.curve ? words.hideCurve : words.showCurve}
          pressed={row.curve !== undefined}
          onClick={() => onCurve(row.id)}
        />
      )}
      {!row.isGroup &&
        (row.readOnly ? (
          <span
            title={words.imported}
            role="img"
            aria-label={words.imported}
            {...stylex.props(styles.lock)}
          >
            <Icon name="lock" size={12} />
          </span>
        ) : (
          <RowKeyButton
            editing={editing}
            doc={doc}
            track={row.tracks[0] as TrackRef}
            stepDt={stepDt}
          />
        ))}
    </>
  );
});

/** Tracks for what happens at a moment. Property tracks begin beside their fields. */
const AddTrack = memo(function AddTrack({ editing }: { readonly editing: ClipEditing }) {
  const editor = useEditor();
  return (
    <Popover
      label={words.addTrack}
      ownScroll
      trigger={
        <Button look="quiet" icon="plus">
          {words.addTrack}
        </Button>
      }
    >
      {(close) => {
        const { events, markers, sounds, effects, clips } = words.sections;
        const open = editor.document;
        const isPlayer = (id: string) =>
          open.kind === "ok" &&
          AnimationPlayer.name in (open.resolved.entities.get(id)?.components ?? {});
        const files = (asset: string, section: "sounds" | "effects", group: string): PickerItem[] =>
          assetsOfKind(editor, asset).map((path) => ({
            id: `${section}:${path}`,
            title: path,
            group,
          }));
        const items: PickerItem[] = [
          { id: "markers", title: words.marker, group: markers },
          ...editor.project.animationEvents.map(({ name }) => ({
            id: `events:${name}`,
            title: name,
            group: events,
          })),
          ...[...editing.parts].flatMap(([part, id]) =>
            part !== "" && isPlayer(id) ? [{ id: `clips:${part}`, title: part, group: clips }] : [],
          ),
          ...files("sound", "sounds", sounds),
          ...files("particle", "effects", effects),
        ];
        return (
          <Picker
            items={items}
            placeholder={words.searchTrack}
            empty={words.noTrack}
            onPick={(id) => {
              close();
              const [section, ...rest] = id.split(":");
              const name = rest.join(":");
              const [selected] = editor.ui.state.selection;
              const part = (selected !== undefined && editing.partOf(selected)) || "";
              if (section === "events") editing.addTrack(section, { event: name, part }, {});
              else if (section === "markers") editing.addTrack(section, { part }, "marker");
              else if (section === "clips") editing.addTrack(section, { part: name }, "");
              else editing.addTrack(section as "sounds" | "effects", { part }, name);
            }}
          />
        );
      }}
    </Popover>
  );
});
