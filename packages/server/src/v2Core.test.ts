import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "@takten/core";
import { blockInput, netPlugin } from "@takten/net";
import { Effect, Exit } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

import { StaticRootInvalidError, createBundledServer } from "./index";

function makeMinimalRoomBuilder() {
  return createApp({
    seed: 1,
    stepRate: 30,
    deterministic: true,
    rollback: true,
  }).use(
    netPlugin({
      mode: "rollback",
      seats: 2,
      input: blockInput({
        name: "v2_test",
        seats: 2,
        byteLength: 4,
        sample: () => {},
      }),
      version: "v2-test-1",
    }),
  );
}

describe("@takten/server V2 Static Hosting, NoStoreMiddleware, BroadcastClose & u64 Tickets", () => {
  test("Bundled static hosting enforces startup index.html check, blocks traversal/symlink/null-byte, serves 304 & SPA fallback, and NoStoreMiddleware preserves explicit Cache-Control", async () => {
    const emptyDir = mkdtempSync(path.join(os.tmpdir(), "takten-empty-static-"));
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), "takten-outside-secret-"));
    const webDir = mkdtempSync(path.join(os.tmpdir(), "takten-web-static-"));

    try {
      writeFileSync(path.join(outsideDir, "secret.txt"), "TOP_SECRET_OUTSIDE_FILE");
      writeFileSync(path.join(webDir, "index.html"), "<!doctype html><title>Sample Game</title>");
      writeFileSync(path.join(webDir, ".env"), "SECRET_KEY=leaked");
      mkdirSync(path.join(webDir, ".git"));
      writeFileSync(path.join(webDir, ".git", "config"), "[core]\nrepositoryformatversion = 0");
      mkdirSync(path.join(webDir, "assets"));
      writeFileSync(path.join(webDir, "assets", "app.js"), "export const v = 1;");
      symlinkSync(path.join(outsideDir, "secret.txt"), path.join(webDir, "escaped-link.txt"));

      // 1. Missing index.html fails startup immediately with StaticRootInvalidError
      const missingIndexExit = await Effect.runPromise(
        Effect.scoped(
          Effect.exit(
            createBundledServer({
              staticDir: emptyDir,
              rooms: { buildApp: () => makeMinimalRoomBuilder() },
            }),
          ),
        ),
      );
      expect(
        Exit.isFailure(missingIndexExit) &&
          missingIndexExit.cause.reasons[0]?._tag === "Fail" &&
          missingIndexExit.cause.reasons[0].error instanceof StaticRootInvalidError,
      ).toBe(true);

      // 2. Valid staticDir + public cache route + default no-store API route
      const customRoutes = HttpRouter.use((router) =>
        Effect.gen(function* () {
          yield* router.add(
            "GET",
            "/api/public-manifest",
            HttpServerResponse.jsonUnsafe(
              { version: 1 },
              {
                status: 200,
                headers: { "Cache-Control": "public, max-age=3600" },
              },
            ),
          );
          yield* router.add(
            "GET",
            "/api/private-state",
            HttpServerResponse.jsonUnsafe({ coins: 42 }, { status: 200 }),
          );
        }),
      );

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const server = yield* createBundledServer({
              staticDir: webDir,
              apiLayer: customRoutes,
              rooms: { buildApp: () => makeMinimalRoomBuilder() },
            });

            // Explicit Cache-Control on API endpoint is preserved (not clobbered by NoStoreMiddleware!)
            const pubRes = yield* Effect.promise(() =>
              server.webHandler(new Request(`${server.url}/api/public-manifest`)),
            );
            expect(pubRes.status).toBe(200);
            expect(pubRes.headers.get("cache-control")).toBe("public, max-age=3600");

            // Unset API endpoint still defaults to Cache-Control: no-store
            const privRes = yield* Effect.promise(() =>
              server.webHandler(new Request(`${server.url}/api/private-state`)),
            );
            expect(privRes.status).toBe(200);
            expect(privRes.headers.get("cache-control")).toBe("no-store");

            // Static JS asset + security headers + If-Modified-Since 304
            const jsRes = yield* Effect.promise(() =>
              server.webHandler(new Request(`${server.url}/assets/app.js`)),
            );
            expect(jsRes.status).toBe(200);
            expect(jsRes.headers.get("cache-control")).toBe("no-cache");
            expect(jsRes.headers.get("x-content-type-options")).toBe("nosniff");
            expect(jsRes.headers.get("referrer-policy")).toBe("same-origin");
            expect(jsRes.headers.get("x-frame-options")).toBe("DENY");
            const lastMod = jsRes.headers.get("last-modified")!;
            expect(lastMod.length).toBeGreaterThan(0);

            const notModRes = yield* Effect.promise(() =>
              server.webHandler(
                new Request(`${server.url}/assets/app.js`, {
                  headers: { "If-Modified-Since": lastMod },
                }),
              ),
            );
            expect(notModRes.status).toBe(304);

            // SPA fallback for extensionless route `/lobby/room-7`, 404 for missing `.png`
            const spaRes = yield* Effect.promise(() =>
              server.webHandler(new Request(`${server.url}/lobby/room-7`)),
            );
            expect(spaRes.status).toBe(200);
            expect(yield* Effect.promise(() => spaRes.text())).toContain(
              "<title>Sample Game</title>",
            );

            const missingExtRes = yield* Effect.promise(() =>
              server.webHandler(new Request(`${server.url}/assets/missing.png`)),
            );
            expect(missingExtRes.status).toBe(404);

            // POST to static file -> 405 Method Not Allowed
            const postStaticRes = yield* Effect.promise(() =>
              server.webHandler(new Request(`${server.url}/index.html`, { method: "POST" })),
            );
            expect(postStaticRes.status).toBe(405);

            // Traversal, percent-encoded traversal, null byte, malformed encoding, symlink escape, AND dotfiles/hidden segments -> 404
            for (const attackPath of [
              "/%2e%2e/secret.txt",
              "/assets/%2e%2e/%2e%2e/secret.txt",
              "/index.html%00.js",
              "/%E0%A4%A",
              "/escaped-link.txt",
              "/.env",
              "/.git/config",
              "/.git/HEAD",
              "/.well-known/x",
              "/%2eenv",
            ]) {
              const res = yield* Effect.promise(() =>
                server.webHandler(new Request(`${server.url}${attackPath}`)),
              );
              expect(res.status).toBe(404);
            }
          }),
        ),
      );
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
      rmSync(webDir, { recursive: true, force: true });
    }
  });
});
