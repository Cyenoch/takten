import { realpathSync } from "node:fs";
import { mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { sha256Hex, type ToolHost } from "@takten/tools-host";
import { LoopbackUrl, loopbackOrigin } from "@takten/session/loopback";
import {
  authorizeRoomDevAction,
  ROOM_DEV_ROUTE_BASE,
  ROOM_DEV_OBSERVER_HEADER,
  sanitizeRoomDevReason,
  RoomDevStatusSchema,
  startDevServer,
  type RoomDevController,
  type RoomDevRole,
} from "@takten/build";
import { logger } from "@takten/log";
import { Effect, Schema } from "effect";

import { openSnapshot, snapshotFields, sourceHelp } from "../snapshot";
import { MAX_OPEN, ScopedRuns } from "./openRuns";
import { defineTool, structured, type McpTool } from "./server";

const IDLE_MS = 10 * 60_000;
const log = logger("mcp");

interface ActiveRoomDevRun {
  readonly url: string;
  readonly controller: RoomDevController;
  readonly projectRealRoot: string;
}

// Only the local host can opt a stdio session into read-only access. Keep discovery
// outside project files so snapshots and editable project content cannot supply a grant.
const recordDir = join(homedir(), ".config", "takten", "room-observers");
const recordPath = (root: string, run: string) =>
  join(recordDir, sha256Hex(root + "\0" + run) + ".json");
const recordSchema = Schema.fromJsonString(
  Schema.Struct({ origin: LoopbackUrl, token: Schema.NonEmptyString, project: Schema.String }),
);
const missing = () => new Error("[room_dev] unknown, closed or expired room handle");
const observe = Effect.fn("Mcp.observeRoom")(function* (root: string, run: string) {
  return yield* Effect.tryPromise({
    try: async (signal) => {
      const record = Schema.decodeUnknownSync(recordSchema)(
        await readFile(recordPath(root, run), "utf8"),
      );
      if (record.project !== sha256Hex(root)) throw missing();
      const response = await fetch(
        loopbackOrigin(record.origin) + ROOM_DEV_ROUTE_BASE + "/status",
        {
          headers: { [ROOM_DEV_OBSERVER_HEADER]: record.token },
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
        },
      );
      if (!response.ok) throw missing();
      const status = Schema.decodeUnknownSync(RoomDevStatusSchema)(await response.json());
      if (status.run !== run) throw missing();
      return structured(status);
    },
    catch: missing,
  });
});

const runHandleSchema = Schema.NonEmptyString.check(Schema.isMaxLength(128)).annotate({
  description: "Scoped handle returned by room_dev_start",
});

const roomDevStartInputSchema = Schema.Struct({
  roomPeers: Schema.Literal(2).annotate({
    description: "Number of local Web peers to launch against the project backend (must be 2)",
  }),
  ...snapshotFields,
  noServices: Schema.optionalKey(
    Schema.Boolean.annotate({ description: "Skip starting local Docker services" }),
  ),
  approveServices: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Approve starting local Docker services for this project",
    }),
  ),
});

const roomDevStartOutputSchema = Schema.Struct({
  ...RoomDevStatusSchema.fields,
  url: Schema.NonEmptyString,
});

const roomDevCloseOutputSchema = Schema.Struct({
  run: Schema.NonEmptyString,
  closed: Schema.Boolean,
});

export interface RoomToolsOptions {
  readonly idleMs?: number;
  readonly role?: RoomDevRole;
  readonly env?: NodeJS.ProcessEnv;
}

export interface RoomToolsHandle {
  readonly tools: readonly McpTool[];
  readonly limits: { readonly idleMs: number; readonly handles: number };
  readonly close: () => Effect.Effect<void, unknown>;
}

/**
 * Bounded MCP tools for launching, observing, and closing a paired local room playtest
 * (`room_dev_start`, `room_dev_status`, `room_dev_close`), owned by `ScopedRuns`.
 */
