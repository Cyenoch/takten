import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BunFileSystem, BunServices } from "@effect/platform-bun";
import { ComponentRegistry } from "../../../scene/src/index";
import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Exit, Fiber, Layer, Option, Scope, Stream } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { TestConsole } from "effect/testing";

import {
  CliExitError,
  CliRegistryService,
  CliUsageError,
  jsonFlag,
  optionalDirArg,
  pathArg,
  portFlag,
  wholeNumberFlag,
} from "./effectCli";
import { definePlugin, PluginHost } from "./effectPlugin";
import { ProjectLoadError, ProjectNotOpenError, ProjectServiceKey } from "./effectProject";
import { DuplicateRegistrationError } from "./effectRegistry";
import {
  PortInUseError,
  ServerServiceKey,
  WS_CLOSE_OUTBOX_OVERFLOW,
  assertPortFreeEffect,
  type EffectSocket,
} from "./effectServer";
import { createHostEffect, ProblemError, problemsOf, ToolHostKey } from "./index";
import { temporaryFolderScoped } from "./tempDir";
import { makeCoalescingWatchQueue, watchFolderStream, WatchStreamError } from "./watchStream";

import { ProjectDocuments } from "../../session/src/documents";
import { CommandsServiceKey, commandsPlugin } from "../../session/src/effectService";

const CliEnvLayer = Layer.mergeAll(BunServices.layer, TestConsole.layer);

