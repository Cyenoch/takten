import { logger } from "@takten/log";
import { Context, Deferred, Duration, Effect, Exit, Option, Queue, Redacted, Scope } from "effect";

import type { NativeAction } from "../protocol";
import { CATPPUCCIN_MOCHA, hexToRgba } from "./catppuccin";
import { Native, type Frame } from "./native";
import { ServiceError, type Service } from "./service";
import { lockedWindow, type Session, trafficLightOffsetForBarHeight } from "./windows";

export { trafficLightOffsetForBarHeight };

const log = logger("desktop");

/** How often in a row a service may get a port that was used before. */
const PORT_ATTEMPTS = 10;
const DEFAULT_SAVE_TIMEOUT = Duration.seconds(10);
const DEFAULT_LOADING_TITLEBAR_HEIGHT = 36;
const DEFAULT_TRAFFIC_LIGHT_OFFSET = trafficLightOffsetForBarHeight(
  DEFAULT_LOADING_TITLEBAR_HEIGHT,
);

export const MIN_PAGE_ZOOM = 0.5;
export const MAX_PAGE_ZOOM = 2.0;

export function clampPageZoom(zoomLevel: number): number {
  if (!Number.isFinite(zoomLevel)) return 1;
  const clamped = Math.min(MAX_PAGE_ZOOM, Math.max(MIN_PAGE_ZOOM, zoomLevel));
  return Math.round(clamped * 100) / 100;
}

export function isValidNormalFrame(frame: Frame): boolean {
  return (
    Number.isFinite(frame.width) &&
    Number.isFinite(frame.height) &&
    frame.width > 0 &&
    frame.height > 0 &&
    (frame.x === undefined || Number.isFinite(frame.x)) &&
    (frame.y === undefined || Number.isFinite(frame.y))
  );
}

/**
 * Maps each port used since startup to the owning session key (`<projectKey>\0<token>`).
 * Reopening the exact same live external session for the same project is permitted, whereas any
 * different session or project claiming an already-seen port is rejected.
 */
export const UsedPorts = Context.Reference<Map<string, string>>("@takten/desktop/UsedPorts", {
  defaultValue: () => new Map(),
});

export type WindowLifecyclePhase =
  | { readonly _tag: "open"; readonly switching?: boolean }
  | { readonly _tag: "confirming"; readonly decision: Deferred.Deferred<boolean> }
  | {
      readonly _tag: "saving";
      readonly requestId: number;
      readonly decision: Deferred.Deferred<boolean>;
      readonly saved: Deferred.Deferred<boolean>;
    }
  | { readonly _tag: "closing" }
  | { readonly _tag: "revoked" };

export type WindowLifecycleEvent =
  | { readonly _tag: "BeginSwitch" }
  | { readonly _tag: "EndSwitch" }
  | { readonly _tag: "StartConfirm"; readonly decision: Deferred.Deferred<boolean> }
  | {
      readonly _tag: "StartSave";
      readonly requestId: number;
      readonly saved: Deferred.Deferred<boolean>;
    }
  | { readonly _tag: "SavedReply"; readonly requestId: number; readonly complete: boolean }
  | {
      readonly _tag: "FinishConfirm";
      readonly approved: boolean;
      readonly decision: Deferred.Deferred<boolean>;
    }
  | { readonly _tag: "ApproveClose" }
  | { readonly _tag: "WindowClosed" }
  | { readonly _tag: "ServiceStopped" }
  | { readonly _tag: "RevokeTrust" };

export function transitionWindowLifecycle(
  phase: WindowLifecyclePhase,
  event: WindowLifecycleEvent,
): WindowLifecyclePhase {
  if (phase._tag === "revoked") return phase;
  switch (event._tag) {
    case "RevokeTrust":
      return { _tag: "revoked" };
    case "ApproveClose":
    case "WindowClosed":
    case "ServiceStopped":
      return { _tag: "closing" };
    case "BeginSwitch":
      return phase._tag === "open" ? { _tag: "open", switching: true } : phase;
    case "EndSwitch":
      return phase._tag === "open" ? { _tag: "open" } : phase;
    case "StartConfirm":
      return phase._tag === "open" ? { _tag: "confirming", decision: event.decision } : phase;
    case "StartSave":
      return phase._tag === "confirming"
        ? {
            _tag: "saving",
            requestId: event.requestId,
            decision: phase.decision,
            saved: event.saved,
          }
        : phase;
    case "SavedReply":
      return phase._tag === "saving" && phase.requestId === event.requestId
        ? { _tag: "confirming", decision: phase.decision }
        : phase;
    case "FinishConfirm":
      return (phase._tag === "confirming" || phase._tag === "saving") &&
        phase.decision === event.decision
        ? { _tag: "open" }
        : phase;
  }
}

/** Handle exposed while the initial cold-start loading surface is visible prior to service `Ready`. */
export interface LoadingWindowHandle {
  focus(): void;
  requestClose(): void;
  close(): void;
  setPageZoom(zoomLevel: number): void;
  getPageZoom(): number;
}

