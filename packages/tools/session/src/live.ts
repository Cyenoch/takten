import { realpathSync } from "node:fs";
import { BuildServiceKey, scanAssets } from "@takten/build";
import type { Source } from "@takten/commands";
import {
  assertPortFreeEffect,
  PluginDependencyError,
  sha256Hex,
  type Project,
  type ToolHost,
} from "@takten/tools-host";
import { refuseWsUpgrade, timingSafeTokenEqual } from "@takten/tools-host/wsAuth";
import { Cause, Effect, Exit, Option, Schema, Scope } from "effect";

import { ALIVE_PATH, publishSession, removeRecord, type SessionAddress } from "./address";
import { SESSION_WS_PROTOCOL, SOCKET_PATH } from "./client";
import type { CodeReferenceGuard } from "./contentReferences";
import { ProjectDocuments, type ProjectDocumentsOptions } from "./documents";
import { commandsPlugin } from "./effectService";
import { logFailure, projectInfoOf, SessionHub, type ClientKind, type HubClient } from "./hub";
import { lockProjectEffect } from "./lock";
import { loopbackOrigin, LoopbackUrl } from "./loopback";
import type { ProjectAuthoring } from "./registry";

interface Connection {
  readonly kind: ClientKind;
  readonly id: string | null;
  client?: HubClient;
}

export interface SessionOptions<A extends ProjectAuthoring = ProjectAuthoring> {
  readonly trustScripts?: boolean;
  /** `0` picks a free port. */
  readonly port: number;
  readonly authoring: A;
  readonly codeGuard?: CodeReferenceGuard;
  readonly prepareCodeGuard?: () => Promise<void>;
  readonly getLiveManagedBuffers?: ProjectDocumentsOptions["getLiveManagedBuffers"];
  readonly getLiveSourceBuffers?: ProjectDocumentsOptions["getLiveSourceBuffers"];
  /** Resolves which build plugin owns a generated file. Defaults to querying `BuildServiceKey` on `host`. */
  readonly ownerOf?: (file: string) => string | undefined;
  /** Maximum undo steps retained per client source (default 100). */
  readonly maxUndoDepth?: number;
}

/** `restart` did not take other code, because edits that might not fit it are not saved. */
export class UnsavedError extends Error {
  constructor(readonly unsaved: readonly string[]) {
    super(`[session] save first: ${unsaved.join(", ")}`);
  }
}

/** The one session of the open project that clients connect to, on this machine only. */
export interface LiveSession<A extends ProjectAuthoring = ProjectAuthoring> extends SessionAddress {
  /** The project snapshot bound to this session (`startScene`, `assetsDir`, and `documents`). Only `restart` replaces it. */
  readonly project: Project;
  /**
   * The one reading of the project's code that the session is of: its documents, its commands and what its clients
   * are told. Whatever else has to fit the session, like the page of the editor, is made of this and of nothing that
   * is read again. Only `restart` replaces it.
   */
  readonly authoring: A;
  readonly documents: ProjectDocuments;
  /** Bind an HTTP file operation to an active editor socket. */
  editorSource(connectionId: string): Source | undefined;
  /** Notify observers after an accepted source edit, save or revert. */
  sourceDraftsChanged(): void;
  /**
   * Tells the clients which files the assets folder has. Call it again when the content of one changed. `scan` looks at the
   * disk while nothing is moving files there, and returns null if there is nothing new to tell.
   */
  updateAssets(scan: () => readonly string[] | null): Effect.Effect<void, unknown>;
  /**
   * Reads all documents again with changed components and formats. Clients connect again by themselves, without their
   * undo steps. Waits for what is under way; what was asked for after that is not done. Fails with `UnsavedError` while
   * there are unsaved edits, which might not fit the new components. If opening the new documents fails, the old
   * session goes on; once the swap starts, the old session has ended and is not rolled back if a step fails.
   */
  restart(authoring: A, project?: Project): Effect.Effect<void, unknown>;
  stop(): Effect.Effect<void, unknown>;
}

const isNotLoadedError = (cause: Cause.Cause<unknown>): boolean => {
  const err = Cause.findErrorOption(cause);
  return (
    Option.isSome(err) &&
    err.value instanceof PluginDependencyError &&
    err.value.reason === "not-loaded"
  );
};

