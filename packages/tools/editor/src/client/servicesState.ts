import { Store } from "./store";

export const SERVICES_WS_PROTOCOL = "takten-services-logs";
export const MAX_CLIENT_LOG_LINES = 500;
export const ALL_SERVICES_TARGET = "*";

export type ServiceMutationScope = "service" | "all";
export type ServiceMutationOutcome = "dispatched" | "busy";

export type ServiceRuntimeStatus =
  "running" | "stopped" | "missing" | "config_drifted" | "tampered";

export interface ServiceStatusItem {
  readonly name: string;
  readonly kind: "postgres" | "redis" | "rustfs" | "custom";
  readonly status: ServiceRuntimeStatus;
  readonly image: string;
  readonly containerName: string;
  readonly volumeName?: string;
  readonly volumePresent: boolean;
  readonly ports: Readonly<Record<string, number>>;
  readonly envKeys: readonly string[];
  readonly reason?: string;
}

export interface ServicesErrorInfo {
  readonly errorTag: string;
  readonly code?: string;
  readonly message: string;
}

export type ServicesSnapshotState =
  | {
      readonly status: "loading";
      readonly requestId: number;
      readonly previous?: readonly ServiceStatusItem[];
    }
  | { readonly status: "ready"; readonly services: readonly ServiceStatusItem[] }
  | {
      readonly status: "error";
      readonly error: ServicesErrorInfo;
      readonly previous?: readonly ServiceStatusItem[];
    };

export type ServiceMutationState =
  | { readonly status: "idle" }
  | {
      readonly status: "running";
      readonly action: "start" | "stop";
      readonly service: string;
      readonly requestId: number;
      readonly scope?: ServiceMutationScope;
    }
  | {
      readonly status: "approvalRequired";
      readonly service: string;
      readonly scope?: ServiceMutationScope;
      readonly pinnedImages: Readonly<Record<string, string>>;
      readonly volumes: readonly string[];
      readonly initSqlPaths: readonly string[];
      readonly hasCustomServices: boolean;
    }
  | {
      readonly status: "customOptInRequired";
      readonly service: string;
      readonly scope?: ServiceMutationScope;
      readonly customServices: readonly string[];
    }
  | {
      readonly status: "failed";
      readonly action: "start" | "stop";
      readonly service: string;
      readonly scope?: ServiceMutationScope;
      readonly error: ServicesErrorInfo;
    };

export type ServiceLogsState =
  | { readonly status: "closed" }
  | {
      readonly status: "connecting";
      readonly service: string;
      readonly tail: number;
      readonly connectionId: number;
    }
  | {
      readonly status: "streaming";
      readonly service: string;
      readonly tail: number;
      readonly connectionId: number;
      readonly lines: readonly string[];
      readonly truncated: boolean;
    }
  | {
      readonly status: "ended";
      readonly service: string;
      readonly tail: number;
      readonly connectionId: number;
      readonly lines: readonly string[];
      readonly truncated: boolean;
    }
  | {
      readonly status: "error";
      readonly service: string;
      readonly tail: number;
      readonly connectionId: number;
      readonly lines: readonly string[];
      readonly error: ServicesErrorInfo;
    };

export type ResetFlowState =
  | { readonly status: "idle" }
  | {
      readonly status: "requestingToken";
      readonly service: string;
      readonly volume: boolean;
      readonly requestId: number;
    }
  | {
      readonly status: "awaitingConfirm";
      readonly service: string;
      readonly volume: boolean;
      readonly confirmToken: string;
      readonly expiresAtMs: number;
    }
  | {
      readonly status: "executing";
      readonly service: string;
      readonly volume: boolean;
      readonly requestId: number;
    }
  | {
      readonly status: "failed";
      readonly service: string;
      readonly volume: boolean;
      readonly error: ServicesErrorInfo;
    };

export interface ServicesDrawerState {
  readonly open: boolean;
  readonly snapshot: ServicesSnapshotState;
  readonly mutation: ServiceMutationState;
  readonly logs: ServiceLogsState;
  readonly reset: ResetFlowState;
}

