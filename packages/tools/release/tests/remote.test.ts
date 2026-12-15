import { expect, test } from "bun:test";
import { remoteName } from "@takten/build";
import { Effect } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import type { Manifest } from "../src/manifest";
import { missingOnServer } from "../src/remote";

const runMissing = (manifest: Manifest) =>
  Effect.runPromise(missingOnServer(manifest).pipe(Effect.provide(FetchHttpClient.layer)));

test("a server that does not answer is named", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const url = server.url.href;
  await server.stop(true);
  const files = [{ name: "a.png", asset: "cave/a.png", bytes: 1 }];
  const manifest = { remote: { url, files } } as unknown as Manifest;
  await expect(runMissing(manifest)).rejects.toThrow(`[release] ${url}a.png (cave/a.png): `);
});

test("files that the game would not accept from its server are found before an upload", async () => {
  const names = ["good", "other", "short", "gone"].map((text) =>
    remoteName(new TextEncoder().encode(`${text} file`), ".txt"),
  );
  const [good = "", other = "", short = "", gone = ""] = names;
  const answers: Record<string, string> = {
    [good]: "good file",
    // As a server that answers every address with its start page, which can have the right size.
    [other]: "<b>hi</b>.",
    [short]: "short",
  };
  await using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const text = answers[new URL(request.url).pathname.slice(1)];
      return new Response(text, { status: text === undefined ? 404 : 200 });
    },
  });
  const url = server.url.href;
  const files = names.map((name, i) => ({ name, asset: `cave/${i}.txt`, bytes: 10 }));
  expect(await runMissing({ remote: { url, files } } as unknown as Manifest)).toEqual([
    `${url}${other} (cave/1.txt): got 10 bytes that are not this file`,
    `${url}${short} (cave/2.txt): got 5 bytes that are not this file`,
    `${url}${gone} (cave/3.txt): HTTP 404`,
  ]);
});

test("missingOnServer runs against an injected Effect HttpClient service without touching the network", async () => {
  const goodContent = new TextEncoder().encode("verified remote asset");
  const goodName = remoteName(goodContent, ".bin");
  const url = "https://mock.cdn.invalid/game/";
  const mockClient = HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        request.url === `${url}${goodName}`
          ? new Response(goodContent, { status: 200 })
          : new Response(null, { status: 404 }),
      ),
    ),
  );
  const manifest = {
    remote: {
      url,
      files: [
        { name: goodName, asset: "ok.bin", bytes: goodContent.length },
        { name: "missing.bin", asset: "missing.bin", bytes: 4 },
      ],
    },
  } as unknown as Manifest;
  const result = await Effect.runPromise(
    missingOnServer(manifest).pipe(Effect.provideService(HttpClient.HttpClient, mockClient)),
  );
  expect(result).toEqual([`${url}missing.bin (missing.bin): HTTP 404`]);
});

test("missingOnServer returns immediately on non-200 responses even when the body stream never closes", async () => {
  await using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      const neverEnding = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("not found"));
        },
      });
      return new Response(neverEnding, { status: 404 });
    },
  });
  const url = server.url.href;
  const manifest = {
    remote: {
      url,
      files: [{ name: "missing.bin", asset: "cave/missing.bin", bytes: 4 }],
    },
  } as unknown as Manifest;

  const start = performance.now();
  const result = await runMissing(manifest);
  const elapsed = performance.now() - start;
  expect(result).toEqual([`${url}missing.bin (cave/missing.bin): HTTP 404`]);
  expect(elapsed).toBeLessThan(2_000);
});

test("missingOnServer times out a stalled 200 response body instead of hanging forever", async () => {
  await using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      const stalled = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
        },
      });
      return new Response(stalled, { status: 200 });
    },
  });
  const url = server.url.href;
  const manifest = {
    remote: {
      url,
      files: [{ name: "stalled.bin", asset: "cave/stalled.bin", bytes: 4 }],
    },
  } as unknown as Manifest;

  await expect(
    Effect.runPromise(
      missingOnServer(manifest, { timeoutMs: 80 }).pipe(Effect.provide(FetchHttpClient.layer)),
    ),
  ).rejects.toThrow(/timed out after 80 ms/);
});
