import "@takten/tools-host/engineSources";

import { Console as NodeConsole } from "node:console";
import { buildTools } from "@takten/build";
import {
  decodeShellMessage,
  ServiceMessage,
  type PageAction,
  type ShellMessage,
} from "@takten/session/desktop-protocol";
import { configureLogging, consoleSink, logger } from "@takten/log";
import {
  openWebSocket,
  SESSION_WS_PROTOCOL,
  SessionClient,
  SOCKET_PATH,
} from "@takten/session/client";
import { LoopbackUrl } from "@takten/session/loopback";
import { createHostEffect } from "@takten/tools-host";
import { wsAuthProtocols } from "@takten/tools-host/wsAuth";
import { Cause, Deferred, Effect, Exit, Queue, Redacted, Result, Runtime, Schema } from "effect";

import type { EditorDesktopBridge } from "./page";
import { openEditorEffect } from "./run";

const ALIVE_PATH = "/_session/alive";
const log = logger("editor-service");

const encodeServiceMessage = Schema.encodeSync(ServiceMessage);

/** IPC channel between the desktop shell and this editor service process. */
export interface ServiceTransport {
  send(message: ServiceMessage): void;
  onMessage(listener: (message: ShellMessage) => void): () => void;
  onDisconnect(listener: () => void): () => void;
}

/** Process-level JSON IPC transport (`Bun.spawn(..., { ipc, serialization: "json" })`). */
export function processTransport(): ServiceTransport {
  return {
    send(message) {
      if (typeof process.send !== "function") return;
      process.send(encodeServiceMessage(message));
    },
    onMessage(listener) {
      const handle = (raw: unknown) => {
        const decoded = decodeShellMessage(raw);
        if (Result.isFailure(decoded)) {
          log.warn("ignored invalid shell IPC message");
          return;
        }
        listener(decoded.success);
      };
      process.on("message", handle);
      return () => {
        process.off("message", handle);
      };
    },
    onDisconnect(listener) {
      process.on("disconnect", listener);
      return () => {
        process.off("disconnect", listener);
      };
    },
  };
}

function openLocalSessionWire(origin: string, token: string) {
  const address = new URL(SOCKET_PATH, origin);
  address.protocol = "ws:";
  address.search = new URLSearchParams({ kind: "agent" }).toString();
  const headers = { Origin: origin };
  return openWebSocket(
    address,
    token,
    (href, protocols) => new WebSocket(href, { headers, protocols: [...protocols] } as never),
  );
}

/**
 * Connects to `/_session/alive` BEFORE reporting `Ready` when attached to an external session.
 * Once open, any disconnect immediately invokes `onLost` without retrying or probing.
 */
const connectAliveWatcher = (origin: string, token: string, onLost: () => void) =>
  Effect.acquireRelease(
    Effect.callback<WebSocket, Error>((resume) => {
      const aliveUrl = new URL(ALIVE_PATH, origin);
      aliveUrl.protocol = "ws:";
      const socket = new WebSocket(aliveUrl.href, {
        headers: { Origin: origin },
        protocols: wsAuthProtocols(SESSION_WS_PROTOCOL, token),
      } as never);

      let opened = false;
      let settled = false;
      let closedByUs = false;
      let lostReported = false;

      const reportLost = () => {
        if (closedByUs || lostReported) return;
        lostReported = true;
        onLost();
      };

      socket.onopen = () => {
        opened = true;
        if (!settled) {
          settled = true;
          resume(Effect.succeed(socket));
        }
      };
      socket.onerror = () => {
        if (!settled) {
          settled = true;
          resume(Effect.fail(new Error("failed to connect to external session /_session/alive")));
          return;
        }
        if (opened) reportLost();
      };
      socket.onclose = () => {
        if (!settled) {
          settled = true;
          resume(Effect.fail(new Error("external session /_session/alive closed before opening")));
          return;
        }
        if (opened) reportLost();
      };

      // Mark caller-initiated close on finalization via a non-enumerable hook.
      (socket as WebSocket & { __markClosing?: () => void }).__markClosing = () => {
        closedByUs = true;
      };

      return Effect.sync(() => {
        closedByUs = true;
        socket.close();
      });
    }),
    (socket) =>
      Effect.sync(() => {
        (socket as WebSocket & { __markClosing?: () => void }).__markClosing?.();
        socket.close();
      }),
  );

/** Returns true when the running editor exposes a live `/_session/alive` endpoint (false in data-repair mode). */
const hasLiveSession = (origin: string, token: string) =>
  Effect.tryPromise({
    try: async () => {
      const response = await fetch(new URL(ALIVE_PATH, origin), {
        headers: { Authorization: `Bearer ${token}` },
      });
      return response.status === 204;
    },
    catch: () => false,
  }).pipe(Effect.catch(() => Effect.succeed(false)));

const connectSessionClient = (origin: string, token: string) =>
  Effect.gen(function* () {
    const live = yield* hasLiveSession(origin, token);
    if (!live) return null;

    const client = yield* Effect.acquireRelease(
      Effect.sync(() => new SessionClient(openLocalSessionWire(origin, token))),
      (instance) => Effect.sync(() => instance.dispose()),
    );
    yield* Effect.tryPromise({
      try: () => client.ready(),
      catch: (cause) =>
        new Error(
          `editor service could not connect to session socket: ${cause instanceof Error ? cause.message : String(cause)}`,
        ),
    });
    return client;
  });

