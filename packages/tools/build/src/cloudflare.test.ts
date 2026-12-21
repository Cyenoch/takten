import { afterAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHostEffect,
  loadProject,
  platformOf,
  ProblemError,
  TARGETS,
} from "@takten/tools-host";
import { Effect } from "effect";

import {
  BuildServiceKey,
  buildTools,
  checkCloudflareLimits,
  CLOUDFLARE_MAX_STATIC_FILE_BYTES,
  CLOUDFLARE_ROUTE_DEFAULTS,
  CLOUDFLARE_WORKER_COMPRESSED_LIMITS,
  cloudflareHeaders,
  cloudflareWranglerConfig,
  resolveCloudflareMode,
  sanitizeWorkerName,
} from "./index";
import { buildMark, markedFile, replaceOutput } from "./output";

const temp = await mkdtemp(join(tmpdir(), "takten-cloudflare-build-"));
afterAll(() => rm(temp, { recursive: true, force: true }));

const MINIMAL_SCENE = `${JSON.stringify({ entities: {} }, null, 2)}\n`;
const MINIMAL_GAME = `import { createApp } from "@takten/core";
import { Effect } from "effect";

export function configure() {
  return Effect.succeed(createApp());
}
`;

async function createFixtureProject(
  name: string,
  configPatch: Record<string, unknown> = {},
  extraFiles: Readonly<Record<string, string>> = {},
): Promise<string> {
  const dir = join(temp, name);
  await mkdir(join(dir, "src"), { recursive: true });
  await mkdir(join(dir, "scenes"), { recursive: true });
  await mkdir(join(dir, "assets"), { recursive: true });
  const config = {
    name,
    entry: "src/main.ts",
    assets: "assets",
    startScene: "scenes/main.scene",
    ...configPatch,
  };
  await Bun.write(join(dir, "takten.json"), `${JSON.stringify(config, null, 2)}\n`);
  await Bun.write(join(dir, "src/main.ts"), MINIMAL_GAME);
  await Bun.write(join(dir, "scenes/main.scene"), MINIMAL_SCENE);
  for (const [rel, content] of Object.entries(extraFiles)) {
    const abs = join(dir, rel);
    await mkdir(join(abs, ".."), { recursive: true });
    await Bun.write(abs, content);
  }
  return dir;
}

async function runCloudflareBuild(projectDir: string, outDir?: string) {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const created = yield* createHostEffect();
        yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* created.project.open(projectDir);
        const build = yield* created.service(BuildServiceKey);
        return yield* build.run("cloudflare", outDir);
      }),
    ),
  );
}

