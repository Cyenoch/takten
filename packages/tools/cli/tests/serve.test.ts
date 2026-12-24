import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { constants, cpSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openWebView } from "@takten/tools-host";
import { Schema } from "effect";

import { answerSchema } from "../src/answer";

import {
  cliIn,
  configure,
  errorOf,
  eventually,
  finish,
  followPage,
  movePlayer,
  openTestTools,
  PIPES,
  serve,
  stopAll,
} from "./testbed";

setDefaultTimeout(60_000);

/** Outside the repository: nothing may depend on its node_modules. */
let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-cli-test-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const { engine, newProject } = cliIn(() => temp);

/** A copy of the engine with a minimal fixture project, so nothing else sees a change of it. */
let copiedEngine: string | undefined;
function engineCopy(): string {
  if (copiedEngine !== undefined) return copiedEngine;
  const checkout = join(import.meta.dir, "../../../..");
  const copy = join(temp, "engine-copy");
  const copyFilter = (path: string) => !/\/(?:\.takten|dist)$/.test(path);
  cpSync(join(checkout, "packages"), join(copy, "packages"), {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
    filter: copyFilter,
  });
  cpSync(join(checkout, "THIRD_PARTY_NOTICES.md"), join(copy, "THIRD_PARTY_NOTICES.md"));
  symlinkSync(join(checkout, "node_modules"), join(copy, "node_modules"));
  cpSync(join(checkout, "package.json"), join(copy, "package.json"));
  const fixture = join(copy, "fixtures/camera-2d");
  const writeFixture = (rel: string, text: string) => {
    const target = join(fixture, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  };
  writeFixture(
    "takten.json",
    JSON.stringify({ name: "camera-2d", startScene: "scenes/country.scene" }),
  );
  writeFixture(
    "scenes/country.scene",
    JSON.stringify({
      entities: {
        camera: { Transform2D: {}, Camera2D: { viewHeight: 1700 } },
      },
    }),
  );
  writeFixture(
    "src/authoring.ts",
    `import { authoring as camera } from "@takten/camera/authoring";
import { DEFAULT_LAYERS } from "@takten/render";
import { authoring as render } from "@takten/render/authoring";
import { ComponentRegistry } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({
  names: { layer: DEFAULT_LAYERS.defs.map((l) => l.name) },
}).use(transform, render, camera);
`,
  );
  writeFixture(
    "src/main.ts",
    `import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp } from "@takten/core";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiRender } from "@takten/render-pixi";
import { scenesPlugin } from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
export const inputs = [];
export const configure = Effect.fn("Camera2D.configure")(function* () {
  const platform = yield* Platform;
  return createApp()
    .use(scenesPlugin)
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(cameraPlugin)
    .use(platform.name === "headless" ? headlessRender({ platform }) : pixiRender());
});
`,
  );
  copiedEngine = realpathSync(join(copy, "packages"));
  // What the tools of the copy import must be the copy as well: the tests change it.
  const host = Bun.resolveSync("@takten/tools-host", join(copiedEngine, "tools/cli/src"));
  expect(host).toStartWith(`${copiedEngine}/`);
  return copiedEngine;
}

/** The same with the copied engine. */
const serveCopy = (servers: Bun.Subprocess[], ...args: string[]): Promise<string> =>
  serve(join(engineCopy(), "tools/cli/src/main.ts"), servers, ...args);

/** Writes `text` and gives the file its old time back, as a copy or a checkout can. */
async function writeKeepingTime(file: string, text: string): Promise<void> {
  const { atime, mtime } = await stat(file);
  await Bun.write(file, text);
  await utimes(file, atime, mtime);
}

const CHANGED = "the engine changed after the tools started";

test("takten dev shows a restart instruction even while the page is loading", async () => {
  const project = join(engineCopy(), "../fixtures/camera-2d");
  const servers: Bun.Subprocess[] = [];
  // The start-screen bundle uses this file, but authoring runs without it.
  const source = join(engineCopy(), "tools/build/src/runtime/start/web.ts");
  const original = await Bun.file(source).text();
  const childEntry = join(engineCopy(), "tools/cli/src/main.ts");
  const originalEntry = await Bun.file(childEntry).text();
  const hold = Promise.withResolvers<void>();
  const target = await serveCopy(servers, "dev", project);
  let holding = true;
  const proxy = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 120,
    async fetch(req) {
      const { pathname, search } = new URL(req.url);
      if (pathname === "/loading.png") {
        await hold.promise;
        return new Response(null, { status: 404 });
      }
      // The supervised child releases the port or resets active sockets during restart.
      const res = await fetch(new URL(pathname + search, target), { signal: req.signal }).catch(
        (error: unknown) => {
          const code =
            error instanceof Error && "code" in error && typeof error.code === "string"
              ? error.code
              : undefined;
          const isAbort = error instanceof Error && error.name === "AbortError";
          if (code === "ECONNREFUSED" || code === "ECONNRESET" || isAbort) {
            return pathname === "/_engine/events"
              ? new Response("retry: 250\n\n", {
                  headers: { "Content-Type": "text/event-stream" },
                })
              : new Response(null, { status: 503 });
          }
          throw error;
        },
      );
      if (pathname === "/_engine/events") {
        const reader = res.body!.getReader();
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { done, value } = await reader.read();
              if (done) controller.close();
              else controller.enqueue(value);
            } catch (error) {
              if (!(error instanceof Error && "code" in error && error.code === "ECONNRESET")) {
                throw error;
              }
              controller.close();
            }
          },
          cancel: () => reader.cancel(),
        });
        return new Response(body, { headers: res.headers, status: res.status });
      }
      if (pathname !== "/" || !res.ok || !holding) return res;
      const html = (await res.text()).replace("<body>", '<body><img src="/loading.png" alt="">');
      return new Response(html, { headers: { "Content-Type": "text/html" } });
    },
  });
  try {
    await using view = await openWebView({ width: 400, height: 300 });
    const navigating = view.navigate(new URL("/?debug", proxy.url).href);
    void navigating.catch(() => {});
    await eventually(
      () =>
        view.evaluate(
          `document.readyState === "interactive" && Boolean(document.querySelector('img[src="/loading.png"]'))`,
        ),
      (ready) => ready === true,
    );
    holding = false;
    await writeKeepingTime(source, `${original}\n// changed dev runtime\n`);
    // Observe the old child's refusal during the restart debounce. The browser
    // may receive the queued diagnostic after that child has released the port.
    const refused = await eventually(
      async () => {
        const response = await fetch(target);
        return { status: response.status, text: await response.text() };
      },
      (response) => response.status === 500,
    );
    expect(refused.text).toContain(source);
    const text = await eventually(
      () => view.evaluate(`document.getElementById("engine-error")?.textContent ?? ""`),
      (value) => typeof value === "string" && value.includes("Restart `takten dev`"),
    );
    expect(text).toContain(source);
    expect(await view.evaluate("document.readyState")).toBe("interactive");
    await eventually(
      () =>
        view.evaluate(
          `document.readyState === "complete" && !document.getElementById("engine-error")`,
        ),
      (ready) => ready === true,
    );
    expect((await fetch(target)).status).toBe(200);

    // The current child can still report an edit to its entry point. The replacement cannot start.
    await Bun.write(childEntry, `${originalEntry}\nconst = ;\n`);
    const exit = await Promise.race([servers[0]!.exited, Bun.sleep(20_000).then(() => null)]);
    expect(exit).toBe(1);
    expect(
      await view.evaluate(`document.getElementById("engine-error")?.textContent ?? ""`),
    ).toContain(childEntry);
  } finally {
    hold.resolve();
    proxy.stop(true);
    await stopAll(servers);
    await Bun.write(source, original);
    await Bun.write(childEntry, originalEntry);
  }
}, 180_000);