export function roomTools(host: ToolHost, options: RoomToolsOptions = {}): RoomToolsHandle {
  const idleMs = options.idleMs ?? IDLE_MS;
  const role: RoomDevRole = options.role ?? "controller";
  const ownerId = `room-dev-${crypto.randomUUID()}`;
  const runs = new ScopedRuns<ActiveRoomDevRun>(
    idleMs,
    ownerId,
    () => "[room_dev] unknown, closed or expired room handle",
  );
  const limits = { idleMs, handles: MAX_OPEN };

  const currentProjectRealRoot = Effect.gen(function* () {
    const project = yield* host.project.current;
    return yield* Effect.try({ try: () => realpathSync(project.root), catch: missing });
  });

  const startTool: McpTool = {
    ...defineTool(
      "room_dev_start",
      `Start a paired two-player local room dev server on a pinned project snapshot and return its scoped handle, loopback URL, and bounded peer status. ${sourceHelp} Limits: ${JSON.stringify(limits)}.`,
      roomDevStartInputSchema,
      ({ roomPeers, source, expectedRevision, noServices = false, approveServices = false }) =>
        Effect.gen(function* () {
          if (role === "observer") {
            return yield* Effect.fail(
              new Error("[room_dev] read-only observer cannot start a paired room run"),
            );
          }
          const projectRealRoot = yield* currentProjectRealRoot;

          const name = yield* runs.start((run) =>
            Effect.gen(function* () {
              const view = yield* openSnapshot(host, {
                ...(source !== undefined ? { source } : {}),
                ...(expectedRevision !== undefined ? { expectedRevision } : {}),
              });
              const server = yield* startDevServer(view.host, {
                port: 0,
                serviceRoot: projectRealRoot,
                hostname: "127.0.0.1",
                watchEngine: false,
                noServices,
                approveServices,
                roomPeers,
                roomDevMeta: {
                  run,
                  source: view.receipt.source,
                  revision: view.receipt.revision,
                },
                ...(options.env !== undefined ? { env: options.env } : {}),
                onError: (error) => {
                  log.warn("Paired room dev server reported error: {error}", {
                    error: sanitizeRoomDevReason(
                      error instanceof Error ? error.message : String(error),
                    ),
                  });
                },
              });
              const controller = server.roomDev;
              if (controller === undefined) {
                return yield* Effect.fail(
                  new Error("[room_dev] paired room controller was not initialized"),
                );
              }
              const file = recordPath(projectRealRoot, run);
              yield* Effect.acquireRelease(
                Effect.tryPromise({
                  try: async () => {
                    await mkdir(recordDir, { recursive: true, mode: 0o700 });
                    await writeFile(
                      file,
                      JSON.stringify({
                        origin: controller.origin,
                        token: controller.observerToken,
                        project: sha256Hex(projectRealRoot),
                      }),
                      { mode: 0o600, flag: "wx" },
                    );
                  },
                  catch: () => new Error("[room_dev] could not publish observer access"),
                }),
                () => Effect.promise(() => rm(file, { force: true })),
              );
              return { controller, url: server.url, projectRealRoot };
            }),
          );
          const active = yield* runs.get(name);
          return structured({ ...active.controller.status(), url: active.url });
        }),
      roomDevStartOutputSchema,
    ),
    cancellable: true,
  };

  const statusTool: McpTool = {
    ...defineTool(
      "room_dev_status",
      "Read bounded, redacted status for an active paired local room run (selected revision, generation, peer labels, phase, committed seat, room, and protocol).",
      Schema.Struct({ run: runHandleSchema }),
      ({ run: name }) =>
        Effect.gen(function* () {
          const projectRealRoot = yield* currentProjectRealRoot;
          if (role === "observer") return yield* observe(projectRealRoot, name);
          const active = yield* runs.get(name);
          if (active.projectRealRoot !== projectRealRoot) return yield* Effect.fail(missing());
          return structured(active.controller.status());
        }),
      RoomDevStatusSchema,
    ),
    cancellable: true,
  };

  const closeTool: McpTool = defineTool(
    "room_dev_close",
    "Close an owned paired local room run and release its backend child, proxy bridges, routes, listener, and pinned snapshot.",
    Schema.Struct({ run: runHandleSchema }),
    ({ run: name }) =>
      Effect.gen(function* () {
        const auth = authorizeRoomDevAction(role, "close");
        if (!auth.allowed) {
          return yield* Effect.fail(new Error(`[room_dev] ${auth.reason}`));
        }
        const projectRealRoot = yield* currentProjectRealRoot;
        if (!name.startsWith(`${ownerId}-`)) {
          return yield* Effect.fail(new Error("[room_dev] foreign or unauthorized room handle"));
        }
        const active = yield* runs.get(name);
        if (active.projectRealRoot !== projectRealRoot) {
          return yield* Effect.fail(new Error("[room_dev] foreign or unauthorized room handle"));
        }
        yield* runs.close(name);
        return structured({ run: name, closed: true });
      }),
    roomDevCloseOutputSchema,
  );

  return {
    tools: [startTool, statusTool, closeTool],
    limits,
    close: () => runs.closeAll(),
  };
}
