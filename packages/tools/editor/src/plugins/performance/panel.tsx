import { Debug, type FrameTiming } from "@takten/debug";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";

import { t, useEditor, type PlayRun, type PlayService } from "../../client/api";
import { useSettledPlay, useStore } from "../../client/api";
import { Button, Empty, PanelToolbar, ScrollFade, Tabs, shared } from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import { FrameBars } from "./bars";
import {
  formatBytes,
  formatMs,
  FRAME_BUDGET_MS,
  FRAME_SEVERE_MS,
  slowestFrameIndex,
} from "./format";
import { FrameDebuggerView } from "./frameDebuggerView";
import { DeviceFrames } from "./deviceFrames";

type PerformanceTabId = "profiler" | "frameDebugger" | "device";

/** How often the panel redraws while the game is running (4 Hz, paused while hidden). */
const REFRESH_MS = 250;

/** Of the panel, wherever it is. */
const WIDE = "@container (min-width: 520px)";

const styles = stylex.create({
  panel: {
    height: "100%",
    minHeight: 0,
    containerType: "inline-size",
    backgroundColor: color.panel,
    color: color.ink,
    cursor: "default",
  },
  tabs: { height: "100%" },
  /** The table is what it is for, and needs height more than width. */
  content: {
    display: "grid",
    gridTemplateColumns: { default: "minmax(0, 1fr)", [WIDE]: "minmax(0, 3fr) minmax(300px, 2fr)" },
    gridTemplateRows: { default: "auto auto minmax(0, 1fr)", [WIDE]: "auto minmax(0, 1fr)" },
    gap: space.s,
    height: "100%",
    paddingBottom: space.s,
  },
  summary: {
    flexWrap: "wrap",
    columnGap: space.l,
    rowGap: space.xs,
    backgroundColor: color.panel,
  },
  metrics: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    columnGap: space.xl,
    rowGap: space.xs,
    // With less room, the button goes below.
    flex: "1 1 320px",
    minWidth: 0,
    minHeight: size.control,
  },
  slowest: { marginInlineStart: "auto" },
  metric: {
    display: "inline-flex",
    alignItems: "baseline",
    gap: space.s,
    whiteSpace: "nowrap",
  },
  value: { fontWeight: font.strong, userSelect: "text", cursor: "text" },
  selectableText: { userSelect: "text", cursor: "text" },
  warn: { color: color.warning },
  severe: { color: color.error },
  tableWrap: {
    gridColumn: { default: "1", [WIDE]: "2" },
    gridRow: { default: "3", [WIDE]: "1 / -1" },
    minHeight: 0,
    overflowY: "auto",
    paddingInline: size.inset,
    "--fade-top-inset": size.row,
  },
  table: {
    width: "100%",
    borderCollapse: "collapse",
    tableLayout: "fixed",
  },
  head: {
    position: "sticky",
    top: 0,
    zIndex: 1,
    height: size.row,
    backgroundColor: color.rail,
    color: color.muted,
    fontSize: size.small,
    fontWeight: font.regular,
    textAlign: "start",
    paddingBlock: space.xs,
    paddingInline: space.s,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    whiteSpace: "nowrap",
    cursor: "default",
  },
  numCol: { width: 76, textAlign: "end" },
  row: {
    height: size.row,
    scrollMarginTop: 26,
    borderRadius: radius.control,
    backgroundColor: {
      default: "transparent",
      ":hover": color.hover,
      ":focus-visible": color.accentSoft,
    },
    cursor: "default",
  },
  disabledRow: { color: color.muted },
  cell: {
    paddingInline: space.s,
    paddingBlock: space.xs,
    whiteSpace: "nowrap",
  },
  nameCell: {
    display: "flex",
    alignItems: "center",
    gap: space.m,
    minWidth: 0,
  },
  phase: {
    flexShrink: 0,
    color: color.muted,
    fontSize: size.small,
  },
  numCell: {
    textAlign: "end",
    paddingInline: space.s,
    paddingBlock: space.xs,
    whiteSpace: "nowrap",
  },
});

function Metric({
  label,
  value,
  tone,
}: {
  readonly label: string;
  readonly value: string;
  readonly tone?: "warn" | "severe" | undefined;
}) {
  return (
    <span {...stylex.props(styles.metric)}>
      <span {...stylex.props(shared.muted, shared.small)}>{label}</span>
      <span
        data-selectable="true"
        {...stylex.props(
          shared.number,
          styles.value,
          tone === "warn" && styles.warn,
          tone === "severe" && styles.severe,
        )}
      >
        {value}
      </span>
    </span>
  );
}

