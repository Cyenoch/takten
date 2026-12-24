# `@takten/server`

Standalone authoritative game server and bundled Effect `HttpApi` server for Takten fullstack games.

## Entry Points

- `@takten/server` — Authoritative room simulation host and `createBundledServer`.
- `@takten/server/admin` — Opt-in operator routes, project group integration, role resolution and migrations for roles and credits.
- `@takten/server/auth`, `@takten/server/cache`, `@takten/server/db`, `@takten/server/redis`, `@takten/server/rpc`, `@takten/server/split`, `@takten/server/storage`, `@takten/server/testing` — Server subsystems and test helpers.

## Run a bundled room process

Use `runRoomServer` in a scoped Bun entry. For ordinary rollback rooms, yield `roomListenerConfig()` for the validated listener and redacted ticket key, then supply the room builder and API layer. The runner owns the startup hook, listener, development IPC and both stop signals. Custom hosts can use `createBundledServer` and await `drain()` or `stopped` to observe cleanup and settlement errors.

For a prepared game, yield `regionalConfig(roomManifest)`. Set `REGION`, `API_ORIGIN` and `ROOM_ORIGIN` to a compiled region and its exact HTTPS and WSS origins. Set `CLIENT_ORIGIN` to the allowed HTTPS Web application. Supply independent high-entropy `TICKET_SECRET` and `ACCESS_TOKEN_SECRET` values of at least 32 bytes, an `ACCESS_KEY_ID`, and either `ALLOW_GUEST=true` or complete provider credentials. Keep all credentials in the process environment. Provide Effect's environment ConfigProvider with `preserveEmptyStrings: true` at the entry.

Run migrations in `startup` using the same scoped database as the session authority, result handler and settlement callback. Build `matchDirectoryLayer(manager, options)` from the manager supplied to `directory`. Use the compiled API prefix for `roomApiLayer` and the WS prefix for both the listener and directory. The directory reserves through the manager's seat ledger. Once the minimum number of authorized players are ready, the owner freezes the roster. A full host can still return 200 on `/readyz`. Private maintenance, shutdown and unhealthy storage make readiness return 503. Liveness uses `/healthz`.

## Scene-backed rooms

Use `createRoomManager`, `roomManagerLayer` or the `rooms` option of `createBundledServer`. Supply `buildApp` for code-only rollback or replication. For an authored replication game, supply `mode: "replication"`, a redacted `ticketSecret`, `headless`, `prepareApp` and `bindRoom`.

1. Call `warmServerInputs` before accepting work. Map each logical name to `{ kind: "file", path }` or `{ kind: "wasm", path }`, using a static file import for `path`. Add `sha256` for a separately pinned solver. The server verifies the emitted bytes against the build, compiles WASM once and copies file bytes on read. Pass the result in `headless`. Each reservation gets a fresh Platform, storage, manual clock and Scope.
2. In `prepareApp({ roomId, seed, stepRate, platform })`, yield `createGameApp` from `@takten/build/runtime` with the compiled documents, names, navigation and launch selection. Forward the seed and rate, turn off deterministic and rollback requirements, register `replicationPlugin` and return the resulting `app` at step zero. The Effect environment provides the same Platform as the argument.
3. In `bindRoom(room)`, use `room.host.share` and register subscriptions with `Effect.acquireRelease`. The private room is still creating. Return a `RoomLoadFailure` with its room ID, stage and a safe logical input name and build revision for expected failures. Keep paths and secrets out of diagnostics.
4. Successful binding publishes a waiting room. Start it with `startRoom` or the player threshold. The manager drives its clock. Cancellation and drain interrupt outstanding setup and wait for scoped cleanup. On close, subscriptions release before the host, transport and App.

## Authenticated replication seats

The server consumes a bound single-use ticket on WebSocket upgrade. A claim holds its player seat or spectator place for at most five seconds, subject to earlier ticket, group and grace deadlines. A matching protocol 5 Hello commits the authenticated role, seat and connection generation together. Failed replacements leave the previous controller in place. The manager owns the grace clock and the host retains the actor until release.

