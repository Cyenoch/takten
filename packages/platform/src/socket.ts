import { Emitter } from "./emitter";
import type { PlatformSocket, SocketEvent, SocketState } from "./types";
import { utf8Length } from "./utf8";

/** What a target reports about its connection. Calls after the end are ignored. */
export interface SocketSink {
  opened(protocol: string): void;
  message(data: ArrayBuffer | string): void;
  /** The far end closed. */
  closed(code: number, reason: string): void;
  /** `hostMessage` may quote the URL; only its origin is kept. */
  failed(hostMessage: string): void;
}

/** The target's side of a socket. */
export interface SocketTransport {
  readonly bufferedAmount: number | undefined;
  send(data: ArrayBuffer | string): void;
  close(code: number, reason: string): void;
}

export interface OwnedSocket extends PlatformSocket {
  /** Closes it as the platform goes away. */
  shutdown(): void;
}

/** `wss://example.com:8443`: all an error may tell of a URL. Its path, query and user can hold a token. */
export function originOf(url: string): string {
  const match = /^([a-z][\w+.-]*:\/\/)(?:[^@/?#]*@)?([^/?#]*)/i.exec(url);
  return match ? `${match[1]}${match[2]}` : "a URL without a scheme";
}

/** The rules every target shares: event order, exactly one close, copies of sent bytes, errors without URLs. */
export function createSocket(
  url: string,
  connect: (sink: SocketSink) => SocketTransport,
): OwnedSocket {
  const origin = originOf(url);
  if (!/^wss?:\/\//i.test(url)) {
    throw new Error(`[platform] a socket needs a ws:// or wss:// URL, not ${origin}`);
  }
  const events = new Emitter<SocketEvent>();
  let selected: string | undefined;
  let state: SocketState = "connecting";
  // Held until `connectSocket` has returned, so that a listener added at once misses nothing.
  let held: SocketEvent[] | undefined = [];
  const deliver = (event: SocketEvent) => {
    if (held) held.push(event);
    else events.emit(event);
  };
  void Promise.resolve().then(() => {
    const due = held ?? [];
    held = undefined;
    for (const event of due) events.emit(event);
  });

  const finish = (event: Extract<SocketEvent, { type: "close" }>, later = false) => {
    if (state === "closed") return;
    state = "closed";
    if (later) void Promise.resolve().then(() => deliver(event));
    else deliver(event);
  };
  let transport: SocketTransport | undefined;
  try {
    transport = connect({
      opened(protocol) {
        if (state !== "connecting") return;
        selected = protocol || undefined;
        state = "open";
        deliver({ type: "open", protocol });
      },
      message(data) {
        if (state !== "open") return;
        deliver({ type: "message", data: typeof data === "string" ? data : new Uint8Array(data) });
      },
      closed: (code, reason) => finish({ type: "close", code, reason }),
      failed() {
        const error = new Error(`[platform] the connection to ${origin} failed`);
        finish({ type: "close", code: 1006, reason: "", error });
      },
    });
  } catch {
    const error = new Error(`[platform] the connection to ${origin} failed`);
    finish({ type: "close", code: 1006, reason: "", error });
  }

  return {
    get protocol() {
      return selected;
    },
    get state() {
      return state;
    },
    get bufferedAmount() {
      return transport?.bufferedAmount;
    },
    send(data) {
      if (!transport || state !== "open") {
        throw new Error(`[platform] cannot send to ${origin}: the socket is ${state}`);
      }
      // A copy of just the viewed bytes: mini games take whole ArrayBuffers, and the caller reuses its buffer.
      try {
        transport.send(typeof data === "string" ? data : new Uint8Array(data).buffer);
      } catch {
        const error = new Error(`[platform] send to ${origin} failed`);
        finish({ type: "close", code: 1006, reason: "", error }, true);
        try {
          transport.close(1000, "");
        } catch {
          // A second host failure can contain credentials. Keep the sanitized send error.
        }
        throw error;
      }
    },
    close(code = 1000, reason = "") {
      if (code !== 1000 && !(code >= 3000 && code <= 4999)) {
        throw new Error(`[platform] close code ${code} for ${origin}: use 1000 or 3000-4999`);
      }
      if (utf8Length(reason) > 123) {
        throw new Error(`[platform] close reason for ${origin} is longer than 123 bytes`);
      }
      if (state === "closed") return;
      transport?.close(code, reason);
      finish({ type: "close", code, reason }, true);
    },
    onEvent: (listener) => events.on(listener),
    shutdown() {
      if (state === "closed") return;
      transport?.close(1000, "");
      finish({ type: "close", code: 1001, reason: "the platform was disposed" }, true);
    },
  };
}

/** Sockets a platform closes when it is disposed. */
export function createSocketSet(): {
  add(socket: OwnedSocket): OwnedSocket;
  dispose(): void;
} {
  const open = new Set<OwnedSocket>();
  return {
    add(socket) {
      open.add(socket);
      socket.onEvent((event) => {
        if (event.type === "close") open.delete(socket);
      });
      return socket;
    },
    dispose() {
      for (const socket of open) socket.shutdown();
      open.clear();
    },
  };
}

export function browserSocket(
  url: string,
  protocols: readonly string[],
): (sink: SocketSink) => SocketTransport {
  return (sink) => {
    const socket = new WebSocket(url, [...protocols]);
    socket.binaryType = "arraybuffer";
    socket.onopen = () => sink.opened(socket.protocol);
    socket.onmessage = ({ data }: MessageEvent<ArrayBuffer | string>) => sink.message(data);
    // Browsers keep the cause to themselves; a close with 1006 follows and is ignored.
    socket.onerror = () => sink.failed("");
    socket.onclose = ({ code, reason }) => sink.closed(code, reason);
    return {
      get bufferedAmount() {
        return socket.bufferedAmount;
      },
      send: (data) => socket.send(data),
      close: (code, reason) => socket.close(code, reason),
    };
  };
}