test("takten dev: a rule of the engine that changes is not used by the server that runs, but by the next one", async () => {
  const project = join(engineCopy(), "../fixtures/camera-2d");
  const servers: Bun.Subprocess[] = [];
  const serve = () => serveCopy(servers, "dev", project);
  // The scene's camera has a viewHeight of 1700.
  const camera = join(engineCopy(), "features/camera/src/authoring.ts");
  const rule = await Bun.file(camera).text();
  try {
    const running = await serve();
    expect((await fetch(running)).status).toBe(200);
    await writeKeepingTime(
      camera,
      rule.replace("viewHeight: { ...length,", "viewHeight: { ...length, max: 1000,"),
    );
    const refused = await eventually(
      async () => {
        const response = await fetch(running);
        return { status: response.status, text: await response.text() };
      },
      ({ status }) => status === 500,
    );
    expect(refused.text).toContain(CHANGED);
    expect(refused.text).toContain(camera);

    await stopAll(servers);
    const next = await fetch(await serve());
    expect(next.status).toBe(500);
    expect(await next.text()).toContain("viewHeight");
  } finally {
    await stopAll(servers);
    await Bun.write(camera, rule);
  }
}, 180_000);

// The server has the engine in memory from its start, long before it first reads the project's code.
test("takten dev: the engine is compared with the one that the server started with, by content and not by time", async () => {
  const project = join(engineCopy(), "../fixtures/camera-2d");
  const servers: Bun.Subprocess[] = [];
  const table = join(engineCopy(), "commands/src/table.ts");
  const text = await Bun.file(table).text();
  try {
    const changed = await serveCopy(servers, "dev", project);
    await writeKeepingTime(table, `${text}\nexport const added = 1;\n`);
    const refused = await fetch(changed);
    expect(refused.status).toBe(500);
    const page = await refused.text();
    expect(page).toContain(CHANGED);
    expect(page).toContain(table);
    await stopAll(servers);
    await Bun.write(table, text);

    const same = await serveCopy(servers, "dev", project);
    await Bun.write(table, text);
    expect((await stat(table)).mtimeMs).toBeGreaterThan(performance.timeOrigin);
    expect((await fetch(same)).status).toBe(200);
  } finally {
    await stopAll(servers);
    await Bun.write(table, text);
  }
}, 180_000);