/** Live handle exposed to the shell for focusing, requesting close, trust revocation, or two-phase app-quit close. */
export interface ServiceWindowHandle {
  focus(): void;
  requestClose(): void;
  /** Monotonic generation incremented on every new dirty (`unsaved: true`) notification. */
  dirtyEpoch(): number;
  /** Phase 1: runs unsaved confirmation/save WITHOUT closing the window; returns `false` if cancelled/failed. */
  confirmClose(): Effect.Effect<boolean>;
  /** Phase 2: closes an already-approved window cleanly after all windows approved quitting. */
  closeApproved(): void;
  /** Immediately unloads the webview, closes the window, and terminates its service without restart prompts. */
  revokeTrust(): void;
  /** Sends a menu command IPC message to the running editor service. */
  sendMenuCommand(command: string): void;
  setPageZoom(zoomLevel: number): void;
  getPageZoom(): number;
}

let anonymousWindowCounter = 0;

const sessionKeyOf = (ownerKey: string, token: Redacted.Redacted<string>): string =>
  `${ownerKey}\0${Redacted.value(token)}`;

const LOADING_CSP =
  "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

const SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function isSingleCleanHeaderValue(value: string | null): value is string {
  if (value === null || value.length === 0 || value.includes(",")) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/** Builds the Catppuccin Mocha (`#11111b` / `#1e1e2e`) cold-start loading page HTML (strict CSP, zero inline JS). */
export function buildLoadingPageHtml(projectTitle: string): string {
  const safeTitle = escapeHtml(projectTitle);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${LOADING_CSP}">
<title>${safeTitle} — Opening</title>
<style>
  :root {
    color-scheme: dark;
    --bg-canvas: ${CATPPUCCIN_MOCHA.crust};
    --bg-surface: ${CATPPUCCIN_MOCHA.base};
    --bg-titlebar: ${CATPPUCCIN_MOCHA.mantle};
    --line: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.08)};
    --ink: ${CATPPUCCIN_MOCHA.text};
    --muted: ${CATPPUCCIN_MOCHA.subtext0};
    --accent: ${CATPPUCCIN_MOCHA.blue};
    --font-sans: system-ui, "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  * {
    box-sizing: border-box;
    -webkit-user-select: none;
    user-select: none;
  }
  pre,
  .diagnostic,
  .error-detail {
    -webkit-user-select: text;
    user-select: text;
  }
  html, body {
    margin: 0;
    padding: 0;
    height: 100%;
    background: var(--bg-canvas);
    color: var(--ink);
    font-family: var(--font-sans);
    font-size: 13px;
    -webkit-font-smoothing: antialiased;
    -webkit-user-select: none;
    user-select: none;
    overflow: hidden;
  }
  .shell {
    display: flex;
    flex-direction: column;
    height: 100vh;
    background: var(--bg-canvas);
  }
  .titlebar {
    height: 36px;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    background: var(--bg-titlebar);
    border-bottom: 1px solid var(--line);
    padding-left: 12px;
    padding-right: 12px;
    transition: opacity 150ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  html[data-window-controls="custom-right"] .titlebar {
    padding-right: 0;
  }
  html[data-window-focused="false"] .titlebar-meta {
    opacity: 0.68;
  }
  .titlebar-meta {
    height: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    color: var(--muted);
    font-size: 12px;
    transition: opacity 150ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  .titlebar-name {
    line-height: 1.2;
    color: var(--ink);
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .win-controls {
    display: inline-flex;
    align-items: stretch;
    height: 100%;
    flex-shrink: 0;
  }
  .win-controls[hidden] {
    display: none !important;
  }
  html[data-window-focused="false"] .win-controls {
    opacity: 0.62;
  }
  .win-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 46px;
    height: 100%;
    padding: 0;
    margin: 0;
    border: 0;
    background: transparent;
    color: var(--ink);
    cursor: default;
  }
  .win-btn:hover { background: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.06)}; }
  .win-btn:active { background: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.12)}; }
  .win-btn-close:hover { background: #c42b1c; color: #ffffff; }
  .win-btn-close:active { background: #b32417; color: #ffffff; }
  .center {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
  }
  .card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 14px;
    min-width: 240px;
    max-width: 360px;
    padding: 24px 28px;
    border-radius: 10px;
    background: var(--bg-surface);
    border: 1px solid var(--line);
    text-align: center;
  }
  .project-heading {
    margin: 0;
    font-size: 15px;
    font-weight: 600;
    color: var(--ink);
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .status {
    margin: 0;
    font-size: 12px;
    color: var(--muted);
  }
  .track {
    width: 160px;
    height: 2px;
    border-radius: 999px;
    background: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.08)};
    overflow: hidden;
  }
  .bar {
    width: 45%;
    height: 100%;
    border-radius: 999px;
    background: var(--accent);
    animation: takten-slide 1.15s ease-in-out infinite;
  }
  @keyframes takten-slide {
    0% { transform: translateX(-110%); }
    100% { transform: translateX(250%); }
  }
