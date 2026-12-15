import * as stylex from "@stylexjs/stylex";
import { useEffect, useMemo, useRef, useState } from "react";

import {
  Button,
  CheckboxRow,
  Dialog,
  Empty,
  IconButton,
  ScrollFade,
  SearchInput,
  shared,
} from "../ui";
import { color, font, radius, size, space } from "../ui/tokens.stylex";
import { useEditor } from "./hooks";
import { t } from "./messages";
import {
  ServicesController,
  type ResetFlowState,
  type ServiceLogsState,
  type ServiceMutationState,
  type ServiceRuntimeStatus,
  type ServiceStatusItem,
  type ServicesTransport,
} from "./servicesState";
import { useStore } from "./store";

const styles = stylex.create({
  backdrop: {
    position: "fixed",
    inset: 0,
    zIndex: 8,
  },
  drawer: {
    position: "fixed",
    top: size.bar,
    insetInlineEnd: size.gap,
    bottom: size.gap,
    zIndex: 9,
    display: "flex",
    flexDirection: "column",
    width: "min(440px, 92vw)",
    borderRadius: radius.panel,
    backgroundColor: color.panel,
    boxShadow: color.shadow,
    overflow: "hidden",
    userSelect: "none",
  },
  header: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.m,
    height: size.tab,
    paddingInline: space.l,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
  },
  title: { fontWeight: font.strong, color: color.ink },
  actions: { display: "flex", alignItems: "center", gap: space.xs },
  headerBtn: {
    height: 22,
    paddingInline: space.m,
    fontSize: size.small,
  },
  list: {
    flex: "0 1 auto",
    maxHeight: "48%",
    overflowY: "auto",
    padding: space.s,
  },
  row: {
    display: "flex",
    alignItems: "center",
    gap: space.m,
    minHeight: size.row,
    paddingInline: space.m,
    paddingBlock: space.s,
    borderRadius: radius.control,
    ":hover": { backgroundColor: color.hover },
  },
  dot: {
    flexShrink: 0,
    width: 7,
    height: 7,
    borderRadius: "50%",
    backgroundColor: color.muted,
  },
  dotRunning: { backgroundColor: color.success },
  dotWarning: { backgroundColor: color.warning },
  dotError: { backgroundColor: color.error },
  meta: { flex: "1 1 0", minWidth: 0, display: "flex", flexDirection: "column", gap: space.xs },
  rowTop: { display: "flex", alignItems: "center", gap: space.m, minWidth: 0 },
  name: { fontWeight: font.strong, color: color.ink },
  statusTag: { fontSize: size.small, color: color.muted, whiteSpace: "nowrap" },
  ports: { fontSize: size.small, color: color.muted },
  banner: {
    flexShrink: 0,
    display: "flex",
    flexDirection: "column",
    gap: space.m,
    padding: space.l,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: color.line,
    backgroundColor: color.raised,
  },
  bannerText: {
    fontSize: size.small,
    color: color.ink,
    maxHeight: "min(200px, 30vh)",
    overflowY: "auto",
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
    userSelect: "text",
    cursor: "text",
  },
  bannerError: { color: color.error },
  bannerButtons: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    justifyContent: "flex-end",
  },
  logsSection: {
    flex: "1 1 0",
    minHeight: 160,
    display: "flex",
    flexDirection: "column",
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: color.line,
    backgroundColor: color.frame,
  },
  logsHead: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s,
    height: size.row,
    paddingInline: space.l,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    fontSize: size.small,
    color: color.muted,
  },
  logsTitle: { minWidth: 0 },
  logsFilterBar: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: space.s,
    paddingInline: space.l,
    paddingBlock: space.xs,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    backgroundColor: color.panel,
  },
  logsSearch: { flex: "1 1 0", minWidth: 0 },
  logsMatchCount: {
    flexShrink: 0,
    fontSize: size.small,
    color: color.muted,
    whiteSpace: "nowrap",
  },
  logsCopyFeedback: {
    flexShrink: 0,
    paddingInline: space.l,
    paddingBlock: space.xs,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    backgroundColor: color.raised,
    fontSize: size.small,
    color: color.muted,
  },
  logsCopyError: { color: color.error },
  logsBody: {
    flex: "1 1 0",
    minHeight: 0,
    padding: space.m,
    overflowY: "auto",
    userSelect: "text",
    cursor: "text",
  },
  logLine: {
    margin: 0,
    fontFamily: font.code,
    fontSize: size.small,
    lineHeight: 1.45,
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
    color: color.ink,
    userSelect: "text",
  },
  dialogBody: {
    display: "flex",
    flexDirection: "column",
    gap: space.l,
    padding: space.xl,
  },
  dialogText: {
    fontSize: size.small,
    color: color.muted,
    overflowWrap: "anywhere",
  },
});

