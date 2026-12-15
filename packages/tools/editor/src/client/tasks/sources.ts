import type { ClientState } from "@takten/session/client";
import type { CoverageStatus, TsCodeRefSnapshot, UnknownCodeReason } from "@takten/tools-host/lsp";
import { Result, Schema } from "effect";

import { codeDiagnostics, publishCodeRefSnapshot, type CodeDiagnosticsState } from "../codeIntel";
import type { ContentLoadState } from "../codeChannel";
import type { EditorService } from "../editor";
import { t } from "../messages";
import type { ServicesController, ServicesDrawerState, ServiceStatusItem } from "../servicesState";
import type { Observable } from "../store";
import type { ReactiveTaskSpec, TasksStore } from "./store";

const CoverageStatusSchema = Schema.Literals(["complete", "stale", "unknown-code", "unavailable"]);
const CodeRefScanActivitySchema = Schema.Literals(["idle", "queued", "scanning"]);
const TableCoverageSchema = Schema.Struct({
  rows: CoverageStatusSchema,
  columns: CoverageStatusSchema,
});
const TsCodeRefSnapshotSchema = Schema.Struct({
  status: CoverageStatusSchema,
  activity: Schema.optionalKey(CodeRefScanActivitySchema),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  epoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  publicationSeq: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  fileHashes: Schema.Record(Schema.String, Schema.String),
  messagesCoverage: CoverageStatusSchema,
  tablesCoverage: Schema.Record(Schema.String, TableCoverageSchema),
  sites: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  unknownReasons: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  missingMessageKeys: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  reason: Schema.optionalKey(Schema.String),
});
const decodeCodeRefSnapshot = Schema.decodeUnknownResult(TsCodeRefSnapshotSchema);

const MAX_DISPLAYED_UNKNOWN_REASONS = 5;

function formatUnknownReasons(reasons: readonly UnknownCodeReason[]): string | undefined {
  if (reasons.length === 0) return undefined;
  const unique = [
    ...new Set(
      reasons.map((reason) => {
        const place =
          reason.location !== undefined ? `${reason.file}:${reason.location.line}` : reason.file;
        return `${place}: ${reason.message}`;
      }),
    ),
  ];
  if (unique.length <= MAX_DISPLAYED_UNKNOWN_REASONS) {
    return unique.join("\n");
  }
  const head = unique.slice(0, MAX_DISPLAYED_UNKNOWN_REASONS).join("\n");
  return `${head}\n…and ${unique.length} total`;
}

function collectCoverages(snapshot: TsCodeRefSnapshot): readonly CoverageStatus[] {
  const coverages: CoverageStatus[] = [snapshot.status, snapshot.messagesCoverage];
  for (const entry of Object.values(snapshot.tablesCoverage)) {
    coverages.push(entry.rows, entry.columns);
  }
  return coverages;
}

function formatPorts(ports: Readonly<Record<string, number>>): string {
  const entries = Object.entries(ports);
  return entries.map(([name, port]) => `${name}:${port}`).join("  ");
}

function extractHttpError(status: number, data: unknown, text: string): string {
  if (data && typeof data === "object") {
    const rec = data as { readonly error?: unknown; readonly message?: unknown };
    if (typeof rec.error === "string" && rec.error.length > 0) return rec.error;
    if (typeof rec.message === "string" && rec.message.length > 0) return rec.message;
  }
  const trimmed = text.trim();
  return trimmed.length > 0 ? trimmed : `Request failed (${status})`;
}

