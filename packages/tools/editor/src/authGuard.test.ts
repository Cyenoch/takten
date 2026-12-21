import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Result, Schema } from "effect";

import {
  CODE_WS_PROTOCOL,
  codeWsProtocols,
  decodeStrictJsonBody,
  readBoundedBytes,
  refuseBearerRequest,
  refuseEditorWsUpgrade,
  refusePostRequest,
} from "./authGuard";
import { openEditor } from "./run";
import { createEditorTestHost } from "./testing";

describe("authGuard unit boundaries", () => {
  const origin = "http://localhost:4310";
  const token = "secret-tok-123";
  const auth = { origin, token };

  test("refusePostRequest enforces POST, loopback Host matching origin, exact Origin, and Bearer token", () => {
    const ok = new Request(`${origin}/_editor/code/tree`, {
      method: "POST",
      headers: {
        Host: "localhost:4310",
        Origin: origin,
        Authorization: `Bearer ${token}`,
      },
    });
    expect(refusePostRequest(ok, auth)).toBeNull();

    // Non-POST -> 405
    expect(
      refusePostRequest(
        new Request(`${origin}/_editor/code/tree`, {
          method: "GET",
          headers: { Host: "localhost:4310", Origin: origin, Authorization: `Bearer ${token}` },
        }),
        auth,
      )?.status,
    ).toBe(405);

    // Missing Host -> 403
    expect(
      refusePostRequest(
        new Request(`${origin}/_editor/code/tree`, {
          method: "POST",
          headers: { Origin: origin, Authorization: `Bearer ${token}` },
        }),
        auth,
      )?.status,
    ).toBe(403);

    // Non-loopback, non-canonical, DNS-rebinding, or duplicate Host -> 403
    for (const badHost of [
      "evil.com",
      "localhost:9999",
      "127.0.0.1:4310",
      "localhost.:4310",
      "localhost.",
      "localhost:4310?x=1",
      "localhost:4310#frag",
      "127.0.0.1.evil.com:4310",
      "localhost:4310, evil.com",
    ]) {
      expect(
        refusePostRequest(
          new Request(`${origin}/_editor/code/tree`, {
            method: "POST",
            headers: { Host: badHost, Origin: origin, Authorization: `Bearer ${token}` },
          }),
          auth,
        )?.status,
      ).toBe(403);
    }

    // Missing or wrong Origin -> 403
    expect(
      refusePostRequest(
        new Request(`${origin}/_editor/code/tree`, {
          method: "POST",
          headers: { Host: "localhost:4310", Authorization: `Bearer ${token}` },
        }),
        auth,
      )?.status,
    ).toBe(403);
    expect(
      refusePostRequest(
        new Request(`${origin}/_editor/code/tree`, {
          method: "POST",
          headers: {
            Host: "localhost:4310",
            Origin: "http://evil.example",
            Authorization: `Bearer ${token}`,
          },
        }),
        auth,
      )?.status,
    ).toBe(403);

    // Missing, wrong, or duplicate Bearer -> 403
    expect(
      refusePostRequest(
        new Request(`${origin}/_editor/code/tree`, {
          method: "POST",
          headers: { Host: "localhost:4310", Origin: origin, Authorization: "Bearer wrong" },
        }),
        auth,
      )?.status,
    ).toBe(403);

    const dupAuthHeaders = new Headers({
      Host: "localhost:4310",
      Origin: origin,
    });
    dupAuthHeaders.append("Authorization", `Bearer ${token}`);
    dupAuthHeaders.append("Authorization", "Bearer second");
    expect(
      refusePostRequest(
        new Request(`${origin}/_editor/code/tree`, {
          method: "POST",
          headers: dupAuthHeaders,
        }),
        auth,
      )?.status,
    ).toBe(403);
  });

  test("decodeStrictJsonBody enforces streaming byte limit (413) and rejects excess properties (400)", async () => {
    const BodySchema = Schema.Struct({ file: Schema.String });

    const okRes = await decodeStrictJsonBody(
      new Request(`${origin}/_editor/code/read`, {
        method: "POST",
        body: JSON.stringify({ file: "src/main.ts" }),
      }),
      BodySchema,
      128,
    );
    expect(Result.isSuccess(okRes)).toBe(true);

    const tooBig = await decodeStrictJsonBody(
      new Request(`${origin}/_editor/code/read`, {
        method: "POST",
        body: JSON.stringify({ file: "x".repeat(256) }),
      }),
      BodySchema,
      64,
    );
    expect(Result.isFailure(tooBig)).toBe(true);
    if (Result.isFailure(tooBig)) expect(tooBig.failure.status).toBe(413);

    const excess = await decodeStrictJsonBody(
      new Request(`${origin}/_editor/code/read`, {
        method: "POST",
        body: JSON.stringify({ file: "src/main.ts", extra: 1 }),
      }),
      BodySchema,
      128,
    );
    expect(Result.isFailure(excess)).toBe(true);
    if (Result.isFailure(excess)) {
      expect(excess.failure.status).toBe(400);
      expect(excess.failure.headers.get("x-content-type-options")).toBe("nosniff");
      expect(excess.failure.headers.get("x-frame-options")).toBe("DENY");
    }

    // Request smuggling (Content-Length + Transfer-Encoding) and invalid Content-Length -> 400.
    const smuggled = await readBoundedBytes(
      new Request(`${origin}/_editor/code/read`, {
        method: "POST",
        headers: { "Content-Length": "10", "Transfer-Encoding": "chunked" },
        body: "0123456789",
      }),
      128,
    );
    expect(Result.isFailure(smuggled)).toBe(true);
    if (Result.isFailure(smuggled)) expect(smuggled.failure.status).toBe(400);

    for (const badLen of ["-1", "NaN", "12.5", "10, 20"]) {
      const bad = await readBoundedBytes(
        new Request(`${origin}/_editor/code/read`, {
          method: "POST",
          headers: { "Content-Length": badLen },
        }),
        128,
      );
      expect(Result.isFailure(bad)).toBe(true);
      if (Result.isFailure(bad)) expect(bad.failure.status).toBe(400);
    }

    // Slowloris streaming body read timeout -> 408.
    const slowBody = new ReadableStream<Uint8Array>({
      start() {
        // Intentionally never enqueue or close.
      },
    });
    const timedOut = await readBoundedBytes(
      new Request(`${origin}/_editor/code/read`, { method: "POST", body: slowBody }),
      128,
      30,
    );
    expect(Result.isFailure(timedOut)).toBe(true);
    if (Result.isFailure(timedOut)) expect(timedOut.failure.status).toBe(408);
  });

  test("refuseBearerRequest and refuseEditorWsUpgrade enforce Host + Origin + Bearer subprotocol", () => {
    expect(
      refuseBearerRequest(
        new Request(`${origin}/api/content/state`, {
          headers: { Host: "localhost:4310", Authorization: `Bearer ${token}` },
        }),
        auth,
      ),
    ).toBeNull();
    expect(
      refuseBearerRequest(
        new Request(`${origin}/api/content/state`, {
          headers: { Host: "evil.example", Authorization: `Bearer ${token}` },
        }),
        auth,
      )?.status,
    ).toBe(403);

    const wsAuth = { origin, token, protocol: CODE_WS_PROTOCOL };
    // Origin-only WS (no Bearer subprotocol) MUST be rejected!
    expect(
      refuseEditorWsUpgrade(
        new Request(`${origin}/_editor/code`, {
          headers: { Host: "localhost:4310", Origin: origin },
        }),
        wsAuth,
      )?.status,
    ).toBe(403);

    // Duplicate WS subprotocols -> 403.
    expect(
      refuseEditorWsUpgrade(
        new Request(`${origin}/_editor/code`, {
          headers: {
            Host: "localhost:4310",
            Origin: origin,
            "Sec-WebSocket-Protocol": `${codeWsProtocols(token).join(", ")}, token.extra`,
          },
        }),
        wsAuth,
      )?.status,
    ).toBe(403);

    // Valid Host + Origin + subprotocol passes.
    expect(
      refuseEditorWsUpgrade(
        new Request(`${origin}/_editor/code`, {
          headers: {
            Host: "localhost:4310",
            Origin: origin,
            "Sec-WebSocket-Protocol": codeWsProtocols(token).join(", "),
          },
        }),
        wsAuth,
      ),
    ).toBeNull();
  });

  // Full editor startup includes the initial project build, which competes with other test workers.
  test("live /_editor/code WebSocket rejects origin-only upgrade without Bearer subprotocol and accepts authenticated upgrade", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "takten-auth-code-ws-"));
    try {
      mkdirSync(join(tmp, "src"), { recursive: true });
      mkdirSync(join(tmp, "scenes"), { recursive: true });
      writeFileSync(join(tmp, "takten.json"), JSON.stringify({ name: "auth-ws" }));
      writeFileSync(
        join(tmp, "src/main.ts"),
        `import { createApp } from "@takten/core";\nimport { Effect } from "effect";\nexport const inputs = [];\nexport const configure = (o) => Effect.succeed(createApp(o));\n`,
      );
      writeFileSync(
        join(tmp, "src/authoring.ts"),
        `import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\n`,
      );
      writeFileSync(join(tmp, "scenes/main.scene"), `{"entities":{}}\n`);

      const env = await createEditorTestHost(tmp);
      const { url, token: liveToken, stop } = await openEditor(env.host, 0);
      const { origin: liveOrigin } = new URL(url);
      const wsUrl = `${liveOrigin.replace("http", "ws")}/_editor/code`;

      const tryConnect = (protocols?: readonly string[]) =>
        new Promise<{ opened: boolean; protocol: string }>((resolve) => {
          let opened = false;
          const ws = new WebSocket(wsUrl, {
            ...(protocols ? { protocols: [...protocols] } : {}),
            headers: { origin: liveOrigin },
          } as never);
          ws.onopen = () => {
            opened = true;
            const protocol = ws.protocol;
            ws.close();
            resolve({ opened, protocol });
          };
          ws.onerror = () => resolve({ opened: false, protocol: "" });
          ws.onclose = () => {
            if (!opened) resolve({ opened: false, protocol: "" });
          };
        });

      try {
        // Origin-only without token subprotocol -> rejected!
        expect((await tryConnect()).opened).toBe(false);
        // Wrong token -> rejected!
        expect((await tryConnect(codeWsProtocols("wrong"))).opened).toBe(false);
        // Valid subprotocol -> succeeds and echoes only CODE_WS_PROTOCOL!
        const ok = await tryConnect(codeWsProtocols(liveToken));
        expect(ok.opened).toBe(true);
        expect(ok.protocol).toBe(CODE_WS_PROTOCOL);

        // /assets/* serves uploaded SVG/HTML with CSP sandbox, nosniff, and same-origin CORP.
        mkdirSync(join(tmp, "assets"), { recursive: true });
        writeFileSync(
          join(tmp, "assets/x.svg"),
          '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        );
        writeFileSync(
          join(tmp, "assets/x.html"),
          "<!doctype html><script>alert(sessionStorage.length)</script>",
        );
        for (const assetPath of ["/assets/x.svg", "/assets/x.html"]) {
          const assetRes = await fetch(`${liveOrigin}${assetPath}`);
          expect(assetRes.status).toBe(200);
          expect(assetRes.headers.get("content-security-policy")).toBe("sandbox");
          expect(assetRes.headers.get("x-content-type-options")).toBe("nosniff");
          expect(assetRes.headers.get("cross-origin-resource-policy")).toBe("same-origin");
          expect(assetRes.headers.get("cache-control")).toBe("no-store");
        }
      } finally {
        await stop?.();
        await env.dispose();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  test("data-repair POST /api/repair/save rejects missing Origin header even with valid Bearer token", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "takten-repair-origin-"));
    try {
      mkdirSync(join(tmp, "src"), { recursive: true });
      mkdirSync(join(tmp, "locales"), { recursive: true });
      writeFileSync(
        join(tmp, "takten.json"),
        JSON.stringify({
          name: "repair-origin",
          i18n: { dir: "locales", source: "en", locales: [] },
        }),
      );
      writeFileSync(
        join(tmp, "src/main.ts"),
        `import { createApp } from "@takten/core";\nimport { Effect } from "effect";\nexport const inputs = [];\nexport const configure = (o) => Effect.succeed(createApp(o));\n`,
      );
      writeFileSync(
        join(tmp, "src/authoring.ts"),
        `import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\n`,
      );
      // Malformed JSON locale catalog forces cold-start data-repair mode.
      writeFileSync(join(tmp, "locales/en.messages"), "{ invalid json\n");

      const env = await createEditorTestHost(tmp);
      const { url, token: repairToken, stop } = await openEditor(env.host, 0);
      const { origin: repairOrigin } = new URL(url);
      try {
        const stateRes = await fetch(`${repairOrigin}/api/repair/state`, {
          headers: { Authorization: `Bearer ${repairToken}` },
        });
        expect(stateRes.status).toBe(200);
        const stateJson = (await stateRes.json()) as { readonly active: boolean };
        expect(stateJson.active).toBe(true);

        // Missing Origin header on POST /api/repair/save MUST be rejected (403).
        const noOriginRes = await fetch(`${repairOrigin}/api/repair/save`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${repairToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ files: [] }),
        });
        expect(noOriginRes.status).toBe(403);
      } finally {
        await stop?.();
        await env.dispose();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
