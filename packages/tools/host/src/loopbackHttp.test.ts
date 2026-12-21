import { describe, expect, test } from "bun:test";
import { Result, Schema } from "effect";

import {
  decodeStrictLoopbackJsonBody,
  hasValidLoopbackBearerToken,
  LOOPBACK_SANDBOX_CSP,
  loopbackSecurityHeaders,
  parseLoopbackHostHeader,
  readBoundedBodyBytes,
  refuseLoopbackBearer,
  refuseLoopbackOrigin,
  refuseLoopbackPost,
  refuseNonLoopbackHost,
  withLoopbackSecurityHeaders,
} from "./loopbackHttp";

const ORIGIN = "http://127.0.0.1:4310";
const TOKEN = "a".repeat(32);

describe("loopback HTTP host, origin, bearer, and security headers", () => {
  test("validates strict loopback Host headers and blocks DNS rebinding", () => {
    expect(parseLoopbackHostHeader("127.0.0.1:4310")).toEqual({
      hostname: "127.0.0.1",
      host: "127.0.0.1:4310",
    });
    expect(parseLoopbackHostHeader("localhost:80")).toEqual({
      hostname: "localhost",
      host: "localhost",
    });
    expect(parseLoopbackHostHeader("[::1]:4310")).toEqual({
      hostname: "[::1]",
      host: "[::1]:4310",
    });
    expect(parseLoopbackHostHeader("evil.test:4310")).toBeNull();
    expect(parseLoopbackHostHeader("127.0.0.1:4310, evil.test")).toBeNull();
    expect(parseLoopbackHostHeader("127.0.0.1:99999")).toBeNull();

    const goodReq = new Request(`${ORIGIN}/api`, {
      headers: { Host: "127.0.0.1:4310" },
    });
    expect(refuseNonLoopbackHost(goodReq, ORIGIN)).toBeNull();

    const badHostReq = new Request(`${ORIGIN}/api`, {
      headers: { Host: "attacker.example:4310" },
    });
    const refusal = refuseNonLoopbackHost(badHostReq, ORIGIN);
    expect(refusal?.status).toBe(403);
    expect(refusal?.headers.get("x-content-type-options")).toBe("nosniff");
    expect(refusal?.headers.get("x-frame-options")).toBe("DENY");
    expect(refusal?.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  });

  test("enforces exact Origin, constant-time Bearer token, and POST method", () => {
    const okPost = new Request(`${ORIGIN}/rpc`, {
      method: "POST",
      headers: {
        Host: "127.0.0.1:4310",
        Origin: ORIGIN,
        Authorization: `Bearer ${TOKEN}`,
      },
    });
    expect(refuseLoopbackPost(okPost, { origin: ORIGIN, token: TOKEN })).toBeNull();
    expect(refuseLoopbackBearer(okPost, { origin: ORIGIN, token: TOKEN })).toBeNull();
    expect(hasValidLoopbackBearerToken(okPost, TOKEN)).toBe(true);

    const wrongMethod = new Request(`${ORIGIN}/rpc`, {
      method: "GET",
      headers: { Host: "127.0.0.1:4310", Origin: ORIGIN, Authorization: `Bearer ${TOKEN}` },
    });
    expect(refuseLoopbackPost(wrongMethod, { origin: ORIGIN, token: TOKEN })?.status).toBe(405);

    const wrongOrigin = new Request(`${ORIGIN}/rpc`, {
      method: "POST",
      headers: {
        Host: "127.0.0.1:4310",
        Origin: "http://evil.example",
        Authorization: `Bearer ${TOKEN}`,
      },
    });
    expect(refuseLoopbackOrigin(wrongOrigin, ORIGIN)?.status).toBe(403);
    expect(refuseLoopbackPost(wrongOrigin, { origin: ORIGIN, token: TOKEN })?.status).toBe(403);

    const badToken = new Request(`${ORIGIN}/rpc`, {
      method: "POST",
      headers: {
        Host: "127.0.0.1:4310",
        Origin: ORIGIN,
        Authorization: `Bearer ${"b".repeat(32)}`,
      },
    });
    expect(refuseLoopbackPost(badToken, { origin: ORIGIN, token: TOKEN })?.status).toBe(403);
  });

  test("applies canonical security headers including optional sandbox CSP", () => {
    const base = loopbackSecurityHeaders();
    expect(base["X-Content-Type-Options"]).toBe("nosniff");
    expect(base["X-Frame-Options"]).toBe("DENY");
    expect(base["Cross-Origin-Resource-Policy"]).toBe("same-origin");
    expect(base["Content-Security-Policy"]).toBeUndefined();

    const sandboxed = withLoopbackSecurityHeaders(new Response("hi"), { sandbox: true });
    expect(sandboxed.headers.get("content-security-policy")).toBe(LOOPBACK_SANDBOX_CSP);
    expect(sandboxed.headers.get("x-frame-options")).toBe("DENY");
  });
});

describe("bounded & timed loopback body reader", () => {
  test("rejects Content-Length + Transfer-Encoding smuggling and malformed headers", async () => {
    const smuggled = new Request(`${ORIGIN}/rpc`, {
      method: "POST",
      headers: { "Content-Length": "4", "Transfer-Encoding": "chunked" },
      body: "test",
    });
    const res = await readBoundedBodyBytes(smuggled);
    expect(Result.isFailure(res)).toBe(true);
    if (Result.isFailure(res)) {
      expect(res.failure.reason).toBe("invalid_header");
      expect(res.failure.status).toBe(400);
    }

    const badLength = new Request(`${ORIGIN}/rpc`, {
      method: "POST",
      headers: { "Content-Length": "-10" },
      body: "test",
    });
    const badRes = await readBoundedBodyBytes(badLength);
    expect(Result.isFailure(badRes)).toBe(true);
    if (Result.isFailure(badRes)) {
      expect(badRes.failure.status).toBe(400);
    }
  });

  test("enforces maxBytes on declared Content-Length and streaming body, and enforces timeoutMs", async () => {
    const declaredTooLarge = new Request(`${ORIGIN}/rpc`, {
      method: "POST",
      headers: { "Content-Length": "100" },
      body: "x".repeat(100),
    });
    const res1 = await readBoundedBodyBytes(declaredTooLarge, { maxBytes: 16 });
    expect(Result.isFailure(res1)).toBe(true);
    if (Result.isFailure(res1)) {
      expect(res1.failure.reason).toBe("too_large");
      expect(res1.failure.status).toBe(413);
    }

    const streamTooLarge = new Request(`${ORIGIN}/rpc`, {
      method: "POST",
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(10));
          controller.enqueue(new Uint8Array(10));
          controller.close();
        },
      }),
    });
    const res2 = await readBoundedBodyBytes(streamTooLarge, { maxBytes: 16 });
    expect(Result.isFailure(res2)).toBe(true);
    if (Result.isFailure(res2)) {
      expect(res2.failure.reason).toBe("too_large");
      expect(res2.failure.status).toBe(413);
    }

    const stalled = new Request(`${ORIGIN}/rpc`, {
      method: "POST",
      body: new ReadableStream<Uint8Array>({
        start() {
          // Intentionally never closes or emits.
        },
      }),
    });
    const res3 = await readBoundedBodyBytes(stalled, { timeoutMs: 25 });
    expect(Result.isFailure(res3)).toBe(true);
    if (Result.isFailure(res3)) {
      expect(res3.failure.reason).toBe("timeout");
      expect(res3.failure.status).toBe(408);
    }
  });

  test("decodeStrictLoopbackJsonBody enforces schema and rejects excess properties", async () => {
    const Body = Schema.Struct({ action: Schema.String });
    const okReq = new Request(`${ORIGIN}/rpc`, {
      method: "POST",
      body: JSON.stringify({ action: "save" }),
    });
    const ok = await decodeStrictLoopbackJsonBody(okReq, Body);
    expect(Result.isSuccess(ok)).toBe(true);
    if (Result.isSuccess(ok)) {
      expect(ok.success).toEqual({ action: "save" });
    }

    const excessReq = new Request(`${ORIGIN}/rpc`, {
      method: "POST",
      body: JSON.stringify({ action: "save", extra: true }),
    });
    const excess = await decodeStrictLoopbackJsonBody(excessReq, Body);
    expect(Result.isFailure(excess)).toBe(true);
    if (Result.isFailure(excess)) {
      expect(excess.failure.status).toBe(400);
      expect(excess.failure.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });
});
