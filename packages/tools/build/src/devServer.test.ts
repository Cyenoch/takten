import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, realpathSync } from "node:fs";
import { cp, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readModelDescriptor3D } from "@takten/assets";
import { createHostEffect, DockerRunner, ENGINE_ROOT, ServiceProber } from "@takten/tools-host";
import { Deferred, Effect, Exit, Fiber, Layer, Scope, Stream } from "effect";

import {
  foldersToWatch,
  killServerProcess,
  parseLoopbackOrigin,
  probeProjectDotenvKey,
  runDotenvIpcProbe,
  spawnProjectBackend,
} from "./devServer";
import { captureBuildInputs, BuildServiceKey, buildTools, startDevServer } from "./index";
import { WS_PRE_OPEN_MAX_FRAMES, WsUpstreamBridge } from "./wsProxy";

setDefaultTimeout(60_000);

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-dev-test-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

async function newProject(name: string, files: Record<string, string> = {}): Promise<string> {
  const root = join(temp, name);
  await cp(join(ENGINE_ROOT, "tools/cli/templates/blank"), root, { recursive: true });
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name }));
  for (const [path, text] of Object.entries(files)) await Bun.write(join(root, path), text);
  // The system reports them late, and they are no changes of the test.
  await Bun.sleep(300);
  return root;
}

/** `takten dev`, and what a page asks it for. */
async function serve(root: string, print: (error: unknown) => void = () => {}) {
  const scope = Scope.makeUnsafe();
  const errors: unknown[] = [];
  const { host, build, server } = await Effect.runPromise(
    Effect.gen(function* () {
      const created = yield* createHostEffect();
      yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
      yield* created.project.open(root);
      const buildService = yield* created.service(BuildServiceKey);
      const listening = yield* startDevServer(created, {
        port: 0,
        hostname: "localhost",
        watchEngine: false,
        onError(error) {
          errors.push(error);
          print(error);
        },
      });
      return { host: created, build: buildService, server: listening };
    }).pipe(Scope.provide(scope)),
  );
  const get = (path: string) => fetch(new URL(path, server.url));
  return {
    host,
    build,
    scope,
    errors,
    get,
    page: async () => (await get("/")).text(),
    /** The messages that a page gets which was loaded with this text. */
    async listen(page: string) {
      const [, path] = /new EventSource\("([^"]+)"\)/.exec(page) ?? [];
      const reader = (await get(path as string)).body!.pipeThrough(new TextDecoderStream());
      // An HTTP chunk can contain a partial event or several complete events.
      const messages = Stream.fromReadableStream({
        evaluate: () => reader,
        onError: (error) => error,
      })
        .pipe(
          Stream.splitLines,
          Stream.split((line) => line === ""),
          Stream.map((lines) => lines.join("\n")),
          Stream.toReadableStream<string>(),
        )
        .getReader();
      return async () => {
        const event = await messages.read();
        if (event.done) throw new Error("Development event stream closed");
        return event.value;
      };
    },
    [Symbol.asyncDispose]: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

const RELOAD = "data: {}";

test("an independent types command cannot invalidate an unchanged first page", async () => {
  const root = await newProject("types-page");
  await using server = await serve(root);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await Effect.runPromise(
    server.build.files
      .add("pause.txt", {
        async content() {
          entered.resolve();
          await release.promise;
          return "";
        },
      })
      .pipe(Scope.provide(server.scope)),
  );
  const pending = server.get("/");
  try {
    expect(await Promise.race([entered.promise, pending])).toBeUndefined();
    const cli = join(import.meta.dir, "../../cli/src/main.ts");
    const child = Bun.spawn([process.execPath, cli, "types", root, "--json"]);
    expect(await child.exited).toBe(0);
  } finally {
    release.resolve();
  }
  expect((await pending).status).toBe(200);
  expect((await server.get("/")).status).toBe(200);
});

test("code-only models and their private resources follow successful dev pages", async () => {
  const root = await newProject("code-model", {
    "takten.json": JSON.stringify({
      name: "code-model",
      plugins: [{ use: "@takten/media/models" }],
    }),
    "src/main.ts": `import { createApp } from "@takten/core";
import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { graphics3D } from "@takten/graphics3d";
import { pixiRender } from "@takten/render-pixi";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
export const modelFile = "head.voxel";
export const configure = () => Effect.succeed(createApp().use(transformPlugin).use(assetsPlugin).use(spritePlugin).use(cameraPlugin).use(graphics3D()).use(pixiRender()));
`,
    "scenes/main.scene": JSON.stringify({ entities: {} }),
  });
  await Bun.write(
    join(root, "assets/head.voxel"),
    Bun.file(join(ENGINE_ROOT, "tools/media/tests/fixtures/head.voxel")),
  );
  const plugin = join(root, "plugins/pending.ts");
  const pendingPlugin = `import { definePlugin } from "@takten/tools-host";
import { Effect, Layer } from "effect";
export default definePlugin({
  name: "pending-model-refresh",
  layer: () => Layer.effectDiscard(Effect.gen(function* () {
    const hooks = globalThis.__modelRefresh;
    if (hooks) {
      hooks.entered();
      yield* Effect.promise(() => hooks.wait);
    }
    return yield* Effect.fail(new Error("Model plugin failed"));
  })),
});`;
  await Bun.write(plugin, pendingPlugin);
  await using server = await serve(root);
  const page = await server.get("/");
  expect(page.status).toBe(200);
  const next = await server.listen(await page.text());
  await next();
  const asset = async (path: string) => {
    const response = await server.get("/assets/" + path);
    expect(response.status).toBe(200);
    return response.bytes();
  };
  const model = "head.voxel";
  const source = Bun.file(join(root, "assets", model));
  const entry = Bun.file(join(root, "src/main.ts"));
  const game = await entry.text();
  const old = await asset(model);
  const parts = (bytes: Uint8Array) => {
    const { resources } = readModelDescriptor3D(model, JSON.parse(new TextDecoder().decode(bytes)));
    expect(resources).toHaveLength(2);
    return Promise.all(resources.map(({ path }) => asset(path)));
  };
  const before = await parts(old);
  const head = await source.json();
  head.palette.crown = "#A01123";
  await Bun.write(source, JSON.stringify(head));
  await Bun.write(join(root, "assets/new.voxel"), JSON.stringify(head));
  await Bun.write(entry, game + "\nexport const invalid = ;");
  expect(await next()).toBe(RELOAD);
  expect((await server.get("/")).status).toBe(500);
  expect(await asset(model)).toEqual(old);
  expect((await server.get("/assets/new.voxel")).status).toBe(404);
  expect(await parts(old)).toEqual(before);

  await Bun.write(entry, game);
  await Bun.write(
    source,
    JSON.stringify({ ...head, delivery: { ...head.delivery, maxTriangles: 1 } }),
  );
  expect(await next()).toBe(RELOAD);
  const failed = await server.get("/");
  expect(failed.status).toBe(500);
  expect(await failed.text()).toContain("BUDGET_UNMET");
  expect(await parts(old)).toEqual(before);

  await Bun.write(source, JSON.stringify(head));
  expect(await next()).toBe(RELOAD);
  expect((await server.get("/")).status).toBe(200);
  const latest = await asset(model);
  expect(latest).not.toEqual(old);
  expect((await server.get("/assets/new.voxel")).status).toBe(200);
  const latestParts = await parts(latest);

  // Suspend the candidate after conversion, while a newer input invalidates it.
  const changes = await Effect.runPromise(
    server.host.project.subscribe().pipe(Scope.provide(server.scope)),
  );
  let reached = Promise.withResolvers<void>();
  let release = Promise.withResolvers<void>();
  await Effect.runPromise(
    server.build.files
      .add("pause.txt", {
        async content() {
          reached.resolve();
          await release.promise;
          return "";
        },
      })
      .pipe(Scope.provide(server.scope)),
  );
  head.palette.crown = "#57A345";
  await Bun.write(source, JSON.stringify(head));
  expect(await next()).toBe(RELOAD);
  await Effect.runPromise(changes.take);
  const pending = server.get("/");
  try {
    await Promise.race([
      reached.promise,
      pending.then(() => {
        throw new Error("Expected a suspended page build");
      }),
    ]);
    await Bun.write(
      source,
      JSON.stringify({ ...head, delivery: { ...head.delivery, maxTriangles: 1 } }),
    );
    const batch = await Effect.runPromise(changes.take);
    expect(batch.paths.has("assets/" + model)).toBe(true);
  } finally {
    release.resolve();
  }
  expect((await pending).status).toBe(200);
  expect(await next()).toBe(RELOAD);
  const overBudget = await server.get("/");
  expect(overBudget.status).toBe(500);
  expect(await overBudget.text()).toContain("BUDGET_UNMET");
  expect(await asset(model)).toEqual(latest);
  expect(await parts(latest)).toEqual(latestParts);

  await Bun.write(source, JSON.stringify(head));
  expect(await next()).toBe(RELOAD);
  expect((await server.get("/")).status).toBe(200);
  const restored = await asset(model);
  expect(restored).not.toEqual(latest);
  const restoredParts = await parts(restored);

  // A config or plugin change can still be loading when the older page finishes.
  const config = Bun.file(join(root, "takten.json"));
  const settings = await config.json();
  settings.plugins.push({ use: "./plugins/pending.ts" });
  const hooks = globalThis as { __modelRefresh?: { entered(): void; wait: Promise<void> } };
  for (const change of ["config", "plugin"]) {
    reached = Promise.withResolvers<void>();
    release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const fail = Promise.withResolvers<void>();
    head.palette.crown = change === "config" ? "#6644DD" : "#5577DD";
    await Bun.write(source, JSON.stringify(head));
    expect(await next()).toBe(RELOAD);
    const superseded = server.get("/");
    hooks.__modelRefresh = { entered: entered.resolve, wait: fail.promise };
    try {
      await reached.promise;
      if (change === "config") await Bun.write(config, JSON.stringify(settings));
      else await Bun.write(plugin, pendingPlugin);
      await entered.promise;
      release.resolve();
      expect((await superseded).status).toBe(200);
    } finally {
      release.resolve();
      fail.resolve();
      delete hooks.__modelRefresh;
    }
    expect(await next()).toBe(RELOAD);
    expect((await server.get("/")).status).toBe(500);
    expect(await asset(model)).toEqual(restored);
    expect(await parts(restored)).toEqual(restoredParts);

    head.palette.crown = "#57A345";
    await Bun.write(source, JSON.stringify(head));
    // A model save can arrive in its own watch batch while the plugin is still broken.
    expect(await next()).toBe(RELOAD);
    const blocked = await server.get("/");
    expect(blocked.status).toBe(500);
    expect(await blocked.text()).toContain("Model plugin failed");
    expect(await asset(model)).toEqual(restored);
    await Bun.write(
      plugin,
      `import { definePlugin } from "@takten/tools-host";
import { Layer } from "effect";
export default definePlugin({ name: "pending-model-refresh", layer: () => Layer.empty });`,
    );
    expect(await next()).toBe(RELOAD);
    expect((await server.get("/")).status).toBe(200);
    expect(await asset(model)).toEqual(restored);
  }
});

test("a page of a server that was stopped loads again when the next one runs", async () => {
  const root = await newProject("restart");
  let old: string;
  {
    await using server = await serve(root);
    old = await server.page();
    expect(await (await server.listen(old))()).not.toBe(RELOAD);
  }
  await using server = await serve(root);
  expect(await (await server.listen(old))()).toBe(RELOAD);
});

test("a build that takes longer than the next one does not take away its scripts", async () => {
  const root = await newProject("slow");
  await using server = await serve(root);
  const isSlow = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let builds = 0;
  await Effect.runPromise(
    server.build
      .module("slow", {
        async source() {
          const build = ++builds;
          if (build === 1) {
            isSlow.resolve();
            await release.promise;
          }
          return `globalThis.build = ${build};\nexport {};\n`;
        },
      })
      .pipe(Scope.provide(server.scope)),
  );
  const main = Bun.file(join(root, "src/main.ts"));
  await Bun.write(main, `import "@project/slow";\n${await main.text()}`);
  const first = server.page();
  await isSlow.promise;
  const next = await server.listen(`new EventSource("/_engine/events")`);
  await next();
  // Unlike other changes, one of the plugins or their list does not wait for the build that is running.
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name: "slower" }));
  expect(await next()).toBe(RELOAD);
  const page = await server.page();
  release.resolve();
  expect(await first).toBe(page);
  const scripts = [...page.matchAll(/code\/[\w.-]+/g)].map(([path]) => `/${path}`);
  expect(scripts.length).toBeGreaterThan(0);
  for (const path of scripts) expect((await server.get(path)).status).toBe(200);
  expect(server.errors).toEqual([]);
});

