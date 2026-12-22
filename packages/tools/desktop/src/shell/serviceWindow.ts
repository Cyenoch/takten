import { logger } from "@takten/log";
import {
  editorLoading,
  EDITOR_LOADING_SCRIPT,
  EDITOR_LOADING_STYLES,
} from "@takten/tools-host/editorLoading";
import { LOOPBACK_SECURITY_HEADERS, refuseNonLoopbackHost } from "@takten/tools-host/loopbackHttp";
import { Context, Deferred, Duration, Effect, Exit, Option, Queue, Redacted, Scope } from "effect";

import type { NativeAction } from "../protocol";
import { LOADING_TILES_SCRIPT, LOADING_TILES_STYLES } from "./loadingTiles";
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

export function buildLoadingPageHtml(projectTitle: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${LOADING_CSP}">
<title>${Bun.escapeHTML(projectTitle)} — Opening</title>
<style>${EDITOR_LOADING_STYLES}
${LOADING_TILES_STYLES}
</style>
</head>
<body>
${editorLoading(projectTitle, "Opening project…")}
<script src="/loading.js"></script>
</body>
</html>`;
}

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
        let expectedOrigin = "";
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
              return new Response("Bad Request", {
                status: 400,
                headers: LOOPBACK_SECURITY_HEADERS,
              });
            }
            const hostRefusal = refuseNonLoopbackHost(request, expectedOrigin);
            if (hostRefusal !== null) {
              return hostRefusal;
            }
            if (request.method === "GET" && url.pathname === "/") {
              return new Response(html, {
                status: 200,
                headers: {
                  ...LOOPBACK_SECURITY_HEADERS,
                  "Content-Security-Policy": LOADING_CSP,
                  "Content-Type": "text/html; charset=utf-8",
                },
              });
            }
            if (request.method === "GET" && url.pathname === "/loading.js") {
              return new Response(EDITOR_LOADING_SCRIPT + LOADING_TILES_SCRIPT, {
                status: 200,
                headers: {
                  ...LOOPBACK_SECURITY_HEADERS,
                  "Content-Type": "text/javascript; charset=utf-8",
                },
              });
            }
            return new Response("Not Found", { status: 404, headers: LOOPBACK_SECURITY_HEADERS });
          },
        });
        expectedOrigin = `http://localhost:${instance.port}`;
        return {
          origin: expectedOrigin,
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
 * Shows a service in a window until the user closes it. On cold start, mounts the
 * compact loading window while booting the service. The separate editor window stays
 * hidden until its first render or an explicit request to inspect a slow startup.
 */
export const serviceWindow = Effect.fn("serviceWindow")(function* <E, R>(options: {
  readonly title: string;
  readonly projectName?: string;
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

      interface ProjectWindow {
        readonly window: Effect.Success<ReturnType<typeof lockedWindow>>;
        readonly scope: Scope.Closeable;
        readonly setPageZoom: (zoom: number) => void;
        readonly getPageZoom: () => number;
        readonly isFullScreen: () => boolean;
        readonly setWindowButtonPosition: (x: number, y: number) => void;
        readonly unload: () => void;
      }

      let activeWindow!: ProjectWindow;
      const revealWorkspace = yield* Deferred.make<void>();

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

      const mountLockedWindow = Effect.fnUntraced(function* (
        targetFrame: Frame,
        session: Session,
        initial = false,
      ) {
        const winScope = yield* Scope.fork(scope);

        const mounted = yield* lockedWindow({
          title: unsaved ? `${baseTitle} •` : baseTitle,
          frame: targetFrame,
          ...(initial && { startup: "hidden" as const }),
          session,
          titleBarStyle: native.platform === "linux" ? "default" : "hiddenInset",
          trafficLightOffset: lastTrafficLightOffset,
          onPageHostMessage: (msg) => {
            if (initial && msg._tag === "WorkspaceReady")
              Deferred.doneUnsafe(revealWorkspace, Effect.void);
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

        const wrapper: ProjectWindow = {
          window: mounted,
          scope: winScope,
          setPageZoom: (zoomLevel) => mounted.setPageZoom(clampPageZoom(zoomLevel)),
          getPageZoom: () => mounted.getPageZoom(),
          isFullScreen: () => mounted.isFullScreen(),
          setWindowButtonPosition: (x, y) => mounted.setWindowButtonPosition(x, y),
          unload: () => mounted.unload(),
        };
        return wrapper;
      });

      const loadingScope = yield* Scope.fork(scope);
      const loadingServer = yield* startLoadingServer(options.projectName ?? baseTitle).pipe(
        Scope.provide(loadingScope),
        Effect.onError((cause) => Scope.close(loadingScope, Exit.failCause(cause))),
      );

      const display = native.primaryDisplay();
      const width = Math.min(520, display.width);
      const height = Math.min(320, display.height);
      const splash = yield* lockedWindow({
        title: baseTitle,
        frame: {
          width,
          height,
          x: Math.round(
            (lastNormalFrame.x ?? display.x) +
              ((lastNormalFrame.x === undefined ? display.width : lastNormalFrame.width) - width) /
                2,
          ),
          y: Math.round(
            (lastNormalFrame.y ?? display.y) +
              ((lastNormalFrame.y === undefined ? display.height : lastNormalFrame.height) -
                height) /
                2,
          ),
        },
        startup: "splash",
        session: loadingServer.session,
        titleBarStyle: native.platform === "linux" ? "default" : "hiddenInset",
        trafficLightOffset: lastTrafficLightOffset,
        onPageHostMessage: (msg) => {
          if (msg._tag === "OpenLauncher") options.onAction?.(msg);
          if (msg._tag === "ShowWorkspace" && activeWindow)
            Deferred.doneUnsafe(revealWorkspace, Effect.void);
        },
      }).pipe(Scope.provide(loadingScope));
      const detachFocus = splash.onFocused(() => options.onFocused?.());
      yield* Scope.addFinalizer(loadingScope, Effect.sync(detachFocus));
      // A close after the service starts still goes through the editor's unsaved-work guard.
      const detachClose = splash.onWillClose(() => {
        if (!activeWindow) return true;
        activeWindow.window.requestClose();
        return false;
      });
      yield* Scope.addFinalizer(loadingScope, Effect.sync(detachClose));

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
        activeWindow?.unload();
        activeWindow?.window.close();
        splash.close();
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
        focus: splash.focus,
        requestClose: splash.requestClose,
        close: splash.close,
        setPageZoom: (zoomLevel) => splash.setPageZoom(clampPageZoom(zoomLevel)),
        getPageZoom: splash.getPageZoom,
      });

      const bootOutcome = yield* Effect.raceFirst(
        startOnAllowedPort(options.start, ownerKey, isCurrentlyTrusted).pipe(
          Effect.map((service) => ({ _tag: "ready" as const, service })),
        ),
        splash.closed.pipe(Effect.as({ _tag: "closed" as const })),
      ).pipe(
        Effect.onError(() =>
          Effect.sync(() => {
            activeDockProgress = false;
            applyDockProgress(null);
          }),
        ),
      );

      if (bootOutcome._tag === "closed" || !splash.isActive() || isTerminalPhase()) {
        activeDockProgress = false;
        applyDockProgress(null);
        yield* Scope.close(scope, Exit.void);
        return null;
      }

      const service = bootOutcome.service;
      splash.runOriginScript(`
        const status = document.getElementById("loading-status");
        if (status) {
          status.textContent = "Preparing workspace…";
          status.dataset.stage = "workspace";
        }
      `);
      activeWindow = yield* mountLockedWindow(lastNormalFrame, service.session, true);
      if (!splash.isActive() || isTerminalPhase()) {
        yield* Scope.close(scope, Exit.void);
        return null;
      }
      activeWindow.setPageZoom(splash.getPageZoom());
      // A missing client bundle must not strand an invisible editor and its diagnostic page.
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          yield* Deferred.await(revealWorkspace).pipe(Effect.timeoutOption("15 seconds"));
          if (!Deferred.isDoneUnsafe(revealWorkspace)) {
            splash.runOriginScript(`
              const button = document.getElementById("loading-reload");
              if (button) {
                button.textContent = "Show editor";
                button.hidden = false;
                button.onclick = () => globalThis.__electrobunSendToHost({ _tag: "ShowWorkspace" });
              }
            `);
            yield* Deferred.await(revealWorkspace);
          }
          if (!isTerminalPhase() && !Deferred.isDoneUnsafe(stopped)) {
            const editor = activeWindow.window;
            if (splash.isMinimized()) {
              editor.showInactive();
              editor.minimize();
            } else if (splash.isFocused()) editor.focus();
            else editor.showInactive();
          }
          yield* Scope.close(loadingScope, Exit.void);
        }),
      );

      service.onStopped(() => {
        stepPhase({ _tag: "ServiceStopped" });
        Deferred.doneUnsafe(revealWorkspace, Effect.void);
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
                  Deferred.doneUnsafe(revealWorkspace, Effect.void);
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
        focus: () =>
          Deferred.isDoneUnsafe(revealWorkspace) ? activeWindow.window.focus() : splash.focus(),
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
