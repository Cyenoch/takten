import {
  AdminAuth,
  AdminSession,
  CurrentOperator,
  Forbidden,
  InvalidRequest,
  PlayerNotFound,
  ServiceUnavailable,
  StaleContext,
  Unauthorized,
} from "@takten/api-client/admin";
import { logger } from "@takten/log";
import { Effect, Layer, Schema, SchemaIssue } from "effect";
import {
  HttpEffect,
  HttpMiddleware,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { HttpApi, HttpApiError, type HttpApiGroup } from "effect/http-api";

import type { AdminOptions } from "./options";

const log = logger("server.admin");
const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1();
const decodeSession = Schema.decodeUnknownEffect(AdminSession);

export const readPlayer = Effect.fnUntraced(function* <R>(
  options: AdminOptions<R>,
  playerId: string,
) {
  const player = yield* options
    .getPlayer(playerId)
    .pipe(Effect.mapError(() => new ServiceUnavailable()));
  if (!player) return yield* new PlayerNotFound();
  if (player.id !== playerId) return yield* new ServiceUnavailable();
  return { id: player.id, name: player.name };
});

export function checkPlayerAccess<R>(
  options: AdminOptions<R>,
  operator: AdminSession,
  permission: string,
  playerId: string,
) {
  if (options.authorizePlayer === undefined) return Effect.void;
  return options.authorizePlayer(operator, permission, playerId).pipe(
    Effect.mapError(() => new ServiceUnavailable()),
    Effect.flatMap((allowed) => (allowed === true ? Effect.void : Effect.fail(new Forbidden()))),
  );
}

function publicError<E>(error: E) {
  if (!HttpApiError.HttpApiSchemaError.is(error)) return error;
  if (error.kind === "Body" || error.kind === "ResponseHeaders") return new ServiceUnavailable();
  const path = formatIssue(error.cause.issue).issues[0]?.path;
  return new InvalidRequest({
    path: path?.filter(
      (key): key is string | number => typeof key === "string" || typeof key === "number",
    ),
  });
}

export function protectedApi<Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
) {
  return api
    .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
    .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" })
    .annotate(HttpApi.RedactedNames, {
      headers: ["cookie", "x-admin-context"],
      query: ["cursor"],
      params: ["playerId", "ticket"],
    });
}

export function authLayer<R, Id extends string, Groups extends HttpApiGroup.Constraint>(
  options: AdminOptions<R>,
  api: HttpApi.HttpApi<Id, Groups>,
  permissions: (group: string, endpoint: string) => readonly string[] | undefined,
) {
  const { target, origin } = options;
  if (!target?.trim()) throw new Error("Admin target is required");
  if (!URL.canParse(origin) || new URL(origin).origin !== origin || !/^https?:/.test(origin)) {
    throw new Error("Admin origin must be an exact HTTP(S) origin");
  }
  if (typeof options.resolveOperator !== "function")
    throw new Error("Admin resolveOperator is required");
  if (typeof options.getPlayer !== "function") throw new Error("Admin getPlayer is required");
  if (options.authorizePlayer !== undefined && typeof options.authorizePlayer !== "function") {
    throw new Error("Admin authorizePlayer must be a function");
  }

  const policies = new Map<string, readonly string[]>();
  HttpApi.reflect(api, {
    onGroup() {},
    onEndpoint({ group, endpoint, middleware }) {
      const operation = group.identifier + "." + endpoint.identifier;
      if (
        !endpoint.path.startsWith("/api/admin/") ||
        !Array.from(middleware).some((key) => key.key === AdminAuth.key)
      ) {
        throw new Error(operation + " must use /api/admin/ and AdminAuth");
      }
      const grants = permissions(group.identifier, endpoint.identifier);
      if (!grants || grants.some((grant) => !grant?.trim())) {
        throw new Error(operation + " requires an admin permission");
      }
      policies.set(operation, grants);
    },
  });

  return Layer.effect(
    AdminAuth,
    Effect.gen(function* () {
      const services = yield* Effect.context<R>();
      return AdminAuth.of((handler, { group, endpoint }) =>
        Effect.gen(function* () {
          const operation = group.identifier + "." + endpoint.identifier;
          let operatorId: string | undefined;
          yield* HttpEffect.appendPreResponseHandler((_request, response) => {
            const { status } = response;
            const fields = { operatorId, target, operation, status };
            if (status >= 500) log.error("Admin operation failed", fields);
            else if (status >= 400) log.warn("Admin operation rejected", fields);
            return Effect.succeed(
              HttpServerResponse.setHeader(response, "Cache-Control", "no-store"),
            );
          });
          const request = yield* HttpServerRequest.HttpServerRequest;
          const session = yield* options.resolveOperator(request).pipe(
            Effect.provideContext(services),
            Effect.mapError(() => new ServiceUnavailable()),
          );
          const operator = yield* decodeSession(session).pipe(
            Effect.mapError(() => new Unauthorized()),
          );
          operatorId = operator.operatorId;
          if (operator.target !== target) return yield* new Forbidden();
          const grants = policies.get(operation);
          if (!grants) return yield* new Forbidden();
          if (grants.length && request.headers["x-admin-context"] !== operator.context) {
            return yield* new StaleContext();
          }
          if (endpoint.method !== "GET" && endpoint.method !== "HEAD") {
            if (request.headers.origin !== origin) return yield* new Forbidden();
            const mediaType = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
            if (endpoint.payload.size > 0 && mediaType !== "application/json")
              return yield* new InvalidRequest();
          }
          if (!grants.every((permission) => operator.permissions.includes(permission))) {
            return yield* new Forbidden();
          }
          const { playerId } = yield* HttpRouter.params;
          if (playerId !== undefined) {
            for (const permission of grants) {
              yield* checkPlayerAccess(options, operator, permission, playerId).pipe(
                Effect.provideContext(services),
              );
            }
          }
          return yield* handler.pipe(
            Effect.provideService(CurrentOperator, operator),
            Effect.mapError(publicError),
          );
        }).pipe(HttpMiddleware.withLoggerDisabled),
      );
    }),
  );
}