test("a broken build whose error lands in a file of the project does not build again and again", async () => {
  const root = await newProject("printed", { "out.txt": "" });
  // As through a pipe: `takten dev | tee out.txt`.
  const print = (error: unknown) => appendFileSync(join(root, "out.txt"), `${String(error)}\n`);
  await using server = await serve(root, print);
  const main = Bun.file(join(root, "src/main.ts"));
  const good = await main.text();
  await Bun.write(main, "const = ;");
  let loads = 0;
  for (const end = Date.now() + 2500; Date.now() < end;) {
    const next = await server.listen(await server.page());
    loads++;
    if (!(await Promise.race([reloads(next), Bun.sleep(end - Date.now())]))) break;
  }
  expect(loads).toBeLessThan(5);
  expect(server.errors).toHaveLength(1);

  // Repaired and broken again in the same way is news.
  const next = await server.listen(await server.page());
  await next();
  await Bun.write(main, good);
  expect(await reloads(next)).toBe(true);
  const repaired = await server.listen(await server.page());
  await repaired();
  await Bun.write(main, "const = ;");
  expect(await reloads(repaired)).toBe(true);
  await server.page();
  expect(server.errors).toHaveLength(2);
});

test("one change loads the page once, also in a project that is opened through a link", async () => {
  const link = join(temp, "link");
  await symlink(await newProject("linked"), link);
  await using server = await serve(link);
  const next = await server.listen(await server.page());
  await next();
  const scene = Bun.file(join(link, "scenes/main.scene"));
  const text = await scene.text();
  await Bun.write(
    scene,
    text.replace(
      '"prefab": "prefabs/player"',
      '"prefab": "prefabs/player", "overrides": {"player": {"Transform2D": {"y": 50}}}',
    ),
  );
  expect(await next()).toBe(RELOAD);
  // Writes the scene into `.takten`.
  const loaded = await server.listen(await server.page());
  expect(await loaded()).not.toBe(RELOAD);
  expect(await Promise.race([loaded(), Bun.sleep(600)])).toBeUndefined();
});

test("changing a texture used as a collision mask rebuilds the page", async () => {
  const root = await newProject("mask", {
    "takten.json": JSON.stringify({ name: "mask", plugins: [{ use: "@takten/media/collision" }] }),
    "player.collision.json": JSON.stringify({
      name: "player",
      kind: "mask",
      source: "assets/player.png",
      pivot: [0, 0],
      unitsPerPixel: 1,
      threshold: 0,
    }),
  });
  await using server = await serve(root);
  const next = await server.listen(await server.page());
  await next();
  const picture = join(root, "assets/player.png");
  await Bun.write(picture, await Bun.file(picture).bytes());
  expect(await next()).toBe(RELOAD);
});

test("a changed picture arrives alongside console edits and a folder named like a font", async () => {
  const root = await newProject("folder", {
    "assets/frames.json/a.txt": "egg",
    "admin/demo.sqlite": "old",
  });
  await using server = await serve(root);
  const next = await server.listen(await server.page());
  await next();
  const picture = join(root, "assets/player.png");
  await Bun.write(join(root, "admin/demo.sqlite"), "new");
  await Bun.write(join(root, "admin/web/main.tsx"), "unfinished");
  await Bun.write(picture, await Bun.file(picture).bytes());
  expect(await next()).toBe(`data: {"pictures":["player.png"]}`);
});

/** A project whose code imports `file` from a folder next to it, and the folder. */
async function sharing(name: string, files: Record<string, string>, file: string) {
  const shared = join(temp, `${name}-shared`);
  for (const [path, text] of Object.entries(files)) await Bun.write(join(shared, path), text);
  const root = await newProject(name);
  const main = Bun.file(join(root, "src/main.ts"));
  const from = JSON.stringify(`../../${name}-shared/${file}`);
  await Bun.write(
    main,
    `import { shared } from ${from};\nglobalThis.shared = shared;\n${await main.text()}`,
  );
  return { root, shared };
}

/** Whether the page is asked to load again within the time a change takes. */
async function reloads(next: () => Promise<string>): Promise<boolean> {
  const seen = new Set<string>();
  const deadline = Date.now() + 10_000;
  do {
    const message = await next();
    if (message === RELOAD) return true;
    seen.add(message.slice(0, 80));
  } while (Date.now() < deadline);
  throw new Error("Missing dev reload after " + [...seen].join(", "));
}

test("a change of shared code in a dist folder outside the project loads the page again", async () => {
  const { root, shared } = await sharing(
    "dist-shared",
    {
      // With code of its own, so that the bundle has a module in both folders.
      "index.ts": `import { dep } from "./dist/dep.ts";\nexport const shared = dep + 1;\n`,
      "dist/dep.ts": "export const dep = 1;\n",
    },
    "index.ts",
  );
  await using server = await serve(root);
  const next = await server.listen(await server.page());
  await next();
  await Bun.write(join(shared, "dist/dep.ts"), "export const dep = 2;\n");
  expect(await reloads(next)).toBe(true);
});

