import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunFileSystem } from "@effect/platform-bun";
import { remoteName } from "@takten/build";
import { Cause, ConfigProvider, Effect, Exit, Layer, Option, Redacted } from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";

import {
  AWS_ACCESS_KEY_ID_ENV,
  AWS_SECRET_ACCESS_KEY_ENV,
  AWS_SESSION_TOKEN_ENV,
  COS_SECRET_ID_ENV,
  COS_SECRET_KEY_ENV,
  COS_SESSION_TOKEN_ENV,
  S3_ACCESS_KEY_ID_ENV,
  S3_SECRET_ACCESS_KEY_ENV,
  S3_SESSION_TOKEN_ENV,
  sanitizedEnv,
  WECHAT_KEY_ENV,
  WECHAT_KEY_FILE_ENV,
} from "../src/env";
import { ReleaseError } from "../src/errors";
import type { Manifest } from "../src/manifest";
import {
  contentTypeForRemoteFile,
  deriveRemotePrefix,
  encodeRfc3986,
  IMMUTABLE_CACHE_CONTROL,
  resolveRemoteStorageConfig,
  signCosRequest,
  signS3UploadRequest,
  uploadRemoteFiles,
  type CosUploadConfig,
  type RemoteUploadOptions,
  type S3UploadConfig,
} from "../src/remoteUpload";

let temp = "";

beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "takten-remote-upload-"));
});

afterAll(async () => {
  if (temp) await rm(temp, { recursive: true, force: true });
});

const md5Hex = (bytes: Uint8Array): string => createHash("md5").update(bytes).digest("hex");

function makeManifest(
  url: string,
  files: readonly { readonly name: string; readonly asset: string; readonly bytes: number }[],
): Manifest {
  return {
    formatVersion: 2,
    project: "demo",
    target: "wechat",
    buildId: "build-1",
    commit: null,
    files: [],
    remote: { url, files: [...files] },
    packages: { main: 0 },
    maps: {},
    dependencies: [],
  };
}

const S3_CONFIG: S3UploadConfig = {
  provider: "s3",
  bucket: "game-assets",
  region: "us-east-1",
  accessKeyId: Redacted.make("AKIAIOSFODNN7EXAMPLE"),
  secretAccessKey: Redacted.make("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"),
  forcePathStyle: false,
};

const COS_CONFIG: CosUploadConfig = {
  provider: "cos",
  bucket: "example-assets-1234567890",
  region: "ap-guangzhou",
  secretId: Redacted.make("AKIDtestSecretId12345"),
  secretKey: Redacted.make("SuperSecretCosKey98765"),
  accelerate: false,
};

function runUpload(
  manifest: Manifest,
  remoteDir: string,
  client: HttpClient.HttpClient,
  options: RemoteUploadOptions,
) {
  return Effect.runPromise(
    uploadRemoteFiles(manifest, remoteDir, options).pipe(
      Effect.provide(
        Layer.merge(BunFileSystem.layer, Layer.succeed(HttpClient.HttpClient, client)),
      ),
    ),
  );
}

function runUploadExit(
  manifest: Manifest,
  remoteDir: string,
  client: HttpClient.HttpClient,
  options: RemoteUploadOptions,
) {
  return Effect.runPromiseExit(
    uploadRemoteFiles(manifest, remoteDir, options).pipe(
      Effect.provide(
        Layer.merge(BunFileSystem.layer, Layer.succeed(HttpClient.HttpClient, client)),
      ),
    ),
  );
}

/** Asserts an Effect fails with a typed `ReleaseError` in `Cause.Fail` (never `Cause.Die`). */
function expectTypedReleaseError(
  exit: Exit.Exit<unknown, ReleaseError>,
  pattern: RegExp,
): ReleaseError {
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isSuccess(exit)) throw new Error("expected failure");
  const typed = Cause.findErrorOption(exit.cause);
  expect(Option.isSome(typed)).toBe(true);
  const error = Option.getOrThrow(typed);
  expect(error).toBeInstanceOf(ReleaseError);
  expect(error.message).toMatch(pattern);
  return error;
}

