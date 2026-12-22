import type { LogLevel, LogRecord } from "@takten/log";
import { replayEventKinds, type ReplayEvent } from "@takten/report";
import * as stylex from "@stylexjs/stylex";
import { useDebouncedValue } from "@tanstack/react-pacer";
import { useVirtualizer } from "@tanstack/react-virtual";
import { type CSSProperties, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { SourceFrame, SourceStack } from "../../sources";
import {
  Badge,
  Button,
  Empty,
  IconButton,
  PanelToolbar,
  Row,
  SearchInput,
  Select,
  shared,
  Tooltip,
  useScrollFade,
} from "../../ui";
import { color, space } from "../../ui/tokens.stylex";
import { openCodeLocation } from "../codeIntel";
import { useEditor, useSession } from "../hooks";
import { t } from "../messages";
import { useProblems } from "../panels/problems";
import type { PlayService } from "../play/plugin";
import { playEvents } from "../play/replayEvents";
import type { PlayRun } from "../play/run";
import { useSettledPlay } from "../play/settled";
import { useStore } from "../store";
import {
  canJumpToStep,
  messageOf,
  missingFile,
  pruneExpanded,
  rawMessageOf,
  textOf,
  type ConsoleLog,
  type LogEntry,
  type LogPlace,
  type PlayRange,
  stepOf,
} from "./log";

const LEVELS: readonly LogLevel[] = ["trace", "debug", "info", "warning", "error", "fatal"];

const styles = stylex.create({
  panel: { display: "flex", flexDirection: "column", height: "100%", minHeight: 0 },
  // Their names stay whole beside another panel.
  quietSelect: {
    backgroundColor: {
      default: "transparent",
      ":hover": color.hover,
      ":focus": color.field,
      "[aria-expanded=true]": color.pressed,
    },
    boxShadow: {
      default: "none",
      ":hover": `inset 0 0 0 1px ${color.line}`,
      ":focus": `inset 0 0 0 1px ${color.accent}`,
    },
  },
  level: { width: 84, minWidth: 64 },
  from: { width: 128, minWidth: 106 },
  category: { width: 148, minWidth: 88 },
  search: { maxWidth: 320 },
  list: {
    flexGrow: 1,
    minHeight: 0,
    containerType: "inline-size",
    paddingInline: space.s,
    paddingBottom: space.s,
    overflowX: "hidden",
    overflowY: "auto",
  },
  items: { position: "relative" },
  item: { position: "absolute", top: 0, insetInline: 0 },
  row: {
    display: "grid",
    gridTemplateColumns: {
      default:
        "20px 88px minmax(0, 1fr) var(--console-meta, auto) 52px var(--console-frame, minmax(0, min(160px, 20cqi)))",
      "@container (max-width: 480px)":
        "20px 64px minmax(0, 2fr) var(--console-meta, auto) 52px var(--console-frame-narrow, minmax(0, 0.7fr))",
    },
    alignItems: "center",
    gap: space.m,
    width: "100%",
    paddingInline: space.m,
    cursor: "pointer",
  },
  eventRow: { display: "flex", gap: space.m, alignItems: "center", paddingInline: space.m },
  currentEvent: { backgroundColor: color.accentSoft },
  eventKind: { minWidth: 74, color: color.muted },
  eventStep: { minWidth: 54, justifyContent: "flex-end" },
  entryCategory: { minWidth: 0, whiteSpace: "nowrap", color: color.muted },
  message: { flex: "1 1 0", minWidth: 0 },
  metaGroup: {
    justifySelf: "end",
    display: "inline-flex",
    alignItems: "center",
    gap: space.s,
    whiteSpace: "nowrap",
  },
  meta: { flexShrink: 0, whiteSpace: "nowrap" },
  place: { flexShrink: 0, whiteSpace: "nowrap", textAlign: "end", color: color.muted },
  frameCell: { justifySelf: "end", minWidth: 0, maxWidth: "100%", overflow: "hidden" },
  frameBtn: {
    display: "block",
    maxWidth: "100%",
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    textAlign: "end",
  },
  quiet: { color: color.muted },
  warning: { color: color.warning },
  error: { color: color.error },
  details: {
    display: "grid",
    gap: space.s,
    paddingInlineStart: 36,
    paddingInlineEnd: space.l,
    paddingBlock: space.s,
    userSelect: "text",
    cursor: "text",
  },
  text: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
  pair: { display: "flex", gap: space.l },
});

/** How its text looks; information is the usual. */
const toneOf = (level: LogLevel) =>
  isError(level)
    ? styles.error
    : level === "warning"
      ? styles.warning
      : level !== "info" && styles.quiet;

const isError = (level: LogLevel) => LEVELS.indexOf(level) >= LEVELS.indexOf("error");

/** The properties that the text does not show. */
const detailsOf = ({ properties, rawMessage }: LogRecord) =>
  Object.entries(properties).filter(
    ([name, value]) =>
      name !== "step" && !(value instanceof Error) && !String(rawMessage).includes(`{${name}}`),
  );

/** By stack: the same line logs again and again. */
interface CachedSource {
  readonly promise: Promise<SourceStack>;
  resolved?: SourceStack;
}

const sourceCache = new Map<string, CachedSource>();
const sourceListeners = new Set<() => void>();

function notifySourceResolved(): void {
  for (const listener of sourceListeners) listener();
}

function entryMetaWidth(entry: LogEntry): number {
  const hasCount = entry.count > 1;
  const step = stepOf(entry);
  if (!hasCount && step === null) return 0;
  const countW = hasCount ? Math.max(16, String(entry.count).length * 7 + 12) : 0;
  const stepW = step !== null ? String(step).length * 8 + 4 : 0;
  return countW + (hasCount && step !== null ? 4 : 0) + stepW;
}

function useSource(stack: string): SourceStack | null {
  const { service } = useEditor();
  const [source, setSource] = useState<SourceStack | null>(
    () => sourceCache.get(stack)?.resolved ?? null,
  );
  useEffect(() => {
    const existing = sourceCache.get(stack);
    if (existing?.resolved !== undefined) {
      setSource((prev) => (prev === existing.resolved ? prev : (existing.resolved ?? null)));
      return;
    }
    let gone = false;
    const entry: CachedSource = existing ?? {
      promise: service.post("/_editor/stack", { stack }) as Promise<SourceStack>,
    };
    if (!existing) sourceCache.set(stack, entry);
    entry.promise.then(
      (found) => {
        if (entry.resolved === undefined) {
          entry.resolved = found;
          if (found.main !== null) notifySourceResolved();
        }
        if (!gone) setSource(found);
      },
      // While the service is away. The text is worth showing without its line.
      () => sourceCache.delete(stack),
    );
    return () => void (gone = true);
  }, [service, stack]);
  return source;
}

function frameLabel(frame: SourceFrame): string {
  return frame.column !== undefined
    ? `${frame.file}:${frame.line}:${frame.column}`
    : `${frame.file}:${frame.line}`;
}

function Frame({
  frame,
  truncate = false,
}: {
  readonly frame: SourceFrame;
  readonly truncate?: boolean;
}) {
  const editor = useEditor();
  return (
    <Tooltip text={t.console.openSource}>
      <Button
        look="link"
        style={[shared.code, truncate && styles.frameBtn]}
        onClick={() => {
          if (!/^(?:\/|[A-Za-z]:[\\/])/.test(frame.file)) {
            openCodeLocation(editor, {
              file: frame.file,
              line: frame.line,
              ...(frame.column !== undefined ? { column: frame.column } : {}),
            });
            return;
          }
          void editor.attempt(editor.service.post("/_editor/open", { at: frame.at }));
        }}
      >
        {frameLabel(frame)}
      </Button>
    </Tooltip>
  );
}

export function ConsoleEntryRow({
  entry,
  run,
  range,
  open,
  onToggle,
}: {
  readonly entry: LogEntry;
  readonly run: PlayRun | null;
  readonly range: PlayRange | null;
  readonly open: boolean;
  onToggle(): void;
}) {
  const editor = useEditor();
  const { record, place, stack } = entry;
  const source = useSource(stack);
  const details = detailsOf(record);
  const step = stepOf(entry);
  const jumpStep = canJumpToStep(entry, range);
  return (
    <>
      <Row
        style={styles.row}
        onClick={(event) => {
          const target = event.target as Element | null;
          if (target?.closest("button, a, [role=button]")) return;
          const selected = event.currentTarget.ownerDocument.defaultView
            ?.getSelection?.()
            ?.toString();
          if (selected) return;
          onToggle();
        }}
      >
        <IconButton
          small
          icon={open ? "down" : "chevron"}
          label={open ? t.entities.collapse : t.entities.expand}
          aria-expanded={open}
          onClick={onToggle}
        />
        <span
          {...stylex.props(styles.entryCategory, shared.ellipsis)}
          title={record.category.join(".")}
        >
          {record.category.slice(1).join(".") || record.category[0]}
        </span>
        <div data-selectable="true" style={{ display: "contents" }}>
          <span {...stylex.props(styles.message, shared.ellipsis, toneOf(record.level))}>
            {messageOf(record)}
          </span>
        </div>
        <span {...stylex.props(styles.metaGroup)}>
          {entry.count > 1 && <Badge look="subtle">{entry.count}</Badge>}
          {jumpStep !== null && run !== null ? (
            <Tooltip text={t.console.jumpToStep(jumpStep)}>
              <Button
                look="link"
                style={shared.number}
                aria-label={t.console.jumpToStep(jumpStep)}
                onClick={() => {
                  try {
                    run.seek(jumpStep);
                  } catch (error) {
                    editor.report(error);
                  }
                }}
              >
                {step}
              </Button>
            </Tooltip>
          ) : (
            step !== null && (
              <span
                {...stylex.props(shared.number, shared.muted, styles.meta)}
                title={t.console.step}
              >
                {step}
              </span>
            )
          )}
        </span>
        <span {...stylex.props(styles.place)}>{t.console.place[place]}</span>
        <span {...stylex.props(styles.frameCell)}>
          {source?.main && <Frame frame={source.main} truncate />}
        </span>
      </Row>
      {open && (
        <div data-selectable="true" {...stylex.props(styles.details, shared.code)}>
          <pre {...stylex.props(styles.text)}>{rawMessageOf(record)}</pre>
          {details.length > 0 && (
            <dl>
              {details.map(([name, value]) => (
                <div key={name} {...stylex.props(styles.pair)}>
                  <dt {...stylex.props(shared.muted)}>{name}</dt>
                  <dd data-selectable="true" {...stylex.props(styles.text)}>
                    {textOf(value)}
                  </dd>
                </div>
              ))}
            </dl>
          )}
          {source?.frames.map((frame) => (
            <div key={frame.at} {...stylex.props(styles.pair)}>
              <Frame frame={frame} />
              <span data-selectable="true" {...stylex.props(shared.muted)}>
                {frame.name}
              </span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/** Fatal is an error as well, and nothing to filter for. */
const LEVEL_ITEMS = (["trace", "debug", "info", "warning", "error"] as const).map((value) => ({
  value,
  title: t.console.levels[value],
}));

const PLACE_ITEMS: readonly { readonly value: LogPlace | "" | "events"; readonly title: string }[] =
  [
    { value: "", title: t.console.everywhere },
    ...(["editor", "edit", "play"] as const).map((value) => ({
      value,
      title: t.console.place[value],
    })),
  ];

function ReplayEventRow({ event, run }: { event: ReplayEvent; run: PlayRun }) {
  const editor = useEditor();
  const { step, target, kind, label } = event;
  const title = kind === "fault" ? t.play.faulted(step, target) : t.console.jumpToStep(target);
  return (
    <Row style={[styles.eventRow, run.state.state.step === target && styles.currentEvent]}>
      <Button
        look="link"
        style={[shared.number, styles.eventStep]}
        title={title}
        aria-label={title}
        aria-current={run.state.state.step === target ? "step" : undefined}
        disabled={!run.state.state.playback.canSeek}
        onClick={(click) => {
          try {
            click.currentTarget.scrollIntoView({ block: "center", inline: "nearest" });
            run.requestSeek(target);
          } catch (error) {
            editor.report(error);
          }
        }}
      >
        {step}
        {target !== step && ` → ${target}`}
      </Button>
      <span {...stylex.props(styles.eventKind)}>{t.console.eventKind[kind]}</span>
      <span
        {...stylex.props(shared.ellipsis, styles.message, kind === "fault" && styles.error)}
        title={label}
      >
        {label}
      </span>
      {event.evidence === "derived" && (
        <span {...stylex.props(shared.muted)}>{t.console.derived}</span>
      )}
      {event.entity && event.file && editor.canOpen(event.file) && (
        <Button
          look="link"
          style={styles.frameBtn}
          onClick={() => {
            if (event.file) editor.open(event.file);
          }}
        >
          {event.file}
        </Button>
      )}
    </Row>
  );
}

export function ConsolePanel({
  log,
  play,
}: {
  readonly log: ConsoleLog;
  readonly play: PlayService;
}) {
  const entries = useStore(log.state, (state) => state.entries);
  const run = useStore(play.state, (state) => state.run);
  const playState = useSettledPlay(run);
  const [level, setLevel] = useState<LogLevel>("info");
  const [place, setPlace] = useState<LogPlace | "" | "events">("");
  const [kind, setKind] = useState<ReplayEvent["kind"] | "">("");
  const events = run !== null && place === "events";
  const observations = useMemo(
    () => (events ? playEvents(run, kind || undefined) : []),
    [events, run, kind, playState?.revision],
  );
  const [category, setCategory] = useState("");
  const [text, setText] = useState("");
  const [debouncedText] = useDebouncedValue(text, { wait: 100 });
  const query = text === "" ? "" : debouncedText;
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set());
  useEffect(() => {
    setExpanded((prev) => pruneExpanded(prev, entries));
  }, [entries]);
  const toggleExpanded = (id: number) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const list = useRef<HTMLDivElement>(null);
  const listRef = useScrollFade(list, "y");
  const atEnd = useRef(true);
  const categories = useMemo(
    () => [...new Set(entries.map(({ record }) => record.category.join(".")))].sort(),
    [entries],
  );
  const [sourceVersion, setSourceVersion] = useState(0);
  useEffect(() => {
    const onResolved = () => setSourceVersion((v) => v + 1);
    sourceListeners.add(onResolved);
    return () => {
      sourceListeners.delete(onResolved);
    };
  }, []);
  const shown = useMemo(() => {
    const wanted = query.toLowerCase();
    if (events)
      return observations.filter((event) => !wanted || event.label.toLowerCase().includes(wanted));
    return entries.filter(
      ({ record, place: from }) =>
        LEVELS.indexOf(record.level) >= LEVELS.indexOf(level) &&
        (place === "" || place === "events" || from === place) &&
        (category === "" || record.category.join(".") === category) &&
        (wanted === "" || messageOf(record).toLowerCase().includes(wanted)),
    );
  }, [entries, level, place, category, query, events, observations]);
  const listVars = useMemo(() => {
    let metaWidth = 0;
    let frameWidth = 0;
    for (const entry of shown) {
      if ("kind" in entry) continue;
      const mw = entryMetaWidth(entry);
      if (mw > metaWidth) metaWidth = mw;
      const main = sourceCache.get(entry.stack)?.resolved?.main;
      if (main) {
        const fw = Math.ceil(frameLabel(main).length * 7.2 + 8);
        if (fw > frameWidth) frameWidth = fw;
      }
    }
    const cappedFrame = Math.min(240, frameWidth);
    return {
      "--console-meta": `${metaWidth}px`,
      "--console-frame": cappedFrame > 0 ? `minmax(0, min(${cappedFrame}px, 20cqi))` : "0px",
      "--console-frame-narrow": cappedFrame > 0 ? "minmax(0, 0.7fr)" : "0px",
    } as CSSProperties;
  }, [shown, sourceVersion]);
  const virtualizer = useVirtualizer({
    count: shown.length,
    getScrollElement: () => list.current,
    estimateSize: () => 26,
    getItemKey: (index) => {
      const item = shown[index];
      return item && "id" in item ? item.id : `event-${index}`;
    },
    overscan: 10,
  });
  useLayoutEffect(() => {
    if (atEnd.current && shown.length > 0) {
      virtualizer.scrollToIndex(shown.length - 1, { align: "end" });
    }
  }, [shown, virtualizer]);

  return (
    <div {...stylex.props(styles.panel)}>
      <PanelToolbar label={t.console.title} style={shared.panelBar}>
        {!events && (
          <Select
            label={t.console.level}
            value={level}
            items={LEVEL_ITEMS}
            style={[styles.quietSelect, styles.level]}
            onChange={setLevel}
          />
        )}
        <Select
          label={t.console.from}
          value={!run && place === "events" ? "" : place}
          items={run ? [...PLACE_ITEMS, { value: "events", title: t.console.replay }] : PLACE_ITEMS}
          style={[styles.quietSelect, styles.from]}
          onChange={setPlace}
        />
        {events ? (
          <Select
            label={t.console.category}
            value={kind}
            style={[styles.quietSelect, styles.category]}
            items={[
              { value: "", title: t.console.allEvents },
              ...replayEventKinds.map((value) => ({ value, title: t.console.eventKind[value] })),
            ]}
            onChange={setKind}
          />
        ) : (
          <Select
            label={t.console.category}
            value={category}
            items={[
              { value: "", title: t.console.allCategories },
              ...categories.map((name) => ({ value: name, title: name })),
            ]}
            style={[styles.quietSelect, styles.category]}
            onChange={setCategory}
          />
        )}
        <SearchInput
          label={t.console.search}
          placeholder={events ? t.console.searchEvents : t.console.search}
          style={styles.search}
          clearLabel={t.app.clearSearch}
          value={text}
          onChange={setText}
        />
        {!events && (
          <IconButton
            icon="trash"
            label={t.console.clearTooltip}
            onClick={() => {
              setExpanded(new Set());
              log.clear();
            }}
          />
        )}
      </PanelToolbar>
      {shown.length === 0 ? (
        <Empty>{events ? t.console.noEvents : t.console.empty}</Empty>
      ) : (
        <div
          ref={listRef}
          {...stylex.props(styles.list)}
          onScroll={({ currentTarget: { scrollTop, scrollHeight, clientHeight } }) => {
            atEnd.current = scrollTop + clientHeight >= scrollHeight - 4;
          }}
        >
          <ul
            {...stylex.props(styles.items)}
            style={{ ...listVars, height: virtualizer.getTotalSize() }}
          >
            {virtualizer.getVirtualItems().map((virtualRow) => {
              const entry = shown[virtualRow.index];
              if (!entry) return null;
              return (
                <li
                  key={virtualRow.key}
                  data-index={virtualRow.index}
                  ref={virtualizer.measureElement}
                  {...stylex.props(styles.item)}
                  style={{ transform: `translateY(${virtualRow.start}px)` }}
                >
                  {"kind" in entry ? (
                    run && <ReplayEventRow run={run} event={entry} />
                  ) : (
                    <ConsoleEntryRow
                      entry={entry}
                      run={run}
                      range={playState}
                      open={expanded.has(entry.id)}
                      onToggle={() => toggleExpanded(entry.id)}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}

export function ConsoleBadge({ log }: { readonly log: ConsoleLog }) {
  const entries = useStore(log.state, (state) => state.entries);
  const problems = useProblems();
  const assets = useSession((state) => state.assets);
  /** A file that is not there only matters as long as something names it. */
  const matters = (record: LogRecord) => {
    const file = missingFile(record);
    return (
      file === null ||
      assets.includes(file) ||
      problems.some(({ message }) => message === t.problems.missingAsset(file))
    );
  };
  const errors = entries.filter(
    ({ record, past, place }) =>
      isError(record.level) && !past && (place !== "edit" || matters(record)),
  ).length;
  return errors === 0 ? null : <Badge tone="error">{errors}</Badge>;
}
