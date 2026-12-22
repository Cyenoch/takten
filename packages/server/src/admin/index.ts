import { CurrentOperator, ReadOnlyAdminApi, RolesGroup } from "@takten/api-client/admin";
import { Effect, Layer } from "effect";
import type { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder, type HttpApiEndpoint, type HttpApiGroup } from "effect/http-api";
import { SqlClient } from "effect/sql";

import type { TaktenDbMeta } from "../db";
import { authLayer, protectedApi, readPlayer } from "./auth";
import type { AdminOptions } from "./options";
import { createRole, editRole, listRoles } from "./roles";
import { walletLayer } from "./wallet";

export type { AdminOptions, AdminWallet } from "./options";
export { adminCreditMigration } from "../db/adminCredit";
export { adminRoleMigration } from "../db/adminRole";
export { resolveAdminRole } from "./roles";

const api = protectedApi(ReadOnlyAdminApi);
const grants: Readonly<Record<string, readonly string[]>> = {
  "session.get": [],
  "players.get": ["players.read"],
};

type AdminLayer<R> = Layer.Layer<
  never,
  never,
  R | HttpRouter.HttpRouter | Layer.Success<typeof HttpServer.layerServices>
>;

export function makeAdminLayer<R = never>(
  options: AdminOptions<R> & { readonly wallet?: undefined },
): AdminLayer<R>;
export function makeAdminLayer<R = never>(
  options: AdminOptions<R>,
): AdminLayer<R | SqlClient.SqlClient | TaktenDbMeta>;
export function makeAdminLayer<R>(options: AdminOptions<R>) {
  const auth = authLayer(options, api, (group, endpoint) => grants[group + "." + endpoint]);
  const session = HttpApiBuilder.group(api, "session", (handlers) =>
    handlers.handle("get", () => Effect.service(CurrentOperator)),
  );
  const players = HttpApiBuilder.group(api, "players", (handlers) =>
    Effect.gen(function* () {
      const services = yield* Effect.context<R>();
      return handlers.handle("get", ({ params }) =>
        readPlayer(options, params.playerId).pipe(Effect.provideContext(services)),
      );
    }),
  );
  const profiles = HttpApiBuilder.layer(api).pipe(
    Layer.provide([session, players]),
    Layer.provide(auth),
  );
  return options.wallet === undefined
    ? profiles
    : Layer.merge(profiles, walletLayer(options, options.wallet));
}

export function makeAdminRolesLayer<R = never>(
  options: AdminOptions<R>,
): AdminLayer<R | SqlClient.SqlClient> {
  return makeAdminGroupLayer(
    options,
    RolesGroup,
    { list: "roles.manage", create: "roles.manage", update: "roles.manage" },
    (handlers) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`SELECT target, id, name, name_key, permissions, version FROM admin_roles WHERE 1 = 0`.pipe(
          Effect.catch(() => Effect.die(new Error("Admin roles require the admin role migration"))),
        );
        const withDatabase = Effect.provideService(SqlClient.SqlClient, sql);
        return handlers
          .handle("list", () => withDatabase(listRoles))
          .handle("create", ({ payload }) => withDatabase(createRole(payload)))
          .handle("update", ({ params, payload }) =>
            withDatabase(editRole(params.roleId, payload)),
          );
      }),
  );
}

/** Mount a project group with the same session, context and resource policy as built-in routes. */
export function makeAdminGroupLayer<
  R,
  Id extends string,
  Endpoints extends HttpApiEndpoint.Constraint,
  Return,
>(
  options: AdminOptions<R>,
  group: HttpApiGroup.HttpApiGroup<Id, Endpoints>,
  permissions: Readonly<Record<Endpoints["identifier"], string>>,
  build: (
    handlers: HttpApiBuilder.Handlers.FromGroup<typeof group>,
  ) => HttpApiBuilder.Handlers.ValidateReturn<Return>,
) {
  const project = protectedApi(HttpApi.make("AdminExtension").add(group));
  const actions: Readonly<Record<string, string>> = permissions;
  const auth = authLayer(options, project, (_, endpoint) => {
    const permission = actions[endpoint];
    return permission ? [permission] : undefined;
  });
  const handlers = HttpApiBuilder.group(
    project,
    group.identifier as HttpApiGroup.Identifier<typeof group>,
    build,
  );
  return HttpApiBuilder.layer(project).pipe(Layer.provide(handlers), Layer.provide(auth));
}