const combineCauses = (
  a: Cause.Cause<unknown> | undefined,
  b: Cause.Cause<unknown>,
): Cause.Cause<unknown> => (a === undefined ? b : Cause.combine(a, b));

/** Call `findSession` first: this fails if the project has a live session already. */
export function serveSession<A extends ProjectAuthoring>(
  host: ToolHost,
  options: SessionOptions<A>,
): Effect.Effect<LiveSession<A>, unknown> {
  return Effect.gen(function* () {
    const currentProject = yield* host.project.current;
    // A command that is at work has not seen this session, and is about to write what it read before.
    return yield* Effect.acquireUseRelease(
      lockProjectEffect(currentProject.root),
      () => serve(host, currentProject, options),
      (unlock) => Effect.sync(unlock),
    );
  });
}

function serve<A extends ProjectAuthoring>(
  host: ToolHost,
  initialProject: Project,
  {
    port,
    authoring: first,
    trustScripts,
    codeGuard,
    prepareCodeGuard,
    getLiveManagedBuffers,
    getLiveSourceBuffers,
    ownerOf: explicitOwnerOf,
    maxUndoDepth,
  }: SessionOptions<A>,
): Effect.Effect<LiveSession<A>, unknown> {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      let project = initialProject;
      const { root } = project;
      const projectId = sha256Hex(realpathSync(root));
      const token = crypto.randomUUID();
      let origin: string | undefined;
      let assets: readonly string[] = scanAssets(project).map(({ path }) => path);
      let hub: SessionHub;
      let runningScope: Scope.Closeable | undefined;
      let aliveScope: Scope.Closeable | undefined;
      let serverScope: Scope.Closeable | undefined;
      let commandsOwned = false;
      let publishedAddress: SessionAddress | undefined;
      let inFlightPublish: Promise<void> | undefined;

      const unloadCommands = (): Effect.Effect<void, unknown> =>
        Effect.suspend(() => {
          if (!commandsOwned) return Effect.void;
          commandsOwned = false;
          return host.host
            .unload(commandsPlugin.name)
            .pipe(
              Effect.catchCause((cause) =>
                isNotLoadedError(cause) ? Effect.void : Effect.failCause(cause),
              ),
            );
        });

      const teardownRunning = (): Effect.Effect<void, unknown> =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            let combined: Cause.Cause<unknown> | undefined;
            const scope = runningScope;
            runningScope = undefined;
            if (scope !== undefined) {
              const closeExit = yield* Effect.exit(Scope.close(scope, Exit.void));
              if (Exit.isFailure(closeExit)) combined = combineCauses(combined, closeExit.cause);
            }
            const unloadExit = yield* Effect.exit(unloadCommands());
            if (Exit.isFailure(unloadExit)) combined = combineCauses(combined, unloadExit.cause);
            if (combined !== undefined) return yield* Effect.failCause(combined);
          }),
        );

      const shutdown = (): Effect.Effect<void, unknown> =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            let combined: Cause.Cause<unknown> | undefined;
            const pendingPublish = inFlightPublish;
            inFlightPublish = undefined;
            if (pendingPublish !== undefined) {
              // Drain any in-flight `publishSession` before removing our record so a late `link`
              // can never leave an orphan `.takten/session.json` after cancellation cleanup ran.
              yield* Effect.promise(() => pendingPublish.catch(() => {}));
            }
            const addr = publishedAddress;
            publishedAddress = undefined;
            if (addr !== undefined) {
              const recordExit = yield* Effect.exit(
                Effect.tryPromise({
                  try: () => removeRecord(root, addr),
                  catch: (cause) => cause,
                }),
              );
              if (Exit.isFailure(recordExit)) combined = combineCauses(combined, recordExit.cause);
            }
            const sScope = serverScope;
            serverScope = undefined;
            if (sScope !== undefined) {
              const exit = yield* Effect.exit(Scope.close(sScope, Exit.void));
              if (Exit.isFailure(exit)) combined = combineCauses(combined, exit.cause);
            }
            const aScope = aliveScope;
            aliveScope = undefined;
            if (aScope !== undefined) {
              const exit = yield* Effect.exit(Scope.close(aScope, Exit.void));
              if (Exit.isFailure(exit)) combined = combineCauses(combined, exit.cause);
            }
            const rExit = yield* Effect.exit(teardownRunning());
            if (Exit.isFailure(rExit)) combined = combineCauses(combined, rExit.cause);
            if (combined !== undefined) return yield* Effect.failCause(combined);
          }),
        );

      const mountRunning = (docs: ProjectDocuments): Effect.Effect<void, unknown> =>
        Effect.uninterruptibleMask((restoreMount) =>
          Effect.gen(function* () {
            const nextScope = yield* Scope.make();
            runningScope = nextScope;
            yield* restoreMount(
              Effect.gen(function* () {
                yield* host.host.load({ plugin: commandsPlugin, config: { documents: docs } });
                commandsOwned = true;
                const currentHub = new SessionHub(
                  docs,
                  logFailure,
                  assets,
                  () => projectInfoOf(project),
                  trustScripts ? project : undefined,
                );
                hub = currentHub;
                yield* Scope.addFinalizer(
                  nextScope,
                  Effect.sync(() => currentHub.dispose()),
                );
                yield* host.server
                  .socket<Connection>(
                    SOCKET_PATH,
                    {
                      protocol: SESSION_WS_PROTOCOL,
                      // Any website can open a socket to localhost, and only `Origin` says which one it was. `Host` is no
                      // help: a hostile site can point its own name at 127.0.0.1. Authenticate BEFORE upgrade so Bun never
                      // echoes a credential subprotocol on 101.
                      upgrade(request) {
                        const refused = refuseWsUpgrade(request, {
                          origin,
                          protocol: SESSION_WS_PROTOCOL,
                          token,
                          originMessage: "This origin may not use the session",
                          tokenMessage: "Wrong session token",
                        });
                        if (refused) return refused;
                        const { searchParams } = new URL(request.url);
                        const kind = searchParams.get("kind");
                        return {
                          kind: kind === "agent" || kind === "editor-service" ? kind : "user",
                          id: searchParams.get("client"),
                        };
                      },
                      open(socket) {
                        const send = (message: object) => socket.send(JSON.stringify(message));
                        socket.data.client = currentHub.connect(send, socket.data);
                      },
                      message(socket, message) {
                        if (typeof message === "string") void socket.data.client?.receive(message);
                        else socket.close(1003, "only text frames are understood");
                      },
                      close: (socket) => socket.data.client?.close(),
                    },
                    "session",
                  )
                  .pipe(Scope.provide(nextScope));
              }),
            ).pipe(
              Effect.onExit((exit) =>
                Exit.isSuccess(exit) ? Effect.void : teardownRunning().pipe(Effect.ignore),
              ),
            );
          }),
        );

      return yield* Effect.gen(function* () {
        if (port !== 0) {
          yield* restore(assertPortFreeEffect({ port, hostname: "localhost" }));
        }

        const buildServiceOption = yield* host.serviceOption(BuildServiceKey);
        const ownerOf: (file: string) => string | undefined =
          explicitOwnerOf ??
          (Option.isSome(buildServiceOption)
            ? (file) => buildServiceOption.value.ownerOf(file)
            : () => undefined);

        const docOptions = {
          ...(codeGuard ? { codeGuard } : {}),
          ...(prepareCodeGuard ? { prepareCodeGuard } : {}),
          ...(getLiveManagedBuffers ? { getLiveManagedBuffers } : {}),
          ...(getLiveSourceBuffers ? { getLiveSourceBuffers } : {}),
          ...(maxUndoDepth !== undefined ? { maxUndoDepth } : {}),
        };
        const openDocs = (of: ProjectAuthoring, target: Project) =>
          Effect.tryPromise({
            try: () => ProjectDocuments.open(target, of, ownerOf, docOptions),
            catch: (cause) => cause,
          });

        let authoring = first;
        let documents = yield* restore(openDocs(authoring, project));
        yield* restore(mountRunning(documents));

        // Mounted outside `runningScope` so `restart()` keeps alive sockets connected; only `stop()` closes them.
        const nextAliveScope = yield* Scope.make();
        aliveScope = nextAliveScope;
        yield* restore(
          host.server
            .socket<Record<string, never>>(
              ALIVE_PATH,
              {
                protocol: SESSION_WS_PROTOCOL,
                upgrade(request) {
                  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
                    const authHeader = request.headers.get("authorization");
                    const known =
                      authHeader !== null &&
                      !authHeader.includes(",") &&
                      authHeader.startsWith("Bearer ") &&
                      timingSafeTokenEqual(authHeader.slice("Bearer ".length), token);
                    return known
                      ? new Response(null, {
                          status: 204,
                          headers: { "X-Takten-Project": projectId },
                        })
                      : new Response(null, { status: 403 });
                  }
                  const refused = refuseWsUpgrade(request, {
                    origin,
                    protocol: SESSION_WS_PROTOCOL,
                    token,
                    originMessage: "This origin may not use the session",
                    tokenMessage: "Wrong session token",
                  });
                  if (refused) return refused;
                  return {};
                },
              },
              "session-alive",
            )
            .pipe(Scope.provide(nextAliveScope)),
        );

        const nextServerScope = yield* Scope.make();
        serverScope = nextServerScope;
        const listening = yield* restore(
          host.server.listen({ port, hostname: "localhost" }).pipe(Scope.provide(nextServerScope)),
        );

        const url = yield* restore(Schema.decodeUnknownEffect(LoopbackUrl)(listening.url));
        origin = loopbackOrigin(url);
        const address: SessionAddress = { url, token, pid: process.pid };
        // Track `publishedAddress` and `inFlightPublish` before awaiting so interruption mid-publish
        // waits for `publishSession` to settle and then removes our record before releasing the project lock.
        publishedAddress = address;
        const publishPromise = publishSession(root, address).finally(() => {
          if (inFlightPublish === publishPromise) inFlightPublish = undefined;
        });
        inFlightPublish = publishPromise;
        yield* restore(
          Effect.tryPromise({
            try: () => publishPromise,
            catch: (cause) => cause,
          }),
        );

        const session: LiveSession<A> = {
          ...address,
          get project() {
            return project;
          },
          get authoring() {
            return authoring;
          },
          get documents() {
            return documents;
          },
          editorSource: (connectionId) => hub.editorSource(connectionId),
          sourceDraftsChanged: () => hub.broadcastStatus(),
          updateAssets: (scan) =>
            Effect.tryPromise({
              try: () =>
                documents.inSession(() => {
                  const next = scan();
                  if (!next) return;
                  assets = next;
                  hub.setAssets(next);
                }),
              catch: (cause) => cause,
            }),
          // Only failures before `openDocs(next)` finishes leave the old session running; once the swap starts, it has ended.
          restart: (next, nextProject) =>
            Effect.gen(function* () {
              yield* Effect.acquireRelease(
                Effect.sync(() => hub.deferWrites()),
                (resume) => Effect.sync(resume),
              );
              // A one-shot reader needs both its welcome and reply from the same hub.
              // Acquire before the document lock so a pending read can finish first.
              yield* Effect.acquireRelease(lockProjectEffect(root), (unlock) =>
                Effect.sync(unlock),
              );
              const targetProject = nextProject ?? (yield* host.project.current);
              yield* documents.replaceEffect(
                () =>
                  Effect.gen(function* () {
                    const { unsaved } = documents.state;
                    if (unsaved.length > 0) return yield* Effect.fail(new UnsavedError(unsaved));
                    return yield* openDocs(next, targetProject);
                  }),
                (opened) =>
                  Effect.gen(function* () {
                    yield* teardownRunning();
                    project = targetProject;
                    authoring = next;
                    documents = opened;
                    assets = scanAssets(project).map(({ path }) => path);
                    yield* mountRunning(documents);
                    // What was reported to the old one after the new one had read it.
                    yield* Effect.tryPromise({
                      try: () => documents.filesChanged([""]),
                      catch: (cause) => cause,
                    });
                  }),
              );
            }).pipe(Effect.scoped),
          stop: () => shutdown(),
        };
        return session;
      }).pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) ? Effect.void : shutdown().pipe(Effect.ignore),
        ),
      );
    }),
  );
}