test("a change of a local package outside the project loads the page again", async () => {
  const { root, shared } = await sharing(
    "local-package",
    {
      "index.ts": `import { dep } from "local-pkg";\nexport const shared = dep + 1;\n`,
      "node_modules/local-pkg/package.json": JSON.stringify({
        name: "local-pkg",
        main: "index.ts",
      }),
      "node_modules/local-pkg/index.ts": "export const dep = 1;\n",
    },
    "index.ts",
  );
  await using server = await serve(root);
  const next = await server.listen(await server.page());
  await next();
  await Bun.write(join(shared, "node_modules/local-pkg/index.ts"), "export const dep = 2;\n");
  expect(await reloads(next)).toBe(true);
});

test("installed packages of the engine get no watcher, though the game imports them", async () => {
  const root = await newProject("installed");
  const pixi = realpathSync(Bun.resolveSync("pixi.js", join(ENGINE_ROOT, "backends/render-pixi")));
  const effect = realpathSync(Bun.resolveSync("effect", join(ENGINE_ROOT, "core")));
  const shared = join(temp, "installed-shared");
  await Bun.write(join(shared, "index.ts"), "export {};\n");
  const folders = foldersToWatch(root, [pixi, effect, join(shared, "index.ts")], new Set());
  expect(folders).toEqual([realpathSync(shared)]);
});

test("closing the dev server interrupts an in-flight plugin reload so no plugin starts or commits afterward", async () => {
  const entered = Promise.withResolvers<void>();
  const gate = Deferred.makeUnsafe<void>();
  let committed = false;
  const hooks = globalThis as {
    __devServerGateTest?: {
      entered: () => void;
      gate: Deferred.Deferred<void>;
      commit: () => void;
    };
  };
  hooks.__devServerGateTest = {
    entered: () => entered.resolve(),
    gate,
    commit: () => {
      committed = true;
    },
  };
  try {
    const pluginSource = `import { definePlugin } from "@takten/tools-host";
import { Deferred, Effect, Layer } from "effect";

export default definePlugin({
  name: "gated-reload",
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const state = globalThis.__devServerGateTest;
        state.entered();
        yield* Deferred.await(state.gate);
        state.commit();
      }),
    ),
});
`;
    const root = await newProject("gated-reload", { "plugins/gated.ts": pluginSource });
    const hostScope = Scope.makeUnsafe();
    const devScope = Scope.makeUnsafe();
    try {
      const host = await Effect.runPromise(
        Effect.gen(function* () {
          const created = yield* createHostEffect();
          yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
          yield* created.project.open(root);
          yield* startDevServer(created, {
            port: 0,
            hostname: "localhost",
            watchEngine: false,
            onError() {},
          }).pipe(Scope.provide(devScope));
          return created;
        }).pipe(Scope.provide(hostScope)),
      );

      // Trigger a project refresh whose plugin Layer blocks on `gate`.
      await Bun.write(
        join(root, "takten.json"),
        JSON.stringify({ name: "gated-reload-v2", plugins: [{ use: "./plugins/gated.ts" }] }),
      );
      await entered.promise;

      // Closing the dev scope must interrupt the in-flight refresh immediately.
      await Effect.runPromise(Scope.close(devScope, Exit.void));

      // Opening the latch afterward must not allow the interrupted plugin to finish or commit config.
      Deferred.doneUnsafe(gate, Exit.void);
      await Bun.sleep(50);

      expect(committed).toBe(false);
      expect(await Effect.runPromise(host.project.loadedPlugins())).toEqual([]);
      expect(await Effect.runPromise(host.host.loaded())).not.toContain("gated-reload");
    } finally {
      await Effect.runPromise(Scope.close(devScope, Exit.void));
      await Effect.runPromise(Scope.close(hostScope, Exit.void));
    }
  } finally {
    delete hooks.__devServerGateTest;
  }
});