</style>
</head>
<body>
<div class="shell">
  <header id="loading-titlebar" class="titlebar" data-window-drag="">
    <div id="loading-meta" class="titlebar-meta">
      <span id="loading-titlebar-name" class="titlebar-name">${safeTitle}</span>
    </div>
    <div id="loading-window-controls" class="win-controls" role="group" aria-label="Window controls" data-window-no-drag="" hidden></div>
  </header>
  <main class="center">
    <section class="card" aria-busy="true" aria-live="polite">
      <div id="loading-mark" aria-hidden="true"></div>
      <h1 class="project-heading">${safeTitle}</h1>
      <div class="track" role="progressbar" aria-label="Starting editor"><div class="bar"></div></div>
      <p class="status">Starting editor…</p>
    </section>
  </main>
</div>
<script src="/loading.js"></script>
</body>
</html>`;
}

/** External script for the cold-start loading page (zero `innerHTML`, uses `createElementNS`). */
export const LOADING_SCRIPT = `(() => {
  const SVG_NS = "http://www.w3.org/2000/svg";
  const el = (tag, attrs) => {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    }
    return node;
  };
  const svg = (width, height, viewBox, children) => {
    const node = document.createElementNS(SVG_NS, "svg");
    node.setAttribute("width", String(width));
    node.setAttribute("height", String(height));
    node.setAttribute("viewBox", viewBox);
    node.setAttribute("fill", "none");
    node.setAttribute("aria-hidden", "true");
    for (const child of children) node.appendChild(child);
    return node;
  };
  const svgShape = (tag, attrs) => {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    return node;
  };

  const markHost = document.getElementById("loading-mark");
  if (markHost && markHost.childNodes.length === 0) {
    markHost.appendChild(
      svg(24, 24, "0 0 20 20", [
        svgShape("rect", { x: "3", y: "3", width: "14", height: "14", rx: "3.5", stroke: "${CATPPUCCIN_MOCHA.blue}", "stroke-width": "1.5", opacity: "0.72" }),
        svgShape("path", { d: "M6.5 7.5h7M10 7.5v6", stroke: "${CATPPUCCIN_MOCHA.text}", "stroke-width": "1.6", "stroke-linecap": "round" }),
      ]),
    );
  }

  const controlsHost = document.getElementById("loading-window-controls");
  const titlebar = document.getElementById("loading-titlebar");
  const buildWinIcon = (kind) => {
    if (kind === "minimize") {
      return svg(10, 10, "0 0 10 10", [
        svgShape("line", { x1: "1", y1: "5", x2: "9", y2: "5", stroke: "currentColor", "stroke-width": "1" }),
      ]);
    }
    if (kind === "restore") {
      return svg(10, 10, "0 0 10 10", [
        svgShape("path", { d: "M1.5 3.5h5v5h-5zM3.5 3.5v-2h5v5h-2", stroke: "currentColor", "stroke-width": "1" }),
      ]);
    }
    if (kind === "maximize") {
      return svg(10, 10, "0 0 10 10", [
        svgShape("rect", { x: "1.5", y: "1.5", width: "7", height: "7", stroke: "currentColor", "stroke-width": "1" }),
      ]);
    }
    return svg(10, 10, "0 0 10 10", [
      svgShape("path", { d: "M1.5 1.5l7 7M8.5 1.5l-7 7", stroke: "currentColor", "stroke-width": "1" }),
    ]);
  };

  let maxBtn = null;
  if (controlsHost && controlsHost.childNodes.length === 0) {
    const mkBtn = (label, action, extraClass) => {
      const btn = el("button", {
        type: "button",
        class: extraClass ? "win-btn " + extraClass : "win-btn",
        "aria-label": label,
        title: label,
        "data-window-no-drag": "",
      });
      btn.addEventListener("click", () => {
        if (typeof globalThis.__taktenWindowControl === "function") {
          globalThis.__taktenWindowControl(action);
        }
      });
      return btn;
    };
    const minBtn = mkBtn("Minimize", "minimize");
    minBtn.appendChild(buildWinIcon("minimize"));
    maxBtn = mkBtn("Maximize", "toggleMaximize");
    maxBtn.appendChild(buildWinIcon("maximize"));
    const closeBtn = mkBtn("Close", "close", "win-btn-close");
    closeBtn.appendChild(buildWinIcon("close"));
    controlsHost.appendChild(minBtn);
    controlsHost.appendChild(maxBtn);
    controlsHost.appendChild(closeBtn);
  }

  let lastMaximized = null;
  const applyChrome = (raw) => {
    const chrome = raw && typeof raw === "object" ? raw : null;
    const controls = chrome && typeof chrome.windowControls === "string" ? chrome.windowControls : "native-titlebar";
    const focused = !chrome || chrome.focused !== false;
    const fullScreen = Boolean(chrome && chrome.fullScreen);
    const maximized = Boolean(chrome && chrome.maximized);
    const insetLeft = !fullScreen && chrome && typeof chrome.trafficLightInsetLeft === "number" && Number.isFinite(chrome.trafficLightInsetLeft) && chrome.trafficLightInsetLeft > 0
      ? chrome.trafficLightInsetLeft
      : 0;

    document.documentElement.dataset.windowControls = controls;
    document.documentElement.dataset.windowFocused = String(focused);
    if (titlebar) {
      titlebar.style.paddingLeft = insetLeft > 0 ? insetLeft + "px" : "12px";
      titlebar.style.paddingRight = controls === "custom-right" ? "0px" : "12px";
    }
    if (controlsHost) {
      controlsHost.hidden = controls !== "custom-right";
    }
    if (maxBtn && lastMaximized !== maximized) {
      lastMaximized = maximized;
      const label = maximized ? "Restore" : "Maximize";
      maxBtn.setAttribute("aria-label", label);
      maxBtn.setAttribute("title", label);
      while (maxBtn.firstChild) maxBtn.removeChild(maxBtn.firstChild);
      maxBtn.appendChild(buildWinIcon(maximized ? "restore" : "maximize"));
    }
  };

  applyChrome(globalThis.__taktenWindowChrome);
  globalThis.addEventListener("takten:window-chrome", (event) => {
    applyChrome(event && event.detail ? event.detail : globalThis.__taktenWindowChrome);
  });
})();`;

const startLoadingServer = Effect.fnUntraced(function* (projectTitle: string) {
  const used = yield* UsedPorts;
  const parent = yield* Effect.scope;
  const html = buildLoadingPageHtml(projectTitle);
  const secretBytes = new Uint8Array(16);
  crypto.getRandomValues(secretBytes);
  const secret = Buffer.from(secretBytes).toString("hex");

  for (let attempt = 0; attempt < PORT_ATTEMPTS; attempt++) {
    const attemptScope = yield* Scope.fork(parent);
    const started = yield* Effect.acquireRelease(
      Effect.sync(() => {
        let expectedHost = "";
        const instance = Bun.serve({
          hostname: "localhost",
          port: 0,
          idleTimeout: 10,
          development: false,
          fetch: (request) => {
            let url: URL;
            try {
              url = new URL(request.url);
            } catch {
              return new Response("Bad Request", { status: 400, headers: SECURITY_HEADERS });
            }
            const hostHeader = request.headers.get("host");
            if (
              !isSingleCleanHeaderValue(hostHeader) ||
              hostHeader !== expectedHost ||
              url.host !== expectedHost
            ) {
              return new Response("Forbidden", { status: 403, headers: SECURITY_HEADERS });
            }
            if (request.method === "GET" && url.pathname === "/") {
              return new Response(html, {
                status: 200,
                headers: {
                  ...SECURITY_HEADERS,
                  "Content-Security-Policy": LOADING_CSP,
                  "Content-Type": "text/html; charset=utf-8",
                },
              });
            }
            if (request.method === "GET" && url.pathname === "/loading.js") {
              return new Response(LOADING_SCRIPT, {
                status: 200,
                headers: {
                  ...SECURITY_HEADERS,
                  "Content-Type": "text/javascript; charset=utf-8",
                },
              });
            }
            return new Response("Not Found", { status: 404, headers: SECURITY_HEADERS });
          },
        });
        expectedHost = `localhost:${instance.port}`;
        return {
          origin: `http://${expectedHost}`,
          port: String(instance.port),
          instance,
        };
      }),
      ({ instance }) => Effect.promise(() => instance.stop(true)).pipe(Effect.ignore),
    ).pipe(Scope.provide(attemptScope));

    if (!used.has(started.port)) {
      used.set(started.port, `loading\0${secret}`);
      return {
        session: {
          origin: started.origin,
          token: Redacted.make(secret, { label: "token" }),
        } satisfies Session,
      };
    }
    yield* Scope.close(attemptScope, Exit.void);
  }

  return yield* new ServiceError({
    problem: `loading server received an already-used port ${PORT_ATTEMPTS} times in a row`,
  });
});

