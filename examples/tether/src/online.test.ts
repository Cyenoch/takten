import { expect, test } from "bun:test";
import { startRelay } from "@takten/relay";
import { Effect, Exit, Scope } from "effect";

import { WINS } from "./match";

interface Result {
  readonly hashes: readonly (readonly [step: number, hash: number])[];
  readonly seats: readonly number[];
  readonly desyncs: number;
  readonly rollbacks: number;
  readonly interruptedAt?: readonly number[];
  readonly resumedAt?: readonly number[];
  readonly matchScore: readonly number[];
  readonly rematch: { readonly round: number; readonly score: readonly number[] };
}

/** Times faster than real time, and the delays with it. */
const SPEED = 5;

function startPlayer(url: string, seat: number, room?: string) {
  const found = {
    room: Promise.withResolvers<string>(),
    result: Promise.withResolvers<Result>(),
  };
  const args = [url, seat, SPEED, ...(room === undefined ? [] : [room])].map(String);
  const child = Bun.spawn(["bun", `${import.meta.dir}/netPlayer.ts`, ...args], {
    stdout: "pipe",
    stderr: "inherit",
  });
  void (async () => {
    let text = "";
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      text += decoder.decode(chunk, { stream: true });
      const lines = text.split("\n");
      text = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("{")) continue;
        const message = JSON.parse(line) as { room?: string; result?: Result };
        if (message.room !== undefined) found.room.resolve(message.room);
        if (message.result) found.result.resolve(message.result);
      }
    }
    const ended = new Error(`player ${seat} ended early with code ${await child.exited}`);
    found.room.reject(ended);
    found.result.reject(ended);
  })();
  return { child, room: found.room.promise, result: found.result.promise };
}

test("two processes play a match and a rematch over the relay, with loss and a lost connection, and agree on every step", async () => {
  // The whole match at several times the speed is more than the relay allows one player.
  const limits = { messagesPerSecond: 20_000, bytesPerSecond: 16 * 1024 * 1024 };
  const relayScope = Scope.makeUnsafe();
  const relay = await Effect.runPromise(
    startRelay({ port: 0, hostname: "localhost", limits }).pipe(Scope.provide(relayScope)),
  );
  const host = startPlayer(relay.url, 0);
  let client: ReturnType<typeof startPlayer> | undefined;
  try {
    client = startPlayer(relay.url, 1, await host.room);
    const [a, b] = await Promise.all([host.result, client.result]);

    // The same seat before and after the client was offline; the fight stopped and went on with the same score.
    expect(b.seats).toEqual([1, 1]);
    expect(a.interruptedAt).toBeDefined();
    expect(a.resumedAt).toEqual(a.interruptedAt as number[]);
    expect(Math.max(...a.matchScore)).toBe(WINS);
    expect(b.matchScore).toEqual(a.matchScore);
    expect(a.rematch).toEqual({ round: 1, score: [0, 0] });

    // Guesses were wrong, or equal hashes would prove nothing. No machine had to be repaired.
    for (const { rollbacks, desyncs } of [a, b]) {
      expect(rollbacks).toBeGreaterThan(50);
      expect(desyncs).toBe(0);
    }
    const ofHost = new Map(a.hashes);
    const common = b.hashes.filter(([step]) => ofHost.has(step));
    expect(common.length).toBeGreaterThan(b.hashes.length * 0.9);
    expect(common.filter(([step, hash]) => ofHost.get(step) !== hash)).toEqual([]);
  } finally {
    host.child.kill();
    client?.child.kill();
    await Effect.runPromise(Scope.close(relayScope, Exit.void));
  }
}, 180_000);