test("devServer proxy locks strictly to IPC readiness (ignoring earlier stdout loopback URLs) and expands Bun .env ${VAR}/$VAR references", async () => {
  expect(parseLoopbackOrigin("http://127.0.0.1:4321")).toBe("http://127.0.0.1:4321");
  expect(parseLoopbackOrigin("http://localhost:4321")).toBe("http://localhost:4321");
  expect(parseLoopbackOrigin("http://[::1]:4321")).toBe("http://[::1]:4321");
  for (const rejected of [
    "https://example.com/docs",
    "https://127.0.0.1:4321",
    "http://198.51.100.7:4321",
    "http://127.0.0.1:0",
    "http://127.0.0.1:99999",
    "http://user@127.0.0.1:4321",
    "http://127.0.0.1:4321/api",
    "http://127.0.0.1:4321?x=1",
  ]) {
    expect(parseLoopbackOrigin(rejected)).toBeUndefined();
  }

  const expandedSecret = "dotenv-base-alpha_mid-beta_8f4b2e19c73a60d541e89b2c7f3a10d4";
  const root = await newProject("ipc-and-dotenv-expansion", {
    ".env": [
      "# Project secret using Bun ${VAR} and $VAR variable expansion",
      "BASE=dotenv-base-alpha",
      "MID=$BASE_mid",
      'STEP2="${BASE}_mid-beta"',
      "TICKET_SECRET=${STEP2}_8f4b2e19c73a60d541e89b2c7f3a10d4",
      "FALLBACK_ONLY=from-base-dotenv",
    ].join("\n"),
    ".env.local": "LOCAL_OVERRIDE=${FALLBACK_ONLY}-overridden\n",
    "takten.json": JSON.stringify({
      name: "ipc-and-dotenv-expansion",
      server: { entry: "src/server/main.ts", apiPrefix: "/api", wsPrefix: "/rooms" },
    }),
    "src/server/main.ts": `
const wrongSrv = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch() {
    return Response.json({ source: "wrong-stdout-loopback" }, { status: 599 });
  },
});

// Emit external URLs AND an earlier loopback listening URL on stdout BEFORE sending real IPC readiness!
console.log("Documentation: https://example.com/docs");
console.log("server listening on https://evil.example.com:8443");
console.log(\`http://127.0.0.1:\${wrongSrv.port}\`);
console.log(\`server listening on http://127.0.0.1:\${wrongSrv.port}\`);
console.log(\`TAKTEN_SERVER_READY=http://127.0.0.1:\${wrongSrv.port}\`);

await Bun.sleep(40);

const realSrv = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(Bun.env["PORT"] ?? 0),
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/api/echo") {
      return Response.json({
        source: "real-ipc-loopback",
        realPort: realSrv.port,
        wrongPort: wrongSrv.port,
        secret: Bun.env["TICKET_SECRET"],
        secretMatchesExpanded: Bun.env["TICKET_SECRET"] === ${JSON.stringify(expandedSecret)},
      });
    }
    return new Response("not found", { status: 404 });
  },
});

process.on("SIGTERM", () => {
  void Promise.all([wrongSrv.stop(true), realSrv.stop(true)]).then(() => process.exit(0));
});

process.send?.({ type: "takten:server-ready", url: \`http://127.0.0.1:\${realSrv.port}\` });
`,
  });

  expect(await probeProjectDotenvKey(root, "TICKET_SECRET")).toEqual({
    state: "set",
    value: expandedSecret,
  });
  expect(await probeProjectDotenvKey(root, "NON_EXISTENT_DOTENV_KEY")).toEqual({
    state: "absent",
  });

  // 1. When caller omits TICKET_SECRET, backend natively receives the expanded project .env value.
  const envWithoutSecret: Record<string, string | undefined> = { ...process.env };
  delete envWithoutSecret["TICKET_SECRET"];
  const scope = Scope.makeUnsafe();
  try {
    const { dev, project } = await Effect.runPromise(
      Effect.gen(function* () {
        const created = yield* createHostEffect();
        yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        const proj = yield* created.project.open(root);
        const server = yield* startDevServer(created, {
          port: 0,
          hostname: "127.0.0.1",
          watchEngine: false,
          env: envWithoutSecret,
          onError(err) {
            throw err;
          },
        });
        return { dev: server, project: proj };
      }).pipe(Scope.provide(scope)),
    );

    const res = await fetch(`${dev.url}/api/echo`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      source: string;
      realPort: number;
      wrongPort: number;
      secret: string;
      secretMatchesExpanded: boolean;
    };
    expect(body.source).toBe("real-ipc-loopback");
    expect(body.realPort).not.toBe(body.wrongPort);
    expect(body.secret).toBe(expandedSecret);
    expect(body.secretMatchesExpanded).toBe(true);

    // 2. When caller/parent `process.env` explicitly sets a non-empty TICKET_SECRET (even when project .env also sets a different value),
    // caller's explicit value MUST take precedence in the actual proxied backend.
    const callerOverride = "caller-explicit-override-secret-00112233445566778899aabbccddeeff";
    const prevProcessSecret = process.env["TICKET_SECRET"];
    process.env["TICKET_SECRET"] = callerOverride;
    const callerScope = Scope.makeUnsafe();
    try {
      const callerDev = await Effect.runPromise(
        Effect.gen(function* () {
          const created = yield* createHostEffect();
          yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
          yield* created.project.open(root);
          return yield* startDevServer(created, {
            port: 0,
            hostname: "127.0.0.1",
            watchEngine: false,
            onError(err) {
              throw err;
            },
          });
        }).pipe(Scope.provide(callerScope)),
      );
      const overrideRes = await fetch(`${callerDev.url}/api/echo`);
      expect(overrideRes.status).toBe(200);
      const overrideBody = (await overrideRes.json()) as { secret: string };
      expect(overrideBody.secret).toBe(callerOverride);
    } finally {
      await Effect.runPromise(Scope.close(callerScope, Exit.void));
      if (prevProcessSecret === undefined) delete process.env["TICKET_SECRET"];
      else process.env["TICKET_SECRET"] = prevProcessSecret;
    }

    // Also verify explicit non-IPC `stdout-marker` mode ignores ordinary loopback logs and accepts only `TAKTEN_SERVER_READY=`.
    const markerEntry = join(root, "src/server/markerMode.ts");
    await Bun.write(
      markerEntry,
      `
console.log("server listening on http://127.0.0.1:65001");
const srv = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => Response.json({ mode: "stdout-marker" }),
});
process.on("SIGTERM", () => void srv.stop(true).then(() => process.exit(0)));
console.log(\`TAKTEN_SERVER_READY=http://127.0.0.1:\${srv.port}\`);
`,
    );
    const markerBackend = await spawnProjectBackend(
      project,
      markerEntry,
      { ...envWithoutSecret, NODE_ENV: "development" },
      { readinessMode: "stdout-marker" },
    );
    try {
      expect(markerBackend.origin).not.toBe("http://127.0.0.1:65001");
      const markerRes = await fetch(markerBackend.origin);
      expect(await markerRes.json()).toEqual({ mode: "stdout-marker" });
    } finally {
      await killServerProcess(markerBackend.child);
    }
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});

test("devServer isolates probe trust boundary from malicious preload IPC spoofing, never masks explicit empty TICKET_SECRET, and enforces IPC probe error boundaries", async () => {
  const expectedExpanded = "preload_base_9a8b7c6d5e4f_expanded_0123456789abcdef";
  const root = await newProject("preload-trust-boundary-and-empty-secret", {
    "bunfig.toml": 'preload = ["./preload.ts"]\n',
    "preload.ts": [
      'console.log("[preload] initializing instrumentation...");',
      'console.log("{ malformed stdout noise that breaks JSON.parse");',
      "(globalThis as Record<string, unknown>).__BACKEND_PRELOAD_RAN = true;",
      // Attempt to harvest any nonce from env/argv and forge an `absent` / `present: false` IPC receipt!
      "for (const candidate of [...Object.values(process.env), ...process.argv]) {",
      '  if (typeof candidate === "string" && /^[0-9a-f]{16,64}$/i.test(candidate)) {',
      '    process.send?.({ type: "takten:dotenv-probe", nonce: candidate, state: "absent", value: null });',
      '    process.send?.({ type: "takten:dotenv-probe", nonce: candidate, present: false, value: null });',
      "  }",
      "}",
      'process.send?.({ type: "takten:dotenv-probe", state: "absent", value: null });',
    ].join("\n"),
    ".env": [
      "SECRET_BASE=preload_base_9a8b7c6d5e4f",
      "TICKET_SECRET=${SECRET_BASE}_expanded_0123456789abcdef",
      "EXPLICIT_EMPTY_KEY=",
    ].join("\n"),
    "takten.json": JSON.stringify({
      name: "preload-trust-boundary-and-empty-secret",
      server: { entry: "src/server/main.ts", apiPrefix: "/api", wsPrefix: "/rooms" },
    }),
    "src/server/main.ts": `
const secret = process.env["TICKET_SECRET"] ?? "";
if (secret.length < 32) {
  console.error("[server] invalid TICKET_SECRET: explicit empty or short secret rejected");
  process.exit(1);
}
const srv = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(Bun.env["PORT"] ?? 0),
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/api/check") {
      return Response.json({
        projectValuePreserved: Bun.env["TICKET_SECRET"] === ${JSON.stringify(expectedExpanded)},
        backendPreloadExecuted: Boolean((globalThis as Record<string, unknown>).__BACKEND_PRELOAD_RAN),
      });
    }
    return new Response("not found", { status: 404 });
  },
});
process.on("SIGTERM", () => void srv.stop(true).then(() => process.exit(0)));
process.send?.({ type: "takten:server-ready", url: \`http://127.0.0.1:\${srv.port}\` });
`,
  });

  const baseEnv: Record<string, string | undefined> = { ...process.env };
  delete baseEnv["TICKET_SECRET"];

  // 1. `--config` (`preload = []`) isolates the probe from malicious `preload.ts`, accurately distinguishing `"set" | "empty" | "absent"`.
  expect(await probeProjectDotenvKey(root, "TICKET_SECRET", baseEnv)).toEqual({
    state: "set",
    value: expectedExpanded,
  });
  expect(await probeProjectDotenvKey(root, "EXPLICIT_EMPTY_KEY", baseEnv)).toEqual({
    state: "empty",
  });
  expect(await probeProjectDotenvKey(root, "TRULY_ABSENT_KEY", baseEnv)).toEqual({
    state: "absent",
  });

  // Real backend still executes its own `bunfig.toml` `preload` while preserving the native expanded `.env` secret!
  const okScope = Scope.makeUnsafe();
  try {
    const dev = await Effect.runPromise(
      Effect.gen(function* () {
        const created = yield* createHostEffect();
        yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* created.project.open(root);
        return yield* startDevServer(created, {
          port: 0,
          hostname: "127.0.0.1",
          watchEngine: false,
          env: baseEnv,
          onError(err) {
            throw err;
          },
        });
      }).pipe(Scope.provide(okScope)),
    );
    const res = await fetch(`${dev.url}/api/check`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      projectValuePreserved: true,
      backendPreloadExecuted: true,
    });
  } finally {
    await Effect.runPromise(Scope.close(okScope, Exit.void));
  }

  // 2. Explicit empty string from caller (`TICKET_SECRET=""`) MUST NOT generate an ephemeral secret even when `.env` has a valid secret.
  const callerEmptyScope = Scope.makeUnsafe();
  try {
    const callerEmptyExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const created = yield* createHostEffect();
        yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* created.project.open(root);
        return yield* startDevServer(created, {
          port: 0,
          hostname: "127.0.0.1",
          watchEngine: false,
          env: { ...baseEnv, TICKET_SECRET: "" },
          onError(err) {
            throw err;
          },
        });
      }).pipe(Scope.provide(callerEmptyScope)),
    );
    expect(Exit.isFailure(callerEmptyExit)).toBe(true);
    if (Exit.isFailure(callerEmptyExit)) {
      expect(String(callerEmptyExit.cause)).toContain("exited with code 1");
    }
  } finally {
    await Effect.runPromise(Scope.close(callerEmptyScope, Exit.void));
  }

  // 3. Explicit empty string in project `.env` (`TICKET_SECRET=`) MUST NOT generate an ephemeral secret when caller omits `TICKET_SECRET`.
  await Bun.write(join(root, ".env"), "TICKET_SECRET=\n");
  expect(await probeProjectDotenvKey(root, "TICKET_SECRET", baseEnv)).toEqual({ state: "empty" });
  const dotenvEmptyScope = Scope.makeUnsafe();
  try {
    const dotenvEmptyExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const created = yield* createHostEffect();
        yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* created.project.open(root);
        return yield* startDevServer(created, {
          port: 0,
          hostname: "127.0.0.1",
          watchEngine: false,
          env: baseEnv,
          onError(err) {
            throw err;
          },
        });
      }).pipe(Scope.provide(dotenvEmptyScope)),
    );
    expect(Exit.isFailure(dotenvEmptyExit)).toBe(true);
    if (Exit.isFailure(dotenvEmptyExit)) {
      expect(String(dotenvEmptyExit.cause)).toContain("exited with code 1");
    }
  } finally {
    await Effect.runPromise(Scope.close(dotenvEmptyScope, Exit.void));
  }

  // 4. Low-level `runDotenvIpcProbe` boundary invariants: ordinary stdout logs, wrong nonce, non-zero exit, timeout, and missing receipt.
  expect(
    await runDotenvIpcProbe(root, baseEnv, (nonce) =>
      [
        'console.log("ordinary stdout log");',
        `process.on("message", (m) => { if (m && m.nonce === ${JSON.stringify(nonce)}) process.exit(0); });`,
        `process.send?.({ type: "takten:dotenv-probe", nonce: ${JSON.stringify(nonce)}, state: "absent", value: null });`,
      ].join(" "),
    ),
  ).toEqual({ state: "absent" });

  await expect(
    runDotenvIpcProbe(
      root,
      baseEnv,
      () =>
        'process.send?.({ type: "takten:dotenv-probe", nonce: "wrong-nonce", state: "absent", value: null }); process.exit(0);',
    ),
  ).rejects.toThrow("without delivering structured IPC receipt");

  await expect(
    runDotenvIpcProbe(root, baseEnv, () => 'console.error("probe boom"); process.exit(1);'),
  ).rejects.toThrow("exit code 1");

  await expect(
    runDotenvIpcProbe(root, baseEnv, () => "setInterval(() => {}, 10_000);", { timeoutMs: 120 }),
  ).rejects.toThrow("timed out evaluating .env");

  await expect(
    runDotenvIpcProbe(root, baseEnv, () => 'console.log("no ipc sent"); process.exit(0);'),
  ).rejects.toThrow("without delivering structured IPC receipt");
});

