import { expect, test } from "bun:test";
import { AdminRole, AdminSession } from "@takten/api-client/admin";
import { Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import type { SqlClient } from "effect/sql";

import { composeMigrations, createLedgerAccount, ledgerMigration, runMigrations } from "../db";
import { bunSqlClientLayer } from "../db/bun";
import { withAdminTestDatabase } from "../db/tests/database";
import {
  type AdminOptions,
  adminCreditMigration,
  adminRoleMigration,
  makeAdminLayer,
  makeAdminRolesLayer,
  resolveAdminRole,
} from "./index";

const origin = "https://support.example";
const read = ["players.read", "wallet.read", "credits.read", "audit.read"];
const builtIns = ["admin", "support", "viewer"].map((id) => ({ id, builtIn: true }));

async function start(url = ":memory:", target = "game/test/east", credits = false) {
  const wallet = {
    currency: "gold",
    maxAmount: 100n,
    accountId: (id: string) => "player/" + id,
    fundingAccountId: "support",
  };
  const options = {
    origin,
    target,
    resolveOperator(request) {
      const operatorId = request.cookies.staff;
      if (!operatorId) return Effect.succeed(undefined);
      const roleId = assignments.get(operatorId);
      return roleId
        ? resolveAdminRole({ operatorId, target, context: "login", roleId })
        : Effect.succeed(undefined);
    },
    getPlayer: (id) => Effect.succeed({ id, name: "Ava" }),
  } satisfies AdminOptions<SqlClient.SqlClient>;
  const assignments = new Map([
    ["root", "admin"],
    ["agent", "support"],
    ["reader", "viewer"],
  ]);
  const layer = Layer.unwrap(
    Effect.gen(function* () {
      if (credits) {
        const existing = composeMigrations(ledgerMigration, adminCreditMigration);
        yield* runMigrations(existing);
        yield* runMigrations(composeMigrations(existing, adminRoleMigration));
        yield* createLedgerAccount({
          accountId: wallet.fundingAccountId,
          currency: wallet.currency,
          initialBalance: 500n,
        });
        yield* createLedgerAccount({ accountId: wallet.accountId("1"), currency: wallet.currency });
      } else {
        yield* runMigrations([adminRoleMigration]);
      }
      return Layer.merge(
        makeAdminLayer({ ...options, wallet: credits ? wallet : undefined }),
        makeAdminRolesLayer(options),
      );
    }),
  ).pipe(
    Layer.provide(bunSqlClientLayer({ url })),
    Layer.orDie,
    Layer.provideMerge(HttpServer.layerServices),
  );
  const http = HttpRouter.toWebHandler(layer);
  await http.ready();
  const request = async (
    operator: string,
    context: string,
    path: string,
    payload?: unknown,
    source = origin,
  ) => {
    const response = await http.handler(
      new Request(origin + "/api/admin" + path, {
        method: payload === undefined ? "GET" : path.startsWith("/roles/") ? "PUT" : "POST",
        headers: {
          cookie: "staff=" + operator,
          "x-admin-context": context,
          origin: source,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      }),
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    return { status: response.status, body: await response.json() };
  };
  async function connect(operator: string) {
    const response = await request(operator, "", "/session");
    const session = Schema.decodeUnknownSync(AdminSession)(response.body);
    return {
      session,
      call: (path: string, payload?: unknown, source?: string) =>
        request(operator, session.context, path, payload, source),
    };
  }
  return { assignments, request, connect, dispose: http.dispose };
}

test("only the authenticated administrator can read or change roles on the trusted origin", async () => {
  const host = await start();
  try {
    expect((await host.request("unknown", "", "/roles")).status).toBe(401);
    const root = await host.connect("root");
    const agent = await host.connect("agent");
    const reader = await host.connect("reader");
    expect(reader.session).toMatchObject({ roleId: "viewer", permissions: read });
    expect(agent.session.permissions).toEqual([...read, "credits.issue"]);
    expect(root.session.permissions).toEqual([...read, "credits.issue", "roles.manage"]);
    const input = { name: "Team", permissions: ["players.read"] };
    expect((await reader.call("/roles")).status).toBe(403);
    expect((await agent.call("/roles", input)).status).toBe(403);
    expect((await root.call("/roles", input, "https://other.example")).status).toBe(403);
    expect((await root.call("/roles", { ...input, id: "admin" })).status).toBe(400);
    expect((await root.call("/roles")).body).toMatchObject({
      roles: builtIns,
      permissions: [
        { id: "players.read", assignable: true, requires: [] },
        ...read.slice(1).map((id) => ({ id, assignable: true, requires: ["players.read"] })),
        { id: "credits.issue", assignable: true, requires: read.slice(0, 3) },
        { id: "roles.manage", assignable: false },
      ],
    });
  } finally {
    await host.dispose();
  }
});

test("role edits invalidate existing contexts and apply on the next verified session", async () => {
  const host = await start(":memory:", "game/test/east", true);
  try {
    const root = await host.connect("root");
    const input = { name: "Staff", permissions: [...read, "credits.issue"] };
    const created = Schema.decodeUnknownSync(AdminRole)((await root.call("/roles", input)).body);
    expect(created).toMatchObject({ ...input, builtIn: false, version: 1 });
    host.assignments.set("agent", created.id);
    const staff = await host.connect("agent");
    const issue = { ticket: "1", amount: "50", currency: "gold", reason: "Restoration" };
    expect((await staff.call("/players/1/credits", issue)).status).toBe(200);
    const update = { name: "Review", permissions: read, version: created.version };
    const path = "/roles/" + created.id;
    expect(await root.call(path, update)).toEqual({
      status: 200,
      body: { ...created, ...update, version: 2 },
    });
    const pending = { ...issue, ticket: "2" };
    expect(await staff.call("/players/1/credits", pending)).toEqual({
      status: 409,
      body: { _tag: "StaleContext" },
    });
    const review = await host.connect("agent");
    expect(review.session).toMatchObject({
      roleName: "Review",
      roleId: created.id,
      permissions: read,
    });
    expect((await review.call("/players/1/credits", pending)).status).toBe(403);
    expect((await review.call("/players/1/wallet")).body).toMatchObject({ balance: "50" });
    host.assignments.set("agent", "viewer");
    expect((await review.call("/players/1")).status).toBe(409);
    expect((await (await host.connect("agent")).call("/players/1")).status).toBe(200);
  } finally {
    await host.dispose();
  }
});

test("the catalog rejects ambiguous names, reserved grants and incomplete permission sets", async () => {
  const host = await start();
  try {
    const { call } = await host.connect("root");
    const input = { name: "Front desk", permissions: ["players.read"] };
    for (const name of [
      " ",
      " Admin ",
      "Administrator",
      "Ｓｕｐｐｏｒｔ",
      "VIE\u200bWER",
      "A d m i n",
    ]) {
      expect(await call("/roles", { ...input, name })).toEqual({
        status: 422,
        body: { _tag: "InvalidRole", code: "name" },
      });
    }
    for (const { id } of builtIns) {
      expect(await call("/roles/" + id, { ...input, name: id, version: 1 })).toEqual({
        status: 422,
        body: { _tag: "InvalidRole", code: "builtIn" },
      });
    }
    for (const permissions of [
      ["roles.manage"],
      ["game.write"],
      ["players.read", "players.read"],
      ["wallet.read"],
      ["credits.read"],
      ["audit.read"],
      ["players.read", "wallet.read", "credits.issue"],
      ["players.read", "credits.read", "credits.issue"],
    ]) {
      expect(await call("/roles", { ...input, permissions })).toMatchObject({
        status: 422,
        body: { _tag: "InvalidRole" },
      });
    }
    expect((await call("/roles")).body).toMatchObject({ roles: builtIns });
    const created = Schema.decodeUnknownSync(AdminRole)((await call("/roles", input)).body);
    const path = "/roles/" + created.id;
    expect(await call(path, { ...input, version: 0 })).toEqual({
      status: 422,
      body: { _tag: "InvalidRole", code: "version" },
    });
    expect(await call(path, { ...input, permissions: ["roles.manage"], version: 1 })).toEqual({
      status: 422,
      body: { _tag: "InvalidRole", code: "permissions" },
    });
    expect((await call("/roles")).body).toMatchObject({ roles: [...builtIns, created] });
  } finally {
    await host.dispose();
  }
});

for (const dialect of ["sqlite", "pg"] as const) {
  const pg = dialect === "pg" ? process.env.TAKTEN_ADMIN_TEST_PG_URL : undefined;
  test.skipIf(dialect === "pg" && !pg)(
    `role names and versions are atomic across connections and targets (${dialect})`,
    () =>
      withAdminTestDatabase(pg, "roles", async (url) => {
        const input = { name: "Help Desk", permissions: ["players.read"] };
        const first = await start(url);
        const second = await start(url);
        let saved: AdminRole;
        try {
          const a = await first.connect("root");
          const b = await second.connect("root");
          const creates = await Promise.all([
            a.call("/roles", input),
            b.call("/roles", { ...input, name: "  HELP   desk " }),
          ]);
          expect(creates).toContainEqual({
            status: 409,
            body: { _tag: "RoleConflict", code: "name" },
          });
          const created = Schema.decodeUnknownSync(AdminRole)(
            creates.find((r) => r.status === 200)?.body,
          );
          const path = "/roles/" + created.id;
          const updates = await Promise.all([
            a.call(path, { ...input, name: "East", version: 1 }),
            b.call(path, { ...input, name: "Operators", version: 1, permissions: read }),
          ]);
          expect(updates).toContainEqual({
            status: 409,
            body: { _tag: "RoleConflict", code: "version" },
          });
          saved = Schema.decodeUnknownSync(AdminRole)(updates.find((r) => r.status === 200)?.body);
          expect(saved).toMatchObject({ id: created.id, version: 2 });
          expect((await a.call("/roles", input)).status).toBe(200);
          expect(await a.call(path, { ...input, version: 2 })).toEqual({
            status: 409,
            body: { _tag: "RoleConflict", code: "name" },
          });
        } finally {
          await Promise.all([first.dispose(), second.dispose()]);
        }
        const east = await start(url);
        const west = await start(url, "game/test/west");
        try {
          const a = await east.connect("root");
          const b = await west.connect("root");
          expect((await a.call("/roles")).body).toMatchObject({
            roles: expect.arrayContaining([saved]),
          });
          expect((await b.call("/roles")).body).toMatchObject({ roles: builtIns });
          expect((await b.call("/roles", input)).status).toBe(200);
          expect(await b.call("/roles/" + saved.id, { ...input, version: 2 })).toEqual({
            status: 404,
            body: { _tag: "RoleNotFound" },
          });
          east.assignments.set("agent", saved.id);
          west.assignments.set("agent", saved.id);
          expect((await east.connect("agent")).session).toMatchObject({
            roleId: saved.id,
            roleName: saved.name,
            permissions: saved.permissions,
          });
          expect((await west.request("agent", "", "/session")).status).toBe(401);
          expect((await west.request("root", a.session.context, "/roles")).status).toBe(409);
        } finally {
          await Promise.all([east.dispose(), west.dispose()]);
        }
      }),
  );
}