function makeTempWorkspace(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeMinimalProject(
  dir: string,
  plugins: readonly { use: string; config?: object }[] = [],
) {
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "src", "main.ts"), "export {};\n");
  writeFileSync(
    join(dir, "takten.json"),
    JSON.stringify(
      {
        name: "Test Game",
        startScene: "assets/main.scene",
        plugins,
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(dir, "assets", "main.scene"),
    JSON.stringify({ kind: "scene", version: 1, entities: {} }, null, 2),
  );
}

describe("effectCli (effect/cli CliRegistryService)", () => {
  test("registers scoped subcommands, parses flags/args, and unregisters on scope close", async () => {
    const received: Array<{
      readonly port: number;
      readonly retries: number;
      readonly entry: string;
      readonly dir: string | undefined;
      readonly json: boolean;
    }> = [];

    const program = Effect.gen(function* () {
      const cli = yield* CliRegistryService;

      const buildCmd = Command.make(
        "build",
        {
          port: portFlag().pipe(Flag.withDefault(3000)),
          retries: wholeNumberFlag("retries", { max: 5 }).pipe(Flag.withDefault(1)),
          json: jsonFlag,
          entry: pathArg("entry", { description: "Entry file" }),
          dir: optionalDirArg({ description: "Project folder" }),
        },
        (parsed) =>
          Effect.sync(() => {
            received.push({
              port: parsed.port,
              retries: parsed.retries,
              entry: parsed.entry,
              dir: Option.getOrUndefined(parsed.dir),
              json: parsed.json,
            });
          }),
      ).pipe(Command.withDescription("Build the project"), Command.withAlias("b"));

      const pluginScope = yield* Scope.make();
      yield* cli.register(buildCmd, "build-plugin").pipe(Scope.provide(pluginScope));

      // Lookup works by canonical name and alias.
      expect(Option.isSome(yield* cli.find("build"))).toBe(true);
      expect(Option.isSome(yield* cli.find("b"))).toBe(true);

      // Duplicate registration by another plugin fails explicitly with DuplicateRegistrationError.
      const dupExit = yield* Effect.exit(
        cli.register(Command.make("build"), "other-plugin").pipe(Scope.provide(pluginScope)),
      );
      expect(Exit.isFailure(dupExit)).toBe(true);
      if (Exit.isFailure(dupExit)) {
        const err = Option.getOrUndefined(
          Exit.isFailure(dupExit) ? Option.some(dupExit.cause) : Option.none(),
        );
        expect(String(err)).toContain("build-plugin");
      }

      // Help output lists registered subcommands and descriptions.
      const help = yield* cli.helpText({ colors: false });
      expect(help).toContain("build");
      expect(help).toContain("Build the project");

      // Shell completion generation includes registered subcommand.
      const zsh = yield* cli.completions("zsh");
      expect(zsh).toContain("#compdef takten");
      expect(zsh).toContain("build");

      // Valid invocation succeeds with exit code 0 and parsed values.
      const code = yield* cli.run([
        "build",
        "--port",
        "8080",
        "--retries",
        "3",
        "--json",
        "src/main.ts",
        "demo",
      ]);
      expect(code).toBe(0);
      expect(received).toEqual([
        {
          port: 8080,
          retries: 3,
          entry: resolve("src/main.ts"),
          dir: resolve("demo"),
          json: true,
        },
      ]);

      // Closing the plugin scope removes both the command and its alias.
      yield* Scope.close(pluginScope, Exit.void);
      expect(Option.isNone(yield* cli.find("build"))).toBe(true);
      expect(Option.isNone(yield* cli.find("b"))).toBe(true);
    }).pipe(Effect.provide(Layer.mergeAll(CliRegistryService.layer, CliEnvLayer)));

    await Effect.runPromise(program);
  });

  test("returns exit code 2 for unknown commands, invalid flags, and CliUsageError; exit code 1 for runtime errors; formats --json errors", async () => {
    const program = Effect.gen(function* () {
      const cli = yield* CliRegistryService;

      const serveCmd = Command.make(
        "serve",
        {
          port: portFlag().pipe(Flag.withDefault(8080)),
          json: jsonFlag,
        },
        () => Effect.void,
      );
      const usageFailCmd = Command.make("bad-usage", { json: jsonFlag }, () =>
        Effect.fail(new CliUsageError({ message: "missing target name" })),
      );
      const runtimeFailCmd = Command.make("boom", { json: jsonFlag }, () =>
        Effect.fail(new Error("[build] compilation failed")),
      );

      yield* cli.register(serveCmd, "core");
      yield* cli.register(usageFailCmd, "core");
      yield* cli.register(runtimeFailCmd, "core");

      // Unknown command -> exit code 2
      expect(yield* cli.run(["no-such-cmd"], { colors: false })).toBe(2);

      // Unknown flag -> exit code 2
      expect(yield* cli.run(["serve", "--unknown-flag"], { colors: false })).toBe(2);

      // Invalid port out of 0..65535 range -> exit code 2
      expect(yield* cli.run(["serve", "--port", "70000"], { colors: false })).toBe(2);

      // Non-integer port -> exit code 2
      expect(yield* cli.run(["serve", "--port", "abc"], { colors: false })).toBe(2);

      // Bare invocation, explicit `--help`, and `help` -> exit code 0
      expect(yield* cli.run([], { colors: false })).toBe(0);
      expect(yield* cli.run(["--help"], { colors: false })).toBe(0);
      expect(yield* cli.run(["help"], { colors: false })).toBe(0);

      // `--json` on invalid flag emits structured JSON on stdout and returns exit code 2
      const beforeJsonLogs = (yield* TestConsole.logLines).length;
      const badJsonCode = yield* cli.run(["serve", "--port", "99999", "--json"]);
      expect(badJsonCode).toBe(2);
      const afterBadLogs = yield* TestConsole.logLines;
      const badPayload = JSON.parse(String(afterBadLogs[beforeJsonLogs])) as {
        ok: boolean;
        problems: Array<{ severity: string; code: string; message: string }>;
      };
      expect(badPayload.ok).toBe(false);
      expect(badPayload.problems[0]?.code).toBe("usage");

      // Handler CliUsageError with `--json` -> exit code 2 + usage problem
      const usageLogIdx = (yield* TestConsole.logLines).length;
      expect(yield* cli.run(["bad-usage", "--json"])).toBe(2);
      const usagePayload = JSON.parse(String((yield* TestConsole.logLines)[usageLogIdx])) as {
        ok: boolean;
        problems: Array<{ severity: string; code: string; message: string }>;
      };
      expect(usagePayload).toEqual({
        ok: false,
        problems: [{ severity: "error", code: "usage", message: "missing target name" }],
      });

      // Handler runtime error with `--json` -> exit code 1 + [build] problem
      const boomLogIdx = (yield* TestConsole.logLines).length;
      expect(yield* cli.run(["boom", "--json"])).toBe(1);
      const boomPayload = JSON.parse(String((yield* TestConsole.logLines)[boomLogIdx])) as {
        ok: boolean;
        problems: Array<{ severity: string; code: string; message: string }>;
      };
      expect(boomPayload).toEqual({
        ok: false,
        problems: [{ severity: "error", code: "build", message: "compilation failed" }],
      });
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(CliRegistryService.layer, CliEnvLayer)));

    await Effect.runPromise(program);
  });

  test("rejects duplicate command alias atomically without leaving command registered", async () => {
    const program = Effect.gen(function* () {
      const cli = yield* CliRegistryService;
      yield* cli.register(Command.make("alpha").pipe(Command.withAlias("a")), "p1");
      const err = yield* Effect.flip(
        cli.register(Command.make("beta").pipe(Command.withAlias("a")), "p2"),
      );
      expect(err).toBeInstanceOf(DuplicateRegistrationError);
      // `beta` must not have been leaked into the registry when alias registration failed.
      expect(Option.isNone(yield* cli.find("beta"))).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(CliRegistryService.layer));

    await Effect.runPromise(program);
  });

  test("rejects reserved 'help' command name and alias atomically (#8)", async () => {
    const program = Effect.gen(function* () {
      const cli = yield* CliRegistryService;

      const nameErr = yield* Effect.flip(cli.register(Command.make("help"), "bad-plugin"));
      expect(nameErr).toBeInstanceOf(DuplicateRegistrationError);
      expect(Option.isNone(yield* cli.find("help"))).toBe(true);

      const aliasErr = yield* Effect.flip(
        cli.register(Command.make("guide").pipe(Command.withAlias("help")), "bad-plugin"),
      );
      expect(aliasErr).toBeInstanceOf(DuplicateRegistrationError);
      expect(Option.isNone(yield* cli.find("guide"))).toBe(true);
      expect(yield* cli.commands()).toEqual([]);

      const help = yield* cli.helpText({ colors: false });
      expect(help).not.toContain("guide");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(CliRegistryService.layer, CliEnvLayer)));

    await Effect.runPromise(program);
  });

  test("aligns --json error formatting with effect/cli boolean parsing for --json=true, --no-json, and -- (#7)", async () => {
    const seen: Array<{ readonly json: boolean; readonly arg: string | undefined }> = [];

    const program = Effect.gen(function* () {
      const cli = yield* CliRegistryService;
      const goCmd = Command.make(
        "go",
        {
          json: jsonFlag,
          target: Argument.String("target").pipe(Argument.optional),
        },
        (parsed) => {
          seen.push({ json: parsed.json, arg: Option.getOrUndefined(parsed.target) });
          return Effect.fail(new CliUsageError({ message: "bad target" }));
        },
      );
      yield* cli.register(goCmd, "core");

      // `go --json=true` -> handler gets json=true, failure emits JSON on stdout and nothing on stderr.
      const logsBeforeTrue = (yield* TestConsole.logLines).length;
      const errsBeforeTrue = (yield* TestConsole.errorLines).length;
      expect(yield* cli.run(["go", "--json=true"], { colors: false })).toBe(2);
      expect(seen.at(-1)).toEqual({ json: true, arg: undefined });
      const logsAfterTrue = yield* TestConsole.logLines;
      expect(logsAfterTrue.length).toBe(logsBeforeTrue + 1);
      expect((yield* TestConsole.errorLines).length).toBe(errsBeforeTrue);
      expect(JSON.parse(String(logsAfterTrue[logsBeforeTrue]))).toEqual({
        ok: false,
        problems: [{ severity: "error", code: "usage", message: "bad target" }],
      });

      // `go -- --json` -> `--json` is a positional argument, NOT a flag; failure emits human format on stderr, NOT JSON on stdout.
      const logsBeforeSep = (yield* TestConsole.logLines).length;
      const errsBeforeSep = (yield* TestConsole.errorLines).length;
      expect(yield* cli.run(["go", "--", "--json"], { colors: false })).toBe(2);
      expect(seen.at(-1)).toEqual({ json: false, arg: "--json" });
      expect((yield* TestConsole.logLines).length).toBe(logsBeforeSep);
      expect((yield* TestConsole.errorLines).length).toBe(errsBeforeSep + 1);

      // `go --json=false`, `go --json false`, and `go --no-json` -> handler gets json=false; failure emits human format on stderr.
      for (const argv of [
        ["go", "--json=false"],
        ["go", "--json", "false"],
        ["go", "--no-json"],
      ] as const) {
        const logsBeforeFalse = (yield* TestConsole.logLines).length;
        const errsBeforeFalse = (yield* TestConsole.errorLines).length;
        expect(yield* cli.run(argv, { colors: false })).toBe(2);
        expect(seen.at(-1)).toEqual({ json: false, arg: undefined });
        expect((yield* TestConsole.logLines).length).toBe(logsBeforeFalse);
        expect((yield* TestConsole.errorLines).length).toBe(errsBeforeFalse + 1);
      }

      // `go --json demo` and `go --json FALSE` -> case-sensitive non-literal next token stays positional while json=true.
      for (const word of ["demo", "FALSE"] as const) {
        const logsBeforePos = (yield* TestConsole.logLines).length;
        const errsBeforePos = (yield* TestConsole.errorLines).length;
        expect(yield* cli.run(["go", "--json", word], { colors: false })).toBe(2);
        expect(seen.at(-1)).toEqual({ json: true, arg: word });
        const logsAfterPos = yield* TestConsole.logLines;
        expect(logsAfterPos.length).toBe(logsBeforePos + 1);
        expect((yield* TestConsole.errorLines).length).toBe(errsBeforePos);
        expect(JSON.parse(String(logsAfterPos[logsBeforePos]))).toEqual({
          ok: false,
          problems: [{ severity: "error", code: "usage", message: "bad target" }],
        });
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(CliRegistryService.layer, CliEnvLayer)));

    await Effect.runPromise(program);
  });

  test("supports silent CliExitError, CliRunOptions.print, and problemsOf unwrapping ProjectLoadError", async () => {
    const printed: string[] = [];
    const program = Effect.gen(function* () {
      const cli = yield* CliRegistryService;
      yield* cli.register(
        Command.make("silent", { json: jsonFlag }, () =>
          Effect.fail(new CliExitError({ code: 1, message: "" })),
        ),
        "core",
      );
      yield* cli.register(
        Command.make("bad-project", { json: jsonFlag }, () =>
          Effect.fail(
            new ProjectLoadError({
              dir: "/tmp/game",
              cause: new ProblemError("invalid orientation", [
                {
                  severity: "error",
                  code: "project",
                  file: "takten.json",
                  path: "/orientation",
                  message: "must be landscape or portrait",
                },
              ]),
              message: "invalid orientation",
            }),
          ),
        ),
        "core",
      );

      // Empty-message CliExitError exits silently without emitting a duplicate JSON line.
      const beforeSilent = (yield* TestConsole.logLines).length;
      expect(yield* cli.run(["silent", "--json"], { print: (line) => printed.push(line) })).toBe(1);
      expect(printed).toEqual([]);
      expect((yield* TestConsole.logLines).length).toBe(beforeSilent);

      // `print` sink receives unwrapped ProjectLoadError -> ProblemError payload directly.
      expect(
        yield* cli.run(["bad-project", "--json"], { print: (line) => printed.push(line) }),
      ).toBe(1);
      expect(printed).toHaveLength(1);
      expect(JSON.parse(printed[0]!)).toEqual({
        ok: false,
        problems: [
          {
            severity: "error",
            code: "project",
            file: "takten.json",
            path: "/orientation",
            message: "must be landscape or portrait",
          },
        ],
      });

      expect(
        problemsOf(
          new ProjectLoadError({
            dir: "/tmp/game",
            cause: new Error("[project] missing entry"),
            message: "[project] missing entry",
          }),
        ),
      ).toEqual([{ severity: "error", code: "project", message: "missing entry" }]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(CliRegistryService.layer, CliEnvLayer)));

    await Effect.runPromise(program);
  });

  test("createHostEffect exposes ToolHostKey inside PluginHost baseContext and portFlag supports default", async () => {
    let observedPort = -1;
    const program = Effect.scoped(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        const cmdPlugin = definePlugin({
          name: "editor-cmd",
          requires: [ToolHostKey],
          layer: () =>
            Layer.effectDiscard(
              Effect.gen(function* () {
                const toolHost = yield* ToolHostKey;
                yield* toolHost.cli.register(
                  Command.make("serve", { port: portFlag({ default: 4310 }) }, ({ port }) =>
                    Effect.sync(() => {
                      observedPort = port;
                    }),
                  ),
                  "editor-cmd",
                );
              }),
            ),
        });
        yield* host.host.load({ plugin: cmdPlugin });
        expect(yield* host.cli.run(["serve"])).toBe(0);
        expect(observedPort).toBe(4310);
        expect(Option.isSome(yield* host.serviceOption(ToolHostKey))).toBe(true);
        expect(yield* host.service(ToolHostKey)).toBe(host);
      }),
    ).pipe(Effect.provide(CliEnvLayer));

    await Effect.runPromise(program);
  });
});

describe("tempDir (temporaryFolderScoped)", () => {
  test("creates a temp directory and removes it on normal scope close", async () => {
    let createdDir = "";
    const program = Effect.scoped(
      Effect.gen(function* () {
        createdDir = yield* temporaryFolderScoped("engine-temp-ok-");
        expect(existsSync(createdDir)).toBe(true);
        writeFileSync(join(createdDir, "nested.txt"), "hello");
      }),
    ).pipe(Effect.provide(BunFileSystem.layer));

    await Effect.runPromise(program);
    expect(createdDir.length).toBeGreaterThan(0);
    expect(existsSync(createdDir)).toBe(false);
  });

  test("removes the temp directory when the scoped effect fails", async () => {
    let createdDir = "";
    const program = Effect.scoped(
      Effect.gen(function* () {
        createdDir = yield* temporaryFolderScoped("engine-temp-err-");
        expect(existsSync(createdDir)).toBe(true);
        writeFileSync(join(createdDir, "data.txt"), "will be cleaned");
        return yield* Effect.fail(new Error("simulated failure"));
      }),
    ).pipe(Effect.provide(BunFileSystem.layer));

    const exit = await Effect.runPromiseExit(program);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(createdDir.length).toBeGreaterThan(0);
    expect(existsSync(createdDir)).toBe(false);
  });
});

describe("watchStream (watchFolderStream)", () => {
  test("emits real file changes and stops the watcher cleanly on scope close", async () => {
    const dir = makeTempWorkspace("engine-watch-stream-");
    try {
      const program = Effect.gen(function* () {
        const scope = yield* Scope.make();
        const received = yield* Deferred.make<ReadonlySet<string>>();

        const fiber = yield* watchFolderStream(dir).pipe(
          Stream.runForEach((batch) => Deferred.succeed(received, batch.paths).pipe(Effect.asVoid)),
          Effect.forkIn(scope),
        );

        // Give the forked fiber a tick to start `watchFolder`, then mutate a file.
        yield* Effect.sleep("40 millis");
        writeFileSync(join(dir, "hello.txt"), "v1");

        const paths = yield* Deferred.await(received).pipe(Effect.timeout("2 seconds"));
        expect(paths.has("hello.txt")).toBe(true);

        // Closing the scope interrupts the fiber and stops the OS watcher cleanly.
        yield* Scope.close(scope, Exit.void);
        const fiberExit = yield* Fiber.await(fiber);
        expect(Exit.isFailure(fiberExit)).toBe(true);
      });

      await Effect.runPromise(program);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails explicitly with WatchStreamError when the target directory does not exist", async () => {
    const missing = join(tmpdir(), `engine-watch-missing-${crypto.randomUUID()}`);
    const exit = await Effect.runPromiseExit(Stream.runDrain(watchFolderStream(missing)));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err = exit.cause.reasons.find((r) => r._tag === "Fail");
      expect(err?._tag).toBe("Fail");
      if (err?._tag === "Fail") {
        expect(err.error).toBeInstanceOf(WatchStreamError);
      }
    }
  });
  test("a slow consumer takes every offered batch merged into one, with no backlog behind it", async () => {
    const program = Effect.gen(function* () {
      const queue = yield* makeCoalescingWatchQueue();
      for (const file of ["first.txt", "second.txt", "third.txt"]) {
        queue.offer(new Set([file]), [{ file, kind: "created" }]);
      }
      const merged = yield* queue.subscription.take;
      expect([...merged.paths]).toEqual(["first.txt", "second.txt", "third.txt"]);
      const extra = yield* Effect.exit(queue.subscription.take.pipe(Effect.timeout("20 millis")));
      expect(Exit.isFailure(extra)).toBe(true);
    });
    await Effect.runPromise(program);
  });
});

describe("effectProject (ProjectServiceKey + PluginHost)", () => {
  const HostLayer = PluginHost.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(CliRegistryService.layer, ServerServiceKey.layer, ProjectServiceKey.layer),
    ),
  );

  test("fails with ProjectNotOpenError before open, loads/reloads/unloads project plugins, and dispatches watch batches", async () => {
    const dir = makeTempWorkspace("engine-effect-project-");
    const pluginFile = join(dir, "my-plugin.ts");
    const markerFile = join(dir, "plugin-events.log");

    writeFileSync(
      pluginFile,
      `
import { appendFileSync } from "node:fs";
import { Effect, Layer, Schema } from "effect";
import { definePlugin } from "@takten/tools-host/plugins";

export default definePlugin({
  name: "sample-project-plugin",
  Config: Schema.Struct({ tag: Schema.String }),
  layer: (config) =>
    Layer.effectDiscard(
      Effect.acquireRelease(
        Effect.sync(() => appendFileSync(${JSON.stringify(markerFile)}, "start:" + config.tag + "\\n")),
        () => Effect.sync(() => appendFileSync(${JSON.stringify(markerFile)}, "stop:" + config.tag + "\\n")),
      ),
    ),
});
`,
    );
    writeMinimalProject(dir, [{ use: "./my-plugin.ts", config: { tag: "v1" } }]);

    try {
      const program = Effect.gen(function* () {
        const projectService = yield* ProjectServiceKey;
        const host = yield* PluginHost;

        // `current` fails before open.
        const beforeErr = yield* Effect.flip(projectService.current);
        expect(beforeErr).toBeInstanceOf(ProjectNotOpenError);

        // Open project -> loads plugin into PluginHost.
        const opened = yield* projectService.open(dir);
        expect(opened.config.name).toBe("Test Game");
        expect(yield* projectService.loadedPlugins()).toEqual(["sample-project-plugin"]);
        expect(yield* host.loaded()).toEqual(["sample-project-plugin"]);

        // Scoped watch listener & PubSub subscription receive real file changes.
        const listenerSeen = yield* Deferred.make<ReadonlySet<string>>();
        const sub = yield* projectService.subscribe();
        const watchScope = yield* Scope.make();
        yield* projectService
          .watch((batch) => {
            if (batch.paths.has("note.txt")) {
              return Deferred.succeed(listenerSeen, batch.paths).pipe(Effect.asVoid);
            }
            return Effect.void;
          }, "test-watcher")
          .pipe(Scope.provide(watchScope));

        writeFileSync(join(dir, "note.txt"), "hello");
        const fromListener = yield* Deferred.await(listenerSeen).pipe(Effect.timeout("2 seconds"));
        expect(fromListener.has("note.txt")).toBe(true);
        const fromSub = yield* sub.take.pipe(Effect.timeout("2 seconds"));
        expect(fromSub.paths.has("note.txt")).toBe(true);
        yield* Scope.close(watchScope, Exit.void);

        // Refresh on an unrelated file is a no-op (`false`).
        expect(yield* projectService.refresh(new Set(["note.txt"]))).toBe(false);

        // Update takten.json config and refresh -> reloads plugin cleanly.
        writeMinimalProject(dir, [{ use: "./my-plugin.ts", config: { tag: "v2" } }]);
        expect(yield* projectService.refresh(new Set(["takten.json"]))).toBe(true);
        expect(yield* projectService.loadedPlugins()).toEqual(["sample-project-plugin"]);

        // Close unloads project plugins and returns state to Closed.
        yield* projectService.close();
        expect(yield* projectService.loadedPlugins()).toEqual([]);
        expect(yield* host.loaded()).toEqual([]);
        const afterCloseErr = yield* Effect.flip(projectService.current);
        expect(afterCloseErr).toBeInstanceOf(ProjectNotOpenError);
      }).pipe(Effect.scoped, Effect.provide(HostLayer));

      await Effect.runPromise(program);

      const events = (await Bun.file(markerFile).text()).trim().split("\n");
      expect(events).toEqual(["start:v1", "stop:v1", "start:v2", "stop:v2"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("retries refresh after a plugin bundle/import failure once a newly referenced missing file is added (#5)", async () => {
    const dir = makeTempWorkspace("engine-effect-proj-refresh-retry-");
    mkdirSync(join(dir, "plugins"), { recursive: true });
    const pluginPath = join(dir, "plugins", "a.ts");

    writeFileSync(
      pluginPath,
      `
import { Effect, Layer } from "effect";
import { definePlugin, ServerServiceKey } from "@takten/tools-host";

export default definePlugin({
  name: "retry-plugin",
  requires: [ServerServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const server = yield* ServerServiceKey;
        yield* server.route("/ver", () => new Response("v1"), "retry-plugin");
      }),
    ),
});
`,
    );
    writeMinimalProject(dir, [{ use: "./plugins/a.ts" }]);

    try {
      const program = Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          yield* host.project.open(dir);
          const listening = yield* host.server.listen({ port: 0, hostname: "127.0.0.1" });
          const readVer = () =>
            Effect.promise(() => fetch(`${listening.url}ver`).then((r) => r.text()));

          expect(yield* readVer()).toBe("v1");

          // Edit plugin to import a file that does not exist yet -> refresh fails, old v1 stays active.
          writeFileSync(
            pluginPath,
            `
import { Effect, Layer } from "effect";
import { definePlugin, ServerServiceKey } from "@takten/tools-host";
import { VERSION } from "./missing";

export default definePlugin({
  name: "retry-plugin",
  requires: [ServerServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const server = yield* ServerServiceKey;
        yield* server.route("/ver", () => new Response(VERSION), "retry-plugin");
      }),
    ),
});
`,
          );
          const failExit = yield* Effect.exit(host.project.refresh(new Set(["plugins/a.ts"])));
          expect(Exit.isFailure(failExit)).toBe(true);
          expect(yield* readVer()).toBe("v1");

          // Create the missing file and refresh with ONLY the new file's watch path -> must retry and load v2.
          writeFileSync(join(dir, "plugins", "missing.ts"), `export const VERSION = "v2";\n`);
          expect(yield* host.project.refresh(new Set(["plugins/missing.ts"]))).toBe(true);
          expect(yield* readVer()).toBe("v2");

          // Once recovered, unrelated file changes no longer trigger a reload.
          expect(yield* host.project.refresh(new Set(["unrelated.txt"]))).toBe(false);
        }),
      );
      await Effect.runPromise(program);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("exposes project.current to project plugins during open() layer startup and rolls back on failure", async () => {
    const dir = makeTempWorkspace("engine-effect-proj-current-during-open-");
    const seenFile = join(dir, "seen-root.txt");

    writeFileSync(
      join(dir, "reader.ts"),
      `
import { writeFileSync } from "node:fs";
import { Effect, Layer } from "effect";
import { definePlugin, ProjectServiceKey } from "@takten/tools-host";

export default definePlugin({
  name: "reader",
  requires: [ProjectServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const project = yield* ProjectServiceKey;
        const current = yield* project.current;
        writeFileSync(${JSON.stringify(seenFile)}, current.root);
      }),
    ),
});
`,
    );
    writeMinimalProject(dir, [{ use: "./reader.ts" }]);

    try {
      const program = Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          const opened = yield* host.project.open(dir);
          expect(yield* Effect.promise(() => Bun.file(seenFile).text())).toBe(opened.root);
        }),
      );
      await Effect.runPromise(program);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("unloads all earlier plugins and closes old watcher when a later plugin finalizer throws during project switch (#1)", async () => {
    const dirA = makeTempWorkspace("engine-effect-proj-a-");
    const dirB = makeTempWorkspace("engine-effect-proj-b-");
    const stopLog = join(dirA, "stops.log");

    writeFileSync(
      join(dirA, "one.ts"),
      `
import { appendFileSync } from "node:fs";
import { Effect, Layer } from "effect";
import { definePlugin } from "@takten/tools-host/plugins";

export default definePlugin({
  name: "one",
  layer: () =>
    Layer.effectDiscard(
      Effect.acquireRelease(
        Effect.void,
        () => Effect.sync(() => appendFileSync(${JSON.stringify(stopLog)}, "one-stopped\\n")),
      ),
    ),
});
`,
    );
    writeFileSync(
      join(dirA, "two.ts"),
      `
import { Effect, Layer } from "effect";
import { definePlugin } from "@takten/tools-host/plugins";

export default definePlugin({
  name: "two",
  layer: () =>
    Layer.effectDiscard(
      Effect.acquireRelease(
        Effect.void,
        () => Effect.die(new Error("two-finalizer-boom")),
      ),
    ),
});
`,
    );
    writeMinimalProject(dirA, [{ use: "./one.ts" }, { use: "./two.ts" }]);
    writeMinimalProject(dirB, []);

    try {
      const program = Effect.gen(function* () {
        const projectService = yield* ProjectServiceKey;
        const host = yield* PluginHost;

        yield* projectService.open(dirA);
        expect(yield* host.loaded()).toEqual(["one", "two"]);

        const receivedAfterSwitch: string[] = [];
        yield* projectService.watch((batch) => {
          for (const path of batch.paths) receivedAfterSwitch.push(path);
        }, "probe");

        // Switching to dirB fails due to `two`'s finalizer defect,
        // but `one` and dirA's watcher MUST both be completely torn down.
        const switchExit = yield* Effect.exit(projectService.open(dirB));
        expect(Exit.isFailure(switchExit)).toBe(true);

        expect(yield* projectService.loadedPlugins()).toEqual([]);
        expect(yield* host.loaded()).toEqual([]);
        const currentErr = yield* Effect.flip(projectService.current);
        expect(currentErr).toBeInstanceOf(ProjectNotOpenError);

        // Old watcher must be closed and must not emit events from dirA.
        receivedAfterSwitch.length = 0;
        writeFileSync(join(dirA, "after-fail.txt"), "should-not-fire");
        yield* Effect.sleep("150 millis");
        expect(receivedAfterSwitch).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(HostLayer));

      await Effect.runPromise(program);
      expect((await Bun.file(stopLog).text()).trim()).toBe("one-stopped");
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  test("closes old watcher even when close() is interrupted while a plugin finalizer awaits a latch (#1)", async () => {
    const dir = makeTempWorkspace("engine-effect-proj-interrupt-");
    const enteredFile = join(dir, "entered.txt");

    // Plugin whose finalizer explicitly allows interruption while awaiting a never-resolving latch.
    writeFileSync(
      join(dir, "blocking.ts"),
      `
import { writeFileSync } from "node:fs";
import { Deferred, Effect, Layer } from "effect";
import { definePlugin } from "@takten/tools-host/plugins";

export default definePlugin({
  name: "blocking",
  layer: () =>
    Layer.effectDiscard(
      Effect.acquireRelease(Effect.void, () =>
        Effect.gen(function* () {
          writeFileSync(${JSON.stringify(enteredFile)}, "entered");
          const latch = yield* Deferred.make<void>();
          yield* Effect.interruptible(Deferred.await(latch));
        }),
      ),
    ),
});
`,
    );
    writeMinimalProject(dir, [{ use: "./blocking.ts" }]);

    try {
      const program = Effect.gen(function* () {
        const projectService = yield* ProjectServiceKey;
        const host = yield* PluginHost;

        yield* projectService.open(dir);

        const observed: string[] = [];
        yield* projectService.watch((batch) => {
          for (const path of batch.paths) observed.push(path);
        }, "probe");

        const closeFiber = yield* Effect.forkChild(projectService.close());
        // Wait until the plugin finalizer is inside its latch wait.
        for (let i = 0; i < 40 && !existsSync(enteredFile); i++) {
          yield* Effect.sleep("10 millis");
        }
        expect(existsSync(enteredFile)).toBe(true);

        // Interrupting close() must still close the old watcher and mark project Closed.
        yield* Fiber.interrupt(closeFiber);
        expect(yield* host.loaded()).toEqual([]);
        expect(yield* projectService.loadedPlugins()).toEqual([]);

        // A second close() is a clean no-op, and writes to `changed.txt` must not fire.
        yield* projectService.close();
        observed.length = 0;
        writeFileSync(join(dir, "changed.txt"), "stale");
        yield* Effect.sleep("150 millis");
        expect(observed).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(HostLayer));

      await Effect.runPromise(program);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("coalesces multiple watch rounds for a slow subscriber without dropping paths (#9)", async () => {
    const dir = makeTempWorkspace("engine-effect-proj-coalesce-");
    writeMinimalProject(dir);

    try {
      const program = Effect.gen(function* () {
        const projectService = yield* ProjectServiceKey;
        yield* projectService.open(dir);

        const fastSub = yield* projectService.subscribe();
        const slowSub = yield* projectService.subscribe();

        const waitForFile = (name: string) =>
          Effect.gen(function* () {
            while (true) {
              const batch = yield* fastSub.take.pipe(Effect.timeout("2 seconds"));
              if (batch.paths.has(name)) return;
            }
          });

        // Drive 3 separate settled watch rounds confirmed by `fastSub` while `slowSub` has not pulled once.
        writeFileSync(join(dir, "first.txt"), "1");
        yield* waitForFile("first.txt");
        writeFileSync(join(dir, "second.txt"), "2");
        yield* waitForFile("second.txt");
        writeFileSync(join(dir, "third.txt"), "3");
        yield* waitForFile("third.txt");

        // A single `take` on the slow subscriber receives all three coalesced paths in ONE batch.
        // (The OS may still report a late event for the last write, so what follows is not asserted here.)
        const merged = yield* slowSub.take.pipe(Effect.timeout("2 seconds"));
        expect(merged.paths.has("first.txt")).toBe(true);
        expect(merged.paths.has("second.txt")).toBe(true);
        expect(merged.paths.has("third.txt")).toBe(true);

        yield* projectService.close();
      }).pipe(Effect.scoped, Effect.provide(HostLayer));

      await Effect.runPromise(program);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("effectServer (ServerServiceKey)", () => {
  test("registers/unregisters HTTP routes, enforces loopback Host guard, and releases port on scope close", async () => {
    const program = Effect.gen(function* () {
      const serverService = yield* ServerServiceKey;

      const serverScope = yield* Scope.make();
      const listening = yield* serverService
        .listen({ port: 0, hostname: "127.0.0.1" })
        .pipe(Scope.provide(serverScope));

      // While listening, assertPortFreeEffect rejects the active port with PortInUseError.
      const inUseErr = yield* Effect.flip(
        assertPortFreeEffect({ port: listening.port, hostname: "127.0.0.1" }),
      );
      expect(inUseErr).toBeInstanceOf(PortInUseError);

      // Register scoped exact + wildcard routes.
      const routeScope = yield* Scope.make();
      yield* serverService
        .route("/ping", () => new Response("pong"), "ping-plugin")
        .pipe(Scope.provide(routeScope));
      yield* serverService
        .route("/files/*", (_req, rest) => new Response(`file:${rest}`), "files-plugin")
        .pipe(Scope.provide(routeScope));

      // Duplicate route fails with DuplicateRegistrationError naming existing owner.
      const dupErr = yield* Effect.flip(
        serverService
          .route("/ping", () => new Response("other"), "other-plugin")
          .pipe(Scope.provide(routeScope)),
      );
      expect(dupErr).toBeInstanceOf(DuplicateRegistrationError);
      expect(dupErr.existingOwner).toBe("ping-plugin");

      const pingRes = yield* Effect.promise(() => fetch(`${listening.url}ping`));
      expect(pingRes.status).toBe(200);
      expect(yield* Effect.promise(() => pingRes.text())).toBe("pong");

      const fileRes = yield* Effect.promise(() => fetch(`${listening.url}files/a/b.png`));
      expect(fileRes.status).toBe(200);
      expect(yield* Effect.promise(() => fileRes.text())).toBe("file:a/b.png");

      // DNS-rebinding Host header is rejected with 403 on loopback server.
      const hostileRes = yield* Effect.promise(() =>
        fetch(`${listening.url}ping`, { headers: { Host: "evil.example" } }),
      );
      expect(hostileRes.status).toBe(403);

      // Closing routeScope removes the routes (returns 404).
      yield* Scope.close(routeScope, Exit.void);
      const goneRes = yield* Effect.promise(() => fetch(`${listening.url}ping`));
      expect(goneRes.status).toBe(404);

      // Closing serverScope stops Bun.serve and frees the port.
      const boundPort = listening.port;
      yield* Scope.close(serverScope, Exit.void);
      yield* assertPortFreeEffect({ port: boundPort, hostname: "127.0.0.1" });
    }).pipe(Effect.provide(ServerServiceKey.layer));

    await Effect.runPromise(program);
  });

  test("registers WebSocket route and closes active sockets with 1001 when route scope closes", async () => {
    const program = Effect.gen(function* () {
      const serverService = yield* ServerServiceKey;
      const serverScope = yield* Scope.make();
      const listening = yield* serverService
        .listen({ port: 0, hostname: "127.0.0.1" })
        .pipe(Scope.provide(serverScope));

      const wsScope = yield* Scope.make();
      yield* serverService
        .socket<{ readonly id: string }>(
          "/ws",
          {
            upgrade: () => ({ id: "client-1" }),
            message: (socket, msg) => socket.send(`echo:${socket.data.id}:${String(msg)}`),
          },
          "ws-plugin",
        )
        .pipe(Scope.provide(wsScope));

      const wsUrl = listening.url.replace("http://", "ws://") + "ws";
      const opened = yield* Deferred.make<void>();
      const echoed = yield* Deferred.make<string>();
      const closed = yield* Deferred.make<number>();

      const client = new WebSocket(wsUrl);
      client.addEventListener("open", () => {
        void Effect.runPromise(Deferred.succeed(opened, undefined));
        client.send("hi");
      });
      client.addEventListener("message", (event) => {
        void Effect.runPromise(Deferred.succeed(echoed, String(event.data)));
      });
      client.addEventListener("close", (event) => {
        void Effect.runPromise(Deferred.succeed(closed, event.code));
      });

      yield* Deferred.await(opened).pipe(Effect.timeout("2 seconds"));
      expect(yield* Deferred.await(echoed).pipe(Effect.timeout("2 seconds"))).toBe(
        "echo:client-1:hi",
      );

      // Unloading the WS route closes active client connections with 1001.
      yield* Scope.close(wsScope, Exit.void);
      expect(yield* Deferred.await(closed).pipe(Effect.timeout("2 seconds"))).toBe(1001);

      yield* Scope.close(serverScope, Exit.void);
    }).pipe(Effect.provide(ServerServiceKey.layer));

    await Effect.runPromise(program);
  });

  test("enforces maxQueuedMessages and maxQueuedBytes on WebSocket outbox (fail-closed 1009) and cleans up on close", async () => {
    const net = await import("node:net");
    const program = Effect.gen(function* () {
      const serverService = yield* ServerServiceKey;
      const serverScope = yield* Scope.make();
      const listening = yield* serverService
        .listen({ port: 0, hostname: "127.0.0.1" })
        .pipe(Scope.provide(serverScope));

      // 1. Single frame exceeding `maxQueuedBytes` fails closed with 1009, notifies `close` once, and ignores subsequent sends.
      let closeCallbacks1 = 0;
      let capturedServerSock1: EffectSocket<{ readonly tag: string }> | null = null;
      const wsScope = yield* Scope.make();
      yield* serverService
        .socket<{ readonly tag: string }>(
          "/ws-byte-cap",
          {
            maxQueuedMessages: 4,
            maxQueuedBytes: 128,
            upgrade: () => ({ tag: "byte-cap" }),
            open: (sock) => {
              capturedServerSock1 = sock;
            },
            message: (sock, msg) => {
              if (String(msg) === "trigger-byte-overflow") {
                sock.send("X".repeat(256));
                // Subsequent sends after fail-closed MUST be no-ops without throwing or re-triggering close!
                sock.send("after-overflow-ignored");
              }
            },
            close: () => {
              closeCallbacks1 += 1;
            },
          },
          "ws-byte-cap-plugin",
        )
        .pipe(Scope.provide(wsScope));

      const closeEvent1 = yield* Deferred.make<{ code: number; reason: string }>();
      const received1: string[] = [];
      const ws1 = new WebSocket(`${listening.url.replace("http://", "ws://")}ws-byte-cap`);
      ws1.addEventListener("open", () => {
        ws1.send("trigger-byte-overflow");
      });
      ws1.addEventListener("message", (ev) => {
        received1.push(String(ev.data));
      });
      ws1.addEventListener("close", (ev) => {
        void Effect.runPromise(Deferred.succeed(closeEvent1, { code: ev.code, reason: ev.reason }));
      });

      const closed1 = yield* Deferred.await(closeEvent1).pipe(Effect.timeout("2 seconds"));
      expect(closed1.code).toBe(WS_CLOSE_OUTBOX_OVERFLOW);
      expect(closed1.reason).toContain("limit");
      expect(received1).toEqual([]);
      expect(closeCallbacks1).toBe(1);
      capturedServerSock1!.send("still-noop-after-close");
      expect(closeCallbacks1).toBe(1);

      // 2. Backpressure queue exceeding `maxQueuedMessages` (via paused TCP reader saturating kernel buffer)
      //    fails closed immediately, clears outbox, invokes `close` once, and rejects post-close sends!
      let closeCallbacks2 = 0;
      let serverSock2: EffectSocket<{ readonly tag: string }> | null = null;
      const serverOpen2 = yield* Deferred.make<void>();
      yield* serverService
        .socket<{ readonly tag: string }>(
          "/ws-msg-cap",
          {
            maxQueuedMessages: 3,
            maxQueuedBytes: 8 * 1024 * 1024,
            upgrade: () => ({ tag: "msg-cap" }),
            open: (sock) => {
              serverSock2 = sock;
              void Effect.runPromise(Deferred.succeed(serverOpen2, undefined));
            },
            close: () => {
              closeCallbacks2 += 1;
            },
          },
          "ws-msg-cap-plugin",
        )
        .pipe(Scope.provide(wsScope));

      const port = listening.port;
      const rawTcp = net.connect({ host: "127.0.0.1", port }, () => {
        const wsKey = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
        rawTcp.write(
          [
            "GET /ws-msg-cap HTTP/1.1",
            `Host: 127.0.0.1:${port}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Version: 13",
            `Sec-WebSocket-Key: ${wsKey}`,
            "",
            "",
          ].join("\r\n"),
        );
      });
      // Pause TCP reads so kernel send/recv buffers fill up and uWebSockets enters backpressure (`rc === -1`)!
      rawTcp.pause();

      try {
        yield* Deferred.await(serverOpen2).pipe(Effect.timeout("2 seconds"));
        const chunk = "P".repeat(256 * 1024);
        for (let i = 0; i < 96; i++) {
          serverSock2!.send(chunk);
          if (closeCallbacks2 > 0) break;
        }
        expect(closeCallbacks2).toBe(1);
        // Further sends after overflow must be strict no-ops and never re-fire `close`!
        serverSock2!.send("after-msg-cap-overflow");
        serverSock2!.close(1000, "idempotent");
        expect(closeCallbacks2).toBe(1);
      } finally {
        rawTcp.destroy();
      }

      yield* Scope.close(wsScope, Exit.void);
      yield* Scope.close(serverScope, Exit.void);
    }).pipe(Effect.provide(ServerServiceKey.layer));

    await Effect.runPromise(program);
  });
});

describe("tools/session effectService (CommandsServiceKey + commandsPlugin)", () => {
  const HostLayer = PluginHost.layer.pipe(Layer.provideMerge(ProjectServiceKey.layer));

  test("wires ProjectDocuments into ProjectServiceKey watcher and stops watching when plugin unloads", async () => {
    const dir = makeTempWorkspace("engine-effect-commands-");
    writeMinimalProject(dir);

    try {
      const program = Effect.gen(function* () {
        const projectService = yield* ProjectServiceKey;
        const host = yield* PluginHost;

        const project = yield* projectService.open(dir);
        const documents = yield* Effect.promise(() =>
          ProjectDocuments.open(project, { registry: new ComponentRegistry() }, () => undefined),
        );

        const changedCalls: Array<readonly string[]> = [];
        const notified = yield* Deferred.make<readonly string[]>();
        const origFilesChanged = documents.filesChanged.bind(documents);
        documents.filesChanged = async (paths) => {
          const list = [...paths];
          changedCalls.push(list);
          await origFilesChanged(paths);
          if (list.includes("assets/main.scene")) {
            await Effect.runPromise(Deferred.succeed(notified, list));
          }
        };

        yield* host.load({ plugin: commandsPlugin, config: { documents } });
        const svc = yield* host.getService(CommandsServiceKey);
        expect(Option.isSome(svc)).toBe(true);
        if (Option.isSome(svc)) {
          expect(svc.value.documents).toBe(documents);
        }

        // Modifying a scene on disk feeds into `documents.filesChanged`.
        writeFileSync(
          join(dir, "assets", "main.scene"),
          JSON.stringify({ kind: "scene", version: 1, entities: { hero: {} } }, null, 2),
        );
        const seen = yield* Deferred.await(notified).pipe(Effect.timeout("2 seconds"));
        expect(seen).toContain("assets/main.scene");

        // Unloading commandsPlugin stops forwarding subsequent disk changes.
        yield* host.unload("commands");
        expect(Option.isNone(yield* host.getService(CommandsServiceKey))).toBe(true);

        const countAfterUnload = changedCalls.length;
        writeFileSync(
          join(dir, "assets", "main.scene"),
          JSON.stringify({ kind: "scene", version: 1, entities: { hero: {}, boss: {} } }, null, 2),
        );
        yield* Effect.sleep("150 millis");
        expect(changedCalls.length).toBe(countAfterUnload);

        yield* projectService.close();
      }).pipe(Effect.scoped, Effect.provide(HostLayer));

      await Effect.runPromise(program);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