/**
 * Starts a service on a port that has not been owned by any other session during this run,
 * re-verifying live persisted project trust before and after EVERY port/startup attempt so
 * revocations committed concurrently by another desktop instance immediately abort startup.
 */
const startOnAllowedPort = Effect.fnUntraced(function* <E, R>(
  start: Effect.Effect<Service, E, R>,
  ownerKey: string,
  ensureTrusted: Effect.Effect<boolean>,
) {
  const used = yield* UsedPorts;
  const parent = yield* Effect.scope;
  for (let attempt = 0; attempt < PORT_ATTEMPTS; attempt++) {
    if (!(yield* ensureTrusted)) {
      return yield* new ServiceError({
        problem: "project trust has been revoked; refusing to start editor service",
      });
    }
    const scope = yield* Scope.fork(parent);
    const service = yield* Scope.provide(start, scope);
    if (!(yield* ensureTrusted)) {
      yield* Scope.close(scope, Exit.void);
      return yield* new ServiceError({
        problem: "project trust was revoked while editor service was starting",
      });
    }
    const { port } = new URL(service.session.origin);
    const key = sessionKeyOf(ownerKey, service.session.token);
    const existing = used.get(port);
    if (existing === undefined || existing === key) {
      used.set(port, key);
      return service;
    }
    yield* Scope.close(scope, Exit.void);
  }
  return yield* new ServiceError({
    problem: `the editor service got a port that was used before, ${PORT_ATTEMPTS} times in a row`,
  });
});

