import { constants, cpSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { BuildServiceKey, buildTools, startDevServer, type DevServerOptions } from "@takten/build";
import { serveSession, type ProjectAuthoring, type SessionOptions } from "@takten/session";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createHostEffect } from "@takten/tools-host";
import { wsAuthProtocols } from "@takten/tools-host/wsAuth";
import { Effect, Exit, Scope } from "effect";

import { createProject } from "../src/newProject";
import { createToolsEffect } from "../src/tools";

/** What the tests of the `takten` command share; each test file has a temporary folder of its own. */

export async function openTestTools(project: string) {
  const scope = Effect.runSync(Scope.make());
  const host = await Effect.runPromise(
    Effect.gen(function* () {
      const built = yield* createToolsEffect();
      yield* built.project.open(project);
      return built;
    }).pipe(Effect.provideService(Scope.Scope, scope), Effect.provide(BunServices.layer)),
  );
  const current = await Effect.runPromise(host.project.current);
  return {
    host,
    project: current,
    async serveLive<A extends ProjectAuthoring>(options: SessionOptions<A>) {
      const live = await Effect.runPromise(serveSession(host, options));
      return {
        ...live,
        get documents() {
          return live.documents;
        },
        get authoring() {
          return live.authoring;
        },
        get project() {
          return live.project;
        },
        stop: () => Effect.runPromise(live.stop()),
      };
    },
    async startDev(options: DevServerOptions) {
      const devScope = Effect.runSync(Scope.make());
      const server = await Effect.runPromise(
        startDevServer(host, options).pipe(Effect.provideService(Scope.Scope, devScope)),
      );
      return {
        url: server.url,
        stop: () => Effect.runPromise(Scope.close(devScope, Exit.void)),
      };
    },
    dispose: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

export const PIPES = { stdout: "pipe", stderr: "pipe" } as const;

export async function finish(child: Bun.Subprocess<"ignore", "pipe", "pipe">) {
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

export async function engineIn(cwd: string, ...args: string[]) {
  return finish(Bun.spawn([join(import.meta.dir, "../src/main.ts"), ...args], { cwd, ...PIPES }));
}

/** A fresh Bun process builds the project on first use and has its own test timeout. */
export function runProjectTests(project: string, ...files: string[]) {
  return finish(
    Bun.spawn([process.execPath, "test", "--timeout=30000", ...files], { cwd: project, ...PIPES }),
  );
}

/** CLI command fixtures edit a local player and often replace the entry module entirely. */
async function scaffoldBlank(root: string): Promise<string> {
  await createProject(root, "blank");
  const prefab = join(root, "prefabs/player.prefab");
  const { entities } = await Bun.file(prefab).json();
  await Bun.write(join(root, SCENE), JSON.stringify({ entities }, null, 2) + "\n");
  await rm(prefab);
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name: basename(root) }));
  const scope = Scope.makeUnsafe();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const created = yield* createHostEffect();
        yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* created.project.open(root);
        yield* (yield* created.service(BuildServiceKey)).generate();
      }).pipe(Scope.provide(scope)),
    );
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
  return root;
}

const cachedBlankTemplates = new Map<string, Promise<string>>();

