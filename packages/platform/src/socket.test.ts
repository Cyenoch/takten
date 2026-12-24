import { expect, test } from "bun:test";
import { createSocket } from "./socket";
import type { SocketEvent } from "./types";

test("a host throwing on both send and close reports one sanitized failure", async () => {
  const socket = createSocket("wss://play.example.org/private?ticket=hidden", (sink) => {
    sink.opened("takten.v1");
    return {
      bufferedAmount: undefined,
      send() {
        throw new Error("host send private");
      },
      close() {
        throw new Error("host close private");
      },
    };
  });
  const events: SocketEvent[] = [];
  socket.onEvent((event) => events.push(event));
  await Promise.resolve();
  expect(() => socket.send(Uint8Array.of(1))).toThrow(
    "[platform] send to wss://play.example.org failed",
  );
  await Promise.resolve();
  expect(socket.state).toBe("closed");
  expect(events.map((event) => event.type)).toEqual(["open", "close"]);
  const last = events.at(-1);
  expect(last?.type === "close" && last.error?.message).toBe(
    "[platform] send to wss://play.example.org failed",
  );
});
