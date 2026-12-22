import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdminAuth, CurrentOperator, Player } from "@takten/api-client/admin";
import { createApp } from "@takten/core";
import { configureLogging, ringSink } from "@takten/log";
import { blockInput, netPlugin } from "@takten/net";
import { Effect, Exit, Layer, Schema, Scope } from "effect";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { Rpc, RpcGroup } from "effect/rpc";
import { SqlClient } from "effect/sql";

import { createBundledServer } from "../bundled";
import {
  createLedgerAccount,
  getAccountBalance,
  ledgerMigration,
  postTransfer,
  runMigrations,
  TaktenDbMeta,
  composeMigrations,
} from "../db";
import { bunSqlClientLayer } from "../db/bun";
import { AdmissionRpc, createTaktenRpcServer } from "../rpc";
import {
  type AdminOptions,
  adminCreditMigration,
  makeAdminGroupLayer,
  makeAdminLayer,
  makeAdminRolesLayer,
} from "./index";

const target = "game/test/east";
const origin = "https://support.example";
const playerId = "9007199254740993";
const wallet = {
  accountId: (id: string) => "player-" + id,
  currency: "GOLD",
  fundingAccountId: "fund",
  maxAmount: 1000n,
};

const rooms = {
  buildApp: () =>
    createApp({ rollback: true, deterministic: true }).use(
      netPlugin({
        mode: "rollback",
        seats: 2,
        input: blockInput({ name: "admin", seats: 2, byteLength: 4, sample: () => {} }),
        version: "admin-1",
      }),
    ),
};

function host() {
  const session = {
    operatorId: "support",
    target,
    context: "context-A",
    permissions: ["players.read", "saves.read", "saves.sync"],
  };
  const options = {
    origin,
    target,
    resolveOperator: (request) =>
      Effect.succeed(request.cookies.staff === "verified" ? session : undefined),
    getPlayer: (id) => Effect.succeed(id === playerId ? { id, name: "Ava" } : undefined),
    authorizePlayer: (_operator, _permission, id) => Effect.succeed(id !== "restricted"),
  } satisfies AdminOptions;
  return { options, session };
}

const headers = { cookie: "staff=verified", "x-admin-context": "context-A" };
const saves = HttpApiGroup.make("saves")
  .add(
    HttpApiEndpoint.get("list", "/api/admin/players/:playerId/saves", {
      params: { playerId: Player.fields.id },
      success: Schema.Struct({ slot: Schema.String, revision: Schema.String }),
    }),
    HttpApiEndpoint.post("sync", "/api/admin/players/:playerId/sync", {
      params: { playerId: Player.fields.id },
      success: Schema.Boolean,
    }),
  )
  .middleware(AdminAuth);

async function check(response: Response, status: number, tag?: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.json();
  if (tag) expect(body).toMatchObject({ _tag: tag });
  return body;
}