export interface CommittedRepairTarget {
  readonly url: typeof LoopbackUrl.Type;
  readonly token: string;
}

/**
 * Queries the repair server for an explicit committed recovery signal.
 * Strictly requires HTTP 200 `{ active: false, alreadyRecovered: true, redirectUrl }`;
 * HTTP 503, non-200 statuses, and network failures are NEVER treated as committed recovery.
 */
export const probeRepairCommit = (
  repairOrigin: string,
  repairToken: string,
): Effect.Effect<CommittedRepairTarget | null> =>
  Effect.tryPromise({
    try: async () => {
      const response = await fetch(`${repairOrigin}/api/repair/state`, {
        headers: { Authorization: `Bearer ${repairToken}` },
      });
      if (response.status !== 200) return null;
      const state = (await response.json()) as {
        readonly active?: unknown;
        readonly alreadyRecovered?: unknown;
        readonly redirectUrl?: unknown;
      };
      if (
        state.alreadyRecovered !== true ||
        state.active !== false ||
        typeof state.redirectUrl !== "string"
      ) {
        return null;
      }
      const hashIndex = state.redirectUrl.indexOf("#");
      if (hashIndex <= 0) return null;
      const rawUrl = state.redirectUrl.slice(0, hashIndex);
      const token = state.redirectUrl.slice(hashIndex + 1);
      if (token.length === 0) return null;
      const decodedUrl = Schema.decodeUnknownResult(LoopbackUrl)(rawUrl);
      if (Result.isFailure(decodedUrl)) return null;
      return { url: decodedUrl.success, token } satisfies CommittedRepairTarget;
    },
    catch: () => null,
  }).pipe(Effect.catch(() => Effect.succeed(null)));

/**
 * Runs the desktop editor child-process service for `projectDir` until IPC disconnects,
 * the external session is lost, or the fiber is interrupted.
 */