describe("signing and prefix derivation", () => {
  test("encodeRfc3986 strictly encodes RFC 3986 reserved chars including ! ' ( ) *", () => {
    expect(encodeRfc3986("a-b_c.d~e")).toBe("a-b_c.d~e");
    expect(encodeRfc3986("hello! '(world)*")).toBe("hello%21%20%27%28world%29%2A");
  });

  test("signS3UploadRequest delegates to tools-host SigV4 for virtual-hosted, path-style, sessionToken, and special endpoint paths", () => {
    const body = new TextEncoder().encode("hello s3");
    const now = new Date("2026-12-07T01:02:03.000Z");
    const signed = signS3UploadRequest({
      method: "PUT",
      config: {
        ...S3_CONFIG,
        sessionToken: Redacted.make("sts-session-token-xyz"),
      },
      objectKey: "game/assets/a1b2c3d4-8.png",
      query: { partNumber: "2", uploadId: "up-1" },
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": IMMUTABLE_CACHE_CONTROL,
      },
      body,
      now,
    });

    expect(signed.url).toBe(
      "https://game-assets.s3.us-east-1.amazonaws.com/game/assets/a1b2c3d4-8.png?partNumber=2&uploadId=up-1",
    );
    expect(signed.headers["x-amz-date"]).toBe("20261207T010203Z");
    expect(signed.headers["x-amz-security-token"]).toBe("sts-session-token-xyz");

    // Independent AWS SigV4 reference signature check including `x-amz-security-token`.
    const payloadHash = createHash("sha256").update(body).digest("hex");
    expect(signed.headers["x-amz-content-sha256"]).toBe(payloadHash);
    const canonicalRequest = [
      "PUT",
      "/game/assets/a1b2c3d4-8.png",
      "partNumber=2&uploadId=up-1",
      `cache-control:${IMMUTABLE_CACHE_CONTROL}\ncontent-type:image/png\nhost:game-assets.s3.us-east-1.amazonaws.com\nx-amz-content-sha256:${payloadHash}\nx-amz-date:20261207T010203Z\nx-amz-security-token:sts-session-token-xyz\n`,
      "cache-control;content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token",
      payloadHash,
    ].join("\n");
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      "20261207T010203Z",
      "20261207/us-east-1/s3/aws4_request",
      createHash("sha256").update(canonicalRequest).digest("hex"),
    ].join("\n");
    const kDate = createHmac("sha256", "AWS4wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY")
      .update("20261207")
      .digest();
    const kRegion = createHmac("sha256", kDate).update("us-east-1").digest();
    const kService = createHmac("sha256", kRegion).update("s3").digest();
    const kSigning = createHmac("sha256", kService).update("aws4_request").digest();
    const expectedSig = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
    expect(signed.headers.authorization).toBe(
      `AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261207/us-east-1/s3/aws4_request, SignedHeaders=cache-control;content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=${expectedSig}`,
    );

    // Path-style custom endpoint with RFC 3986 special chars in basePath (`!`, `(`, `)`, `*`, `'`).
    const pathStyled = signS3UploadRequest({
      method: "HEAD",
      config: {
        ...S3_CONFIG,
        region: "auto",
        endpoint: "http://127.0.0.1:9000/sub!%20(1)*'",
        forcePathStyle: true,
      },
      objectKey: "game/a.bin",
      now,
    });
    expect(pathStyled.url).toBe(
      "http://127.0.0.1:9000/sub%21%20%281%29%2A%27/game-assets/game/a.bin",
    );
    expect(pathStyled.headers.authorization).toContain("/20261207/auto/s3/aws4_request");
  });

  test("signCosRequest produces exact COS V5 HMAC-SHA1 signature with RFC 3986 encoding, accelerate host, sessionToken, and custom endpoint decoding", () => {
    const nowSeconds = 1_765_000_000;
    const signed = signCosRequest({
      method: "PUT",
      config: {
        ...COS_CONFIG,
        accelerate: true,
        sessionToken: Redacted.make("cos-sts-token-abc"),
      },
      objectKey: "game/assets/abc! (1)*'.png",
      query: { Uploads: "" },
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": IMMUTABLE_CACHE_CONTROL,
      },
      nowSeconds,
      expiresSeconds: 600,
    });

    expect(signed.url).toBe(
      "https://example-assets-1234567890.cos.accelerate.myqcloud.com/game/assets/abc%21%20%281%29%2A%27.png?Uploads=",
    );
    expect(signed.headers["x-cos-security-token"]).toBe("cos-sts-token-abc");

    const keyTime = `${nowSeconds};${nowSeconds + 600}`;
    const httpHeaders = [
      `cache-control=${encodeRfc3986(IMMUTABLE_CACHE_CONTROL)}`,
      `content-type=${encodeRfc3986("image/png")}`,
      `host=${encodeRfc3986("example-assets-1234567890.cos.accelerate.myqcloud.com")}`,
      `x-cos-security-token=${encodeRfc3986("cos-sts-token-abc")}`,
    ].join("&");
    const httpString = `put\n/game/assets/abc! (1)*'.png\nuploads=\n${httpHeaders}\n`;
    const stringToSign = `sha1\n${keyTime}\n${createHash("sha1").update(httpString).digest("hex")}\n`;
    const signKey = createHmac("sha1", "SuperSecretCosKey98765").update(keyTime).digest("hex");
    const expectedSig = createHmac("sha1", signKey).update(stringToSign).digest("hex");

    expect(signed.headers.authorization).toBe(
      `q-sign-algorithm=sha1&q-ak=AKIDtestSecretId12345&q-sign-time=${keyTime}&q-key-time=${keyTime}&q-header-list=cache-control;content-type;host;x-cos-security-token&q-url-param-list=uploads&q-signature=${expectedSig}`,
    );

    // Custom COS endpoint with percent-encoded basePath decodes rawPathname for HttpString and RFC 3986 encodes URL.
    const customEp = signCosRequest({
      method: "HEAD",
      config: { ...COS_CONFIG, endpoint: "https://cos-proxy.example.com/root%20dir!(1)" },
      objectKey: "a.png",
      nowSeconds,
      expiresSeconds: 600,
    });
    expect(customEp.url).toBe("https://cos-proxy.example.com/root%20dir%21%281%29/a.png");
    const expectedCustomHttpString = `head\n/root dir!(1)/a.png\n\nhost=${encodeRfc3986("cos-proxy.example.com")}\n`;
    const expectedCustomSig = createHmac("sha1", signKey)
      .update(
        `sha1\n${keyTime}\n${createHash("sha1").update(expectedCustomHttpString).digest("hex")}\n`,
      )
      .digest("hex");
    expect(customEp.headers.authorization).toContain(`q-signature=${expectedCustomSig}`);

    // Non-accelerated COS uses `<bucket>.cos.<region>.myqcloud.com`.
    const standard = signCosRequest({
      method: "HEAD",
      config: COS_CONFIG,
      objectKey: "a.png",
      nowSeconds,
    });
    expect(standard.url).toBe(
      "https://example-assets-1234567890.cos.ap-guangzhou.myqcloud.com/a.png",
    );
  });

  test("deriveRemotePrefix derives from manifest.remote.url pathname, supports override, and rejects traversal, whitespace, and @", () => {
    expect(deriveRemotePrefix("https://cdn.example.com/example-game/v2/")).toBe("example-game/v2");
    expect(deriveRemotePrefix("https://cdn.example.com/")).toBe("");
    expect(deriveRemotePrefix("https://cdn.example.com/example-game/", "/custom/prefix/")).toBe(
      "custom/prefix",
    );
    expect(deriveRemotePrefix("https://cdn.example.com/example-game/", "")).toBe("");
    for (const bad of ["../escape", "a\\b", "a b", "user@host", "a?b", "a#b", "a\r\nb"]) {
      expect(() => deriveRemotePrefix("https://cdn.example.com/", bad)).toThrow(/cannot contain/);
    }
  });

  test("contentTypeForRemoteFile maps common game asset extensions accurately", () => {
    expect(contentTypeForRemoteFile("a1b2c3d4-10.png")).toBe("image/png");
    expect(contentTypeForRemoteFile("a1b2c3d4-10.mp3")).toBe("audio/mpeg");
    expect(contentTypeForRemoteFile("a1b2c3d4-10.json")).toBe("application/json");
    expect(contentTypeForRemoteFile("a1b2c3d4-10.unknown")).toBe("application/octet-stream");
  });
});

