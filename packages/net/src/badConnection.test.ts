import { afterEach, beforeEach, expect, test, vi } from "bun:test";

import {
  badConnection,
  MemoryNetwork,
  type BadConnectionOptions,
  type TransportEvent,
} from "./index";
import type { Transport } from "./transport";

/** A transport that only notes what reaches it, and what it was told to do. */
function wire(options: Partial<BadConnectionOptions>) {
  const sent: string[] = [];
  let tell: (event: TransportEvent) => void = () => {};
  const inner: Transport = {
    lossy: true,
    send: (_peer, [value], reliable) => {
      sent.push(`${reliable ? "r" : "u"}${value}`);
      return "accepted";
    },
    waitingBytes: () => 0,
    disconnect: (peer, reason) => void sent.push(`disconnect ${peer}: ${reason}`),
    onEvent(listener) {
      tell = listener;
      return () => {};
    },
    close: (reason) => void sent.push(`close: ${reason}`),
  };
  const connection = badConnection(inner, { clock: performance, ...options });
  const received: number[] = [];
  connection.onEvent((event) => {
    if (event.type === "message") received.push(event.bytes[0] as number);
  });
  return {
    connection,
    sent,
    received,
    receive: (value: number) => tell({ type: "message", peer: 1, bytes: Uint8Array.of(value) }),
  };
}

const numbers = (count: number) => Array.from({ length: count }, (_, i) => i);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

test("messages get lost and overtake each other, but never the reliable ones", () => {
  const { connection, sent } = wire({ latency: 5, jitter: 25, loss: 0.2, reorder: 0.1 });
  // One buffer for all, as sessions do it.
  const bytes = new Uint8Array(1);
  for (const i of numbers(100)) {
    bytes[0] = i;
    connection.send(1, bytes, i % 2 === 0);
  }
  connection.disconnect(1, "bye");
  vi.runAllTimers();
  const values = (kind: string) => sent.filter((s) => s.startsWith(kind)).map((s) => +s.slice(1));
  expect(values("r")).toEqual(numbers(50).map((i) => i * 2));
  expect(sent.indexOf("disconnect 1: bye")).toBeGreaterThan(sent.indexOf("r98"));
  const unreliable = values("u");
  expect(unreliable.length).toBeGreaterThan(25);
  expect(unreliable.length).toBeLessThan(48);
  expect(unreliable).not.toEqual(unreliable.toSorted((a, b) => a - b));
});

test("an ordered simulator keeps ordinary messages in order over a lossy transport", () => {
  const net = new MemoryNetwork({ lossy: true });
  const host = badConnection(net.host(), { clock: performance, lossy: false });
  const client = net.join();
  const received: number[] = [];
  client.onEvent((event) => {
    if (event.type === "message") received.push(event.bytes[0]!);
  });
  net.advance(0);
  net.conditions = { ...net.conditions, latency: 20, loss: 1 };
  expect(host.send(client.id, Uint8Array.of(1), false)).toBe("accepted");
  vi.runAllTimers();
  net.conditions = { ...net.conditions, latency: 0, loss: 0, duplicate: 1 };
  host.send(client.id, Uint8Array.of(2), false);
  host.send(client.id, Uint8Array.of(3), true);
  vi.runAllTimers();
  net.advance(59);
  expect(received).toEqual([]);
  net.advance(1);
  expect(received).toEqual([1, 2, 3]);
});

test("nothing passes a cut connection, and afterwards the reliable messages arrive in order", () => {
  const { connection, sent, received, receive } = wire({});
  connection.cut();
  for (const i of [1, 2, 3]) {
    connection.send(1, Uint8Array.of(i), true);
    connection.send(1, Uint8Array.of(i), false);
    receive(i);
  }
  vi.advanceTimersByTime(20);
  expect([sent, received]).toEqual([[], []]);
  expect(connection.waitingBytes(1)).toBe(3);
  connection.restore();
  vi.runAllTimers();
  expect(sent).toEqual(["r1", "r2", "r3"]);
  expect(received).toEqual([1, 2, 3]);
});
