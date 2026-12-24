import { Schema } from "effect";

/** A safe, logical dependency name and revision belong in detail. */
export class RoomLoadFailure extends Schema.TaggedError<RoomLoadFailure>()("RoomLoadFailure", {
  roomId: Schema.String,
  stage: Schema.Literals(["platform", "build", "scene", "bind"]),
  detail: Schema.String,
}) {
  override get message(): string {
    return `[server/room] "${this.roomId}" ${this.stage}: ${this.detail}`;
  }
}

/** Raised when an illegal room lifecycle transition is attempted. */
export class InvalidRoomTransitionError extends Schema.TaggedError<InvalidRoomTransitionError>()(
  "InvalidRoomTransitionError",
  {
    roomId: Schema.String,
    from: Schema.String,
    event: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `[server/room] invalid transition in room "${this.roomId}" (${this.from} + ${this.event}): ${this.detail}`;
  }
}

export class RoomNotFoundError extends Schema.TaggedError<RoomNotFoundError>()(
  "RoomNotFoundError",
  { roomId: Schema.String },
  { httpApiStatus: 404 },
) {}

export class RoomPolicyError extends Schema.TaggedError<RoomPolicyError>()(
  "RoomPolicyError",
  {
    roomId: Schema.String,
    playerId: Schema.String,
    reason: Schema.String,
  },
  { httpApiStatus: 403 },
) {}

export class RoomCapacityError extends Schema.TaggedError<RoomCapacityError>()(
  "RoomCapacityError",
  {
    roomId: Schema.String,
    reason: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

export class RoomDrainError extends Schema.TaggedError<RoomDrainError>()("RoomDrainError", {
  reason: Schema.Literals(["settle_failed", "settle_timeout", "drain_deadline", "drain_failed"]),
}) {}

export class ServerDrainError extends Schema.TaggedError<ServerDrainError>()(
  "ServerDrainError",
  { detail: Schema.String },
  { httpApiStatus: 503 },
) {}

export class TicketError extends Schema.TaggedError<TicketError>()(
  "TicketError",
  {
    reason: Schema.Literals([
      "malformed",
      "invalid_signature",
      "expired",
      "replayed",
      "wrong_room",
      "wrong_instance",
    ]),
    detail: Schema.String,
  },
  { httpApiStatus: 401 },
) {}

export class PayloadTooLargeError extends Schema.TaggedError<PayloadTooLargeError>()(
  "PayloadTooLargeError",
  {
    error: Schema.String,
    maxBytes: Schema.Int,
  },
  { httpApiStatus: 413 },
) {}

export class UnauthorizedError extends Schema.TaggedError<UnauthorizedError>()(
  "UnauthorizedError",
  { error: Schema.String },
  { httpApiStatus: 401 },
) {}

export class BadRequestError extends Schema.TaggedError<BadRequestError>()(
  "BadRequestError",
  { error: Schema.String },
  { httpApiStatus: 400 },
) {}