/** Maps live TypeScript code-reference snapshot + LSP status into a background task entry. */
export function mapCodeReferencesTask(
  snapshot: TsCodeRefSnapshot | null,
  diagnostics: CodeDiagnosticsState,
  retry?: () => Promise<void>,
  now: () => number = () => Date.now(),
): ReactiveTaskSpec {
  const title = t.tasks.names.codeReferences;
  const at = now();

  if (snapshot === null) {
    if (diagnostics.status === "unavailable") {
      return {
        id: "code-references",
        title,
        status: {
          kind: "failed",
          failedAt: at,
          error: diagnostics.reason ?? t.problems.lspUnavailable,
        },
        canRetry: Boolean(retry),
        ...(retry ? { retry } : {}),
      };
    }
    return {
      id: "code-references",
      title,
      status: {
        kind: "running",
        startedAt: at,
        detail: "Starting TypeScript language service",
      },
      canRetry: false,
      ...(retry ? { retry } : {}),
    };
  }

  const coverages = collectCoverages(snapshot);
  const unknownDetail = formatUnknownReasons(snapshot.unknownReasons);

  if (coverages.includes("unavailable")) {
    const detail = unknownDetail ?? (snapshot.revision > 0 ? `r${snapshot.revision}` : undefined);
    return {
      id: "code-references",
      title,
      status: {
        kind: "failed",
        failedAt: at,
        error: snapshot.reason ?? diagnostics.reason ?? "Code reference analysis unavailable",
        ...(detail !== undefined ? { detail } : {}),
      },
      canRetry: Boolean(retry),
      ...(retry ? { retry } : {}),
    };
  }

  if (coverages.includes("stale")) {
    if (snapshot.activity === "scanning") {
      return {
        id: "code-references",
        title,
        status: {
          kind: "running",
          startedAt: at,
          detail:
            snapshot.revision > 0
              ? `Scanning code references · r${snapshot.revision}`
              : "Scanning code references",
        },
        canRetry: false,
        ...(retry ? { retry } : {}),
      };
    }
    const detailParts = [
      ...(unknownDetail !== undefined ? [unknownDetail] : []),
      ...(snapshot.revision > 0 ? [`r${snapshot.revision}`] : []),
    ];
    return {
      id: "code-references",
      title,
      status: {
        kind: "stale",
        updatedAt: at,
        reason: snapshot.reason ?? "Code references syncing",
        ...(detailParts.length > 0 ? { detail: detailParts.join("\n") } : {}),
      },
      canRetry: Boolean(retry),
      ...(retry ? { retry } : {}),
    };
  }

  if (coverages.includes("unknown-code")) {
    const extra = unknownDetail ?? snapshot.reason;
    const summary =
      snapshot.unknownReasons.length > 0
        ? `Resolved ${snapshot.sites.length} ${snapshot.sites.length === 1 ? "usage" : "usages"} · partial coverage (${snapshot.unknownReasons.length} dynamic or unresolved) · r${snapshot.revision}`
        : `Resolved ${snapshot.sites.length} ${snapshot.sites.length === 1 ? "usage" : "usages"} · partial coverage · r${snapshot.revision}`;
    const detail = extra !== undefined ? `${summary}\n${extra}` : summary;
    return {
      id: "code-references",
      title,
      status: {
        kind: "succeeded",
        finishedAt: at,
        detail,
      },
      canRetry: false,
      ...(retry ? { retry } : {}),
    };
  }

  return {
    id: "code-references",
    title,
    status: {
      kind: "succeeded",
      finishedAt: at,
      detail: `Resolved ${snapshot.sites.length} ${snapshot.sites.length === 1 ? "usage" : "usages"} · r${snapshot.revision}`,
    },
    canRetry: false,
    ...(retry ? { retry } : {}),
  };
}

/** Maps `/api/content/state` sync lifecycle into a background task entry. */
export function mapContentStateTask(
  contentState: ContentLoadState,
  retry?: () => Promise<void>,
  now: () => number = () => Date.now(),
): ReactiveTaskSpec {
  const title = t.tasks.names.contentState;
  const at = now();
  switch (contentState.status) {
    case "pending":
      return {
        id: "content-state",
        title,
        status: { kind: "running", startedAt: at, detail: "Syncing tables and i18n snapshot" },
        canRetry: false,
        ...(retry ? { retry } : {}),
      };
    case "ready":
      return {
        id: "content-state",
        title,
        status: { kind: "succeeded", finishedAt: at, detail: `v${contentState.version}` },
        canRetry: false,
        ...(retry ? { retry } : {}),
      };
    case "error":
      return {
        id: "content-state",
        title,
        status: {
          kind: "failed",
          failedAt: at,
          error: contentState.error,
          ...(contentState.lastValid
            ? { detail: `Using cached v${contentState.lastValid.version}` }
            : {}),
        },
        canRetry: Boolean(retry),
        ...(retry ? { retry } : {}),
      };
  }
}