export type ServicesDrawerEvent =
  | { readonly type: "OPEN"; readonly requestId: number }
  | { readonly type: "CLOSE" }
  | { readonly type: "STATUS_REFRESH"; readonly requestId: number }
  | {
      readonly type: "STATUS_LOADED";
      readonly requestId: number;
      readonly services: readonly ServiceStatusItem[];
    }
  | {
      readonly type: "STATUS_FAILED";
      readonly requestId: number;
      readonly error: ServicesErrorInfo;
    }
  | {
      readonly type: "MUTATION_START";
      readonly requestId: number;
      readonly action: "start" | "stop";
      readonly service: string;
      readonly scope?: ServiceMutationScope;
    }
  | { readonly type: "MUTATION_SUCCEEDED"; readonly requestId: number }
  | {
      readonly type: "MUTATION_APPROVAL_REQUIRED";
      readonly requestId: number;
      readonly service: string;
      readonly pinnedImages: Readonly<Record<string, string>>;
      readonly volumes: readonly string[];
      readonly initSqlPaths: readonly string[];
      readonly hasCustomServices: boolean;
    }
  | {
      readonly type: "MUTATION_CUSTOM_OPT_IN_REQUIRED";
      readonly requestId: number;
      readonly service: string;
      readonly customServices: readonly string[];
    }
  | {
      readonly type: "MUTATION_FAILED";
      readonly requestId: number;
      readonly error: ServicesErrorInfo;
    }
  | { readonly type: "MUTATION_DISMISS" }
  | {
      readonly type: "LOGS_OPEN";
      readonly service: string;
      readonly tail: number;
      readonly connectionId: number;
    }
  | { readonly type: "LOG_LINE"; readonly connectionId: number; readonly line: string }
  | { readonly type: "LOGS_ENDED"; readonly connectionId: number }
  | {
      readonly type: "LOGS_ERROR";
      readonly connectionId: number;
      readonly error: ServicesErrorInfo;
    }
  | { readonly type: "LOGS_CLEAR" }
  | { readonly type: "LOGS_CLOSE" }
  | {
      readonly type: "RESET_REQUEST_TOKEN";
      readonly requestId: number;
      readonly service: string;
      readonly volume: boolean;
    }
  | {
      readonly type: "RESET_TOKEN_ISSUED";
      readonly requestId: number;
      readonly service: string;
      readonly volume: boolean;
      readonly confirmToken: string;
      readonly expiresAtMs: number;
    }
  | { readonly type: "RESET_EXECUTE"; readonly requestId: number }
  | { readonly type: "RESET_SUCCEEDED"; readonly requestId: number }
  | {
      readonly type: "RESET_FAILED";
      readonly requestId: number;
      readonly error: ServicesErrorInfo;
    }
  | { readonly type: "RESET_CANCEL" };

export const createInitialServicesDrawerState = (): ServicesDrawerState => ({
  open: false,
  snapshot: { status: "loading", requestId: 0 },
  mutation: { status: "idle" },
  logs: { status: "closed" },
  reset: { status: "idle" },
});

function previousServicesOf(
  snapshot: ServicesSnapshotState,
): readonly ServiceStatusItem[] | undefined {
  switch (snapshot.status) {
    case "ready":
      return snapshot.services;
    case "loading":
    case "error":
      return snapshot.previous;
  }
}

function appendBoundedLine(
  lines: readonly string[],
  truncated: boolean,
  nextLine: string,
): { readonly lines: readonly string[]; readonly truncated: boolean } {
  if (lines.length < MAX_CLIENT_LOG_LINES) {
    return { lines: [...lines, nextLine], truncated };
  }
  return {
    lines: [...lines.slice(lines.length - MAX_CLIENT_LOG_LINES + 1), nextLine],
    truncated: true,
  };
}

