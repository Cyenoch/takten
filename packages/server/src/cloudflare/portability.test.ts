import { CryptoHasher } from "bun";
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Redacted } from "effect";

import { createAccessTokenAuthority } from "../auth/accessToken";
import {
  hmacSha256Bytes,
  hmacSha256Hex,
  hmacSha256WebCrypto,
  sha256Bytes,
  sha256Hex,
  sha256HexWebCrypto,
  verifyHmacSha256WebCrypto,
} from "../crypto";
import { createTicketAuthority, verifyRoomTicket } from "../tickets";

const SERVER_SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const FORBIDDEN_RUNTIME_IMPORT_RE = /^(?:bun|bun:.+|@effect\/platform-bun(?:\/.*)?|node:.+)$/;

/**
 * Extracts non-type runtime import/export specifiers from TypeScript source text.
 * Strips comments and skips `import type` / `export type` declarations.
 */
function extractRuntimeImportSpecifiers(source: string): ReadonlyArray<string> {
  // Strip block and line comments cleanly before matching import/export statements
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, "");

  const specifiers: Array<string> = [];
  const stmtRe =
    /(?:^|[;\n])\s*(import|export)\s+(?!type\b)([\s\S]*?)\s+from\s+["']([^"']+)["']|(?:^|[;\n])\s*import\s+["']([^"']+)["']/g;

  let match: RegExpExecArray | null;
  while ((match = stmtRe.exec(stripped)) !== null) {
    const bareSpec = match[4];
    if (bareSpec !== undefined) {
      specifiers.push(bareSpec);
      continue;
    }
    const clause = match[2] ?? "";
    const spec = match[3]!;
    // If every named import inside `{ ... }` is prefixed with `type `, it's erased at runtime
    const trimmed = clause.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      const inner = trimmed.slice(1, -1).trim();
      const parts = inner
        .split(",")
        .map((p) => p.trim())
        .filter((p) => p.length > 0);
      if (parts.length > 0 && parts.every((p) => p.startsWith("type "))) {
        continue;
      }
    }
    specifiers.push(spec);
  }
  return specifiers;
}

function resolveLocalTsFile(fromFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && !candidate.endsWith(".d.ts") && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return undefined;
}

function collectRuntimeForbiddenImports(entryRelativePaths: ReadonlyArray<string>): Array<{
  readonly file: string;
  readonly specifier: string;
}> {
  const visited = new Set<string>();
  const queue = entryRelativePaths.map((rel) => path.resolve(SERVER_SRC_DIR, rel));
  const violations: Array<{ readonly file: string; readonly specifier: string }> = [];

  while (queue.length > 0) {
    const file = queue.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);

    const content = readFileSync(file, "utf8");
    const specifiers = extractRuntimeImportSpecifiers(content);
    for (const spec of specifiers) {
      if (FORBIDDEN_RUNTIME_IMPORT_RE.test(spec)) {
        violations.push({
          file: path.relative(SERVER_SRC_DIR, file),
          specifier: spec,
        });
        continue;
      }
      const resolved = resolveLocalTsFile(file, spec);
      if (resolved !== undefined && !visited.has(resolved)) {
        queue.push(resolved);
      }
    }
  }

  return violations;
}