describe("provider config resolution, security validation, and credential isolation", () => {
  test("resolves COS and S3 configs via Effect ConfigProvider (Redacted secrets) and refuses ambiguous or incomplete setups", async () => {
    const cosConfig = await Effect.runPromise(
      resolveRemoteStorageConfig().pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              COS_BUCKET: "example-assets-1234567890",
              COS_REGION: "ap-guangzhou",
              COS_SECRET_ID: "cos-id",
              COS_SECRET_KEY: "cos-secret",
              COS_ACCELERATE: "true",
            }),
          ),
        ),
      ),
    );
    expect(cosConfig.provider).toBe("cos");
    if (cosConfig.provider === "cos") {
      expect(cosConfig.accelerate).toBe(true);
      expect(String(cosConfig.secretKey)).toBe("<redacted>");
      expect(Redacted.value(cosConfig.secretKey)).toBe("cos-secret");
    }

    const s3Config = await Effect.runPromise(
      resolveRemoteStorageConfig().pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              S3_BUCKET: "r2-bucket",
              S3_ENDPOINT: "https://account.r2.cloudflarestorage.com",
              S3_REGION: "auto",
              S3_ACCESS_KEY_ID: "r2-key-id",
              S3_SECRET_ACCESS_KEY: "r2-secret-key",
            }),
          ),
        ),
      ),
    );
    expect(s3Config.provider).toBe("s3");
    if (s3Config.provider === "s3") {
      expect(s3Config.forcePathStyle).toBe(true);
      expect(String(s3Config.secretAccessKey)).toBe("<redacted>");
    }

    // Ambiguous when both S3 and COS env vars exist without `--provider`.
    const ambigExit = await Effect.runPromiseExit(
      resolveRemoteStorageConfig().pipe(
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromUnknown({ S3_BUCKET: "b", COS_BUCKET: "c" })),
        ),
      ),
    );
    expectTypedReleaseError(ambigExit, /both S3 and COS.*--provider/);

    // Explicit `--provider cos` disambiguates and names missing fields.
    const missingExit = await Effect.runPromiseExit(
      resolveRemoteStorageConfig("cos").pipe(
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromUnknown({ COS_BUCKET: "only-bucket" })),
        ),
      ),
    );
    expectTypedReleaseError(missingExit, /COS_REGION.*COS_SECRET_ID.*COS_SECRET_KEY/);
  });

  test("rejects malicious bucket, region, endpoint, prefix, and headers as typed ReleaseError (Cause.Fail, never Cause.Die)", async () => {
    let networkCalls = 0;
    const noopClient = HttpClient.make((request) => {
      networkCalls += 1;
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(null, { status: 200 })),
      );
    });
    const dir = join(temp, "validation-empty");
    await mkdir(dir, { recursive: true });
    const bytes = new TextEncoder().encode("safe-bytes");
    const name = remoteName(bytes, ".bin");
    await Bun.write(join(dir, name), bytes);
    const manifest = makeManifest("https://cdn.example.com/v1/", [
      { name, asset: "a.bin", bytes: bytes.byteLength },
    ]);

    // Malicious buckets (SSRF host injection, traversal, userinfo, whitespace, CRLF).
    for (const badBucket of [
      "attacker.com#",
      "bad/bucket",
      "user@bucket",
      "bad..bucket",
      "bad bucket",
      "bad\r\nbucket",
      "UPPERCASE",
    ]) {
      const exit = await runUploadExit(manifest, dir, noopClient, {
        config: { ...S3_CONFIG, bucket: badBucket },
      });
      expectTypedReleaseError(exit, /S3_BUCKET/);

      const envExit = await Effect.runPromiseExit(
        resolveRemoteStorageConfig("cos").pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                COS_BUCKET: badBucket,
                COS_REGION: "ap-guangzhou",
                COS_SECRET_ID: "id-1",
                COS_SECRET_KEY: "key-1",
              }),
            ),
          ),
        ),
      );
      expectTypedReleaseError(envExit, /COS_BUCKET/);
    }

    // Malicious regions.
    for (const badRegion of ["us-east-1/evil", "us east", "us@east", "us\r\neast", "US-EAST-1"]) {
      const exit = await runUploadExit(manifest, dir, noopClient, {
        config: { ...S3_CONFIG, region: badRegion },
      });
      expectTypedReleaseError(exit, /S3_REGION/);
    }

    // Malicious endpoints (non-loopback http://, @ userinfo, .. traversal, raw CRLF/whitespace, ?/#).
    for (const badEndpoint of [
      "http://cdn-origin.example.com",
      "http://192.168.1.10:9000",
      "https://user:pass@cdn.example.com",
      "https://cdn.example.com/a/../b",
      "https://cdn.example.com/a/%2e%2e/b",
      "https://cdn.example.com/a\r\nX-Injected: 1",
      "https://cdn.example.com/a b",
      "https://cdn.example.com/a?foo=1",
      "https://cdn.example.com/a#frag",
      "ftp://cdn.example.com",
    ]) {
      const exit = await runUploadExit(manifest, dir, noopClient, {
        config: { ...S3_CONFIG, endpoint: badEndpoint },
      });
      expectTypedReleaseError(exit, /S3_ENDPOINT/);

      const envExit = await Effect.runPromiseExit(
        resolveRemoteStorageConfig("s3").pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                S3_BUCKET: "game-assets",
                S3_REGION: "us-east-1",
                S3_ENDPOINT: badEndpoint,
                S3_ACCESS_KEY_ID: "ak-1",
                S3_SECRET_ACCESS_KEY: "sk-1",
              }),
            ),
          ),
        ),
      );
      expectTypedReleaseError(envExit, /S3_ENDPOINT/);
    }

    // Loopback HTTP endpoints (`localhost`, `127.0.0.1`, `[::1]`) are accepted cleanly.
    for (const loopback of [
      "http://localhost:9000",
      "http://127.0.0.1:9000",
      "http://[::1]:9000",
    ]) {
      const signed = signS3UploadRequest({
        method: "HEAD",
        config: { ...S3_CONFIG, endpoint: loopback, forcePathStyle: true },
        objectKey: "a.bin",
      });
      expect(signed.url).toStartWith(loopback);
    }

    // Malicious prefix returns typed ReleaseError (Cause.Fail).
    for (const badPrefix of ["a b", "user@host", "../escape", "a\r\nb"]) {
      const exit = await runUploadExit(manifest, dir, noopClient, {
        config: S3_CONFIG,
        prefix: badPrefix,
      });
      expectTypedReleaseError(exit, /--prefix/);
    }

    // Malicious caller headers (RFC 7230, CRLF, protected header override) are rejected on S3 and COS.
    for (const badHeaders of [
      { "Bad Header": "ok" } as Record<string, string>,
      { "x-custom": "ok\r\nEvil: 1" },
      { Host: "evil.example.com" },
      { Authorization: "forged" },
      { "X-Amz-Date": "20260101T000000Z" },
      { "X-Amz-Content-Sha256": "0".repeat(64) },
      { "X-Amz-Security-Token": "forged" },
      { "X-Cos-Security-Token": "forged" },
    ]) {
      expect(() =>
        signS3UploadRequest({
          method: "PUT",
          config: S3_CONFIG,
          objectKey: "a.bin",
          headers: badHeaders,
        }),
      ).toThrow(ReleaseError);
      expect(() =>
        signCosRequest({
          method: "PUT",
          config: COS_CONFIG,
          objectKey: "a.bin",
          headers: badHeaders,
        }),
      ).toThrow(ReleaseError);
    }

    expect(networkCalls).toBe(0);
  });

  test("sanitizedEnv strips WeChat, S3, AWS, and COS credentials while preserving non-secret variables", () => {
    const dirty: Record<string, string | undefined> = {
      PATH: "/usr/bin",
      NODE_ENV: "production",
      [WECHAT_KEY_ENV]: "wx-secret",
      [WECHAT_KEY_FILE_ENV]: "/tmp/key.pem",
      [S3_ACCESS_KEY_ID_ENV]: "s3-id",
      [S3_SECRET_ACCESS_KEY_ENV]: "s3-secret",
      [S3_SESSION_TOKEN_ENV]: "s3-tok",
      [AWS_ACCESS_KEY_ID_ENV]: "aws-id",
      [AWS_SECRET_ACCESS_KEY_ENV]: "aws-secret",
      [AWS_SESSION_TOKEN_ENV]: "aws-tok",
      [COS_SECRET_ID_ENV]: "cos-id",
      [COS_SECRET_KEY_ENV]: "cos-secret",
      [COS_SESSION_TOKEN_ENV]: "cos-tok",
    };
    const clean = sanitizedEnv(dirty);
    expect(clean).toEqual({ PATH: "/usr/bin", NODE_ENV: "production" });
  });
});

