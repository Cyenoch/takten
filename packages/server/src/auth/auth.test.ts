import { describe, expect, test } from "bun:test";
import { Effect, Exit, Layer, Redacted, Schema } from "effect";
import { SqlClient, SqlError } from "effect/sql";

import { runMigrations } from "../db";
import { bunSqlClientLayer } from "../db/bun";
import { MAX_PG_BIGINT } from "../u64Codec";
import {
  AuthProviderError,
  GuestLoginDisabledError,
  SecretConfigValidationError,
  SessionAuthority,
  Unauthorized,
  authSessionsMigration,
  createAccessTokenAuthority,
  decodeSecretConfigWithAllowlist,
  issueGuestSession,
  loginWithDouyinCode,
  loginWithWechatCode,
  makeDbSessionAuthority,
} from "./index";

const KEY_1 = "0123456789abcdef0123456789abcdef";
const KEY_2 = "fedcba9876543210fedcba9876543210";

describe("@takten/server/auth", () => {
  test("AccessTokenAuthority supports multi-kid rotation, MAX_PG_BIGINT canonical epochs, and strict expiry", () => {
    const oldSigner = createAccessTokenAuthority({
      signingKeys: [{ kid: "k1", secret: Redacted.make(KEY_1) }],
    });
    const rotatedVerifier = createAccessTokenAuthority({
      signingKeys: [
        { kid: "k2", secret: Redacted.make(KEY_2) },
        { kid: "k1", secret: Redacted.make(KEY_1) },
      ],
    });

    const signed = oldSigner.signAccessToken({
      sessionId: "ses_abc123456",
      playerId: "plr_1",
      provider: "wechat",
      sessionEpoch: MAX_PG_BIGINT,
      issuedAtMs: 1_700_000_000_000,
      expiresAtMs: 1_700_000_060_000,
    });

    const ok = rotatedVerifier.verifyAccessToken(signed.token, 1_700_000_059_999);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.principal.sessionEpoch).toBe(MAX_PG_BIGINT);
      expect(ok.principal.playerId).toBe("plr_1");
    }

    // Exact boundary verifyNowMs === exp -> expired
    const expired = rotatedVerifier.verifyAccessToken(signed.token, 1_700_000_060_000);
    expect(expired).toEqual({ ok: false, reason: "expired" });

    // Tampered payload -> malformed
    const parts = signed.token.split(".");
    const tampered = `${parts[0]}.${parts[1]}.${parts[2]}A.${parts[3]}`;
    expect(rotatedVerifier.verifyAccessToken(tampered, 1_700_000_000_100)).toEqual({
      ok: false,
      reason: "malformed",
    });
  });

  test("DbSessionAuthority enforces prove-possession before revocation, Supersede-on-Retry within grace, and full revocation on post-grace replay", async () => {
    let nowMs = 1_700_000_000_000;
    const revokedEvents: Array<{ sessionId: string; reason: string }> = [];

    const tokenAuth = createAccessTokenAuthority({
      signingKeys: [{ kid: "k1", secret: Redacted.make(KEY_1) }],
    });

    const dbLayer = bunSqlClientLayer({
      dialect: "sqlite",
      testDbNowMs: () => nowMs,
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations([authSessionsMigration]);
        const authority = yield* makeDbSessionAuthority({
          accessTokenAuthority: tokenAuth,
          accessTokenTtlMs: 300_000,
          refreshTokenTtlMs: 86_400_000,
          rotationGraceMs: 10_000,
          hooks: {
            onSessionRevoked: (ev) => {
              revokedEvents.push({ sessionId: ev.sessionId, reason: ev.reason });
            },
          },
        });

        const initial = yield* authority.issueSession({
          playerId: "plr_alice",
          provider: "wechat",
          providerSubject: "wx_open_alice",
        });
        expect(initial.sessionEpoch).toBe(1n);

        // 1. Forged unknown refresh token targeting Alice's sessionId MUST return malformed WITHOUT revoking Alice!
        const forgedToken = `${initial.sessionId}.forged_attacker_random_secret_1234567890`;
        const forgedExit = yield* Effect.exit(authority.refreshSession(forgedToken));
        expect(
          Exit.isFailure(forgedExit) &&
            forgedExit.cause.reasons[0]?._tag === "Fail" &&
            forgedExit.cause.reasons[0].error instanceof Unauthorized &&
            forgedExit.cause.reasons[0].error.reason === "malformed",
        ).toBe(true);
        expect(revokedEvents).toHaveLength(0);

        // Alice's real refresh token STILL works!
        nowMs += 1_000;
        const rotated1 = yield* authority.refreshSession(initial.refreshToken);
        expect(rotated1.sessionEpoch).toBe(2n);

        // 2. Supersede-on-Retry: network dropped `rotated1`, so Alice retries `initial.refreshToken` within 10s grace
        nowMs += 2_000;
        const superseded = yield* authority.refreshSession(initial.refreshToken);
        expect(superseded.sessionEpoch).toBe(3n);
        expect(revokedEvents).toHaveLength(0);

        // 3. Replaying `initial.refreshToken` a SECOND time (grace was immediately consumed!) revokes the entire session!
        nowMs += 500;
        const reuseExit = yield* Effect.exit(authority.refreshSession(initial.refreshToken));
        expect(
          Exit.isFailure(reuseExit) &&
            reuseExit.cause.reasons[0]?._tag === "Fail" &&
            reuseExit.cause.reasons[0].error instanceof Unauthorized &&
            reuseExit.cause.reasons[0].error.reason === "revoked",
        ).toBe(true);
        expect(revokedEvents).toEqual([
          { sessionId: initial.sessionId, reason: "refresh_token_reuse" },
        ]);

        // Even `superseded.refreshToken` is now rejected with "revoked"!
        const afterRevokeExit = yield* Effect.exit(
          authority.refreshSession(superseded.refreshToken),
        );
        expect(
          Exit.isFailure(afterRevokeExit) &&
            afterRevokeExit.cause.reasons[0]?._tag === "Fail" &&
            afterRevokeExit.cause.reasons[0].error instanceof Unauthorized &&
            afterRevokeExit.cause.reasons[0].error.reason === "revoked",
        ).toBe(true);

        // Defect 9(a): Abnormal-length current_refresh_hash in DB is rejected cleanly as "malformed" without throwing RangeError!
        const bob = yield* authority.issueSession({
          playerId: "plr_bob",
          provider: "guest",
          providerSubject: "guest_bob",
        });
        const baseSql = yield* SqlClient.SqlClient;
        yield* baseSql`
          UPDATE auth_sessions SET current_refresh_hash = 'short_corrupt_hash' WHERE session_id = ${bob.sessionId}
        `;
        const shortHashExit = yield* Effect.exit(authority.refreshSession(bob.refreshToken));
        expect(
          Exit.isFailure(shortHashExit) &&
            shortHashExit.cause.reasons[0]?._tag === "Fail" &&
            shortHashExit.cause.reasons[0].error instanceof Unauthorized &&
            shortHashExit.cause.reasons[0].error.reason === "malformed",
        ).toBe(true);

        // Defect 9(b): If revokeSession's SQL transaction fails on COMMIT/rolls back, onSessionRevoked MUST NOT fire!
        const carol = yield* authority.issueSession({
          playerId: "plr_carol",
          provider: "wechat",
          providerSubject: "wx_carol",
        });
        const rollbackAfterBodySql = Object.assign(
          ((...args: Parameters<SqlClient.SqlClient>) => baseSql(...args)) as SqlClient.SqlClient,
          baseSql,
          {
            withTransaction: <R, E, A>(eff: Effect.Effect<A, E, R>) =>
              baseSql.withTransaction(
                Effect.flatMap(eff, () =>
                  Effect.fail(
                    new SqlError.SqlError({
                      reason: new SqlError.ConnectionError({
                        cause: new Error("simulated commit drop"),
                        message: "COMMIT failed; transaction rolled back",
                        operation: "commit",
                      }),
                    }),
                  ),
                ),
              ),
          },
        );
        const rollbackAuthority = yield* makeDbSessionAuthority({
          accessTokenAuthority: tokenAuth,
          hooks: {
            onSessionRevoked: (ev) => {
              revokedEvents.push({ sessionId: ev.sessionId, reason: ev.reason });
            },
          },
        }).pipe(Effect.provideService(SqlClient.SqlClient, rollbackAfterBodySql));

        const prevRevokedLen = revokedEvents.length;
        const failedRevokeExit = yield* Effect.exit(
          rollbackAuthority.revokeSession(carol.sessionId, "admin_kick"),
        );
        expect(Exit.isFailure(failedRevokeExit)).toBe(true);
        // Hook MUST NOT have fired because transaction rolled back!
        expect(revokedEvents.length).toBe(prevRevokedLen);
      }).pipe(Effect.provide(dbLayer)),
    );
  });

  test("WeChat, Douyin, Guest providers and secret config decoder never leak secrets or session_key and block SSRF", async () => {
    const tokenAuth = createAccessTokenAuthority({
      signingKeys: [{ kid: "k1", secret: Redacted.make(KEY_1) }],
    });
    const dbLayer = bunSqlClientLayer({ dialect: "sqlite" });
    const sessionLayer = Layer.effect(
      SessionAuthority,
      Effect.gen(function* () {
        yield* runMigrations([authSessionsMigration]);
        return yield* makeDbSessionAuthority({ accessTokenAuthority: tokenAuth });
      }),
    ).pipe(Layer.provide(dbLayer));

    const SUPER_SECRET = "wx_secret_DO_NOT_LEAK_99999";
    const SESSION_KEY_SECRET = "wx_session_key_DO_NOT_LEAK_88888";

    await Effect.runPromise(
      Effect.gen(function* () {
        // 1. Happy WeChat login: session_key discarded, secrets never in bundle
        const wxSession = yield* loginWithWechatCode(
          {
            appId: "wx12345",
            appSecret: Redacted.make(SUPER_SECRET),
            fetch: () =>
              Effect.succeed({
                status: 200,
                bodyText: JSON.stringify({
                  openid: "openid_user_1",
                  session_key: SESSION_KEY_SECRET,
                }),
              }),
          },
          "wx_code_valid_1",
        );
        const serializedBundle = JSON.stringify({
          ...wxSession,
          sessionEpoch: wxSession.sessionEpoch.toString(),
        });
        expect(serializedBundle.includes(SUPER_SECRET)).toBe(false);
        expect(serializedBundle.includes(SESSION_KEY_SECRET)).toBe(false);
        expect(wxSession.provider).toBe("wechat");

        // 2. WeChat invalid code 40029 -> INVALID_CODE without leaking secret or code
        const badWxExit = yield* Effect.exit(
          loginWithWechatCode(
            {
              appId: "wx12345",
              appSecret: Redacted.make(SUPER_SECRET),
              fetch: () =>
                Effect.succeed({
                  status: 200,
                  bodyText: JSON.stringify({ errcode: 40029, errmsg: "invalid code" }),
                }),
            },
            "wx_bad_code_secret_777",
          ),
        );
        expect(Exit.isFailure(badWxExit)).toBe(true);
        if (Exit.isFailure(badWxExit)) {
          const err = badWxExit.cause.reasons[0];
          expect(
            err?._tag === "Fail" &&
              err.error instanceof AuthProviderError &&
              err.error.reason === "INVALID_CODE",
          ).toBe(true);
          const msg = String(badWxExit);
          expect(msg.includes(SUPER_SECRET)).toBe(false);
          expect(msg.includes("wx_bad_code_secret_777")).toBe(false);
        }

        // 3. SSRF non-allowlisted endpoint rejected as MISCONFIGURED
        const ssrfExit = yield* Effect.exit(
          loginWithDouyinCode(
            {
              appId: "tt123",
              appSecret: Redacted.make(SUPER_SECRET),
              endpointUrl: "https://evil.attacker.example/jscode2session",
            },
            "tt_code_1",
          ),
        );
        expect(
          Exit.isFailure(ssrfExit) &&
            ssrfExit.cause.reasons[0]?._tag === "Fail" &&
            ssrfExit.cause.reasons[0].error instanceof AuthProviderError &&
            ssrfExit.cause.reasons[0].error.reason === "MISCONFIGURED",
        ).toBe(true);

        // 4. Douyin happy path (`data.openid`)
        const dySession = yield* loginWithDouyinCode(
          {
            appId: "tt123",
            appSecret: Redacted.make(SUPER_SECRET),
            fetch: () =>
              Effect.succeed({
                status: 200,
                bodyText: JSON.stringify({
                  err_no: 0,
                  data: { openid: "dy_open_42", session_key: SESSION_KEY_SECRET },
                }),
              }),
          },
          "tt_code_ok",
        );
        expect(dySession.provider).toBe("douyin");

        // 5. Controlled guest issuer
        const guestOffExit = yield* Effect.exit(issueGuestSession({ allowGuest: false }));
        expect(
          Exit.isFailure(guestOffExit) &&
            guestOffExit.cause.reasons[0]?._tag === "Fail" &&
            guestOffExit.cause.reasons[0].error instanceof GuestLoginDisabledError,
        ).toBe(true);

        const guestOn = yield* issueGuestSession({ allowGuest: true });
        expect(guestOn.provider).toBe("guest");
      }).pipe(Effect.provide(sessionLayer)),
    );

    // 6. Secret config allowlist redacts accidentally pasted secret keys & values
    const CfgSchema = Schema.Struct({
      wechatAppId: Schema.String,
    });
    expect(() =>
      decodeSecretConfigWithAllowlist(CfgSchema, {
        wechatAppId: "wx1",
        sk_live_ACCIDENTAL_KEY_SECRET: "val_secret",
      }),
    ).toThrow(SecretConfigValidationError);

    try {
      decodeSecretConfigWithAllowlist(CfgSchema, {
        wechatAppId: "wx1",
        sk_live_ACCIDENTAL_KEY_SECRET: "val_secret",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg.includes("<redacted-excess-key>")).toBe(true);
      expect(msg.includes("sk_live_ACCIDENTAL_KEY_SECRET")).toBe(false);
      expect(msg.includes("val_secret")).toBe(false);
    }
  });
});
