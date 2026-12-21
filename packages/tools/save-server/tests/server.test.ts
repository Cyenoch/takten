import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { openCloud, type CloudTransport } from "@takten/save";
import { Progress, edit, twoDevices, value } from "@takten/save/scenarios";
import { device, memoryStorage, openTestSaves, runSave, unreliable } from "@takten/save/testing";
import { TaktenDbMeta } from "@takten/server/db";
import { createBunSqlClient } from "@takten/server/db/bun";
import { Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";

import { SaveServerError, saveServerTransport, signIn, type SaveSession } from "../src/client";
import { createSaveServer, type CreateSaveServerOptions } from "../src/server";

const stops: (() => unknown)[] = [];
afterAll(async () => {
  for (const stop of stops.toReversed()) await stop();
});

async function start(options: Partial<CreateSaveServerOptions> = {}) {
  const scope = Scope.makeUnsafe();
  const { sql, meta } = await Effect.runPromise(
    createBunSqlClient({ dialect: "sqlite" }).pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.provide(Reactivity.layer),
    ),
  );
  const dbLayer = Layer.mergeAll(
    Layer.succeed(SqlClient.SqlClient, sql),
    Layer.succeed(TaktenDbMeta, meta),
  );
  const codes = (code: string) => Effect.succeed(/^code of (.+)$/.exec(code)?.[1]);
  const fetch = createSaveServer({ dbLayer, signIn: codes, ...options });
  await fetch.ready();
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch });
  stops.push(async () => {
    await server.stop(true);
    await fetch.dispose();
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });
  const url = `${server.url.origin}/cloud`;
  return { sql, url, player: (name: string) => runSave(signIn(url, `code of ${name}`)) };
}

async function statusOf<A, E>(effect: Effect.Effect<A, E>): Promise<number | undefined> {
  const error = await Effect.runPromise(effect).then(
    () => undefined,
    (e: unknown) => e,
  );
  if (error !== undefined && !(error instanceof SaveServerError)) throw error;
  return error?.status;
}

let realServer: Promise<Awaited<ReturnType<typeof start>>> | undefined;
let players = 0;
twoDevices(
  "two devices and a real server",
  async () => {
    const real = await (realServer ??= start());
    return unreliable(saveServerTransport(real.url, await real.player(`player ${players++}`)));
  },
  25,
);

