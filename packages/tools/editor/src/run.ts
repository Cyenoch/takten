import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  AssetsServiceKey,
  BuildServiceKey,
  bundleCode,
  loadAuthoring,
  type LoadedAuthoring,
} from "@takten/build";
import {
  createLspCodeReferenceGuard,
  findSession,
  serveSession,
  type LiveSession,
  type SessionAddress,
} from "@takten/session";
import { LoopbackUrl } from "@takten/session/loopback";
import {
  assertPortFreeEffect,
  ProjectServiceKey,
  ServerServiceKey,
  type ToolHost,
} from "@takten/tools-host";
import { Cause, Context, Effect, Exit, Result, Schema, Scope } from "effect";

import type { DataRepairSaveResponse, DataRepairState } from "./contentTypes";
import {
  decodeStrictJsonBody,
  hasValidBearerToken,
  MAX_CODE_JSON_BODY_BYTES,
  refuseNonLoopbackHost,
  refusePostRequest,
} from "./authGuard";
import {
  collectDataRepairState,
  isDataRepairStartupError,
  RepairAlreadyRecoveredError,
  RepairConflictError,
  saveDataRepairFiles,
} from "./contentRoutes";
import type { LspController } from "./lspRoutes";
import { mountModelTools } from "./modelTools";
import { mountMovie } from "./movieRoutes";
import {
  buildEditorCsp,
  editorPage,
  loadingScriptResponse,
  mountEditorPage,
  type EditorDesktopBridge,
} from "./page";
import type { CreateSandboxServerOptions } from "./sandboxServer";
import { productionReact } from "./react";
import { editorStyles } from "./styles";

const REPAIR_CLIENT = (() => {
  const ts = join(import.meta.dir, "client/repairMain.tsx");
  if (existsSync(ts)) return ts;
  const js = join(import.meta.dir, "client/repairMain.js");
  return existsSync(js) ? js : ts;
})();

export interface OpenEditor {
  /** Base loopback URL of the running editor (never includes `#token`). */
  readonly url: string;
  /** Per-run bearer token authorizing writes and WebSocket upgrades; do not pass it on. */
  readonly token: string;
  /** Null if another process serves it. */
  readonly stop: (() => Promise<void>) | null;
}

export interface OpenEditorOptions {
  /** Invoked deterministically once cold-start `data-repair` commits recovery to a live workbench. */
  readonly onRepairRecovered?: (next: { readonly url: string; readonly token: string }) => void;
  /** Invoked once the project LSP controller is mounted. */
  readonly onLspReady?: (controller: LspController) => void;
  /** Desktop bridge supplied by the Electron/Electrobun editor service; omitted in Web mode. */
  readonly desktopBridge?: EditorDesktopBridge;
  /** Optional sandbox server options (migrations, seed, RPC group/handlers) merged into `/_sandbox/*`. */
  readonly sandboxServer?: CreateSandboxServerOptions<any, any, any>;
}

// What follows "#" never leaves the browser (used only for browser-side repair redirect URLs).
const redirectLinkTo = ({ url, token }: SessionAddress) => `${url}#${token}`;

const NO_STORE = { "Cache-Control": "no-store" };

const RepairSaveBody = Schema.Struct({
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
      text: Schema.String,
      expectedText: Schema.NullOr(Schema.String),
    }),
  ).check(Schema.isMaxLength(1000)),
});

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface StartedWorkbench {
  readonly session: LiveSession<LoadedAuthoring>;
  readonly dispose: () => Promise<void>;
}

async function disposeWorkbench(workbench: StartedWorkbench): Promise<void> {
  await workbench.dispose();
}

/**
 * Starts a workbench session + `mountEditorPage` inside an isolated disposable child Effect `Scope`
 * forked from `host.scope` so any startup failure, retry, or parent teardown releases every route
 * (including `/_session/alive`), socket, watcher, and LSP cleanly with zero orphan scopes or route collisions.
 */
