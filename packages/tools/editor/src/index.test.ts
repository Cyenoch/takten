import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findSession } from "@takten/session";
import { Effect, FileSystem, Layer, Path, Stdio, Terminal } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { TestConsole } from "effect/testing";

import { createEditorCommand, openEditor } from "./index";
import { createEditorTestHost } from "./testing";

setDefaultTimeout(30_000);

const TestCliLayer = Layer.mergeAll(
  FileSystem.layerNoop({
    exists: () => Effect.succeed(true),
    stat: () =>
      Effect.succeed({
        type: "Directory",
        mtime: { _tag: "None" },
        atime: { _tag: "None" },
        birthtime: { _tag: "None" },
        dev: 0,
        ino: { _tag: "None" },
        mode: 0o755,
        nlink: { _tag: "None" },
        uid: { _tag: "None" },
        gid: { _tag: "None" },
        rdev: { _tag: "None" },
        size: 0n,
        blksize: { _tag: "None" },
        blocks: { _tag: "None" },
      } as unknown as FileSystem.File.Info),
  }),
  Path.layer,
  Stdio.layerTest({}),
  Layer.succeed(
    Terminal.Terminal,
    Terminal.make({
      columns: Effect.succeed(80),
      rows: Effect.succeed(24),
      size: Effect.die("unused"),
      readInput: Effect.die("unused"),
      readLine: Effect.die("unused"),
      display: () => Effect.void,
    }),
  ),
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() => Effect.die("unused")),
  ),
  TestConsole.layer,
);

let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "takten-editor-cmd-"));
});
afterAll(() => rm(root, { recursive: true, force: true }));

test("openEditor returns { url, token, stop } without #token, and createEditorCommand prints url#token and validates --port", async () => {
  const projectDir = join(root, "demo");
  await Bun.write(join(projectDir, "takten.json"), JSON.stringify({ name: "demo-game" }));
  await Bun.write(
    join(projectDir, "src/main.ts"),
    `import { createApp } from "@takten/core";\nimport { Effect } from "effect";\nexport const inputs = [];\nexport const configure = (options) => Effect.succeed(createApp(options));\n`,
  );
  await Bun.write(
    join(projectDir, "src/authoring.ts"),
    `import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\n`,
  );
  await Bun.write(join(projectDir, "scenes/main.scene"), `{"entities":{}}`);

  const serverEnv = await createEditorTestHost(projectDir);
  const cliEnv = await createEditorTestHost();
  const opened = await openEditor(serverEnv.host, 0);
  try {
    expect(opened.url).not.toContain("#");
    expect(opened.token.length).toBeGreaterThan(0);

    const launches: (string | undefined)[] = [];
    await cliEnv.load(
      createEditorCommand((dir) =>
        Effect.sync(() => {
          launches.push(dir);
        }),
      ),
    );
    for (const args of [["editor"], ["editor", projectDir]]) {
      expect(
        await Effect.runPromise(cliEnv.host.cli.run(args).pipe(Effect.provide(TestCliLayer))),
      ).toBe(0);
    }
    expect(launches).toEqual([undefined, projectDir]);
    const badPortCode = await Effect.runPromise(
      cliEnv.host.cli
        .run(["editor", projectDir, "--port", "70000"])
        .pipe(Effect.provide(TestCliLayer)),
    );
    expect(badPortCode).toBe(2);

    for (const flags of [["--port", "0"], ["--web"]]) {
      const { okCode, lines } = await Effect.runPromise(
        Effect.gen(function* () {
          const code = yield* cliEnv.host.cli.run(["editor", projectDir, ...flags]);
          const logged = yield* TestConsole.logLines;
          return { okCode: code, lines: logged.map((entry) => String(entry)) };
        }).pipe(Effect.provide(TestCliLayer)),
      );
      expect(okCode).toBe(0);
      expect(lines).toContain(`demo-game: ${opened.url}#${opened.token}`);
    }
    expect(launches).toEqual([undefined, projectDir]);
    const stopped = opened.stop!();
    await opened.stop!();
    expect((await findSession(projectDir))?.url).toBeUndefined();
    await stopped;
  } finally {
    await opened.stop?.();
    await cliEnv.dispose();
    await serverEnv.dispose();
  }
});
