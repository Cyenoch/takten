import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyInput } from "@takten/commands";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { Cause, Effect, Exit, Fiber, Runtime, Scope, Stream } from "effect";

import { ScopedRuns } from "../src/mcp/openRuns";
import { defineTool, listed, serveMcpEffect, text } from "../src/mcp/server";
import { watchCatalogChanges } from "../src/mcp/tools";

import { cliIn, configure, connectAgent, eventually, followPage, serve, stopAll } from "./testbed";

setDefaultTimeout(60_000);

/** Outside the repository: nothing may depend on its node_modules. */
let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-cli-test-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const { newProject } = cliIn(() => temp);

describe("takten mcp, with the client of the official SDK", () => {
  test("declares tools.listChanged and pushes notifications/tools/list_changed when the live editor reloads with changed command schemas", async () => {
    const project = await newProject("mcp-list-changed");
    const authoring = join(project, "src/authoring.ts");
    const template = await Bun.file(authoring).text();
    const withPingCommand = (description: string, paramName: string) => `${template}
import { defineCommand } from "@takten/commands";
import { Cause, Effect, Exit, Fiber, Runtime, Schema, Scope, Stream } from "effect";
export const commands = [
  defineCommand(
    "test.ping",
    ${JSON.stringify(description)},
    Schema.Struct({ ${paramName}: Schema.String }),
    () => {},
  ),
];
`;
    await Bun.write(authoring, withPingCommand("Initial ping description", "oldParam"));
    const servers: Bun.Subprocess[] = [];
    const sockets: WebSocket[] = [];
    const link = await serve(join(import.meta.dir, "../src/main.ts"), servers, "editor", project);
    const page = followPage(sockets, link);
    const { client, errors } = await connectAgent(project);
    let listChangedCount = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      listChangedCount++;
    });
    const editSchemaJson = async () => {
      const { tools } = await client.listTools();
      return JSON.stringify(tools.find(({ name }) => name === "edit")?.inputSchema ?? null);
    };
    try {
      expect(client.getServerCapabilities()?.tools?.listChanged).toBe(true);
      const before = await editSchemaJson();
      expect(before).toContain("Initial ping description");
      expect(before).toContain('"oldParam"');
      expect(before).not.toContain('"newParam"');
      expect(listChangedCount).toBe(0);

      // Update command description + input parameter on disk; the clean editor reloads its session.
      const beforeReload = page.length;
      await Bun.write(authoring, withPingCommand("Updated ping description", "newParam"));
      await eventually(
        async () => page.slice(beforeReload).includes("reload"),
        (reloaded) => reloaded,
      );
      await eventually(
        async () => listChangedCount,
        (count) => count >= 1,
      );

      const after = await editSchemaJson();
      expect(after).toContain("Updated ping description");
      expect(after).toContain('"newParam"');
      expect(after).not.toContain("Initial ping description");
      expect(after).not.toContain('"oldParam"');
      expect(errors).toEqual([]);
    } finally {
      await client.close();
      for (const socket of sockets) socket.close();
      await stopAll(servers);
    }
  }, 120_000);

  test("cancelling an active tool call keeps the serial permit and delays tools/list and stdin-EOF shutdown until the tool finishes", async () => {
    const encoder = new TextEncoder();
    let pushIn!: (line: string) => void;
    let closeIn!: () => void;
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        pushIn = (line) => controller.enqueue(encoder.encode(`${line}\n`));
        closeIn = () => controller.close();
      },
    });

    const events: string[] = [];
    let slowStarted!: () => void;
    const onSlowStarted = new Promise<void>((resolve) => {
      slowStarted = resolve;
    });
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });

    const slow = defineTool("slow", "Blocks until released.", emptyInput, async () => {
      events.push("slow:start");
      slowStarted();
      await slowGate;
      events.push("slow:done");
      return text("ok");
    });
    const tools = [slow];
    const replies: Record<string, unknown>[] = [];
    const list = async () => {
      events.push("list");
      return [listed(slow)];
    };

    let exited = false;
    const done = Effect.runPromiseExit(
      serveMcpEffect(tools, list, input, (line) => {
        replies.push(JSON.parse(line) as Record<string, unknown>);
      }),
    ).finally(() => {
      exited = true;
    });

    pushIn(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0.0" },
        },
      }),
    );
    await eventually(
      async () => replies.some((msg) => msg["id"] === 1),
      (found) => found,
    );
    pushIn(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    pushIn(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "slow", arguments: {} },
      }),
    );
    await onSlowStarted;

    // Cancel the running tool, queue tools/list behind it, and immediately close stdin.
    pushIn(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 2, reason: "abort" },
      }),
    );
    pushIn(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }));
    closeIn();

    await Bun.sleep(60);
    expect(events).toEqual(["slow:start"]);
    expect(exited).toBe(false);

    releaseSlow();
    const exit = await done;
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    let code = -1;
    Runtime.defaultTeardown(exit, (exitCode) => {
      code = exitCode;
    });
    expect(code).toBe(0);
    expect(events).toEqual(["slow:start", "slow:done", "list"]);
    expect(replies.some((msg) => msg["id"] === 3 && "result" in msg)).toBe(true);
  });

  test("ScopedRuns.closeAll rejects late-resolving starts and closes their handle before returning", async () => {
    const runs = new ScopedRuns<{ readonly id: string }>(60_000);
    let resolveOpen!: () => void;
    const openGate = new Promise<void>((resolve) => {
      resolveOpen = resolve;
    });
    let handleClosed = false;
    const starting = Effect.runPromise(
      runs.start(
        Effect.acquireRelease(Effect.promise(() => openGate).pipe(Effect.as({ id: "late" })), () =>
          Effect.promise(async () => {
            await Bun.sleep(10);
            handleClosed = true;
          }),
        ),
      ),
    );
    let closeAllDone = false;
    const closing = Effect.runPromise(runs.closeAll()).then(() => {
      closeAllDone = true;
    });
    await Bun.sleep(20);
    expect(closeAllDone).toBe(false);
    resolveOpen();
    await expect(starting).rejects.toThrow("server is closing");
    await closing;
    expect(handleClosed).toBe(true);
    await expect(Effect.runPromise(runs.start(Effect.succeed({ id: "after" })))).rejects.toThrow(
      "server is closing",
    );
  });

  test("pushes notifications/tools/list_changed when the live editor closes and authoring changes on disk offline", async () => {
    const project = await newProject("mcp-offline-list-changed");
    const authoring = join(project, "src/authoring.ts");
    const template = await Bun.file(authoring).text();
    const withPingCommand = (description: string, paramName: string) => `${template}
import { defineCommand } from "@takten/commands";
import { Schema } from "effect";
export const commands = [
  defineCommand(
    "test.ping",
    ${JSON.stringify(description)},
    Schema.Struct({ ${paramName}: Schema.String }),
    () => {},
  ),
];
`;
    await Bun.write(authoring, withPingCommand("Online ping description", "onlineParam"));
    const servers: Bun.Subprocess[] = [];
    await serve(join(import.meta.dir, "../src/main.ts"), servers, "editor", project);
    const { client, errors } = await connectAgent(project);
    let listChangedCount = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      listChangedCount++;
    });
    const editSchemaJson = async () => {
      const { tools } = await client.listTools();
      return JSON.stringify(tools.find(({ name }) => name === "edit")?.inputSchema ?? null);
    };
    try {
      const before = await editSchemaJson();
      expect(before).toContain("Online ping description");
      expect(before).toContain('"onlineParam"');
      expect(listChangedCount).toBe(0);

      // Stop the live editor so MCP falls back to the disk catalog, then edit authoring offline.
      await stopAll(servers);
      await Bun.write(authoring, withPingCommand("Offline ping description", "offlineParam"));

      await eventually(
        async () => listChangedCount,
        (count) => count >= 1,
      );

      const after = await editSchemaJson();
      expect(after).toContain("Offline ping description");
      expect(after).toContain('"offlineParam"');
      expect(after).not.toContain("Online ping description");
      expect(after).not.toContain('"onlineParam"');
      expect(errors).toEqual([]);
    } finally {
      await client.close();
      await stopAll(servers);
    }
  }, 120_000);

  test("watchCatalogChanges waits for an in-flight offline refresh on shutdown and skips queued refreshes after stop", async () => {
    const dir = await mkdtemp(join(temp, "mcp-watch-barrier-"));
    const emptyCatalog = { commands: [], definitions: {}, components: {}, presets: [] };

    // Part A: shutdown waits until an already-started background catalog refresh finishes.
    let refreshStarted!: () => void;
    const onRefreshStarted = new Promise<void>((resolve) => {
      refreshStarted = resolve;
    });
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let lastSig: string | undefined = JSON.stringify({ commands: [], definitions: {} });

    const scopeA = Effect.runSync(Scope.make());
    const fiberA = await Effect.runPromise(
      watchCatalogChanges(
        dir,
        async (isStopped) => {
          if (isStopped()) return null;
          refreshStarted();
          await refreshGate;
          return emptyCatalog;
        },
        () => lastSig,
        (sig) => {
          lastSig = sig;
        },
      ).pipe(Stream.runDrain, Effect.forkIn(scopeA)),
    );
    await Bun.sleep(80);
    await Bun.write(join(dir, "authoring.ts"), "export const v = 1;\n");
    await onRefreshStarted;

    let scopeAClosed = false;
    const closingA = Effect.runPromise(Scope.close(scopeA, Exit.void)).then(() => {
      scopeAClosed = true;
    });
    await Bun.sleep(50);
    expect(scopeAClosed).toBe(false);
    releaseRefresh();
    await closingA;
    await Effect.runPromise(Fiber.await(fiberA));
    expect(scopeAClosed).toBe(true);

    // Part B: a refresh queued behind an active project turn does not execute once shutdown starts.
    let releaseTurn!: () => void;
    const activeTurn = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    let queuedCalled = false;
    let executedBody = false;
    const scopeB = Effect.runSync(Scope.make());
    const fiberB = await Effect.runPromise(
      watchCatalogChanges(
        dir,
        async (isStopped) => {
          queuedCalled = true;
          await activeTurn;
          if (isStopped()) return null;
          executedBody = true;
          return emptyCatalog;
        },
        () => lastSig,
        (sig) => {
          lastSig = sig;
        },
      ).pipe(Stream.runDrain, Effect.forkIn(scopeB)),
    );
    await Bun.sleep(80);
    await Bun.write(join(dir, "authoring.ts"), "export const v = 2;\n");
    await eventually(
      async () => queuedCalled,
      (called) => called,
    );
    const closingB = Effect.runPromise(Scope.close(scopeB, Exit.void));
    await Bun.sleep(30);
    releaseTurn();
    await closingB;
    await Effect.runPromise(Fiber.await(fiberB));
    expect(executedBody).toBe(false);
  });

  test("pushes notifications/tools/list_changed when an imported JSON file changes offline after the live editor stops", async () => {
    const project = await newProject("mcp-offline-json-import");
    const authoring = join(project, "src/authoring.ts");
    const descriptionFile = join(project, "src/command-description.json");
    const template = await Bun.file(authoring).text();
    await Bun.write(descriptionFile, JSON.stringify({ text: "Initial JSON description" }));
    await Bun.write(
      authoring,
      `${template}
import { defineCommand } from "@takten/commands";
import { Schema } from "effect";
import desc from "./command-description.json";
export const commands = [
  defineCommand(
    "test.ping",
    desc.text,
    Schema.Struct({ target: Schema.String }),
    () => {},
  ),
];
`,
    );
    const servers: Bun.Subprocess[] = [];
    await serve(join(import.meta.dir, "../src/main.ts"), servers, "editor", project);
    const { client, errors } = await connectAgent(project);
    let listChangedCount = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      listChangedCount++;
    });
    const editSchemaJson = async () => {
      const { tools } = await client.listTools();
      return JSON.stringify(tools.find(({ name }) => name === "edit")?.inputSchema ?? null);
    };
    try {
      const before = await editSchemaJson();
      expect(before).toContain("Initial JSON description");
      expect(listChangedCount).toBe(0);

      await stopAll(servers);
      await Bun.write(descriptionFile, JSON.stringify({ text: "Updated JSON description" }));

      await eventually(
        async () => listChangedCount,
        (count) => count >= 1,
      );

      const after = await editSchemaJson();
      expect(after).toContain("Updated JSON description");
      expect(after).not.toContain("Initial JSON description");
      expect(errors).toEqual([]);
    } finally {
      await client.close();
      await stopAll(servers);
    }
  }, 120_000);

  test("ScopedRuns.closeAll waits for an in-flight idle close to finish before resolving", async () => {
    const runs = new ScopedRuns<{ readonly id: string }>(20);
    let closeStarted!: () => void;
    const onCloseStarted = new Promise<void>((resolve) => {
      closeStarted = resolve;
    });
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    let closeFinished = false;

    await Effect.runPromise(
      runs.start(
        Effect.acquireRelease(Effect.succeed({ id: "idle" }), () =>
          Effect.promise(async () => {
            closeStarted();
            await closeGate;
            closeFinished = true;
          }),
        ),
      ),
    );

    await onCloseStarted;
    let closeAllDone = false;
    const closingAll = Effect.runPromise(runs.closeAll()).then(() => {
      closeAllDone = true;
    });
    await Bun.sleep(30);
    expect(closeFinished).toBe(false);
    expect(closeAllDone).toBe(false);

    releaseClose();
    await closingAll;
    expect(closeFinished).toBe(true);
    expect(closeAllDone).toBe(true);
  });

  test("ScopedRuns.closeAll drains remaining handles before rejecting when one handle close rejects early", async () => {
    const runs = new ScopedRuns<{ readonly id: string }>(60_000);
    let bClosed = false;
    await Effect.runPromise(
      runs.start(
        Effect.acquireRelease(Effect.succeed({ id: "a" }), () =>
          Effect.promise(async () => {
            throw new Error("close A failed");
          }),
        ),
      ),
    );
    await Effect.runPromise(
      runs.start(
        Effect.acquireRelease(Effect.succeed({ id: "b" }), () =>
          Effect.promise(async () => {
            await Bun.sleep(40);
            bClosed = true;
          }),
        ),
      ),
    );

    await expect(Effect.runPromise(runs.closeAll())).rejects.toThrow("close A failed");
    expect(bClosed).toBe(true);
  });

  test("ScopedRuns.closeAll waits for an in-flight manual close and propagates its failure", async () => {
    const runs = new ScopedRuns<{ readonly id: string }>(60_000);
    let closeStarted!: () => void;
    const onCloseStarted = new Promise<void>((resolve) => {
      closeStarted = resolve;
    });
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });

    const name = await Effect.runPromise(
      runs.start(
        Effect.acquireRelease(Effect.succeed({ id: "manual" }), () =>
          Effect.promise(async () => {
            closeStarted();
            await closeGate;
            throw new Error("manual close failed");
          }),
        ),
      ),
    );

    const manualClose = Effect.runPromise(runs.close(name));
    void manualClose.catch(() => {});
    await onCloseStarted;
    let closeAllSettled = false;
    const closingAll = Effect.runPromise(runs.closeAll());
    void closingAll
      .catch(() => {})
      .finally(() => {
        closeAllSettled = true;
      });
    await Bun.sleep(20);
    expect(closeAllSettled).toBe(false);

    releaseClose();
    await expect(manualClose).rejects.toThrow("manual close failed");
    await expect(closingAll).rejects.toThrow("manual close failed");
    expect(closeAllSettled).toBe(true);
  });

  test("offline watcher does not self-trigger when a project plugin writes manifest.json on load, yet still notifies on imported JSON edits", async () => {
    const project = await newProject("mcp-offline-no-loop");
    const loadLog = join(temp, "mcp-offline-no-loop-loads.txt");
    await Bun.write(loadLog, "");
    await Bun.write(
      join(project, "plugins/writer.ts"),
      `import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { definePlugin, ProjectServiceKey } from "@takten/tools-host";
import { Effect, Layer } from "effect";
export default definePlugin({
  name: "manifest-writer",
  requires: [ProjectServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const project = yield* (yield* ProjectServiceKey).current;
        appendFileSync(${JSON.stringify(loadLog)}, "load\\n");
        writeFileSync(join(project.root, "manifest.json"), JSON.stringify({ at: Date.now() }) + "\\n");
      }),
    ),
});
`,
    );
    await configure(project, { plugins: [{ use: "./plugins/writer.ts" }] });
    const authoring = join(project, "src/authoring.ts");
    const descriptionFile = join(project, "src/command-description.json");
    const template = await Bun.file(authoring).text();
    await Bun.write(descriptionFile, JSON.stringify({ text: "Loop-free JSON description" }));
    await Bun.write(
      authoring,
      `${template}
import { defineCommand } from "@takten/commands";
import { Schema } from "effect";
import desc from "./command-description.json";
export const commands = [
  defineCommand(
    "test.ping",
    desc.text,
    Schema.Struct({ target: Schema.String }),
    () => {},
  ),
];
`,
    );
    const { client, errors } = await connectAgent(project);
    let listChangedCount = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      listChangedCount++;
    });
    const loadCount = async () =>
      (await Bun.file(loadLog).text()).split("\n").filter((line) => line === "load").length;
    const editSchemaJson = async () => {
      const { tools } = await client.listTools();
      return JSON.stringify(tools.find(({ name }) => name === "edit")?.inputSchema ?? null);
    };
    try {
      const before = await editSchemaJson();
      expect(before).toContain("Loop-free JSON description");
      // Wait past debounce for the manifest.json write from plugin load, then verify load count stays stable.
      await Bun.sleep(250);
      const steadyCount = await loadCount();
      await Bun.sleep(800);
      expect(await loadCount()).toBe(steadyCount);
      expect(listChangedCount).toBe(0);

      // Editing the imported JSON still triggers notifications/tools/list_changed.
      await Bun.write(descriptionFile, JSON.stringify({ text: "Updated loop-free JSON" }));
      await eventually(
        async () => listChangedCount,
        (count) => count >= 1,
      );
      const after = await editSchemaJson();
      expect(after).toContain("Updated loop-free JSON");
      expect(after).not.toContain("Loop-free JSON description");
      expect(errors).toEqual([]);
    } finally {
      await client.close();
    }
  }, 120_000);

  test("offline watcher recovers when a missing imported JSON file is created after a failed authoring load", async () => {
    const project = await newProject("mcp-offline-missing-dep");
    const authoring = join(project, "src/authoring.ts");
    const descriptionFile = join(project, "src/command-description.json");
    const template = await Bun.file(authoring).text();
    const { client, errors } = await connectAgent(project);
    let listChangedCount = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      listChangedCount++;
    });
    const editSchemaJson = async () => {
      const { tools } = await client.listTools();
      return JSON.stringify(tools.find(({ name }) => name === "edit")?.inputSchema ?? null);
    };
    try {
      const before = await editSchemaJson();
      expect(before).not.toContain("Recovered JSON description");
      expect(listChangedCount).toBe(0);

      // Save authoring.ts referencing a JSON file that does not exist yet -> offline refresh fails cleanly.
      await Bun.write(
        authoring,
        `${template}
import { defineCommand } from "@takten/commands";
import { Schema } from "effect";
import desc from "./command-description.json";
export const commands = [
  defineCommand(
    "test.ping",
    desc.text,
    Schema.Struct({ target: Schema.String }),
    () => {},
  ),
];
`,
      );
      await Bun.sleep(350);
      expect(listChangedCount).toBe(0);

      // Creating the missing JSON file recovers the offline watcher and pushes notifications/tools/list_changed.
      await Bun.write(descriptionFile, JSON.stringify({ text: "Recovered JSON description" }));
      await eventually(
        async () => listChangedCount,
        (count) => count >= 1,
      );
      const after = await editSchemaJson();
      expect(after).toContain("Recovered JSON description");
      expect(errors).toEqual([]);
    } finally {
      await client.close();
    }
  }, 120_000);

  test("offline watcher recovers when a newly created imported JSON is malformed first and then fixed in place", async () => {
    const project = await newProject("mcp-offline-malformed-then-fixed");
    const authoring = join(project, "src/authoring.ts");
    const descriptionFile = join(project, "src/command-description.json");
    const template = await Bun.file(authoring).text();
    const { client, errors } = await connectAgent(project);
    let listChangedCount = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      listChangedCount++;
    });
    const editSchemaJson = async () => {
      const { tools } = await client.listTools();
      return JSON.stringify(tools.find(({ name }) => name === "edit")?.inputSchema ?? null);
    };
    try {
      const before = await editSchemaJson();
      expect(before).not.toContain("Fixed JSON description");
      expect(listChangedCount).toBe(0);

      // 1. Save authoring.ts referencing missing JSON -> first offline load failure.
      await Bun.write(
        authoring,
        `${template}
import { defineCommand } from "@takten/commands";
import { Schema } from "effect";
import desc from "./command-description.json";
export const commands = [
  defineCommand(
    "test.ping",
    desc.text,
    Schema.Struct({ target: Schema.String }),
    () => {},
  ),
];
`,
      );
      await Bun.sleep(350);
      expect(listChangedCount).toBe(0);

      // 2. Create malformed JSON at the same path -> second offline load failure, still no notification.
      await Bun.write(descriptionFile, "{ invalid json");
      await Bun.sleep(350);
      expect(listChangedCount).toBe(0);

      // 3. Fix the same JSON file in place -> content hash changes, recovery succeeds and pushes list_changed.
      await Bun.write(descriptionFile, JSON.stringify({ text: "Fixed JSON description" }));
      await eventually(
        async () => listChangedCount,
        (count) => count >= 1,
      );
      const after = await editSchemaJson();
      expect(after).toContain("Fixed JSON description");
      expect(errors).toEqual([]);
    } finally {
      await client.close();
    }
  }, 120_000);

  test("offline watcher still retries when a dependency is fixed while a prior failed retry is in flight", async () => {
    const project = await newProject("mcp-offline-midflight-fix");
    const authoring = join(project, "src/authoring.ts");
    const descriptionFile = join(project, "src/command-description.json");
    const inFlightSignal = join(temp, "mcp-offline-midflight-signal");
    const releaseGate = join(temp, "mcp-offline-midflight-release");
    await rm(inFlightSignal, { force: true });
    await rm(releaseGate, { force: true });
    const template = await Bun.file(authoring).text();
    const { client, errors } = await connectAgent(project);
    let listChangedCount = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      listChangedCount++;
    });
    const editSchemaJson = async () => {
      const { tools } = await client.listTools();
      return JSON.stringify(tools.find(({ name }) => name === "edit")?.inputSchema ?? null);
    };
    try {
      const before = await editSchemaJson();
      expect(before).not.toContain("Fixed mid-flight description");
      expect(listChangedCount).toBe(0);

      // 1. Save authoring.ts referencing missing JSON -> 1st offline load failure.
      await Bun.write(
        authoring,
        `${template}
import { existsSync, writeFileSync } from "node:fs";
import { defineCommand } from "@takten/commands";
import { Schema } from "effect";
import desc from "./command-description.json";
if (typeof (desc as { readonly text?: unknown }).text !== "string") {
  writeFileSync(${JSON.stringify(inFlightSignal)}, "in-flight");
  while (!existsSync(${JSON.stringify(releaseGate)})) Bun.sleepSync(5);
  throw new Error("missing text field");
}
export const commands = [
  defineCommand(
    "test.ping",
    (desc as { readonly text: string }).text,
    Schema.Struct({ target: Schema.String }),
    () => {},
  ),
];
`,
      );
      await Bun.sleep(350);
      expect(listChangedCount).toBe(0);

      // 2. Create invalid JSON payload -> 2nd failing load pauses at deterministic sync point.
      await Bun.write(descriptionFile, JSON.stringify({}));
      await eventually(
        async () => Bun.file(inFlightSignal).exists(),
        (signaled) => signaled,
      );

      // 3. Fix the JSON file WHILE the 2nd failing load is still in flight, then release it to fail.
      await Bun.write(descriptionFile, JSON.stringify({ text: "Fixed mid-flight description" }));
      await Bun.write(releaseGate, "go");

      await eventually(
        async () => listChangedCount,
        (count) => count >= 1,
      );
      const after = await editSchemaJson();
      expect(after).toContain("Fixed mid-flight description");
      expect(errors).toEqual([]);
    } finally {
      await Bun.write(releaseGate, "go");
      await client.close();
      await rm(inFlightSignal, { force: true });
      await rm(releaseGate, { force: true });
    }
  }, 120_000);

  test("ScopedRuns.closeAll propagates rejection from an in-flight idle close even when it fails while another handle is still closing", async () => {
    const runs = new ScopedRuns<{ readonly id: string }>(20);
    let idleStarted!: () => void;
    const onIdleStarted = new Promise<void>((resolve) => {
      idleStarted = resolve;
    });
    let releaseIdle!: () => void;
    const idleGate = new Promise<void>((resolve) => {
      releaseIdle = resolve;
    });
    let secondStarted!: () => void;
    const onSecondStarted = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let secondClosed = false;

    await Effect.runPromise(
      runs.start(
        Effect.acquireRelease(Effect.succeed({ id: "idle-a" }), () =>
          Effect.promise(async () => {
            idleStarted();
            await idleGate;
            throw new Error("idle close failed");
          }),
        ),
      ),
    );
    await onIdleStarted;
    await Effect.runPromise(
      runs.start(
        Effect.acquireRelease(Effect.succeed({ id: "active-b" }), () =>
          Effect.promise(async () => {
            secondStarted();
            await secondGate;
            secondClosed = true;
          }),
        ),
      ),
    );

    const closingAll = Effect.runPromise(runs.closeAll());
    await onSecondStarted;
    // Let A fail while closeAll is actively awaiting B, then release B.
    releaseIdle();
    await Bun.sleep(20);
    releaseSecond();
    await expect(closingAll).rejects.toThrow("idle close failed");
    expect(secondClosed).toBe(true);
  });
});