describe("@takten/server runtime portability & Web Crypto parity", () => {
  test("public @takten/server/{cloudflare,auth,cache,db,rpc,storage} entrypoints and portable modules have ZERO transitive bun, bun:*, @effect/platform-bun, or node:* runtime imports", () => {
    const portableEntries = [
      "cloudflare/index.ts",
      "auth/index.ts",
      "cache/index.ts",
      "db/index.ts",
      "db/drizzle/sqlite.ts",
      "rpc/index.ts",
      "storage/index.ts",
      "http.ts",
      "tickets.ts",
      "wsTransport.ts",
      "roomState.ts",
      "roomManager.ts",
      "crypto.ts",
    ];

    const violations = collectRuntimeForbiddenImports(portableEntries);
    expect(violations).toEqual([]);
  });

  test("Bun.build targeting browser bundles all public @takten/server/{auth,cache,db,rpc,storage,cloudflare} entrypoints with zero bun/node runtime imports", async () => {
    const virtualEntry = path.resolve(SERVER_SRC_DIR, "__portability_entry__.ts");
    const result = await Bun.build({
      entrypoints: [virtualEntry],
      files: {
        [virtualEntry]: `
          export * as auth from "@takten/server/auth";
          export * as cache from "@takten/server/cache";
          export * as db from "@takten/server/db";
          export * as drizzle from "@takten/server/db/drizzle/sqlite";
          export * as rpc from "@takten/server/rpc";
          export * as storage from "@takten/server/storage";
          export * as cloudflare from "@takten/server/cloudflare";
        `,
      },
      target: "browser",
      format: "esm",
      external: ["bun", "bun:*", "@effect/platform-bun", "@effect/platform-bun/*", "node:*"],
    });
    expect(result.success).toBe(true);
    expect(result.outputs.length).toBeGreaterThan(0);

    const code = await result.outputs[0]!.text();
    expect(code).not.toMatch(/from\s*["'](?:bun|bun:|@effect\/platform-bun|node:)/);
  });

  test("portable SHA-256 and HMAC-SHA256 match Web Crypto and Bun CryptoHasher bit-for-bit", async () => {
    const payloads = [
      "",
      "abc",
      "The quick brown fox jumps over the lazy dog",
      "a".repeat(55),
      "a".repeat(56),
      "a".repeat(64),
      "a".repeat(130),
      "utf8-🚀-中文-determinism-check",
    ];
    const keys = [
      "short-key",
      "0123456789abcdef0123456789abcdef",
      "k".repeat(64),
      "long-hmac-key-exceeding-sha256-block-size-".repeat(3),
    ];

    for (const payload of payloads) {
      const bunSha = new CryptoHasher("sha256").update(payload).digest("hex");
      const portableSha = sha256Hex(payload);
      const webCryptoSha = await sha256HexWebCrypto(payload);
      expect(portableSha).toBe(bunSha);
      expect(webCryptoSha).toBe(bunSha);
      expect(sha256Bytes(payload).byteLength).toBe(32);

      for (const key of keys) {
        const bunHmac = new CryptoHasher("sha256", key).update(payload).digest("hex");
        const portableHmac = hmacSha256Hex(key, payload);
        const portableHmacBytes = hmacSha256Bytes(key, payload);
        const webCryptoHmacBytes = await hmacSha256WebCrypto(key, payload);
        expect(portableHmac).toBe(bunHmac);
        expect(Buffer.from(webCryptoHmacBytes).toString("hex")).toBe(bunHmac);
        expect(await verifyHmacSha256WebCrypto(key, payload, portableHmacBytes)).toBe(true);
      }
    }
  });

  test("HMAC join tickets and access tokens verify identically across sync and Web Crypto paths", async () => {
    const secret = "portable-hmac-signing-secret-0123456789abcdef";
    const nowMs = 1_700_000_000_000;

    const ticketAuthority = createTicketAuthority({
      secret: Redacted.make(secret),
      ttlMs: 30_000,
      now: () => nowMs,
    });

    const issued = ticketAuthority.issue({
      roomId: "room-cf-1",
      roomInstanceId: "inst-cf-1",
      playerId: "plr_alice",
      role: "player",
      seat: 0,
    });

    // Verify asynchronously via Web Crypto (crypto.subtle)
    const webVerified = await verifyRoomTicket({
      token: issued.token,
      secret,
      expectedRoomId: "room-cf-1",
      expectedRoomInstanceId: "inst-cf-1",
      nowMs: nowMs + 1_000,
    });
    expect(webVerified.ok).toBe(true);
    if (webVerified.ok) {
      expect(webVerified.payload.playerId).toBe("plr_alice");
      expect(webVerified.payload.seat).toBe(0);
    }

    // Change a signature byte so the negative case always checks a different MAC.
    const [payload, signature] = issued.token.split(".");
    const bytes = Buffer.from(signature!, "base64url");
    bytes[0] = bytes[0]! ^ 1;
    const tampered = `${payload}.${bytes.toString("base64url")}`;
    const badVerified = await verifyRoomTicket({
      token: tampered,
      secret,
      expectedRoomId: "room-cf-1",
      nowMs: nowMs + 1_000,
    });
    expect(badVerified.ok).toBe(false);

    // Sync consumeSync accepts the untampered token identically
    const consumed = ticketAuthority.consumeSync(issued.token, "room-cf-1", "inst-cf-1");
    expect(consumed.ok).toBe(true);

    // AccessTokenAuthority signs & verifies identically without Bun CryptoHasher
    const accessAuthority = createAccessTokenAuthority({
      signingKeys: [{ kid: "cf-k1", secret }],
    });
    const signed = accessAuthority.signAccessToken({
      sessionId: "ses_cf_1",
      playerId: "plr_alice",
      provider: "guest",
      sessionEpoch: 1n,
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + 60_000,
    });
    const verifiedAccess = accessAuthority.verifyAccessToken(signed.token, nowMs + 5_000);
    expect(verifiedAccess.ok).toBe(true);
    if (verifiedAccess.ok) {
      expect(verifiedAccess.principal.playerId).toBe("plr_alice");
      expect(verifiedAccess.principal.sessionId).toBe("ses_cf_1");
    }
  });
});