Choose a `RoomStartPolicy` in `createRoom`. The default `start: "open"` allows late entry and supports `autoStartAtPlayers` after Hello. Replication rooms can instead require a frozen roster.

```ts
const room =
  yield * rooms.createRoom({ ownerId, maxPlayers: 8, start: "ready", minimumPlayers: 2 });
const { seats } = room;
yield *
  Effect.acquireRelease(
    Effect.sync(() => seats.onControlChange(queueChange)),
    (off) => Effect.sync(off),
  );
// After the players confirm their loaded content, the owner decides when to start.
yield * rooms.startRoom(room.roomId, ownerId);
const roster = seats.roster();
```

Choose an integer minimum from 1 through the remote player capacity (1–63). Ordinary clients call `session.ready()` after loading. Predicted clients send the registered content version on binding. Disconnect and replacement clear readiness. Only the owner can freeze the connected, authorized, ready players. The immutable roster lists occupied seats and vacancies in ascending order, excluding host zero. Freezing retires all pending claims, unused grants and unselected peers. Issue a fresh ticket for the same principal to recover its frozen seat strictly before the grace deadline, including during drain.

`onControlChange` reports joined, replaced, lost, resumed and released seats. Use the server-only player ID for authorization and the seat for simulation. Record control changes at the next step in seat order. Assign vacancies and released actors through game rules. Prediction uses a fresh generation, a complete placed baseline, its acknowledgement and an explicit first tick before accepting commands.

### Group reservations

Set `allocation: { region, build, compatibility }` on a ready room to require reservations. The trusted queue resolves the revision and authorized identities from authenticated sessions. Call `rooms.reserveGroup({ requestId, revision, members, region, build, compatibility })` on the server. A matching room reserves all distinct members together for 30 seconds. Identical retries return the original room and deadline. Each authenticated principal redeems its own `rooms.issueJoinTicket({ roomId, requestId, playerId })`. Derive `playerId` from that session. Keep membership and ticket issuance server-side.

Cancel a failed preparation with `rooms.cancelGroup(requestId, revision)`. A pre-start loss or expiry releases that group. The directory sets `retainOnDisconnect` on individual match requests so a player who has completed Hello can retry while waiting for the roster to freeze. The original reservation and seat grace deadlines still apply. Freezing selects complete groups only. Recovery after freeze uses an individual ticket with the room and player ID.

## Managed replication timing

The manager owns the sole App stepper for both replication construction paths. Supply a positive integral step rate and forward it to the App. At 60 Hz with `worldOptions.rate` set to 30, every second committed tick crosses a snapshot boundary. Each manual frame runs up to three due steps. Excess work carries over to a later turn. Waiting and explicitly paused rooms still service links. A running room keeps its deadlines through drain. Rollback sessions own their own stepper and Worker rooms use their platform driver.

Use `app.onAfterStep` to produce results with `room.host.send`. The host stages these messages until the step returns, flushes them in order and sends at most one latest state per frame. Record history with `app.onAfterStep(fn, { committed: true })`. Call `room.finishMatch()` at the terminal boundary to prevent another step. A failed simulation closes with `simulation_error` and skips the persistence snapshot.

`room.timing` reports committed ticks, effective Hz, last deadline error and step cost in milliseconds, overruns and current and peak debt in whole steps (bigint). `room.host.snapshotStats` counts published frames, skipped boundaries and congested peers and reports the latest send interval. Six overdue steps block new rooms until recovery. A full second at that level starts an `overload` drain.

## Typed server queries with Drizzle

Install the optional peer in the game project with `bun add drizzle-orm@1.0.0-rc.6 --exact`. Keep tables and queries under `src/server/`. Use the same Drizzle version for schema declarations and the server adapter. The ordinary SQL, API and game runtime entry points work without this peer.