describe("uploadRemoteFiles behavior", () => {
  test("skips unchanged objects only on strong matching ETag and re-uploads on weak, missing, opaque, or mismatched-part-count ETag", async () => {
    const dir = join(temp, "head-put-fail-closed");
    await mkdir(dir, { recursive: true });
    const existingBytes = new TextEncoder().encode("already-on-cdn");
    const missingBytes = new TextEncoder().encode("brand-new-png-bytes");
    const weakBytes = new TextEncoder().encode("weak-etag-bytes");
    const noEtagBytes = new TextEncoder().encode("missing-etag-bytes");
    const opaqueBytes = new TextEncoder().encode("opaque-etag-bytes");
    const wrongPartBytes = new TextEncoder().encode("wrong-part-etag-bytes");

    const entries = [
      { bytes: existingBytes, name: remoteName(existingBytes, ".mp3"), asset: "bgm/title.mp3" },
      { bytes: missingBytes, name: remoteName(missingBytes, ".png"), asset: "sprites/hero.png" },
      { bytes: weakBytes, name: remoteName(weakBytes, ".png"), asset: "sprites/weak.png" },
      { bytes: noEtagBytes, name: remoteName(noEtagBytes, ".png"), asset: "sprites/noetag.png" },
      { bytes: opaqueBytes, name: remoteName(opaqueBytes, ".png"), asset: "sprites/opaque.png" },
      {
        bytes: wrongPartBytes,
        name: remoteName(wrongPartBytes, ".png"),
        asset: "sprites/parts.png",
      },
    ];
    for (const item of entries) await Bun.write(join(dir, item.name), item.bytes);

    const headBySuffix = new Map<string, Response>([
      [
        entries[0]!.name,
        new Response(null, {
          status: 200,
          headers: {
            "content-length": String(existingBytes.byteLength),
            etag: `"${md5Hex(existingBytes)}"`,
          },
        }),
      ],
      [entries[1]!.name, new Response(null, { status: 404 })],
      [
        entries[2]!.name,
        new Response(null, {
          status: 200,
          headers: {
            "content-length": String(weakBytes.byteLength),
            etag: `W/"${md5Hex(weakBytes)}"`,
          },
        }),
      ],
      [
        entries[3]!.name,
        new Response(null, {
          status: 200,
          headers: { "content-length": String(noEtagBytes.byteLength) },
        }),
      ],
      [
        entries[4]!.name,
        new Response(null, {
          status: 200,
          headers: {
            "content-length": String(opaqueBytes.byteLength),
            etag: '"kms-opaque-custom-etag"',
          },
        }),
      ],
      [
        entries[5]!.name,
        new Response(null, {
          status: 200,
          headers: {
            "content-length": String(wrongPartBytes.byteLength),
            etag: `"${"a".repeat(32)}-5"`,
          },
        }),
      ],
    ]);

    const putCalls: { url: string; headers: Record<string, string> }[] = [];
    const mockClient = HttpClient.make((request) => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(request.headers)) {
        if (typeof v === "string") headers[k.toLowerCase()] = v;
      }
      const leaf = new URL(request.url).pathname.split("/").pop() ?? "";
      if (request.method === "HEAD") {
        const res = headBySuffix.get(leaf) ?? new Response(null, { status: 404 });
        return Effect.succeed(HttpClientResponse.fromWeb(request, res.clone()));
      }
      if (request.method === "PUT") {
        putCalls.push({ url: request.url, headers });
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(null, { status: 200, headers: { etag: `"${"b".repeat(32)}"` } }),
          ),
        );
      }
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response("unexpected", { status: 500 })),
      );
    });

    const manifest = makeManifest(
      "https://cdn.example.com/game/v1/",
      entries.map(({ name, asset, bytes }) => ({ name, asset, bytes: bytes.byteLength })),
    );

    const summary = await runUpload(manifest, dir, mockClient, { config: S3_CONFIG });
    expect(summary).toMatchObject({
      provider: "s3",
      bucket: "game-assets",
      prefix: "game/v1",
      total: 6,
      uploaded: 5,
      skipped: 1,
    });

    // Only `existingBytes` was skipped; all 5 others (404, weak, missing, opaque, mismatched-parts) uploaded.
    expect(putCalls).toHaveLength(5);
    const missingPut = putCalls.find((c) => c.url.endsWith(`/${entries[1]!.name}`))!;
    expect(missingPut.url).toBe(
      `https://game-assets.s3.us-east-1.amazonaws.com/game/v1/${entries[1]!.name}`,
    );
    expect(missingPut.headers["cache-control"]).toBe(IMMUTABLE_CACHE_CONTROL);
    expect(missingPut.headers["content-type"]).toBe("image/png");
    expect(missingPut.headers["content-md5"]).toBe(
      createHash("md5").update(missingBytes).digest("base64"),
    );
    expect(missingPut.headers.authorization).toStartWith("AWS4-HMAC-SHA256 ");
  });

  test("uses COS 2 MiB/1 MiB multipart defaults, S3 5 MiB minimum part size, and aborts multipart on failure", async () => {
    const dir = join(temp, "multipart");
    await mkdir(dir, { recursive: true });
    // 2.2 MiB deterministic buffer -> COS splits into 3 parts (1 MiB, 1 MiB, 0.2 MiB); S3 uses single PUT (< 5 MiB).
    const size = 2 * 1024 * 1024 + 200_000;
    const large = new Uint8Array(size);
    for (let i = 0; i < size; i += 4096) large[i] = i & 0xff;
    const name = remoteName(large, ".bin");
    await Bun.write(join(dir, name), large);
    const manifest = makeManifest("https://cdn.example.com/big/", [
      { name, asset: "packs/big.bin", bytes: large.byteLength },
    ]);

    // S3 rejects custom multipartPartSizeBytes < 5 MiB with typed ReleaseError.
    const noopClient = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
    );
    const smallPartExit = await runUploadExit(manifest, dir, noopClient, {
      config: S3_CONFIG,
      multipartPartSizeBytes: 1 * 1024 * 1024,
    });
    expectTypedReleaseError(
      smallPartExit,
      /S3 multipartPartSizeBytes must be an integer >= 5242880/,
    );

    // S3 uploads 2.2 MiB object as single-part PUT (threshold is 5 MiB on S3).
    let s3SinglePut = false;
    const s3Client = HttpClient.make((request) => {
      if (request.method === "HEAD") {
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(null, { status: 404 })),
        );
      }
      if (request.method === "PUT") {
        s3SinglePut = true;
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(null, { status: 200, headers: { etag: `"${md5Hex(large)}"` } }),
          ),
        );
      }
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response("unexpected multipart on 2.2 MiB S3", { status: 500 }),
        ),
      );
    });
    const s3Summary = await runUpload(manifest, dir, s3Client, { config: S3_CONFIG });
    expect(s3Summary.uploaded).toBe(1);
    expect(s3SinglePut).toBe(true);

    // COS automatically switches to 3-part multipart upload at >= 2 MiB (1 MiB parts).
    const seenParts = new Map<number, number>();
    let initiated = false;
    let completedXml = "";
    let initCacheControl = "";
    const cosClient = HttpClient.make((request) => {
      const url = new URL(request.url);
      if (request.method === "HEAD") {
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(null, { status: 404 })),
        );
      }
      if (request.method === "POST" && url.searchParams.has("uploads")) {
        initiated = true;
        initCacheControl = String(request.headers["cache-control"] ?? "");
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              "<InitiateMultipartUploadResult><UploadId>up-xyz</UploadId></InitiateMultipartUploadResult>",
              { status: 200 },
            ),
          ),
        );
      }
      if (request.method === "PUT" && url.searchParams.get("uploadId") === "up-xyz") {
        const partNum = Number(url.searchParams.get("partNumber"));
        const body = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array(0);
        seenParts.set(partNum, body.byteLength);
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(null, { status: 200, headers: { etag: `"etag-part-${partNum}"` } }),
          ),
        );
      }
      if (request.method === "POST" && url.searchParams.get("uploadId") === "up-xyz") {
        const body = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array(0);
        completedXml = new TextDecoder().decode(body);
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response("<CompleteMultipartUploadResult></CompleteMultipartUploadResult>", {
              status: 200,
            }),
          ),
        );
      }
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response("unexpected", { status: 500 })),
      );
    });

    const summary = await runUpload(manifest, dir, cosClient, {
      config: COS_CONFIG,
      retryBaseDelayMs: 1,
    });
    expect(summary.uploaded).toBe(1);
    expect(initiated).toBe(true);
    expect(initCacheControl).toBe(IMMUTABLE_CACHE_CONTROL);
    expect([...seenParts.entries()].sort((a, b) => a[0] - b[0])).toEqual([
      [1, 1024 * 1024],
      [2, 1024 * 1024],
      [3, 200_000],
    ]);
    expect(completedXml).toContain(
      "<PartNumber>1</PartNumber><ETag>&quot;etag-part-1&quot;</ETag>",
    );
    expect(completedXml).toContain(
      "<PartNumber>3</PartNumber><ETag>&quot;etag-part-3&quot;</ETag>",
    );

    // Matching strong multipart ETag with exact same part count skips upload on HEAD.
    const partSize = 1024 * 1024;
    const partMd5s = [
      createHash("md5").update(large.subarray(0, partSize)).digest(),
      createHash("md5")
        .update(large.subarray(partSize, 2 * partSize))
        .digest(),
      createHash("md5")
        .update(large.subarray(2 * partSize))
        .digest(),
    ];
    const exactMultipartEtag = `"${createHash("md5").update(Buffer.concat(partMd5s)).digest("hex")}-3"`;
    let putCalled = false;
    const skipMultiClient = HttpClient.make((request) => {
      if (request.method === "HEAD") {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(null, {
              status: 200,
              headers: {
                "content-length": String(large.byteLength),
                etag: exactMultipartEtag,
              },
            }),
          ),
        );
      }
      putCalled = true;
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response("should not upload", { status: 500 })),
      );
    });
    const skippedMulti = await runUpload(manifest, dir, skipMultiClient, { config: COS_CONFIG });
    expect(skippedMulti.skipped).toBe(1);
    expect(skippedMulti.uploaded).toBe(0);
    expect(putCalled).toBe(false);

    // Mid-upload fatal failure aborts the multipart upload so no orphan parts remain.
    let aborted = false;
    const abortingClient = HttpClient.make((request) => {
      const url = new URL(request.url);
      if (request.method === "HEAD") {
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(null, { status: 404 })),
        );
      }
      if (request.method === "POST" && url.searchParams.has("uploads")) {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              "<InitiateMultipartUploadResult><UploadId>up-abort</UploadId></InitiateMultipartUploadResult>",
              { status: 200 },
            ),
          ),
        );
      }
      if (request.method === "PUT" && url.searchParams.get("partNumber") === "2") {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }),
          ),
        );
      }
      if (request.method === "PUT") {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(null, { status: 200, headers: { etag: '"ok"' } }),
          ),
        );
      }
      if (request.method === "DELETE" && url.searchParams.get("uploadId") === "up-abort") {
        aborted = true;
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(null, { status: 204 })),
        );
      }
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response("unexpected", { status: 500 })),
      );
    });
    const abortExit = await runUploadExit(manifest, dir, abortingClient, {
      config: COS_CONFIG,
      retryBaseDelayMs: 1,
      maxRetries: 0,
    });
    expectTypedReleaseError(abortExit, /HTTP 403/);
    expect(aborted).toBe(true);
  });

  test("retries transient 503/UserNetworkTooSlow and guarantees zero Authorization/secret/token leakage in message, cause, and JSON", async () => {
    const dir = join(temp, "retries");
    await mkdir(dir, { recursive: true });
    const bytes = new TextEncoder().encode("retry-me");
    const name = remoteName(bytes, ".json");
    await Bun.write(join(dir, name), bytes);

    const manifest = makeManifest("https://cdn.example.com/assets/", [
      { name, asset: "data/level.json", bytes: bytes.byteLength },
    ]);

    let putAttempts = 0;
    const retryClient = HttpClient.make((request) => {
      if (request.method === "HEAD") {
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(null, { status: 404 })),
        );
      }
      putAttempts += 1;
      if (putAttempts === 1) {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response("<Error><Code>SlowDown</Code><Message>slow down</Message></Error>", {
              status: 503,
            }),
          ),
        );
      }
      if (putAttempts === 2) {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              "<Error><Code>UserNetworkTooSlow</Code><Message>network too slow</Message></Error>",
              { status: 400 },
            ),
          ),
        );
      }
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(null, { status: 200, headers: { etag: `"${md5Hex(bytes)}"` } }),
        ),
      );
    });

    const summary = await runUpload(manifest, dir, retryClient, {
      config: COS_CONFIG,
      retryBaseDelayMs: 1,
      maxRetries: 3,
    });
    expect(summary.uploaded).toBe(1);
    expect(putAttempts).toBe(3);

    // 1. Transport error carrying signed `HttpClientRequest` (with Authorization + sessionToken) must NEVER leak in message, cause, or JSON.
    const s3WithToken: S3UploadConfig = {
      ...S3_CONFIG,
      sessionToken: Redacted.make("STS_TOP_SECRET_SESSION_TOKEN_999"),
    };
    const transportFailClient = HttpClient.make((request) =>
      Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            cause: new Error(
              `socket reset Authorization: ${String(request.headers.authorization)} x-amz-security-token=STS_TOP_SECRET_SESSION_TOKEN_999`,
            ),
          }),
        }),
      ),
    );
    const transportExit = await runUploadExit(manifest, dir, transportFailClient, {
      config: s3WithToken,
      retryBaseDelayMs: 1,
      maxRetries: 0,
    });
    const transportErr = expectTypedReleaseError(transportExit, /TransportError/);
    expect(transportErr.cause).toBeUndefined();
    const transportDump = `${transportErr.message}\n${JSON.stringify(transportErr)}`;
    expect(transportDump).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(transportDump).not.toContain("wJalrXUtnFEMI");
    expect(transportDump).not.toContain("STS_TOP_SECRET_SESSION_TOKEN_999");
    expect(transportDump).not.toMatch(/Signature=[0-9a-f]{16,}/i);

    // 2. Fatal HTTP 403 echoing raw, URL-encoded, and COS auth fragments must not retry and must redact everything.
    let fatalPutAttempts = 0;
    const cosWithToken: CosUploadConfig = {
      ...COS_CONFIG,
      sessionToken: Redacted.make("COS_SECRET_STS_TOKEN_777"),
    };
    const fatalClient = HttpClient.make((request) => {
      if (request.method === "HEAD") {
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(null, { status: 404 })),
        );
      }
      fatalPutAttempts += 1;
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(
            `<Error><Code>AccessDenied</Code><Message>denied q-ak=AKIDtestSecretId12345 q-signature=deadbeef1234567890 key=${encodeRfc3986("SuperSecretCosKey98765")} tok=COS_SECRET_STS_TOKEN_777</Message></Error>`,
            { status: 403 },
          ),
        ),
      );
    });

    const fatalExit = await runUploadExit(manifest, dir, fatalClient, {
      config: cosWithToken,
      retryBaseDelayMs: 1,
      maxRetries: 3,
    });
    expect(fatalPutAttempts).toBe(1);
    const fatalErr = expectTypedReleaseError(fatalExit, /HTTP 403/);
    expect(fatalErr.cause).toBeUndefined();
    const fatalDump = `${fatalErr.message}\n${JSON.stringify(fatalErr)}`;
    expect(fatalDump).toContain("[redacted]");
    expect(fatalDump).not.toContain("AKIDtestSecretId12345");
    expect(fatalDump).not.toContain("SuperSecretCosKey98765");
    expect(fatalDump).not.toContain("COS_SECRET_STS_TOKEN_777");
    expect(fatalDump).not.toContain("deadbeef1234567890");
  });

  test("rejects invalid RemoteName, path traversal, symlinks, and hash mismatches before any HTTP call", async () => {
    let networkCalls = 0;
    const failOnNetwork = HttpClient.make((request) => {
      networkCalls += 1;
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(null, { status: 200 })),
      );
    });

    const dir = join(temp, "security");
    const outside = join(temp, "outside-secret.png");
    await mkdir(dir, { recursive: true });
    await Bun.write(outside, "top-secret");

    // 1. Path traversal / invalid RemoteName.
    const badNameManifest = makeManifest("https://cdn.example.com/a/", [
      { name: "../outside-secret.png", asset: "bad.png", bytes: 10 },
    ]);
    await expect(
      runUpload(badNameManifest, dir, failOnNetwork, { config: S3_CONFIG }),
    ).rejects.toThrow(/invalid remote file name/);

    // 2. Symlink inside remote directory.
    const payload = new TextEncoder().encode("top-secret");
    const symlinkName = remoteName(payload, ".png");
    await symlink(outside, join(dir, symlinkName));
    const symlinkManifest = makeManifest("https://cdn.example.com/a/", [
      { name: symlinkName, asset: "link.png", bytes: payload.byteLength },
    ]);
    await expect(
      runUpload(symlinkManifest, dir, failOnNetwork, { config: S3_CONFIG }),
    ).rejects.toThrow(/refusing symbolic link/);

    // 3. Symlinked remote directory itself.
    const linkedDir = join(temp, "linked-remote-dir");
    await symlink(dir, linkedDir);
    await expect(
      runUpload(symlinkManifest, linkedDir, failOnNetwork, { config: S3_CONFIG }),
    ).rejects.toThrow(/refusing symbolic link/);

    // 4. Local file bytes tampered so `isRemoteFile` fails.
    const validBytes = new TextEncoder().encode("original-content");
    const tamperedName = remoteName(validBytes, ".png");
    await Bun.write(join(dir, tamperedName), new TextEncoder().encode("tampered-content"));
    const tamperedManifest = makeManifest("https://cdn.example.com/a/", [
      { name: tamperedName, asset: "tampered.png", bytes: validBytes.byteLength },
    ]);
    await expect(
      runUpload(tamperedManifest, dir, failOnNetwork, { config: S3_CONFIG }),
    ).rejects.toThrow(/does not match its content hash/);

    expect(networkCalls).toBe(0);
  });
});