/** Maps game code compile / hot-reload status into a background task entry. */
export function mapCodeBuildTask(
  code: { readonly error: string | null } | null,
  pendingReload: boolean,
  retry?: () => Promise<void>,
  now: () => number = () => Date.now(),
): ReactiveTaskSpec {
  const title = t.tasks.names.codeBuild;
  const at = now();

  if (code !== null && code.error !== null) {
    return {
      id: "code-build",
      title,
      status: { kind: "failed", failedAt: at, error: code.error },
      canRetry: Boolean(retry),
      ...(retry ? { retry } : {}),
    };
  }
  if (pendingReload) {
    return {
      id: "code-build",
      title,
      status: {
        kind: "stale",
        updatedAt: at,
        reason: "Project updated; commit or discard local drafts to refresh",
      },
      canRetry: Boolean(retry),
      ...(retry ? { retry } : {}),
    };
  }
  if (code !== null) {
    return {
      id: "code-build",
      title,
      status: { kind: "stale", updatedAt: at, reason: t.app.codeWaits },
      canRetry: Boolean(retry),
      ...(retry ? { retry } : {}),
    };
  }
  return {
    id: "code-build",
    title,
    status: { kind: "succeeded", finishedAt: at, detail: "Code up to date" },
    canRetry: false,
    ...(retry ? { retry } : {}),
  };
}

/** Maps live edit-session WebSocket connection state into a background task entry. */
export function mapSessionTask(
  connection: ClientState["connection"],
  retry?: () => Promise<void>,
  now: () => number = () => Date.now(),
): ReactiveTaskSpec {
  const title = t.tasks.names.session;
  const at = now();
  switch (connection) {
    case "connecting":
      return {
        id: "session",
        title,
        status: { kind: "running", startedAt: at, detail: t.app.connecting },
        canRetry: false,
        ...(retry ? { retry } : {}),
      };
    case "open":
      return {
        id: "session",
        title,
        status: { kind: "succeeded", finishedAt: at, detail: "Connected" },
        canRetry: false,
        ...(retry ? { retry } : {}),
      };
    case "lost":
      return {
        id: "session",
        title,
        status: { kind: "failed", failedAt: at, error: t.app.lost },
        canRetry: Boolean(retry),
        ...(retry ? { retry } : {}),
      };
    case "refused":
      return {
        id: "session",
        title,
        status: { kind: "failed", failedAt: at, error: t.app.refused },
        canRetry: Boolean(retry),
        ...(retry ? { retry } : {}),
      };
  }
}

export interface ServicesTaskActions {
  readonly refresh: () => Promise<void>;
  readonly startService: (service: string) => Promise<boolean | void>;
  readonly stopService: (service: string) => Promise<boolean | void>;
  readonly requestReset: (service: string, volume: boolean) => Promise<void>;
}

