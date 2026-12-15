import { Schema } from "effect";

export const MAX_NAME = 200;

export const SaveNameSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_NAME),
);

export const SaveRevisionSchema = Schema.String.check(Schema.isUUID());

export const ErrorBodySchema = Schema.Struct({
  error: Schema.String,
});

export const LoginResponseSchema = Schema.Struct({
  player: Schema.String,
  token: Schema.String,
});

export const SlotsResponseSchema = Schema.Struct({
  slots: Schema.Array(Schema.String),
});

export const CloudCopySchema = Schema.Struct({
  text: Schema.String,
  revision: Schema.String,
});

export const CopyResponseSchema = Schema.Struct({
  copy: Schema.NullOr(CloudCopySchema),
});

export const WriteResponseSchema = Schema.Struct({
  revision: Schema.String,
});
