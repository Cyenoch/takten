import { describe, expect, test } from "bun:test";
import { Effect, Exit, Fiber } from "effect";

import { DownloadError } from "./downloadError";
import { PlatformError } from "./errors";
import { createFetchHttpSend } from "./fetchHttp";
import { headlessPlatform } from "./headless";
import { Platform, type PlatformHttpRequest } from "./types";

describe("Platform.httpSend (fetch-backed web & headless)", () => {
  test("sends GET, POST, PUT, DELETE with normalized lowercase headers and text/arraybuffer bodies", async () => {
    const seen: { url: string; method: string; body: unknown; headers: unknown }[] = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seen.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body,
        headers: init?.headers,
      });
      if (url.endsWith("/bin")) {
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { "X-Custom": "bin-ok" },
        });
      }
      return new Response(JSON.stringify({ ok: true, method: init?.method }), {
        status: init?.method === "POST" ? 201 : 200,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }) as typeof fetch;

    const send = createFetchHttpSend("[test]", mockFetch);

    const getRes = await Effect.runPromise(send({ url: "https://api.test/items" }));
    expect(getRes.statusCode).toBe(200);
    expect(getRes.header["content-type"]).toBe("application/json");
    expect(getRes.header["cache-control"]).toBe("no-store");

    const postRes = await Effect.runPromise(
      send({
        url: "https://api.test/items",
        method: "POST",
        header: { "content-type": "application/json", authorization: "Bearer tok" },
        data: JSON.stringify({ name: "egg" }),
      }),
    );
    expect(postRes.statusCode).toBe(201);

    const putRes = await Effect.runPromise(
      send({
        url: "https://api.test/items/1",
        method: "PUT",
        data: JSON.stringify({ name: "egg2" }),
      }),
    );
    expect(putRes.statusCode).toBe(200);

    const delRes = await Effect.runPromise(
      send({ url: "https://api.test/items/1", method: "DELETE" }),
    );
    expect(delRes.statusCode).toBe(200);

    const binRes = await Effect.runPromise(
      send({ url: "https://api.test/bin", responseType: "arraybuffer" }),
    );
    expect(binRes.data).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint8Array(binRes.data as ArrayBuffer))).toEqual([1, 2, 3, 4]);
    expect(binRes.header["x-custom"]).toBe("bin-ok");

    expect(seen.map((s) => s.method)).toEqual(["GET", "POST", "PUT", "DELETE", "GET"]);
    expect(seen[1]?.body).toBe('{"name":"egg"}');
    expect(seen[3]?.body).toBeUndefined();
  });

  test("rejects PATCH and GET/DELETE with body via PlatformError", async () => {
    const send = createFetchHttpSend(
      "[test]",
      (async () => new Response("ok")) as unknown as typeof fetch,
    );

    const patchExit = await Effect.runPromiseExit(
      send({ url: "https://api.test/x", method: "PATCH" } as unknown as PlatformHttpRequest),
    );
    expect(Exit.isFailure(patchExit)).toBe(true);
    if (Exit.isFailure(patchExit)) {
      expect(
        patchExit.cause.reasons[0]?._tag === "Fail" && patchExit.cause.reasons[0].error,
      ).toBeInstanceOf(PlatformError);
    }

    const delBodyExit = await Effect.runPromiseExit(
      send({
        url: "https://api.test/x",
        method: "DELETE",
        data: "nope",
      } as unknown as PlatformHttpRequest),
    );
    expect(Exit.isFailure(delBodyExit)).toBe(true);

    const getBodyExit = await Effect.runPromiseExit(
      send({
        url: "https://api.test/x",
        method: "GET",
        data: "nope",
      } as unknown as PlatformHttpRequest),
    );
    expect(Exit.isFailure(getBodyExit)).toBe(true);

    // Non-string POST/PUT payload (e.g. raw Uint8Array bypassing TS) is rejected at runtime.
    const binBodyExit = await Effect.runPromiseExit(
      send({
        url: "https://api.test/x",
        method: "POST",
        data: new Uint8Array([1, 2, 3]),
      } as unknown as PlatformHttpRequest),
    );
    expect(Exit.isFailure(binBodyExit)).toBe(true);
    if (Exit.isFailure(binBodyExit)) {
      const reason = binBodyExit.cause.reasons[0];
      expect(reason?._tag === "Fail" && reason.error).toBeInstanceOf(PlatformError);
    }
  });

  test("aborts underlying fetch signal when Effect fiber is interrupted", async () => {
    let aborted = false;
    let startedResolve: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });

    const mockFetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      startedResolve?.();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    }) as typeof fetch;

    const send = createFetchHttpSend("[test]", mockFetch);
    const fiber = Effect.runFork(send({ url: "https://api.test/slow" }));
    await started;
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(aborted).toBe(true);
  });

  test("times out slow requests with DownloadError", async () => {
    let aborted = false;
    const mockFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("aborted", "AbortError"));
        });
      })) as typeof fetch;

    const send = createFetchHttpSend("[test]", mockFetch);
    const exit = await Effect.runPromiseExit(send({ url: "https://api.test/slow", timeout: 25 }));
    expect(aborted).toBe(true);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const reason = exit.cause.reasons[0];
      expect(reason?._tag).toBe("Fail");
      if (reason?._tag === "Fail") {
        expect(reason.error).toBeInstanceOf(DownloadError);
      }
    }
  });

  test("headlessPlatform exposes injectable httpSend through Platform service", async () => {
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const platform = yield* Platform;
        return yield* platform.httpSend({ url: "https://in-memory.test/ping" });
      }).pipe(
        Effect.provide(
          headlessPlatform({
            httpSend: () =>
              Effect.succeed({
                statusCode: 200,
                data: '{"pong":true}',
                header: { "content-type": "application/json" },
              }),
          }),
        ),
      ),
    );
    expect(res.statusCode).toBe(200);
    expect(res.data).toBe('{"pong":true}');
  });
});