/** Single pure transition function for the active service mutation state. */
export function reduceServiceMutation(
  prev: ServiceMutationState,
  event: ServicesDrawerEvent,
): ServiceMutationState {
  switch (event.type) {
    case "MUTATION_START":
      return {
        status: "running",
        action: event.action,
        service: event.service,
        requestId: event.requestId,
        ...(event.scope !== undefined ? { scope: event.scope } : {}),
      };
    case "MUTATION_SUCCEEDED":
      if (prev.status !== "running" || prev.requestId !== event.requestId) {
        return prev;
      }
      return { status: "idle" };
    case "MUTATION_APPROVAL_REQUIRED":
      if (prev.status !== "running" || prev.requestId !== event.requestId) {
        return prev;
      }
      return {
        status: "approvalRequired",
        service: event.service,
        ...(prev.scope !== undefined ? { scope: prev.scope } : {}),
        pinnedImages: event.pinnedImages,
        volumes: event.volumes,
        initSqlPaths: event.initSqlPaths,
        hasCustomServices: event.hasCustomServices,
      };
    case "MUTATION_CUSTOM_OPT_IN_REQUIRED":
      if (prev.status !== "running" || prev.requestId !== event.requestId) {
        return prev;
      }
      return {
        status: "customOptInRequired",
        service: event.service,
        ...(prev.scope !== undefined ? { scope: prev.scope } : {}),
        customServices: event.customServices,
      };
    case "MUTATION_FAILED":
      if (prev.status !== "running" || prev.requestId !== event.requestId) {
        return prev;
      }
      return {
        status: "failed",
        action: prev.action,
        service: prev.service,
        ...(prev.scope !== undefined ? { scope: prev.scope } : {}),
        error: event.error,
      };
    case "MUTATION_DISMISS":
      return prev.status === "running" ? prev : { status: "idle" };
    default:
      return prev;
  }
}

/** Single pure transition function for the Services drawer state machine. */
export function reduceServicesDrawer(
  state: ServicesDrawerState,
  event: ServicesDrawerEvent,
): ServicesDrawerState {
  if (event.type === "CLOSE") {
    return {
      ...state,
      open: false,
      snapshot: { status: "loading", requestId: 0 },
      logs: { status: "closed" },
      reset: { status: "idle" },
    };
  }
  if (event.type === "OPEN") {
    const previous = state.open ? previousServicesOf(state.snapshot) : undefined;
    return {
      ...state,
      open: true,
      snapshot: {
        status: "loading",
        requestId: event.requestId,
        ...(previous ? { previous } : {}),
      },
      logs: state.open ? state.logs : { status: "closed" },
      reset: state.open ? state.reset : { status: "idle" },
    };
  }

  switch (event.type) {
    case "MUTATION_START":
    case "MUTATION_SUCCEEDED":
    case "MUTATION_APPROVAL_REQUIRED":
    case "MUTATION_CUSTOM_OPT_IN_REQUIRED":
    case "MUTATION_FAILED":
    case "MUTATION_DISMISS": {
      const nextMutation = reduceServiceMutation(state.mutation, event);
      return nextMutation === state.mutation ? state : { ...state, mutation: nextMutation };
    }
  }

  if (!state.open) {
    return state;
  }

  switch (event.type) {
    case "STATUS_REFRESH": {
      const previous = previousServicesOf(state.snapshot);
      return {
        ...state,
        snapshot: {
          status: "loading",
          requestId: event.requestId,
          ...(previous ? { previous } : {}),
        },
      };
    }
    case "STATUS_LOADED": {
      if (state.snapshot.status !== "loading" || state.snapshot.requestId !== event.requestId) {
        return state;
      }
      return {
        ...state,
        snapshot: { status: "ready", services: event.services },
      };
    }
    case "STATUS_FAILED": {
      if (state.snapshot.status !== "loading" || state.snapshot.requestId !== event.requestId) {
        return state;
      }
      const previous = state.snapshot.previous;
      return {
        ...state,
        snapshot: {
          status: "error",
          error: event.error,
          ...(previous ? { previous } : {}),
        },
      };
    }
    case "LOGS_OPEN": {
      return {
        ...state,
        logs: {
          status: "connecting",
          service: event.service,
          tail: event.tail,
          connectionId: event.connectionId,
        },
      };
    }
    case "LOG_LINE": {
      const { logs } = state;
      if (logs.status === "closed" || logs.connectionId !== event.connectionId) {
        return state;
      }
      if (logs.status === "connecting") {
        return {
          ...state,
          logs: {
            status: "streaming",
            service: logs.service,
            tail: logs.tail,
            connectionId: logs.connectionId,
            lines: [event.line],
            truncated: false,
          },
        };
      }
      if (logs.status === "streaming") {
        const next = appendBoundedLine(logs.lines, logs.truncated, event.line);
        return {
          ...state,
          logs: {
            ...logs,
            lines: next.lines,
            truncated: next.truncated,
          },
        };
      }
      return state;
    }
    case "LOGS_ENDED": {
      const { logs } = state;
      if (logs.status === "closed" || logs.connectionId !== event.connectionId) {
        return state;
      }
      if (logs.status === "connecting") {
        return {
          ...state,
          logs: {
            status: "ended",
            service: logs.service,
            tail: logs.tail,
            connectionId: logs.connectionId,
            lines: [],
            truncated: false,
          },
        };
      }
      if (logs.status === "streaming") {
        return {
          ...state,
          logs: {
            status: "ended",
            service: logs.service,
            tail: logs.tail,
            connectionId: logs.connectionId,
            lines: logs.lines,
            truncated: logs.truncated,
          },
        };
      }
      return state;
    }
    case "LOGS_ERROR": {
      const { logs } = state;
      if (logs.status === "closed" || logs.connectionId !== event.connectionId) {
        return state;
      }
      const lines =
        logs.status === "streaming" || logs.status === "ended" || logs.status === "error"
          ? logs.lines
          : [];
      return {
        ...state,
        logs: {
          status: "error",
          service: logs.service,
          tail: logs.tail,
          connectionId: logs.connectionId,
          lines,
          error: event.error,
        },
      };
    }
    case "LOGS_CLEAR": {
      const { logs } = state;
      if (logs.status === "streaming" || logs.status === "ended" || logs.status === "error") {
        return {
          ...state,
          logs: {
            ...logs,
            lines: [],
            ...(logs.status !== "error" ? { truncated: false } : {}),
          },
        };
      }
      return state;
    }
    case "LOGS_CLOSE": {
      return {
        ...state,
        logs: { status: "closed" },
      };
    }
    case "RESET_REQUEST_TOKEN": {
      return {
        ...state,
        reset: {
          status: "requestingToken",
          service: event.service,
          volume: event.volume,
          requestId: event.requestId,
        },
      };
    }
    case "RESET_TOKEN_ISSUED": {
      if (
        state.reset.status !== "requestingToken" ||
        state.reset.requestId !== event.requestId ||
        state.reset.service !== event.service ||
        state.reset.volume !== event.volume
      ) {
        return state;
      }
      return {
        ...state,
        reset: {
          status: "awaitingConfirm",
          service: event.service,
          volume: event.volume,
          confirmToken: event.confirmToken,
          expiresAtMs: event.expiresAtMs,
        },
      };
    }
    case "RESET_EXECUTE": {
      if (state.reset.status !== "awaitingConfirm") {
        return state;
      }
      return {
        ...state,
        reset: {
          status: "executing",
          service: state.reset.service,
          volume: state.reset.volume,
          requestId: event.requestId,
        },
      };
    }
    case "RESET_SUCCEEDED": {
      if (state.reset.status !== "executing" || state.reset.requestId !== event.requestId) {
        return state;
      }
      return {
        ...state,
        reset: { status: "idle" },
      };
    }
    case "RESET_FAILED": {
      const current = state.reset;
      if (
        (current.status !== "requestingToken" && current.status !== "executing") ||
        current.requestId !== event.requestId
      ) {
        return state;
      }
      return {
        ...state,
        reset: {
          status: "failed",
          service: current.service,
          volume: current.volume,
          error: event.error,
        },
      };
    }
    case "RESET_CANCEL": {
      return {
        ...state,
        reset: { status: "idle" },
      };
    }
  }
}

