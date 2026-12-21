import { createHash, randomBytes, randomUUID } from "node:crypto";
import { logger } from "@takten/log";
import { NoStoreMiddleware, readLimitedText } from "@takten/server";
import {
  casRevisionToken,
  decodePgNonNegSafeIntMs,
  PgInt8DecodeError,
  runMigrations,
  TaktenDbMeta,
} from "@takten/server/db";
import { bunSqlClientLayer, type BunSqlClientConfig } from "@takten/server/db/bun";
import { Clock, Effect, Layer, Redacted } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { SqlClient, type SqlError } from "effect/sql";

import {
  ConflictError,
  CurrentPlayer,
  InsufficientStorageError,
  SaveAuthorization,
  SaveServerApi,
  UnauthorizedError,
} from "./api";
import { saveServerMigrations } from "./migrations";

export interface SaveServerOptions {
  /**
   * Exchanges what the game sent for the player's id, e.g. the one-time code of the host app together with the app
   * secret. Returns `undefined` if it is not valid. Fails if the host cannot be reached.
   */
  readonly signIn: (code: string) => Effect.Effect<string | undefined, unknown>;
  /** Days until a player has to sign in again. Default 30. */
  readonly sessionDays?: number;
  readonly limits?: Partial<SaveLimits>;
  /** Milliseconds since 1970. Defaults to Effect `Clock.currentTimeMillis`. */
  readonly now?: () => number;
}

export interface CreateSaveServerOptions extends SaveServerOptions {
  /**
   * Database connection config for `@takten/server/db`'s `bunSqlClientLayer`.
   * Defaults to in-memory SQLite.
   */
  readonly db?: BunSqlClientConfig;
  /** Optional pre-built `SqlClient` + `TaktenDbMeta` layer (takes precedence over `db`). */
  readonly dbLayer?: Layer.Layer<SqlClient.SqlClient | TaktenDbMeta, SqlError.SqlError>;
}

export interface SaveLimits {
  /** Bytes of one save. Default 1 MB. */
  readonly saveBytes: number;
  /** Bytes of all saves of a player. Default 8 MB. */
  readonly playerBytes: number;
  /** Saves of a player, over all kinds. Default 200. */
  readonly saves: number;
}

const log = logger("save-server");

const DEFAULT_LIMITS: SaveLimits = { saveBytes: 1 << 20, playerBytes: 8 << 20, saves: 200 };
const MAX_CODE_BYTES = 4096;
const DAY = 86_400_000;

const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");

/** Injectively encodes `(player, kind, slot)` so `casRevisionToken` operates on a single collision-free `id`. */
const saveRowId = (player: string, kind: string, slot: string): string =>
  JSON.stringify([player, kind, slot]);

/**
 * Builds an Effect `HttpRouter` Layer serving `SaveServerApi` (`POST /login`, `GET /saves`, `GET /save`, `PUT /save`).
 * Runs `saveServerMigrations` via `@takten/server/db`'s `Migrator` during layer construction and requires
 * `SqlClient.SqlClient` and `TaktenDbMeta` (e.g. from `bunSqlClientLayer`).
 */
