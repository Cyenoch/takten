import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Deferred, Duration, Effect, Ref, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { publint } from "publint";
import { formatMessage } from "publint/utils";

import {
  ReleaseValidationError,
  defaultConcurrency,
  parseConcurrencyArg,
  runCommandCapture,
  runCommandOrFail,
  withTempDir,
} from "./exec";
import {
  discoverPublishablePackages,
  parsePackagesSelection,
  REPO_ROOT,
  resolveReleasePaths,
  scanModuleSpecifiers,
  selectPublishablePackages,
  sortTopologically,
  type ReleaseManifest,
  type ReleaseManifestEntry,
} from "./packages";
import { extractTarball, listTarballEntries } from "./tarball";

const FORBIDDEN_TARBALL_PATTERNS = [
  /^package\/tsconfig(?:\.[^/]+)?\.json$/,
  /\.test\.[cm]?[jt]sx?$/,
  /\.spec\.[cm]?[jt]sx?$/,
  /\.bench\.[cm]?[jt]sx?$/,
  /\/(tests|fixtures)\//,
  /\/(?:[^/]+TestHarness|diagnosticHarness|testGame|testReplay|testBundle|testDomHarness)\.(?:js|d\.ts)$/,
  /^package\/bench\//,
  /^package\/bench-compare\//,
  /^package\/effect-check\//,
  /^package\/checks\//,
  /^package\/native\//,
];

const NODE_BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith("node:") ? m : `node:${m}`)),
]);
const JS_TRANSPILER = new Bun.Transpiler({ loader: "js" });

function packageNameOfSpecifier(spec: string): string {
  if (spec.startsWith("@")) return spec.split("/").slice(0, 2).join("/");
  return spec.split("/")[0]!;
}

function verifyStagedImportClosure(
  pkgDir: string,
  pkgName: string,
  tarballRel: string,
  declared: ReadonlySet<string>,
): void {
  const undeclared = new Set<string>();

  function checkImport(spec: string, rel: string): void {
    if (spec.startsWith(".")) {
      const target = join(dirname(rel), spec);
      if (target === ".." || target.startsWith(`..${sep}`)) {
        throw new Error(`Tarball ${tarballRel} import ${spec} in ${rel} escapes the package root`);
      }
      return;
    }
    if (spec.startsWith("/") || spec.startsWith("#")) return;
    if (spec === "bun" || spec.startsWith("bun:") || NODE_BUILTINS.has(spec)) return;
    const depPkg = packageNameOfSpecifier(spec);
    if (depPkg !== pkgName && !declared.has(depPkg)) {
      undeclared.add(`${depPkg} (from ${spec} in ${rel})`);
    }
  }

  for (const rel of new Bun.Glob("dist/**/*.js").scanSync({ cwd: pkgDir })) {
    let text = readFileSync(join(pkgDir, rel), "utf8");
    if (text.startsWith("#!")) {
      const nl = text.indexOf("\n");
      text = nl === -1 ? "" : text.slice(nl + 1);
    }
    for (const imp of JS_TRANSPILER.scanImports(text)) {
      checkImport(imp.path, rel);
    }
  }

  for (const rel of new Bun.Glob("dist/**/*.d.ts").scanSync({ cwd: pkgDir })) {
    const text = readFileSync(join(pkgDir, rel), "utf8");
    for (const spec of scanModuleSpecifiers(text)) {
      checkImport(spec, rel);
    }
  }

  if (undeclared.size > 0) {
    throw new Error(
      `Tarball ${tarballRel} has undeclared bare imports:\n${[...undeclared]
        .sort()
        .map((u) => `  - ${u}`)
        .join("\n")}`,
    );
  }
}