function mapSingleServiceItem(
  item: ServiceStatusItem,
  drawerState: ServicesDrawerState,
  actions: ServicesTaskActions,
  at: number,
  retainedError?: string,
): ReactiveTaskSpec | null {
  const id = `service:${item.name}`;
  const title = t.tasks.names.service(item.name);
  const { mutation, reset } = drawerState;
  const batchBusy = mutation.status === "running" && mutation.scope === "all";

  if (mutation.status === "running" && mutation.service === item.name) {
    return {
      id,
      title,
      status: {
        kind: "running",
        startedAt: at,
        detail: mutation.action === "start" ? t.services.start : t.services.stop,
      },
      canRetry: false,
    };
  }
  if (
    (reset.status === "requestingToken" || reset.status === "executing") &&
    reset.service === item.name
  ) {
    return {
      id,
      title,
      status: { kind: "running", startedAt: at, detail: t.services.executingReset },
      canRetry: false,
    };
  }
  if (mutation.status === "failed" && mutation.service === item.name) {
    const retryAction =
      mutation.action === "stop"
        ? () => actions.stopService(item.name)
        : () => actions.startService(item.name);
    return {
      id,
      title,
      status: { kind: "failed", failedAt: at, error: mutation.error.message },
      canRetry: true,
      retry: retryAction,
    };
  }
  if (reset.status === "failed" && reset.service === item.name) {
    return {
      id,
      title,
      status: { kind: "failed", failedAt: at, error: reset.error.message },
      canRetry: !batchBusy,
      ...(!batchBusy ? { retry: () => actions.requestReset(item.name, reset.volume) } : {}),
    };
  }
  if (reset.status === "awaitingConfirm" && reset.service === item.name) {
    return {
      id,
      title,
      status: { kind: "stale", updatedAt: at, reason: "Confirm reset in the Services drawer" },
      canRetry: false,
    };
  }
  if (mutation.status === "approvalRequired" && mutation.service === item.name) {
    return {
      id,
      title,
      status: {
        kind: "stale",
        updatedAt: at,
        reason: "Approve image and volumes in the Services drawer",
      },
      canRetry: false,
    };
  }
  if (mutation.status === "customOptInRequired" && mutation.service === item.name) {
    return {
      id,
      title,
      status: {
        kind: "stale",
        updatedAt: at,
        reason: "Allow custom container service in the Services drawer",
      },
      canRetry: false,
    };
  }

  if (retainedError !== undefined) {
    return {
      id,
      title,
      status: { kind: "failed", failedAt: at, error: retainedError },
      canRetry: !batchBusy,
      ...(!batchBusy ? { retry: () => actions.startService(item.name) } : {}),
    };
  }

  switch (item.status) {
    case "running": {
      const ports = formatPorts(item.ports);
      return {
        id,
        title,
        status: {
          kind: "succeeded",
          finishedAt: at,
          detail: ports ? `${t.services.status.running} · ${ports}` : t.services.status.running,
        },
        canRetry: false,
      };
    }
    case "missing":
      return null;
    case "stopped":
      if (!item.volumePresent) {
        return {
          id,
          title,
          status: {
            kind: "succeeded",
            finishedAt: at,
            detail: item.reason ?? t.services.status.stopped,
          },
          canRetry: !batchBusy,
          ...(!batchBusy ? { retry: () => actions.startService(item.name) } : {}),
        };
      }
      return {
        id,
        title,
        status: {
          kind: "stale",
          updatedAt: at,
          reason: t.services.status[item.status],
          ...(item.reason !== undefined ? { detail: item.reason } : {}),
        },
        canRetry: !batchBusy,
        ...(!batchBusy ? { retry: () => actions.startService(item.name) } : {}),
      };
    case "config_drifted":
      return {
        id,
        title,
        status: {
          kind: "stale",
          updatedAt: at,
          reason: t.services.status[item.status],
          ...(item.reason !== undefined ? { detail: item.reason } : {}),
        },
        canRetry: !batchBusy,
        ...(!batchBusy ? { retry: () => actions.startService(item.name) } : {}),
      };
    case "tampered":
      return {
        id,
        title,
        status: {
          kind: "failed",
          failedAt: at,
          error: item.reason ?? t.services.status.tampered,
        },
        canRetry: !batchBusy,
        ...(!batchBusy ? { retry: () => actions.startService(item.name) } : {}),
      };
  }
}

/** Maps `ServicesController` drawer state into background task entries. */
export function mapServicesTasks(
  drawerState: ServicesDrawerState,
  actions: ServicesTaskActions,
  now: () => number = () => Date.now(),
  retainedErrors?: ReadonlyMap<string, string>,
): readonly ReactiveTaskSpec[] {
  if (!drawerState.open) return [];
  const at = now();
  const { snapshot } = drawerState;
  const services = snapshot.status === "ready" ? snapshot.services : (snapshot.previous ?? []);
  const specs: ReactiveTaskSpec[] = [];

  if (snapshot.status === "loading" && services.length === 0) {
    specs.push({
      id: "services:status",
      title: t.tasks.names.servicesStatus,
      status: { kind: "running", startedAt: at, detail: t.services.loading },
      canRetry: false,
    });
    return specs;
  }

  if (snapshot.status === "error") {
    specs.push({
      id: "services:status",
      title: t.tasks.names.servicesStatus,
      status: { kind: "failed", failedAt: at, error: snapshot.error.message },
      canRetry: true,
      retry: actions.refresh,
    });
  }

  for (const item of services) {
    const mapped = mapSingleServiceItem(
      item,
      drawerState,
      actions,
      at,
      retainedErrors?.get(item.name),
    );
    if (mapped !== null) specs.push(mapped);
  }

  return specs;
}