/**
 * Shows a service in a window until the user closes it. On cold start, mounts the Neutral Carbon
 * custom-titlebar loading window immediately while booting the service in parallel, then transitions
 * the locked window safely to the live editor URL once `Ready` arrives.
 */
export const serviceWindow = Effect.fn("serviceWindow")(function* <E, R>(options: {
  readonly title: string;
  readonly frame: Frame;
  /** Starts the service and ends it with its scope. */
  readonly start: Effect.Effect<Service, E, R>;
  /** Live trust check verified before every initial start, session switch, and service restart. */
  readonly ensureTrusted?: Effect.Effect<boolean>;
  /** Canonical project identifier allowing safe reconnect to the exact same still-alive external session. */
  readonly projectKey?: string;
  /** Canonical project root directory used to validate and reveal project-relative paths. */
  readonly projectDir?: string;
  readonly saveTimeout?: Duration.Duration;
  readonly onLoadingOpened?: (handle: LoadingWindowHandle) => void;
  readonly onOpened?: (handle: ServiceWindowHandle) => void;
  readonly onFocused?: () => void;
  readonly onFrameSave?: (frame: Frame) => void | Effect.Effect<void>;
  readonly onMenuChange?: (menuStates: Readonly<Record<string, boolean>>) => void;
  readonly onAction?: (action: NativeAction) => void;
  /** Optional coordinated dock-progress reporter (used by `editorShell` so windows never clobber each other). */
  readonly setDockProgress?: (progress: number | null) => void;
}) {
  const native = yield* Native;
  const used = yield* UsedPorts;
  const parent = yield* Effect.scope;
  const saveTimeout = options.saveTimeout ?? DEFAULT_SAVE_TIMEOUT;
  const ownerKey = options.projectKey ?? `window:${++anonymousWindowCounter}`;
  let trustRevoked = false;
  let activeSessionRevoker: (() => void) | null = null;

  const isCurrentlyTrusted: Effect.Effect<boolean> = Effect.gen(function* () {
    if (trustRevoked) return false;
    if (options.ensureTrusted === undefined) return true;
    const allowed = yield* options.ensureTrusted;
    if (!allowed) {
      trustRevoked = true;
      activeSessionRevoker?.();
    }
    return allowed;
  });

  const open = Effect.fnUntraced(function* (initialFrame: Frame) {
    if (!(yield* isCurrentlyTrusted)) {
      return yield* new ServiceError({
        problem: "project trust has been revoked; refusing to start editor service",
      });
    }
    const scope = yield* Scope.fork(parent);
    const opened = Effect.gen(function* () {
      let phase: WindowLifecyclePhase = { _tag: "open" };
      const stepPhase = (event: WindowLifecycleEvent): WindowLifecyclePhase => {
        const prev = phase;
        const next = transitionWindowLifecycle(prev, event);
        phase = next;
        if (prev._tag === "saving" && next._tag !== "saving") {
          const complete = event._tag === "SavedReply" ? event.complete : false;
          Deferred.doneUnsafe(prev.saved, Effect.succeed(complete));
        }
        if (
          (prev._tag === "confirming" || prev._tag === "saving") &&
          next._tag !== "confirming" &&
          next._tag !== "saving"
        ) {
          const approved =
            event._tag === "FinishConfirm" ? event.approved : event._tag === "RevokeTrust";
          Deferred.doneUnsafe(prev.decision, Effect.succeed(approved));
        }
        return next;
      };
      const isSwitching = () => phase._tag === "open" && phase.switching === true;
      const isTerminalPhase = () => phase._tag === "closing" || phase._tag === "revoked";

      const stopped = yield* Deferred.make<void>();
      const windowClosed = yield* Deferred.make<void>();
      const closeRequests = yield* Queue.unbounded<void>();

      let baseTitle = options.title;
      let unsaved = false;
      let dirtyEpoch = 0;
      let lastUnsavedRevision: number | undefined;
      let nextSaveRequestId = 0;
      let lastNormalFrame: Frame = isValidNormalFrame(initialFrame) ? initialFrame : options.frame;
      let activeDockProgress = false;
      let lastTrafficLightOffset: { readonly x: number; readonly y: number } =
        DEFAULT_TRAFFIC_LIGHT_OFFSET;
      const menuStates: Record<string, boolean> = {};

      interface TransitionableWindow {
        readonly window: Effect.Success<ReturnType<typeof lockedWindow>>;
        readonly scope: Scope.Closeable;
        readonly transition: (nextSession: Session) => void;
        readonly setPageZoom: (zoom: number) => void;
        readonly getPageZoom: () => number;
        readonly isFullScreen: () => boolean;
        readonly setWindowButtonPosition: (x: number, y: number) => void;
        readonly unload: () => void;
      }

      let activeWindow!: TransitionableWindow;

      const updateTitle = () => {
        activeWindow.window.setTitle(unsaved ? `${baseTitle} •` : baseTitle);
      };
      const refreshNormalFrame = () => {
        const win = activeWindow?.window;
        if (!win) return;
        if (!win.isFullScreen() && !win.isMaximized()) {
          const nextFrame = win.frame();
          if (isValidNormalFrame(nextFrame)) {
            lastNormalFrame = nextFrame;
          }
        }
      };

      const mountLockedWindow = Effect.fnUntraced(function* (targetFrame: Frame, session: Session) {
        const winScope = yield* Scope.fork(scope);

        const mounted = yield* lockedWindow({
          title: unsaved ? `${baseTitle} •` : baseTitle,
          frame: targetFrame,
          session,
          titleBarStyle: native.platform === "linux" ? "default" : "hiddenInset",
          trafficLightOffset: lastTrafficLightOffset,
          onPageHostMessage: (msg) => {
            if (msg._tag === "OpenLauncher") {
              options.onAction?.({ _tag: "OpenLauncher" });
            }
          },
        }).pipe(
          Scope.provide(winScope),
          Effect.onError((cause) => Scope.close(winScope, Exit.failCause(cause))),
        );

        const stopTrackFocus = mounted.onFocused(() => {
          if (activeWindow?.window === mounted) options.onFocused?.();
        });
        const stopTrackBlur = mounted.onBlurred(() => {
          if (activeWindow?.window === mounted && !isSwitching()) refreshNormalFrame();
        });
        const stopTrackResize = mounted.onResize(() => {
          if (activeWindow?.window === mounted && !isSwitching()) {
            refreshNormalFrame();
            if (!mounted.isFullScreen()) {
              mounted.setWindowButtonPosition(lastTrafficLightOffset.x, lastTrafficLightOffset.y);
            }
          }
        });
        const removeWillClose = mounted.onWillClose(() => {
          if (isSwitching() || isTerminalPhase() || !unsaved) {
            if (!isSwitching()) refreshNormalFrame();
            return true;
          }
          if (phase._tag === "open") {
            Queue.offerUnsafe(closeRequests, undefined);
          }
          return false;
        });

        yield* Scope.addFinalizer(
          winScope,
          Effect.sync(() => {
            stopTrackFocus();
            stopTrackBlur();
            stopTrackResize();
            removeWillClose();
          }),
        );

        yield* Effect.forkIn(
          mounted.closed.pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (activeWindow?.window === mounted && !isSwitching()) {
                  stepPhase({ _tag: "WindowClosed" });
                  Deferred.doneUnsafe(windowClosed, Effect.void);
                }
              }),
            ),
          ),
          winScope,
        );

        const wrapper: TransitionableWindow = {
          window: mounted,
          scope: winScope,
          transition: (nextSession) => {
            if (isTerminalPhase()) return;
            mounted.transition(nextSession);
          },
          setPageZoom: (zoomLevel) => mounted.setPageZoom(clampPageZoom(zoomLevel)),
          getPageZoom: () => mounted.getPageZoom(),
          isFullScreen: () => mounted.isFullScreen(),
          setWindowButtonPosition: (x, y) => mounted.setWindowButtonPosition(x, y),
          unload: () => mounted.unload(),
        };
        return wrapper;
      });

      const loadingScope = yield* Scope.fork(scope);
      const loadingServer = yield* startLoadingServer(baseTitle).pipe(
        Scope.provide(loadingScope),
        Effect.onError((cause) => Scope.close(loadingScope, Exit.failCause(cause))),
      );

      activeWindow = yield* mountLockedWindow(lastNormalFrame, loadingServer.session);
      refreshNormalFrame();

      const applyDockProgress = (value: number | null) => {
        (options.setDockProgress ?? native.setDockProgress)(value);
      };

      const clearWindowProgress = () => {
        if (activeDockProgress) {
          activeDockProgress = false;
          applyDockProgress(null);
        }
      };

      const revokeTrustNow = () => {
        trustRevoked = true;
        stepPhase({ _tag: "RevokeTrust" });
        clearWindowProgress();
        refreshNormalFrame();
        activeWindow.unload();
        activeWindow.window.close();
        Deferred.doneUnsafe(stopped, Effect.void);
        Deferred.doneUnsafe(windowClosed, Effect.void);
      };

      const prevRevoker = activeSessionRevoker;
      activeSessionRevoker = revokeTrustNow;
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          if (activeSessionRevoker === revokeTrustNow) activeSessionRevoker = prevRevoker;
          clearWindowProgress();
        }),
      );

      options.onLoadingOpened?.({
        focus: () => activeWindow.window.focus(),
        requestClose: () => activeWindow.window.requestClose(),
        close: () => {
          refreshNormalFrame();
          activeWindow.window.close();
        },
        setPageZoom: (zoomLevel) => activeWindow.setPageZoom(zoomLevel),
        getPageZoom: () => activeWindow.getPageZoom(),
      });

      const bootOutcome = yield* Effect.raceFirst(
        startOnAllowedPort(options.start, ownerKey, isCurrentlyTrusted).pipe(
          Effect.map((service) => ({ _tag: "ready" as const, service })),
        ),
        Deferred.await(windowClosed).pipe(Effect.as({ _tag: "closed" as const })),
      ).pipe(
        Effect.onError(() =>
          Effect.sync(() => {
            activeDockProgress = false;
            applyDockProgress(null);
          }),
        ),
      );

      if (bootOutcome._tag === "closed" || isTerminalPhase()) {
        activeDockProgress = false;
        applyDockProgress(null);
        yield* Scope.close(loadingScope, Exit.void);
        return null;
      }

      const service = bootOutcome.service;
      activeWindow.transition(service.session);
      yield* Scope.close(loadingScope, Exit.void);

      service.onStopped(() => {
        stepPhase({ _tag: "ServiceStopped" });
        clearWindowProgress();
        refreshNormalFrame();
        activeWindow.unload();
        Deferred.doneUnsafe(stopped, Effect.void);
      });

      const closeApproved = () => {
        stepPhase({ _tag: "ApproveClose" });
        clearWindowProgress();
        refreshNormalFrame();
        activeWindow.window.close();
      };

      const confirmClose = Effect.gen(function* () {
        if (isTerminalPhase() || !unsaved) {
          return true;
        }
        if (!(yield* isCurrentlyTrusted)) {
          revokeTrustNow();
          return true;
        }
        if (phase._tag === "confirming" || phase._tag === "saving") {
          return yield* Deferred.await(phase.decision);
        }
        const decision = yield* Deferred.make<boolean>();
        stepPhase({ _tag: "StartConfirm", decision });
        let approved = false;
        try {
          const choice = yield* native.choose({
            message: "Unsaved changes",
            detail: "Save changes to the current project before closing?",
            buttons: ["Save", "Don't Save", "Cancel"],
            defaultIndex: 0,
            cancelIndex: 2,
          });
          if (choice === 1) {
            approved = true;
            return true;
          }
          if (choice !== 0) return false;
          if (!(yield* isCurrentlyTrusted)) {
            revokeTrustNow();
            approved = true;
            return true;
          }

          const requestId = ++nextSaveRequestId;
          const saved = yield* Deferred.make<boolean>();
          if (stepPhase({ _tag: "StartSave", requestId, saved })._tag !== "saving") {
            return false;
          }
          service.send({ _tag: "Save", requestId });
          const result = yield* Effect.raceFirst(
            Deferred.await(saved),
            Effect.as(Deferred.await(stopped), false),
          ).pipe(
            Effect.timeoutOption(saveTimeout),
            Effect.map((option) => Option.getOrElse(option, () => false)),
          );
          if (result) {
            approved = true;
            unsaved = false;
            return true;
          }
          return false;
        } finally {
          stepPhase({ _tag: "FinishConfirm", approved, decision });
        }
      });

      yield* Effect.forkScoped(
        Effect.forever(
          Effect.gen(function* () {
            const report = yield* Queue.take(service.reports);
            if (!(yield* isCurrentlyTrusted)) {
              log.warn("closing editor window because project trust was revoked");
              revokeTrustNow();
              return;
            }
            switch (report._tag) {
              case "Unsaved": {
                const isNewRevision =
                  report.revision === undefined || report.revision !== lastUnsavedRevision;
                if (report.revision !== undefined) lastUnsavedRevision = report.revision;
                if (report.unsaved && (!unsaved || isNewRevision)) {
                  dirtyEpoch++;
                }
                unsaved = report.unsaved;
                updateTitle();
                break;
              }
              case "Saved":
                stepPhase({
                  _tag: "SavedReply",
                  requestId: report.requestId,
                  complete: report.complete,
                });
                break;
              case "SwitchSession": {
                if (!(yield* isCurrentlyTrusted)) {
                  log.warn("refused session switch because project is no longer trusted");
                  revokeTrustNow();
                  break;
                }
                if (phase._tag !== "open") break;
                const nextOrigin = new URL(report.url).origin;
                const nextPort = new URL(nextOrigin).port;
                const nextKey = sessionKeyOf(ownerKey, report.token);
                const existing = used.get(nextPort);
                if (existing !== undefined && existing !== nextKey) {
                  log.warn("refused session switch onto previously used port {port}", {
                    port: nextPort,
                  });
                  break;
                }
                used.set(nextPort, nextKey);
                refreshNormalFrame();
                const switchFrame = lastNormalFrame;
                const oldWindow = activeWindow;
                const oldScope = oldWindow.scope;
                stepPhase({ _tag: "BeginSwitch" });
                let switched = false;
                yield* Effect.gen(function* () {
                  // Mount replacement window BEFORE unloading oldWindow so mount failure/interruption
                  // never strands an orphaned `about:blank` window or leaks `oldScope`.
                  const nextWindow = yield* mountLockedWindow(switchFrame, {
                    origin: nextOrigin,
                    token: report.token,
                  });
                  activeWindow = nextWindow;
                  switched = true;
                }).pipe(
                  Effect.ensuring(
                    Effect.gen(function* () {
                      if (switched) {
                        oldWindow.unload();
                        yield* Scope.close(oldScope, Exit.void);
                      }
                      stepPhase({ _tag: "EndSwitch" });
                    }),
                  ),
                );
                break;
              }
              case "Action":
                switch (report.action._tag) {
                  case "SetTitle":
                    baseTitle = report.action.title;
                    if (report.action.unsaved) dirtyEpoch++;
                    unsaved = report.action.unsaved;
                    updateTitle();
                    break;
                  case "Reveal": {
                    const revealPath = report.action.path;
                    const projectDir = options.projectDir ?? options.projectKey;
                    if (projectDir !== undefined) {
                      yield* native.revealProjectPathOnPlatform(projectDir, revealPath).pipe(
                        Effect.catch((error) =>
                          Effect.sync(() => {
                            log.warn("failed to reveal path {path} in {projectDir}: {error}", {
                              path: revealPath,
                              projectDir,
                              error: error.message,
                            });
                          }),
                        ),
                      );
                    }
                    break;
                  }
                  case "SetMenu":
                    for (const item of report.action.items) {
                      menuStates[item.command] = item.enabled;
                    }
                    options.onMenuChange?.({ ...menuStates });
                    break;
                  case "SetTitlebarMetrics": {
                    const nextPos = trafficLightOffsetForBarHeight(report.action.barHeight);
                    lastTrafficLightOffset = nextPos;
                    if (!activeWindow.isFullScreen()) {
                      activeWindow.setWindowButtonPosition(nextPos.x, nextPos.y);
                    }
                    break;
                  }
                  case "SetProgress":
                    activeDockProgress = report.action.value !== null;
                    applyDockProgress(report.action.value);
                    break;
                  default:
                    options.onAction?.(report.action);
                    break;
                }
                break;
            }
          }),
        ),
      );

      yield* Effect.forkScoped(
        Effect.forever(
          Effect.gen(function* () {
            yield* Queue.take(closeRequests);
            const approved = yield* confirmClose;
            if (approved) closeApproved();
          }),
        ),
      );

      options.onOpened?.({
        focus: () => activeWindow.window.focus(),
        requestClose: () => activeWindow.window.requestClose(),
        dirtyEpoch: () => dirtyEpoch,
        confirmClose: () => confirmClose,
        closeApproved,
        revokeTrust: revokeTrustNow,
        sendMenuCommand: (command) => {
          if (!isTerminalPhase()) {
            service.send({ _tag: "MenuClicked", command });
          }
        },
        setPageZoom: (zoomLevel) => activeWindow.setPageZoom(zoomLevel),
        getPageZoom: () => activeWindow.getPageZoom(),
      });

      return {
        closed: Deferred.await(windowClosed),
        lastFrame: () => {
          refreshNormalFrame();
          return lastNormalFrame;
        },
        stopped: Deferred.await(stopped),
        close: Scope.close(scope, Exit.void),
      };
    });
    return yield* opened.pipe(
      Scope.provide(scope),
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    );
  });

  interface OpenedServiceSession {
    readonly closed: Effect.Effect<void>;
    readonly lastFrame: () => Frame;
    readonly stopped: Effect.Effect<void>;
    readonly close: Effect.Effect<void>;
  }

  const saveFrame = (frame: Frame) =>
    Effect.gen(function* () {
      if (trustRevoked || !isValidNormalFrame(frame)) return;
      const saved = options.onFrameSave?.(frame);
      if (Effect.isEffect(saved)) yield* saved;
    });

  const first: OpenedServiceSession | null = yield* open(options.frame);
  if (first === null) {
    return;
  }
  let current: OpenedServiceSession = first;
  // Quitting the app interrupts this loop while the window is still there; where it was is kept then too.
  yield* Effect.gen(function* () {
    while (true) {
      const active: OpenedServiceSession = current;
      const replacement = Effect.gen(function* () {
        yield* active.stopped;
        if (!(yield* isCurrentlyTrusted)) return undefined;
        let message = "The editor service stopped";
        while (yield* native.ask({ message, confirm: "Restart", cancel: "Close Window" })) {
          if (!(yield* isCurrentlyTrusted)) return undefined;
          const nextExit = yield* Effect.exit(open(active.lastFrame()));
          if (Exit.isSuccess(nextExit)) return nextExit.value ?? undefined;
          if (!(yield* isCurrentlyTrusted)) return undefined;
          yield* Effect.logError("the editor service did not start again", nextExit.cause);
          message = "The editor service failed to start";
        }
        return undefined;
      });
      const next = yield* Effect.raceFirst(replacement, Effect.as(active.closed, undefined));
      const finalFrame = active.lastFrame();
      yield* active.close;
      if (!next) {
        yield* saveFrame(finalFrame);
        return;
      }
      current = next;
    }
  }).pipe(Effect.onInterrupt(() => saveFrame(current.lastFrame())));
}, Effect.scoped);