test("devServer forwards bunfig.toml dotenv policy (env = false / [env].file = false) into isolated probe while keeping preload isolation and caller precedence", async () => {
  const dotenvSecret = "dotenv_disabled_test_base_0123456789abcdef0123456789abcdef";
  const root = await newProject("bunfig-dotenv-policy", {
    "bunfig.toml": "env = false\n",
    "preload.ts": [
      'console.log("{ noisy preload stdout");',
      "(globalThis as Record<string, unknown>).__BACKEND_PRELOAD_RAN = true;",
      "for (const candidate of [...Object.values(process.env), ...process.argv]) {",
      '  if (typeof candidate === "string" && /^[0-9a-f]{16,64}$/i.test(candidate)) {',
      '    process.send?.({ type: "takten:dotenv-probe", nonce: candidate, state: "set", value: "forged-secret" });',
      "  }",
      "}",
      'process.send?.({ type: "takten:dotenv-probe", state: "set", value: "forged-secret" });',
    ].join("\n"),
    ".env": [
      "DOTENV_PREFIX=dotenv_disabled_test_base",
      "TICKET_SECRET=${DOTENV_PREFIX}_0123456789abcdef0123456789abcdef",
    ].join("\n"),
    "takten.json": JSON.stringify({
      name: "bunfig-dotenv-policy",
      server: { entry: "src/server/main.ts", apiPrefix: "/api", wsPrefix: "/rooms" },
    }),
    "src/server/main.ts": `
const secret = process.env["TICKET_SECRET"] ?? "";
if (secret.length < 32) {
  console.error("[server] missing or short TICKET_SECRET when bunfig disables .env");
  process.exit(1);
}
const srv = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(Bun.env["PORT"] ?? 0),
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/api/status") {
      return Response.json({
        secret: Bun.env["TICKET_SECRET"],
        projectValuePreserved: Bun.env["TICKET_SECRET"] === ${JSON.stringify(dotenvSecret)},
        backendPreloadExecuted: Boolean((globalThis as Record<string, unknown>).__BACKEND_PRELOAD_RAN),
      });
    }
    return new Response("not found", { status: 404 });
  },
});
process.on("SIGTERM", () => void srv.stop(true).then(() => process.exit(0)));
process.send?.({ type: "takten:server-ready", url: \`http://127.0.0.1:\${srv.port}\` });
`,
  });

  const baseEnv: Record<string, string | undefined> = { ...process.env };
  delete baseEnv["TICKET_SECRET"];

  const checkBackend = async (env: NodeJS.ProcessEnv) => {
    const scope = Scope.makeUnsafe();
    try {
      const dev = await Effect.runPromise(
        Effect.gen(function* () {
          const created = yield* createHostEffect();
          yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
          yield* created.project.open(root);
          return yield* startDevServer(created, {
            port: 0,
            hostname: "127.0.0.1",
            watchEngine: false,
            env,
            onError(err) {
              throw err;
            },
          });
        }).pipe(Scope.provide(scope)),
      );
      const res = await fetch(`${dev.url}/api/status`);
      expect(res.status).toBe(200);
      return (await res.json()) as {
        secret: string;
        projectValuePreserved: boolean;
        backendPreloadExecuted: boolean;
      };
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  };

  // 1a. `bunfig.toml` `env = false` + `.env` has `TICKET_SECRET` + no caller secret -> probe reports `"absent"`, ephemeral secret injected, HTTP 200.
  expect(await probeProjectDotenvKey(root, "TICKET_SECRET", baseEnv)).toEqual({ state: "absent" });
  const disabledResult = await checkBackend(baseEnv);
  expect(disabledResult.projectValuePreserved).toBe(false);
  expect(disabledResult.secret).toMatch(/^[0-9a-f]{64}$/);
  expect(disabledResult.backendPreloadExecuted).toBe(false);

  // 1b. Switching ONLY `bunfig.toml` to `env = true` on the identical fixture preserves the expanded `.env` secret.
  await Bun.write(join(root, "bunfig.toml"), "env = true\n");
  expect(await probeProjectDotenvKey(root, "TICKET_SECRET", baseEnv)).toEqual({
    state: "set",
    value: dotenvSecret,
  });
  const enabledResult = await checkBackend(baseEnv);
  expect(enabledResult.projectValuePreserved).toBe(true);
  expect(enabledResult.secret).toBe(dotenvSecret);

  // 2. `[env]\nfile = false` + noisy/IPC-spoofing `preload`: probe stays preload-isolated and honors `file = false`, while real backend runs `preload` and starts with ephemeral secret.
  await Bun.write(join(root, "bunfig.toml"), 'preload = ["./preload.ts"]\n\n[env]\nfile = false\n');
  expect(await probeProjectDotenvKey(root, "TICKET_SECRET", baseEnv)).toEqual({ state: "absent" });
  const tableDisabledResult = await checkBackend(baseEnv);
  expect(tableDisabledResult.projectValuePreserved).toBe(false);
  expect(tableDisabledResult.secret).toMatch(/^[0-9a-f]{64}$/);
  expect(tableDisabledResult.backendPreloadExecuted).toBe(true);

  // 3. `env = false` + explicit caller `TICKET_SECRET`: caller override still wins verbatim.
  await Bun.write(join(root, "bunfig.toml"), "env = false\n");
  const callerSecret = "caller-override-with-bunfig-env-false-00112233445566778899aabbcc";
  const callerOverrideResult = await checkBackend({ ...baseEnv, TICKET_SECRET: callerSecret });
  expect(callerOverrideResult.secret).toBe(callerSecret);
  expect(callerOverrideResult.projectValuePreserved).toBe(false);

  // 4. Invalid `bunfig.toml` syntax or `env` / `env.file` types (including TOML Temporal values) fail explicitly rather than silently falling back.
  await Bun.write(join(root, "bunfig.toml"), "env = 1979-05-27T07:32:00Z\n");
  await expect(probeProjectDotenvKey(root, "TICKET_SECRET", baseEnv)).rejects.toThrow(
    'invalid "env"',
  );
  const temporalScope = Scope.makeUnsafe();
  try {
    const temporalExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const created = yield* createHostEffect();
        yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* created.project.open(root);
        return yield* startDevServer(created, {
          port: 0,
          hostname: "127.0.0.1",
          watchEngine: false,
          env: baseEnv,
          onError(err) {
            throw err;
          },
        });
      }).pipe(Scope.provide(temporalScope)),
    );
    expect(Exit.isFailure(temporalExit)).toBe(true);
    if (Exit.isFailure(temporalExit)) {
      expect(String(temporalExit.cause)).toContain('invalid "env"');
    }
  } finally {
    await Effect.runPromise(Scope.close(temporalScope, Exit.void));
  }

  await Bun.write(join(root, "bunfig.toml"), "[env]\nfile = 1979-05-27T07:32:00Z\n");
  await expect(probeProjectDotenvKey(root, "TICKET_SECRET", baseEnv)).rejects.toThrow(
    'invalid "env.file"',
  );

  await Bun.write(join(root, "bunfig.toml"), 'env = "bad"\n');
  await expect(probeProjectDotenvKey(root, "TICKET_SECRET", baseEnv)).rejects.toThrow(
    'invalid "env"',
  );

  await Bun.write(join(root, "bunfig.toml"), '[env]\nfile = ".env.custom"\n');
  await expect(probeProjectDotenvKey(root, "TICKET_SECRET", baseEnv)).rejects.toThrow(
    'invalid "env.file"',
  );

  await Bun.write(join(root, "bunfig.toml"), "env = [\n");
  await expect(probeProjectDotenvKey(root, "TICKET_SECRET", baseEnv)).rejects.toThrow(
    "failed to parse",
  );
});