const EMPTY_LINES: readonly string[] = [];

type CopyFeedback =
  | { readonly kind: "idle" }
  | { readonly kind: "copied" }
  | { readonly kind: "failed"; readonly message: string };

function dotStyleOf(status: ServiceRuntimeStatus) {
  switch (status) {
    case "running":
      return styles.dotRunning;
    case "config_drifted":
      return styles.dotWarning;
    case "tampered":
      return styles.dotError;
    case "stopped":
    case "missing":
      return undefined;
  }
}

function formatPorts(ports: Readonly<Record<string, number>>): string {
  const entries = Object.entries(ports);
  if (entries.length === 0) return "";
  return entries.map(([k, p]) => `${k}:${p}`).join("  ");
}

export function MutationBanner({
  mutation,
  controller,
}: {
  readonly mutation: ServiceMutationState;
  readonly controller: ServicesController;
}) {
  if (mutation.status === "idle" || mutation.status === "running") return null;

  if (mutation.status === "approvalRequired") {
    const images = Object.entries(mutation.pinnedImages)
      .map(([name, image]) => `${name}: ${image}`)
      .join(" · ");
    return (
      <div role="region" aria-label={mutation.service} {...stylex.props(styles.banner)}>
        <div {...stylex.props(styles.bannerText)}>{images}</div>
        <div {...stylex.props(styles.bannerButtons)}>
          <Button look="quiet" onClick={() => controller.dismissMutation()}>
            {t.services.cancel}
          </Button>
          <Button
            look="primary"
            onClick={() => {
              const opts = {
                approve: true,
                ...(mutation.hasCustomServices ? { allowCustomServices: true } : {}),
              };
              if (mutation.scope === "all") {
                void controller.startAll(opts);
              } else {
                void controller.startService(mutation.service, opts);
              }
            }}
          >
            {t.services.approveAndStart}
          </Button>
        </div>
      </div>
    );
  }

  if (mutation.status === "customOptInRequired") {
    return (
      <div role="region" aria-label={mutation.service} {...stylex.props(styles.banner)}>
        <div {...stylex.props(styles.bannerText)}>{mutation.customServices.join(", ")}</div>
        <div {...stylex.props(styles.bannerButtons)}>
          <Button look="quiet" onClick={() => controller.dismissMutation()}>
            {t.services.cancel}
          </Button>
          <Button
            look="primary"
            onClick={() => {
              const opts = { allowCustomServices: true };
              if (mutation.scope === "all") {
                void controller.startAll(opts);
              } else {
                void controller.startService(mutation.service, opts);
              }
            }}
          >
            {t.services.allowCustomAndStart}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div role="alert" {...stylex.props(styles.banner)}>
      <div {...stylex.props(styles.bannerText, styles.bannerError)}>{mutation.error.message}</div>
      <div {...stylex.props(styles.bannerButtons)}>
        <Button look="quiet" onClick={() => controller.dismissMutation()}>
          {t.services.close}
        </Button>
      </div>
    </div>
  );
}

function LogsSection({
  logs,
  controller,
}: {
  readonly logs: ServiceLogsState;
  readonly controller: ServicesController;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTokenRef = useRef(0);
  const [filter, setFilter] = useState("");
  const [copyState, setCopyState] = useState<CopyFeedback>({ kind: "idle" });

  const connectionId = logs.status === "closed" ? -1 : logs.connectionId;
  const visibleLines =
    logs.status === "streaming" || logs.status === "ended" || logs.status === "error"
      ? logs.lines
      : EMPTY_LINES;

  const normalizedFilter = filter.toLowerCase();
  const filteredLines = useMemo(
    () =>
      normalizedFilter === ""
        ? visibleLines
        : visibleLines.filter((line) => line.toLowerCase().includes(normalizedFilter)),
    [normalizedFilter, visibleLines],
  );

  useEffect(() => {
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [filteredLines]);

  useEffect(() => {
    copyTokenRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyState({ kind: "idle" });
    return () => {
      copyTokenRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [connectionId]);

  if (logs.status === "closed") return null;

  const badgeText =
    logs.status === "connecting"
      ? t.services.connectingLogs
      : logs.status === "ended"
        ? t.services.logsEnded
        : logs.status === "streaming" && logs.truncated
          ? t.services.logsTruncated
          : "";

  const handleCopy = (ownerDoc: Document | null | undefined) => {
    if (filteredLines.length === 0) return;
    const text = filteredLines.join("\n");
    const clipboard =
      ownerDoc?.defaultView?.navigator?.clipboard ?? globalThis.navigator?.clipboard;
    const token = ++copyTokenRef.current;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    if (!clipboard || typeof clipboard.writeText !== "function") {
      setCopyState({
        kind: "failed",
        message: "Clipboard unavailable; select log text manually.",
      });
      return;
    }
    void clipboard.writeText(text).then(
      () => {
        if (copyTokenRef.current !== token) return;
        setCopyState({ kind: "copied" });
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null;
          if (copyTokenRef.current === token) {
            setCopyState({ kind: "idle" });
          }
        }, 1200);
      },
      (error: unknown) => {
        if (copyTokenRef.current !== token) return;
        const detail = error instanceof Error && error.message ? `: ${error.message}` : "";
        setCopyState({ kind: "failed", message: `Failed to copy logs${detail}` });
      },
    );
  };

  return (
    <section
      aria-label={`${logs.service} ${t.services.logs}`}
      {...stylex.props(styles.logsSection)}
    >
      <div {...stylex.props(styles.logsHead)}>
        <span {...stylex.props(styles.logsTitle, shared.ellipsis)}>
          {`${logs.service} · ${t.services.logs}`}
          {badgeText ? ` (${badgeText})` : ""}
        </span>
        <div {...stylex.props(styles.actions)}>
          <IconButton
            small
            icon={copyState.kind === "copied" ? "check" : "copy"}
            label="Copy logs"
            disabled={filteredLines.length === 0}
            onClick={(event) => handleCopy(event.currentTarget.ownerDocument)}
          />
          <IconButton
            small
            icon="trash"
            label="Clear logs"
            disabled={visibleLines.length === 0}
            onClick={() => controller.clearLogs()}
          />
          <IconButton
            small
            icon="close"
            label={t.services.closeLogs}
            onClick={() => controller.closeLogs()}
          />
        </div>
      </div>
      <div {...stylex.props(styles.logsFilterBar)}>
        <SearchInput
          label="Filter logs"
          placeholder="Filter logs..."
          clearLabel="Clear log filter"
          style={styles.logsSearch}
          value={filter}
          onChange={setFilter}
        />
        {filter !== "" && (
          <span data-logs-match-count {...stylex.props(styles.logsMatchCount, shared.number)}>
            {`${filteredLines.length} / ${visibleLines.length}`}
          </span>
        )}
      </div>
      {copyState.kind !== "idle" && (
        <div
          role={copyState.kind === "failed" ? "alert" : "status"}
          data-logs-copy-status={copyState.kind}
          {...stylex.props(
            styles.logsCopyFeedback,
            copyState.kind === "failed" && styles.logsCopyError,
          )}
        >
          {copyState.kind === "copied" ? "Copied logs to clipboard" : copyState.message}
        </div>
      )}
      <ScrollFade ref={bodyRef} style={styles.logsBody}>
        {logs.status === "error" && (
          <div role="alert" {...stylex.props(styles.bannerText, styles.bannerError)}>
            {logs.error.message}
          </div>
        )}
        {visibleLines.length === 0 && logs.status !== "error" ? (
          <div {...stylex.props(shared.muted, shared.small)}>
            {logs.status === "connecting" ? t.services.connectingLogs : t.services.noLogs}
          </div>
        ) : filteredLines.length === 0 && logs.status !== "error" ? (
          <div {...stylex.props(shared.muted, shared.small)}>No matching log lines</div>
        ) : (
          filteredLines.map((line, i) => (
            <pre key={i} {...stylex.props(styles.logLine)}>
              {line}
            </pre>
          ))
        )}
      </ScrollFade>
    </section>
  );
}

function ResetConfirmDialog({
  reset,
  controller,
}: {
  readonly reset: ResetFlowState;
  readonly controller: ServicesController;
}) {
  if (reset.status === "idle") return null;

  const busy = reset.status === "requestingToken" || reset.status === "executing";
  const canConfirm = reset.status === "awaitingConfirm";

  return (
    <Dialog
      open
      titled
      label={t.services.resetTitle(reset.service)}
      onClose={() => {
        if (!busy) controller.cancelReset();
      }}
    >
      <div {...stylex.props(styles.dialogBody)}>
        <CheckboxRow
          label={t.services.resetVolume}
          checked={reset.volume}
          disabled={busy}
          onChange={(nextVolume) => void controller.requestReset(reset.service, nextVolume)}
        />
        {reset.status === "requestingToken" && (
          <div {...stylex.props(shared.muted, shared.small)}>{t.services.requestingToken}</div>
        )}
        {reset.status === "executing" && (
          <div {...stylex.props(shared.muted, shared.small)}>{t.services.executingReset}</div>
        )}
        {reset.status === "failed" && (
          <div role="alert" {...stylex.props(styles.dialogText, styles.bannerError)}>
            {reset.error.message}
          </div>
        )}
        <div {...stylex.props(styles.bannerButtons)}>
          <Button look="quiet" disabled={busy} onClick={() => controller.cancelReset()}>
            {t.services.cancel}
          </Button>
          {reset.status === "failed" ? (
            <Button
              look="danger"
              onClick={() => void controller.requestReset(reset.service, reset.volume)}
            >
              {t.services.retry}
            </Button>
          ) : (
            <Button
              look="danger"
              disabled={!canConfirm}
              onClick={() => void controller.confirmReset()}
            >
              {t.services.confirmReset}
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function ServiceRow({
  item,
  busy,
  logsActive,
  controller,
}: {
  readonly item: ServiceStatusItem;
  readonly busy: boolean;
  readonly logsActive: boolean;
  readonly controller: ServicesController;
}) {
  const portsText = formatPorts(item.ports);
  const running = item.status === "running";

  return (
    <div {...stylex.props(styles.row)}>
      <span
        data-service-status-dot={item.status}
        {...stylex.props(styles.dot, dotStyleOf(item.status))}
      />
      <div {...stylex.props(styles.meta)}>
        <div {...stylex.props(styles.rowTop)}>
          <span {...stylex.props(styles.name, shared.ellipsis)}>{item.name}</span>
          <span {...stylex.props(styles.statusTag)}>{t.services.status[item.status]}</span>
        </div>
        {(portsText || item.reason) && (
          <div {...stylex.props(styles.ports, shared.number, shared.ellipsis)}>
            {item.reason ?? portsText}
          </div>
        )}
      </div>
      <div {...stylex.props(styles.actions)}>
        {running ? (
          <IconButton
            small
            icon="stop"
            label={`${t.services.stop} ${item.name}`}
            disabled={busy}
            onClick={() => void controller.stopService(item.name)}
          />
        ) : (
          <IconButton
            small
            icon="play"
            label={`${t.services.start} ${item.name}`}
            disabled={busy}
            onClick={() => void controller.startService(item.name)}
          />
        )}
        <IconButton
          small
          icon="command"
          label={`${t.services.logs} ${item.name}`}
          pressed={logsActive}
          disabled={item.status === "missing"}
          onClick={() => (logsActive ? controller.closeLogs() : controller.openLogs(item.name))}
        />
        <IconButton
          small
          icon="reset"
          label={`${t.services.reset} ${item.name}`}
          disabled={busy}
          onClick={() => void controller.requestReset(item.name, true)}
        />
      </div>
    </div>
  );
}

/** Creates and owns the `ServicesController` wired to `editor.service`. */
export function useServicesController(): ServicesController {
  const editor = useEditor();
  const controller = useMemo(() => {
    const transport: ServicesTransport = {
      requestJson: (method, path, body, signal) =>
        editor.service.requestJson(method, path, body, signal),
      wsProtocols: (protocol) => editor.service.wsProtocols(protocol),
      baseHref: () => location.href,
      connectWebSocket: (url, protocols, handlers) => {
        const ws = new WebSocket(url, [...protocols]);
        ws.onmessage = (ev) => handlers.onMessage(ev.data);
        ws.onerror = () => handlers.onError();
        ws.onclose = () => handlers.onClose();
        return {
          close: (code, reason) => {
            ws.onmessage = null;
            ws.onerror = null;
            ws.onclose = null;
            ws.close(code, reason);
          },
        };
      },
    };
    return new ServicesController(transport);
  }, [editor]);

  useEffect(() => () => controller.dispose(), [controller]);
  return controller;
}

/** Less-is-more local Docker services drawer. Hidden entirely when project declares no services. */
export function ServicesDrawer({ controller }: { readonly controller: ServicesController }) {
  const state = useStore(controller.store, (s) => s.current);

  useEffect(() => {
    if (!state.open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && state.reset.status === "idle") {
        event.preventDefault();
        event.stopPropagation();
        controller.close();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [controller, state.open, state.open ? state.reset.status : "idle"]);

  if (!state.open) return null;

  const { snapshot, mutation, logs, reset } = state;
  const services = snapshot.status === "ready" ? snapshot.services : (snapshot.previous ?? []);
  const mutatingService =
    mutation.status === "running"
      ? mutation.service
      : reset.status === "executing"
        ? reset.service
        : null;
  const activeLogService = logs.status !== "closed" ? logs.service : null;
  const startableCount = services.filter((item) => item.status !== "running").length;
  const stoppableCount = services.filter(
    (item) => item.status === "running" || item.status === "config_drifted",
  ).length;
  const isBatchRunning = mutation.status === "running" && mutation.scope === "all";
  const anyOperationInProgress =
    mutation.status === "running" ||
    reset.status === "requestingToken" ||
    reset.status === "executing";

  return (
    <>
      <div
        data-services-backdrop=""
        aria-hidden
        {...stylex.props(styles.backdrop)}
        onMouseDown={(event) => {
          if (event.target === event.currentTarget && state.reset.status === "idle") {
            controller.close();
          }
        }}
        onClick={(event) => {
          if (event.target === event.currentTarget && state.reset.status === "idle") {
            controller.close();
          }
        }}
      />
      <aside aria-label={t.services.title} data-services-drawer {...stylex.props(styles.drawer)}>
        <div {...stylex.props(styles.header)}>
          <span {...stylex.props(styles.title)}>{t.services.title}</span>
          <div {...stylex.props(styles.actions)}>
            <Button
              look="quiet"
              icon="play"
              style={styles.headerBtn}
              disabled={
                snapshot.status === "loading" || startableCount === 0 || anyOperationInProgress
              }
              onClick={() => void controller.startAll()}
            >
              Start All
            </Button>
            <Button
              look="quiet"
              icon="stop"
              style={styles.headerBtn}
              disabled={
                snapshot.status === "loading" || stoppableCount === 0 || anyOperationInProgress
              }
              onClick={() => void controller.stopAll()}
            >
              Stop All
            </Button>
            <IconButton
              small
              icon="reset"
              label={t.services.refresh}
              disabled={snapshot.status === "loading" || isBatchRunning}
              onClick={() => void controller.refresh()}
            />
            <IconButton
              small
              icon="close"
              label={t.services.close}
              onClick={() => controller.close()}
            />
          </div>
        </div>

        {snapshot.status === "error" && (
          <div role="alert" {...stylex.props(styles.banner)}>
            <div {...stylex.props(styles.bannerText, styles.bannerError)}>
              {snapshot.error.message}
            </div>
            <div {...stylex.props(styles.bannerButtons)}>
              <Button look="quiet" onClick={() => void controller.refresh()}>
                {t.services.retry}
              </Button>
            </div>
          </div>
        )}

        <div {...stylex.props(styles.list)}>
          {snapshot.status === "loading" && services.length === 0 ? (
            <Empty>{t.services.loading}</Empty>
          ) : services.length === 0 ? (
            <Empty>{t.services.empty}</Empty>
          ) : (
            services.map((item) => (
              <ServiceRow
                key={item.name}
                item={item}
                busy={isBatchRunning || mutatingService === item.name}
                logsActive={activeLogService === item.name}
                controller={controller}
              />
            ))
          )}
        </div>

        <MutationBanner mutation={mutation} controller={controller} />
        <LogsSection logs={logs} controller={controller} />
        <ResetConfirmDialog reset={reset} controller={controller} />
      </aside>
    </>
  );
}
