import type { PlatformApi } from "@takten/platform";
import { Effect, type Scope } from "effect";

import { ByteReader, ByteWriter, MalformedMessage } from "./bytes";
import { RelayConnectionError } from "./errors";
import { Frame } from "./relayProtocol";
import {
  CONNECTION_TOO_SLOW,
  HOST,
  type PeerId,
  type Transport,
  type TransportEvent,
} from "./transport";

export interface RelayOptions {
  /** `wss://...` of a server that speaks `relayProtocol.ts`, e.g. the development relay. */
  readonly url: string;
  /** The code of the room to join. Without it, this machine opens a new room as its host. */
  readonly join?: string;
  /** Called once the relay let this machine in. The host shows the code to its friends. */
  readonly onRoom?: (code: string) => void;
}

const GIVE_UP_ABOVE_BYTES = 32 * 1024 * 1024;
const WS_SCHEME = /^wss?:\/\//i;

/**
 * Opens one scoped WebSocket to a relay, which passes messages between a host and its clients.
 * Nothing is ever lost or reordered. Closing the owning `Scope` disconnects and releases the socket.
 */
export const relayTransport = Effect.fn("Net.relayTransport")(function* (
  platform: Pick<PlatformApi, "connectSocket">,
  { url, join, onRoom }: RelayOptions,
): Effect.fn.Return<Transport, RelayConnectionError, Scope.Scope> {
  if (!WS_SCHEME.test(url)) {
    return yield* new RelayConnectionError({
      url,
      detail: "relay URL must use the ws:// or wss:// scheme",
    });
  }
  const query = join === undefined ? "host" : `join=${encodeURIComponent(join)}`;
  const targetUrl = `${url}${url.includes("?") ? "&" : "?"}${query}`;
  const socket = yield* platform.connectSocket(targetUrl).pipe(
    Effect.catchDefect((cause) =>
      Effect.fail(
        new RelayConnectionError({
          url: targetUrl,
          detail: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
      ),
    ),
  );

  const listeners = new Set<(event: TransportEvent) => void>();
  const writer = new ByteWriter();
  let ended = false;
  let unsubscribe = () => {};

  const emit = (event: TransportEvent) => {
    if (ended) return;
    if (event.type === "close") ended = true;
    for (const listener of listeners) listener(event);
  };
  const end = (reason: string) => {
    unsubscribe();
    unsubscribe = () => {};
    socket.close();
    emit({ type: "close", reason });
  };
  // Mini games do not tell.
  const waitingBytes = () => socket.bufferedAmount;
  const disconnect = (peer: PeerId, reason: string) => {
    if (socket.state !== "open") return;
    socket.send(writer.reset().u8(Frame.disconnect).u16(peer).text(reason).bytes());
  };

  const read = (r: ByteReader) => {
    const frame = r.u8();
    const peer = r.u16();
    switch (frame) {
      case Frame.room:
        onRoom?.(r.text());
        if (join !== undefined) emit({ type: "connect", peer: HOST });
        return;
      case Frame.connect:
        emit({ type: "connect", peer });
        return;
      case Frame.disconnect:
        if (peer === HOST) end(r.text());
        else emit({ type: "disconnect", peer, reason: r.text() });
        return;
      case Frame.data:
        emit({ type: "message", peer, bytes: r.raw(r.remaining) });
        return;
      default:
        throw new MalformedMessage(`unknown frame ${frame}`);
    }
  };

  unsubscribe = socket.onEvent((event) => {
    if (event.type === "close") {
      unsubscribe();
      unsubscribe = () => {};
      emit({ type: "close", reason: event.error?.message ?? (event.reason || "disconnected") });
    } else if (event.type === "message" && !ended) {
      try {
        if (typeof event.data === "string") throw new MalformedMessage("text instead of bytes");
        read(new ByteReader(event.data));
      } catch (error) {
        if (!(error instanceof MalformedMessage)) throw error;
        end(`the relay broke the protocol: ${error.message}`);
      }
    }
  });

  const transport: Transport = {
    lossy: false,
    send(peer, bytes) {
      if (socket.state !== "open") return "closed";
      const buffered = waitingBytes();
      if (buffered !== undefined && buffered > GIVE_UP_ABOVE_BYTES) {
        end(CONNECTION_TOO_SLOW);
        return "closed";
      }
      if (!bytes.length) return "dropped";
      try {
        socket.send(writer.reset().u8(Frame.data).u16(peer).raw(bytes).bytes());
        return "accepted";
      } catch {
        end("relay send failed");
        return "closed";
      }
    },
    waitingBytes,
    disconnect(peer, reason) {
      disconnect(peer, reason);
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close(reason = "closed") {
      if (ended) return;
      disconnect(HOST, reason);
      end(reason);
    },
  };

  yield* Effect.addFinalizer(() => Effect.sync(() => transport.close("closed")));
  return transport;
});