export interface ServiceJsonResponse<T = unknown> {
  readonly ok: boolean;
  readonly status: number;
  readonly data: T | null;
  readonly text: string;
}

export interface ServicesWebSocketLike {
  close(code?: number, reason?: string): void;
}

export interface ServicesWebSocketHandlers {
  readonly onMessage: (data: unknown) => void;
  readonly onError: () => void;
  readonly onClose: () => void;
}

export interface ServicesTransport {
  readonly requestJson: (
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ) => Promise<ServiceJsonResponse>;
  readonly wsProtocols: (protocol: string) => readonly string[];
  readonly baseHref: () => string;
  readonly connectWebSocket: (
    url: string,
    protocols: readonly string[],
    handlers: ServicesWebSocketHandlers,
  ) => ServicesWebSocketLike;
}

function parseErrorInfo(res: ServiceJsonResponse<Record<string, unknown>>): ServicesErrorInfo {
  const data = res.data;
  const errorTag = typeof data?.errorTag === "string" ? data.errorTag : `HTTP_${res.status}`;
  const code = typeof data?.code === "string" ? data.code : undefined;
  const message =
    typeof data?.message === "string"
      ? data.message
      : res.text.trim() || `Request failed (${res.status})`;
  return { errorTag, ...(code !== undefined ? { code } : {}), message };
}

