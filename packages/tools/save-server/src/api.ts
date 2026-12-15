import { BadRequestError, PayloadTooLargeError, UnauthorizedError } from "@takten/server";
import { Context, Schema } from "effect";
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSecurity,
} from "effect/http-api";

import {
  CopyResponseSchema,
  LoginResponseSchema,
  SaveNameSchema,
  SaveRevisionSchema,
  SlotsResponseSchema,
  WriteResponseSchema,
} from "./schemas";

export * from "./schemas";
export { BadRequestError, PayloadTooLargeError, UnauthorizedError };

export class ConflictError extends Schema.TaggedError<ConflictError>()(
  "ConflictError",
  { error: Schema.String },
  { httpApiStatus: 409 },
) {}

export class InsufficientStorageError extends Schema.TaggedError<InsufficientStorageError>()(
  "InsufficientStorageError",
  { error: Schema.String },
  { httpApiStatus: 507 },
) {}

export class CurrentPlayer extends Context.Service<CurrentPlayer, string>()(
  "@takten/save-server/CurrentPlayer",
) {}

export class SaveAuthorization extends HttpApiMiddleware.Service<
  SaveAuthorization,
  {
    provides: CurrentPlayer;
    requires: never;
  }
>()("@takten/save-server/Authorization", {
  security: {
    bearer: HttpApiSecurity.bearer,
  },
  error: UnauthorizedError,
}) {}

export class AuthGroup extends HttpApiGroup.make("auth").add(
  HttpApiEndpoint.post("login", "/login", {
    success: LoginResponseSchema,
    error: [BadRequestError, UnauthorizedError, PayloadTooLargeError],
  }),
) {}

export class SavesGroup extends HttpApiGroup.make("saves")
  .add(
    HttpApiEndpoint.get("list", "/saves", {
      query: {
        kind: SaveNameSchema,
      },
      success: SlotsResponseSchema,
      error: [BadRequestError],
    }),
    HttpApiEndpoint.get("read", "/save", {
      query: {
        kind: SaveNameSchema,
        slot: SaveNameSchema,
      },
      success: CopyResponseSchema,
      error: [BadRequestError],
    }),
    HttpApiEndpoint.put("write", "/save", {
      query: {
        kind: SaveNameSchema,
        slot: SaveNameSchema,
        expected: Schema.optional(SaveRevisionSchema),
      },
      success: WriteResponseSchema,
      error: [BadRequestError, ConflictError, PayloadTooLargeError, InsufficientStorageError],
    }),
  )
  .middleware(SaveAuthorization) {}

export class SaveServerApi extends HttpApi.make("save-server").add(AuthGroup).add(SavesGroup) {}