const verifyTarball = Effect.fn("release.verify.tarball")(function* (entry: ReleaseManifestEntry) {
  const absTarball = resolve(REPO_ROOT, entry.tarball);
  if (!existsSync(absTarball)) {
    return yield* new ReleaseValidationError({
      detail: `Missing tarball for ${entry.name}: ${entry.tarball}`,
    });
  }

  const tarballBytes = yield* Effect.tryPromise({
    try: () => Bun.file(absTarball).bytes(),
    catch: (cause) =>
      new ReleaseValidationError({
        detail: `Failed to read ${entry.tarball}: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });
  const tarEntries = yield* Effect.tryPromise({
    try: () => listTarballEntries(tarballBytes, absTarball),
    catch: (cause) =>
      new ReleaseValidationError({
        detail: cause instanceof Error ? cause.message : String(cause),
      }),
  });
  const leaked = tarEntries.filter((path) =>
    FORBIDDEN_TARBALL_PATTERNS.some((pattern) => pattern.test(path)),
  );
  if (leaked.length > 0) {
    return yield* new ReleaseValidationError({
      detail: `Tarball ${entry.tarball} leaked forbidden files:\n${leaked.join("\n")}`,
    });
  }
  if (!tarEntries.includes("package/LICENSE")) {
    return yield* new ReleaseValidationError({
      detail: `Tarball ${entry.tarball} is missing package/LICENSE`,
    });
  }
  if (!tarEntries.includes("package/README.md")) {
    return yield* new ReleaseValidationError({
      detail: `Tarball ${entry.tarball} is missing package/README.md`,
    });
  }

  yield* withTempDir("takten-verify-tar-", (unpackTemp) =>
    Effect.gen(function* () {
      yield* Effect.tryPromise({
        try: () => extractTarball(tarballBytes, absTarball, unpackTemp),
        catch: (cause) =>
          new ReleaseValidationError({
            detail: cause instanceof Error ? cause.message : String(cause),
          }),
      });
      const pkgDir = join(unpackTemp, "package");
      const pkgJsonText = readFileSync(join(pkgDir, "package.json"), "utf8");
      if (pkgJsonText.includes("workspace:")) {
        return yield* new ReleaseValidationError({
          detail: `Tarball ${entry.tarball} still contains unrewritten "workspace:" dependency`,
        });
      }
      const pkgJson = JSON.parse(pkgJsonText) as {
        readonly name?: string;
        readonly private?: boolean;
        readonly version?: string;
        readonly dependencies?: Readonly<Record<string, string>>;
        readonly peerDependencies?: Readonly<Record<string, string>>;
      };
      if (pkgJson.private === true) {
        return yield* new ReleaseValidationError({
          detail: `Tarball ${entry.tarball} still has "private": true`,
        });
      }
      if (pkgJson.version !== entry.version) {
        return yield* new ReleaseValidationError({
          detail: `Tarball ${entry.tarball} version mismatch: ${pkgJson.version} !== ${entry.version}`,
        });
      }

      const declared = new Set([
        ...Object.keys(pkgJson.dependencies ?? {}),
        ...Object.keys(pkgJson.peerDependencies ?? {}),
      ]);
      yield* Effect.try({
        try: () =>
          verifyStagedImportClosure(pkgDir, pkgJson.name ?? entry.name, entry.tarball, declared),
        catch: (cause) =>
          new ReleaseValidationError({
            detail: cause instanceof Error ? cause.message : String(cause),
          }),
      });
    }),
  );

  const bytes = tarballBytes.buffer.slice(
    tarballBytes.byteOffset,
    tarballBytes.byteOffset + tarballBytes.byteLength,
  );
  const lintResult = yield* Effect.tryPromise({
    try: () => publint({ pack: { tarball: bytes }, level: "warning" }),
    catch: (cause) =>
      new ReleaseValidationError({
        detail: `publint failed for ${entry.name}: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });
  const errors = lintResult.messages.filter((m) => m.type === "error");
  if (errors.length > 0) {
    const formatted = errors.map((m) => `  - ${formatMessage(m, lintResult.pkg)}`).join("\n");
    return yield* new ReleaseValidationError({
      detail: `publint errors in ${entry.name} (${entry.tarball}):\n${formatted}`,
    });
  }
});

const verifyNodeAndTscConsumer = Effect.fn("release.verify.nodeAndTsc")(function* (
  entriesByName: ReadonlyMap<string, ReleaseManifestEntry>,
) {
  const runtimeCoreNames = [
    "@takten/ecs",
    "@takten/signals",
    "@takten/math",
    "@takten/core",
    "@takten/ui",
  ];
  for (const name of runtimeCoreNames) {
    if (!entriesByName.has(name)) {
      return yield* new ReleaseValidationError({
        detail: `Missing ${name} in manifest for Node/tsc consumer verification`,
      });
    }
  }

  yield* withTempDir("takten-verify-node-tsc-", (tempDir) =>
    Effect.gen(function* () {
      const overrides: Record<string, string> = {};
      for (const [name, entry] of entriesByName) {
        overrides[name] = `file:${resolve(REPO_ROOT, entry.tarball)}`;
      }
      const deps: Record<string, string> = {};
      for (const name of runtimeCoreNames) {
        deps[name] = overrides[name]!;
      }
      deps["effect"] = "4.2.0";

      writeFileSync(
        join(tempDir, "package.json"),
        `${JSON.stringify(
          {
            name: "takten-node-tsc-consumer",
            private: true,
            type: "module",
            dependencies: deps,
            overrides,
            devDependencies: {
              typescript: "7.1.2",
            },
          },
          null,
          2,
        )}\n`,
      );

      yield* runCommandOrFail(["bun", "install"], "Consumer bun install failed", { cwd: tempDir });

      writeFileSync(
        join(tempDir, "consumer.mjs"),
        `import { createWorld, defineComponent, f32, SnapshotRing } from "@takten/ecs";
import { createApp } from "@takten/core";
import { detSin, v2 } from "@takten/math";
import { signal, computed } from "@takten/signals";

const Pos = defineComponent("Pos", { x: f32(0), y: f32(0) });
const world = createWorld({ maxEntities: 64, seed: 42, components: [Pos] });
const e = world.spawn();
world.add(e, Pos, { x: 1, y: 2 });
const ring = new SnapshotRing(world, 4);
ring.capture(world);
const app = createApp({ maxEntities: 64 });
const hp = signal(10);
const doubled = computed(() => hp() * 2);
const v = v2.vec2(detSin(0.5), doubled());
if (world.aliveCount !== 1 || typeof app.use !== "function" || v.y !== 20) {
  throw new Error("Unexpected runtime state in Node consumer");
}
console.log("NODE_ESM_OK", world.stateHash());
`,
      );

      writeFileSync(
        join(tempDir, "consumer.ts"),
        `import { createWorld, defineComponent, f32 } from "@takten/ecs";
import { createApp } from "@takten/core";
import { detSin, v2 } from "@takten/math";
import { signal } from "@takten/signals";
import type { UiChild } from "@takten/ui";

const Pos = defineComponent("Pos", { x: f32(0), y: f32(0) });
export const world = createWorld({ maxEntities: 64, seed: 1, components: [Pos] });
export const app = createApp({ maxEntities: 64 });
export const count = signal(0);
export const v = v2.vec2(detSin(0.5), count());
export type MaybeChild = UiChild | null;
`,
      );

      const tscBin = join(tempDir, "node_modules/.bin/tsc");
      const tscConfigs = (
        [
          ["NodeNext", "NodeNext", "NodeNext"],
          ["Bundler", "ESNext", "Bundler"],
        ] as const
      ).map(([label, moduleName, resolution]) => {
        const cfgPath = join(tempDir, `tsconfig.${label.toLowerCase()}.json`);
        writeFileSync(
          cfgPath,
          JSON.stringify({
            compilerOptions: {
              target: "ES2023",
              module: moduleName,
              moduleResolution: resolution,
              strict: true,
              noEmit: true,
              skipLibCheck: true,
              types: [],
            },
            include: ["consumer.ts"],
          }),
        );
        return { label, cfgPath };
      });

      // Run Node ESM check and both tsc resolution checks concurrently.
      yield* Effect.all(
        [
          Effect.gen(function* () {
            const nodeRun = yield* runCommandOrFail(
              ["node", "consumer.mjs"],
              "Node ESM verification failed",
              { cwd: tempDir },
            );
            if (!nodeRun.stdout.includes("NODE_ESM_OK")) {
              return yield* new ReleaseValidationError({
                detail: `Node ESM verification missing NODE_ESM_OK:\n${nodeRun.stdout}\n${nodeRun.stderr}`,
              });
            }
          }),
          ...tscConfigs.map(({ label, cfgPath }) =>
            runCommandOrFail([tscBin, "-p", cfgPath], `Consumer tsc (${label}) failed`, {
              cwd: tempDir,
            }),
          ),
        ],
        { concurrency: 3 },
      );
    }),
  );
});

const verifyIsolatedEditorBundle = Effect.fn("release.verify.isolatedEditor")(function* (
  taktenBin: string,
  cliHostDir: string,
  projectDir: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner
        .spawn(
          ChildProcess.make(taktenBin, ["editor", projectDir, "--web", "--port", "0"], {
            cwd: cliHostDir,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            forceKillAfter: "3 seconds",
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new ReleaseValidationError({
                detail: `Failed to spawn isolated takten editor: ${cause.message}`,
              }),
          ),
        );

      const stdoutRef = yield* Ref.make("");
      const stderrRef = yield* Ref.make("");
      const urlDeferred = yield* Deferred.make<string, ReleaseValidationError>();

      yield* Effect.forkScoped(
        handle.stderr.pipe(
          Stream.decodeText(),
          Stream.runForEach((chunk) => Ref.update(stderrRef, (s) => s + chunk)),
          Effect.ignore,
        ),
      );

      yield* Effect.forkScoped(
        handle.stdout.pipe(
          Stream.decodeText(),
          Stream.runForEach((chunk) =>
            Effect.gen(function* () {
              const next = yield* Ref.updateAndGet(stdoutRef, (s) => s + chunk);
              const match = next.match(/https?:\/\/(?:localhost|127\.0\.0\.1):\d+[^\s]*/);
              if (match) {
                yield* Deferred.succeed(urlDeferred, match[0]);
              }
            }),
          ),
          Effect.andThen(
            Effect.gen(function* () {
              const [out, err] = yield* Effect.all([Ref.get(stdoutRef), Ref.get(stderrRef)]);
              yield* Deferred.fail(
                urlDeferred,
                new ReleaseValidationError({
                  detail: `Isolated \`takten editor\` exited before printing URL.\nstdout: ${out}\nstderr: ${err}`,
                }),
              );
            }),
          ),
          Effect.catch((cause) =>
            Deferred.fail(
              urlDeferred,
              new ReleaseValidationError({
                detail: `Isolated \`takten editor\` stdout stream failed: ${String(cause)}`,
              }),
            ),
          ),
        ),
      );

      const url = yield* Deferred.await(urlDeferred).pipe(
        Effect.timeoutOption(Duration.seconds(30)),
        Effect.flatMap((opt) =>
          opt._tag === "Some"
            ? Effect.succeed(opt.value)
            : Effect.gen(function* () {
                const [out, err] = yield* Effect.all([Ref.get(stdoutRef), Ref.get(stderrRef)]);
                return yield* new ReleaseValidationError({
                  detail: `Timed out waiting for isolated \`takten editor\` URL.\nstdout: ${out}\nstderr: ${err}`,
                });
              }),
        ),
      );

      const baseUrl = url.split("#")[0]!;
      yield* Effect.tryPromise({
        try: async () => {
          const htmlRes = await fetch(baseUrl);
          if (!htmlRes.ok) {
            throw new Error(`Isolated editor GET / returned HTTP ${htmlRes.status}`);
          }
          const html = await htmlRes.text();
          if (html.includes("<title>Build failed</title>")) {
            throw new Error(`Isolated editor served failure page:\n${html}`);
          }

          const cssMatch = html.match(/<link\s+rel="stylesheet"\s+href="(\/code\/[^"]+)"/);
          const jsMatch = html.match(/<script\s+type="module"\s+src="(\/code\/[^"]+)"/);
          if (!cssMatch || !jsMatch) {
            throw new Error(`Isolated editor HTML missing client CSS or JS links:\n${html}`);
          }

          const [cssRes, jsRes] = await Promise.all([
            fetch(`${baseUrl}${cssMatch[1]}`),
            fetch(`${baseUrl}${jsMatch[1]}`),
          ]);
          if (!cssRes.ok || !jsRes.ok) {
            throw new Error(
              `Isolated editor asset fetch failed (css=${cssRes.status}, js=${jsRes.status})`,
            );
          }
          const [cssText, jsText] = await Promise.all([cssRes.text(), jsRes.text()]);
          if (cssText.length < 1000 || jsText.length < 10_000) {
            throw new Error(
              `Isolated editor produced suspiciously small bundle (css=${cssText.length}, js=${jsText.length})`,
            );
          }
        },
        catch: (cause) =>
          new ReleaseValidationError({
            detail: cause instanceof Error ? cause.message : String(cause),
          }),
      });
    }),
  );
});

