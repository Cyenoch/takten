import type { PlatformSocket, SocketEvent } from "@takten/platform";
import { Effect, type Scope } from "effect";

/** The web platform's socket without its canvas. */
export function connectSocket(url: string): Effect.Effect<PlatformSocket, never, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.sync((): PlatformSocket => {
      const socket = new WebSocket(url);
      socket.binaryType = "arraybuffer";
      const listeners = new Set<(event: SocketEvent) => void>();
      const emit = (event: SocketEvent) => listeners.forEach((listener) => listener(event));
      socket.onopen = () => emit({ type: "open", protocol: "" });
      socket.onmessage = ({ data }) =>
        emit({ type: "message", data: typeof data === "string" ? data : new Uint8Array(data) });
      socket.onclose = ({ code, reason }) => emit({ type: "close", code, reason });
      return {
        get protocol() {
          return socket.protocol || undefined;
        },
        get state() {
          return socket.readyState === 0
            ? "connecting"
            : socket.readyState === 1
              ? "open"
              : "closed";
        },
        get bufferedAmount() {
          return socket.bufferedAmount;
        },
        send: (data) => void socket.send(typeof data === "string" ? data : data.slice()),
        close: (code, reason) => socket.close(code, reason),
        onEvent(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    }),
    (socket) => Effect.sync(() => socket.close()),
  );
}