export const runEditorService = Effect.fn("runEditorService")(function* (
  projectDir: string,
  transport: ServiceTransport = processTransport(),
) {
  const host = yield* createHostEffect();
  yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
  yield* host.project.open(projectDir);

  const done = yield* Deferred.make<void>();
  let finished = false;
  let readySent = false;
  const pendingActions: PageAction[] = [];
  const menuListeners = new Set<(command: string) => void>();

  const desktopBridge: EditorDesktopBridge = {
    onPageAction(action) {
      if (finished) return;
      if (!readySent) {
        pendingActions.push(action);
        return;
      }
      transport.send({ _tag: "Action", action });
    },
    subscribeMenuCommand(listener) {
      menuListeners.add(listener);
      return () => {
        menuListeners.delete(listener);
      };
    },
  };

  const repairRecovered = yield* Deferred.make<{ readonly url: string; readonly token: string }>();
  const editor = yield* openEditorEffect(host, 0, {
    onRepairRecovered: (next) => {
      Deferred.doneUnsafe(repairRecovered, Effect.succeed(next));
    },
    desktopBridge,
  });
  if (editor.stop !== null) {
    const stopEditor = editor.stop;
    yield* Effect.addFinalizer(() => Effect.promise(stopEditor).pipe(Effect.ignore));
  }

  const url = yield* Schema.decodeUnknownEffect(LoopbackUrl)(editor.url);
  const origin = new URL(url).origin;
  const finish = () => {
    if (finished) return;
    finished = true;
    Deferred.doneUnsafe(done, Effect.void);
  };

  // External session: connect `/_session/alive` BEFORE reporting `Ready`; any drop emits `Lost` at once.
  if (editor.stop === null) {
    yield* connectAliveWatcher(origin, editor.token, () => {
      transport.send({ _tag: "Lost" });
      finish();
    });
  }

  let sessionClient = yield* connectSessionClient(origin, editor.token);

  let lastReportedUnsaved = false;
  let lastReportedRevision = 0;
  let editRevision = 0;
  let observedDocuments: unknown = null;
  let observedData: unknown = null;
  let observedHistory: unknown = null;
  let observedUnsavedKey = "";

  const syncUnsaved = () => {
    if (!readySent || sessionClient === null || sessionClient.state.connection !== "open") return;
    const { documents, data, history, status } = sessionClient.state;
    const nextUnsaved = status.unsaved.length > 0;
    const unsavedKey = status.unsaved.join("\0");
    const stateMutated =
      documents !== observedDocuments ||
      data !== observedData ||
      history !== observedHistory ||
      unsavedKey !== observedUnsavedKey;
    if (stateMutated) {
      observedDocuments = documents;
      observedData = data;
      observedHistory = history;
      observedUnsavedKey = unsavedKey;
      if (nextUnsaved) editRevision++;
    }
    if (
      nextUnsaved === lastReportedUnsaved &&
      (!nextUnsaved || editRevision === lastReportedRevision)
    ) {
      return;
    }
    lastReportedUnsaved = nextUnsaved;
    lastReportedRevision = editRevision;
    transport.send({ _tag: "Unsaved", unsaved: nextUnsaved, revision: editRevision });
  };

  let stopObserving: (() => void) | null = null;
  const attachSessionClient = (client: SessionClient) => {
    stopObserving?.();
    sessionClient = client;
    stopObserving = client.subscribe(syncUnsaved);
  };
  if (sessionClient !== null) {
    attachSessionClient(sessionClient);
  }
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      stopObserving?.();
      stopObserving = null;
    }),
  );

  const incoming = yield* Queue.unbounded<ShellMessage>();
  const stopMessages = transport.onMessage((message) => {
    Queue.offerUnsafe(incoming, message);
  });
  const stopDisconnect = transport.onDisconnect(finish);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      stopMessages();
      stopDisconnect();
    }),
  );

  const performSave = (requestId: number) =>
    Effect.gen(function* () {
      if (sessionClient === null || sessionClient.state.connection !== "open") {
        transport.send({ _tag: "Saved", requestId, complete: false });
        return;
      }
      const saveExit = yield* Effect.exit(
        Effect.tryPromise({
          try: () => sessionClient!.request({ type: "save" }),
          catch: (cause) => cause,
        }),
      );
      syncUnsaved();
      if (Exit.isFailure(saveExit)) {
        log.error("save request failed: {cause}", { cause: saveExit.cause });
        transport.send({ _tag: "Saved", requestId, complete: false });
        return;
      }
      const { unsaved, conflicts, diskProblems } = sessionClient.state.status;
      const complete = unsaved.length === 0 && conflicts.length === 0 && diskProblems.length === 0;
      transport.send({ _tag: "Saved", requestId, complete });
    });

  yield* Effect.forkScoped(
    Effect.forever(
      Effect.gen(function* () {
        const message = yield* Queue.take(incoming);
        if (message._tag === "Save") {
          yield* performSave(message.requestId);
        } else if (message._tag === "MenuClicked") {
          for (const listener of menuListeners) {
            listener(message.command);
          }
        }
      }),
    ),
  );

  if (finished) return;

  // Ready is strictly the first message sent to the shell; token never goes to stdout.
  transport.send({
    _tag: "Ready",
    url,
    token: Redacted.make(editor.token, { label: "token" }),
  });
  readySent = true;
  while (pendingActions.length > 0 && !finished) {
    transport.send({ _tag: "Action", action: pendingActions.shift()! });
  }
  syncUnsaved();

  // Cold-start `data-repair` mode: await the deterministic in-process `onRepairRecovered` commit signal
  // fired by `openEditorEffect` only AFTER the recovered workbench is built and committed (zero HTTP
  // polling races with the 150ms repair-server shutdown timer).
  if (sessionClient === null && editor.stop !== null) {
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        const committed = yield* Deferred.await(repairRecovered);
        if (finished) return;
        const nextUrl = yield* Schema.decodeUnknownEffect(LoopbackUrl)(committed.url).pipe(
          Effect.catch(() => Effect.succeed(null)),
        );
        if (nextUrl === null) return;
        const nextOrigin = new URL(nextUrl).origin;
        if (nextOrigin === origin) return;
        const nextClient = yield* connectSessionClient(nextOrigin, committed.token).pipe(
          Effect.catch(() => Effect.succeed(null)),
        );
        if (nextClient === null) return;
        if (finished) {
          nextClient.dispose();
          return;
        }
        transport.send({
          _tag: "SwitchSession",
          url: nextUrl,
          token: Redacted.make(committed.token, { label: "token" }),
        });
        attachSessionClient(nextClient);
        syncUnsaved();
      }),
    );
  }

  yield* Deferred.await(done);
});

const SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"] as const;

/** Starts the editor service process (used directly by `service.ts` and by packaged `editor-service.js` launchers). */
export function startEditorServiceMain(
  projectDir: string = process.argv[2] ?? process.cwd(),
): void {
  // Never write service logs or tokens to stdout; stderr carries diagnostics only.
  configureLogging({
    level: "info",
    sinks: [
      consoleSink({ console: new NodeConsole({ stdout: process.stderr, stderr: process.stderr }) }),
    ],
  });

  const runMain = Runtime.makeRunMain(({ fiber, teardown }) => {
    let interruptedBySignal = false;
    const listeners = SIGNALS.map((signal) => {
      const onSignal = () => {
        interruptedBySignal = true;
        fiber.interruptUnsafe(fiber.id);
      };
      process.on(signal, onSignal);
      return [signal, onSignal] as const;
    });
    fiber.addObserver((exit) => {
      for (const [signal, onSignal] of listeners) process.off(signal, onSignal);
      if (Exit.isSuccess(exit) || interruptedBySignal) {
        process.exit(0);
      }
      console.error(Cause.pretty(exit.cause));
      teardown(exit, (code) => process.exit(code));
    });
  });

  runMain(Effect.scoped(runEditorService(projectDir)), { disableErrorReporting: true });
}

if (import.meta.main) {
  startEditorServiceMain();
}