const isClearedError = (message: unknown) =>
  typeof message === "object" &&
  message !== null &&
  "clearError" in message &&
  message.clearError === true;

test("takten editor: a file of the engine that the project's code shares is followed, and a change of it asks for a restart", async () => {
  const project = join(engineCopy(), "../fixtures/camera-2d");
  const servers: Bun.Subprocess[] = [];
  const camera = join(engineCopy(), "features/camera/src/authoring.ts");
  const rule = await Bun.file(camera).text();
  const authoring = join(project, "src/authoring.ts");
  const code = await Bun.file(authoring).text();
  const sockets: WebSocket[] = [];
  const follow = (link: string) => followPage(sockets, link);
  const lastOf = (messages: readonly unknown[]) =>
    eventually(
      async () => messages.at(-1),
      (message) => errorOf(message) !== undefined || message === "reload",
    );
  try {
    const link = await serveCopy(servers, "editor", project);
    const first = follow(link);
    await eventually(
      async () => first.length,
      (count) => count > 0,
    );
    // With an edit that nobody saved, the editor keeps new code of the project back; that must not hide the rest.
    const edit = join(temp, "editor-edit.json");
    const create = { file: "scenes/country.scene", entity: "unsaved" };
    await Bun.write(edit, JSON.stringify({ commands: [{ name: "entity.create", input: create }] }));
    const cli = join(engineCopy(), "tools/cli/src/main.ts");
    expect(await finish(Bun.spawn([cli, "apply", edit, project], PIPES))).toMatchObject({
      code: 0,
    });
    await Bun.write(authoring, `${code}\nexport const later = 1;\n`);
    expect(await lastOf(first)).toEqual({ error: null });

    await Bun.write(
      camera,
      rule.replace("viewHeight: { ...length,", "viewHeight: { ...length, max: 1000,"),
    );
    const told = await eventually(
      async () => errorOf(first.at(-1)),
      (error) => typeof error === "string",
    );
    expect(told).toContain(CHANGED);
    expect(told).toContain(camera);
    // A page that loads now gets the last code that worked, and has to say why it is old.
    expect(await lastOf(follow(link))).toEqual({ error: told });

    await Bun.write(camera, rule);
    await eventually(
      async () => errorOf(first.at(-1)),
      (error) => error === null,
    );
    await Bun.write(authoring, code);
    await eventually(async () => first.at(-1), isClearedError);
  } finally {
    for (const socket of sockets) socket.close();
    await stopAll(servers);
    await Bun.write(camera, rule);
    await Bun.write(authoring, code);
  }
}, 180_000);

test("takten editor: a file of the engine that the project's code comes to share after the file changed is followed as well", async () => {
  const project = join(engineCopy(), "../fixtures/camera-2d");
  const servers: Bun.Subprocess[] = [];
  // Nothing in the fixture imports the animation package.
  const clips = join(engineCopy(), "features/animation/src/authoring.ts");
  const rule = await Bun.file(clips).text();
  const authoring = join(project, "src/authoring.ts");
  const code = await Bun.file(authoring).text();
  const sockets: WebSocket[] = [];
  try {
    const link = await serveCopy(servers, "editor", project);
    const page = followPage(sockets, link);
    await eventually(
      async () => page.length,
      (count) => count > 0,
    );
    await Bun.write(clips, `${rule}\n// Changed.\n`);
    await Bun.write(authoring, `import "@takten/animation/authoring";\n${code}`);
    const told = await eventually(
      async () => errorOf(page.at(-1)),
      (error) => typeof error === "string",
    );
    expect(told).toContain(CHANGED);
    expect(told).toContain(clips);

    // Only the engine is as it was again; nothing of the project changes.
    await Bun.write(clips, rule);
    await eventually(
      async () => page.at(-1),
      (message) => message === "reload",
    );
  } finally {
    for (const socket of sockets) socket.close();
    await stopAll(servers);
    await Bun.write(clips, rule);
    await Bun.write(authoring, code);
  }
}, 180_000);

