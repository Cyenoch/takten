import * as stylex from "@stylexjs/stylex";
import { useEffect, useRef, useState, useSyncExternalStore, type MouseEvent } from "react";

import {
  Badge,
  Button,
  Empty,
  Icon,
  IconButton,
  Row,
  ScrollFade,
  shared,
  type IconSource,
} from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import { useEditor } from "../hooks";
import { t } from "../messages";
import type { BackgroundTask, TasksSnapshot, TasksStore, TaskStatus } from "./store";

function useTasksSnapshot(store: TasksStore): TasksSnapshot {
  return useSyncExternalStore(
    store.subscribe,
    () => store.state,
    () => store.state,
  );
}

export const TASKS_ICON: IconSource = {
  path: "M2.5 8h2.5l1.6-4 2.8 8 1.6-4h2.5",
};

const SPINNER_ICON: IconSource = {
  path: "M8 2.5a5.5 5.5 0 1 1-4.8 2.8",
};

const spin = stylex.keyframes({
  from: { transform: "rotate(0deg)" },
  to: { transform: "rotate(360deg)" },
});

const styles = stylex.create({
  panel: {
    display: "flex",
    flexDirection: "column",
    height: "100%",
    minHeight: 0,
  },
  bar: {
    justifyContent: "flex-end",
  },
  list: {
    flex: "1 1 0",
    minHeight: 0,
    padding: space.s,
    overflow: "auto",
    scrollbarGutter: "stable",
  },
  rowWrap: {
    display: "flex",
    flexDirection: "column",
  },
  row: {
    gap: space.m,
    height: "auto",
    paddingBlock: space.xs,
  },
  title: {
    flexShrink: 0,
    fontWeight: font.strong,
    color: color.ink,
  },
  statusTag: {
    flexShrink: 0,
    fontSize: size.small,
    whiteSpace: "nowrap",
  },
  summary: {
    flex: "1 1 0",
    minWidth: 0,
    fontSize: size.small,
  },
  time: {
    flexShrink: 0,
    fontSize: size.small,
    color: color.muted,
    whiteSpace: "nowrap",
  },
  actions: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: space.xs,
  },
  retryBtn: {
    height: 20,
    paddingInline: space.l,
    fontSize: size.small,
  },
  detailBox: {
    display: "flex",
    alignItems: "flex-start",
    gap: space.s,
    marginInlineStart: 28,
    marginInlineEnd: space.l,
    marginBottom: space.s,
    padding: space.m,
    borderRadius: radius.control,
    backgroundColor: color.frame,
  },
  detailText: {
    flex: "1 1 0",
    minWidth: 0,
    margin: 0,
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
    userSelect: "text",
    cursor: "text",
  },
  spinner: {
    color: color.accent,
    animationName: spin,
    animationDuration: "900ms",
    animationIterationCount: "infinite",
    animationTimingFunction: "linear",
  },
  okIcon: { color: color.accent },
  mutedText: { color: color.muted },
  warningText: { color: color.warning },
  errorText: { color: color.error },
  indicatorFailed: { color: color.error },
  indicatorStale: { color: color.warning },
});