function SystemTable({ rows }: { readonly rows: readonly FrameTiming[] }) {
  const [focused, setFocused] = useState(0);
  const bodyRef = useRef<HTMLTableSectionElement>(null);
  const activeIndex = rows.length === 0 ? -1 : Math.min(focused, rows.length - 1);

  const onRowKeyDown = (index: number, event: KeyboardEvent<HTMLTableRowElement>) => {
    let next: number | null = null;
    if (event.key === "ArrowDown") next = Math.min(rows.length - 1, index + 1);
    else if (event.key === "ArrowUp") next = Math.max(0, index - 1);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = rows.length - 1;
    if (next === null || next === index) return;
    event.preventDefault();
    setFocused(next);
    const target = bodyRef.current?.rows[next];
    target?.focus();
  };

  return (
    <ScrollFade axis="y" inset style={styles.tableWrap}>
      <table {...stylex.props(styles.table)} aria-label={t.performance.system}>
        <thead>
          <tr>
            <th scope="col" {...stylex.props(styles.head)}>
              {t.performance.system}
            </th>
            <th scope="col" {...stylex.props(styles.head, styles.numCol)}>
              {t.performance.frameHeader}
            </th>
            <th scope="col" {...stylex.props(styles.head, styles.numCol)}>
              {t.performance.averageHeader}
            </th>
          </tr>
        </thead>
        <tbody ref={bodyRef}>
          {rows.map((row, index) => {
            const key = `${row.phase}/${row.name}`;
            const phaseLabel = t.performance.phases[row.phase] ?? row.phase;
            const tone =
              row.ms > FRAME_SEVERE_MS
                ? styles.severe
                : row.ms > FRAME_BUDGET_MS
                  ? styles.warn
                  : false;
            return (
              <tr
                key={key}
                tabIndex={index === activeIndex ? 0 : -1}
                onFocus={() => setFocused(index)}
                onKeyDown={(event) => onRowKeyDown(index, event)}
                {...stylex.props(styles.row, shared.focus, !row.enabled && styles.disabledRow)}
              >
                <td {...stylex.props(styles.cell)}>
                  <div {...stylex.props(styles.nameCell)}>
                    <span
                      data-selectable="true"
                      title={row.name}
                      {...stylex.props(shared.ellipsis, styles.selectableText)}
                    >
                      {row.name}
                    </span>
                    <span {...stylex.props(styles.phase)}>
                      {row.enabled ? phaseLabel : t.performance.disabled}
                    </span>
                  </div>
                </td>
                <td
                  data-selectable="true"
                  {...stylex.props(styles.numCell, shared.number, styles.selectableText, tone)}
                >
                  {formatMs(row.ms)}
                </td>
                <td
                  data-selectable="true"
                  {...stylex.props(
                    styles.numCell,
                    shared.number,
                    shared.muted,
                    styles.selectableText,
                  )}
                >
                  {formatMs(row.usualMs)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </ScrollFade>
  );
}

function ProfilerTab({ run }: { readonly run: PlayRun }) {
  const editor = useEditor();
  const playState = useSettledPlay(run);
  const [tick, setTick] = useState(0);
  const [hoveringBars, setHoveringBars] = useState(false);
  const [selected, setSelected] = useState<{
    readonly run: PlayRun;
    readonly id: number;
    readonly step: number;
  } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const running = playState?.mode === "running";

  const debug = run.app.tryGet(Debug);
  // Repaint only when a new sample has been committed, at most four times a second.
  useEffect(() => {
    if (!debug || !running || hoveringBars) return;
    const doc = rootRef.current?.ownerDocument ?? document;
    let next = 0;
    return debug.timings.onRecorded(() => {
      const now = performance.now();
      if (doc.hidden || now < next) return;
      next = now + REFRESH_MS;
      setTick((n) => n + 1);
    });
  }, [debug, running, hoveringBars]);

  // Clear explicit selection when resuming so live frames follow again.
  useEffect(() => {
    if (running) setSelected(null);
  }, [running]);

  if (!playState || !debug) {
    return (
      <div ref={rootRef}>
        <Empty>{t.performance.unavailable}</Empty>
      </div>
    );
  }

  const history = debug.timings.frames;
  if (history.length === 0) {
    return (
      <div ref={rootRef}>
        <Empty>{t.performance.waiting}</Empty>
      </div>
    );
  }

  // Resolve which frame index to display: explicit pick, paused step, or newest live frame.
  const activePick =
    selected && selected.run === run && selected.step === playState.step ? selected : null;
  let shownIndex = activePick ? history.indexOfId(activePick.id) : -1;
  if (shownIndex < 0 && playState.mode === "paused") {
    shownIndex = history.indexOfStep(playState.step);
  }
  if (shownIndex < 0) shownIndex = history.length - 1;

  const shown = history.frameAt(shownIndex);
  const rows = history.timingsAt(shownIndex);
  const selectedFrame = debug.frame3D(shown.id)!;

  const selectIndex = (index: number) => {
    if (index < 0 || index >= history.length) return;
    const frame = history.frameAt(index);
    const canSeek = !frame.stale && frame.step >= playState.first && frame.step <= playState.end;
    if (canSeek) {
      setSelected({ run, id: frame.id, step: frame.step });
      try {
        run.seek(frame.step);
      } catch (error) {
        editor.report(error);
      }
    } else {
      setSelected({ run, id: frame.id, step: playState.step });
      if (running) run.pause();
    }
  };

  const cpuTone =
    shown.cpuMs > FRAME_SEVERE_MS ? "severe" : shown.cpuMs > FRAME_BUDGET_MS ? "warn" : undefined;
  const stepText =
    shown.steps > 1 ? t.performance.multiStep(shown.step, shown.steps) : String(shown.step);

  return (
    <div ref={rootRef} {...stylex.props(styles.content)}>
      <PanelToolbar label={t.performance.tabs.profiler} style={styles.summary}>
        <div {...stylex.props(styles.metrics)}>
          <Metric label={t.performance.frame} value={`${formatMs(shown.intervalMs)} ms`} />
          <Metric
            label={t.performance.fps}
            value={shown.intervalMs > 0 ? String(Math.round(1000 / shown.intervalMs)) : "0"}
          />
          <Metric label={t.performance.cpu} value={`${formatMs(shown.cpuMs)} ms`} tone={cpuTone} />
          <Metric
            label={t.performance.step}
            value={shown.stale ? `${stepText} · ${t.performance.stale}` : stepText}
          />
          {selectedFrame.gpuMs !== undefined && (
            <Metric label="GPU" value={formatMs(selectedFrame.gpuMs) + " ms"} />
          )}
          <Metric label={t.performance.draws} value={String(selectedFrame.draws)} />
          <Metric
            label={t.performance.textureMemory}
            value={formatBytes(selectedFrame.textureBytes)}
          />
          <Metric label={t.performance.entities} value={String(selectedFrame.entities)} />
        </div>
        <Button
          look="quiet"
          style={styles.slowest}
          onClick={() => {
            const idx = slowestFrameIndex(history);
            if (idx >= 0) selectIndex(idx);
          }}
        >
          {t.performance.slowest}
        </Button>
      </PanelToolbar>
      <FrameBars
        history={history}
        selectedIndex={running && !activePick ? -1 : shownIndex}
        version={tick}
        onSelect={selectIndex}
        onClear={() => setSelected(null)}
        onHoverChange={setHoveringBars}
      />
      <SystemTable rows={rows} />
    </div>
  );
}

/** Per-frame profiler panel: summary totals, 600-frame bar chart, system breakdown, and on-demand frame debugger. */
export function PerformancePanel({ play }: { readonly play: PlayService }) {
  const run = useStore(play.state, (state) => state.run);
  const [tab, setTab] = useState<PerformanceTabId>("profiler");

  return (
    <div {...stylex.props(styles.panel)}>
      <Tabs
        label={t.performance.title}
        onPanel
        ownScroll
        shown={tab}
        style={styles.tabs}
        onShow={(id) => setTab(id as PerformanceTabId)}
        tabs={[
          { id: "profiler", title: t.performance.tabs.profiler },
          { id: "frameDebugger", title: t.performance.tabs.frameDebugger, icon: "frame" },
          { id: "device", title: "Device Frames" },
        ]}
      >
        {tab === "profiler" &&
          (run ? <ProfilerTab run={run} /> : <Empty>{t.performance.notRunning}</Empty>)}
        {tab === "frameDebugger" && <FrameDebuggerView run={run} />}
        <div hidden={tab !== "device"} {...stylex.props(styles.tabs)}>
          <DeviceFrames play={play} run={run} />
        </div>
      </Tabs>
    </div>
  );
}