function startWorkbenchEffect(
  host: ToolHost,
  port: number,
  authoring: LoadedAuthoring,
  options: {
    readonly requireInitialBuild?: boolean;
    readonly onLspReady?: (controller: LspController) => void;
    readonly desktopBridge?: EditorDesktopBridge;
    readonly sandboxServer?: CreateSandboxServerOptions<any, any, any>;
  } = {},
): Effect.Effect<StartedWorkbench, unknown> {
  return Effect.gen(function* () {
    const services = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(services);
    const workbenchScope = yield* Scope.fork(host.scope);

    const start = Effect.gen(function* () {
      const projectService = yield* host.service(ProjectServiceKey);
      const assetsService = yield* host.service(AssetsServiceKey);
      const buildService = yield* host.service(BuildServiceKey);
      const project = yield* host.project.current;

      let lspController: LspController | null = null;
      const initialBuild: {
        result: { readonly ok: true } | { readonly ok: false; readonly error: string } | null;
      } = { result: null };

      const codeGuard = createLspCodeReferenceGuard({
        projectRoot: project.root,
        getSnapshot: () => lspController?.getCodeReferences() ?? null,
        getLiveOverlay: () => lspController?.getLiveOverlayState() ?? null,
      });
      const live = yield* serveSession(host, {
        trustScripts: true,
        port,
        authoring,
        codeGuard,
        prepareCodeGuard: async () => {
          await lspController?.ensureLiveOverlayReferences();
        },
        getLiveManagedBuffers: () => lspController?.activeManagedBuffers() ?? new Map(),
        getLiveSourceBuffers: () => lspController?.dirtySourceBuffers() ?? new Map(),
      });
      // Register session teardown FIRST on `workbenchScope` so LIFO scope close unregisters
      // editor routes/LSP first, then stops the session and releases the listener cleanly.
      yield* Scope.addFinalizer(workbenchScope, live.stop().pipe(Effect.ignore));
      yield* mountModelTools(host, live).pipe(Scope.provide(workbenchScope));
      yield* mountMovie(host, live).pipe(Scope.provide(workbenchScope));
      yield* mountEditorPage({
        session: live,
        onLspReady: (controller) => {
          lspController = controller;
          options.onLspReady?.(controller);
        },
        onInitialBuild: (result) => {
          initialBuild.result = result;
        },
        ...(options.desktopBridge ? { desktopBridge: options.desktopBridge } : {}),
        ...(options.sandboxServer ? { sandboxServer: options.sandboxServer } : {}),
      }).pipe(
        Scope.provide(workbenchScope),
        Effect.provideService(ProjectServiceKey, projectService),
        Effect.provideService(ServerServiceKey, host.server),
        Effect.provideService(BuildServiceKey, buildService),
        Effect.provideService(AssetsServiceKey, assetsService),
      );

      if (options.requireInitialBuild && (!initialBuild.result || !initialBuild.result.ok)) {
        return yield* Effect.fail(
          new Error(
            initialBuild.result && !initialBuild.result.ok
              ? initialBuild.result.error
              : "Initial editor page build failed",
          ),
        );
      }

      let stopping: Promise<void> | undefined;
      return {
        session: live,
        dispose() {
          return (stopping ??= runPromise(Scope.close(workbenchScope, Exit.void)));
        },
      } satisfies StartedWorkbench;
    });

    return yield* start.pipe(
      Effect.onError((cause) => Scope.close(workbenchScope, Exit.failCause(cause))),
    );
  });
}

type RepairLifecycle =
  | { readonly phase: "active" }
  | { readonly phase: "recovering"; readonly settled: Promise<void> }
  | { readonly phase: "recovered"; readonly workbench: StartedWorkbench }
  | { readonly phase: "stopped" };

/**
 * Cold-start standalone `data-repair` mode entered when `!workbenchReady` and Batch 1 or empty
 * `ComponentRegistry` `names` fails `loadAuthoring`.
 *
 * Security & lifecycle invariants:
 * - Runs on an isolated loopback HTTP listener completely separate from `ctx.server` routes;
 * - Public `/` and `/code/*` contain ZERO project data (loaded exclusively via Bearer-authenticated
 *   `GET /api/repair/state` reading fresh from disk on every request);
 * - No unauthenticated recovery WebSocket: `POST /api/repair/save` returns `redirectUrl` ONLY AFTER
 *   the new workbench has fully built and published its initial page (rolling back and keeping
 *   repair mode active if the game entry fails to build);
 * - Explicit `active | recovering | recovered | stopped` lifecycle coordinates `stop()` with
 *   in-flight recovery and parent `ctx` disposal so no session or port ever leaks.
 */
