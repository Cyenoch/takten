import {
  AdminRole,
  RoleConflict,
  RoleNotFound,
  type RoleInput,
  ServiceUnavailable,
} from "@takten/api-client/admin";
import { Effect, Schema } from "effect";
import { SqlClient, type SqlError } from "effect/sql";

import { randomUUID } from "../crypto";
import { isUniqueViolation } from "./classifyError";
import type { MigrationDefinition } from "./migrator";

export const adminRoleMigration: MigrationDefinition = {
  version: 1,
  name: "takten_admin_roles",
  sql: `
    CREATE TABLE admin_roles (
      target TEXT NOT NULL,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      name_key TEXT NOT NULL,
      permissions TEXT NOT NULL,
      version BIGINT NOT NULL CHECK (version > 0),
      PRIMARY KEY (target, id),
      UNIQUE (target, name_key)
    );
  `,
};

const CustomRoleId = Schema.String.check(Schema.isUUID(4));
const isCustomRoleId = Schema.is(CustomRoleId);
const decodeRow = Schema.decodeUnknownEffect(
  Schema.Struct({
    id: CustomRoleId,
    name: AdminRole.fields.name,
    permissions: Schema.fromJsonString(AdminRole.fields.permissions),
    version: Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThan(0)),
  }),
);

export const readRoles = Effect.fn("AdminRoles.read")(
  function* (target: string, id?: string) {
    if (id !== undefined && !isCustomRoleId(id)) return [];
    const sql = (yield* SqlClient.SqlClient).withoutTransforms();
    const filter = id === undefined ? sql`` : sql`AND id = ${id}`;
    const rows = yield* sql`
      SELECT id, name, permissions, CAST(version AS TEXT) AS version
      FROM admin_roles WHERE target = ${target} ${filter} ORDER BY name_key
    `;
    return yield* Effect.forEach(rows, (row) => decodeRow(row));
  },
  Effect.mapError(() => new ServiceUnavailable()),
);

function writeError(error: SqlError.SqlError) {
  return isUniqueViolation(error) ? new RoleConflict({ code: "name" }) : new ServiceUnavailable();
}

export const insertRole = Effect.fn("AdminRoles.insert")(function* (
  target: string,
  { name, permissions }: RoleInput,
) {
  const sql = (yield* SqlClient.SqlClient).withoutTransforms();
  const id = randomUUID();
  yield* sql`
    INSERT INTO admin_roles (target, id, name, name_key, permissions, version)
    VALUES (${target}, ${id}, ${name}, ${name.toLowerCase()}, ${JSON.stringify(permissions)}, 1)
  `.pipe(Effect.mapError(writeError));
  return { id, name, permissions, builtIn: false, version: 1 };
});

export const updateRole = Effect.fn("AdminRoles.update")(function* (
  target: string,
  id: string,
  version: number,
  { name, permissions }: RoleInput,
) {
  if (!isCustomRoleId(id)) return yield* new RoleNotFound();
  const sql = (yield* SqlClient.SqlClient).withoutTransforms();
  const rows = yield* sql`
    UPDATE admin_roles
    SET name = ${name}, name_key = ${name.toLowerCase()},
        permissions = ${JSON.stringify(permissions)}, version = version + 1
    WHERE target = ${target} AND id = ${id} AND version = ${version}
    RETURNING id
  `.pipe(Effect.mapError(writeError));
  if (!rows.length) {
    const found =
      yield* sql`SELECT 1 FROM admin_roles WHERE target = ${target} AND id = ${id}`.pipe(
        Effect.mapError(() => new ServiceUnavailable()),
      );
    if (!found.length) return yield* new RoleNotFound();
    return yield* new RoleConflict({ code: "version" });
  }
  return { id, name, permissions, builtIn: false, version: version + 1 };
});