/** Coordinates Services Drawer HTTP requests, two-phase reset tokens, and WS log stream cleanup. */
export class ServicesController {
  readonly store = new Store<{ readonly current: ServicesDrawerState }>({
    current: createInitialServicesDrawerState(),
  });
  private nextRequestId = 1;
  private nextConnectionId = 1;
  private activeSocket: ServicesWebSocketLike | null = null;
  private activeSocketConnId = 0;

  constructor(private readonly transport: ServicesTransport) {}

  private dispatch(event: ServicesDrawerEvent): void {
    this.store.set({ current: reduceServicesDrawer(this.store.state.current, event) });
  }

  private isBatchActive(): boolean {
    const { mutation } = this.store.state.current;
    return mutation.status === "running" && mutation.scope === "all";
  }

  private isResetBusy(): boolean {
    const current = this.store.state.current;
    return (
      current.open &&
      (current.reset.status === "requestingToken" || current.reset.status === "executing")
    );
  }

  private isAnyOperationBusy(): boolean {
    return this.store.state.current.mutation.status === "running" || this.isResetBusy();
  }

  private closeActiveSocket(): void {
    const socket = this.activeSocket;
    this.activeSocket = null;
    this.activeSocketConnId = 0;
    if (!socket) return;
    try {
      socket.close(1000, "closed");
    } catch {
      // Ignore already-closed sockets.
    }
  }

  async open(): Promise<void> {
    const requestId = this.nextRequestId++;
    this.dispatch({ type: "OPEN", requestId });
    await this.loadStatus(requestId);
  }

  close(): void {
    this.closeActiveSocket();
    this.dispatch({ type: "CLOSE" });
  }

  async refresh(): Promise<void> {
    const requestId = this.nextRequestId++;
    this.dispatch({ type: "STATUS_REFRESH", requestId });
    await this.loadStatus(requestId);
  }

