import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Result, Schema } from "effect";

import {
  CODE_WS_PROTOCOL,
  codeWsProtocols,
  decodeStrictJsonBody,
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
    if (Result.isFailure(excess)) expect(excess.failure.status).toBe(400);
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
      } finally {
        await stop?.();
        await env.dispose();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
