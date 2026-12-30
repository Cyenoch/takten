import { DEVICE_TRACE_LIMITS as limits } from "@takten/debug";
import { utf8ByteLength } from "@takten/ecs";
import { hasWsAuthToken, type EffectSocket, type ServerServiceShape } from "@takten/tools-host";
import { Effect } from "effect";
import { DEVICE_PROTOCOL, DEVICE_ROUTE, decodeDeviceTrace } from "./runtime/deviceProtocol";

/** A single-use, read-only handoff. No commands, URLs or code supplied by either peer are forwarded. */
export function registerDeviceRoutes(
  server: ServerServiceShape,
  token: string,
  editorOrigin: string,
) {
  return Effect.gen(function* () {
    if (!/^[a-zA-Z0-9_-]{32,128}$/.test(token))
      return yield* Effect.fail(new Error("[trace] expected a fresh pairing token"));
    type Side = "device" | "editor";
    const sockets: Partial<Record<Side, EffectSocket<Side>>> = {};
    const run = crypto.randomUUID();
    let phase: "pairing" | "recording" | "stopping" | "closed" = "pairing";
    let timer: ReturnType<typeof setTimeout>;
    function close(reason: string) {
      if (phase === "closed") return;
      phase = "closed";
      clearTimeout(timer);
      sockets.device?.close(1000, reason);
      sockets.editor?.close(1000, reason);
    }
    timer = setTimeout(() => close("pairing expired"), 120_000);
    yield* Effect.addFinalizer(() => Effect.sync(() => close("server stopped")));
    yield* server.socket<Side>(
      DEVICE_ROUTE + "/*",
      {
        protocol: DEVICE_PROTOCOL,
        maxQueuedBytes: limits.bytes,
        maxQueuedMessages: 2,
        upgrade(request, side) {
          if (
            (side !== "device" && side !== "editor") ||
            !hasWsAuthToken(request, DEVICE_PROTOCOL, token)
          )
            return new Response(null, { status: 403 });
          const origin = request.headers.get("origin");
          if (
            side === "editor"
              ? origin !== editorOrigin
              : origin !== null && origin !== new URL(request.url).origin
          )
            return new Response(null, { status: 403 });
          if (phase !== "pairing" || sockets[side]) return new Response(null, { status: 409 });
          return side;
        },
        open(socket) {
          if (phase !== "pairing" || sockets[socket.data]) return socket.close(1008, "expired");
          sockets[socket.data] = socket;
          if (sockets.device && sockets.editor) {
            phase = "recording";
            clearTimeout(timer);
            timer = setTimeout(() => close("capture expired"), limits.durationMs + 5000);
            sockets.editor.send("attached " + run);
            sockets.device.send("attach " + run);
          }
        },
        message(socket, raw) {
          if (sockets[socket.data] !== socket || phase === "closed") return;
          if (socket.data === "editor" && raw === "stop" && phase === "recording") {
            phase = "stopping";
            sockets.device?.send("stop");
            return;
          }
          if (
            socket.data !== "device" ||
            phase === "pairing" ||
            typeof raw !== "string" ||
            utf8ByteLength(raw) > limits.bytes
          )
            return close("invalid transfer");
          try {
            if (decodeDeviceTrace(raw).run !== run) return close("stale capture");
          } catch {
            return close("invalid trace");
          }
          sockets.editor?.send(raw);
          close("complete");
        },
        close(socket) {
          if (sockets[socket.data] === socket) close("peer disconnected");
        },
      },
      "device-frames",
    );
  });
}