  private async loadStatus(requestId: number): Promise<void> {
    try {
      const res = await this.transport.requestJson("GET", "/api/services/status");
      const payload = res.data as {
        readonly services?: readonly ServiceStatusItem[];
      } | null;
      if (!res.ok || !Array.isArray(payload?.services)) {
        this.dispatch({
          type: "STATUS_FAILED",
          requestId,
          error: parseErrorInfo(res as ServiceJsonResponse<Record<string, unknown>>),
        });
        return;
      }
      this.dispatch({
        type: "STATUS_LOADED",
        requestId,
        services: payload.services,
      });
    } catch (error) {
      this.dispatch({
        type: "STATUS_FAILED",
        requestId,
        error: {
          errorTag: "NetworkError",
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private async completeMutationSuccess(requestId: number): Promise<void> {
    const current = this.store.state.current;
    if (current.mutation.status !== "running" || current.mutation.requestId !== requestId) return;
    const shouldRefresh = current.open;
    this.dispatch({ type: "MUTATION_SUCCEEDED", requestId });
    if (shouldRefresh) {
      await this.refresh();
    }
  }

  private async settleMutationEvent(
    requestId: number,
    event: ServicesDrawerEvent,
    options: { readonly reconcileOnOpen?: boolean } = {},
  ): Promise<void> {
    const current = this.store.state.current;
    if (current.mutation.status !== "running" || current.mutation.requestId !== requestId) return;
    this.dispatch(event);
    if (options.reconcileOnOpen && this.store.state.current.open) {
      await this.refresh();
    }
  }

  private async executeStart(
    service: string,
    scope: ServiceMutationScope | undefined,
    options: { readonly approve?: boolean; readonly allowCustomServices?: boolean },
  ): Promise<void> {
    const requestId = this.nextRequestId++;
    this.dispatch({
      type: "MUTATION_START",
      requestId,
      action: "start",
      service,
      ...(scope !== undefined ? { scope } : {}),
    });
    try {
      const res = await this.transport.requestJson("POST", "/api/services/start", {
        ...(scope === "all" ? {} : { service }),
        ...(options.approve ? { approve: true } : {}),
        ...(options.allowCustomServices ? { allowCustomServices: true } : {}),
      });
      const payload = res.data as {
        readonly errorTag?: string;
        readonly services?: readonly string[];
        readonly approval?: {
          readonly pinnedImages: Readonly<Record<string, string>>;
          readonly volumes: readonly string[];
          readonly initSqlPaths: readonly string[];
          readonly hasCustomServices: boolean;
        };
      } | null;
      if (res.ok) {
        await this.completeMutationSuccess(requestId);
        return;
      }
      if (payload?.errorTag === "ServicesApprovalRequiredError" && payload.approval) {
        await this.settleMutationEvent(requestId, {
          type: "MUTATION_APPROVAL_REQUIRED",
          requestId,
          service,
          pinnedImages: payload.approval.pinnedImages,
          volumes: payload.approval.volumes,
          initSqlPaths: payload.approval.initSqlPaths,
          hasCustomServices: payload.approval.hasCustomServices,
        });
        return;
      }
      if (payload?.errorTag === "CustomServicesDisabledError") {
        await this.settleMutationEvent(requestId, {
          type: "MUTATION_CUSTOM_OPT_IN_REQUIRED",
          requestId,
          service,
          customServices: payload.services ?? (scope === "all" ? [] : [service]),
        });
        return;
      }
      await this.settleMutationEvent(
        requestId,
        {
          type: "MUTATION_FAILED",
          requestId,
          error: parseErrorInfo(res as ServiceJsonResponse<Record<string, unknown>>),
        },
        { reconcileOnOpen: scope === "all" },
      );
    } catch (error) {
      await this.settleMutationEvent(
        requestId,
        {
          type: "MUTATION_FAILED",
          requestId,
          error: {
            errorTag: "NetworkError",
            message: error instanceof Error ? error.message : String(error),
          },
        },
        { reconcileOnOpen: scope === "all" },
      );
    }
  }

  private async executeStop(
    service: string,
    scope: ServiceMutationScope | undefined,
  ): Promise<void> {
    const requestId = this.nextRequestId++;
    this.dispatch({
      type: "MUTATION_START",
      requestId,
      action: "stop",
      service,
      ...(scope !== undefined ? { scope } : {}),
    });
    try {
      const res = await this.transport.requestJson(
        "POST",
        "/api/services/stop",
        scope === "all" ? {} : { service },
      );
      if (res.ok) {
        await this.completeMutationSuccess(requestId);
        return;
      }
      await this.settleMutationEvent(
        requestId,
        {
          type: "MUTATION_FAILED",
          requestId,
          error: parseErrorInfo(res as ServiceJsonResponse<Record<string, unknown>>),
        },
        { reconcileOnOpen: scope === "all" },
      );
    } catch (error) {
      await this.settleMutationEvent(
        requestId,
        {
          type: "MUTATION_FAILED",
          requestId,
          error: {
            errorTag: "NetworkError",
            message: error instanceof Error ? error.message : String(error),
          },
        },
        { reconcileOnOpen: scope === "all" },
      );
    }
  }

  async startService(
    service: string,
    options: { readonly approve?: boolean; readonly allowCustomServices?: boolean } = {},
  ): Promise<ServiceMutationOutcome> {
    if (this.isBatchActive()) return "busy";
    await this.executeStart(service, undefined, options);
    return "dispatched";
  }

  async startAll(
    options: { readonly approve?: boolean; readonly allowCustomServices?: boolean } = {},
  ): Promise<ServiceMutationOutcome> {
    if (this.isAnyOperationBusy()) return "busy";
    await this.executeStart(ALL_SERVICES_TARGET, "all", options);
    return "dispatched";
  }

  async stopService(service: string): Promise<ServiceMutationOutcome> {
    if (this.isBatchActive()) return "busy";
    await this.executeStop(service, undefined);
    return "dispatched";
  }

  async stopAll(): Promise<ServiceMutationOutcome> {
    if (this.isAnyOperationBusy()) return "busy";
    await this.executeStop(ALL_SERVICES_TARGET, "all");
    return "dispatched";
  }

  dismissMutation(): void {
    this.dispatch({ type: "MUTATION_DISMISS" });
  }

  openLogs(service: string, tail = 100): void {
    this.closeActiveSocket();
    const connectionId = this.nextConnectionId++;
    this.dispatch({ type: "LOGS_OPEN", service, tail, connectionId });

    const wsUrl = new URL("/ws/services/logs", this.transport.baseHref().replace(/^http/i, "ws"));
    wsUrl.searchParams.set("service", service);
    wsUrl.searchParams.set("tail", String(tail));

    this.activeSocketConnId = connectionId;
    this.activeSocket = this.transport.connectWebSocket(
      wsUrl.href,
      this.transport.wsProtocols(SERVICES_WS_PROTOCOL),
      {
        onMessage: (data) => {
          if (this.activeSocketConnId !== connectionId) return;
          let msg: {
            readonly type?: unknown;
            readonly line?: unknown;
            readonly errorTag?: unknown;
            readonly message?: unknown;
          };
          try {
            msg = JSON.parse(String(data)) as typeof msg;
          } catch {
            return;
          }
          if (msg.type === "line" && typeof msg.line === "string") {
            this.dispatch({ type: "LOG_LINE", connectionId, line: msg.line });
          } else if (msg.type === "end") {
            this.dispatch({ type: "LOGS_ENDED", connectionId });
            this.closeActiveSocket();
          } else if (msg.type === "error") {
            this.dispatch({
              type: "LOGS_ERROR",
              connectionId,
              error: {
                errorTag: typeof msg.errorTag === "string" ? msg.errorTag : "LogsError",
                message: typeof msg.message === "string" ? msg.message : "Failed to stream logs",
              },
            });
            this.closeActiveSocket();
          }
        },
        onError: () => {
          if (this.activeSocketConnId !== connectionId) return;
          this.dispatch({
            type: "LOGS_ERROR",
            connectionId,
            error: {
              errorTag: "WebSocketError",
              message: "WebSocket log stream connection failed",
            },
          });
          this.closeActiveSocket();
        },
        onClose: () => {
          if (this.activeSocketConnId !== connectionId) return;
          this.activeSocket = null;
          this.activeSocketConnId = 0;
          this.dispatch({ type: "LOGS_ENDED", connectionId });
        },
      },
    );
  }

  clearLogs(): void {
    this.dispatch({ type: "LOGS_CLEAR" });
  }

  closeLogs(): void {
    this.closeActiveSocket();
    this.dispatch({ type: "LOGS_CLOSE" });
  }

  async requestReset(service: string, volume = true): Promise<void> {
    if (this.isBatchActive()) return;
    const requestId = this.nextRequestId++;
    this.dispatch({ type: "RESET_REQUEST_TOKEN", requestId, service, volume });
    try {
      const res = await this.transport.requestJson("POST", "/api/services/reset/confirm", {
        service,
        volume,
      });
      const payload = res.data as {
        readonly confirmToken?: string;
        readonly expiresAtMs?: number;
      } | null;
      if (!res.ok || typeof payload?.confirmToken !== "string") {
        this.dispatch({
          type: "RESET_FAILED",
          requestId,
          error: parseErrorInfo(res as ServiceJsonResponse<Record<string, unknown>>),
        });
        return;
      }
      this.dispatch({
        type: "RESET_TOKEN_ISSUED",
        requestId,
        service,
        volume,
        confirmToken: payload.confirmToken,
        expiresAtMs: typeof payload.expiresAtMs === "number" ? payload.expiresAtMs : 0,
      });
    } catch (error) {
      this.dispatch({
        type: "RESET_FAILED",
        requestId,
        error: {
          errorTag: "NetworkError",
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  async confirmReset(): Promise<void> {
    const current = this.store.state.current;
    if (!current.open || current.reset.status !== "awaitingConfirm") return;
    const { service, volume, confirmToken } = current.reset;
    const requestId = this.nextRequestId++;
    this.dispatch({ type: "RESET_EXECUTE", requestId });
    try {
      const res = await this.transport.requestJson("POST", "/api/services/reset", {
        service,
        volume,
        confirmToken,
      });
      if (!res.ok) {
        this.dispatch({
          type: "RESET_FAILED",
          requestId,
          error: parseErrorInfo(res as ServiceJsonResponse<Record<string, unknown>>),
        });
        return;
      }
      const currentAfter = this.store.state.current;
      const shouldRefresh =
        currentAfter.open &&
        currentAfter.reset.status === "executing" &&
        currentAfter.reset.requestId === requestId;
      this.dispatch({ type: "RESET_SUCCEEDED", requestId });
      if (shouldRefresh) {
        await this.refresh();
      }
    } catch (error) {
      this.dispatch({
        type: "RESET_FAILED",
        requestId,
        error: {
          errorTag: "NetworkError",
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  cancelReset(): void {
    this.dispatch({ type: "RESET_CANCEL" });
  }

  dispose(): void {
    this.closeActiveSocket();
  }
}