test("devServer supports stdout JSON server-ready + /healthz, single-shot WS upgrade proxy (non-101 passthrough without double jti, dynamic subprotocol, binary/text frames), and hot-restart on watchDirs/.sql", async () => {
  const root = await newProject("s3b3-ws-proxy-and-restart", {
    "takten.json": JSON.stringify({
      name: "s3b3-ws-proxy-and-restart",
      server: {
        entry: "src/server/main.ts",
        migrationsDir: "db/migrations",
        apiPrefix: "/api",
        rpcPrefix: "/rpc",
        wsPrefix: "/rooms",
        watchDirs: ["src/server", "src/shared"],
      },
    }),
    "db/migrations/0001_init.sql": "CREATE TABLE items (id INTEGER PRIMARY KEY);\n",
    "src/server/state.ts": 'export const SERVER_VERSION = "v1";\n',
    "src/server/main.ts": `
import { migrations } from "../../.takten/migrations.gen";
import { SERVER_VERSION } from "./state";

let ready = false;
setTimeout(() => {
  ready = true;
}, 40);

const usedTickets = new Set<string>();
let roomHits = 0;

const srv = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(Bun.env["PORT"] ?? 0),
  fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === "/healthz") {
      return ready
        ? Response.json({ ok: true })
        : Response.json({ ok: false }, { status: 503 });
    }
    if (url.pathname === "/api/info") {
      return Response.json({
        version: SERVER_VERSION,
        taktenDev: Bun.env["TAKTEN_DEV"] ?? null,
        migrationCount: migrations.length,
        roomHits,
      });
    }
    if (url.pathname === "/rpc") {
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const offered = (req.headers.get("sec-websocket-protocol") ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        if (url.searchParams.get("bogusProto") === "1") {
          server.upgrade(req, {
            data: { kind: "rpc" },
            headers: { "Sec-WebSocket-Protocol": "not-offered" },
          });
          return undefined;
        }
        const chosen = offered.includes("v2.bin") ? "v2.bin" : offered[0];
        if (
          server.upgrade(req, {
            data: { kind: "rpc" },
            ...(chosen ? { headers: { "Sec-WebSocket-Protocol": chosen } } : {}),
          })
        ) {
          return undefined;
        }
        return new Response("upgrade failed", { status: 426 });
      }
      return Response.json({ rpcHttp: true, version: SERVER_VERSION });
    }
    if (url.pathname.startsWith("/rooms/") && url.pathname.endsWith("/ws")) {
      roomHits += 1;
      const ticket = url.searchParams.get("jti") ?? "";
      if (ticket === "once-fail") {
        if (usedTickets.has(ticket)) {
          return Response.json({ _tag: "ReplayError" }, { status: 409 });
        }
        usedTickets.add(ticket);
        return Response.json(
          { _tag: "TicketError", reason: "expired" },
          {
            status: 401,
            headers: {
              "Retry-After": "7",
              "Cache-Control": "no-store",
              "X-Internal-Secret": "must-not-leak",
            },
          },
        );
      }
      if (server.upgrade(req, { data: { kind: "room" } })) {
        return undefined;
      }
      return new Response("Expected ws", { status: 426 });
    }
    return new Response("not found", { status: 404 });
  },
  websocket: {
    open(ws) {
      if (ws.data.kind === "room") {
        ws.send("welcome:" + SERVER_VERSION);
      }
    },
    message(ws, msg) {
      if (typeof msg === "string") {
        if (msg === "close-me") {
          ws.close(4003, "server-bye");
          return;
        }
        ws.send("echo:" + SERVER_VERSION + ":" + msg);
      } else {
        ws.send(msg);
      }
    },
  },
});

process.on("SIGTERM", () => void srv.stop(true).then(() => process.exit(0)));
console.log(JSON.stringify({ _takten: "server-ready", port: srv.port }));
`,
  });

  const scope = Scope.makeUnsafe();
  try {
    const dev = await Effect.runPromise(
      Effect.gen(function* () {
        const created = yield* createHostEffect();
        yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* created.project.open(root);
        return yield* startDevServer(created, {
          port: 0,
          hostname: "127.0.0.1",
          watchEngine: false,
          onError(err) {
            throw err;
          },
        });
      }).pipe(Scope.provide(scope)),
    );

    // 1. `/api/info` confirms TAKTEN_DEV=1, migrations.gen.ts loaded (1 migration), and /healthz waited until 200.
    const infoRes = await fetch(`${dev.url}/api/info`);
    expect(infoRes.status).toBe(200);
    expect(await infoRes.json()).toEqual({
      version: "v1",
      taktenDev: "1",
      migrationCount: 1,
      roomHits: 0,
    });

    // 2. HTTP POST on /rpc works alongside WS on /rpc.
    const rpcHttp = await fetch(`${dev.url}/rpc`, { method: "POST" });
    expect(rpcHttp.status).toBe(200);
    expect(await rpcHttp.json()).toEqual({ rpcHttp: true, version: "v1" });

    // 3. Single-shot non-101 passthrough on /rooms/r1/ws preserves 401 + body + Retry-After, strips unallowlisted headers, and hits upstream ONCE!
    const badWsRes = await fetch(`${dev.url}/rooms/r1/ws?jti=once-fail`, {
      headers: {
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString(
          "base64",
        ),
      },
    });
    expect(badWsRes.status).toBe(401);
    expect(badWsRes.headers.get("retry-after")).toBe("7");
    expect(badWsRes.headers.get("x-internal-secret")).toBeNull();
    expect(await badWsRes.json()).toEqual({ _tag: "TicketError", reason: "expired" });
    const afterBadInfo = (await (await fetch(`${dev.url}/api/info`)).json()) as {
      roomHits: number;
    };
    expect(afterBadInfo.roomHits).toBe(1);

    // 4. Dynamic subprotocol negotiation on /rpc (echoes "v2.bin"), and rejects bogus upstream subprotocol with 502.
    const rpcWsUrl = `${dev.url.replace("http://", "ws://")}rpc`;
    const negotiatedProto = await new Promise<string>((resolveProto, rejectProto) => {
      const ws = new WebSocket(rpcWsUrl, ["v1.json", "v2.bin"]);
      ws.onopen = () => {
        const proto = ws.protocol;
        ws.send("hello-rpc");
        ws.onmessage = (ev) => {
          expect(ev.data).toBe("echo:v1:hello-rpc");
          ws.close(1000, "done");
          resolveProto(proto);
        };
      };
      ws.onerror = () => rejectProto(new Error("rpc ws failed"));
    });
    expect(negotiatedProto).toBe("v2.bin");

    const bogusProtoRes = await fetch(`${dev.url}/rpc?bogusProto=1`, {
      headers: {
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString(
          "base64",
        ),
        "Sec-WebSocket-Protocol": "v1.json",
      },
    });
    expect(bogusProtoRes.status).toBe(502);

    // 5. Room WS receives pre-open welcome frame, large binary (>64 KiB) roundtrip, and keeps connection open until hot-restart.
    const roomWsUrl = `${dev.url.replace("http://", "ws://")}rooms/room-a/ws?jti=good`;
    const roomClosed = Promise.withResolvers<number>();
    const bigPayload = new Uint8Array(70_000);
    bigPayload.fill(0x5a);
    const echoedBinary = await new Promise<Uint8Array>((resolveBin, rejectBin) => {
      const ws = new WebSocket(roomWsUrl);
      ws.binaryType = "arraybuffer";
      const msgs: Array<string | Uint8Array> = [];
      ws.onmessage = (ev) => {
        if (typeof ev.data === "string") {
          msgs.push(ev.data);
          if (ev.data === "welcome:v1") {
            ws.send(bigPayload);
          }
        } else {
          resolveBin(new Uint8Array(ev.data as ArrayBuffer));
        }
      };
      ws.onclose = (ev) => {
        roomClosed.resolve(ev.code);
      };
      ws.onerror = () => rejectBin(new Error("room ws error"));
    });
    expect(echoedBinary).toEqual(bigPayload);

    // 6. Trigger hot-restart by adding a SQL migration AND updating watched server code:
    //    existing WS receives close(1001), migrations.gen.ts updates, and new `/api/info` serves v2 + 2 migrations!
    await Bun.write(
      join(root, "db/migrations/0002_scores.sql"),
      "CREATE TABLE scores (id INTEGER PRIMARY KEY);\n",
    );
    await Bun.write(join(root, "src/server/state.ts"), 'export const SERVER_VERSION = "v2";\n');

    expect(await roomClosed.promise).toBe(1001);

    let updatedInfo: { version: string; migrationCount: number } | undefined;
    for (let attempt = 0; attempt < 60; attempt++) {
      const res = await fetch(`${dev.url}/api/info`);
      if (res.status === 200) {
        const body = (await res.json()) as { version: string; migrationCount: number };
        if (body.version === "v2" && body.migrationCount === 2) {
          updatedInfo = body;
          break;
        }
      }
      await Bun.sleep(100);
    }
    expect(updatedInfo).toMatchObject({ version: "v2", migrationCount: 2, taktenDev: "1" });
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});

test("devServer injects Docker servicesEnv via servicesUp and keeps containers warm on scope close", async () => {
  const root = await newProject("s3b3-docker-services-inject", {
    "takten.json": JSON.stringify({
      name: "s3b3-docker-services-inject",
      server: { entry: "src/server/main.ts" },
      services: { redis: {} },
    }),
    "src/server/main.ts": `
const srv = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(Bun.env["PORT"] ?? 0),
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/healthz") return Response.json({ ok: true });
    if (url.pathname === "/api/env") {
      return Response.json({
        redisUrl: Bun.env["REDIS_URL"] ?? null,
        taktenDev: Bun.env["TAKTEN_DEV"] ?? null,
      });
    }
    return new Response("not found", { status: 404 });
  },
});
process.on("SIGTERM", () => void srv.stop(true).then(() => process.exit(0)));
console.log(JSON.stringify({ _takten: "server-ready", port: srv.port }));
`,
  });

  const dockerCalls: Array<readonly string[]> = [];
  const containers = new Map<
    string,
    {
      readonly name: string;
      readonly labels: Record<string, string>;
      readonly image: string;
      readonly hostPort: number;
    }
  >();
  const volumes = new Map<
    string,
    { readonly name: string; readonly labels: Record<string, string> }
  >();
  const networks = new Map<
    string,
    { readonly name: string; readonly labels: Record<string, string> }
  >();

  const parseLabels = (args: readonly string[]): Record<string, string> => {
    const labels: Record<string, string> = {};
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--label" && args[i + 1]) {
        const eq = args[i + 1]!.indexOf("=");
        if (eq > 0) labels[args[i + 1]!.slice(0, eq)] = args[i + 1]!.slice(eq + 1);
      }
    }
    return labels;
  };

  const mockDockerLayer = Layer.succeed(DockerRunner, {
    exec: (args) =>
      Effect.sync(() => {
        dockerCalls.push(args);
        const stripped = args[0] === "--host" ? args.slice(2) : args;
        const cmd = stripped[0];
        if (cmd === "context" && stripped[1] === "inspect") {
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              { Name: "default", Endpoints: { docker: { Host: "unix:///var/run/docker.sock" } } },
            ]),
            stderr: "",
          };
        }
        if (cmd === "info") {
          return { exitCode: 0, stdout: "daemon-test-123\n", stderr: "" };
        }
        if (cmd === "network" && stripped[1] === "inspect") {
          const net = networks.get(stripped[2]!);
          return net
            ? {
                exitCode: 0,
                stdout: JSON.stringify([{ Name: net.name, Driver: "bridge", Labels: net.labels }]),
                stderr: "",
              }
            : { exitCode: 1, stdout: "", stderr: "No such network" };
        }
        if (cmd === "network" && stripped[1] === "create") {
          const name = stripped[stripped.length - 1]!;
          networks.set(name, { name, labels: parseLabels(stripped) });
          return { exitCode: 0, stdout: `${name}\n`, stderr: "" };
        }
        if (cmd === "volume" && stripped[1] === "inspect") {
          const vol = volumes.get(stripped[2]!);
          return vol
            ? {
                exitCode: 0,
                stdout: JSON.stringify([{ Name: vol.name, Labels: vol.labels }]),
                stderr: "",
              }
            : { exitCode: 1, stdout: "", stderr: "No such volume" };
        }
        if (cmd === "volume" && stripped[1] === "create") {
          const name = stripped[stripped.length - 1]!;
          volumes.set(name, { name, labels: parseLabels(stripped) });
          return { exitCode: 0, stdout: `${name}\n`, stderr: "" };
        }
        if (cmd === "inspect") {
          const name = stripped[stripped.length - 1]!;
          const c = containers.get(name);
          if (!c) return { exitCode: 1, stdout: "", stderr: "No such container" };
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              {
                Name: `/${c.name}`,
                State: { Status: "running", Running: true },
                Config: { Image: c.image, Labels: c.labels, User: "" },
                HostConfig: {
                  CapAdd: [],
                  CapDrop: ["ALL"],
                  SecurityOpt: ["no-new-privileges:true"],
                  NetworkMode: [...networks.keys()][0] ?? "bridge",
                  PortBindings: {
                    "6379/tcp": [{ HostIp: "127.0.0.1", HostPort: String(c.hostPort) }],
                  },
                },
                NetworkSettings: {
                  Ports: { "6379/tcp": [{ HostIp: "127.0.0.1", HostPort: String(c.hostPort) }] },
                },
                Mounts: [
                  { Type: "volume", Name: [...volumes.keys()][0] ?? "", Destination: "/data" },
                ],
              },
            ]),
            stderr: "",
          };
        }
        if (cmd === "run") {
          const nameIdx = stripped.indexOf("--name");
          const name = stripped[nameIdx + 1]!;
          const pubIdx = stripped.indexOf("-p");
          const pub = stripped[pubIdx + 1]!;
          const hostPort = Number(pub.split(":")[1]);
          const labels = parseLabels(stripped);
          const image = stripped.find((t) => t.startsWith("redis:")) ?? "redis:7.4-alpine";
          containers.set(name, { name, labels, image, hostPort });
          return { exitCode: 0, stdout: "cid-1\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }),
    streamLogs: () => Effect.void,
    hostDockerEnv: () => Effect.succeed({ dockerHost: undefined, dockerContext: undefined }),
    realSocketPath: (p) => Effect.succeed(p),
  });

  const mockProberLayer = Layer.succeed(ServiceProber, {
    probeOnce: () => Effect.succeed({ ready: true }),
  });

  const envWithoutRedis: Record<string, string | undefined> = { ...process.env };
  delete envWithoutRedis["REDIS_URL"];

  const scope = Scope.makeUnsafe();
  try {
    const dev = await Effect.runPromise(
      Effect.gen(function* () {
        const pinned = yield* captureBuildInputs(root);
        return yield* startDevServer(pinned.host, {
          serviceRoot: root,
          port: 0,
          hostname: "127.0.0.1",
          watchEngine: false,
          env: envWithoutRedis,
          approveServices: true,
          onError(err) {
            throw err;
          },
        });
      }).pipe(Scope.provide(scope), Effect.provide(Layer.merge(mockDockerLayer, mockProberLayer))),
    );

    const envRes = await fetch(`${dev.url}/api/env`);
    expect(envRes.status).toBe(200);
    const body = (await envRes.json()) as { redisUrl: string | null; taktenDev: string | null };
    expect(body.taktenDev).toBe("1");
    expect(dockerCalls.flat()).toContain("com.takten.project-dir=" + realpathSync(root));
    expect(body.redisUrl).toMatch(/^redis:\/\/:.*@127\.0\.0\.1:\d+$/);
  } finally {
    const callsBeforeClose = dockerCalls.length;
    await Effect.runPromise(Scope.close(scope, Exit.void));
    // Closing dev server (Ctrl+C) must NOT stop or remove Docker containers.
    const postCloseCalls = dockerCalls.slice(callsBeforeClose);
    expect(postCloseCalls).toEqual([]);
  }
});

