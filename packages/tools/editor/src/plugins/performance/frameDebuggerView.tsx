import { Render, type BatchBreakReason } from "@takten/render";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useMemo, useRef, useState } from "react";

import type { PlayRun } from "../../client/api";
import { t, useStore } from "../../client/api";
import { Button, Empty, PanelToolbar, ScrollFade, Select, shared } from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import { formatBytes } from "./format";
import { LightingView } from "./lightingView";
import {
  filterBatchBreaks,
  formatCaptureTime,
  formatOptionalMs,
  formatResolution,
  FrameDebuggerController,
  type FrameDebuggerSnapshot,
  type FrameDebuggerUnavailableReason,
} from "./frameDebugger";

const styles = stylex.create({
  root: {
    display: "flex",
    flexDirection: "column",
    height: "100%",
    minHeight: 0,
    backgroundColor: color.panel,
    color: color.ink,
    cursor: "default",
  },
  toolbar: {
    flexWrap: "wrap",
    gap: space.m,
    backgroundColor: color.panel,
  },
  status: {
    marginInlineStart: "auto",
    color: color.muted,
    fontSize: size.small,
    whiteSpace: "nowrap",
    userSelect: "text",
  },
  errorText: {
    color: color.error,
    fontSize: size.small,
    userSelect: "text",
    cursor: "text",
  },
  selectableText: {
    userSelect: "text",
    cursor: "text",
  },
  scrollBody: {
    flex: "1 1 0",
    minHeight: 0,
    overflowY: "auto",
    paddingInline: size.inset,
    paddingBottom: space.l,
    display: "flex",
    flexDirection: "column",
    gap: space.l,
    "--fade-top-inset": size.row,
  },
  summaryStrip: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    columnGap: space.xl,
    rowGap: space.xs,
    marginTop: space.s,
    padding: space.m,
    borderRadius: radius.control,
    backgroundColor: color.field,
  },
  metric: {
    display: "inline-flex",
    alignItems: "baseline",
    gap: space.s,
    whiteSpace: "nowrap",
  },
  metricValue: {
    fontWeight: font.strong,
    userSelect: "text",
    cursor: "text",
  },
  metricWarn: {
    color: color.warning,
  },
  uiStrip: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    columnGap: space.xl,
    rowGap: space.xs,
    padding: space.m,
    borderRadius: radius.control,
    backgroundColor: color.field,
  },
  section: {
    display: "flex",
    flexDirection: "column",
    gap: space.xs,
    minWidth: 0,
  },
  sectionHead: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: space.m,
    minHeight: size.row,
  },
  sectionTitle: {
    fontSize: size.small,
    fontWeight: font.strong,
    color: color.muted,
    textTransform: "uppercase",
    marginInlineEnd: "auto",
  },
  filterSelect: {
    width: 156,
  },
  chipRow: {
    display: "flex",
    flexWrap: "wrap",
    gap: space.xs,
  },
  chip: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.xs,
    height: 20,
    paddingInline: space.m,
    borderWidth: 0,
    borderRadius: radius.control,
    backgroundColor: {
      default: color.field,
      ":hover": color.hover,
    },
    color: color.ink,
    fontFamily: font.code,
    fontSize: size.small,
    cursor: "default",
  },
  chipActive: {
    backgroundColor: {
      default: color.accentSoft,
      ":hover": color.accentSoft,
    },
    color: color.accent,
  },
  chipWarn: {
    backgroundColor: {
      default: color.warningSoft,
      ":hover": color.warningSoft,
    },
    color: color.warning,
  },
  table: {
    width: "100%",
    borderCollapse: "collapse",
    tableLayout: "fixed",
  },
  head: {
    position: "sticky",
    top: 0,
    zIndex: 2,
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
  numCol: {
    width: 72,
    textAlign: "end",
  },
  resCol: {
    width: 96,
    textAlign: "end",
  },
  fmtCol: {
    width: 96,
  },
  row: {
    height: size.row,
    scrollMarginTop: 26,
    borderRadius: radius.control,
    backgroundColor: {
      default: "transparent",
      ":hover": color.hover,
    },
    cursor: "default",
  },
  clickableRow: {
    cursor: "default",
  },
  selectedRow: {
    backgroundColor: {
      default: color.accentSoft,
      ":hover": color.accentSoft,
    },
  },
  cell: {
    paddingInline: space.s,
    paddingBlock: space.xs,
    whiteSpace: "nowrap",
  },
  numCell: {
    textAlign: "end",
    paddingInline: space.s,
    paddingBlock: space.xs,
    whiteSpace: "nowrap",
  },
  targetCell: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    minWidth: 0,
  },
  targetName: {
    minWidth: 0,
  },
  badge: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    height: 18,
    paddingInline: space.s,
    borderRadius: radius.sm,
    fontSize: size.small,
    backgroundColor: color.field,
    color: color.muted,
    whiteSpace: "nowrap",
  },
  aliasBadge: {
    backgroundColor: color.accentSoft,
    color: color.accent,
  },
  reasonWarn: {
    backgroundColor: color.warningSoft,
    color: color.warning,
  },
  reasonSevere: {
    backgroundColor: color.errorSoft,
    color: color.error,
  },
});