/** Copies a per-temp cached generated `"blank"` project so repeated `newProject()` calls avoid cold `build.generate()`. */
async function scaffold(tempDir: string, root: string): Promise<string> {
  let pending = cachedBlankTemplates.get(tempDir);
  if (pending === undefined) {
    pending = scaffoldBlank(join(tempDir, "__blank-template")).catch((error) => {
      cachedBlankTemplates.delete(tempDir);
      throw error;
    });
    cachedBlankTemplates.set(tempDir, pending);
  }
  const cachedRoot = await pending;
  cpSync(cachedRoot, root, {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
  });
  const configPath = join(root, "takten.json");
  const config = (await Bun.file(configPath).json()) as Record<string, unknown>;
  const nextConfigText = `${JSON.stringify({ ...config, name: basename(root) }, null, 2)}\n`;
  await Bun.write(configPath, nextConfigText);
  const manifestPath = join(root, ".takten/.types-manifest.json");
  const manifestFile = Bun.file(manifestPath);
  if (await manifestFile.exists()) {
    const manifest = (await manifestFile.json()) as {
      groups?: { configs?: { inputs?: Record<string, string> } };
    };
    const configInputs = manifest.groups?.configs?.inputs;
    if (configInputs !== undefined && "takten.json" in configInputs) {
      configInputs["takten.json"] = new Bun.CryptoHasher("sha256")
        .update(nextConfigText)
        .digest("hex");
      await Bun.write(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    }
  }
  return root;
}

/** `takten` in the temporary folder `temp()` of a test file. */
export function cliIn(temp: () => string) {
  const engine = (...args: string[]) => engineIn(temp(), ...args);
  async function succeed(...args: string[]): Promise<string> {
    const { stdout, stderr, code } = await engine(...args);
    if (code !== 0) throw new Error(`engine ${args.join(" ")} exited with ${code}:\n${stderr}`);
    return stdout;
  }
  /** Made by `takten new` itself. */
  async function newProjectByCommand(name: string): Promise<string> {
    await succeed("new", name);
    return join(temp(), name);
  }
  const newProject = (name: string) => {
    const tempDir = temp();
    return scaffold(tempDir, join(tempDir, name));
  };
  return { engine, succeed, newProject, newProjectByCommand };
}

export const TSC = Bun.resolveSync("typescript/package.json", import.meta.dir).replace(
  "package.json",
  "bin/tsc",
);

/** The type errors of a project, one per line. */
export async function typeErrors(tsconfig: string): Promise<string[]> {
  const { stdout } = await finish(
    Bun.spawn([process.execPath, TSC, "-p", tsconfig, "--pretty", "false"], PIPES),
  );
  return stdout.split("\n").filter((line) => line.includes("error TS"));
}

export function configure(project: string, config: object) {
  return Bun.write(join(project, "takten.json"), JSON.stringify({ name: "test", ...config }));
}

/** The scene of the template with the player somewhere else. */
export async function movePlayer(project: string, x: number) {
  const file = join(project, "scenes/main.scene");
  const scene = await Bun.file(file).json();
  scene.entities.player.Transform2D = { x };
  await Bun.write(file, JSON.stringify(scene));
}

export const SCENE = "scenes/main.scene";

export const createLamp = (entity: string) => ({
  name: "entity.create",
  input: { file: SCENE, entity, preset: "sprite/sprite" },
});

/** The official client, connected to `takten mcp`. `errors` gets what it could not understand. */
export async function connectAgent(project: string, ...flags: string[]) {
  const client = new Client({ name: "test", version: "1.0.0" });
  const errors: unknown[] = [];
  client.onerror = (error) => errors.push(error);
  await client.connect(
    new StdioClientTransport({
      command: join(import.meta.dir, "../src/main.ts"),
      args: ["mcp", project, ...flags],
      env: process.env as Record<string, string>,
      stderr: "ignore",
    }),
  );
  const call = async (name: string, input: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: input })) as CallToolResult;
    const [content] = result.content;
    if (content?.type === "image") return { image: Buffer.from(content.data, "base64"), text: "" };
    if (content?.type !== "text") throw new Error(`${name} returned ${content?.type}`);
    return { text: content.text, failed: result.isError === true };
  };
  return {
    client,
    errors,
    call,
    /** The answer of a tool that returns JSON. */
    async json(name: string, input?: Record<string, unknown>) {
      const { text, failed } = await call(name, input);
      if (failed) throw new Error(text);
      return JSON.parse(text);
    },
  };
}

/** Other changes below the engine's folder reload the page as well, so one event says little. */
export async function eventually<T>(
  get: () => Promise<T>,
  accept: (value: T) => boolean,
): Promise<T> {
  for (const deadline = Date.now() + 20_000; ; await Bun.sleep(20)) {
    const value = await get();
    if (accept(value)) return value;
    if (Date.now() > deadline) throw new Error(`still ${Bun.inspect(value)}`);
  }
}

/** Starts a command of `cli` that serves a page, and returns the address that it prints. */
export async function serve(
  cli: string,
  servers: Bun.Subprocess[],
  ...args: string[]
): Promise<string> {
  const server = Bun.spawn([process.execPath, cli, ...args, "--port", "0"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  servers.push(server);
  const reader = server.stdout.getReader();
  let text = "";
  while (!/http:\/\/\S+/.test(text)) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`takten ${args[0]} ended: ${text}`);
    text += new TextDecoder().decode(value);
  }
  return (/http:\/\/\S+/.exec(text) as RegExpExecArray)[0];
}

export async function stopAll(servers: readonly Bun.Subprocess[]): Promise<void> {
  for (const server of servers) server.kill();
  await Promise.all(servers.map((server) => server.exited));
}

/** What the editor tells a page from the moment it loads. Accepts `http://host:port#token` (or origin + explicit token). */
export function followPage(sockets: WebSocket[], linkOrOrigin: string, token?: string): unknown[] {
  const parsed = new URL(linkOrOrigin);
  const origin = parsed.origin;
  const authToken = token ?? parsed.hash.slice(1);
  const messages: unknown[] = [];
  const socket = new WebSocket(`${origin.replace("http", "ws")}/_editor/code`, {
    protocols: [...wsAuthProtocols("engine-code", authToken)],
    headers: { origin },
  } as never);
  socket.onmessage = ({ data }) => messages.push(JSON.parse(data as string));
  sockets.push(socket);
  return messages;
}

export const errorOf = (message: unknown) =>
  (message as { error?: string | null } | undefined)?.error;