describe("a write", () => {
  const race = async (transports: readonly CloudTransport[]) => {
    let expected: string | undefined;
    for (let round = 0; round < 25; round++) {
      const texts = Array.from({ length: 8 }, (_, i) => `${round}/${i}`);
      const results = await Promise.all(
        texts.map((text, i) =>
          runSave(
            (transports[i % transports.length] as CloudTransport).write(
              "run",
              "main",
              text,
              expected,
            ),
          ),
        ),
      );
      const winners = results.flatMap((revision, i) => (revision === undefined ? [] : [i]));
      expect(winners).toHaveLength(1);
      const winner = winners[0] as number;
      const copy = await runSave(transports[0]!.read("run", "main"));
      expect(copy).toEqual({ text: texts[winner] as string, revision: results[winner] as string });
      expected = copy?.revision;
    }
  };

  test("of several devices that know the same save exactly one succeeds", async () => {
    const { url, player } = await start();
    const devices = [await player("ann"), await player("ann")];
    await race(devices.map((session) => saveServerTransport(url, session)));
  });

  test("also when they reach different processes that share the database", async () => {
    const folder = mkdtempSync(join(tmpdir(), "save-server-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    const launch = async () => {
      const main = new URL("../src/main.ts", import.meta.url).pathname;
      const command = [process.execPath, main, "--port", "0", "--database", join(folder, "db")];
      const child = Bun.spawn(command, { stdout: "pipe", stderr: "inherit" });
      stops.push(async () => {
        child.kill();
        await child.exited;
      });
      let output = "";
      for await (const chunk of child.stdout) {
        output += new TextDecoder().decode(chunk);
        const url = /http:\/\/localhost:\d+/.exec(output)?.[0];
        if (url) return url;
      }
      throw new Error(`the server did not start: ${output}`);
    };
    const urls = [await launch(), await launch()];
    const session = await runSave(signIn(urls[0] as string, "ann"));
    await race(urls.map((url) => saveServerTransport(url, session)));
  }, 20_000);

  test("with an old revision is refused, also after the saves of the player were deleted", async () => {
    const { sql, url, player } = await start();
    const ann = saveServerTransport(url, await player("ann"));
    const first = await runSave(ann.write("run", "main", "1", undefined));
    expect(await runSave(ann.write("run", "main", "2", first))).toBeString();
    expect(await runSave(ann.write("run", "main", "3", first))).toBeUndefined();
    await Effect.runPromise(sql`DELETE FROM saves`);
    await runSave(ann.write("run", "main", "new", undefined));
    expect(await runSave(ann.write("run", "main", "3", first))).toBeUndefined();
    expect((await runSave(ann.read("run", "main")))?.text).toBe("new");
  });

  test("keeps any text and tells any names apart", async () => {
    const { url, player } = await start();
    const ann = saveServerTransport(url, await player("ann"));
    const slots = ["a/b", "a", "b", "..", "a b&slot=c", "%2F", "鸡蛋 🥚"];
    for (const slot of slots) await runSave(ann.write("run/x", slot, `{"${slot}\n🥚`, undefined));
    for (const slot of slots) {
      expect((await runSave(ann.read("run/x", slot)))?.text).toBe(`{"${slot}\n🥚`);
    }
    expect([...(await runSave(ann.list("run/x")))].sort()).toEqual([...slots].sort());
    expect(await runSave(ann.list("run"))).toEqual([]);
  });
});

describe("who may read and write", () => {
  test("only the player who is signed in", async () => {
    const { url, player } = await start();
    const [ann, bob] = [await player("ann"), await player("bob")];
    expect([ann.player, bob.player]).toEqual(["ann", "bob"]);
    const [mine, theirs] = [ann, bob].map((s) => saveServerTransport(url, s)) as [
      CloudTransport,
      CloudTransport,
    ];
    const revision = await runSave(mine.write("run", "main", "secret", undefined));
    expect([await runSave(theirs.read("run", "main")), await runSave(theirs.list("run"))]).toEqual([
      undefined,
      [],
    ]);
    expect(await runSave(theirs.write("run", "main", "x", revision))).toBeUndefined();
    await runSave(theirs.write("run", "main", "bob's", undefined));
    expect((await runSave(mine.read("run", "main")))?.text).toBe("secret");
  });

  test("a wrong code and a wrong or expired token are refused, and the next sync says so without losing anything", async () => {
    let now = 0;
    const { url, player } = await start({ now: () => now, sessionDays: 30 });
    expect(await statusOf(signIn(url, "guess"))).toBe(401);
    const session = await player("ann");
    const read = (s: SaveSession) => saveServerTransport(url, s).read("run", "main");
    expect(await statusOf(read({ ...session, token: `${session.token}x` }))).toBe(401);
    expect(await statusOf(read({ ...session, token: "" }))).toBe(401);
    now = 30 * 86_400_000 - 1;
    expect(await statusOf(read(session))).toBeUndefined();

    const phone = device({ transport: saveServerTransport(url, session) });
    await edit(phone.store, (d) => void (d.wins = 3));
    now++;
    expect(await runSave(phone.cloud.sync(Progress))).toMatchObject({
      status: "failed",
      error: { status: 401 },
    });
    const again = openCloud(phone.store, saveServerTransport(url, await player("ann")));
    expect((await runSave(again.sync(Progress))).status).toBe("synced");
    expect((await value(phone.store))?.wins).toBe(3);
  });

  test("the database does not contain the tokens", async () => {
    const { sql, player } = await start();
    const { token } = await player("ann");
    const rows = await Effect.runPromise(
      sql<{ readonly token_hash: string; readonly player: string }>`
        SELECT token_hash, player FROM save_sessions
      `,
    );
    expect(JSON.stringify(rows)).not.toContain(token);
  });
});

describe("limits", () => {
  test("a save, the saves of a player and their number", async () => {
    const limits = { saveBytes: 100, playerBytes: 250, saves: 3 };
    const { url, player } = await start({ limits });
    const ann = saveServerTransport(url, await player("ann"));
    const write = (slot: string, text: string, expected?: string) =>
      statusOf(ann.write("run", slot, text, expected));
    // Bytes, not characters.
    expect(await write("a", "蛋".repeat(34))).toBe(413);
    expect(await write("a", "蛋".repeat(33))).toBeUndefined();
    expect(await write("b", "x".repeat(100))).toBeUndefined();
    expect(await write("c", "x".repeat(60))).toBe(507);
    expect(await write("c", "x")).toBeUndefined();
    expect(await write("d", "x")).toBe(507);
    // Others are not affected, and what is there can still be replaced.
    const bob = saveServerTransport(url, await player("bob"));
    expect(await statusOf(bob.write("run", "d", "x", undefined))).toBeUndefined();
    expect(await write("a", "y", (await runSave(ann.read("run", "a")))?.revision)).toBeUndefined();
    expect((await runSave(ann.read("run", "a")))?.text).toBe("y");
  });

  test("a body without a length is not read to its end", async () => {
    const { url, player } = await start({ limits: { saveBytes: 1000 } });
    const { token } = await player("ann");
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await Bun.sleep(1);
        sent += 1000;
        if (sent > 5_000_000) controller.close();
        else controller.enqueue(new Uint8Array(1000).fill(97));
      },
    });
    const response = await fetch(`${url}/save?kind=run&slot=a`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}` },
      body,
    });
    expect(response.status).toBe(413);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(sent).toBeLessThan(1_000_000);
  });
});

test("an answer that is not the server's is an error, not an empty cloud", async () => {
  const session = { player: "ann", token: "t" };
  const memory = memoryStorage();
  const store = openTestSaves(memory, "ann", { now: () => 1, onError: () => {} });
  await edit(store, (d) => void (d.wins = 1));
  for (const reply of [
    { status: 200, text: "<html>Sign in to the Wi-Fi</html>" },
    { status: 200, text: "{}" },
    { status: 404, text: '{"error":"gone"}' },
    { status: 502, text: "" },
  ]) {
    const sent: string[] = [];
    const transport = saveServerTransport("http://x", session, ({ method }) =>
      Effect.sync(() => {
        sent.push(method);
        return reply;
      }),
    );
    expect((await runSave(openCloud(store, transport).sync(Progress))).status).toBe("failed");
    expect(sent).toEqual(["GET"]);
  }
});

test("aborting a prefixed /cloud/login request interrupts signIn and creates no session, and 400/404 carry Cache-Control: no-store", async () => {
  const started = Deferred.makeUnsafe<void>();
  const { sql, url, player } = await start({
    signIn: () =>
      Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined);
        return yield* Effect.never;
      }),
  });
  const controller = new AbortController();
  const pending = fetch(`${url}/login`, {
    method: "POST",
    body: "code of ann",
    signal: controller.signal,
  }).catch(() => undefined);
  await Effect.runPromise(Deferred.await(started));
  controller.abort();
  await pending;
  expect(
    await Effect.runPromise(
      sql<{ readonly token_hash: string; readonly player: string }>`
        SELECT token_hash, player FROM save_sessions
      `,
    ),
  ).toEqual([]);

  const realServer = await start();
  const { token } = await realServer.player("ann");
  // Framework 400 (missing required query param `kind`) and 404 (unknown route) both include Cache-Control: no-store.
  const badQuery = await fetch(`${realServer.url}/saves`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(badQuery.status).toBe(400);
  expect(badQuery.headers.get("cache-control")).toBe("no-store");

  const notFound = await fetch(`${realServer.url}/does-not-exist`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(notFound.status).toBe(404);
  expect(notFound.headers.get("cache-control")).toBe("no-store");
  void player;
});

test("custom Send adapters obey the 15-second timeout budget under TestClock", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const neverSend = () => Effect.never;

      const loginFiber = yield* Effect.forkChild(signIn("http://x", "code", neverSend));
      yield* TestClock.adjust("15 seconds");
      const loginExit = yield* Fiber.await(loginFiber);
      expect(Exit.isFailure(loginExit)).toBe(true);

      const transport = saveServerTransport("http://x", { player: "ann", token: "t" }, neverSend);
      for (const op of [
        transport.list("run"),
        transport.read("run", "main"),
        transport.write("run", "main", "body", undefined),
      ]) {
        const fiber = yield* Effect.forkChild(op);
        yield* TestClock.adjust("15 seconds");
        const exit = yield* Fiber.await(fiber);
        expect(Exit.isFailure(exit)).toBe(true);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