function unavailableText(reason: FrameDebuggerUnavailableReason): string {
  if (reason === "not-running") return t.performance.notRunning;
  if (reason === "no-renderer") return t.performance.frameDebugger.noRenderer;
  return t.performance.frameDebugger.headless;
}

function reasonBadgeStyle(reason: BatchBreakReason) {
  if (reason === "material_over_16_floats") return styles.reasonSevere;
  if (
    reason === "render_target_switch" ||
    reason === "fading_group_filter" ||
    reason === "mask_switch"
  ) {
    return styles.reasonWarn;
  }
  return false;
}

function SummaryMetric({
  label,
  value,
  warn = false,
  metricKey,
}: {
  readonly label: string;
  readonly value: string;
  readonly warn?: boolean;
  readonly metricKey?: string;
}) {
  return (
    <span {...stylex.props(styles.metric)} data-ui-metric={metricKey}>
      <span {...stylex.props(shared.muted, shared.small)}>{label}</span>
      <span
        data-selectable="true"
        data-warn={warn ? "true" : undefined}
        {...stylex.props(shared.number, styles.metricValue, warn && styles.metricWarn)}
      >
        {value}
      </span>
    </span>
  );
}

function SnapshotSections({
  snapshot,
  controller,
  busy,
}: {
  readonly snapshot: FrameDebuggerSnapshot;
  readonly controller: FrameDebuggerController;
  readonly busy: boolean;
}) {
  const [reasonFilter, setReasonFilter] = useState<BatchBreakReason | "all">("all");
  const [passFilter, setPassFilter] = useState<string>("all");

  const activeReason: BatchBreakReason | "all" =
    reasonFilter === "all" || snapshot.reasonCounts.some((entry) => entry.reason === reasonFilter)
      ? reasonFilter
      : "all";
  const activePass: string =
    passFilter === "all" || snapshot.passIds.includes(passFilter) ? passFilter : "all";

  const filteredBreaks = useMemo(
    () =>
      filterBatchBreaks(snapshot.diagnostic.batchBreaks, {
        reason: activeReason,
        passId: activePass,
      }),
    [snapshot, activeReason, activePass],
  );

  const labels = t.performance.frameDebugger;
  const targetMem =
    snapshot.summary.aliasedTargetBytes > 0
      ? `${formatBytes(snapshot.targetBytes)} (${labels.aliasedNote(formatBytes(snapshot.summary.aliasedTargetBytes))})`
      : formatBytes(snapshot.targetBytes);

  return (
    <ScrollFade axis="y" inset style={styles.scrollBody}>
      <div {...stylex.props(styles.summaryStrip)} data-frame-summary>
        <SummaryMetric label={labels.backend} value={snapshot.summary.backend} />
        <SummaryMetric label={labels.tier} value={snapshot.summary.tier} />
        <SummaryMetric label={labels.draws} value={String(snapshot.summary.draws)} />
        <SummaryMetric label={labels.vertices} value={String(snapshot.summary.vertices)} />
        <SummaryMetric label={labels.triangles} value={String(snapshot.triangles)} />
        <SummaryMetric label={labels.targetBytes} value={targetMem} />
        <SummaryMetric label={labels.passes} value={String(snapshot.summary.passes)} />
        <SummaryMetric label={labels.batchBreaks} value={String(snapshot.batchBreakCount)} />
      </div>

      <LightingView
        diagnostic={snapshot.diagnostic}
        sample={(pixel) => controller.capture(pixel)}
        busy={busy}
      />
      {snapshot.uiAttribution !== null && (
        <section {...stylex.props(styles.section)} data-frame-ui-attribution="">
          <div {...stylex.props(styles.sectionHead)}>
            <span {...stylex.props(styles.sectionTitle)}>UI Attribution</span>
          </div>
          <div {...stylex.props(styles.uiStrip)}>
            <SummaryMetric
              label="UI SDF Draws"
              value={String(snapshot.uiAttribution.uiSdfDraws)}
              metricKey="uiSdfDraws"
            />
            <SummaryMetric
              label="UI Text Draws"
              value={String(snapshot.uiAttribution.uiTextDraws)}
              metricKey="uiTextDraws"
            />
            <SummaryMetric
              label="UI Stencil Masks"
              value={String(snapshot.uiAttribution.uiStencilMasks)}
              warn={snapshot.uiAttribution.hasStencilMaskWarning}
              metricKey="uiStencilMasks"
            />
            <SummaryMetric
              label="UI Canvas Groups"
              value={String(snapshot.uiAttribution.uiCanvasGroups)}
              warn={snapshot.uiAttribution.hasCanvasGroupWarning}
              metricKey="uiCanvasGroups"
            />
            <SummaryMetric
              label="UI Placements"
              value={String(snapshot.uiAttribution.uiPlacements)}
              metricKey="uiPlacements"
            />
            <SummaryMetric
              label="UI Sync (ms)"
              value={formatOptionalMs(snapshot.uiAttribution.uiSyncMs)}
              metricKey="uiSyncMs"
            />
          </div>
        </section>
      )}

      <section {...stylex.props(styles.section)}>
        <div {...stylex.props(styles.sectionHead)}>
          <span {...stylex.props(styles.sectionTitle)}>{labels.passTopology}</span>
        </div>
        {snapshot.diagnostic.passes.length === 0 ? (
          <Empty>{labels.noPasses}</Empty>
        ) : (
          <table {...stylex.props(styles.table)} aria-label={labels.passTopology}>
            <thead>
              <tr>
                <th scope="col" {...stylex.props(styles.head)}>
                  {labels.passId}
                </th>
                <th scope="col" {...stylex.props(styles.head)}>
                  {labels.target}
                </th>
                <th scope="col" {...stylex.props(styles.head, styles.fmtCol)}>
                  {labels.format}
                </th>
                <th scope="col" {...stylex.props(styles.head, styles.resCol)}>
                  {labels.resolution}
                </th>
                <th scope="col" {...stylex.props(styles.head, styles.numCol)}>
                  {labels.draws}
                </th>
                <th scope="col" {...stylex.props(styles.head, styles.numCol)}>
                  {labels.vertices}
                </th>
                <th scope="col" {...stylex.props(styles.head, styles.numCol)}>
                  {labels.cpuMs}
                </th>
                <th scope="col" {...stylex.props(styles.head, styles.numCol)}>
                  {labels.gpuMs}
                </th>
              </tr>
            </thead>
            <tbody>
              {snapshot.diagnostic.passes.map((pass, index) => {
                const selected = activePass === pass.id;
                return (
                  <tr
                    key={`${pass.id}:${index}`}
                    onClick={() => setPassFilter(selected ? "all" : pass.id)}
                    {...stylex.props(
                      styles.row,
                      styles.clickableRow,
                      selected && styles.selectedRow,
                    )}
                  >
                    <td
                      data-selectable="true"
                      title={pass.id}
                      {...stylex.props(
                        styles.cell,
                        shared.code,
                        shared.ellipsis,
                        styles.selectableText,
                      )}
                    >
                      {pass.id}
                    </td>
                    <td {...stylex.props(styles.cell)}>
                      <div {...stylex.props(styles.targetCell)}>
                        <span
                          data-selectable="true"
                          title={pass.targetName}
                          {...stylex.props(
                            styles.targetName,
                            shared.ellipsis,
                            styles.selectableText,
                          )}
                        >
                          {pass.targetName}
                        </span>
                        {pass.aliasedFrom !== undefined && (
                          <span
                            title={labels.aliasedFrom(pass.aliasedFrom)}
                            {...stylex.props(styles.badge, styles.aliasBadge)}
                          >
                            {labels.aliasedFrom(pass.aliasedFrom)}
                          </span>
                        )}
                      </div>
                    </td>
                    <td
                      data-selectable="true"
                      title={pass.targetFormat}
                      {...stylex.props(
                        styles.cell,
                        shared.code,
                        shared.ellipsis,
                        styles.selectableText,
                      )}
                    >
                      {pass.targetFormat}
                    </td>
                    <td
                      data-selectable="true"
                      {...stylex.props(styles.numCell, shared.number, styles.selectableText)}
                    >
                      {formatResolution(pass.width, pass.height)}
                    </td>
                    <td
                      data-selectable="true"
                      {...stylex.props(styles.numCell, shared.number, styles.selectableText)}
                    >
                      {pass.draws}
                    </td>
                    <td
                      data-selectable="true"
                      {...stylex.props(styles.numCell, shared.number, styles.selectableText)}
                    >
                      {pass.vertices}
                    </td>
                    <td
                      data-selectable="true"
                      {...stylex.props(styles.numCell, shared.number, styles.selectableText)}
                    >
                      {formatOptionalMs(pass.cpuMs)}
                    </td>
                    <td
                      title={
                        pass.gpuTimings &&
                        Object.entries(pass.gpuTimings)
                          .map(([stage, ms]) => stage + " " + formatOptionalMs(ms) + " ms")
                          .join("\n")
                      }
                      data-selectable={pass.gpuMs !== undefined ? "true" : undefined}
                      {...stylex.props(
                        styles.numCell,
                        shared.number,
                        pass.gpuMs === undefined ? shared.muted : styles.selectableText,
                      )}
                    >
                      {formatOptionalMs(pass.gpuMs)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      <section {...stylex.props(styles.section)}>
        <div {...stylex.props(styles.sectionHead)}>
          <span {...stylex.props(styles.sectionTitle)}>
            {labels.batchBreakSection} ({filteredBreaks.length}/{snapshot.batchBreakCount})
          </span>
          {snapshot.batchBreakCount > 0 && (
            <>
              <Select
                label={labels.reason}
                style={styles.filterSelect}
                value={activeReason}
                items={[
                  { value: "all", title: labels.allReasons },
                  ...snapshot.reasonCounts.map((entry) => ({
                    value: entry.reason,
                    title: `${entry.reason} (${entry.count})`,
                  })),
                ]}
                onChange={(next) => setReasonFilter(next as BatchBreakReason | "all")}
              />
              <Select
                label={labels.passId}
                style={styles.filterSelect}
                value={activePass}
                items={[
                  { value: "all", title: labels.allPasses },
                  ...snapshot.passIds.map((id) => ({ value: id, title: id })),
                ]}
                onChange={setPassFilter}
              />
            </>
          )}
        </div>

        {snapshot.reasonCounts.length > 0 && (
          <div {...stylex.props(styles.chipRow)}>
            {snapshot.reasonCounts.map((entry) => {
              const active = activeReason === entry.reason;
              return (
                <button
                  key={entry.reason}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setReasonFilter(active ? "all" : entry.reason)}
                  {...stylex.props(
                    styles.chip,
                    shared.focus,
                    entry.reason === "material_over_16_floats" && styles.chipWarn,
                    active && styles.chipActive,
                  )}
                >
                  <span>{entry.reason}</span>
                  <span {...stylex.props(shared.number)}>×{entry.count}</span>
                </button>
              );
            })}
          </div>
        )}

        {snapshot.batchBreakCount === 0 ? (
          <Empty>{labels.zeroBatchBreaks}</Empty>
        ) : filteredBreaks.length === 0 ? (
          <Empty>{labels.noMatchingBreaks}</Empty>
        ) : (
          <table {...stylex.props(styles.table)} aria-label={labels.batchBreakSection}>
            <thead>
              <tr>
                <th scope="col" {...stylex.props(styles.head, styles.fmtCol)}>
                  {labels.passId}
                </th>
                <th scope="col" {...stylex.props(styles.head, styles.numCol)}>
                  {labels.drawIndex}
                </th>
                <th scope="col" {...stylex.props(styles.head)}>
                  {labels.reason}
                </th>
                <th scope="col" {...stylex.props(styles.head)}>
                  {labels.detail}
                </th>
              </tr>
            </thead>
            <tbody>
              {filteredBreaks.map((entry, idx) => (
                <tr key={`${entry.passId}:${entry.drawIndex}:${idx}`} {...stylex.props(styles.row)}>
                  <td
                    data-selectable="true"
                    title={entry.passId}
                    {...stylex.props(
                      styles.cell,
                      shared.code,
                      shared.ellipsis,
                      styles.selectableText,
                    )}
                  >
                    {entry.passId}
                  </td>
                  <td
                    data-selectable="true"
                    {...stylex.props(styles.numCell, shared.number, styles.selectableText)}
                  >
                    {entry.drawIndex}
                  </td>
                  <td {...stylex.props(styles.cell)}>
                    <span
                      data-selectable="true"
                      {...stylex.props(
                        styles.badge,
                        shared.code,
                        styles.selectableText,
                        reasonBadgeStyle(entry.reason),
                      )}
                    >
                      {entry.reason}
                    </span>
                  </td>
                  <td
                    data-selectable="true"
                    title={entry.detail}
                    {...stylex.props(
                      styles.cell,
                      shared.muted,
                      shared.ellipsis,
                      styles.selectableText,
                    )}
                  >
                    {entry.detail}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </ScrollFade>
  );
}

/**
 * On-demand single-frame RenderGraph & batch-break debugger view.
 * Performs zero diagnostic capture work until the user clicks Capture.
 */
export function FrameDebuggerView({ run }: { readonly run: PlayRun | null }) {
  const runRef = useRef(run);
  runRef.current = run;

  const makeHost = () => ({
    isActive: () => runRef.current !== null && !runRef.current.isDisposed,
    getSource: () =>
      runRef.current && !runRef.current.isDisposed ? runRef.current.app.tryGet(Render) : null,
    getStep: () =>
      runRef.current && !runRef.current.isDisposed ? runRef.current.state.state.step : null,
    timeoutMessage: t.performance.frameDebugger.captureTimeout,
  });

  const controllerRef = useRef<FrameDebuggerController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = new FrameDebuggerController(makeHost());
  }
  const controller = controllerRef.current;

  const prevRunRef = useRef(run);
  useEffect(() => {
    controller.setHost(makeHost());
    if (prevRunRef.current !== run) {
      prevRunRef.current = run;
      controller.onRunChanged();
    } else {
      controller.syncAvailability();
    }
  }, [controller, run]);

  useEffect(() => {
    controller.activate();
    return () => controller.deactivate();
  }, [controller]);

  const state = useStore(controller.store, (s) => s.value);
  const labels = t.performance.frameDebugger;

  const shownSnapshot =
    state.kind === "ready"
      ? state.snapshot
      : state.kind === "capturing" || state.kind === "error"
        ? state.previous
        : null;

  const statusText =
    shownSnapshot === null
      ? null
      : state.kind === "capturing"
        ? labels.capturing
        : state.kind === "ready"
          ? labels.capturedAt(formatCaptureTime(state.snapshot.capturedAtMs), state.snapshot.step)
          : null;

  return (
    <div {...stylex.props(styles.root)} data-frame-debugger>
      <PanelToolbar label={t.performance.tabs.frameDebugger} style={styles.toolbar}>
        <Button
          look="primary"
          icon="frame"
          disabled={state.kind === "unavailable" || state.kind === "capturing"}
          onClick={() => controller.capture()}
        >
          {state.kind === "capturing"
            ? labels.capturing
            : shownSnapshot
              ? labels.recapture
              : labels.capture}
        </Button>
        {shownSnapshot && (
          <Button
            look="quiet"
            disabled={state.kind === "capturing"}
            onClick={() => controller.clear()}
          >
            {labels.clear}
          </Button>
        )}
        {shownSnapshot && state.kind === "error" && (
          <span role="alert" data-selectable="true" {...stylex.props(styles.errorText)}>
            {state.message}
          </span>
        )}
        {statusText && (
          <span
            role="status"
            data-selectable="true"
            {...stylex.props(styles.status, shared.number)}
          >
            {statusText}
          </span>
        )}
      </PanelToolbar>

      {state.kind === "unavailable" ? (
        <Empty>{unavailableText(state.reason)}</Empty>
      ) : shownSnapshot ? (
        <SnapshotSections
          snapshot={shownSnapshot}
          controller={controller}
          busy={state.kind === "capturing"}
        />
      ) : state.kind === "error" ? (
        <div role="alert">
          <Empty>
            <span data-selectable="true" {...stylex.props(styles.errorText)}>
              {state.message}
            </span>
          </Empty>
        </div>
      ) : state.kind === "capturing" ? (
        <Empty>{labels.capturing}</Empty>
      ) : (
        <Empty>{labels.idleHint}</Empty>
      )}
    </div>
  );
}
