import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { rapier3dIdentity } from "@takten/physics3d-rapier/identity";
import { acquireLeaseScoped, createHostEffect, ProblemError, sha256Hex } from "@takten/tools-host";
import { Effect, Exit, Fiber, Scope } from "effect";

import {
  BuildServiceKey,
  buildTools,
  renderRoomContainerCompose,
  renderRoomContainerDockerfile,
  renderRoomContainerDockerignore,
  renderRoomContainerRuntimeDoc,
  ROOM_CONTAINER_BASE_IMAGE,
  ROOM_CONTAINER_TEMPLATES,
  savedBuildInputs,
  totalBytes,
  validateContainerRelativePath,
  validateServerDelivery,
  verifyRoomContainerClosure,
  type RoomContainerManifest,
} from "./index";

setDefaultTimeout(60_000);

let temp: string;
const scopes: Scope.Closeable[] = [];

beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "takten-room-container-test-"));
  symlinkSync(resolve(import.meta.dir, "../node_modules"), join(temp, "node_modules"));
});

afterEach(async () => {
  for (const scope of scopes.splice(0).reverse()) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});

afterAll(() => rm(temp, { recursive: true, force: true }));

const MINIMAL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function createServerProject(
  name: string,
  config: Record<string, unknown>,
  files: Record<string, string | Uint8Array>,
) {
  const root = join(temp, name);
  const allFiles: Record<string, string | Uint8Array> = {
    "takten.json": JSON.stringify({ name, ...config }, null, 2),
    "src/main.ts": `import { createApp } from "@takten/core";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options: Parameters<typeof createApp>[0]) => Effect.succeed(createApp(options));
`,
    "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
export const registry = new ComponentRegistry();
`,
    "scenes/main.scene": `{"entities":{}}`,
    "assets/player.png": MINIMAL_PNG,
    ...files,
  };
  for (const [rel, content] of Object.entries(allFiles)) {
    await Bun.write(join(root, rel), content);
  }
  const scope = Scope.makeUnsafe();
  scopes.push(scope);
  return Effect.runPromise(
    Effect.gen(function* () {
      const host = yield* createHostEffect();
      yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
      const project = yield* host.project.open(root);
      const build = yield* host.service(BuildServiceKey);
      return { host, project, build, root };
    }).pipe(Scope.provide(scope)),
  );
}

describe("room container export (@takten/build)", () => {
  test("exports a deterministic byte-for-byte spatial server context with migrations, scenes, 3D navigation, and pinned Rapier WASM", async () => {
    const { build, root } = await createServerProject(
      "spatial-room-export",
      {
        server: {
          entry: "src/server/main.ts",
          migrationsDir: "db/migrations",
          apiPrefix: "/api",
          wsPrefix: "/rooms",
        },
        targets: {
          wechat: {},
          douyin: {},
        },
        services: {
          redis: {},
        },
      },
      {
        "db/migrations/0001_matches.sql":
          "CREATE TABLE matches (id TEXT PRIMARY KEY, winner TEXT NOT NULL);\n",
        "src/authoring.ts": `import { physics3dAuthoring } from "@takten/physics3d/authoring";
import { ComponentRegistry } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({
  names: { physics3d: ["world"] },
}).use(transform, physics3dAuthoring());
export const navigation3D = [
  {
    name: "arena",
    scene: "scenes/main.scene",
    profile: { radius: 0.25, height: 1.6, climb: 0.3, slope: 40, cellSize: 0.25, cellHeight: 0.1 },
  },
];
`,
        "scenes/main.scene": JSON.stringify({
          entities: {
            floor: {
              Transform3D: { x: 0, y: -0.25, z: 0 },
              RigidBody3D: { type: "fixed" },
              Collider3D: { hx: 6, hy: 0.25, hz: 6 },
            },
          },
        }),
        "src/server/main.ts": `import { resolve } from "node:path";
import { documents, navigation3D } from "@project/documents";
import { migrations } from "@project/migrations.gen";
import { createApp, buildApp } from "@takten/core";
import { physics3dPlugin } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { headlessPlatform } from "@takten/platform/headless";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";

export const summary = {
  buildId: import.meta.env.BUILD_ID,
  migrations: migrations.map((m) => m.name),
  scenes: Object.keys(documents),
  navMaps: Object.keys(navigation3D),
};

if (import.meta.main) {
  const hash = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* buildApp(
          createApp({ seed: 7, stepRate: 60 })
            .use(transformPlugin)
            .use(physics3dPlugin({ backend: rapierPhysics3d() })),
        );
        app.step();
        return app.world.stateHash();
      }).pipe(
        Effect.provide(
          headlessPlatform({
            readFile: (path) => Bun.file(resolve(import.meta.dir, path)).bytes(),
          }),
        ),
      ),
    ),
  );
  const envCfg = {
    region: process.env.REGION ?? "",
    clientOrigin: process.env.CLIENT_ORIGIN ?? "",
    apiOrigin: process.env.API_ORIGIN ?? "",
    roomOrigin: process.env.ROOM_ORIGIN ?? "",
    ticketSecret: process.env.TICKET_SECRET ?? "",
    dbUrl: process.env.DATABASE_URL ?? "sqlite:///data/room.db",
    maxRooms: Number(process.env.MAX_ROOMS ?? 1),
    drainTimeoutMs: Number(process.env.DRAIN_TIMEOUT_MS ?? 210000),
    settleTimeoutMs: Number(process.env.SETTLE_TIMEOUT_MS ?? 5000),
    logLevel: process.env.LOG_LEVEL ?? "info",
    trustProxy: process.env.TRUST_PROXY === "true",
  };
  void envCfg;
  console.log(JSON.stringify({ ...summary, hash }));
}
`,
      },
    );

    const ordinaryOut = join(root, "dist/ordinary-server");
    const ordinary = await Effect.runPromise(build.runServer("server", ordinaryOut));
    expect(ordinary.roomContainer).toBeUndefined();
    expect(ordinary.aot).toBe(false);
    expect(existsSync(join(ordinaryOut, "Dockerfile"))).toBe(false);
    const ordinaryManifest = JSON.parse(await Bun.file(join(ordinaryOut, "server.json")).text());
    expect(ordinaryManifest.roomContainer).toBeUndefined();

    const firstOut = join(root, "dist/room-first");
    const secondOut = join(root, "dist/room-second");
    const first = await Effect.runPromise(
      build.runServer("server", firstOut, { roomContainer: true }),
    );
    const second = await Effect.runPromise(
      build.runServer("server", secondOut, { roomContainer: true }),
    );

    expect(first.target).toBe("server");
    expect(first.aot).toBe(false);
    expect(first.script).toBe("server.js");
    expect(first.buildId).toBe(ordinary.buildId);
    expect(first.migrations).toEqual(ordinary.migrations);
    expect(first.roomContainer).toEqual({
      dockerfile: "Dockerfile",
      ignore: ".dockerignore",
      environment: "ROOM_RUNTIME.md",
      compose: "compose.room.yaml",
      runtimeFileCount: 2,
      runtimeBytes: expect.any(Number),
      baseImage: ROOM_CONTAINER_BASE_IMAGE,
      qualification: "exported",
    });

    // Byte-for-byte identical contexts across repeated exports.
    expect(first.files).toEqual(second.files);
    for (const file of first.files) {
      const a = await Bun.file(join(firstOut, file.path)).bytes();
      const b = await Bun.file(join(secondOut, file.path)).bytes();
      expect(a).toEqual(b);
    }

    // Release totals include server.json + 4 templates separately from runtime payload.
    const rc = first.roomContainer!;
    expect(first.files.length).toBe(rc.runtimeFileCount + 5);
    expect(totalBytes(first.files)).toBeGreaterThan(rc.runtimeBytes);

    // Manifest accounts for script and pinned Rapier WASM once, excludes server.json and templates, and excludes client assets.
    const manifest = JSON.parse(await Bun.file(join(firstOut, "server.json")).text());
    expect(manifest.description).toBe("Built with @takten/build for server");
    expect(manifest.target).toBe("server");
    expect(manifest.entry).toBe("src/server/main.ts");
    expect(manifest.script).toBe("server.js");
    expect(manifest.buildId).toBe(ordinary.buildId);
    expect(manifest.migrations).toEqual(ordinary.migrations);
    expect(manifest.roomContainer.baseImage).toBe(ROOM_CONTAINER_BASE_IMAGE);
    const runtimeFiles = manifest.roomContainer.files as ReadonlyArray<{
      readonly path: string;
      readonly bytes: number;
      readonly sha256: string;
    }>;
    expect(runtimeFiles.map((f) => f.path)).toEqual(runtimeFiles.map((f) => f.path).sort());
    expect(runtimeFiles.filter((f) => f.path === "server.js")).toHaveLength(1);
    const wasmEntry = runtimeFiles.find((f) => f.path.endsWith(".wasm"));
    expect(wasmEntry).toBeDefined();
    expect(wasmEntry!.sha256).toBe(rapier3dIdentity.sha256);
    expect(runtimeFiles.some((f) => f.path === "server.json")).toBe(false);
    expect(runtimeFiles.some((f) => f.path === "Dockerfile")).toBe(false);
    expect(runtimeFiles.some((f) => f.path.includes("player.png"))).toBe(false);
    expect(runtimeFiles.reduce((sum, f) => sum + f.bytes, 0)).toBe(rc.runtimeBytes);

    // Runtime execution of exported server.js matches ordinary bundle's physics step hash.
    const ordRun = Bun.spawnSync([process.execPath, join(ordinaryOut, "server.js")]);
    const rcRun = Bun.spawnSync([process.execPath, join(firstOut, "server.js")]);
    expect(ordRun.exitCode, ordRun.stderr.toString()).toBe(0);
    expect(rcRun.exitCode, rcRun.stderr.toString()).toBe(0);
    expect(JSON.parse(rcRun.stdout.toString())).toEqual(JSON.parse(ordRun.stdout.toString()));

    // Stack-trace line numbers are preserved (no single-line whitespace minification).
    const firstJsText = await Bun.file(join(firstOut, "server.js")).text();
    expect(firstJsText.split("\n").length).toBeGreaterThan(50);

    // Building from a different process.cwd() yields identical server.js bytes and buildId.
    const savedCwd = process.cwd();
    const otherCwd = join(temp, "other-cwd");
    mkdirSync(otherCwd, { recursive: true });
    let third: typeof first;
    try {
      process.chdir(otherCwd);
      third = await Effect.runPromise(
        build.runServer("server", join(root, "dist/rc-cwd"), { roomContainer: true }),
      );
    } finally {
      process.chdir(savedCwd);
    }
    expect(third.buildId).toBe(first.buildId);
    expect(await Bun.file(join(third.outDir, "server.js")).bytes()).toEqual(
      await Bun.file(join(firstOut, "server.js")).bytes(),
    );

    // Verify generated Dockerfile, .dockerignore, ROOM_RUNTIME.md, compose.room.yaml.
    const dockerfile = await Bun.file(join(firstOut, "Dockerfile")).text();
    expect(dockerfile).toContain(`FROM ${ROOM_CONTAINER_BASE_IMAGE}`);
    expect(dockerfile).toContain("USER bun");
    expect(dockerfile).toContain("STOPSIGNAL SIGTERM");
    expect(dockerfile).toContain('COPY --chown=bun:bun ["server.json", "/app/server.json"]');
    expect(dockerfile).toContain('COPY --chown=bun:bun ["server.js", "/app/server.js"]');
    expect(dockerfile).toContain(
      `COPY --chown=bun:bun ["${wasmEntry!.path}", "/app/${wasmEntry!.path}"]`,
    );
    const dockerfileInstructions = dockerfile
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    expect(dockerfileInstructions).not.toContain("COPY . ");
    expect(dockerfileInstructions).not.toContain("bun install");
    expect(dockerfile).toContain('ENTRYPOINT ["bun","--no-install","/app/server.js"]');
    expect(dockerfile).toContain(
      "HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=3",
    );
    expect(dockerfile).toContain("process.env.PORT");
    expect(dockerfile).toContain("'http://127.0.0.1:' + port + '/healthz'");
    expect(dockerfile).not.toContain("127.0.0.1:${port}/healthz");
    expect(dockerfile).toContain("AbortSignal.timeout(2000)");

    const dockerignore = await Bun.file(join(firstOut, ".dockerignore")).text();
    expect(dockerignore).toContain("\n*\n");
    expect(dockerignore).toContain("\n!server.json\n");
    expect(dockerignore).toContain("\n!server.js\n");
    expect(dockerignore).toContain(`\n!${wasmEntry!.path}\n`);
    expect(dockerignore).not.toContain("!Dockerfile");
    expect(dockerignore).not.toContain("!.env");

    const runtimeDoc = await Bun.file(join(firstOut, "ROOM_RUNTIME.md")).text();
    for (const varName of [
      "HOST",
      "PORT",
      "NODE_ENV",
      "REGION",
      "CLIENT_ORIGIN",
      "API_ORIGIN",
      "ROOM_ORIGIN",
      "TICKET_SECRET",
      "DATABASE_URL",
      "REDIS_URL",
      "MAX_ROOMS",
      "DRAIN_TIMEOUT_MS",
      "SETTLE_TIMEOUT_MS",
      "LOG_LEVEL",
      "TRUST_PROXY",
    ]) {
      expect(runtimeDoc).toContain(`\`${varName}\``);
    }
    // Unreferenced auth provider variables must not be falsely listed.
    expect(runtimeDoc).not.toContain("`WECHAT_APP_ID`");
    expect(runtimeDoc).not.toContain("`DOUYIN_APP_ID`");
    expect(runtimeDoc).not.toContain("`ACCESS_TOKEN_SECRET`");
    expect(runtimeDoc).toContain("uid=1000");
    expect(runtimeDoc).toContain("/healthz");
    expect(runtimeDoc).toContain("/readyz");
    expect(runtimeDoc).toContain("240s");
    expect(runtimeDoc).not.toMatch(/traefik|coolify|edgeone/i);

    const compose = await Bun.file(join(firstOut, "compose.room.yaml")).text();
    expect(compose).toContain("stop_signal: SIGTERM");
    expect(compose).toContain("stop_grace_period: 240s");
    expect(compose).toContain('"${PORT:-3000}:${PORT:-3000}"');
    expect(compose).toContain('TICKET_SECRET: "${TICKET_SECRET:?TICKET_SECRET must be set}"');
    expect(compose).toContain('REDIS_URL: "${REDIS_URL:?REDIS_URL must be set}"');
    expect(compose).toContain("room_data:/data");
    expect(compose).not.toContain("${port}");
    expect(compose).not.toMatch(/labels:|traefik|coolify|edgeone/i);
  });

  test("rejects AOT conflict and non-server targets before staging and preserves previous output", async () => {
    const { build, root } = await createServerProject(
      "delivery-validation",
      {
        server: {
          entry: "src/server/main.ts",
          apiEntry: "src/server/main.ts",
          gameEntry: "src/server/main.ts",
        },
      },
      {
        "src/server/main.ts": 'console.log("ok");\n',
      },
    );

    const prev = await Effect.runPromise(build.runServer("server"));
    const prevManifest = await Bun.file(join(prev.outDir, "server.json")).text();

    // Runtime boundary check on mutually exclusive union.
    expect(() =>
      validateServerDelivery("server", { roomContainer: true, aot: true } as never),
    ).toThrow(/cannot be combined with --aot/);
    expect(() => validateServerDelivery("api", { roomContainer: true })).toThrow(
      /only valid for target "server"/,
    );
    expect(() => validateServerDelivery("game-server", { roomContainer: true })).toThrow(
      /only valid for target "server"/,
    );

    await expect(
      Effect.runPromise(
        build.runServer("server", undefined, { roomContainer: true, aot: true } as never),
      ),
    ).rejects.toThrow(/cannot be combined with --aot/);

    await expect(
      Effect.runPromise(build.runServer("api", undefined, { roomContainer: true })),
    ).rejects.toThrow(/only valid for target "server"/);

    await expect(
      Effect.runPromise(build.runServer("game-server", undefined, { roomContainer: true })),
    ).rejects.toThrow(/only valid for target "server"/);

    // Previous server output stays completely intact.
    expect(await Bun.file(join(prev.outDir, "server.json")).text()).toBe(prevManifest);
    expect(existsSync(join(prev.outDir, "Dockerfile"))).toBe(false);
    expect(existsSync(join(root, "dist/api"))).toBe(false);
  });

  test("refuses unsafe paths, template collisions, duplicates, symlinks, altered/missing files, native binaries, and unresolved imports", async () => {
    const { project, root } = await createServerProject(
      "closure-guards",
      { server: { entry: "src/server/main.ts" } },
      { "src/server/main.ts": 'console.log("ok");\n' },
    );

    // Path syntax checks.
    for (const badPath of [
      "",
      "/abs/server.js",
      "C:/server.js",
      "../escape.js",
      "a/../b.js",
      "a\\b.js",
      "dir/",
      "a//b.js",
      "a/*.wasm",
      "a/file?.wasm",
      "a/[0].wasm",
      "!server.js",
      "a/#comment.wasm",
      " leading.js",
      "bad\x00.js",
    ]) {
      expect(validateContainerRelativePath(badPath).ok, badPath).toBe(false);
    }
    expect(validateContainerRelativePath("wasm/box2d.wasm")).toEqual({
      ok: true,
      path: "wasm/box2d.wasm",
    });

    const baseScriptBytes = new TextEncoder().encode(
      'import { join } from "node:path";\nconsole.log(join("a", "b"));\n',
    );
    const makeStaging = async (label: string, entries: Record<string, Uint8Array | string>) => {
      const dir = await mkdtemp(join(temp, `stage-${label}-`));
      for (const [rel, content] of Object.entries(entries)) {
        const abs = join(dir, rel);
        mkdirSync(join(abs, ".."), { recursive: true });
        await Bun.write(abs, content);
      }
      return dir;
    };
    const emptyMeta = (entryAbs = join(root, "src/server/main.ts")): Bun.BuildMetafile => ({
      inputs: { [entryAbs]: { bytes: 10, imports: [] } },
      outputs: {
        "./server.js": {
          bytes: baseScriptBytes.byteLength,
          inputs: { [entryAbs]: { bytesInOutput: 10 } },
          imports: [],
          exports: [],
          entryPoint: entryAbs,
        },
      },
    });

    // 1. Missing staged file on disk.
    const missingDir = await makeStaging("missing", {});
    expect(() =>
      verifyRoomContainerClosure({
        project,
        stagingDir: missingDir,
        entryScript: "server.js",
        artifacts: [{ path: "server.js", bytes: baseScriptBytes, kind: "entry-point" }],
        metafile: emptyMeta(),
        read: new Map(),
      }),
    ).toThrow(/missing from staging/);

    // 2. Altered file bytes on disk.
    const alteredDir = await makeStaging("altered", { "server.js": "console.log('tampered');\n" });
    expect(() =>
      verifyRoomContainerClosure({
        project,
        stagingDir: alteredDir,
        entryScript: "server.js",
        artifacts: [{ path: "server.js", bytes: baseScriptBytes, kind: "entry-point" }],
        metafile: emptyMeta(),
        read: new Map(),
      }),
    ).toThrow(/changed on disk/);

    // 3. Duplicate and case-colliding destinations.
    const dupDir = await makeStaging("dup", { "server.js": baseScriptBytes });
    expect(() =>
      verifyRoomContainerClosure({
        project,
        stagingDir: dupDir,
        entryScript: "server.js",
        artifacts: [
          { path: "server.js", bytes: baseScriptBytes, kind: "entry-point" },
          { path: "server.js", bytes: baseScriptBytes, kind: "asset" },
        ],
        metafile: emptyMeta(),
        read: new Map(),
      }),
    ).toThrow(/duplicate room container runtime path/);
    expect(() =>
      verifyRoomContainerClosure({
        project,
        stagingDir: dupDir,
        entryScript: "server.js",
        artifacts: [
          { path: "server.js", bytes: baseScriptBytes, kind: "entry-point" },
          { path: "Server.js", bytes: baseScriptBytes, kind: "asset" },
        ],
        metafile: emptyMeta(),
        read: new Map(),
      }),
    ).toThrow(/case-colliding/);

    // 4. Template name collision.
    for (const reserved of Object.values(ROOM_CONTAINER_TEMPLATES)) {
      expect(() =>
        verifyRoomContainerClosure({
          project,
          stagingDir: dupDir,
          entryScript: "server.js",
          artifacts: [
            { path: "server.js", bytes: baseScriptBytes, kind: "entry-point" },
            { path: reserved, bytes: new Uint8Array([1]), kind: "asset" },
          ],
          metafile: emptyMeta(),
          read: new Map(),
        }),
      ).toThrow(/collides with a reserved/);
    }

    // 5. Symlink inside staging (pointing outside staging).
    const outsideFile = join(temp, "outside-secret.txt");
    writeFileSync(outsideFile, "secret-outside");
    const symDir = await makeStaging("symlink", { "server.js": baseScriptBytes });
    symlinkSync(outsideFile, join(symDir, "linked.bin"));
    expect(() =>
      verifyRoomContainerClosure({
        project,
        stagingDir: symDir,
        entryScript: "server.js",
        artifacts: [
          { path: "server.js", bytes: baseScriptBytes, kind: "entry-point" },
          { path: "linked.bin", bytes: new TextEncoder().encode("secret-outside"), kind: "asset" },
        ],
        metafile: emptyMeta(),
        read: new Map(),
      }),
    ).toThrow(/symbolic link "linked\.bin" is forbidden/);

    // 6. Unexpected extraneous file in staging.
    const extraDir = await makeStaging("extra", {
      "server.js": baseScriptBytes,
      ".env": "SECRET=123\n",
    });
    expect(() =>
      verifyRoomContainerClosure({
        project,
        stagingDir: extraDir,
        entryScript: "server.js",
        artifacts: [{ path: "server.js", bytes: baseScriptBytes, kind: "entry-point" }],
        metafile: emptyMeta(),
        read: new Map(),
      }),
    ).toThrow(/unexpected file "\.env"/);

    // 7. Unresolved external workspace package import in emitted JS -> located to originating importer.
    const extJs = new TextEncoder().encode(
      'import pkg from "workspace-only-pkg";\nconsole.log(pkg);\n',
    );
    const extDir = await makeStaging("ext", { "server.js": extJs });
    const entryAbs = join(root, "src/server/main.ts");
    let extErr: unknown;
    try {
      verifyRoomContainerClosure({
        project,
        stagingDir: extDir,
        entryScript: "server.js",
        artifacts: [{ path: "server.js", bytes: extJs, kind: "entry-point" }],
        metafile: {
          inputs: {
            [entryAbs]: {
              bytes: 20,
              imports: [{ path: "workspace-only-pkg", kind: "import-statement", external: true }],
            },
          },
          outputs: {
            "./server.js": {
              bytes: extJs.byteLength,
              inputs: { [entryAbs]: { bytesInOutput: 20 } },
              imports: [],
              exports: [],
              entryPoint: entryAbs,
            },
          },
        },
        read: new Map(),
      });
    } catch (error) {
      extErr = error;
    }
    expect(extErr).toBeInstanceOf(ProblemError);
    expect((extErr as ProblemError).problems[0]).toMatchObject({
      code: "room-container",
      target: "server",
      file: "src/server/main.ts",
    });
    expect((extErr as ProblemError).message).toContain("workspace-only-pkg");

    // 8. Runtime URL import forbidden.
    const urlJs = new TextEncoder().encode(
      'export const load = () => import("https://cdn.invalid/mod.js");\n',
    );
    const urlDir = await makeStaging("url", { "server.js": urlJs });
    expect(() =>
      verifyRoomContainerClosure({
        project,
        stagingDir: urlDir,
        entryScript: "server.js",
        artifacts: [{ path: "server.js", bytes: urlJs, kind: "entry-point" }],
        metafile: emptyMeta(),
        read: new Map(),
      }),
    ).toThrow(/runtime URL import/);

    // 9. Native binary dependency (.node) forbidden.
    const nativeBytes = new Uint8Array([0x7f, 0x45, 0x4c, 0x46]);
    const nativeAbs = join(root, "src/server/addon.node");
    const nativeDir = await makeStaging("native", {
      "server.js": baseScriptBytes,
      "addon-1234.node": nativeBytes,
    });
    expect(() =>
      verifyRoomContainerClosure({
        project,
        stagingDir: nativeDir,
        entryScript: "server.js",
        artifacts: [
          { path: "server.js", bytes: baseScriptBytes, kind: "entry-point" },
          { path: "addon-1234.node", bytes: nativeBytes, kind: "asset" },
        ],
        metafile: {
          inputs: {
            [entryAbs]: {
              bytes: 20,
              imports: [{ path: nativeAbs, original: "./addon.node", kind: "import-statement" }],
            },
            [nativeAbs]: { bytes: 4, imports: [] },
          },
          outputs: {
            "./server.js": {
              bytes: baseScriptBytes.byteLength,
              inputs: { [entryAbs]: { bytesInOutput: 20 }, [nativeAbs]: { bytesInOutput: 4 } },
              imports: [],
              exports: [],
              entryPoint: entryAbs,
            },
            "./addon-1234.node": {
              bytes: 4,
              inputs: { [nativeAbs]: { bytesInOutput: 4 } },
              imports: [],
              exports: [],
            },
          },
        },
        read: new Map([[nativeAbs, nativeBytes]]),
      }),
    ).toThrow(/native binary/);

    // 10. Missing emitted WASM asset for a retained .wasm import.
    const wasmAbs = join(root, "src/server/solver.wasm");
    const wasmBytes = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
    const missingWasmDir = await makeStaging("missing-wasm", { "server.js": baseScriptBytes });
    let wasmErr: unknown;
    try {
      verifyRoomContainerClosure({
        project,
        stagingDir: missingWasmDir,
        entryScript: "server.js",
        artifacts: [{ path: "server.js", bytes: baseScriptBytes, kind: "entry-point" }],
        metafile: {
          inputs: {
            [entryAbs]: {
              bytes: 20,
              imports: [{ path: wasmAbs, original: "./solver.wasm", kind: "import-statement" }],
            },
            [wasmAbs]: { bytes: 8, imports: [] },
          },
          outputs: {
            "./server.js": {
              bytes: baseScriptBytes.byteLength,
              inputs: { [entryAbs]: { bytesInOutput: 20 }, [wasmAbs]: { bytesInOutput: 30 } },
              imports: [],
              exports: [],
              entryPoint: entryAbs,
            },
          },
        },
        read: new Map([[wasmAbs, wasmBytes]]),
      });
    } catch (error) {
      wasmErr = error;
    }
    expect(wasmErr).toBeInstanceOf(ProblemError);
    expect((wasmErr as ProblemError).problems[0]).toMatchObject({
      code: "room-container",
      target: "server",
      file: "src/server/main.ts",
    });
    expect((wasmErr as ProblemError).message).toContain("solver.wasm");

    // 11. Dollar signs ($) rejected because Docker expands $VAR in COPY; internal spaces stay supported.
    expect(validateContainerRelativePath("data/room$MODE.wasm").ok).toBe(false);
    expect(validateContainerRelativePath("data/my map.wasm")).toEqual({
      ok: true,
      path: "data/my map.wasm",
    });

    // 12. Dynamic import(expr), require(expr), import.meta.require(expr), and unresolved new URL(..., import.meta.url).
    for (const [label, snippet, pattern] of [
      ["dynamic-import", 'const m = "x"; export const v = import(m);\n', /dynamic import/],
      ["dynamic-require", 'const m = "x"; export const v = require(m);\n', /dynamic require/],
      [
        "dynamic-meta-require",
        'const m = "x"; export const v = import.meta.require(m);\n',
        /dynamic import\.meta\.require/,
      ],
      [
        "missing-file-url",
        'export const u = new URL("./level.bin", import.meta.url);\n',
        /runtime file URL "\.\/level\.bin"/,
      ],
      [
        "dynamic-file-url",
        'const f = "./level.bin"; export const u = new URL(f, import.meta.url);\n',
        /dynamic file reference new URL/,
      ],
      [
        "chained-create-require",
        'import { createRequire } from "node:module"; export const x = createRequire(import.meta.url)("./absent.cjs");\n',
        /runtime createRequire "\.\/absent\.cjs"/,
      ],
      [
        "renamed-create-require",
        'import { createRequire as make } from "node:module"; const load = make(import.meta.url); export const x = load("./absent.cjs");\n',
        /runtime require "\.\/absent\.cjs"/,
      ],
      [
        "namespace-create-require",
        'import * as mod from "module"; export const x = mod.createRequire(import.meta.url)("./absent.cjs");\n',
        /runtime createRequire "\.\/absent\.cjs"/,
      ],
      [
        "dynamic-create-require",
        'import { createRequire as make } from "node:module"; const p = "./a.cjs"; export const x = make(import.meta.url)(p);\n',
        /dynamic createRequire/,
      ],
      [
        "await-import-module-create-require",
        'const m = await import("node:module"); const req = m.createRequire(import.meta.url); export const x = req("./absent.cjs");\n',
        /runtime require "\.\/absent\.cjs"/,
      ],
      [
        "direct-require-module-create-require",
        'var __require = import.meta.require; const req = __require("module").createRequire(import.meta.url); export const x = req("./absent.cjs");\n',
        /runtime require "\.\/absent\.cjs"/,
      ],
      [
        "chained-require-module-create-require",
        'var __require = import.meta.require; export const x = __require("module").createRequire(import.meta.url)("./absent.cjs");\n',
        /runtime createRequire "\.\/absent\.cjs"/,
      ],
    ] as const) {
      const jsBytes = new TextEncoder().encode(snippet);
      const dir = await makeStaging(label, { "server.js": jsBytes });
      expect(() =>
        verifyRoomContainerClosure({
          project,
          stagingDir: dir,
          entryScript: "server.js",
          artifacts: [{ path: "server.js", bytes: jsBytes, kind: "entry-point" }],
          metafile: emptyMeta(),
          read: new Map(),
        }),
      ).toThrow(pattern);
    }

    // Valid new URL("./present.bin", import.meta.url) passes when present.bin is in the staged closure.
    const presentBin = new Uint8Array([1, 2, 3, 4]);
    const validUrlJs = new TextEncoder().encode(
      'export const u = new URL("./present.bin", import.meta.url);\n',
    );
    const validUrlDir = await makeStaging("valid-file-url", {
      "server.js": validUrlJs,
      "present.bin": presentBin,
    });
    const validManifest = verifyRoomContainerClosure({
      project,
      stagingDir: validUrlDir,
      entryScript: "server.js",
      artifacts: [
        { path: "server.js", bytes: validUrlJs, kind: "entry-point" },
        { path: "present.bin", bytes: presentBin, kind: "asset" },
      ],
      metafile: emptyMeta(),
      read: new Map(),
    });
    expect(validManifest.files.map((f) => f.path)).toEqual(["present.bin", "server.js"]);
  });

  test("preserves previous output on stale input verification failure and fiber cancellation", async () => {
    const { build, root } = await createServerProject(
      "preserve-on-failure",
      { server: { entry: "src/server/main.ts" } },
      { "src/server/main.ts": 'console.log("v1");\n' },
    );

    const initial = await Effect.runPromise(
      build.runServer("server", undefined, { roomContainer: true }),
    );
    const v1Script = await Bun.file(join(initial.outDir, "server.js")).text();
    const v1Manifest = await Bun.file(join(initial.outDir, "server.json")).text();

    // Update source on disk, then fail verifyInputs before publish commits.
    await Bun.write(join(root, "src/server/main.ts"), 'console.log("v2");\n');
    await expect(
      Effect.runPromise(
        build.runServer("server", undefined, {
          roomContainer: true,
          verifyInputs: () => {
            throw new Error("[snapshot] stale input: src/server/main.ts changed during build");
          },
        }),
      ),
    ).rejects.toThrow(/stale input/);
    expect(await Bun.file(join(initial.outDir, "server.js")).text()).toBe(v1Script);
    expect(await Bun.file(join(initial.outDir, "server.json")).text()).toBe(v1Manifest);

    // Fiber cancellation during staging leaves previous output intact.
    const fiber = Effect.runFork(build.runServer("server", undefined, { roomContainer: true }));
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(await Bun.file(join(initial.outDir, "server.js")).text()).toBe(v1Script);
    expect(await Bun.file(join(initial.outDir, "server.json")).text()).toBe(v1Manifest);
  });

  test("rejects stale source edits made while waiting on .server.publish.lock and preserves previous output", async () => {
    const { build, root, host } = await createServerProject(
      "publish-lock-stale",
      { server: { entry: "src/server/main.ts" } },
      { "src/server/main.ts": 'console.log("locked-v1");\n' },
    );

    const v1 = await Effect.runPromise(
      build.runServer("server", undefined, { roomContainer: true }),
    );
    const v1Script = await Bun.file(join(v1.outDir, "server.js")).text();
    const v1Manifest = await Bun.file(join(v1.outDir, "server.json")).text();

    // Capture saved inputs for v1, then hold the real OS publish lock on dist/.server.publish.lock.
    const project = await Effect.runPromise(host.project.current);
    const inputs = savedBuildInputs(project);
    const lockScope = Effect.runSync(Scope.make());
    await Effect.runPromise(
      acquireLeaseScoped(join(root, "dist", ".server.publish.lock")).pipe(Scope.provide(lockScope)),
    );

    let failed: unknown;
    const pendingBuild = Effect.runPromise(
      build.runServer("server", undefined, {
        roomContainer: true,
        verifyInputs: inputs.verify,
      }),
    ).catch((err) => {
      failed = err;
    });

    // Wait for bundling/staging to finish and block on the publish lock, then edit src/server/main.ts!
    await Bun.sleep(400);
    await Bun.write(join(root, "src/server/main.ts"), 'console.log("locked-v2");\n');
    await Effect.runPromise(Scope.close(lockScope, Exit.void));
    await pendingBuild;

    expect(failed).toBeInstanceOf(Error);
    expect((failed as Error).message).toMatch(/changed|stale|revision/i);
    expect(await Bun.file(join(v1.outDir, "server.js")).text()).toBe(v1Script);
    expect(await Bun.file(join(v1.outDir, "server.json")).text()).toBe(v1Manifest);
  });

  test("reports zero migrations when SQL files exist on disk but are not imported by the server entry, and scopes env docs to active variables", async () => {
    const { build, root } = await createServerProject(
      "unreferenced-migrations-and-env-scope",
      {
        server: { entry: "src/server/main.ts", migrationsDir: "db/migrations" },
      },
      {
        "db/migrations/0001_unused.sql": "CREATE TABLE unused (id INTEGER PRIMARY KEY);\n",
        "src/server/main.ts": `const port = Number(Bun.env.PORT ?? 3000);
const host = Bun.env.HOST ?? "0.0.0.0";
const secret = Bun.env.TICKET_SECRET ?? "";
console.log(port, host, secret.length);
`,
      },
    );

    const report = await Effect.runPromise(
      build.runServer("server", undefined, { roomContainer: true }),
    );
    expect(report.migrations).toEqual([]);
    const manifest = JSON.parse(await Bun.file(join(root, "dist/server/server.json")).text());
    expect(manifest.migrations).toEqual([]);

    const doc = await Bun.file(join(root, "dist/server/ROOM_RUNTIME.md")).text();
    const compose = await Bun.file(join(root, "dist/server/compose.room.yaml")).text();
    expect(doc).toContain("`HOST`");
    expect(doc).toContain("`PORT`");
    expect(doc).toContain("`TICKET_SECRET`");
    expect(doc).not.toContain("`MAX_ROOMS`");
    expect(doc).not.toContain("`DRAIN_TIMEOUT_MS`");
    expect(doc).not.toContain("`SETTLE_TIMEOUT_MS`");
    expect(doc).not.toContain("`DATABASE_URL`");
    expect(compose).toContain("TICKET_SECRET:");
    expect(compose).not.toContain("MAX_ROOMS:");
    expect(compose).not.toContain("DRAIN_TIMEOUT_MS:");
    expect(compose).not.toContain("DATABASE_URL:");
  });

  test("renders nested parent directory allowlist rules in .dockerignore and literal COPY in Dockerfile", () => {
    const manifest: RoomContainerManifest = {
      baseImage: ROOM_CONTAINER_BASE_IMAGE,
      files: [
        { path: "data/my map.wasm", bytes: 16, sha256: sha256Hex("map") },
        { path: "data/nav/arena.bin", bytes: 16, sha256: sha256Hex("nav") },
        { path: "server.js", bytes: 32, sha256: sha256Hex("js") },
        { path: "wasm/box2d.wasm", bytes: 64, sha256: sha256Hex("wasm") },
      ],
    };

    const ignore = renderRoomContainerDockerignore(manifest);
    const lines = ignore
      .trim()
      .split("\n")
      .filter((l) => !l.startsWith("#"));
    expect(lines).toEqual([
      "*",
      "!data",
      "data/*",
      "!wasm",
      "wasm/*",
      "!data/nav",
      "data/nav/*",
      "!data/my map.wasm",
      "!data/nav/arena.bin",
      "!server.js",
      "!server.json",
      "!wasm/box2d.wasm",
    ]);

    const dockerfile = renderRoomContainerDockerfile({ script: "server.js", manifest });
    expect(dockerfile).toContain(
      'COPY --chown=bun:bun ["data/my map.wasm", "/app/data/my map.wasm"]',
    );
    expect(dockerfile).toContain(
      'COPY --chown=bun:bun ["data/nav/arena.bin", "/app/data/nav/arena.bin"]',
    );
    expect(dockerfile).toContain(
      'COPY --chown=bun:bun ["wasm/box2d.wasm", "/app/wasm/box2d.wasm"]',
    );
    expect(dockerfile).toContain('ENTRYPOINT ["bun","--no-install","/app/server.js"]');
  });

  test("rejects server build with native .node addon end-to-end via runServer({ roomContainer: true })", async () => {
    const { build, root } = await createServerProject(
      "native-addon-reject",
      { server: { entry: "src/server/main.ts" } },
      {
        "src/server/addon.node": new Uint8Array([0x7f, 0x45, 0x4c, 0x46]),
        "src/server/main.ts": `import addon from "./addon.node";
console.log(addon);
`,
      },
    );

    let err: unknown;
    try {
      await Effect.runPromise(build.runServer("server", undefined, { roomContainer: true }));
    } catch (error) {
      err = error;
    }
    expect(err).toBeInstanceOf(ProblemError);
    expect((err as ProblemError).message).toContain("native binary");
    expect(existsSync(join(root, "dist/server"))).toBe(false);
  });

  test("keeps Web, WeChat, Douyin, Cloudflare, and AOT server builds isolated from container templates", async () => {
    const { build, root } = await createServerProject(
      "target-isolation",
      {
        server: {
          entry: "src/server/main.ts",
          workerEntry: "src/server/worker.ts",
        },
        targets: {
          cloudflare: { mode: "worker" },
        },
      },
      {
        "src/server/main.ts": 'console.log("server");\n',
        "src/server/worker.ts": 'export default { fetch() { return new Response("worker"); } };\n',
      },
    );

    const web = await Effect.runPromise(build.run("web"));
    const wechat = await Effect.runPromise(build.run("wechat"));
    const douyin = await Effect.runPromise(build.run("douyin"));
    const worker = await Effect.runPromise(build.run("cloudflare"));
    const ordinary = await Effect.runPromise(build.runServer("server", join(root, "dist/srv-js")));
    const aot = await Effect.runPromise(
      build.runServer("server", join(root, "dist/srv-aot"), { aot: true }),
    );

    for (const dir of [
      web.outDir,
      wechat.outDir,
      douyin.outDir,
      worker.outDir,
      ordinary.outDir,
      aot.outDir,
    ]) {
      const entries = await readdir(dir);
      for (const tpl of Object.values(ROOM_CONTAINER_TEMPLATES)) {
        expect(entries, `${dir} must not contain ${tpl}`).not.toContain(tpl);
      }
    }
    expect(aot.aot).toBe(true);
    expect(aot.roomContainer).toBeUndefined();
    expect(ordinary.roomContainer).toBeUndefined();

    // Ensure compose and runtime doc stay clean of project-specific secrets.
    const rc = await Effect.runPromise(
      build.runServer("server", undefined, { roomContainer: true }),
    );
    const manifest = JSON.parse(await Bun.file(join(rc.outDir, "server.json")).text());
    const doc = renderRoomContainerRuntimeDoc({
      project: {
        root,
        config: (await Effect.runPromise(build.run("web"))).project.config,
        entry: join(root, "src/main.ts"),
        assetsDir: join(root, "assets"),
      },
      entry: "src/server/main.ts",
      script: "server.js",
      buildId: rc.buildId,
      migrations: [],
      manifest: manifest.roomContainer,
      activeEnvVars: new Set(["HOST", "PORT", "ROOM_ORIGIN", "TICKET_SECRET"]),
    });
    const compose = renderRoomContainerCompose({
      project: {
        root,
        config: (await Effect.runPromise(build.run("web"))).project.config,
        entry: join(root, "src/main.ts"),
        assetsDir: join(root, "assets"),
      },
      entry: "src/server/main.ts",
      script: "server.js",
      buildId: rc.buildId,
      migrations: [],
      manifest: manifest.roomContainer,
      activeEnvVars: new Set(["HOST", "PORT", "ROOM_ORIGIN", "TICKET_SECRET"]),
    });
    expect(doc).toContain("ROOM_ORIGIN");
    expect(compose).toContain("stop_grace_period: 240s");
  });

  test("detects Effect 4.2.0 Config.* primitives, Config.schema(S, key), and process.env aliases across retained sources", async () => {
    const { build, root } = await createServerProject(
      "effect-config-and-env-alias",
      {
        server: { entry: "src/server/main.ts" },
      },
      {
        "src/server/config.ts": `import { Config, Effect, Redacted, Schema } from "effect";

export const readRuntimeConfig = Effect.gen(function* () {
  const ticketSecret = yield* Config.String("TICKET_SECRET");
  const maxRooms = yield* Config.Int("MAX_ROOMS");
  const accessTokenSecret = yield* Config.Redacted("ACCESS_TOKEN_SECRET");
  const databaseUrl = yield* Config.schema(Schema.String, "DATABASE_URL");
  const trustProxy = yield* Config.Boolean("TRUST_PROXY");
  const env = process.env;
  const region = env.REGION ?? "unknown";
  return {
    ticketSecretLen: ticketSecret.length,
    maxRooms,
    accessTokenSecretLen: Redacted.value(accessTokenSecret).length,
    databaseUrl,
    trustProxy,
    region,
  };
});
`,
        "src/server/main.ts": `import { Effect } from "effect";
import { readRuntimeConfig } from "./config";

if (import.meta.main) {
  const result = await Effect.runPromise(readRuntimeConfig);
  console.log(JSON.stringify(result));
}
`,
      },
    );

    const out = await Effect.runPromise(
      build.runServer("server", undefined, { roomContainer: true }),
    );
    const doc = await Bun.file(join(out.outDir, "ROOM_RUNTIME.md")).text();
    const compose = await Bun.file(join(out.outDir, "compose.room.yaml")).text();

    for (const varName of [
      "TICKET_SECRET",
      "MAX_ROOMS",
      "ACCESS_TOKEN_SECRET",
      "DATABASE_URL",
      "TRUST_PROXY",
      "REGION",
    ]) {
      expect(doc, `ROOM_RUNTIME.md missing ${varName}`).toContain(`\`${varName}\``);
      expect(compose, `compose.room.yaml missing ${varName}`).toContain(`${varName}:`);
    }
    expect(doc).not.toContain("`WECHAT_APP_ID`");
    expect(doc).not.toContain("`DOUYIN_APP_ID`");

    // Actually boot the exported bundle with those env vars to prove Effect 4.2.0 Config startup works.
    const run = Bun.spawnSync([process.execPath, join(out.outDir, "server.js")], {
      env: {
        ...process.env,
        TICKET_SECRET: "a".repeat(32),
        MAX_ROOMS: "2",
        ACCESS_TOKEN_SECRET: "b".repeat(32),
        DATABASE_URL: "sqlite:///data/room.db",
        TRUST_PROXY: "true",
        REGION: "ap-east-1",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    expect(JSON.parse(run.stdout.toString())).toEqual({
      ticketSecretLen: 32,
      maxRooms: 2,
      accessTokenSecretLen: 32,
      databaseUrl: "sqlite:///data/room.db",
      trustProxy: true,
      region: "ap-east-1",
    });
    expect(existsSync(join(root, "dist/server/server.js"))).toBe(true);
  });

  test("preserves multi-line template literals containing source-comment text while staying byte-identical across working directories", async () => {
    const otherCwd = join(temp, "tpl-cwd-other");
    mkdirSync(otherCwd, { recursive: true });

    const { build, root } = await createServerProject(
      "template-literal-cwd",
      { server: { entry: "src/server/main.ts" } },
      {
        "src/server/main.ts": `const literal = \`header
// src/server/main.ts
// ../template-literal-cwd/src/server/main.ts
footer\`;
console.log(JSON.stringify({ literal }));
`,
      },
    );

    const savedCwd = process.cwd();
    const runBuildIn = async (dir: string, out: string) => {
      process.chdir(dir);
      return await Effect.runPromise(
        build.runServer("server", join(root, out), { roomContainer: true }),
      );
    };
    let fromRoot: Awaited<ReturnType<typeof runBuildIn>>;
    let fromOther: Awaited<ReturnType<typeof runBuildIn>>;
    try {
      fromRoot = await runBuildIn(root, "dist/from-root");
      fromOther = await runBuildIn(otherCwd, "dist/from-other");
    } finally {
      process.chdir(savedCwd);
    }

    expect(fromOther.buildId).toBe(fromRoot.buildId);
    const bytesA = await Bun.file(join(fromRoot.outDir, "server.js")).bytes();
    const bytesB = await Bun.file(join(fromOther.outDir, "server.js")).bytes();
    expect(bytesB).toEqual(bytesA);

    const runA = Bun.spawnSync([process.execPath, join(fromRoot.outDir, "server.js")], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const runB = Bun.spawnSync([process.execPath, join(fromOther.outDir, "server.js")], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(runA.exitCode, runA.stderr.toString()).toBe(0);
    expect(runB.exitCode, runB.stderr.toString()).toBe(0);
    const expectedLiteral =
      "header\n// src/server/main.ts\n// ../template-literal-cwd/src/server/main.ts\nfooter";
    expect(JSON.parse(runA.stdout.toString())).toEqual({ literal: expectedLiteral });
    expect(JSON.parse(runB.stdout.toString())).toEqual({ literal: expectedLiteral });
  });

  test("does not emit tree-shaken Config.* or process.env vars from partially retained modules", async () => {
    const { build } = await createServerProject(
      "tree-shaken-env-vars",
      { server: { entry: "src/server/main.ts" } },
      {
        "src/server/shared.ts": `import { Config } from "effect";

export function readRegion() {
  return process.env.REGION ?? "local";
}

export function unusedConfig() {
  return Config.Redacted("TICKET_SECRET");
}

export function unusedEnv() {
  return process.env.DATABASE_URL ?? "sqlite:///data/unused.db";
}
`,
        "src/server/main.ts": `import { readRegion } from "./shared";

console.log(readRegion());
`,
      },
    );

    const out = await Effect.runPromise(
      build.runServer("server", undefined, { roomContainer: true }),
    );
    const doc = await Bun.file(join(out.outDir, "ROOM_RUNTIME.md")).text();
    const compose = await Bun.file(join(out.outDir, "compose.room.yaml")).text();

    expect(doc).toContain("`REGION`");
    expect(compose).toContain("REGION:");
    expect(doc).not.toContain("`TICKET_SECRET`");
    expect(compose).not.toContain("TICKET_SECRET");
    expect(doc).not.toContain("`DATABASE_URL`");
    expect(compose).not.toContain("DATABASE_URL");
  });

  test("tracks destructured Effect Config namespace aliases and ignores unrelated .String calls like globalThis.String", async () => {
    const { build: buildDestructured } = await createServerProject(
      "effect-config-destructured-namespace",
      { server: { entry: "src/server/main.ts" } },
      {
        "src/server/main.ts": `import { Config, Effect, Redacted } from "effect";

const { Redacted: secret } = Config;
const C = Config;

if (import.meta.main) {
  const out = await Effect.runPromise(
    Effect.gen(function* () {
      const s = yield* secret("TICKET_SECRET");
      const r = yield* C.String("REGION");
      return { secretLen: Redacted.value(s).length, region: r };
    }),
  );
  console.log(JSON.stringify(out));
}
`,
      },
    );

    const destructuredOut = await Effect.runPromise(
      buildDestructured.runServer("server", undefined, { roomContainer: true }),
    );
    const destructuredDoc = await Bun.file(join(destructuredOut.outDir, "ROOM_RUNTIME.md")).text();
    const destructuredCompose = await Bun.file(
      join(destructuredOut.outDir, "compose.room.yaml"),
    ).text();
    expect(destructuredDoc).toContain("`TICKET_SECRET`");
    expect(destructuredDoc).toContain("`REGION`");
    expect(destructuredCompose).toContain("TICKET_SECRET:");
    expect(destructuredCompose).toContain("REGION:");

    const { build: buildUnrelated } = await createServerProject(
      "unrelated-global-string",
      { server: { entry: "src/server/main.ts" } },
      {
        "src/server/main.ts": `const key = globalThis.String;
console.log(key("TICKET_SECRET"));
console.log(globalThis.String("DATABASE_URL"));
`,
      },
    );

    const unrelatedOut = await Effect.runPromise(
      buildUnrelated.runServer("server", undefined, { roomContainer: true }),
    );
    const unrelatedDoc = await Bun.file(join(unrelatedOut.outDir, "ROOM_RUNTIME.md")).text();
    const unrelatedCompose = await Bun.file(join(unrelatedOut.outDir, "compose.room.yaml")).text();
    expect(unrelatedDoc).not.toContain("`TICKET_SECRET`");
    expect(unrelatedCompose).not.toContain("TICKET_SECRET");
    expect(unrelatedDoc).not.toContain("`DATABASE_URL`");
    expect(unrelatedCompose).not.toContain("DATABASE_URL");
  });

  test.each([
    ["conditional", 'if (Bun.argv.includes("--local")) key = () => Config.succeed("local");'],
    ["nested", "export function useLocal() { ({ String: key } = globalThis); }"],
    ["self", ""],
  ])("retains Config reads across %s reassignment", async (scenario, assignment) => {
    const { build } = await createServerProject(
      `effect-config-${scenario}`,
      { server: { entry: "src/server/main.ts" } },
      {
        "src/server/main.ts": `import { Config, Effect } from "effect";
let key: string | ((v: string) => unknown) = Config.String;
${assignment}
${scenario === "self" ? "key = " : ""}await Effect.runPromise(key("TICKET_SECRET") as Effect.Effect<string>);
`,
      },
    );
    const out = await Effect.runPromise(
      build.runServer("server", undefined, { roomContainer: true }),
    );
    expect(await Bun.file(join(out.outDir, "ROOM_RUNTIME.md")).text()).toContain("`TICKET_SECRET`");
    expect(await Bun.file(join(out.outDir, "compose.room.yaml")).text()).toContain(
      "TICKET_SECRET:",
    );
  });

  test("captures Config aliases when initialized, before their sources change", async () => {
    const { build } = await createServerProject(
      "effect-config-snapshot",
      { server: { entry: "src/server/main.ts" } },
      {
        "src/server/main.ts": `import { Config, Effect } from "effect";
let key: (v: string) => unknown = String;
const label = key;
let ns: { String: (v: string) => unknown } = { String };
const { String: format } = ns;
key = Config.String;
ns = Config;
console.log(label("TICKET_SECRET"), format("ACCESS_TOKEN_SECRET"));
await Effect.runPromise(key("REGION") as Effect.Effect<string>);
await Effect.runPromise(ns.String("CLIENT_ORIGIN") as Effect.Effect<string>);
`,
      },
    );
    const out = await Effect.runPromise(
      build.runServer("server", undefined, { roomContainer: true }),
    );
    for (const file of ["ROOM_RUNTIME.md", "compose.room.yaml"]) {
      const contents = await Bun.file(join(out.outDir, file)).text();
      expect(contents).toContain(file === "ROOM_RUNTIME.md" ? "| `REGION` |" : "REGION:");
      expect(contents).toContain(
        file === "ROOM_RUNTIME.md" ? "| `CLIENT_ORIGIN` |" : "CLIENT_ORIGIN:",
      );
      expect(contents).not.toContain("TICKET_SECRET");
      expect(contents).not.toContain("ACCESS_TOKEN_SECRET");
    }
  });

  test("resolves forward-referenced Config aliases independent of declaration order and clears reassigned let bindings", async () => {
    const { build: buildForward } = await createServerProject(
      "effect-config-forward-alias",
      { server: { entry: "src/server/main.ts" } },
      {
        "src/server/main.ts": `import { Config, Effect } from "effect";

function readSecret() {
  return C.Redacted("TICKET_SECRET");
}

const C = Config;

if (import.meta.main) {
  await Effect.runPromise(readSecret());
}
`,
      },
    );

    const forwardOut = await Effect.runPromise(
      buildForward.runServer("server", undefined, { roomContainer: true }),
    );
    const forwardDoc = await Bun.file(join(forwardOut.outDir, "ROOM_RUNTIME.md")).text();
    const forwardCompose = await Bun.file(join(forwardOut.outDir, "compose.room.yaml")).text();
    expect(forwardDoc).toContain("`TICKET_SECRET`");
    expect(forwardCompose).toContain("TICKET_SECRET:");

    const { build: buildReassigned } = await createServerProject(
      "effect-config-reassigned-let",
      { server: { entry: "src/server/main.ts" } },
      {
        "src/server/main.ts": `import { Config, Effect } from "effect";

let { String: key } = Config as { String: (v: string) => unknown };
if (key === Config.String) {
  await Effect.runPromise(key("REGION") as Effect.Effect<string>);
}
key = String;
console.log(key("TICKET_SECRET"));
`,
      },
    );

    const reassignedOut = await Effect.runPromise(
      buildReassigned.runServer("server", undefined, { roomContainer: true }),
    );
    const reassignedDoc = await Bun.file(join(reassignedOut.outDir, "ROOM_RUNTIME.md")).text();
    const reassignedCompose = await Bun.file(
      join(reassignedOut.outDir, "compose.room.yaml"),
    ).text();
    expect(reassignedDoc).toContain("`REGION`");
    expect(reassignedCompose).toContain("REGION:");
    expect(reassignedDoc).not.toContain("`TICKET_SECRET`");
    expect(reassignedCompose).not.toContain("TICKET_SECRET");
  });
});