const ADMIN_API_PACKAGE = "@studio/arena-admin-api";
const ADMIN_API_ARCHIVE_V1 = "studio-arena-admin-api-0.2.0.tgz";
const ADMIN_API_ARCHIVE_V2 = "studio-arena-admin-api-0.3.0.tgz";

const parseExportResult = (stdout: string, expectedVersion: string, expectedArchive: string) => {
  const { result } = JSON.parse(stdout) as {
    readonly result: { readonly name: string; readonly version: string; readonly path: string };
  };
  if (
    result.name !== ADMIN_API_PACKAGE ||
    result.version !== expectedVersion ||
    !result.path.endsWith(expectedArchive) ||
    !existsSync(result.path)
  ) {
    throw new Error(
      `Unexpected admin export result for ${expectedVersion}: ${JSON.stringify(result)}`,
    );
  }
  return result;
};

const verifyAdminConsumerProbe = Effect.fn("release.verify.adminConsumerProbe")(function* (
  adminDir: string,
  consumerDir: string,
) {
  const serverScript = join(adminDir, ".probe-server.ts");
  const probeScript = join(consumerDir, "probe.mjs");
  writeFileSync(
    serverScript,
    `import { makeAdminGroupLayer, makeAdminLayer } from "@takten/server/admin";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApiSchema } from "effect/http-api";
import { saves } from "./api/src/contract";

const target = "verify/admin";
const origin = "http://127.0.0.1";
const session = {
  operatorId: "support-1",
  target,
  permissions: ["players.read", "saves.read"],
  context: "ctx-7f9a2b1c",
};
const options = {
  target,
  origin,
  resolveOperator: (request: { readonly cookies: Readonly<Record<string, string | undefined>> }) =>
    Effect.succeed(request.cookies.staff === "verified" ? session : undefined),
  getPlayer: (id: string) =>
    Effect.succeed(id === "9007199254740993" ? { id, name: "Mira Chen" } : undefined),
};
const savesLayer = makeAdminGroupLayer(options, saves, { inspect: "saves.read" }, (handlers) =>
  handlers.handle("inspect", ({ params, query }) =>
    query.saveSlot === "quota"
      ? Effect.fail(HttpApiSchema.withHeaders({
          body: { _tag: "OutOfQuota", code: "daily" },
          headers: { "retry-after": "60" },
        }))
      : Effect.succeed({ revision: \`\${params.playerId}:\${query.saveSlot}:rev-42\` }),
  ),
);
const http = HttpRouter.toWebHandler(
  Layer.mergeAll(makeAdminLayer(options), savesLayer).pipe(
    Layer.provideMerge(HttpServer.layerServices),
  ),
  { disableLogger: true },
);
await http.ready();
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) => http.handler(request),
});
console.log(server.url.origin);
const shutdown = async () => {
  await server.stop(true);
  await http.dispose();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
`,
  );
  writeFileSync(
    probeScript,
    `import { connectAdmin, isAdminError } from "${ADMIN_API_PACKAGE}";

const origin = new URL(process.env.ADMIN_ORIGIN);
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set("cookie", "staff=verified");
    return originalFetch(new URL(String(url), origin), { ...init, headers });
  },
  { preconnect: originalFetch.preconnect },
);

const admin = await connectAdmin();
const player = await admin.players.get({ params: { playerId: "9007199254740993" } });
if (player.id !== "9007199254740993" || player.name !== "Mira Chen") {
  throw new Error(\`Unexpected player: \${JSON.stringify(player)}\`);
}
const inspected = await admin.saves.inspect({
  params: { playerId: "9007199254740993" },
  query: { saveSlot: "cloud" },
});
if (inspected.revision !== "9007199254740993:cloud:rev-42") {
  throw new Error(\`Unexpected saves: \${JSON.stringify(inspected)}\`);
}
let quotaCode;
try {
  await admin.saves.inspect({
    params: { playerId: player.id },
    query: { saveSlot: "quota" },
  });
} catch (error) {
  if (!isAdminError(error) || error._tag !== "OutOfQuota" || "headers" in error) throw error;
  quotaCode = error.code;
}
if (quotaCode !== "daily") throw new Error("Missing declared error with response headers");
let missingTag;
try {
  await admin.players.get({ params: { playerId: "missing" } });
} catch (error) {
  if (!isAdminError(error)) throw error;
  missingTag = error._tag;
}
if (missingTag !== "PlayerNotFound") {
  throw new Error(\`Expected PlayerNotFound, got \${String(missingTag)}\`);
}
console.log("ADMIN_CONSUMER_OK");
`,
  );

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          rmSync(serverScript, { force: true });
          rmSync(probeScript, { force: true });
        }),
      );
      const handle = yield* spawner
        .spawn(
          ChildProcess.make("bun", [serverScript], {
            cwd: adminDir,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            forceKillAfter: "3 seconds",
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new ReleaseValidationError({
                detail: `Failed to spawn admin probe server: ${cause.message}`,
              }),
          ),
        );

      const stdoutRef = yield* Ref.make("");
      const stderrRef = yield* Ref.make("");
      const urlDeferred = yield* Deferred.make<string, ReleaseValidationError>();

      yield* Effect.forkScoped(
        handle.stderr.pipe(
          Stream.decodeText(),
          Stream.runForEach((chunk) => Ref.update(stderrRef, (s) => s + chunk)),
          Effect.ignore,
        ),
      );
      yield* Effect.forkScoped(
        handle.stdout.pipe(
          Stream.decodeText(),
          Stream.runForEach((chunk) =>
            Effect.gen(function* () {
              const next = yield* Ref.updateAndGet(stdoutRef, (s) => s + chunk);
              const match = next.match(/http:\/\/127\.0\.0\.1:\d+/);
              if (match) yield* Deferred.succeed(urlDeferred, match[0]);
            }),
          ),
          Effect.andThen(
            Effect.gen(function* () {
              const [out, err] = yield* Effect.all([Ref.get(stdoutRef), Ref.get(stderrRef)]);
              yield* Deferred.fail(
                urlDeferred,
                new ReleaseValidationError({
                  detail: `Admin probe server exited before printing URL.\nstdout: ${out}\nstderr: ${err}`,
                }),
              );
            }),
          ),
          Effect.catch((cause) =>
            Deferred.fail(
              urlDeferred,
              new ReleaseValidationError({
                detail: `Admin probe server stdout stream failed: ${String(cause)}`,
              }),
            ),
          ),
        ),
      );

      const serverOrigin = yield* Deferred.await(urlDeferred).pipe(
        Effect.timeoutOption(Duration.seconds(15)),
        Effect.flatMap((opt) =>
          opt._tag === "Some"
            ? Effect.succeed(opt.value)
            : Effect.gen(function* () {
                const [out, err] = yield* Effect.all([Ref.get(stdoutRef), Ref.get(stderrRef)]);
                return yield* new ReleaseValidationError({
                  detail: `Timed out waiting for admin probe server URL.\nstdout: ${out}\nstderr: ${err}`,
                });
              }),
        ),
      );

      const probe = yield* runCommandOrFail(
        ["bun", probeScript],
        "Standalone admin consumer live probe failed",
        { cwd: consumerDir, env: { ADMIN_ORIGIN: serverOrigin } },
      );
      if (!probe.stdout.includes("ADMIN_CONSUMER_OK")) {
        return yield* new ReleaseValidationError({
          detail: `Standalone admin consumer probe missing ADMIN_CONSUMER_OK:\n${probe.stdout}\n${probe.stderr}`,
        });
      }
    }),
  );
});

