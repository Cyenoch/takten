import { PlatformError, utf8Length } from "@takten/platform";
import { Effect, Exit, Scope } from "effect";

import { openCloud, type CloudCopy, type CloudOptions, type CloudTransport } from "./cloud";
import type { SaveHost } from "./directory";
import { openSaves, type StoreOptions } from "./store";

/**
 * After `budget` writes or removals, the next set can leave half its text behind and subsequent mutations fail.
 */
export function memoryStorage(failedSet: "torn" | "atomic" = "torn") {
  const texts = new Map<string, string>();
  const state = {
    texts,
    budget: Infinity,
    capacity: Infinity,
    /** Simulates a host per-key byte limit (e.g. WeChat 1 MB single-key limit). */
    maxKeyBytes: Infinity,
    writes: 0,
  };
  const spend = () => {
    if (state.budget < 0) throw new Error("killed");
    state.writes++;
    return state.budget-- > 0;
  };
  const storage: SaveHost["storage"] = {
    get: (key) => Effect.sync(() => texts.get(key) ?? null),
    set: (key, value) =>
      Effect.try({
        try: () => {
          const whole = spend();
          if (utf8Length(value) > state.maxKeyBytes) {
            throw new PlatformError({
              detail: `setStorage:fail exceed storage item max length`,
              reason: "item-too-large",
            });
          }
          let size = value.length;
          for (const [k, text] of texts) if (k !== key) size += text.length;
          if (size > state.capacity) {
            throw new PlatformError({
              detail: "no room",
              reason: "quota",
              cause: Object.assign(new Error("no room"), { name: "QuotaExceededError" }),
            });
          }
          if (whole) {
            texts.set(key, value);
          } else {
            if (failedSet === "torn") {
              texts.set(key, value.slice(0, value.length / 2));
            }
            throw new Error("killed");
          }
        },
        catch: (cause) =>
          cause instanceof PlatformError
            ? cause
            : new PlatformError({
                detail: cause instanceof Error ? cause.message : String(cause),
                reason: "io",
                cause,
              }),
      }),
    remove: (key) =>
      Effect.try({
        try: () => {
          if (!spend()) throw new Error("killed");
          texts.delete(key);
        },
        catch: (cause) =>
          new PlatformError({
            detail: cause instanceof Error ? cause.message : String(cause),
            reason: "io",
            cause,
          }),
      }),
  };
  return Object.assign(state, { storage });
}

let clock = 0;

type Problem = "request" | "reply" | "late" | undefined;

/** An unreliable connection: `fail` is asked before every call and decides what goes wrong with it. */
export function unreliable(to: CloudTransport) {
  const state = {
    /** Uploads that were accepted. */
    writes: 0,
    fail: (): Problem => undefined,
    /** Uploads that arrive when these are called. */
    late: [] as (() => Promise<void>)[],
    /** Runs while a device waits for the answer to a read. */
    reading: async () => {},
  };
  const write = (
    kind: string,
    slot: string,
    text: string,
    expected: string | undefined,
  ): Effect.Effect<string | undefined, unknown> =>
    to.write(kind, slot, text, expected).pipe(
      Effect.tap((revision) =>
        Effect.sync(() => {
          if (revision !== undefined) state.writes++;
        }),
      ),
    );
  const transport: CloudTransport = {
    list: (kind) => to.list(kind),
    read: (kind, slot) =>
      Effect.gen(function* () {
        if (state.fail()) return yield* Effect.fail(new Error("offline"));
        const copy = yield* to.read(kind, slot);
        yield* Effect.promise(() => state.reading());
        return copy;
      }),
    write: (kind, slot, text, expected) =>
      Effect.gen(function* () {
        const problem = state.fail();
        if (problem === "late") {
          state.late.push(async () => {
            await Effect.runPromise(write(kind, slot, text, expected));
          });
        }
        if (problem === "request" || problem === "late") {
          return yield* Effect.fail(new Error("offline"));
        }
        const result = yield* write(kind, slot, text, expected);
        if (problem === "reply") return yield* Effect.fail(new Error("connection lost"));
        return result;
      }),
  };
  return Object.assign(state, {
    transport,
    async deliver() {
      for (const arrive of state.late.splice(0)) await arrive();
    },
  });
}

/** A server in memory, behind an unreliable connection. */
export function server() {
  const copies = new Map<string, CloudCopy>();
  let revision = 0;
  const cloud = unreliable({
    list: (kind) =>
      Effect.sync(() =>
        [...copies.keys()]
          .filter((k) => k.startsWith(`${kind}/`))
          .map((k) => k.slice(kind.length + 1)),
      ),
    read: (kind, slot) => Effect.sync(() => copies.get(`${kind}/${slot}`)),
    write: (kind, slot, text, expected) =>
      Effect.sync(() => {
        const key = `${kind}/${slot}`;
        if (copies.get(key)?.revision !== expected) return undefined;
        copies.set(key, { text, revision: `r${++revision}` });
        return `r${revision}`;
      }),
  });
  return Object.assign(cloud, { copies });
}

/** Test helper: opens a store synchronously in a managed scope for unit tests. */
export function openTestSaves(host: SaveHost, profile: string, options: StoreOptions) {
  const scope = Scope.makeUnsafe();
  const store = Effect.runSync(openSaves(host, profile, options).pipe(Scope.provide(scope)));
  return Object.assign(store, {
    dispose: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  });
}

/** Runs a save Effect to a Promise for test assertions. */
export const runSave = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

/** One player's device; `open` starts the game again. */
export function device(
  cloud: { readonly transport: CloudTransport },
  options: Partial<StoreOptions> = {},
  cloudOptions?: CloudOptions,
) {
  const memory = memoryStorage();
  const open = () => {
    const store = openTestSaves(memory, "ann", {
      now: () => ++clock,
      onError: () => {},
      ...options,
    });
    return { store, cloud: openCloud(store, cloud.transport, cloudOptions) };
  };
  return { memory, open, ...open() };
}