test("takten editor: a change of an engine file that only the tools or only the page use asks for a restart as well", async () => {
  const cli = join(engineCopy(), "tools/cli/src/main.ts");
  // Its code imports nothing of the commands.
  const created = await finish(
    Bun.spawn([cli, "new", "editor-own-engine"], { cwd: temp, ...PIPES }),
  );
  expect(created).toMatchObject({ code: 0 });
  const project = join(temp, "editor-own-engine");
  const servers: Bun.Subprocess[] = [];
  const sockets: WebSocket[] = [];
  const files = [
    // The session of the editor runs these commands.
    join(engineCopy(), "commands/src/builtin.ts"),
    // Only the page has this code.
    join(engineCopy(), "tools/editor/src/client/main.tsx"),
  ];
  const texts = await Promise.all(files.map((file) => Bun.file(file).text()));
  try {
    const link = await serveCopy(servers, "editor", project);
    const page = followPage(sockets, link);
    await eventually(
      async () => page.length,
      (count) => count > 0,
    );
    for (const [index, file] of files.entries()) {
      await Bun.write(file, `${texts[index]}\n// Changed.\n`);
      const told = await eventually(
        async () => errorOf(page.at(-1)),
        (error) => typeof error === "string",
      );
      expect(told).toContain(CHANGED);
      expect(told).toContain(file);
      const seen = page.length;
      await Bun.write(file, texts[index] as string);
      // The editor either clears the banner in place or loads a changed bundle.
      await eventually(
        async () => page.slice(seen),
        (messages) => messages.some((message) => message === "reload" || isClearedError(message)),
      );
      const restored = followPage(sockets, link);
      await eventually(async () => restored[0], isClearedError);
    }
  } finally {
    for (const socket of sockets) socket.close();
    await stopAll(servers);
    await Promise.all(files.map((file, index) => Bun.write(file, texts[index] as string)));
  }
}, 180_000);

test("takten dev: a broken build shows its error, and fixing the file reloads the page", async () => {
  const project = await newProject("dev");
  const main = join(project, "src/main.ts");
  const good = await Bun.file(main).text();
  await Bun.write(main, `${good}\nconst = ;\n`);
  const errors: unknown[] = [];
  const tools = await openTestTools(project);
  const server = await tools.startDev({
    port: 0,
    hostname: "localhost",
    onError: (error) => errors.push(error),
  });
  try {
    const broken = await fetch(server.url);
    expect(broken.status).toBe(500);
    const page = await broken.text();
    expect(page).toContain("src/main.ts:");
    expect(page).toContain("new EventSource");
    expect(errors).toHaveLength(1);

    const events = (await fetch(new URL("/_engine/events", server.url))).body?.getReader();
    await events?.read();
    await Bun.write(main, good);
    expect(new TextDecoder().decode((await events?.read())?.value)).toBe("data: {}\n\n");
    const fixed = await eventually(
      () => fetch(server.url),
      (response) => response.status === 200,
    );
    const script = /<script type="module" src="(.+?)"/.exec(await fixed.text())?.[1];
    expect((await fetch(new URL(script ?? "missing", server.url))).status).toBe(200);
  } finally {
    await server.stop();
    await tools.dispose();
  }
});

test("takten dev: a page that was built before the latest change is told to load again", async () => {
  const project = await newProject("dev-stale");
  const tools = await openTestTools(project);
  const server = await tools.startDev({ port: 0, hostname: "localhost", onError() {} });
  const get = (path: string) => fetch(new URL(path, server.url)).then((r) => r.text());
  const firstEvent = async (path: string) => {
    const reader = (await fetch(new URL(path, server.url))).body?.getReader();
    const text = new TextDecoder().decode((await reader?.read())?.value);
    await reader?.cancel();
    return text;
  };
  try {
    const events = /new EventSource\("(.+?)"\)/.exec(await get("/"))?.[1] ?? "missing";
    await movePlayer(project, 54321);
    const code = async () => {
      const script = /<script type="module" src="(.+?)"/.exec(await get("/"))?.[1];
      return get(script ?? "missing");
    };
    // Scenes are part of the page.
    await eventually(code, (text) => text.includes("54321"));
    // This page connects only now, after the event was sent.
    expect(await firstEvent(events)).toBe("data: {}\n\n");
  } finally {
    await server.stop();
    await tools.dispose();
  }
});