const verifyAdminStandaloneConsumer = Effect.fn("release.verify.adminStandaloneConsumer")(
  function* (
    taktenBin: string,
    tempDir: string,
    projectDir: string,
    overrides: Record<string, string>,
  ) {
    yield* runCommandOrFail([taktenBin, "admin", "init"], "Admin scaffold failed", {
      cwd: projectDir,
    });
    const adminDir = join(projectDir, "admin");
    const apiDir = join(adminDir, "api");
    const apiManifestPath = join(apiDir, "package.json");
    const apiManifest = JSON.parse(readFileSync(apiManifestPath, "utf8")) as {
      readonly name: string;
      readonly version: string;
      readonly dependencies: { readonly effect: string; readonly "@takten/api-client": string };
    };
    writeFileSync(
      apiManifestPath,
      JSON.stringify({ ...apiManifest, name: ADMIN_API_PACKAGE, version: "0.2.0" }, null, 2),
    );
    const adminManifestPath = join(adminDir, "package.json");
    const adminManifest = JSON.parse(readFileSync(adminManifestPath, "utf8"));
    writeFileSync(adminManifestPath, JSON.stringify({ ...adminManifest, overrides }, null, 2));

    yield* runCommandOrFail(["bun", "install"], "Admin install failed", { cwd: adminDir });
    yield* runCommandOrFail(["bun", "run", "check"], "Admin type check failed", { cwd: adminDir });
    yield* runCommandOrFail(["bun", "run", "build"], "Admin build failed", { cwd: adminDir });
    yield* runCommandOrFail(
      ["bun", join(REPO_ROOT, "packages/tools/cli/tests/adminHistory.ts")],
      "Admin history pagination failed",
      { cwd: adminDir },
    );

    const exportedV1 = yield* runCommandOrFail(
      [taktenBin, "admin", "export", "--json"],
      "Admin API v0.2.0 export failed",
      { cwd: projectDir },
    );
    const resultV1 = yield* Effect.try({
      try: () => parseExportResult(exportedV1.stdout, "0.2.0", ADMIN_API_ARCHIVE_V1),
      catch: (cause) =>
        new ReleaseValidationError({
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    if (!existsSync(join(adminDir, "dist/index.html"))) {
      return yield* new ReleaseValidationError({
        detail: "Missing admin dist/index.html after build",
      });
    }

    const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      readonly devDependencies: { readonly typescript: string };
    };
    const consumerDir = join(tempDir, "admin-consumer");
    mkdirSync(join(consumerDir, "src"), { recursive: true });
    const writeConsumerManifest = (archivePath: string) =>
      writeFileSync(
        join(consumerDir, "package.json"),
        `${JSON.stringify(
          {
            name: "admin-standalone-consumer",
            private: true,
            type: "module",
            dependencies: {
              [ADMIN_API_PACKAGE]: `file:${archivePath}`,
              effect: apiManifest.dependencies.effect,
            },
            devDependencies: {
              typescript: rootPkg.devDependencies.typescript,
            },
            overrides,
          },
          null,
          2,
        )}\n`,
      );
    writeFileSync(
      join(consumerDir, "tsconfig.json"),
      `${JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            lib: ["ESNext", "DOM", "DOM.Iterable"],
            module: "ESNext",
            moduleResolution: "Bundler",
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            types: [],
          },
          include: ["src"],
        },
        null,
        2,
      )}\n`,
    );
    const clientPath = join(consumerDir, "src/client.ts");
    writeFileSync(
      clientPath,
      `import { connectAdmin, isAdminError } from "${ADMIN_API_PACKAGE}";

export async function runV1() {
  const admin = await connectAdmin();
  const params = { playerId: "9007199254740993" };
  try {
    const player = await admin.players.get({ params });
    const wallet = await admin.wallet.get({ params });
    const receipt = await admin.credits.issue({
      params,
      payload: {
        ticket: "CASE-1",
        currency: "gold",
        amount: "100",
        reason: "Compensation",
      },
    });
    return { player, wallet, receipt };
  } catch (error) {
    if (!isAdminError(error)) throw error;
    return { tag: error._tag };
  }
}
`,
    );

    writeConsumerManifest(resultV1.path);
    yield* runCommandOrFail(["bun", "install"], "Standalone admin consumer install failed", {
      cwd: consumerDir,
    });
    yield* runCommandOrFail(
      ["bun", "check", "--no-script", "-p", "tsconfig.json"],
      "Standalone admin consumer v0.2.0 typecheck failed",
      { cwd: consumerDir },
    );
    yield* runCommandOrFail(
      ["bun", "build", "src/client.ts", "--target", "browser", "--outdir", "dist"],
      "Standalone admin consumer v0.2.0 browser build failed",
      { cwd: consumerDir },
    );
    if (!existsSync(join(consumerDir, "dist/client.js"))) {
      return yield* new ReleaseValidationError({
        detail: "Missing standalone admin consumer dist/client.js after v0.2.0 build",
      });
    }

    writeFileSync(
      join(apiDir, "src/contract.ts"),
      `import { AdminAuth, ReadOnlyAdminApi } from "@takten/api-client/admin";
import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";

export const saves = HttpApiGroup.make("saves")
  .add(
    HttpApiEndpoint.get("inspect", "/api/admin/players/:playerId/saves", {
      params: { playerId: Schema.NonEmptyString },
      query: { saveSlot: Schema.NonEmptyString },
      success: Schema.Struct({ revision: Schema.NonEmptyString }),
      error: HttpApiSchema.WithHeaders(
        Schema.TaggedStruct("OutOfQuota", { code: Schema.String }).pipe(HttpApiSchema.status(429)),
        { "retry-after": Schema.String },
      ),
    }),
  )
  .middleware(AdminAuth);

export const AdminApi = ReadOnlyAdminApi.add(saves);
`,
    );
    writeFileSync(
      apiManifestPath,
      JSON.stringify({ ...apiManifest, name: ADMIN_API_PACKAGE, version: "0.3.0" }, null, 2),
    );
    const exportedV2 = yield* runCommandOrFail(
      [taktenBin, "admin", "export", "--json"],
      "Admin API v0.3.0 export failed",
      { cwd: projectDir },
    );
    const resultV2 = yield* Effect.try({
      try: () => parseExportResult(exportedV2.stdout, "0.3.0", ADMIN_API_ARCHIVE_V2),
      catch: (cause) =>
        new ReleaseValidationError({
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    });

    writeConsumerManifest(resultV2.path);
    yield* runCommandOrFail(["bun", "install"], "Standalone admin consumer upgrade failed", {
      cwd: consumerDir,
    });
    const staleCheck = yield* runCommandCapture(
      ["bun", "check", "--no-script", "-p", "tsconfig.json"],
      { cwd: consumerDir },
    );
    const staleOutput = `${staleCheck.stdout}\n${staleCheck.stderr}`;
    if (staleCheck.code === 0 || !/(?:wallet|credits)/.test(staleOutput)) {
      return yield* new ReleaseValidationError({
        detail: `Expected stale v0.2.0 consumer to fail typecheck after upgrading to v0.3.0 (exit ${staleCheck.code}):\n${staleOutput}`,
      });
    }

    writeFileSync(
      clientPath,
      `import { connectAdmin, isAdminError } from "${ADMIN_API_PACKAGE}";

export async function runV2() {
  const admin = await connectAdmin();
  const params = { playerId: "9007199254740993" };
  try {
    const player = await admin.players.get({ params });
    const inspected = await admin.saves.inspect({ params, query: { saveSlot: "cloud" } });
    return { player, inspected };
  } catch (error) {
    if (!isAdminError(error)) throw error;
    if (error._tag === "OutOfQuota") return { quota: error.code };
    return { tag: error._tag };
  }
}
`,
    );
    yield* runCommandOrFail(
      ["bun", "check", "--no-script", "-p", "tsconfig.json"],
      "Standalone admin consumer v0.3.0 typecheck failed",
      { cwd: consumerDir },
    );
    rmSync(join(consumerDir, "dist"), { recursive: true, force: true });
    yield* runCommandOrFail(
      ["bun", "build", "src/client.ts", "--target", "browser", "--outdir", "dist"],
      "Standalone admin consumer v0.3.0 browser build failed",
      { cwd: consumerDir },
    );
    if (!existsSync(join(consumerDir, "dist/client.js"))) {
      return yield* new ReleaseValidationError({
        detail: "Missing standalone admin consumer dist/client.js after v0.3.0 build",
      });
    }

    yield* verifyAdminConsumerProbe(adminDir, consumerDir);
  },
);

// This project lives outside the CLI's install tree. Unselected platform files
// are still typechecked, even on builders without the optional native host.
const verifySpatialConsumer = Effect.fn("release.verify.spatial")(function* (
  tempDir: string,
  manifest: string,
) {
  const host = join(tempDir, "isolated-host");
  const project = join(tempDir, "spatial");
  mkdirSync(host);
  writeFileSync(join(host, "package.json"), manifest);
  yield* runCommandOrFail(
    ["bun", "install", "--linker", "isolated"],
    "Spatial CLI install failed",
    { cwd: host },
  );
  for (const dir of ["assets", "scenes", "src"]) mkdirSync(join(project, dir), { recursive: true });
  writeFileSync(join(project, "takten.json"), '{"name":"Spatial"}\n');
  writeFileSync(join(project, "scenes/main.scene"), '{"entities":{}}\n');
  writeFileSync(
    join(project, "src/authoring.ts"),
    `import { ComponentRegistry } from "@takten/scene";
export const registry = new ComponentRegistry();
`,
  );
  writeFileSync(
    join(project, "src/main.ts"),
    `import { assetsPlugin } from "@takten/assets";
import { audioPlugin } from "@takten/audio";
import { cameraPlugin } from "@takten/camera";
import { createApp, type AppOptions } from "@takten/core";
import { graphics3D } from "@takten/graphics3d";
import { rapier3dWasm } from "@takten/physics3d-rapier";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { sound, display } from "./device";

export const physicsModule: string = rapier3dWasm;
export const inputs = [];
export const configure = (options: AppOptions) => Effect.succeed(createApp(options)
  .use(transformPlugin).use(assetsPlugin).use(spritePlugin).use(cameraPlugin)
  .use(graphics3D()).use(audioPlugin({ backend: sound() })).use(display()));
`,
  );
  writeFileSync(
    join(project, "src/device.ts"),
    `export { pixiRender as display } from "@takten/render-pixi";
export { webAudio as sound } from "@takten/audio-webaudio";
`,
  );
  writeFileSync(
    join(project, "src/device.native.ts"),
    `export { nativeRender as display } from "@takten/render-native";
export { nativeAudio as sound } from "@takten/audio-native";
`,
  );
  const native = process.env.TAKTEN_NATIVE_HOST_LIB && process.env.TAKTEN_NATIVE_SDL3_LIB;
  const targets = native ? "web,native" : "web";
  yield* runCommandOrFail(
    [join(host, "node_modules/.bin/takten"), "check", project, "--target", targets],
    "Installed spatial game failed for " + targets,
    { cwd: host },
  );
});

const verifyIsolatedCliTemplates = Effect.fn("release.verify.isolatedCliTemplates")(function* (
  entries: readonly ReleaseManifestEntry[],
) {
  yield* withTempDir("takten-verify-cli-", (tempDir) =>
    Effect.gen(function* () {
      const cliHostDir = join(tempDir, "cli-host");
      mkdirSync(cliHostDir, { recursive: true });

      const overrides: Record<string, string> = {};
      for (const entry of entries) {
        overrides[entry.name] = `file:${resolve(REPO_ROOT, entry.tarball)}`;
      }

      writeFileSync(
        join(cliHostDir, "package.json"),
        `${JSON.stringify(
          {
            name: "isolated-cli-consumer",
            private: true,
            type: "module",
            devDependencies: {
              [overrides["takten"] ? "takten" : "@takten/cli"]:
                overrides["takten"] ?? overrides["@takten/cli"]!,
            },
            overrides,
          },
          null,
          2,
        )}\n`,
      );

      yield* runCommandOrFail(
        ["bun", "install", "--linker", "hoisted"],
        "Isolated CLI bun install failed",
        {
          cwd: cliHostDir,
        },
      );

      const taktenBin = join(cliHostDir, "node_modules/.bin/takten");
      if (!existsSync(taktenBin)) {
        return yield* new ReleaseValidationError({
          detail: `Missing installed bin at ${taktenBin}`,
        });
      }

      yield* runCommandOrFail([taktenBin, "--version"], "takten --version failed", {
        cwd: cliHostDir,
      });

      // Simulate an existing game pinning an older SDK above the CLI's own dependency.
      const scope = join(cliHostDir, "node_modules/@takten");
      const sdk = join(scope, "api-client");
      const sdkManifest = join(sdk, "package.json");
      const current = JSON.parse(readFileSync(sdkManifest, "utf8"));
      cpSync(sdk, join(scope, "cli/node_modules/@takten/api-client"), { recursive: true });
      // Bun can hardlink installed manifests to its global cache.
      unlinkSync(sdkManifest);
      writeFileSync(sdkManifest, JSON.stringify({ ...current, version: "0.0.0" }));

      yield* verifySpatialConsumer(tempDir, readFileSync(join(cliHostDir, "package.json"), "utf8"));

      // Verify all 3 isolated templates in parallel.
      yield* Effect.forEach(
        ["blank", "action-2d", "fullstack-rpc"] as const,
        Effect.fn("release.verify.template")(function* (template) {
          const projectDir = join(tempDir, `game-${template}`);
          yield* runCommandOrFail(
            [taktenBin, "new", projectDir, "--template", template],
            `takten new --template ${template} failed`,
            { cwd: cliHostDir },
          );

          for (const args of [
            ["types", projectDir],
            ["types", projectDir, "--check"],
            ["check", projectDir],
            ["build", projectDir, "--target", "web"],
          ] as const) {
            yield* runCommandOrFail(
              [taktenBin, ...args],
              `takten ${args.join(" ")} failed for template ${template}`,
              { cwd: cliHostDir },
            );
          }

          if (!existsSync(join(projectDir, "dist/web/index.html"))) {
            return yield* new ReleaseValidationError({
              detail: `Missing dist/web/index.html after build for template ${template}`,
            });
          }

          if (template === "action-2d") {
            yield* verifyIsolatedEditorBundle(taktenBin, cliHostDir, projectDir);
          }
          if (template === "fullstack-rpc") {
            yield* verifyAdminStandaloneConsumer(taktenBin, tempDir, projectDir, overrides);
          }
        }),
        { concurrency: 3 },
      );
    }),
  );
});

const runVerify = Effect.fn("release.verify")(function* (argv: readonly string[]) {
  const startMs = Date.now();
  const concurrency = parseConcurrencyArg(argv, defaultConcurrency(8, 4));
  const paths = resolveReleasePaths(argv);
  if (!existsSync(paths.manifestPath)) {
    return yield* new ReleaseValidationError({
      detail: `Missing ${paths.manifestPath}. Run \`bun run release:pack\` first.`,
    });
  }

  const manifest = JSON.parse(readFileSync(paths.manifestPath, "utf8")) as ReleaseManifest;
  const allPackages = sortTopologically(discoverPublishablePackages(paths.stageDir));
  const selection = parsePackagesSelection(argv);
  const selected = selectPublishablePackages(allPackages, selection);
  const selectedNames = new Set(selected.map((p) => p.name));

  const entriesToVerify = manifest.packages.filter((e) => selectedNames.has(e.name));
  if (entriesToVerify.length !== selected.length) {
    const present = new Set(entriesToVerify.map((e) => e.name));
    const missing = selected.filter((p) => !present.has(p.name)).map((p) => p.name);
    return yield* new ReleaseValidationError({
      detail: `Manifest does not contain packed tarballs for: ${missing.join(", ")}`,
    });
  }

  yield* Effect.forEach(entriesToVerify, verifyTarball, { concurrency });
  console.log(
    `Verified ${entriesToVerify.length} tarball(s) (publint + contents + manifest checks).`,
  );

  const manifestByName = new Map(manifest.packages.map((e) => [e.name, e]));
  const hasCoreStack = [
    "@takten/ecs",
    "@takten/signals",
    "@takten/math",
    "@takten/core",
    "@takten/ui",
  ].every((name) => manifestByName.has(name));
  const runIsolatedCli = selectedNames.has("@takten/cli");

  const consumerTasks: Array<
    Effect.Effect<void, unknown, ChildProcessSpawner.ChildProcessSpawner>
  > = [];
  if (hasCoreStack) {
    consumerTasks.push(
      verifyNodeAndTscConsumer(manifestByName).pipe(
        Effect.tap(() =>
          Effect.sync(() =>
            console.log(
              "Verified Node.js ESM execution and tsc (NodeNext + Bundler) consumer builds.",
            ),
          ),
        ),
      ),
    );
  }
  if (runIsolatedCli) {
    consumerTasks.push(
      verifyIsolatedCliTemplates(manifest.packages).pipe(
        Effect.tap(() =>
          Effect.sync(() =>
            console.log(
              "Verified isolated takten CLI (3 game templates, spatial game, editor boot, admin build and API export).",
            ),
          ),
        ),
      ),
    );
  }
  if (consumerTasks.length > 0) {
    yield* Effect.all(consumerTasks, { concurrency: 2 });
  }

  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(2);
  console.log(`release:verify passed in ${elapsedSec}s.`);
});

if (import.meta.main) {
  runVerify(Bun.argv.slice(2)).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain);
}