function openDataRepairModeEffect(
  host: ToolHost,
  port: number,
  initialError: unknown,
  options?: OpenEditorOptions,
): Effect.Effect<OpenEditor, unknown> {
  return Effect.gen(function* () {
    const services = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(services);
    if (port !== 0) yield* assertPortFreeEffect({ port, hostname: "localhost" });

    const initialProject = yield* host.project.current;
    const buildService = yield* host.service(BuildServiceKey);
    const currentProject = () => runPromise(host.project.current);

    const token = crypto.randomUUID();
    let currentReason = messageOf(initialError);
    let currentError: unknown = initialError;
    let lifecycle: RepairLifecycle = { phase: "active" };
    let stopRequested = false;
    let repairServerStopped = false;
    let shutdownTimer: ReturnType<typeof setTimeout> | null = null;

    const styles = editorStyles();
    // Never embed managed CSV/JSON text into the public repair bundle; the client fetches via Bearer auth.
    const repairEntry = `
import { startRepairMode } from ${JSON.stringify(REPAIR_CLIENT)};
startRepairMode({
  name: ${JSON.stringify(initialProject.config.name)},
});
`;
    const repairBundle = yield* Effect.tryPromise({
      try: () =>
        bundleCode(initialProject, "web-dev", repairEntry, {
          strictModules: false,
          plugins: [styles.plugin, productionReact],
        }),
      catch: (error) => error,
    });
    const repairCss = yield* Effect.tryPromise({
      try: () => styles.css(),
      catch: (error) => error,
    });
    const repairCode = new Map<string, Blob>();
    const nameOf = (file: Bun.BuildArtifact) => file.path.replace(/^\.\//, "");
    for (const file of repairBundle.files) repairCode.set(nameOf(file), file);
    const repairScript = nameOf(repairBundle.entry);
    const repairStyleName = `repair-styles-${Bun.hash(repairCss).toString(36)}.css`;
    repairCode.set(repairStyleName, new Blob([repairCss], { type: "text/css" }));
    let origin = "";
    let repairCsp = buildEditorCsp("http://localhost");
    const stopRepairServer = (force: boolean) => {
      if (repairServerStopped) return;
      repairServerStopped = true;
      if (shutdownTimer !== null) {
        clearTimeout(shutdownTimer);
        shutdownTimer = null;
      }
      void repairServer.stop(force);
    };

    const repairServer = Bun.serve({
      port,
      hostname: "localhost",
      idleTimeout: 0,
      development: false,
      async fetch(request) {
        let pathname: string;
        try {
          const parsed = new URL(request.url);
          pathname = decodeURIComponent(parsed.pathname);
        } catch {
          return new Response("Malformed URL", { status: 400 });
        }
        const hostRefusal = refuseNonLoopbackHost(request, origin);
        if (hostRefusal) return hostRefusal;

        if (pathname === "/") {
          return new Response(
            editorPage(
              initialProject.config.name,
              { script: repairScript, styles: repairStyleName },
              repairCsp.meta,
            ),
            {
              headers: {
                ...NO_STORE,
                "Content-Type": "text/html; charset=utf-8",
                "Content-Security-Policy": repairCsp.header,
                "X-Content-Type-Options": "nosniff",
                "Cross-Origin-Resource-Policy": "same-origin",
              },
            },
          );
        }

        if (pathname === "/_editor/loading.js") return loadingScriptResponse();

        if (pathname.startsWith("/code/")) {
          const asset = pathname.slice("/code/".length);
          const file = repairCode.get(asset);
          return file
            ? new Response(file, {
                headers: {
                  ...NO_STORE,
                  "X-Content-Type-Options": "nosniff",
                  "Cross-Origin-Resource-Policy": "same-origin",
                },
              })
            : new Response(`Not found: ${asset}`, { status: 404 });
        }

        if (pathname === "/api/repair/state") {
          if (!hasValidBearerToken(request, token)) {
            return new Response("The link of the editor has expired", { status: 403 });
          }
          if (request.method !== "GET") return new Response("Use GET", { status: 405 });
          if (lifecycle.phase === "recovered") {
            return Response.json(
              {
                active: false,
                alreadyRecovered: true,
                redirectUrl: redirectLinkTo(lifecycle.workbench.session),
                reason: "Workbench already recovered in another tab",
                files: [],
              } satisfies DataRepairState,
              { headers: { ...NO_STORE, Connection: "close" } },
            );
          }
          if (lifecycle.phase === "stopped" || stopRequested) {
            return new Response("Repair server stopped", { status: 503 });
          }
          // Always read live disk text & hashes (never serve stale process-cached state).
          const project = await currentProject();
          const fresh = await collectDataRepairState(project, currentReason, currentError);
          return Response.json(fresh, { headers: NO_STORE });
        }

        if (pathname === "/api/repair/save") {
          const refused = refusePostRequest(request, { origin, token });
          if (refused) return refused;
          // Acquire save exclusivity synchronously BEFORE any await via explicit lifecycle transition.
          if (lifecycle.phase === "stopped" || stopRequested) {
            return new Response("Repair server stopped", { status: 503 });
          }
          if (lifecycle.phase === "recovering") {
            const project = await currentProject();
            return Response.json(
              {
                recovered: false,
                busy: true,
                state: await collectDataRepairState(project, currentReason, currentError),
                error: "Repair save already in progress",
              } satisfies DataRepairSaveResponse,
              { status: 409, headers: NO_STORE },
            );
          }
          if (lifecycle.phase === "recovered") {
            const redirectUrl = redirectLinkTo(lifecycle.workbench.session);
            return Response.json(
              {
                recovered: false,
                alreadyRecovered: true,
                redirectUrl,
                state: {
                  active: false,
                  alreadyRecovered: true,
                  redirectUrl,
                  reason: "Workbench already recovered in another tab",
                  files: [],
                },
                error: "Workbench already recovered in another tab; local edits were not written",
              } satisfies DataRepairSaveResponse,
              { status: 409, headers: NO_STORE },
            );
          }

          let resolveSettled!: () => void;
          const settled = new Promise<void>((resolve) => {
            resolveSettled = resolve;
          });
          lifecycle = { phase: "recovering", settled };
          let committed = false;

          try {
            const parsed = await decodeStrictJsonBody(
              request,
              RepairSaveBody,
              MAX_CODE_JSON_BODY_BYTES,
            );
            if (Result.isFailure(parsed)) {
              return parsed.failure;
            }
            if (stopRequested) {
              return new Response("Repair server stopped", { status: 503 });
            }

            const project = await currentProject();
            try {
              await saveDataRepairFiles(project, parsed.success.files, currentReason, currentError);
            } catch (error) {
              if (error instanceof RepairAlreadyRecoveredError) {
                return Response.json(
                  {
                    recovered: false,
                    alreadyRecovered: true,
                    redirectUrl: redirectLinkTo(error.session),
                    state: error.state,
                    error: error.message,
                  } satisfies DataRepairSaveResponse,
                  { status: 409, headers: NO_STORE },
                );
              }
              if (error instanceof RepairConflictError) {
                const conflictBody: DataRepairSaveResponse = {
                  recovered: false,
                  conflict: true,
                  files: error.files,
                  state: error.state,
                  error: error.message,
                };
                return Response.json(conflictBody, { status: 409, headers: NO_STORE });
              }
              return new Response(messageOf(error), { status: 400 });
            }

            if (stopRequested) {
              return new Response("Repair server stopped", { status: 503 });
            }

            let authoring: LoadedAuthoring;
            try {
              const modules = await runPromise(buildService.generateModules(() => {}));
              authoring = await loadAuthoring(project, modules);
            } catch (error) {
              currentReason = messageOf(error);
              currentError = error;
              const freshState = await collectDataRepairState(project, currentReason, currentError);
              const failedBody: DataRepairSaveResponse = {
                recovered: false,
                saved: true,
                state: freshState,
                error: currentReason,
              };
              return Response.json(failedBody, { headers: NO_STORE });
            }

            if (stopRequested) {
              return new Response("Repair server stopped", { status: 503 });
            }

            // Start & verify initial page build BEFORE committing recovery; fail & roll back if build fails.
            // Return `saved: true` with fresh disk `state` so the UI advances baselines for already-written files.
            let started: StartedWorkbench;
            try {
              started = await runPromise(
                startWorkbenchEffect(host, 0, authoring, {
                  requireInitialBuild: true,
                  ...(options?.onLspReady ? { onLspReady: options.onLspReady } : {}),
                  ...(options?.desktopBridge ? { desktopBridge: options.desktopBridge } : {}),
                  ...(options?.sandboxServer ? { sandboxServer: options.sandboxServer } : {}),
                }),
              );
            } catch (error) {
              currentReason = messageOf(error);
              currentError = error;
              const freshState = await collectDataRepairState(project, currentReason, currentError);
              return Response.json(
                {
                  recovered: false,
                  saved: true,
                  state: freshState,
                  error: currentReason,
                } satisfies DataRepairSaveResponse,
                { status: 500, headers: NO_STORE },
              );
            }

            // If `stop()` arrived while `startWorkbench` was running, immediately dispose and refuse publishing.
            if (stopRequested) {
              await disposeWorkbench(started);
              return new Response("Repair server stopped", { status: 503 });
            }

            committed = true;
            lifecycle = { phase: "recovered", workbench: started };
            options?.onRepairRecovered?.({
              url: started.session.url,
              token: started.session.token,
            });
            const redirectUrl = redirectLinkTo(started.session);
            // Gracefully close the temporary repair listener after this response flushes (no dangling port),
            // leaving a brief window for other open repair tabs to observe `alreadyRecovered` on GET `/api/repair/state`.
            shutdownTimer = setTimeout(() => stopRepairServer(true), 150);
            const okBody: DataRepairSaveResponse = {
              recovered: true,
              redirectUrl,
              state: { active: false, reason: "", files: [] },
            };
            return Response.json(okBody, { headers: { ...NO_STORE, Connection: "close" } });
          } finally {
            if (!committed) {
              lifecycle = stopRequested ? { phase: "stopped" } : { phase: "active" };
            }
            resolveSettled();
          }
        }

        return new Response(`Not found: ${pathname}`, { status: 404 });
      },
    });

    origin = new URL(repairServer.url.href).origin;
    repairCsp = buildEditorCsp(origin);

    let stopPromise: Promise<void> | null = null;
    const stopAll = (): Promise<void> => {
      if (stopPromise !== null) return stopPromise;
      stopPromise = (async () => {
        stopRequested = true;
        stopRepairServer(true);
        if (lifecycle.phase === "recovering") {
          await lifecycle.settled;
        }
        if (lifecycle.phase === "recovered") {
          const { workbench } = lifecycle;
          lifecycle = { phase: "stopped" };
          await disposeWorkbench(workbench);
        } else {
          lifecycle = { phase: "stopped" };
        }
      })();
      return stopPromise;
    };

    // Bind the standalone repair listener & any recovered workbench to the parent host scope lifetime.
    yield* Scope.addFinalizer(host.scope, Effect.promise(() => stopAll()).pipe(Effect.ignore));

    return {
      url: Schema.decodeUnknownSync(LoopbackUrl)(repairServer.url.href),
      token,
      stop: stopAll,
    };
  });
}

/** Serves the editor for the open project, or finds the one that is already running (Effect variant). */
export function openEditorEffect(
  host: ToolHost,
  port: number,
  options?: OpenEditorOptions,
): Effect.Effect<OpenEditor, unknown> {
  return Effect.gen(function* () {
    const project = yield* host.project.current;
    const running = yield* Effect.tryPromise({
      try: () => findSession(project.root),
      catch: (error) => error,
    });
    if (running) return { url: running.url, token: running.token, stop: null };
    const buildService = yield* host.service(BuildServiceKey);
    // `src/authoring.ts` may import generated tables/messages. Cold-start data errors enter `data-repair`.
    const authoringExit = yield* Effect.exit(
      Effect.gen(function* () {
        const modules = yield* buildService.generateModules(() => {});
        return yield* Effect.tryPromise({
          try: () => loadAuthoring(project, modules),
          catch: (error) => error,
        });
      }),
    );
    if (Exit.isFailure(authoringExit)) {
      const error = Cause.squash(authoringExit.cause);
      if (!isDataRepairStartupError(project, error)) {
        return yield* Effect.failCause(authoringExit.cause);
      }
      return yield* openDataRepairModeEffect(host, port, error, options);
    }
    const workbench = yield* startWorkbenchEffect(host, port, authoringExit.value, {
      ...(options?.onLspReady ? { onLspReady: options.onLspReady } : {}),
      ...(options?.desktopBridge ? { desktopBridge: options.desktopBridge } : {}),
      ...(options?.sandboxServer ? { sandboxServer: options.sandboxServer } : {}),
    });
    return {
      url: workbench.session.url,
      token: workbench.session.token,
      stop: () => workbench.dispose(),
    };
  });
}

/** Serves the editor for the open project, or finds the one that is already running. */
export function openEditor(
  host: ToolHost,
  port: number,
  options?: OpenEditorOptions,
): Promise<OpenEditor> {
  return Effect.runPromiseWith(Context.empty())(openEditorEffect(host, port, options));
}