test("bundled host keeps game, RPC, room and static routes separate from opt-in admin groups", async () => {
  const dir = mkdtempSync(join(tmpdir(), "takten-admin-"));
  const scope = Scope.makeUnsafe();
  try {
    writeFileSync(join(dir, "index.html"), "<title>Game</title>");
    const { options, session } = host();
    const game = HttpRouter.add("GET", "/api/game", HttpServerResponse.text("game"));
    const rpc = RpcGroup.make(
      Rpc.make("Ping", { success: Schema.String }).middleware(AdmissionRpc),
    );
    const rpcServer = await Effect.runPromise(
      createTaktenRpcServer(
        rpc,
        rpc.toLayer({
          Ping: () => Effect.succeed("pong"),
        }),
      ).pipe(Scope.provide(scope)),
    );
    const common = { staticDir: dir, rooms, rpcServer };
    const plain = await Effect.runPromise(
      createBundledServer({ ...common, apiLayer: game }).pipe(Scope.provide(scope)),
    );
    expect((await fetch(plain.url + "/api/admin/session")).status).toBe(404);

    const project = makeAdminGroupLayer(
      options,
      saves,
      { list: "saves.read", sync: "saves.sync" },
      (handlers) =>
        handlers
          .handle("list", ({ params }) =>
            Effect.gen(function* () {
              const operator = yield* CurrentOperator;
              expect(params.playerId).toBe(playerId);
              expect(operator.operatorId).toBe("support");
              return { slot: "auto", revision: "3", saveBody: "private" };
            }),
          )
          .handle("sync", () => Effect.succeed(true)),
    );
    const server = await Effect.runPromise(
      createBundledServer({
        ...common,
        apiLayer: Layer.mergeAll(game, makeAdminLayer(options), project),
      }).pipe(Scope.provide(scope)),
    );
    expect(await (await fetch(server.url + "/lobby")).text()).toContain("<title>Game</title>");
    expect(await (await fetch(server.url + "/api/game")).text()).toBe("game");
    const pong = await fetch(server.url + "/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([{ _tag: "Request", id: 1, tag: "Ping", payload: null, headers: [] }]),
    });
    expect(await pong.text()).toContain("pong");
    const room = await Effect.runPromise(server.rooms.createRoom({ ownerId: "p1", maxPlayers: 2 }));
    expect(room.state.phase).toBe("waiting");

    const root = server.url + "/api/admin";
    expect(
      await check(await fetch(root + "/session", { headers: { cookie: headers.cookie } }), 200),
    ).toEqual(session);
    const path = root + "/players/" + playerId;
    const sync = (extra: Record<string, string>) =>
      fetch(path + "/sync", { method: "POST", headers: { ...headers, ...extra } });
    expect(await check(await sync({ origin }), 200)).toBe(true);
    await check(await sync({}), 403, "Forbidden");
    await check(await sync({ origin, "x-admin-context": "expired" }), 409, "StaleContext");
    const missing = await fetch(path + "/credits", { method: "POST", headers });
    expect(missing.status).toBe(404);
    expect(await missing.text()).not.toContain("<title>Game</title>");
    await check(
      await fetch(path + "/saves", { headers: { cookie: "player=verified" } }),
      401,
      "Unauthorized",
    );
    await check(
      await fetch(path + "/saves", { headers: { cookie: headers.cookie } }),
      409,
      "StaleContext",
    );
    await check(await fetch(root + "/players/restricted/saves", { headers }), 403, "Forbidden");
    expect(await check(await fetch(path + "/saves", { headers }), 200)).toEqual({
      slot: "auto",
      revision: "3",
    });
    session.permissions = ["players.read"];
    await check(await fetch(path + "/saves", { headers }), 403, "Forbidden");
    session.context = "context-B";
    await check(await fetch(path, { headers }), 409, "StaleContext");
    session.target = "game/test/west";
    await check(await fetch(root + "/session", { headers }), 403, "Forbidden");
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("standalone admin returns a safe session and rejects mismatched profile data", async () => {
  const { options, session } = host();
  let currentSession = { ...session, credential: "private" };
  const layer = makeAdminLayer({
    ...options,
    resolveOperator: () => Effect.succeed(currentSession),
    getPlayer: () => Effect.succeed({ id: "someone-else", name: "private" }),
  }).pipe(Layer.provideMerge(HttpServer.layerServices));
  const http = HttpRouter.toWebHandler(layer);
  try {
    await http.ready();
    const read = (path: string) =>
      http.handler(new Request(origin + "/api/admin" + path, { headers }));
    expect(await check(await read("/session"), 200)).toEqual(session);
    for (const context of ["550e8400-e29b-41d4-a716-446655440000", "0123456789abcdef".repeat(4)]) {
      currentSession = { ...session, context, credential: "private" };
      expect(await check(await read("/session"), 200)).toEqual({ ...session, context });
    }
    for (const context of ["会话", " ctx ", "a b", ""]) {
      currentSession = { ...session, context, credential: "private" };
      await check(await read("/session"), 401, "Unauthorized");
    }
    currentSession = { ...session, credential: "private" };
    expect(await check(await read("/players/" + playerId), 503)).toEqual({
      _tag: "ServiceUnavailable",
    });
  } finally {
    await http.dispose();
  }
});

test("mount checks identity, policy, migrations and transaction support before serving", async () => {
  const { options } = host();
  expect(() =>
    makeAdminLayer({
      ...options,
      // @ts-expect-error Simulate an incomplete JavaScript host.
      resolveOperator: undefined,
    }),
  ).toThrow("resolveOperator");
  expect(() => makeAdminLayer({ ...options, origin: "null" })).toThrow("origin");
  const unprotected = HttpApiGroup.make("stats").add(
    HttpApiEndpoint.get("read", "/api/admin/stats", { success: Schema.Number }),
  );
  expect(() =>
    makeAdminGroupLayer(options, unprotected, { read: "stats.read" }, (handlers) =>
      handlers.handle("read", () => Effect.succeed(1)),
    ),
  ).toThrow("AdminAuth");
  const notes = HttpApiGroup.make("notes")
    .add(
      HttpApiEndpoint.post("save", "/api/admin/notes", {
        payload: [
          Schema.Struct({ text: Schema.String }),
          Schema.String.pipe(HttpApiSchema.asText()),
        ],
        success: Schema.Boolean,
      }),
    )
    .middleware(AdminAuth);
  expect(() =>
    makeAdminGroupLayer(options, notes, { save: "notes.write" }, (handlers) =>
      handlers.handle("save", () => Effect.succeed(true)),
    ),
  ).toThrow(/notes\.save.*application\/json.*text\/plain/);
  expect(() =>
    makeAdminGroupLayer(options, saves, { list: "", sync: "saves.sync" }, (handlers) =>
      handlers
        .handle("list", () => Effect.succeed({ slot: "auto", revision: "3" }))
        .handle("sync", () => Effect.succeed(true)),
    ),
  ).toThrow("saves.list");
  const roles = makeAdminRolesLayer(options).pipe(Layer.provide(bunSqlClientLayer()), Layer.orDie);
  await expect(
    Effect.runPromise(Effect.scoped(createBundledServer({ rooms, apiLayer: roles }))),
  ).rejects.toThrow("admin role migration");
  for (const interactive of [false, true]) {
    let released = false;
    const meta = Layer.effect(
      TaktenDbMeta,
      Effect.acquireRelease(
        Effect.succeed(
          TaktenDbMeta.of({ dialect: "sqlite", supportsInteractiveTransactions: interactive }),
        ),
        () =>
          Effect.sync(() => {
            released = true;
          }),
      ),
    );
    const apiLayer = makeAdminLayer({ ...options, wallet }).pipe(
      Layer.provide(meta),
      Layer.provide(bunSqlClientLayer()),
      Layer.orDie,
    );
    await expect(
      Effect.runPromise(Effect.scoped(createBundledServer({ rooms, apiLayer }))),
    ).rejects.toThrow(interactive ? "migrations" : "interactive SQL transactions");
    expect(released).toBe(true);
  }
});

test("credits, replay, recovery and audit enforce current grants on the recorded player", async () => {
  const scope = Scope.makeUnsafe();
  const logs = ringSink();
  configureLogging({ sinks: [logs], repeatsPerSecond: null });
  try {
    const services = await Effect.runPromise(Layer.buildWithScope(bunSqlClientLayer(), scope));
    const sql = await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations(composeMigrations(ledgerMigration, adminCreditMigration));
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE profiles (id TEXT PRIMARY KEY, name TEXT, subject TEXT, payload TEXT)`;
        yield* sql`INSERT INTO profiles VALUES (${playerId}, 'Ava', 'private-subject', 'private-save')`;
        yield* createLedgerAccount({
          accountId: wallet.fundingAccountId,
          currency: wallet.currency,
          initialBalance: 500n,
        });
        yield* createLedgerAccount({
          accountId: wallet.accountId(playerId),
          currency: wallet.currency,
          initialBalance: 9007199254740993n,
        });
        return sql;
      }).pipe(Effect.provideContext(services)),
    );
    const { options, session } = host();
    let restricted = false;
    let lookups = 0;
    const apiLayer = makeAdminLayer({
      ...options,
      wallet,
      getPlayer: (id) =>
        Effect.gen(function* () {
          lookups++;
          const db = yield* SqlClient.SqlClient;
          const rows = yield* db<{
            id: string;
            name: string;
            subject: string;
            payload: string;
          }>`SELECT * FROM profiles WHERE id = ${id}`;
          return rows[0];
        }),
      authorizePlayer: (_, permission, id) =>
        Effect.succeed(
          id !== "restricted" && !(restricted && id === playerId && permission === "credits.read"),
        ),
    }).pipe(Layer.provide(Layer.succeedContext(services)));
    const { url } = await Effect.runPromise(
      createBundledServer({ rooms, apiLayer }).pipe(Scope.provide(scope)),
    );
    const base = url + "/api/admin";
    const path = base + "/players/" + playerId;
    const ticket = "CASE-817".padEnd(128, "X");
    const ticketPath = base + "/credits/" + ticket;
    const read = (path: string) => fetch(path, { headers });
    const input = {
      ticket,
      currency: "GOLD",
      amount: "100",
      reason: "  private-note  ",
    };
    const writeHeaders = { ...headers, origin, "content-type": "application/json" };
    const issue = (fields: Record<string, unknown> = {}, extra: HeadersInit = writeHeaders) =>
      fetch(path + "/credits", {
        method: "POST",
        headers: extra,
        body: JSON.stringify({ ...input, ...fields }),
      });

    await check(await fetch(path, { headers: { cookie: "player=verified" } }), 401, "Unauthorized");
    await check(await read(base + "/players/restricted"), 403, "Forbidden");
    await check(await issue(), 403, "Forbidden");
    expect(lookups).toBe(0);
    expect(await check(await read(path), 200)).toEqual({ id: playerId, name: "Ava" });
    await check(await read(base + "/players/unknown"), 404, "PlayerNotFound");

    session.permissions = [
      "players.read",
      "credits.issue",
      "credits.read",
      "wallet.read",
      "audit.read",
    ];
    await check(await read(ticketPath), 404, "ReceiptNotFound");
    await check(
      await issue({}, { ...headers, "content-type": "application/json" }),
      403,
      "Forbidden",
    );
    await check(
      await issue({}, { ...writeHeaders, origin: "https://foreign.example" }),
      403,
      "Forbidden",
    );
    await check(
      await issue({}, { ...writeHeaders, "content-type": "text/plain" }),
      400,
      "InvalidRequest",
    );
    await check(
      await issue({}, { ...writeHeaders, "x-admin-context": "old" }),
      409,
      "StaleContext",
    );
    await check(await issue({ operatorId: "forged", target: "elsewhere" }), 400, "InvalidRequest");
    for (const amount of ["1.1", "9223372036854775808"]) {
      expect(await check(await issue({ amount }), 400, "InvalidRequest")).toMatchObject({
        path: ["amount"],
      });
    }
    await check(await issue({ amount: "1001" }), 422, "InvalidCredit");
    await check(await issue({ amount: "501" }), 422, "InvalidCredit");
    await check(await issue({ currency: "OTHER" }), 422, "InvalidCredit");
    expect(await check(await read(path + "/entries"), 200)).toEqual({ items: [] });

    const first = await check(await issue(), 200);
    expect(first).toMatchObject({
      ...input,
      target,
      playerId,
      reason: "private-note",
      operatorId: "support",
      balanceAfter: "9007199254741093",
      txId: expect.any(String),
      createdAtMs: expect.any(Number),
    });
    session.operatorId = "second";
    session.context = "context-B";
    await check(await issue(), 409, "StaleContext");
    const fresh = { ...writeHeaders, "x-admin-context": session.context };
    const recover = () => fetch(ticketPath, { headers: fresh });
    expect(await check(await recover(), 200)).toEqual(first);
    expect(await check(await issue({ reason: "private-note" }, fresh), 200)).toEqual(first);
    await check(
      await fetch(base + "/players/other/credits", {
        method: "POST",
        headers: fresh,
        body: JSON.stringify(input),
      }),
      409,
      "TicketConflict",
    );
    for (const update of [{ amount: "101" }, { reason: "different" }, { currency: "OTHER" }]) {
      await check(await issue(update, fresh), 409, "TicketConflict");
    }
    const history = (suffix: string) => fetch(path + suffix, { headers: fresh });
    expect(await check(await history("/credits"), 200)).toEqual({ items: [first] });
    expect(await check(await history("/entries"), 200)).toMatchObject({
      items: [{ kind: "admin.credit", amount: "100", balanceAfter: "9007199254741093" }],
    });
    expect(await check(await history("/wallet"), 200)).toEqual({
      currency: "GOLD",
      balance: "9007199254741093",
      version: "2",
    });
    await check(await history("/entries?cursor=bad"), 400, "InvalidRequest");

    restricted = true;
    await check(await recover(), 403, "Forbidden");
    await check(await issue({}, fresh), 403, "Forbidden");
    restricted = false;
    // Transactional eligibility: deleting the player rejects a new ticket without leaving a receipt or transfer,
    // while replaying the already-committed ticket still returns the original receipt.
    await Effect.runPromise(sql`DELETE FROM profiles WHERE id = ${playerId}`);
    const deletedTicket = { ...input, ticket: "AFTER-DELETE", amount: "10" };
    await check(await issue(deletedTicket, fresh), 404, "PlayerNotFound");
    expect(
      await Effect.runPromise(
        sql`SELECT ticket FROM admin_credit_receipts WHERE ticket = 'AFTER-DELETE'`,
      ),
    ).toHaveLength(0);
    expect(await check(await issue({}, fresh), 200)).toEqual(first);
    const balanceAfterDeleteAttempt = await Effect.runPromise(
      getAccountBalance(wallet.accountId(playerId)).pipe(Effect.provideContext(services)),
    );
    expect(balanceAfterDeleteAttempt.balance).toBe(9007199254741093n);
    // Restoring eligibility allows the previously rejected ticket to succeed.
    await Effect.runPromise(
      sql`INSERT INTO profiles VALUES (${playerId}, 'Ava', 'private-subject', 'private-save')`,
    );
    const retried = await check(await issue(deletedTicket, fresh), 200);
    expect(retried).toMatchObject({
      ticket: "AFTER-DELETE",
      balanceAfter: "9007199254741103",
    });
    // Game postTransfer entries (auto-generated and custom txId) are visible via admin entries endpoint.
    const autoTransfer = await Effect.runPromise(
      postTransfer({
        idempotencyKey: "game-auto-tx",
        currency: wallet.currency,
        kind: "game.reward",
        legs: [
          { accountId: wallet.fundingAccountId, amount: -5n },
          { accountId: wallet.accountId(playerId), amount: 5n },
        ],
      }).pipe(Effect.provideContext(services)),
    );
    const customTransfer = await Effect.runPromise(
      postTransfer({
        txId: "custom-game-tx-1",
        idempotencyKey: "game-custom-tx",
        currency: wallet.currency,
        kind: "game.reward",
        legs: [
          { accountId: wallet.fundingAccountId, amount: -7n },
          { accountId: wallet.accountId(playerId), amount: 7n },
        ],
      }).pipe(Effect.provideContext(services)),
    );
    const entriesPage = await check(await history("/entries"), 200);
    const txIds = entriesPage.items.map((item: { txId: string }) => item.txId);
    expect(txIds).toContain(autoTransfer.txId);
    expect(txIds).toContain(customTransfer.txId);
    expect(entriesPage.items).toContainEqual(
      expect.objectContaining({
        txId: "custom-game-tx-1",
        kind: "game.reward",
        currency: wallet.currency,
        amount: "7",
        balanceAfter: "9007199254741115",
      }),
    );

    // Concurrent requests contending on a new ticket with verifyEligible share one committed receipt.
    const contenderResponses = await Promise.all([
      issue({ ticket: "RACE-1", amount: "1" }, fresh),
      issue({ ticket: "RACE-1", amount: "1" }, fresh),
    ]);
    const contenderReceipts = await Promise.all(
      contenderResponses.map((response) => check(response, 200)),
    );
    expect(contenderReceipts[0]).toEqual(contenderReceipts[1]);

    session.permissions = ["players.read"];
    await check(await issue({}, fresh), 403, "Forbidden");
    await check(await recover(), 403, "Forbidden");
    await check(await history("/credits"), 403, "Forbidden");
    await check(await history("/entries"), 403, "Forbidden");
    const balance = await Effect.runPromise(
      getAccountBalance(wallet.accountId(playerId)).pipe(Effect.provideContext(services)),
    );
    expect(balance.balance).toBe(9007199254741116n);

    session.permissions = ["credits.read"];
    await Effect.runPromise(sql`DROP TABLE admin_credit_receipts`);
    expect(await check(await recover(), 503, "ServiceUnavailable")).toEqual({
      _tag: "ServiceUnavailable",
    });
    const events = logs.records().map((record) => record.properties);
    expect(events).toContainEqual(
      expect.objectContaining({ operation: "credits.list", operatorId: "second", status: 403 }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ operation: "credits.get", status: 503 }),
    );
    expect(JSON.stringify(logs.records())).not.toMatch(
      /private-|context-[AB]|staff=verified|CASE-817/,
    );
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    configureLogging();
  }
});
