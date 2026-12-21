import { BunHttpServer } from "@effect/platform-bun";
import { logger } from "@takten/log";
import {
  ByteReader,
  ByteWriter,
  Frame,
  FRAME_HEADER_BYTES,
  HOST,
  MalformedMessage,
  MAX_MESSAGE_BYTES,
} from "@takten/net/relay-protocol";
import { Clock, Effect, Option, Result, Schema, type Scope } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { Socket } from "effect/socket";

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const PositiveFinite = Schema.Finite.check(Schema.isGreaterThan(0));

export const RelayLimitsSchema = Schema.Struct({
  rooms: PositiveInt,
  clientsPerRoom: PositiveInt,
  connectionsPerAddress: PositiveInt,
  wrongCodesPerMinute: PositiveInt,
  joinsPerMinute: PositiveInt,
  messagesPerSecond: PositiveFinite,
  bytesPerSecond: PositiveFinite,
  inboundBufferBytes: Schema.optionalKey(PositiveInt),
});

export interface RelayLimits {
  readonly rooms: number;
  /** Clients per room, spectators included. */
  readonly clientsPerRoom: number;
  readonly connectionsPerAddress: number;
  /** Wrong codes per address and minute, so that nobody finds rooms by trying. */
  readonly wrongCodesPerMinute: number;
  /** Per address. Whoever joins makes the host send its whole state. */
  readonly joinsPerMinute: number;
  /** Per connection; ten times as much may come in one burst. */
  readonly messagesPerSecond: number;
  readonly bytesPerSecond: number;
  /** Inbound WebSocket queue cap per connection before reader pull. Defaults to the 10-second byte burst, capped at 16 MiB. */
  readonly inboundBufferBytes?: number;
}

const PartialRelayLimitsSchema = Schema.Struct({
  rooms: Schema.optionalKey(PositiveInt),
  clientsPerRoom: Schema.optionalKey(PositiveInt),
  connectionsPerAddress: Schema.optionalKey(PositiveInt),
  wrongCodesPerMinute: Schema.optionalKey(PositiveInt),
  joinsPerMinute: Schema.optionalKey(PositiveInt),
  messagesPerSecond: Schema.optionalKey(PositiveFinite),
  bytesPerSecond: Schema.optionalKey(PositiveFinite),
  inboundBufferBytes: Schema.optionalKey(PositiveInt),
});

export const RelayPortSchema = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 }));

export const RelayOptionsSchema = Schema.Struct({
  port: RelayPortSchema,
  hostname: Schema.NonEmptyString,
  limits: Schema.optionalKey(PartialRelayLimitsSchema),
});

export interface RelayOptions {
  /** 0 picks a free one. */
  readonly port: number;
  readonly hostname: string;
  readonly limits?: Partial<RelayLimits>;
}

/** Raised when starting or configuring the development relay fails. */
export class RelayError extends Schema.TaggedError<RelayError>()("RelayError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `[relay] ${this.detail}`;
  }
}

export interface Relay {
  readonly url: string;
  readonly rooms: number;
}

const DEFAULT_LIMITS: RelayLimits = {
  rooms: 50,
  clientsPerRoom: 20,
  connectionsPerAddress: 50,
  wrongCodesPerMinute: 10,
  joinsPerMinute: 30,
  messagesPerSecond: 2000,
  bytesPerSecond: 1024 * 1024,
};

/** No 0, 1, I, L, O or U: a code is read aloud and typed. */
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 6;
const BURST_SECONDS = 10;
/** A client that takes this much without reading it is too slow to play. */
const MAX_WAITING_BYTES = 16 * 1024 * 1024;

const log = logger("relay");

const decodeRelayOptions = Schema.decodeUnknownResult(RelayOptionsSchema);

const RelayQuerySchema = Schema.Union([
  Schema.Struct({
    role: Schema.Literal("host"),
  }),
  Schema.Struct({
    role: Schema.Literal("client"),
    join: Schema.String,
  }),
]);

const decodeRelayQuery = Schema.decodeUnknownResult(RelayQuerySchema);

interface PeerConnection {
  readonly address: string;
  /** The code of the room to join; undefined opens one. */
  readonly join: string | undefined;
  readonly writer: Socket.Writer;
  room: Room | undefined;
  peer: number;
  messages: number;
  bytes: number;
  refilledAt: number;
  closed: boolean;
}

interface Room {
  readonly code: string;
  readonly host: PeerConnection;
  readonly clients: Map<number, PeerConnection>;
  lastPeer: number;
}