| Host               | Provide once                                                            | Acquire inside the store layer                                                    |
| ------------------ | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Bun SQLite         | `bunSqlClientLayer({ dialect: "sqlite" })` from `@takten/server/db/bun` | `yield* drizzleSqlite({ relations })` from `@takten/server/db/drizzle/sqlite`     |
| Cloudflare Workers | `d1SqlClientLayer(env.DB)` from `@takten/server/cloudflare`             | The same SQLite factory and schema                                                |
| Bun PostgreSQL     | `bunSqlClientLayer({ dialect: "pg", url })`                             | `yield* drizzlePostgres({ relations })` from `@takten/server/db/drizzle/postgres` |

Takten supplies the connection, transaction scope and cancellation through Effect SQL. Drizzle supplies the query builders, result mappers and driver codecs. Its standalone Effect drivers require their own driver services. Opening another pool would split the transaction. Both factories take optional `relations`, `codecs` and an Effect logger. A mismatched client fails acquisition with `SqlError`.

### Define the schema and query it

For a new project, put this schema in `src/server/schema.ts`. Match the existing names, nullability, keys and storage modes when adopting a database. Use `pgTable` and PostgreSQL columns for a PostgreSQL schema.

```ts
import { defineRelations } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const players = sqliteTable("players", {
  id: integer().primaryKey(),
  name: text().notNull(),
  active: integer({ mode: "boolean" }).notNull(),
});
export const saves = sqliteTable("saves", {
  playerId: integer("player_id").notNull(),
  slot: text().notNull(),
});
export const relations = defineRelations({ players, saves }, (r) => ({
  players: { saves: r.many.saves({ from: r.players.id, to: r.saves.playerId }) },
}));
```

After migrations, construct the store once inside the SQL layer's scope. A query is an Effect. Use `yield*`, including for joins, returning writes and prepared executions.

```ts
import { drizzleSqlite } from "@takten/server/db/drizzle/sqlite";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { players, relations } from "./schema";

export const makePlayers = Effect.gen(function* () {
  const db = yield* drizzleSqlite({ relations });
  const lookup = db
    .select({ name: players.name })
    .from(players)
    .where(eq(players.id, sql.placeholder("id")))
    .prepare();

  return {
    name: (id: number) => lookup.execute({ id }),
    profile: (id: number) =>
      db.query.players.findFirst({
        where: { id },
        columns: { name: true, active: true },
        with: { saves: { columns: { slot: true } } },
      }),
  };
});
```

Use `typeof players.$inferSelect` and `typeof players.$inferInsert` for complete rows. Let projections infer their own results. At a server input boundary, `createInsertSchema(players)` from `drizzle-orm/effect-schema` works with `Schema.decodeUnknownEffect`. Keep authentication, field allowlists and portable HTTP/RPC schemas separate from database records. Bind values through builders or tagged SQL. Reserve raw SQL for trusted syntax and specialized operations such as existing compare-and-swap statements.

SQLite integers decode to numbers in ordinary integer columns. Drizzle requires Bun SQLite's default `bigint: true` and fails acquisition with `SqlError` if integer reads lose precision. Use `numeric({ mode: "bigint" })` for exact 64-bit integers on Bun SQLite, or `bigint({ mode: "bigint" })` on PostgreSQL. Store exact values beyond the safe integer range as decimal **text** on D1. Use explicit text or JSON-safe strings for large values on the wire.

### Transactions, errors and D1 batches

On Bun, `db.transaction` and `SqlClient.withTransaction` share the current transaction. Nesting uses savepoints. Keep work in the calling fiber, return failures to trigger rollback and use `return yield* tx.rollback()` to abort explicitly.

```ts
import { drizzlePostgres } from "@takten/server/db/drizzle/postgres";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { players } from "./schema.pg";

export const register = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const db = yield* drizzlePostgres();
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [player] = yield* tx.insert(players).values({ name, active: true }).returning();
        if (!player) return yield* tx.rollback();
        yield* sql`INSERT INTO saves (player_id, slot) VALUES (${player.id}, ${"main"})`;
        return player;
      }),
    );
  });
```