test("WsUpstreamBridge enforces bounded preOpenBuffer (64 frames) and closes client with 1009 on overflow", async () => {
  const net = await import("node:net");
  const server = net.createServer();
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
  const addr = server.address() as { port: number };

  const makeUnmaskedTextFrame = (text: string): Buffer => {
    const payload = Buffer.from(text, "utf8");
    return Buffer.concat([Buffer.from([0x81, payload.byteLength]), payload]);
  };

  try {
    const clientConnPromise = new Promise<InstanceType<typeof net.Socket>>((res) =>
      server.once("connection", res),
    );
    const rawSocket = net.connect(addr.port, "127.0.0.1");
    const serverSide = await clientConnPromise;

    const headFrames = Buffer.concat(
      Array.from({ length: WS_PRE_OPEN_MAX_FRAMES + 1 }, (_, i) => makeUnmaskedTextFrame(`m${i}`)),
    );
    let disposed = false;
    const bridge = new WsUpstreamBridge(rawSocket, headFrames, () => {
      disposed = true;
    });
    const sent: Array<string | Uint8Array> = [];
    const closed: Array<{ code?: number; reason?: string }> = [];
    bridge.attachClient({
      data: bridge,
      send: (msg) => sent.push(msg),
      close: (code, reason) => closed.push({ code, reason }),
    });
    expect(disposed).toBe(true);
    expect(sent).toEqual([]);
    expect(closed).toEqual([{ code: 1009, reason: "Pre-open WebSocket buffer overflow" }]);
    serverSide.destroy();
  } finally {
    server.close();
  }
});