test("takten dev: changing a plugin replaces its routes, and a broken one shows its error", async () => {
  const project = await newProject("dev-plugin");
  const text = join(project, "plugins/text.ts");
  await Bun.write(text, `export const text = "one";`);
  await Bun.write(
    join(project, "plugins/route.ts"),
    `import { definePlugin, ServerServiceKey } from "@takten/tools-host";
import { Effect, Layer } from "effect";
import { text } from "./text";
export default definePlugin({
  name: "route",
  requires: [ServerServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const server = yield* ServerServiceKey;
        yield* server.route("/text", () => new Response(text), "route");
      }),
    ),
});`,
  );
  await configure(project, { plugins: [{ use: "./plugins/route.ts" }] });
  const tools = await openTestTools(project);
  const options = { port: 0, hostname: "localhost", onError() {} };
  const server = await tools.startDev(options);
  const get = (path: string) => fetch(new URL(path, server.url));
  try {
    const pageText = () => get("/").then((response) => response.text());
    const answer = (text: string) =>
      eventually(
        () => get("/text").then((response) => response.text()),
        (body) => body === text,
      );
    await answer("one");
    await Bun.write(text, `export const text = "two";`);
    await answer("two");
    await Bun.write(text, `export const = ;`);
    await eventually(pageText, (body) => body.includes("plugins/text.ts:1:"));
    await Bun.write(text, `export const text = "three";`);
    // The plugin route and the rebuilt page become available independently.
    await answer("three");
    await eventually(
      async () => {
        const response = await get("/");
        await response.body?.cancel();
        return response.status;
      },
      (status) => status === 200,
    );

    expect(await (await get("/assets/player.png")).bytes()).toEqual(
      await Bun.file(join(project, "assets/player.png")).bytes(),
    );
    expect((await get("/assets/%2e%2e%2ftakten.json")).status).toBe(404);
    expect((await get("/%")).status).toBe(400);
  } finally {
    await server.stop();
  }
  // Nothing is left of the first one that would be in the way.
  try {
    await (await tools.startDev(options)).stop();
  } finally {
    await tools.dispose();
  }
});

describe("takten services", () => {
  test("lists services subcommands in help and exits silently when no services are configured", async () => {
    const project = await newProject("services-empty");
    const help = await engine("services", "--help");
    expect(help.code).toBe(0);
    for (const sub of ["up", "down", "status", "logs", "reset"]) {
      expect(help.stdout).toContain(sub);
    }

    const status = await engine("services", "status", project, "--json");
    expect(status.code).toBe(0);
    const parsedStatus = Schema.decodeUnknownSync(answerSchema)(JSON.parse(status.stdout));
    expect(parsedStatus.ok).toBe(true);
    expect(parsedStatus.result).toMatchObject({ configured: false, services: [] });

    const up = await engine("services", "up", project, "--json");
    expect(up.code).toBe(0);
    expect(JSON.parse(up.stdout)).toMatchObject({
      ok: true,
      result: { configured: false, services: [] },
    });

    const down = await engine("services", "down", project, "--json");
    expect(down.code).toBe(0);
    expect(JSON.parse(down.stdout)).toMatchObject({
      ok: true,
      result: { configured: false, removedContainers: [] },
    });
  });

  test("refuses reset --volume without --yes and blocks custom services without --allow-custom-services", async () => {
    const project = await newProject("services-gates");
    await configure(project, {
      services: {
        redis: {},
        custom: {
          helper: {
            image: "alpine:3.21",
            ports: { web: 8080 },
            probe: { kind: "tcp", portKey: "web" },
          },
        },
      },
    });

    const resetDenied = await engine("services", "reset", project, "--volume", "--json");
    expect(resetDenied.code).toBe(1);
    const resetBody = Schema.decodeUnknownSync(answerSchema)(JSON.parse(resetDenied.stdout));
    expect(resetBody.ok).toBe(false);
    expect(resetBody.problems[0]?.message).toContain("--volume --yes");

    const customDenied = await engine("services", "up", project, "--approve", "--json");
    expect(customDenied.code).toBe(1);
    const customBody = Schema.decodeUnknownSync(answerSchema)(JSON.parse(customDenied.stdout));
    expect(customBody.ok).toBe(false);
    expect(customBody.problems[0]?.message).toContain("--allow-custom-services");
  });
});
