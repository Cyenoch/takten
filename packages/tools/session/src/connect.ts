import { BuildServiceKey, loadAuthoring, scanAssets, type LoadedAuthoring } from "@takten/build";
import type { Problem, ToolHost } from "@takten/tools-host";
import { Effect, Exit, Option } from "effect";

import { findSession, type SessionAddress } from "./address";
import { openWebSocket, SessionClient, SOCKET_PATH, type OpenWire } from "./client";
import { ProjectDocuments } from "./documents";
import { logFailure, projectInfoOf, SessionHub } from "./hub";
import { lockProjectEffect } from "./lock";
import { loopbackOrigin } from "./loopback";

export interface AgentSession {
  readonly client: SessionClient;
  /** Available for an in-process disk session, including its exact project registry. */
  readonly authoring?: LoadedAuthoring;
  /** Whether somebody else has the project open, e.g. in the editor. */
  readonly live: boolean;
  close(): void;
}

export interface OpenSessionOptions {
  /** Keep a short read on the same live project from the handshake through its reply. */
  readonly pinUntilClose?: boolean;
  readonly trustScripts?: boolean;
  /** An offline edit can repair a refused import. */
  readonly onRefused?: (problems: readonly Problem[]) => void;
  readonly source?: "disk" | "session";
  /** Resolves which build plugin owns a generated file. Defaults to querying `BuildServiceKey` on `host`. */
  readonly ownerOf?: (file: string) => string | undefined;
}

/** The socket of a session, for a process on this machine. */
function openLocalSocket({ url, token }: SessionAddress): OpenWire {
  const origin = loopbackOrigin(url);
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

function openInProcess(hub: SessionHub): OpenWire {
  return (events, id) => {
    const later = (action: () => void) => queueMicrotask(action);
    const send = (message: object) => {
      const text = JSON.stringify(message);
      later(() => events.message(text));
    };
    const connected = hub.connect(send, { kind: "agent", id });
    return { send: (text) => void connected.receive(text), close: () => connected.close() };
  };
}

/**
 * Connects to the open project as an agent: to its live session if there is one, and otherwise to a session
 * of its own in this process. That one keeps every other session of the project waiting until it is closed, so open
 * one for each piece of work. Conditional edits persist automatically offline. In a shared session,
 * use the reviewed files and revision from `list` to save. Asset operations move files immediately.
 */
export function openSession(
  host: ToolHost,
  options?: OpenSessionOptions,
): Effect.Effect<AgentSession, unknown> {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const project = yield* host.project.current;
      let unlock: (() => void) | undefined;
      let hub: SessionHub | undefined;
      let client: SessionClient | undefined;

      const releaseOnAbort = () =>
        Effect.sync(() => {
          client?.dispose();
          client = undefined;
          hub?.dispose();
          hub = undefined;
          if (unlock !== undefined) {
            const release = unlock;
            unlock = undefined;
            release();
          }
        });

      return yield* Effect.gen(function* () {
        unlock = yield* restore(lockProjectEffect(project.root));

        const address = yield* restore(
          Effect.tryPromise({
            try: () => findSession(project.root),
            catch: (cause) => cause,
          }),
        );
        if (!address && options?.source === "session") {
          return yield* Effect.fail(new Error("[session] no live session for this project"));
        }
        if (address && options?.source !== "disk") {
          const liveClient = new SessionClient(openLocalSocket(address));
          client = liveClient;
          yield* restore(
            Effect.tryPromise({
              try: () => liveClient.ready(),
              catch: (cause) => cause,
            }),
          );
          const release = () => {
            unlock?.();
            unlock = undefined;
          };
          if (!options?.pinUntilClose) release();
          return {
            client: liveClient,
            live: true,
            close() {
              liveClient.dispose();
              release();
            },
          };
        }

        const buildServiceOption = yield* host.serviceOption(BuildServiceKey);
        const ownerOf: (file: string) => string | undefined =
          options?.ownerOf ??
          (Option.isSome(buildServiceOption)
            ? (file) => buildServiceOption.value.ownerOf(file)
            : () => undefined);

        const modules = Option.isSome(buildServiceOption)
          ? yield* restore(
              buildServiceOption.value.generateModules(
                options?.onRefused ?? (() => {}),
                "isolated",
              ),
            )
          : undefined;
        const authoring = yield* restore(
          Effect.tryPromise({
            try: () => loadAuthoring(project, modules),
            catch: (cause) => cause,
          }),
        );
        const documents = yield* restore(
          Effect.tryPromise({
            try: () =>
              ProjectDocuments.open(project, authoring, ownerOf, {
                source: "disk",
                readOnly: address !== null,
              }),
            catch: (cause) => cause,
          }),
        );
        const localHub = new SessionHub(
          documents,
          logFailure,
          scanAssets(project).map(({ path }) => path),
          () => projectInfoOf(project),
          options?.trustScripts ? project : undefined,
        );
        hub = localHub;
        const localClient = new SessionClient(openInProcess(localHub));
        client = localClient;
        yield* restore(
          Effect.tryPromise({
            try: () => localClient.ready(),
            catch: (cause) => cause,
          }),
        );
        const release = unlock;
        unlock = undefined;
        return {
          client: localClient,
          authoring,
          live: false,
          close() {
            localClient.dispose();
            localHub.dispose();
            release();
          },
        };
      }).pipe(Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : releaseOnAbort())));
    }),
  );
}