Query execution failures carry `EffectDrizzleQueryError`. Both entry points export `drizzleSqlError` for `Effect.mapError(drizzleSqlError)` on individual queries when the store contract uses `SqlError`. Transaction control can itself fail with `SqlError`. Bound parameters are omitted from the Drizzle error's params field. A custom logger receives values, so restrict its output to safe fields. Keep codec and programming defects visible. Interruption propagates through Effect SQL. Cancellation of work already submitted to a remote database depends on the driver.

Bun SQLite and PostgreSQL execute multi-statement batches atomically on the current connection. Inside an existing transaction, each batch uses a savepoint. To recover from a statement failure and continue, wrap the fallible operation in a nested transaction and handle the failure outside that savepoint. Catching it inside the aborted transaction leaves PostgreSQL unable to commit. Takten reports the rollback as a `SqlError` and discards `afterCommit` callbacks.

For partial profile changes, pass only supplied fields to Drizzle `.set()` or Effect SQL `sql.update()`. Use one `UPDATE ... RETURNING` statement. Omit unchanged fields and bind `null` to clear a nullable field. Engine queries use physical names even when applications configure name transforms.

D1 rejects interactive Drizzle transactions before the callback runs. Use a single conditional statement for dependent updates. For a fixed set of operations, import `d1Batch` from the SQLite entry point and run it under the same D1 layer.

```ts
yield *
  d1Batch([
    db.insert(players).values({ id, name, active: true }),
    db.insert(saves).values({ playerId: id, slot: "main" }),
  ]);
```

The optional second argument binds named placeholders across the batch. Each result contains raw rows keyed by database column names. Use separate typed selects for mapped results or duplicate join column names. A failed statement rolls back the entire D1 batch. Local serialization with `sql.withTransaction` on D1 cannot roll back earlier statements.

### Publishing objects and business records

Pass `insertBusinessPointer: { table: "posters", values: { id, player_id: playerId, object_key: id } }` to `putStream` or `commitUploadWithBusinessPointerInTx`. Use trusted physical table and column names and bind the row values. The server claims a verification lease, checks the immutable bytes and publishes the object and row together. A rejected or skipped insert preserves the previous object. On D1, the business row is inserted first. Use a deferred foreign key if it references the new logical object.

After checking ownership, call ``deleteLogicalObject(id, { table: "posters", where: sql`object_key = ${id} AND player_id = ${playerId}` })`` to remove the pointer alongside the tombstone. On Bun SQLite and PostgreSQL, `updateBusinessPointer` can run arbitrary Effect SQL within the publishing transaction. D1 rejects this callback before claiming the attempt. Match a unique business row. A skipped delete returns `false` and leaves the object active.