const MAX_TRACKED_ADDRESSES = 4096;

/** Allows each address something `limit` times within a minute, pruning only the queried address in O(1) with bounded LRU capacity. */
function perMinute(limit: number) {
  const byAddress = new Map<string, number[]>();
  const pruneAddress = (address: string, now: number): number[] | undefined => {
    const times = byAddress.get(address);
    if (!times) return undefined;
    const minuteAgo = now - 60_000;
    const recent = times.filter((time) => time > minuteAgo);
    if (recent.length > 0) {
      byAddress.set(address, recent);
      return recent;
    }
    byAddress.delete(address);
    return undefined;
  };
  return {
    isUsedUp(address: string, now: number): boolean {
      const recent = pruneAddress(address, now);
      return (recent?.length ?? 0) >= limit;
    },
    count(address: string, now: number): void {
      const recent = pruneAddress(address, now);
      if (recent) {
        // Refresh insertion order for LRU eviction.
        byAddress.delete(address);
        recent.push(now);
        byAddress.set(address, recent);
        return;
      }
      if (byAddress.size >= MAX_TRACKED_ADDRESSES) {
        const oldest = byAddress.keys().next().value;
        if (oldest !== undefined) byAddress.delete(oldest);
      }
      byAddress.set(address, [now]);
    },
  };
}

function parseQuery(originalUrl: string) {
  const { searchParams } = new URL(originalUrl);
  const join = searchParams.get("join");
  if (join !== null) return decodeRelayQuery({ role: "client", join });
  if (searchParams.has("host")) return decodeRelayQuery({ role: "host" });
  return decodeRelayQuery({ role: "missing" });
}

/**
 * Starts the development relay on `BunHttpServer` + `HttpRouter` + Effect `Socket`, tied to the caller's `Scope`.
 * Closing the `Scope` stops the HTTP server and closes active WebSocket connections cleanly.
 * Not a production service: one process, no accounts, no TLS, no persistence, and limits that only stop accidents.
 */