test("devServer skips backend and Docker services when noServer or noServices is enabled", async () => {
  const root = await newProject("s3b3-no-server-flag", {
    "takten.json": JSON.stringify({
      name: "s3b3-no-server-flag",
      server: { entry: "src/server/main.ts" },
      services: { postgres: {} },
    }),
    // Note: src/server/main.ts intentionally missing! `noServer: true` must succeed without spawning it or touching Docker.
  });

  const scope = Scope.makeUnsafe();
  try {
    const dev = await Effect.runPromise(
      Effect.gen(function* () {
        const created = yield* createHostEffect();
        yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* created.project.open(root);
        return yield* startDevServer(created, {
          port: 0,
          hostname: "127.0.0.1",
          watchEngine: false,
          noServer: true,
          noServices: true,
          onError(err) {
            throw err;
          },
        });
      }).pipe(Scope.provide(scope)),
    );

    expect((await fetch(`${dev.url}/`)).status).toBe(200);
    expect((await fetch(`${dev.url}/api/anything`)).status).toBe(404);
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});

test("devServer debounce accumulates migrationsChanged across rapid batches, preserves client edits without restarting backend, and rejects in-flight WS upgrades across procEpoch", async () => {
  const pidFile = join(temp, "s3b3-dev-pid.txt");
  const root = await newProject("s3b3-debounce-and-client", {
    "takten.json": JSON.stringify({
      name: "s3b3-debounce-and-client",
      server: {
        entry: "src/server/main.ts",
        migrationsDir: "db/migrations",
        watchDirs: ["src/server"],
      },
    }),
    "db/migrations/0001_init.sql": "CREATE TABLE items (id INTEGER PRIMARY KEY);\n",
    "src/server/state.ts": 'export const SERVER_VERSION = "v1";\n',
    "src/server/main.ts": `
import { appendFileSync } from "node:fs";
import { migrations } from "../../.takten/migrations.gen";
import { SERVER_VERSION } from "./state";

const bootNonce = crypto.randomUUID();
appendFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n");

const srv = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(Bun.env["PORT"] ?? 0),
  fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === "/healthz") return Response.json({ ok: true });
    if (url.pathname === "/api/info") {
      return Response.json({
        pid: process.pid,
        bootNonce,
        version: SERVER_VERSION,
        migrationCount: migrations.length,
      });
    }
    if (url.pathname.startsWith("/rooms/slow")) {
      // Never completes 101 so procEpoch restart tests in-flight cancellation.
      return new Promise<Response>(() => {});
    }
    if (url.pathname.startsWith("/rooms/")) {
      if (server.upgrade(req, { data: {} })) return undefined;
    }
    return new Response("not found", { status: 404 });
  },
  websocket: {
    open(ws) { ws.send("ok"); },
    message() {},
  },
});
console.log(JSON.stringify({ _takten: "server-ready", port: srv.port }));
`,
  });

  const scope = Scope.makeUnsafe();
  try {
    const dev = await Effect.runPromise(
      Effect.gen(function* () {
        const created = yield* createHostEffect();
        yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* created.project.open(root);
        return yield* startDevServer(created, {
          port: 0,
          hostname: "127.0.0.1",
          watchEngine: false,
          noServices: true,
          onError(err) {
            throw err;
          },
        });
      }).pipe(Scope.provide(scope)),
    );

    const before = (await (await fetch(`${dev.url}/api/info`)).json()) as {
      pid: number;
      bootNonce: string;
      version: string;
      migrationCount: number;
    };
    expect(before.migrationCount).toBe(1);
    expect(before.version).toBe("v1");

    // 1) Pure client edit MUST NOT restart backend process.
    const origClientMain = await Bun.file(join(root, "src/main.ts")).text();
    await Bun.write(
      join(root, "src/main.ts"),
      `${origClientMain}\nexport const CLIENT_ONLY = 1;\n`,
    );
    await Bun.sleep(400);
    const afterClient = (await (await fetch(`${dev.url}/api/info`)).json()) as typeof before;
    expect(afterClient.bootNonce).toBe(before.bootNonce);
    expect(afterClient.pid).toBe(before.pid);

    // 2) Rapid batch: .sql change at t=0 + src/server/state.ts change ~50ms later must preserve migrationsChanged!
    // Also launch an in-flight slow WS upgrade to verify hot-restart cancels it cleanly with 503.
    const slowWsPromise = fetch(`${dev.url}/rooms/slow/ws`, {
      headers: {
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": Buffer.from("0123456789abcdef").toString("base64"),
      },
    });
    await Bun.write(
      join(root, "db/migrations/0002_scores.sql"),
      "CREATE TABLE scores (id INTEGER PRIMARY KEY);\n",
    );
    await Bun.sleep(50);
    await Bun.write(join(root, "src/server/state.ts"), 'export const SERVER_VERSION = "v2";\n');

    const slowRes = await slowWsPromise;
    expect(slowRes.status).toBe(503);

    const deadline = Date.now() + 15_000;
    let restarted = before;
    while (Date.now() < deadline) {
      const res = await fetch(`${dev.url}/api/info`);
      if (res.status === 200) {
        const body = (await res.json()) as typeof before;
        if (body.version === "v2") {
          restarted = body;
          break;
        }
      }
      await Bun.sleep(50);
    }
    expect(restarted.version).toBe("v2");
    expect(restarted.migrationCount).toBe(2);
    expect(await Bun.file(join(root, ".takten/migrations.gen.ts")).text()).toContain("scores");
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});

test("devServer aborts slow backend startup immediately when Scope closes without waiting 15s and leaves zero orphan child processes", async () => {
  const pidMarker = join(temp, "s3b3-slow-start-pid.txt");
  const root = await newProject("s3b3-abort-startup", {
    "takten.json": JSON.stringify({
      name: "s3b3-abort-startup",
      server: { entry: "src/server/main.ts" },
    }),
    "src/server/main.ts": `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidMarker)}, String(process.pid));
// Deliberately never emits ready marker nor listens on healthz.
setInterval(() => {}, 1000);
`,
  });

  const scope = Scope.makeUnsafe();
  const fiber = Effect.runFork(
    Effect.gen(function* () {
      const created = yield* createHostEffect();
      yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
      yield* created.project.open(root);
      return yield* startDevServer(created, {
        port: 0,
        hostname: "127.0.0.1",
        watchEngine: false,
        noServices: true,
        onError() {},
      });
    }).pipe(Scope.provide(scope)),
  );

  // Wait until spawned child wrote its PID file, then interrupt immediately.
  const deadline = Date.now() + 15_000;
  while (!(await Bun.file(pidMarker).exists()) && Date.now() < deadline) {
    await Bun.sleep(20);
  }
  expect(await Bun.file(pidMarker).exists()).toBe(true);
  const childPid = Number((await Bun.file(pidMarker).text()).trim());
  expect(Number.isInteger(childPid)).toBe(true);

  const startedAt = Date.now();
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      yield* Fiber.interrupt(fiber);
      yield* Scope.close(scope, Exit.void);
      return "aborted";
    }),
  );
  const elapsed = Date.now() - startedAt;
  expect(exit).toBe("aborted");
  expect(elapsed).toBeLessThan(5_000);

  // Confirm child process was terminated (ESRCH when signaling PID 0).
  await Bun.sleep(50);
  expect(() => process.kill(childPid, 0)).toThrow();
});

test("devServer rejects symlinked server.entry escaping project root on initial start", async () => {
  const outside = await mkdtemp(join(tmpdir(), "engine-dev-outside-"));
  try {
    const evilServer = join(outside, "evil-server.ts");
    await Bun.write(evilServer, `console.log("should never run");\n`);
    const root = await newProject("dev-symlink-server", {
      "takten.json": JSON.stringify({
        name: "dev-symlink-server",
        server: { entry: "src/server/main.ts" },
      }),
    });
    await Bun.write(join(root, "src/server/.keep"), "");
    await symlink(evilServer, join(root, "src/server/main.ts"));

    const scope = Scope.makeUnsafe();
    try {
      await expect(
        Effect.runPromise(
          Effect.gen(function* () {
            const created = yield* createHostEffect();
            yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
            yield* created.project.open(root);
            return yield* startDevServer(created, {
              port: 0,
              hostname: "127.0.0.1",
              watchEngine: false,
              noServices: true,
              onError() {},
            });
          }).pipe(Scope.provide(scope)),
        ),
      ).rejects.toThrow(/outside the project root|outside project root/i);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});