Use a dedicated `objects/` prefix per database. Cleanup removes expired uploads and unindexed objects after the grace period. Failed multipart aborts retain their upload ID for the next sweep. Run `startStorageSweepersScoped()` in the Bun server scope or run `runMultipartSweepOnce` and `runObjectOrphanSweepOnce` in a Worker [scheduled handler](https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/) with a Cron Trigger. For a scheduled Worker, set `singlePage: true` on both passes and persist the object scan’s `nextStartAfter` as the next invocation’s `startAfter`. Clear the cursor at the end of the prefix. Size the pages for the [D1 invocation budget](https://developers.cloudflare.com/d1/platform/limits/).

### Leases and editor checkpoints

A pending idempotency lease belongs to one execution. Completion after its deadline or after signed-key retention expires fails with `IdempotencyLeaseLostError`. Keep external effects independently idempotent. Permanent keys retain their archival tombstones.

Capture and restore editor checkpoints between SQLite transactions. Both operations fail while a transaction is open. For portable write results, use `.returning()`. The editor snapshot driver exposes the SQLite change count and last inserted row ID on plain writes. Driver-specific command tags vary by runtime.

### Generate and apply migrations

Takten owns the ordered SQL history and checksums. Build and runtime share the scanner and checksum algorithm. Each dialect branch must contain executable statements. Leave transaction control and isolation settings to the migrator. Concurrent D1 starters accept a competing migration only after verifying the complete ordered history. Drizzle Kit can generate candidate SQL offline. Install it locally so the CLI resolves the project's ORM.

```sh
bun add --dev drizzle-kit@1.0.0-rc.6 --exact
bun run drizzle-kit generate --dialect sqlite --schema ./src/server/schema.ts --out ./db/kit/sqlite --name saves
bun run drizzle-kit generate --dialect postgresql --schema ./src/server/schema.pg.ts --out ./db/kit/pg --name saves
```

1. Run the commands for the dialects you maintain. Keep Kit snapshots and generated directories outside `db/migrations`. For existing tables establish a matching baseline snapshot first and discard the initial create statements for tables already deployed.
2. Review each generated `migration.sql`, including defaults, constraints and destructive operations. Copy the approved statements into the next contiguous version. Use `0001_saves.sql` for portable SQL or a matched `0001_saves.sqlite.sql` and `0001_saves.pg.sql` pair. Keep transaction control with Takten. Preserve every applied file and its order, including subsystem migrations.
3. Run `bun run takten types` in a project with a configured server and a local Takten CLI. Import `migrations` from `@project/migrations.gen` and call `yield* runMigrations(composeMigrations(...migrations))` from `@takten/server/db` before serving requests. Include any existing subsystem migrations in their original positions. Use Takten alone to apply changes. Kit push, Kit migrate and a second migration journal can diverge from the checksummed history.
4. Verify both a fresh database and an upgrade from the previous version on each target. The server build bundles the reviewed migrations. Deploy schema changes compatible with running servers and use a new forward migration for corrections.

See the [Drizzle release notes](https://github.com/drizzle-team/drizzle-orm/releases/tag/v1.0.0-rc.6), [Kit generation guide](https://orm.drizzle.team/docs/drizzle-kit-generate) and [D1 batch contract](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch).

## Mount an operator API

Route `/api/admin/*` from the dedicated console origin to your server. Validate the intended host at ingress and serve the game and user content on separate origins. Keep the demo host and its fixture sessions local to development. Production uses the project's own operator sign-in, expiry and revocation checks.

Use `ReadOnlyAdminApi` from `@takten/api-client/admin` for the browser contract when the server supplies session discovery and player lookup. In the server's scoped startup effect, merge the management layer with the game's existing HTTP layer.

```ts
import { createBundledServer } from "@takten/server";
import { type AdminOptions, makeAdminLayer } from "@takten/server/admin";
import { Effect, Layer } from "effect";

const options = {
  target: "arena/production/east",
  origin: "https://support.example.com",
  resolveOperator: (request) => operatorSessions.verify(request.cookies.admin_session),
  authorizePlayer: (operator, permission, id) => policy.allows(operator, permission, id),
  getPlayer: (id) =>
    profiles.get(id).pipe(Effect.map((row) => row && { id: row.id, name: row.displayName })),
} satisfies AdminOptions;

const apiLayer = Layer.merge(gameRoutes, makeAdminLayer(options));
const server = yield * createBundledServer({ rooms, rpcServer, staticDir, apiLayer });
```

The host supplies the session store, policy and profile lookup in this example. Verify a separate short-lived operator cookie with `Secure`, `HttpOnly` and `SameSite=Strict`. Return `Effect.succeed(undefined)` for an expired, unknown or player session. A valid session supplies `{ operatorId, target, permissions, context }`. Bind the opaque context to the session, target and current grant revision. Rotate it on changes. Keep the credential in the cookie and the context in memory. The resolver runs on every operation. Each permission covers the entire mounted target unless `authorizePlayer` narrows it to specific players.

| Route under `/api/admin`                                          | Required grants                                                |
| ----------------------------------------------------------------- | -------------------------------------------------------------- |
| `GET /session`                                                    | Verified operator for this target                              |
| `GET /players/:playerId`                                          | `players.read`                                                 |
| `GET /players/:playerId/wallet`, `GET /players/:playerId/entries` | `wallet.read`                                                  |
| `POST /players/:playerId/credits`                                 | `credits.issue`, `players.read`, `wallet.read`, `credits.read` |
| `GET /credits/:ticket`                                            | `credits.read` on the recorded player                          |
| `GET /players/:playerId/credits`                                  | `audit.read`                                                   |
| `GET /roles`, `POST /roles`, `PUT /roles/:roleId`                 | Built-in `admin` with `roles.manage`                           |

Discover the session with `GET /api/admin/session`. The Web SDK sends its context as `X-Admin-Context` on subsequent calls. Writes require the exact configured `Origin`. Endpoints with a request body require `application/json`. Missing identity returns 401, denied access returns 403 and an outdated or missing context returns 409 `StaleContext`. Discard protected state and reconnect after any of these responses. Admin responses use `Cache-Control: no-store`. Route failures log the operation, target, verified operator ID when available and HTTP status.

### Add a project operation

In the shared contract, declare a group with full paths under `/api/admin/`, apply `.middleware(AdminAuth)` after adding its endpoints and export `ReadOnlyAdminApi.add(SavesGroup)`. For player data, use a `:playerId` path parameter with `Player.fields.id`. This lets the middleware check the exact player before the handler runs. Give each endpoint an explicit permission and implement only the fields declared by its success schema.

```ts
import { makeAdminGroupLayer } from "@takten/server/admin";

const saves = makeAdminGroupLayer(options, SavesGroup, { list: "saves.read" }, (handlers) =>
  handlers.handle("list", ({ params }) => listSaveMetadata(params.playerId)),
);
const apiLayer = Layer.mergeAll(gameRoutes, makeAdminLayer(options), saves);
```

For resources resolved inside a handler, read `yield* CurrentOperator` from `@takten/api-client/admin` and check access to the resolved resource before returning data. Use the same validated ID for authorization and storage. Return declared errors for missing records and map storage failures to `ServiceUnavailable`.

## Use the built-in roles

The optional role service uses SQLite or PostgreSQL. Run `runMigrations([adminRoleMigration])` on a new roles-only database. To add roles to a game, append the migration to its complete ordered list. Use the same SQL client for the resolver and routes. Select `ReadOnlyAdminApi.add(RolesGroup)` or `AdminApi.add(RolesGroup)` in the [client contract](../api-client/README.md#manage-roles).

```ts
import {
  type AdminOptions,
  adminRoleMigration,
  makeAdminLayer,
  makeAdminRolesLayer,
  resolveAdminRole,
} from "@takten/server/admin";
import { composeMigrations, runMigrations } from "@takten/server/db";
import { Effect, Layer } from "effect";
import type { SqlClient } from "effect/sql";

yield *
  runMigrations(composeMigrations(existingMigrations, adminRoleMigration)).pipe(
    Effect.provideContext(database),
  );
const withRoles = {
  ...options,
  resolveOperator(request) {
    return operatorSessions
      .verifyAssignment(request.cookies.admin_session, options.target)
      .pipe(
        Effect.flatMap((assignment) =>
          assignment ? resolveAdminRole(assignment) : Effect.succeed(undefined),
        ),
      );
  },
} satisfies AdminOptions<SqlClient.SqlClient>;
const admin = Layer.merge(makeAdminLayer(withRoles), makeAdminRolesLayer(withRoles)).pipe(
  Layer.provide(Layer.succeedContext(database)),
);
```

In this example the host's `verifyAssignment` checks the login and looks up one `{ operatorId, target, context, roleId }` per request. Supply a session-specific, opaque binding as `context` and rotate it on login or changes to the host policy. Keep credentials and assignments server-side. Bind a custom role by the ID returned when creating it. `resolveAdminRole` returns `undefined` for an unknown assignment. A resolved session includes `roleId`, `roleName`, the current permissions and a context bound to the operator, target, host binding, role ID and version. Editing a role invalidates prior contexts on the next protected request.

The immutable `viewer` can read players, wallets, receipts and audit history. `support` can also issue credits. Only `admin` can manage roles. Custom roles may include any subset of the five assignable permissions that meets all prerequisites. Every read beyond `players.read` requires it. Issuing credits also requires `wallet.read` and `credits.read`. The host manages operator accounts and assignments. Projects using external grants can supply their existing `resolveOperator` directly to `makeAdminLayer` and omit the role layer and migration.

Names use Unicode NFKC normalization, trimmed and collapsed spaces and a limit of 80 UTF-16 code units. Names must be visible and unique within the target after lowercasing. The built-in names and `Administrator` are reserved, including spacing and case variants. An invalid name, duplicate or unassignable permission, missing prerequisite, invalid version or attempt to edit a built-in role returns 422 `InvalidRole`. Missing roles return 404 `RoleNotFound`. Duplicate names and stale edit versions return 409 `RoleConflict` with code `name` or `version`. A successful edit increments the numeric version atomically.

Run `bun test ./packages/server/src/admin/roles.test.ts` for SQLite coverage. The optional PostgreSQL test uses the same disposable database setup as the credit tests below.

## Admin credit database

Use the same Bun SQLite or PostgreSQL client for the game wallet and support credits. Map each authorized player to an account scoped to that deployment and realm. Configure a separate funding account, its currency and the maximum whole-unit credit. Reserve the `takten:admin.credit:` ledger key prefix for the admin service.

Import `adminCreditMigration` from `@takten/server/admin` and the ledger and migration helpers from `@takten/server/db`. For a new database, run `runMigrations(composeMigrations(ledgerMigration, adminCreditMigration))`. For an existing game, keep the full ordered migration list, including `ledgerMigration`, and append the receipt migration with `composeMigrations(existingMigrations, adminCreditMigration)`. Run it before mounting credits.

Keep existing currency strings exactly as stored. The ledger treats `" gold "` and `"gold"` as distinct currencies. You can reopen existing accounts and transfer between accounts with the same exact currency. New accounts and support credits require a currency without leading or trailing whitespace. History and replays preserve old transaction IDs, including the empty string. For new transfers, omit `txId` or supply a nonblank ID.

Use the full `AdminApi` browser contract and provide the same scoped SQL services used by the game. For example, given a context from `yield* Layer.build(bunSqlClientLayer(config))` and provisioned accounts, mount the following layer.

```ts
const admin = makeAdminLayer({
  ...options,
  wallet: {
    accountId: (id) => options.target + "/player/" + id,
    fundingAccountId: options.target + "/support",
    currency: "gold",
    maxAmount: 100_000n,
  },
}).pipe(Layer.provide(Layer.succeedContext(database)));
```

Startup checks interactive transaction support, the migrated tables and the funding account currency before listening. Keep player IDs, amounts, balances and versions as strings on the wire. Use the page's `nextCursor` with the same player, target and history endpoint.

The bundled host and Worker accept route parameters up to 1,024 characters. For a custom Effect host, import `DEFAULT_MAX_PARAM_LENGTH` from `@takten/server` and use `HttpRouter.toWebHandler(routes, { routerConfig: { maxParamLength: DEFAULT_MAX_PARAM_LENGTH } })`. Effect's default limit of 100 characters would reject lookups for longer tickets, which can contain up to 128 characters. Await `ready()` and register `dispose()` for scope cleanup.

The database records one immutable receipt per target and case-sensitive ticket. Recover an uncertain result with `GET /api/admin/credits/:ticket`. An absent receipt can mean the original transaction is still running.

To roll back, disable credit routes and revert the console while keeping the full migration list and committed receipts in the server build. The migrator rejects binaries missing applied versions. Use the game's accounting process for adjustments.

`bun test packages/server/src/db/adminCredit.test.ts` uses temporary SQLite files. Set `TAKTEN_ADMIN_TEST_PG_URL` to a disposable PostgreSQL instance to run the same tests there. Its test role needs permission to create databases. Each case creates and drops its own database.