export function createSaveServerLayer(options: SaveServerOptions) {
  const { signIn, sessionDays = 30 } = options;
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const nowEffect = options.now ? Effect.sync(options.now) : Clock.currentTimeMillis;

  const MigrationLayer = Layer.effectDiscard(
    runMigrations(saveServerMigrations).pipe(
      Effect.tapError((err) =>
        Effect.sync(() => {
          log.error("save-server database migration failed", { operation: "migrate", err });
        }),
      ),
    ),
  );

  const AuthorizationLayer = Layer.effect(
    SaveAuthorization,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return SaveAuthorization.of({
        bearer: Effect.fn("SaveServer.authorize")(function* (httpEffect, { credential }) {
          const token = Redacted.value(credential);
          const now = yield* nowEffect;
          if (!token) {
            return yield* new UnauthorizedError({ error: "not signed in" });
          }
          const rows = yield* sql<{ readonly player: string }>`
            SELECT player
            FROM save_sessions
            WHERE token_hash = ${hashOf(token)} AND expires > ${now}
          `.pipe(
            Effect.tapError((err) =>
              Effect.sync(() => {
                log.error("save-server session lookup failed", { operation: "authorize", err });
              }),
            ),
            Effect.orDie,
          );
          const session = rows[0];
          if (!session) {
            return yield* new UnauthorizedError({ error: "not signed in" });
          }
          return yield* Effect.provideService(httpEffect, CurrentPlayer, session.player);
        }),
      });
    }),
  );

  const AuthHandlers = HttpApiBuilder.group(SaveServerApi, "auth", (handlers) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return handlers.handleRaw(
        "login",
        Effect.fn("SaveServer.login")(function* ({ request }) {
          const code = yield* readLimitedText(request, MAX_CODE_BYTES);
          const player = yield* signIn(code).pipe(
            Effect.tapError((err) =>
              Effect.sync(() => {
                log.error("save-server signIn callback failed", { operation: "login", err });
              }),
            ),
            Effect.orDie,
          );
          if (!player) {
            return yield* new UnauthorizedError({ error: "the code is not valid" });
          }
          const token = randomBytes(32).toString("base64url");
          const now = yield* nowEffect;
          // Only the hash: whoever reads the database cannot act as a player.
          const tokenHash = hashOf(token);
          const expires = now + sessionDays * DAY;
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql`DELETE FROM save_sessions WHERE expires <= ${now}`;
                yield* sql`
                  INSERT INTO save_sessions (token_hash, player, expires)
                  VALUES (${tokenHash}, ${player}, ${expires})
                `;
              }),
            )
            .pipe(
              Effect.tapError((err) =>
                Effect.sync(() => {
                  log.error("save-server login session insert failed", {
                    operation: "login",
                    player,
                    err,
                  });
                }),
              ),
              Effect.orDie,
            );
          return { player, token };
        }),
      );
    }),
  );

  const SavesHandlers = HttpApiBuilder.group(SaveServerApi, "saves", (handlers) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const meta = yield* TaktenDbMeta;
      return handlers
        .handle(
          "list",
          Effect.fn("SaveServer.list")(function* ({ query }) {
            const player = yield* CurrentPlayer;
            const rows = yield* sql<{ readonly slot: string }>`
              SELECT slot
              FROM saves
              WHERE player = ${player} AND kind = ${query.kind}
              ORDER BY slot ASC
            `.pipe(
              Effect.tapError((err) =>
                Effect.sync(() => {
                  log.error("save-server list query failed", {
                    operation: "list",
                    player,
                    kind: query.kind,
                    err,
                  });
                }),
              ),
              Effect.orDie,
            );
            return { slots: rows.map((row) => row.slot) };
          }),
        )
        .handle(
          "read",
          Effect.fn("SaveServer.read")(function* ({ query }) {
            const player = yield* CurrentPlayer;
            const id = saveRowId(player, query.kind, query.slot);
            const rows = yield* sql<{ readonly text: string; readonly revision: string }>`
              SELECT text, revision
              FROM saves
              WHERE id = ${id}
            `.pipe(
              Effect.tapError((err) =>
                Effect.sync(() => {
                  log.error("save-server read query failed", {
                    operation: "read",
                    player,
                    kind: query.kind,
                    slot: query.slot,
                    id,
                    err,
                  });
                }),
              ),
              Effect.orDie,
            );
            return { copy: rows[0] ?? null };
          }),
        )
        .handleRaw(
          "write",
          Effect.fn("SaveServer.write")(function* ({ query, request }) {
            const player = yield* CurrentPlayer;
            const text = yield* readLimitedText(request, limits.saveBytes);
            const id = saveRowId(player, query.kind, query.slot);
            const bytes = Buffer.byteLength(text);

            const txEffect = sql.withTransaction(
              Effect.gen(function* () {
                if (meta.dialect === "pg") {
                  yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${player}, 0))`;
                }

                const existing = yield* sql<{ readonly revision: string }>`
                  SELECT revision
                  FROM saves
                  WHERE id = ${id}
                `;
                const currentRevision = existing[0]?.revision;
                if (currentRevision !== query.expected) {
                  return yield* new ConflictError({
                    error: "the save was changed by someone else",
                  });
                }

                const measureRows = yield* sql<{
                  readonly count: unknown;
                  readonly bytes: unknown;
                }>`
                  SELECT COUNT(*) AS count, CAST(COALESCE(SUM(bytes), 0) AS BIGINT) AS bytes
                  FROM saves
                  WHERE player = ${player} AND id <> ${id}
                `;
                const measureRow = measureRows[0];
                const { count: otherCount, bytes: otherBytes } = yield* Effect.try({
                  try: () => ({
                    count: measureRow
                      ? decodePgNonNegSafeIntMs(measureRow.count, "saves.count")
                      : 0,
                    bytes: measureRow
                      ? decodePgNonNegSafeIntMs(measureRow.bytes, "saves.bytes")
                      : 0,
                  }),
                  catch: (err) =>
                    err instanceof PgInt8DecodeError
                      ? err
                      : new PgInt8DecodeError({
                          column: "saves.measure",
                          raw: String(err),
                          reason: "unexpected decode failure",
                        }),
                });
                if (otherCount >= limits.saves) {
                  return yield* new InsufficientStorageError({
                    error: `more than ${limits.saves} saves`,
                  });
                }
                if (otherBytes + bytes > limits.playerBytes) {
                  return yield* new InsufficientStorageError({
                    error: `more than ${limits.playerBytes} bytes of saves`,
                  });
                }

                // Never the same twice, also after the saves of a player were deleted.
                const nextRevision = randomUUID();
                if (query.expected === undefined) {
                  const inserted = yield* sql<{ readonly revision: string }>`
                    INSERT INTO saves (id, player, kind, slot, text, bytes, revision)
                    VALUES (${id}, ${player}, ${query.kind}, ${query.slot}, ${text}, ${bytes}, ${nextRevision})
                    ON CONFLICT DO NOTHING
                    RETURNING revision
                  `;
                  const row = inserted[0];
                  if (!row) {
                    return yield* new ConflictError({
                      error: "the save was changed by someone else",
                    });
                  }
                  return { revision: row.revision };
                }

                const { nextRevision: committedRevision } = yield* casRevisionToken({
                  table: "saves",
                  idColumn: "id",
                  id,
                  revisionColumn: "revision",
                  expectedRevision: query.expected,
                  nextRevision,
                  updates: { text, bytes },
                }).pipe(
                  Effect.provideService(SqlClient.SqlClient, sql),
                  Effect.catchTag("CasConflictError", () =>
                    Effect.fail(
                      new ConflictError({ error: "the save was changed by someone else" }),
                    ),
                  ),
                );
                return { revision: committedRevision };
              }),
            );

            return yield* txEffect.pipe(
              Effect.catch((err) => {
                if (err instanceof ConflictError || err instanceof InsufficientStorageError) {
                  return Effect.fail(err);
                }
                log.error("save-server write transaction failed", {
                  operation: "write",
                  player,
                  kind: query.kind,
                  slot: query.slot,
                  id,
                  expected: query.expected,
                  err,
                });
                return Effect.die(err);
              }),
            );
          }),
        );
    }),
  ).pipe(Layer.provide(AuthorizationLayer));

  return Layer.mergeAll(
    NoStoreMiddleware,
    MigrationLayer,
    HttpApiBuilder.layer(SaveServerApi).pipe(
      Layer.provide([AuthHandlers, SavesHandlers]),
      Layer.provide(AuthorizationLayer),
    ),
  );
}

/**
 * Answers what `@takten/save-server/client` asks: `POST …/login`, `GET …/saves`, `GET …/save` and `PUT …/save`, below
 * any path. The text of a save is stored as it is.
 */
export function createSaveServer(options: CreateSaveServerOptions): ((
  request: Request,
) => Promise<Response>) & {
  readonly dispose: () => Promise<void>;
  readonly ready: () => Promise<void>;
} {
  const dbLayer = options.dbLayer ?? bunSqlClientLayer(options.db ?? { dialect: "sqlite" });
  const { handler, dispose, ready } = HttpRouter.toWebHandler(
    createSaveServerLayer(options).pipe(
      Layer.provide(dbLayer),
      Layer.provide(HttpServer.layerServices),
    ),
    { disableLogger: true },
  );
  const fetch = (request: Request): Promise<Response> => {
    const parsed = new URL(request.url);
    const leaf = parsed.pathname.slice(parsed.pathname.lastIndexOf("/"));
    if (parsed.pathname === leaf) return handler(request);
    parsed.pathname = leaf;
    const hasBody = request.body !== null && request.method !== "GET" && request.method !== "HEAD";
    const forwarded = new Request(parsed.toString(), {
      method: request.method,
      headers: request.headers,
      signal: request.signal,
      ...(hasBody ? { body: request.body } : {}),
    });
    return handler(forwarded);
  };
  return Object.assign(fetch, { dispose, ready });
}
