import { Schema } from "effect";
import { modes } from "./match";

export const collectionMs = 15_000;
export const LobbyCommand = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("select"), mode: Schema.Literals(modes) }),
  Schema.Struct({ kind: Schema.Literal("invite"), guest: Schema.NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("accept"), leader: Schema.NonEmptyString }),
  Schema.Struct({
    kind: Schema.Literals(["ready", "unready", "queue", "cancel", "leave"]),
    revision: Schema.Int,
  }),
  Schema.Struct({ kind: Schema.Literal("status") }),
]);
export type LobbyCommand = typeof LobbyCommand.Type;
export const LobbyView = Schema.Struct({
  playerId: Schema.String,
  leader: Schema.String,
  mode: Schema.Literals(modes),
  revision: Schema.Int,
  members: Schema.Array(Schema.String),
  ready: Schema.Array(Schema.String),
  invitation: Schema.optionalKey(Schema.String),
  requestId: Schema.optionalKey(Schema.String),
  seconds: Schema.Int,
  reason: Schema.optionalKey(Schema.String),
});
export type LobbyView = typeof LobbyView.Type;
export const Guest = Schema.Struct({
  token: Schema.NonEmptyString,
  playerId: Schema.NonEmptyString,
});
export const Admission = Schema.Struct({
  ticket: Schema.NonEmptyString,
  wsUrl: Schema.NonEmptyString,
  roomId: Schema.NonEmptyString,
  seconds: Schema.Int,
});
export const Revision = Schema.Struct({
  build: Schema.String,
  region: Schema.String,
  fingerprint: Schema.String,
});
