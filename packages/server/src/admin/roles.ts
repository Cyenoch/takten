import {
  type AdminRole,
  type AdminSession,
  CurrentOperator,
  Forbidden,
  InvalidRole,
  RoleInput,
  ServiceUnavailable,
} from "@takten/api-client/admin";
import { Effect, Schema } from "effect";
import type { SqlClient } from "effect/sql";

import { sha256Hex } from "../crypto";
import { insertRole, readRoles, updateRole } from "../db/adminRole";

export const issueRequirements = ["players.read", "wallet.read", "credits.read"] as const;
const permissions = [
  { id: "players.read", label: "View players", assignable: true, requires: [] },
  { id: "wallet.read", label: "View wallets", assignable: true, requires: ["players.read"] },
  { id: "credits.read", label: "Look up receipts", assignable: true, requires: ["players.read"] },
  { id: "audit.read", label: "View credit history", assignable: true, requires: ["players.read"] },
  {
    id: "credits.issue",
    label: "Issue credits",
    assignable: true,
    requires: issueRequirements,
  },
  { id: "roles.manage", label: "Manage roles", assignable: false, requires: [] },
];

const viewer = [...issueRequirements, "audit.read"];
const support = [...viewer, "credits.issue"];
const builtIns: readonly AdminRole[] = [
  {
    id: "admin",
    name: "Admin",
    builtIn: true,
    version: 1,
    permissions: [...support, "roles.manage"],
  },
  { id: "support", name: "Support", builtIn: true, version: 1, permissions: support },
  { id: "viewer", name: "Viewer", builtIn: true, version: 1, permissions: viewer },
];

function invalidGrants(grants: readonly string[]) {
  const selected = new Set(grants);
  if (selected.size !== grants.length) return new InvalidRole({ code: "permissions" });
  for (const grant of selected) {
    const entry = permissions.find((item) => item.id === grant);
    if (!entry?.assignable) return new InvalidRole({ code: "permissions" });
    if (entry.requires.some((id) => !selected.has(id)))
      return new InvalidRole({ code: "requires" });
  }
  return undefined;
}

const customRoles = Effect.fnUntraced(function* (target: string, id?: string) {
  const rows = yield* readRoles(target, id);
  if (rows.some((row) => invalidGrants(row.permissions))) return yield* new ServiceUnavailable();
  return rows.map((row) => ({ ...row, builtIn: false }));
});

/** Resolve one host-verified assignment against the current target on each request. */
export const resolveAdminRole = Effect.fn("AdminRoles.resolve")(function* ({
  operatorId,
  target,
  context,
  roleId,
}: Pick<AdminSession, "operatorId" | "target" | "context"> & {
  readonly roleId: string;
}): Effect.fn.Return<AdminSession | undefined, ServiceUnavailable, SqlClient.SqlClient> {
  if (!roleId || !context.trim()) return undefined;
  const role =
    builtIns.find((item) => item.id === roleId) ?? (yield* customRoles(target, roleId))[0];
  if (!role) return undefined;
  return {
    operatorId,
    target,
    roleId: role.id,
    roleName: role.name,
    permissions: [...role.permissions],
    context: sha256Hex(JSON.stringify([operatorId, target, context, role.id, role.version])),
  };
});

const administrator = Effect.gen(function* () {
  const operator = yield* CurrentOperator;
  if (operator.roleId !== "admin") return yield* new Forbidden();
  return operator;
});

export const listRoles = Effect.gen(function* () {
  const { target } = yield* administrator;
  return { roles: [...builtIns, ...(yield* customRoles(target))], permissions };
});

const validName = Schema.is(RoleInput.fields.name);
const validateInput = Effect.fnUntraced(function* (input: RoleInput, roleId?: string) {
  const operator = yield* administrator;
  if (builtIns.some((role) => role.id === roleId))
    return yield* new InvalidRole({ code: "builtIn" });
  const name = input.name.normalize("NFKC").trim().replace(/ +/gu, " ");
  const reserved = name.toLowerCase().replaceAll(" ", "");
  if (
    !validName(name) ||
    reserved === "administrator" ||
    builtIns.some((role) => role.id === reserved)
  ) {
    return yield* new InvalidRole({ code: "name" });
  }
  const error = invalidGrants(input.permissions);
  if (error) return yield* error;
  if (input.permissions.some((id) => !operator.permissions.includes(id)))
    return yield* new Forbidden();
  return { target: operator.target, role: { name, permissions: input.permissions } };
});

export const createRole = Effect.fnUntraced(function* (input: RoleInput) {
  const { target, role } = yield* validateInput(input);
  return yield* insertRole(target, role);
});

export const editRole = Effect.fnUntraced(function* (
  id: string,
  input: RoleInput & { readonly version: number },
) {
  const { target, role } = yield* validateInput(input, id);
  if (
    !Number.isSafeInteger(input.version) ||
    input.version < 1 ||
    input.version >= Number.MAX_SAFE_INTEGER
  ) {
    return yield* new InvalidRole({ code: "version" });
  }
  return yield* updateRole(target, id, input.version, role);
});