export interface EditorTasksBindingDeps {
  readonly editor: EditorService;
  readonly shell: Observable<{ readonly code: { readonly error: string | null } | null }>;
  readonly diagnostics?: Observable<CodeDiagnosticsState>;
  readonly now?: () => number;
}

/**
 * Triggers a real server-side code reference rescan via `POST /api/content/references/resync`
 * and updates `liveCodeReferences` and `editor.codeRefSnapshot` with the returned snapshot.
 */
export async function resyncCodeReferences(editor: EditorService): Promise<TsCodeRefSnapshot> {
  const res = await editor.service.requestJson<unknown>(
    "POST",
    "/api/content/references/resync",
    {},
  );
  if (!res.ok) {
    throw new Error(extractHttpError(res.status, res.data, res.text));
  }
  const decoded = decodeCodeRefSnapshot(res.data);
  if (Result.isFailure(decoded)) {
    throw new Error("Server returned an invalid code references snapshot");
  }
  const snapshot = decoded.success as unknown as TsCodeRefSnapshot;
  const applied = publishCodeRefSnapshot(snapshot, editor);
  if (applied !== snapshot) {
    return applied;
  }
  if (applied.status === "unavailable") {
    throw new Error(applied.reason ?? "Code reference analysis unavailable");
  }
  return applied;
}

/** Subscribes `store` to core editor background subsystems (`code-references`, `content-state`, `code-build`, `session`). */
export function bindEditorTasks(store: TasksStore, deps: EditorTasksBindingDeps): () => void {
  const { editor, shell, diagnostics = codeDiagnostics, now = () => Date.now() } = deps;

  const retryCodeReferences = async () => {
    await resyncCodeReferences(editor);
  };

  const retryContentState = async () => {
    await editor.refreshContentState();
    const current = editor.contentState.state;
    if (current.status === "error") {
      throw new Error(current.error);
    }
  };

  const retryCodeBuild = async () => {
    if (editor.pendingReload.state.pending) {
      editor.reloadNow();
      return;
    }
    const res = await editor.service.requestJson<{
      readonly ok?: boolean;
      readonly error?: string;
    }>("POST", "/_editor/code/rebuild", {});
    if (!res.ok || res.data?.ok === false) {
      throw new Error(extractHttpError(res.status, res.data, res.text));
    }
  };

  const retrySession = async () => {
    const alive = await editor.service.requestJson("GET", "/_session/alive");
    if (!alive.ok) {
      throw new Error(
        alive.status === 403
          ? t.app.refused
          : extractHttpError(alive.status, alive.data, alive.text),
      );
    }
    const initial = editor.connection.state.connection;
    if (initial === "open") return;
    if (initial === "refused") {
      throw new Error(t.app.refused);
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let stop: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (cb: () => void) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        stop?.();
        cb();
      };
      const check = () => {
        const cur = editor.connection.state.connection;
        if (cur === "open") finish(resolve);
        else if (cur === "refused") finish(() => reject(new Error(t.app.refused)));
      };
      stop = editor.connection.subscribe(check);
      timer = setTimeout(() => finish(() => reject(new Error(t.app.lost))), 3000);
      check();
    });
  };

  const sync = () => {
    store.setReactiveGroup("core", [
      mapCodeReferencesTask(
        editor.codeRefSnapshot.state.current,
        diagnostics.state,
        retryCodeReferences,
        now,
      ),
      mapContentStateTask(editor.contentState.state, retryContentState, now),
      mapCodeBuildTask(shell.state.code, editor.pendingReload.state.pending, retryCodeBuild, now),
      mapSessionTask(editor.connection.state.connection, retrySession, now),
    ]);
  };

  const stops = [
    editor.codeRefSnapshot.subscribe(sync),
    diagnostics.subscribe(sync),
    editor.contentState.subscribe(sync),
    editor.pendingReload.subscribe(sync),
    shell.subscribe(sync),
    editor.connection.subscribe(sync),
  ];
  sync();

  return () => {
    for (const stop of stops) stop();
  };
}