function formatTime(ms: number): string {
  return new Date(ms).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function timestampOf(status: TaskStatus): number {
  switch (status.kind) {
    case "running":
      return status.startedAt;
    case "succeeded":
      return status.finishedAt;
    case "stale":
      return status.updatedAt;
    case "failed":
      return status.failedAt;
  }
}

function summaryOf(status: TaskStatus): string {
  switch (status.kind) {
    case "running":
      return status.detail ?? "";
    case "succeeded":
      return status.detail ?? "";
    case "stale":
      return status.reason;
    case "failed":
      return status.error;
  }
}

function fullDetailOf(status: TaskStatus): string | null {
  switch (status.kind) {
    case "running":
    case "succeeded":
      return status.detail && status.detail.includes("\n") ? status.detail : null;
    case "stale":
      if (status.detail) return `${status.reason}\n${status.detail}`;
      return status.reason.length > 64 || status.reason.includes("\n") ? status.reason : null;
    case "failed":
      if (status.detail) return `${status.error}\n${status.detail}`;
      return status.error.length > 64 || status.error.includes("\n") ? status.error : null;
  }
}

function StatusGlyph({ status }: { readonly status: TaskStatus }) {
  switch (status.kind) {
    case "running":
      return <Icon name={SPINNER_ICON} size={14} style={styles.spinner} />;
    case "succeeded":
      return <Icon name="check" size={14} style={styles.okIcon} />;
    case "stale":
      return <Icon name="problem" size={14} style={styles.warningText} />;
    case "failed":
      return <Icon name="problem" size={14} style={styles.errorText} />;
  }
}

function statusToneStyle(kind: TaskStatus["kind"]) {
  switch (kind) {
    case "failed":
      return styles.errorText;
    case "stale":
      return styles.warningText;
    case "running":
    case "succeeded":
      return styles.mutedText;
  }
}

function TaskRow({
  task,
  expanded,
  onToggleExpand,
  onRetry,
}: {
  readonly task: BackgroundTask;
  readonly expanded: boolean;
  readonly onToggleExpand: () => void;
  readonly onRetry: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (copyTimer.current !== null) clearTimeout(copyTimer.current);
    },
    [],
  );
  const summary = summaryOf(task.status);
  const fullDetail = fullDetailOf(task.status);
  const firstLine = summary.split(/\r?\n/, 1)[0] ?? "";
  const timeLabel =
    task.status.kind === "succeeded" && task.status.durationMs !== undefined
      ? formatDuration(task.status.durationMs)
      : formatTime(timestampOf(task.status));

  const copyDetail = (event: MouseEvent<HTMLButtonElement>) => {
    if (!fullDetail) return;
    const clipboard = event.currentTarget.ownerDocument.defaultView?.navigator.clipboard;
    if (!clipboard?.writeText) return;
    void clipboard.writeText(fullDetail).then(
      () => {
        if (copyTimer.current !== null) clearTimeout(copyTimer.current);
        setCopied(true);
        copyTimer.current = setTimeout(() => {
          copyTimer.current = null;
          setCopied(false);
        }, 1200);
      },
      () => {},
    );
  };

  return (
    <div {...stylex.props(styles.rowWrap)}>
      <Row style={styles.row}>
        <StatusGlyph status={task.status} />
        <span {...stylex.props(styles.title)}>{task.title}</span>
        <span {...stylex.props(styles.statusTag, statusToneStyle(task.status.kind))}>
          {t.tasks.status[task.status.kind]}
        </span>
        <span
          title={summary || undefined}
          {...stylex.props(
            styles.summary,
            shared.ellipsis,
            task.status.kind === "failed" ? styles.errorText : styles.mutedText,
          )}
        >
          {firstLine}
        </span>
        <span {...stylex.props(styles.time, shared.number)}>{timeLabel}</span>
        <div {...stylex.props(styles.actions)}>
          {fullDetail !== null && (
            <IconButton
              small
              icon={expanded ? "down" : "chevron"}
              label={expanded ? t.tasks.collapse : t.tasks.expand}
              aria-expanded={expanded}
              onClick={onToggleExpand}
            />
          )}
          {task.canRetry && task.status.kind !== "running" && (
            <Button style={styles.retryBtn} onClick={onRetry}>
              {t.tasks.retry}
            </Button>
          )}
        </div>
      </Row>
      {expanded && fullDetail !== null && (
        <div {...stylex.props(styles.detailBox)}>
          <pre
            {...stylex.props(
              shared.code,
              styles.detailText,
              task.status.kind === "failed" ? styles.errorText : styles.mutedText,
            )}
          >
            {fullDetail}
          </pre>
          <IconButton
            small
            icon={copied ? "check" : "copy"}
            label={copied ? t.tasks.copied : t.tasks.copy}
            onClick={copyDetail}
          />
        </div>
      )}
    </div>
  );
}

/** Top-bar compact background task status indicator that focuses the bottom Tasks panel on click. */
export function TasksIndicator() {
  const editor = useEditor();
  const { tasks, runningCount, failedCount, staleCount } = useTasksSnapshot(editor.tasks);
  const failed = tasks.find((task) => task.status.kind === "failed");
  const running = tasks.find((task) => task.status.kind === "running");
  const stale = tasks.find((task) => task.status.kind === "stale");
  const task = failed ?? running ?? stale;
  const count = failed
    ? t.tasks.failedCount(failedCount)
    : running
      ? t.tasks.runningCount(runningCount)
      : t.tasks.staleCount(staleCount);
  const label = task
    ? [t.tasks.title, count, task.title, summaryOf(task.status).split("\n")[0]]
        .filter(Boolean)
        .join(" · ")
    : t.tasks.idleTooltip;
  return (
    <IconButton
      icon={!task ? TASKS_ICON : task === running ? SPINNER_ICON : "problem"}
      style={[
        failed && styles.indicatorFailed,
        !failed && !running && stale && styles.indicatorStale,
      ]}
      label={label}
      onClick={() => editor.showPanel("tasks")}
    />
  );
}

/** Bottom-panel tab badge showing failed, stale, or active task count. */
export function TasksBadge() {
  const editor = useEditor();
  const { failedCount, staleCount, runningCount } = useTasksSnapshot(editor.tasks);
  if (failedCount > 0) return <Badge tone="error">{failedCount}</Badge>;
  if (staleCount > 0) return <Badge tone="warning">{staleCount}</Badge>;
  if (runningCount > 0) return <Badge tone="muted">{runningCount}</Badge>;
  return null;
}

/** Dockable bottom panel listing live background subsystems and tracked async jobs with retry controls. */
export function TasksPanel() {
  const editor = useEditor();
  const { tasks, completedJobCount } = useTasksSnapshot(editor.tasks);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());

  const toggleExpand = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div {...stylex.props(styles.panel)}>
      {completedJobCount > 0 && (
        <div {...stylex.props(shared.panelBar, styles.bar)}>
          <Button
            look="quiet"
            style={styles.retryBtn}
            onClick={() => editor.tasks.clearCompleted()}
          >
            {t.tasks.clearCompleted}
          </Button>
        </div>
      )}
      {tasks.length === 0 ? (
        <Empty>{t.tasks.empty}</Empty>
      ) : (
        <ScrollFade style={styles.list}>
          {tasks.map((task) => (
            <TaskRow
              key={task.id}
              task={task}
              expanded={expanded.has(task.id)}
              onToggleExpand={() => toggleExpand(task.id)}
              onRetry={() => void editor.tasks.retry(task.id)}
            />
          ))}
        </ScrollFade>
      )}
    </div>
  );
}