export const startRelay = Effect.fn("Relay.start")(function* (
  options: RelayOptions,
): Effect.fn.Return<Relay, RelayError, Scope.Scope> {
  const parsed = decodeRelayOptions(options);
  if (Result.isFailure(parsed)) {
    return yield* new RelayError({
      detail: `invalid relay options: ${String(parsed.failure)}`,
    });
  }
  const { port, hostname, limits: changed } = parsed.success;
  const limits: RelayLimits = { ...DEFAULT_LIMITS, ...changed };

  const serverScope = yield* Effect.scope;
  const rooms = new Map<string, Room>();
  const connections = new Map<string, number>();
  const wrongCodes = perMinute(limits.wrongCodesPerMinute);
  const joins = perMinute(limits.joinsPerMinute);
  const writer = new ByteWriter();

  const frame = (type: number, peer: number) => writer.reset().u8(type).u16(peer);
  const sendBytes = (to: PeerConnection, bytes: Uint8Array): Effect.Effect<void> =>
    to.closed ? Effect.void : to.writer.write(bytes).pipe(Effect.ignore);
  const send = (to: PeerConnection, w: ByteWriter): Effect.Effect<void> =>
    sendBytes(to, w.bytes().slice());

  const newCode = () => {
    for (;;) {
      let code = "";
      while (code.length < CODE_LENGTH) {
        const [byte = 255] = crypto.getRandomValues(new Uint8Array(1));
        // The bytes past a multiple of the alphabet would make some letters more likely.
        if (byte < 256 - (256 % ALPHABET.length)) code += ALPHABET[byte % ALPHABET.length];
      }
      if (!rooms.has(code)) return code;
    }
  };

  /** Numbers of clients that left come up again as late as possible: something for them may still be on its way. */
  const newPeer = (room: Room) => {
    do room.lastPeer = (room.lastPeer % 0xffff) + 1;
    while (room.clients.has(room.lastPeer));
    return room.lastPeer;
  };

  /** Tells the peer why, then closes. The connection scope finalizer cleans up the rest. */
  const refuse = (conn: PeerConnection, reason: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (conn.closed) return;
      const bytes = frame(Frame.disconnect, HOST).text(reason).bytes().slice();
      yield* conn.writer.write(bytes).pipe(Effect.ignore);
      conn.closed = true;
      yield* conn.writer.write(new Socket.CloseEvent(1000)).pipe(Effect.ignore);
    });

  const enter = (conn: PeerConnection): Effect.Effect<void> =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const { join, address } = conn;
      if (join === undefined) {
        if (rooms.size >= limits.rooms) return yield* refuse(conn, "the relay is full");
        const room: Room = { code: newCode(), host: conn, clients: new Map(), lastPeer: 0 };
        rooms.set(room.code, room);
        conn.room = room;
        log.info("Room {code} opened, {rooms} in total", { code: room.code, rooms: rooms.size });
        return yield* send(conn, frame(Frame.room, HOST).text(room.code));
      }
      if (wrongCodes.isUsedUp(address, now)) {
        return yield* refuse(conn, "too many wrong codes; wait a minute");
      }
      if (joins.isUsedUp(address, now)) {
        return yield* refuse(conn, "joined too often; wait a minute");
      }
      const room = rooms.get(join.toUpperCase());
      if (!room) {
        wrongCodes.count(address, now);
        return yield* refuse(conn, "there is no room with this code");
      }
      if (room.clients.size >= limits.clientsPerRoom) {
        return yield* refuse(conn, "the room is full");
      }
      joins.count(address, now);
      const peer = newPeer(room);
      conn.room = room;
      conn.peer = peer;
      room.clients.set(peer, conn);
      yield* send(conn, frame(Frame.room, peer).text(room.code));
      yield* send(room.host, frame(Frame.connect, peer));
    });

  const leave = (conn: PeerConnection, reason: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const { room, peer } = conn;
      conn.room = undefined;
      if (!room) return;
      if (room.host === conn) {
        rooms.delete(room.code);
        for (const client of room.clients.values()) {
          client.room = undefined;
          yield* refuse(client, reason);
        }
        log.info("Room {code} closed: {reason}", { code: room.code, reason });
      } else {
        room.clients.delete(peer);
        yield* send(room.host, frame(Frame.disconnect, peer).text(reason));
      }
    });

  const spend = (conn: PeerConnection, bytes: number, now: number): boolean => {
    const seconds = Math.max(0, now - conn.refilledAt) / 1000;
    conn.refilledAt = now;
    const refill = (left: number, rate: number) =>
      Math.min(rate * BURST_SECONDS, left + seconds * rate);
    conn.messages = refill(conn.messages, limits.messagesPerSecond) - 1;
    conn.bytes = refill(conn.bytes, limits.bytesPerSecond) - bytes;
    return conn.messages >= 0 && conn.bytes >= 0;
  };

  const handleMessage = (
    conn: PeerConnection,
    message: Uint8Array | string,
  ): Effect.Effect<void, MalformedMessage> =>
    Effect.gen(function* () {
      if (typeof message === "string") {
        return yield* Effect.fail(new MalformedMessage("text instead of bytes"));
      }
      const now = yield* Clock.currentTimeMillis;
      if (!spend(conn, message.length, now)) {
        return yield* Effect.fail(new MalformedMessage("too much traffic"));
      }
      const { room, peer: from } = conn;
      if (!room) return;
      const decoded = yield* Effect.try({
        try: () => {
          const r = new ByteReader(message);
          const type = r.u8();
          const peer = r.u16();
          const isHost = room.host === conn;
          if (!isHost && peer !== HOST) {
            throw new MalformedMessage("clients only talk to the host");
          }
          if (type === Frame.data) {
            return { kind: "data" as const, isHost, peer, payload: r.raw(r.remaining) };
          }
          if (type === Frame.disconnect) {
            const reason = r.text();
            r.end();
            return { kind: "disconnect" as const, isHost, peer, reason };
          }
          throw new MalformedMessage(`unknown frame ${type}`);
        },
        catch: (error) =>
          error instanceof MalformedMessage ? error : new MalformedMessage(String(error)),
      });

      if (decoded.kind === "data") {
        // A client that just left is nobody's fault.
        const to = decoded.isHost ? room.clients.get(decoded.peer) : room.host;
        if (to) {
          yield* send(to, frame(Frame.data, decoded.isHost ? HOST : from).raw(decoded.payload));
        }
      } else {
        const target =
          decoded.isHost && decoded.peer !== HOST ? room.clients.get(decoded.peer) : conn;
        if (!target) return;
        yield* leave(target, decoded.reason);
        yield* refuse(target, decoded.reason);
      }
    });

  const releaseConnection = (address: string): void => {
    const left = (connections.get(address) ?? 1) - 1;
    if (left > 0) connections.set(address, left);
    else connections.delete(address);
  };

  const runConnection = (
    socket: Socket.Socket,
    address: string,
    join: string | undefined,
    onSlotOwned: () => void,
    releaseSlot: () => void,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* Effect.acquireRelease(Effect.sync(onSlotOwned), () => Effect.sync(releaseSlot));

      const socketWriter = yield* socket.writer;
      const reader = yield* socket.reader;
      const now = yield* Clock.currentTimeMillis;
      const conn: PeerConnection = {
        address,
        join,
        writer: socketWriter,
        room: undefined,
        peer: HOST,
        messages: limits.messagesPerSecond * BURST_SECONDS,
        bytes: limits.bytesPerSecond * BURST_SECONDS,
        refilledAt: now,
        closed: false,
      };
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          conn.closed = true;
          yield* leave(conn, "lost the connection");
        }),
      );

      yield* enter(conn);
      if (conn.closed) return;

      for (;;) {
        const pulled = yield* Effect.result(reader.pull);
        if (pulled._tag === "Failure") {
          if (pulled.failure.reason._tag === "SocketReadError") {
            // Let BunHttpServer finish its synchronous ws.close(1008) before the reader scope finalizer closes the socket.
            yield* Effect.yieldNow;
          }
          return;
        }
        for (const chunk of pulled.success) {
          if (conn.closed) return;
          const result = yield* Effect.result(handleMessage(conn, chunk));
          if (result._tag === "Failure") {
            const reason = `broke the relay protocol: ${result.failure.message}`;
            yield* leave(conn, reason);
            yield* refuse(conn, reason);
            return;
          }
        }
      }
    }).pipe(
      Effect.scoped,
      Effect.catchTag("SocketError", () => Effect.void),
    );

  const inboundHighWaterMark =
    limits.inboundBufferBytes ??
    Math.min(MAX_WAITING_BYTES, Math.ceil(limits.bytesPerSecond * BURST_SECONDS));
  const server = yield* BunHttpServer.make({
    port,
    hostname,
    gracefulShutdownTimeout: "200 millis",
    websocket: {
      maxPayloadLength: MAX_MESSAGE_BYTES + FRAME_HEADER_BYTES,
      backpressureLimit: MAX_WAITING_BYTES,
      closeOnBackpressureLimit: true,
      highWaterMark: inboundHighWaterMark,
      /** Seconds without a message or an answer to a ping. A host that waits for its friends sends nothing. */
      idleTimeout: 30,
      perMessageDeflate: false,
    },
  }).pipe(
    Effect.mapError(
      (cause) =>
        new RelayError({
          detail: `failed to listen on ${hostname}:${port}`,
          cause,
        }),
    ),
  );

  const router = yield* HttpRouter.make;
  yield* router.add("GET", "/", (request) =>
    Effect.gen(function* () {
      const query = parseQuery(request.originalUrl);
      if (Result.isFailure(query)) {
        return HttpServerResponse.text("Connect a WebSocket with ?host or ?join=CODE", {
          status: 400,
        });
      }
      const address = Option.getOrElse(request.remoteAddress, () => "unknown");
      const currentConnections = connections.get(address) ?? 0;
      if (currentConnections >= limits.connectionsPerAddress) {
        return HttpServerResponse.text("Too many connections", { status: 429 });
      }
      // Reserve synchronously before upgrade/fork so concurrent upgrade bursts cannot bypass connectionsPerAddress.
      connections.set(address, currentConnections + 1);
      let released = false;
      const releaseSlot = () => {
        if (released) return;
        released = true;
        releaseConnection(address);
      };
      let slotOwnedByFiber = false;
      return yield* Effect.ensuring(
        Effect.gen(function* () {
          const upgraded = yield* Effect.result(request.upgrade);
          if (upgraded._tag === "Failure") {
            return HttpServerResponse.text("Expected a WebSocket", { status: 426 });
          }
          const join = query.success.role === "client" ? query.success.join : undefined;
          yield* runConnection(
            upgraded.success,
            address,
            join,
            () => {
              slotOwnedByFiber = true;
            },
            releaseSlot,
          ).pipe(Effect.forkIn(serverScope, { startImmediately: true }));
          return HttpServerResponse.empty({ status: 101 });
        }),
        Effect.sync(() => {
          if (!slotOwnedByFiber) {
            releaseSlot();
          }
        }),
      );
    }),
  );

  yield* server.serve(router.asHttpEffect());

  return {
    url: `ws://${String(server.address)}/`,
    get rooms() {
      return rooms.size;
    },
  };
});