describe("Task 1.1 & 1.2: cloudflare target config, marker, and CLI guard", () => {
  test("TARGETS includes cloudflare mapped onto web platform and cloudflare.json marker", () => {
    expect(TARGETS).toContain("cloudflare");
    expect(platformOf("cloudflare")).toBe("web");
    expect(markedFile("cloudflare")).toBe("cloudflare.json");
    expect(buildMark("cloudflare")).toBe("Built with @takten/build for cloudflare");
  });

  test("takten.json validates targets.cloudflare defaults, bindings, server.workerEntry, and rejects secrets/excess keys", async () => {
    const validDir = await createFixtureProject("cf-schema-valid", {
      server: {
        entry: "src/server/main.ts",
        workerEntry: "src/server/worker.ts",
      },
      targets: {
        cloudflare: {
          name: "my-cf-game",
          compatibilityDate: "2026-03-01",
          compatibilityFlags: ["nodejs_compat"],
          mode: "fullstack",
          plan: "paid",
          notFoundHandling: "404-page",
          coopCoep: true,
          bindings: {
            durableObjects: [{ binding: "ROOMS", className: "GameRoomDO" }],
            d1: [{ binding: "DB", databaseName: "game-db", databaseId: "db-123" }],
            r2: [{ binding: "SAVES", bucketName: "game-saves" }],
            kv: [{ binding: "CACHE", id: "kv-123" }],
            vars: { PUBLIC_REGION: "edge" },
          },
        },
      },
    });
    const project = await loadProject(validDir);
    const cf = project.config.targets.cloudflare!;
    expect(cf.name).toBe("my-cf-game");
    expect(cf.mode).toBe("fullstack");
    expect(cf.plan).toBe("paid");
    expect(cf.coopCoep).toBe(true);
    expect(cf.bindings.durableObjects[0]?.binding).toBe("ROOMS");
    expect(project.config.server?.workerEntry).toBe("src/server/worker.ts");

    const secretDir = await createFixtureProject("cf-schema-secret", {
      targets: {
        cloudflare: {
          bindings: {
            vars: { JWT_SECRET: "nope" },
          },
        },
      },
    });
    await expect(loadProject(secretDir)).rejects.toThrow(/secret/i);

    const excessDir = await createFixtureProject("cf-schema-excess", {
      targets: {
        cloudflare: {
          unknownFlag: true,
        },
      },
    });
    await expect(loadProject(excessDir)).rejects.toThrow();
  });

  test("CLI rejects --aot for cloudflare target with usage exit code", async () => {
    const dir = await createFixtureProject("cf-cli-aot");
    const proc = Bun.spawn(
      [
        process.execPath,
        "packages/tools/cli/src/main.ts",
        "build",
        dir,
        "--target",
        "cloudflare",
        "--aot",
      ],
      {
        cwd: resolveRepoRoot(),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(code).not.toBe(0);
    expect(`${stdout}\n${stderr}`).toMatch(/--aot/);
  });
});

describe("Task 2.1 & 2.2: static web packaging, headers, wrangler.jsonc, and host limits", () => {
  test("packages a pure web game into dist/cloudflare/public with _headers, wrangler.jsonc, and cloudflare.json", async () => {
    const dir = await createFixtureProject(
      "My Edge Game!",
      {
        targets: {
          cloudflare: {
            coopCoep: true,
          },
        },
      },
      {
        "assets/hello.txt": "edge asset",
      },
    );
    const outDir = join(dir, "dist", "cloudflare");
    const report = await runCloudflareBuild(dir, outDir);
    expect(report.target).toBe("cloudflare");
    expect(report.mode).toBe("static");

    expect(existsSync(join(outDir, "public", "index.html"))).toBe(true);
    expect(existsSync(join(outDir, "public", "_headers"))).toBe(true);
    expect(existsSync(join(outDir, "wrangler.jsonc"))).toBe(true);
    expect(existsSync(join(outDir, "cloudflare.json"))).toBe(true);
    expect(existsSync(join(outDir, "worker.js"))).toBe(false);

    const headers = await Bun.file(join(outDir, "public", "_headers")).text();
    expect(headers).toContain("Cache-Control: public, max-age=31536000, immutable");
    expect(headers).toContain("Cache-Control: no-cache");
    expect(headers).toContain("X-Content-Type-Options: nosniff");
    expect(headers).toContain("Referrer-Policy: same-origin");
    expect(headers).toContain("Cross-Origin-Opener-Policy: same-origin");
    expect(headers).toContain("Cross-Origin-Embedder-Policy: require-corp");

    const wranglerText = await Bun.file(join(outDir, "wrangler.jsonc")).text();
    const wranglerJson = JSON.parse(wranglerText.replace(/^\/\/.*\n/, "")) as Record<
      string,
      unknown
    >;
    expect(wranglerJson.name).toBe(sanitizeWorkerName("My Edge Game!"));
    expect(wranglerJson.main).toBeUndefined();
    expect(wranglerJson.assets).toEqual({
      directory: "./public",
      not_found_handling: "single-page-application",
    });

    const manifest = JSON.parse(await Bun.file(join(outDir, "cloudflare.json")).text()) as Record<
      string,
      unknown
    >;
    expect(manifest.description).toBe(buildMark("cloudflare"));
    expect(manifest.mode).toBe("static");
    expect(manifest.staticDir).toBe("public");

    // Atomic replaceOutput preserves prior cloudflare.json on failure
    await expect(
      Effect.runPromise(
        replaceOutput(outDir, "cloudflare", async () => {
          throw new Error("simulated failure");
        }),
      ),
    ).rejects.toThrow("simulated failure");
    expect(existsSync(join(outDir, "cloudflare.json"))).toBe(true);
  });

  test("enforces Cloudflare 25 MiB static file, plan file count, and compressed Worker+WASM limits", () => {
    const tooLargeStatic = checkCloudflareLimits({
      plan: "free",
      staticFiles: [
        { path: "public/assets/huge.bin", bytes: CLOUDFLARE_MAX_STATIC_FILE_BYTES + 1 },
      ],
    });
    expect(tooLargeStatic.problems.length).toBe(1);
    expect(tooLargeStatic.problems[0]!.code).toBe("cloudflare-limits");
    expect(tooLargeStatic.problems[0]!.file).toBe("public/assets/huge.bin");

    const manyFiles = Array.from({ length: 20_001 }, (_, i) => ({
      path: `public/assets/f${i}.txt`,
      bytes: 16,
    }));
    expect(checkCloudflareLimits({ plan: "free", staticFiles: manyFiles }).problems.length).toBe(1);
    expect(checkCloudflareLimits({ plan: "paid", staticFiles: manyFiles }).problems.length).toBe(0);

    // Random incompressible payload > 3 MiB fails on Free, passes on Paid
    const big = new Uint8Array(CLOUDFLARE_WORKER_COMPRESSED_LIMITS.free + 128 * 1024);
    for (let off = 0; off < big.length; off += 65536) {
      crypto.getRandomValues(big.subarray(off, Math.min(off + 65536, big.length)));
    }
    const freeRes = checkCloudflareLimits({
      plan: "free",
      staticFiles: [],
      workerArtifacts: [{ path: "worker.js", bytes: big }],
    });
    expect(freeRes.problems.length).toBe(1);
    expect(freeRes.problems[0]!.file).toBe("worker.js");
    expect(
      checkCloudflareLimits({
        plan: "paid",
        staticFiles: [],
        workerArtifacts: [{ path: "worker.js", bytes: big }],
      }).problems.length,
    ).toBe(0);
  });

  test("cloudflareHeaders omits COOP/COEP by default", () => {
    const h = cloudflareHeaders(false);
    expect(h).not.toContain("Cross-Origin-Opener-Policy");
    expect(h).toContain("X-Content-Type-Options: nosniff");
  });
});

describe("Task 5.1: fullstack & worker-only bundling, static .wasm imports, and forbidden import guards", () => {
  test("bundles fullstack mode with static box2d.wasm ES import, run_worker_first, and bindings", async () => {
    const dir = await createFixtureProject(
      "cf-fullstack",
      {
        server: {
          entry: "src/server/main.ts",
          workerEntry: "src/server/worker.ts",
          apiPrefix: "/api",
          rpcPrefix: "/rpc",
          wsPrefix: "/rooms",
        },
        targets: {
          cloudflare: {
            bindings: {
              durableObjects: [{ binding: "GAME_ROOMS", className: "GameRoom" }],
              d1: [{ binding: "DB", databaseName: "game" }],
            },
          },
        },
      },
      {
        "src/server/worker.ts": `import { box2dPhysics2d } from "@takten/physics2d-box2d";
export const physicsFactory = () => box2dPhysics2d();
export default {
  async fetch(request: Request, env: { ASSETS?: { fetch(r: Request): Promise<Response> } }) {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") return new Response(JSON.stringify({ ok: true }));
    return env.ASSETS ? env.ASSETS.fetch(request) : new Response("not found", { status: 404 });
  },
};
`,
      },
    );
    const outDir = join(dir, "dist", "cloudflare");
    const report = await runCloudflareBuild(dir, outDir);
    expect(report.mode).toBe("fullstack");
    expect(existsSync(join(outDir, "public", "index.html"))).toBe(true);
    expect(existsSync(join(outDir, "worker.js"))).toBe(true);
    expect(existsSync(join(outDir, "wasm", "box2d.wasm"))).toBe(true);

    const workerJs = await Bun.file(join(outDir, "worker.js")).text();
    expect(workerJs).toContain("./wasm/box2d.wasm");

    const wranglerJson = JSON.parse(
      (await Bun.file(join(outDir, "wrangler.jsonc")).text()).replace(/^\/\/.*\n/, ""),
    ) as Record<string, unknown>;
    expect(wranglerJson.main).toBe("./worker.js");
    expect(wranglerJson.assets).toEqual({
      directory: "./public",
      not_found_handling: "single-page-application",
      binding: "ASSETS",
      run_worker_first: ["/api", "/api/*", "/rpc", "/rpc/*", "/rooms", "/rooms/*", "/healthz"],
    });
    expect(wranglerJson.rules).toEqual([
      { type: "CompiledWasm", globs: ["**/*.wasm"], fallthrough: false },
    ]);
    expect(wranglerJson.durable_objects).toEqual({
      bindings: [{ name: "GAME_ROOMS", class_name: "GameRoom" }],
    });
    expect(wranglerJson.migrations).toEqual([{ tag: "v1", new_sqlite_classes: ["GameRoom"] }]);
  });

  test("bundles worker-only mode without emitting public/ directory or assets block", async () => {
    const dir = await createFixtureProject(
      "cf-worker-only",
      {
        server: {
          entry: "src/server/main.ts",
          workerEntry: "src/server/worker.ts",
        },
        targets: {
          cloudflare: {
            mode: "worker",
          },
        },
      },
      {
        "src/server/worker.ts": `export default {
  fetch() { return new Response("ok"); }
};
`,
      },
    );
    const outDir = join(dir, "dist", "cloudflare");
    const report = await runCloudflareBuild(dir, outDir);
    expect(report.mode).toBe("worker");
    expect(existsSync(join(outDir, "worker.js"))).toBe(true);
    expect(existsSync(join(outDir, "public"))).toBe(false);
    const wranglerJson = JSON.parse(
      (await Bun.file(join(outDir, "wrangler.jsonc")).text()).replace(/^\/\/.*\n/, ""),
    ) as Record<string, unknown>;
    expect(wranglerJson.main).toBe("./worker.js");
    expect(wranglerJson.assets).toBeUndefined();
  });

  test("fails explicitly when worker or fullstack mode lacks server.workerEntry", async () => {
    const dir = await createFixtureProject("cf-missing-entry", {
      targets: { cloudflare: { mode: "worker" } },
    });
    const project = await loadProject(dir);
    expect(() => resolveCloudflareMode(project)).toThrow(ProblemError);
    await expect(runCloudflareBuild(dir)).rejects.toThrow(/server\.workerEntry/);
  });

  test("rejects Bun-only and unsupported Node imports in worker bundles with source file diagnostics", async () => {
    const dir = await createFixtureProject(
      "cf-forbidden-bun",
      {
        server: {
          entry: "src/server/main.ts",
          workerEntry: "src/server/worker.ts",
        },
        targets: { cloudflare: { mode: "worker" } },
      },
      {
        "src/server/helper.ts": `import { Database } from "bun:sqlite";
export const openDb = () => new Database(":memory:");
`,
        "src/server/worker.ts": `import { openDb } from "./helper";
export default { fetch() { openDb(); return new Response("nope"); } };
`,
      },
    );
    const outDir = join(dir, "dist", "cloudflare");
    let caught: unknown;
    try {
      await runCloudflareBuild(dir, outDir);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ProblemError);
    const pe = caught as ProblemError;
    expect(
      pe.problems.some((p) => p.file === "src/server/helper.ts" && /bun:sqlite/.test(p.message)),
    ).toBe(true);
    expect(existsSync(outDir)).toBe(false);
  });

  test("warns when a Cloudflare Worker bundle imports @takten/physics2d-rapier", async () => {
    const dir = await createFixtureProject(
      "cf-rapier-warn",
      {
        server: {
          entry: "src/server/main.ts",
          workerEntry: "src/server/worker.ts",
        },
        targets: { cloudflare: { mode: "worker" } },
      },
      {
        "src/server/worker.ts": `import { rapierPhysics2d } from "@takten/physics2d-rapier";
export const p = () => rapierPhysics2d();
export default { fetch() { return new Response("ok"); } };
`,
      },
    );
    const outDir = join(dir, "dist", "cloudflare");
    const report = await runCloudflareBuild(dir, outDir);
    expect(
      report.warnings.some(
        (w) => w.code === "cloudflare-runtime" && /physics2d-rapier/.test(w.message),
      ),
    ).toBe(true);
  });

  test("Task 5.2 E2E: fullstack & worker modes bundle @takten/server/cloudflare + workersPlatform + physics2dPlugin(box2dPhysics2d) and all portable @takten/server/* entrypoints with zero Bun imports", async () => {
    const workerSrc = `import { createApp } from "@takten/core";
import { physics2dPlugin } from "@takten/physics2d";
import { box2dPhysics2d } from "@takten/physics2d-box2d";
import { workersPlatform } from "@takten/platform/workers";
import { createRoomDurableObject, createWorkerHandler } from "@takten/server/cloudflare";

export const GameRoomDO = createRoomDurableObject({
  ticketSecret: "edge-test-secret",
  buildApp: ({ seed, stepRate }) =>
    createApp({ seed, stepRate }).use(physics2dPlugin({ backend: box2dPhysics2d() })),
});

export const createPlatform = () => workersPlatform();

export default createWorkerHandler({
  roomBinding: "GAME_ROOMS",
  wsPrefix: "/rooms",
});
`;
    const allPortableWorkerSrc = `${workerSrc}
import * as serverAuth from "@takten/server/auth";
import * as serverCache from "@takten/server/cache";
import * as serverDb from "@takten/server/db";
import * as serverRpc from "@takten/server/rpc";
import * as serverStorage from "@takten/server/storage";

export const portableSurface = {
  auth: Boolean(serverAuth.createAccessTokenAuthority),
  cache: Boolean(serverCache.createMemoryCache),
  db: Boolean(serverDb.runMigrations),
  rpc: Boolean(serverRpc.createTaktenRpcServer),
  storage: Boolean(serverStorage.createMemoryObjectStore),
};
`;
    const fullstackDir = await createFixtureProject(
      "cf-e2e-fullstack",
      {
        server: {
          entry: "src/server/main.ts",
          workerEntry: "src/server/worker.ts",
          apiPrefix: "/api",
          rpcPrefix: "/rpc",
          wsPrefix: "/rooms",
        },
        targets: {
          cloudflare: {
            mode: "fullstack",
            bindings: {
              durableObjects: [{ binding: "GAME_ROOMS", className: "GameRoomDO" }],
            },
          },
        },
      },
      { "src/server/worker.ts": workerSrc },
    );
    const fullstackOut = join(fullstackDir, "dist", "cloudflare");
    const fullstackReport = await runCloudflareBuild(fullstackDir, fullstackOut);
    expect(fullstackReport.mode).toBe("fullstack");
    expect(existsSync(join(fullstackOut, "public", "index.html"))).toBe(true);
    expect(existsSync(join(fullstackOut, "public", "_headers"))).toBe(true);
    expect(existsSync(join(fullstackOut, "worker.js"))).toBe(true);
    expect(existsSync(join(fullstackOut, "wasm", "box2d.wasm"))).toBe(true);
    const workerJs = await Bun.file(join(fullstackOut, "worker.js")).text();
    expect(workerJs).toContain("./wasm/box2d.wasm");
    expect(workerJs).not.toContain('from "bun"');
    expect(workerJs).not.toContain("bun:sqlite");
    expect(workerJs).not.toContain("@effect/platform-bun");

    const workerDir = await createFixtureProject(
      "cf-e2e-worker",
      {
        server: {
          entry: "src/server/main.ts",
          workerEntry: "src/server/worker.ts",
        },
        targets: {
          cloudflare: {
            mode: "worker",
            bindings: {
              durableObjects: [{ binding: "GAME_ROOMS", className: "GameRoomDO" }],
            },
          },
        },
      },
      { "src/server/worker.ts": allPortableWorkerSrc },
    );
    const workerOut = join(workerDir, "dist", "cloudflare");
    const workerReport = await runCloudflareBuild(workerDir, workerOut);
    expect(workerReport.mode).toBe("worker");
    expect(existsSync(join(workerOut, "worker.js"))).toBe(true);
    expect(existsSync(join(workerOut, "wasm", "box2d.wasm"))).toBe(true);
    expect(existsSync(join(workerOut, "public"))).toBe(false);
    const portableWorkerJs = await Bun.file(join(workerOut, "worker.js")).text();
    expect(portableWorkerJs).not.toContain('from "bun"');
    expect(portableWorkerJs).not.toContain("bun:sqlite");
    expect(portableWorkerJs).not.toContain("@effect/platform-bun");
  });

  test("cloudflareWranglerConfig emits valid JSONC without secrets and groups local DO migrations by tag/storage", async () => {
    const dir = await createFixtureProject("cf-wrangler-helper", {
      targets: { cloudflare: { mode: "static" } },
    });
    const project = await loadProject(dir);
    const jsonc = cloudflareWranglerConfig(project, "static", []);
    expect(jsonc.startsWith("// Built with @takten/build for cloudflare")).toBe(true);

    const doDir = await createFixtureProject("cf-wrangler-migrations", {
      server: {
        entry: "src/server/main.ts",
        workerEntry: "src/server/worker.ts",
      },
      targets: {
        cloudflare: {
          mode: "worker",
          bindings: {
            durableObjects: [
              { binding: "ROOMS", className: "GameRoomDO" },
              { binding: "LOBBIES", className: "LobbyDO", storage: "sqlite", migrationTag: "v1" },
              { binding: "LEGACY_MATCH", className: "LegacyDO", storage: "legacy" },
              {
                binding: "MATCHMAKER",
                className: "MatchmakerDO",
                storage: "sqlite",
                migrationTag: "v2",
              },
              {
                binding: "EXTERNAL_DO",
                className: "RemoteDO",
                scriptName: "other-worker",
              },
            ],
          },
        },
      },
    });
    const doProject = await loadProject(doDir);
    const doJsonc = cloudflareWranglerConfig(doProject, "worker", []);
    const parsed = JSON.parse(doJsonc.replace(/^\/\/.*\n/, "")) as Record<string, unknown>;
    expect(parsed.migrations).toEqual([
      {
        tag: "v1",
        new_sqlite_classes: ["GameRoomDO", "LobbyDO"],
        new_classes: ["LegacyDO"],
      },
      {
        tag: "v2",
        new_sqlite_classes: ["MatchmakerDO"],
      },
    ]);
  });

  test("rejects @effect/platform-bun/* subpath imports in worker bundles", async () => {
    const dir = await createFixtureProject(
      "cf-forbidden-platform-bun-subpath",
      {
        server: {
          entry: "src/server/main.ts",
          workerEntry: "src/server/worker.ts",
        },
        targets: { cloudflare: { mode: "worker" } },
      },
      {
        "src/server/worker.ts": `import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
export default { fetch() { return new Response(String(Boolean(BunHttpServer))); } };
`,
      },
    );
    const outDir = join(dir, "dist", "cloudflare");
    let caught: unknown;
    try {
      await runCloudflareBuild(dir, outDir);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ProblemError);
    const pe = caught as ProblemError;
    expect(pe.problems.some((p) => /@effect\/platform-bun\//.test(p.message))).toBe(true);
    expect(existsSync(outDir)).toBe(false);
  });

  test("rejects symlinked server.workerEntry escaping the project root", async () => {
    const outside = await mkdtemp(join(tmpdir(), "takten-cf-outside-"));
    try {
      const outsideWorker = join(outside, "evil-worker.ts");
      await Bun.write(
        outsideWorker,
        `export default { fetch() { return new Response("evil"); } };\n`,
      );
      const dir = await createFixtureProject("cf-symlink-worker", {
        server: {
          entry: "src/server/main.ts",
          workerEntry: "src/server/worker.ts",
        },
        targets: { cloudflare: { mode: "worker" } },
      });
      await mkdir(join(dir, "src/server"), { recursive: true });
      await symlink(outsideWorker, join(dir, "src/server/worker.ts"));
      await expect(runCloudflareBuild(dir, join(dir, "dist/cloudflare"))).rejects.toThrow(
        /outside the project root|outside project root/i,
      );
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("requires nodejs_compat for node:* imports in worker bundles and allows them when enabled", async () => {
    const workerCode = `import { createHash } from "node:crypto";
export default {
  fetch() {
    return new Response(createHash("sha256").update("ok").digest("hex"));
  },
};
`;
    const withoutFlag = await createFixtureProject(
      "cf-node-no-compat",
      {
        server: { entry: "src/server/main.ts", workerEntry: "src/server/worker.ts" },
        targets: { cloudflare: { mode: "worker" } },
      },
      { "src/server/worker.ts": workerCode },
    );
    let noCompatErr: unknown;
    try {
      await runCloudflareBuild(withoutFlag, join(withoutFlag, "dist/cloudflare"));
    } catch (err) {
      noCompatErr = err;
    }
    expect(noCompatErr).toBeInstanceOf(ProblemError);
    expect(
      (noCompatErr as ProblemError).problems.some(
        (p) => p.file === "src/server/worker.ts" && /nodejs_compat/.test(p.message),
      ),
    ).toBe(true);

    const withFlag = await createFixtureProject(
      "cf-node-with-compat",
      {
        server: { entry: "src/server/main.ts", workerEntry: "src/server/worker.ts" },
        targets: {
          cloudflare: {
            mode: "worker",
            compatibilityFlags: ["nodejs_compat"],
          },
        },
      },
      { "src/server/worker.ts": workerCode },
    );
    const outDir = join(withFlag, "dist/cloudflare");
    const report = await runCloudflareBuild(withFlag, outDir);
    expect(report.mode).toBe("worker");
    const builtWorker = await Bun.file(join(outDir, "worker.js")).text();
    expect(builtWorker).toContain("node:crypto");
    expect(report.workerModules?.some((m) => m.endsWith("src/server/worker.ts"))).toBe(true);
    expect(report.workerInputs?.some((m) => m.endsWith("src/server/worker.ts"))).toBe(true);
    expect(report.modules).toEqual([]);
  });

  test("cloudflareWranglerConfig shares canonical route defaults and supports custom healthPath/assetsBinding", async () => {
    const dir = await createFixtureProject("cf-route-defaults", {
      server: {
        entry: "src/server/main.ts",
        workerEntry: "src/server/worker.ts",
      },
      targets: { cloudflare: { mode: "fullstack" } },
    });
    const project = await loadProject(dir);
    expect(CLOUDFLARE_ROUTE_DEFAULTS).toEqual({
      apiPrefix: "/api",
      rpcPrefix: "/rpc",
      wsPrefix: "/rooms",
      healthPath: "/healthz",
      assetsBinding: "ASSETS",
      roomBinding: "ROOMS",
    });

    const customJsonc = cloudflareWranglerConfig(project, "fullstack", [], {
      healthPath: "status/health/",
      assetsBinding: "STATIC_FILES",
    });
    const parsed = JSON.parse(customJsonc.replace(/^\/\/.*\n/, "")) as {
      assets: { binding: string; run_worker_first: string[] };
    };
    expect(parsed.assets.binding).toBe("STATIC_FILES");
    expect(parsed.assets.run_worker_first).toContain("/status/health");
    expect(parsed.assets.run_worker_first).not.toContain("/healthz");
  });
});

function resolveRepoRoot(): string {
  return join(import.meta.dir, "..", "..", "..", "..");
}