/** Subscribes `store` to `ServicesController` state when the project configures local Docker services. */
export function bindServicesTasks(
  store: TasksStore,
  controller: ServicesController,
  now: () => number = () => Date.now(),
): () => void {
  const ensureOpen = async () => {
    if (!controller.store.state.current.open) {
      await controller.open();
    }
  };

  // Serialize mutations because ServicesController holds a single active `mutation`/`reset` slot,
  // and retain per-service mutation errors so a subsequent service retry never erases an earlier failure.
  const retainedErrors = new Map<string, string>();
  let mutationTail: Promise<void> = Promise.resolve();
  const enqueueMutation = <T>(work: () => Promise<T>): Promise<T> => {
    const run = mutationTail.then(work, work);
    mutationTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const assertStatusError = () => {
    const cur = controller.store.state.current;
    if (!cur.open) return;
    if (cur.snapshot.status === "error") throw new Error(cur.snapshot.error.message);
  };

  const assertServiceMutationError = (targetService: string) => {
    const cur = controller.store.state.current;
    if (!cur.open) return;
    if (cur.mutation.status === "failed" && cur.mutation.service === targetService) {
      throw new Error(cur.mutation.error.message);
    }
    if (cur.snapshot.status === "error") throw new Error(cur.snapshot.error.message);
  };

  const assertServiceResetError = (targetService: string) => {
    const cur = controller.store.state.current;
    if (!cur.open) return;
    if (cur.reset.status === "failed" && cur.reset.service === targetService) {
      throw new Error(cur.reset.error.message);
    }
  };

  const actions: ServicesTaskActions = {
    refresh: () =>
      enqueueMutation(async () => {
        await ensureOpen();
        await controller.refresh();
        assertStatusError();
      }),
    startService: (service) =>
      enqueueMutation(async () => {
        await ensureOpen();
        const outcome = await controller.startService(service);
        if (outcome === "busy") {
          return false;
        }
        assertServiceMutationError(service);
        retainedErrors.delete(service);
        return true;
      }),
    stopService: (service) =>
      enqueueMutation(async () => {
        await ensureOpen();
        const outcome = await controller.stopService(service);
        if (outcome === "busy") {
          return false;
        }
        assertServiceMutationError(service);
        retainedErrors.delete(service);
        return true;
      }),
    requestReset: (service, volume) =>
      enqueueMutation(async () => {
        await ensureOpen();
        await controller.requestReset(service, volume);
        assertServiceResetError(service);
      }),
  };

  const sync = () => {
    const cur = controller.store.state.current;
    if (!cur.open) {
      retainedErrors.clear();
    } else {
      if (cur.mutation.status === "running") {
        retainedErrors.delete(cur.mutation.service);
      } else if (cur.mutation.status === "failed") {
        retainedErrors.set(cur.mutation.service, cur.mutation.error.message);
      } else if (
        cur.mutation.status === "approvalRequired" ||
        cur.mutation.status === "customOptInRequired"
      ) {
        retainedErrors.delete(cur.mutation.service);
      }
      if (cur.snapshot.status === "ready") {
        for (const item of cur.snapshot.services) {
          if (item.status === "running") {
            retainedErrors.delete(item.name);
          }
        }
      }
    }
    store.setReactiveGroup("services", mapServicesTasks(cur, actions, now, retainedErrors));
  };

  const stop = controller.store.subscribe(sync);
  sync();

  return () => {
    stop();
    store.setReactiveGroup("services", []);
  };
}
