import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test, vi } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rename, rm, rmdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Layer, Option, Scope } from "effect";

import {
  assertPortFreeEffect,
  catchUpAfterActivity,
  createHostEffect,
  definePlugin,
  mergeFileChanges,
  ServerServiceKey,
  watchFolder,
  type FileChange,
  type WatchProblem,
} from "./index";
import { remainingChromeTempEntries } from "../tests/chromeTemp";
import { pendingWatchCatchUps } from "./watchDiagnostics";

setDefaultTimeout(30_000);

/** Outside the repository: a project may not depend on its node_modules. */
let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-host-test-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

async function newProject(name: string, files: Record<string, string>, plugins: unknown[]) {
  const root = join(temp, name);
  const all = { "src/main.ts": "", ...files, "takten.json": JSON.stringify({ name, plugins }) };
  for (const [path, text] of Object.entries(all)) await Bun.write(join(root, path), text);
  return root;
}

const GREETER = `
import { Effect, Layer, Schema } from "effect";
import { Command } from "effect/cli";
import {
  CliRegistryService,
  definePlugin,
  ProjectServiceKey,
  ServerServiceKey,
} from "@takten/tools-host";
import { greeting } from "./greeting";

export default definePlugin({
  name: "greeter",
  Config: Schema.Struct({
    to: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("world"))),
  }),
  requires: [CliRegistryService, ServerServiceKey, ProjectServiceKey],
  layer: (config) =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const server = yield* ServerServiceKey;
        const project = yield* ProjectServiceKey;
        yield* cli.register(
          Command.make("greet", {}, () => Effect.void),
          "greeter",
        );
        yield* server.route("/greet", () => new Response(greeting + " " + config.to), "greeter");
        yield* project.watch((batch) => {
          (globalThis as unknown as { watched: string[] }).watched.push(...batch.paths);
        }, "greeter");
      }),
    ),
});
`;

test("a project plugin can be changed and removed while the tools run, and leaves nothing behind", async () => {
  const watched: string[] = [];
  Object.assign(globalThis, { watched });
  const root = await newProject(
    "lifecycle",
    { "plugins/greeter.ts": GREETER, "plugins/greeting.ts": `export const greeting = "hello";` },
    [{ use: "./plugins/greeter.ts", config: { to: "egg" } }],
  );

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.project.open(root);
        const server = yield* host.server.listen({ port: 0, hostname: "localhost" });

        const greet = () =>
          Effect.promise(async () => {
            const response = await fetch(new URL("/greet", server.url));
            return response.status === 200 ? response.text() : response.status;
          });
        const changeSeen = (path: string) =>
          Effect.promise(() =>
            expect
              .poll(() => watched.includes(path), {
                interval: 10,
                timeout: 15_000,
                message: `watch event: ${path}`,
              })
              .toBe(true),
          );

        expect(yield* greet()).toBe("hello egg");
        expect(Option.isSome(yield* host.cli.find("greet"))).toBe(true);

        yield* Effect.promise(() =>
          Bun.write(join(root, "plugins/greeting.ts"), `export const greeting = "bye";`),
        );
        yield* changeSeen("plugins/greeting.ts");
        yield* host.project.refresh(new Set(["plugins/greeting.ts"]));
        expect(yield* greet()).toBe("bye egg");

        // Syntax error keeps the currently running plugin alive instead of taking it down.
        yield* Effect.promise(() =>
          Bun.write(join(root, "plugins/greeting.ts"), `export const = ;`),
        );
        const syntaxErr = yield* Effect.flip(
          host.project.refresh(new Set(["plugins/greeting.ts"])),
        );
        expect(syntaxErr.message).toContain("plugins/greeting.ts:1:");
        expect(yield* greet()).toBe("bye egg");

        yield* Effect.promise(() =>
          Bun.write(join(root, "plugins/greeting.ts"), `export const greeting = "again";`),
        );
        yield* host.project.refresh(new Set(["plugins/greeting.ts"]));
        expect(yield* greet()).toBe("again egg");

        yield* Effect.promise(() =>
          Bun.write(join(root, "takten.json"), JSON.stringify({ name: "lifecycle" })),
        );
        yield* host.project.refresh(new Set(["takten.json"]));
        expect(yield* greet()).toBe(404);
        expect(Option.isNone(yield* host.cli.find("greet"))).toBe(true);
        yield* Effect.sleep("200 millis");
        watched.length = 0;
        yield* Effect.promise(() => Bun.write(join(root, "src/main.ts"), "1;"));
        yield* Effect.sleep("300 millis");
        expect(watched).toEqual([]);
      }),
    ),
  );
});

test("what the process prints into a file of the project is no change", async () => {
  const root = await newProject("printed", {}, []);
  const script = `import { watchFolder } from ${JSON.stringify(join(import.meta.dir, "watch.ts"))};
watchFolder(${JSON.stringify(root)}, (paths) => {
  console.log([...paths].join());
  console.error("seen");
  if (paths.has("src/main.ts")) setTimeout(() => process.exit(), 500);
});
console.log("ready");`;
  await Bun.write(join(temp, "watch.ts"), script);
  const [out, errors] = ["out.txt", "errors"].map((name) => Bun.file(join(root, name)));
  const child = Bun.spawn([process.execPath, join(temp, "watch.ts")], {
    stdout: out!,
    stderr: errors!,
  });
  await expect
    .poll(async () => (await out!.text()).includes("ready"), {
      interval: 10,
      timeout: 15_000,
      message: "watcher child ready",
    })
    .toBe(true);
  await Bun.sleep(300);
  await Bun.write(join(root, "src/main.ts"), "1;");
  await child.exited;
  const lines = (await out!.text()).trim().split("\n");
  // The OS may still report the project's own creation in the same batch.
  expect(lines.at(-1)?.split(",")).toContain("src/main.ts");
  expect(lines.join()).not.toMatch(/out\.txt|errors/);
});

test("a log that is written in the project is no change", async () => {
  const root = await newProject("output", {}, []);
  const seen: string[] = [];
  const stop = watchFolder(root, (paths) => seen.push(...paths));
  try {
    await Bun.sleep(200);
    seen.length = 0;
    await Bun.write(join(root, "dev.log"), "the build failed");
    await Bun.sleep(300);
    await Bun.write(join(root, "src/main.ts"), "1;");
    await expect
      .poll(() => seen.includes("src/main.ts"), {
        interval: 10,
        timeout: 15_000,
        message: "src/main.ts watch event",
      })
      .toBe(true);
    expect(seen).not.toContain("dev.log");
  } finally {
    stop();
  }
});

test("watchFolder distinguishes created, changed, and deleted files", async () => {
  const root = await newProject("watch-kinds", {}, []);
  const batches: FileChange[][] = [];
  const stop = watchFolder(root, (_paths, changes) => batches.push([...changes]));
  const waitForChange = async (file: string, kind: FileChange["kind"]) => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (batches.some((batch) => batch.some((c) => c.file === file && c.kind === kind))) return;
      await Bun.sleep(15);
    }
    throw new Error(`Timed out waiting for ${kind} ${file}; saw ${JSON.stringify(batches)}`);
  };
  try {
    await Bun.sleep(200);
    batches.length = 0;

    await Bun.write(join(root, "src/added.ts"), "export const a = 1;\n");
    await waitForChange("src/added.ts", "created");

    batches.length = 0;
    await Bun.write(join(root, "src/added.ts"), "export const a = 2;\n");
    await waitForChange("src/added.ts", "changed");

    batches.length = 0;
    await rm(join(root, "src/added.ts"));
    await waitForChange("src/added.ts", "deleted");

    expect(
      mergeFileChanges(
        [
          { file: "src/new.ts", kind: "created" },
          { file: "src/tmp.ts", kind: "created" },
          { file: "src/edit.ts", kind: "changed" },
        ],
        [
          { file: "src/new.ts", kind: "changed" },
          { file: "src/tmp.ts", kind: "deleted" },
          { file: "src/edit.ts", kind: "deleted" },
        ],
      ),
    ).toEqual([
      { file: "src/edit.ts", kind: "deleted" },
      { file: "src/new.ts", kind: "created" },
    ]);
  } finally {
    stop();
  }
});

test("watchFolder reports what changed while other watchers of the process opened and closed", async () => {
  const root = await newProject("watch-churn", {}, []);
  const others = join(temp, "watch-churn-others");
  await mkdir(others, { recursive: true });
  const changes: FileChange[] = [];
  const stop = watchFolder(root, (_paths, batch) => changes.push(...batch));
  const expected: FileChange[] = [];
  try {
    await Bun.sleep(200);
    // Nothing changes in it after the others are done, which would make it look again.
    for (let i = 0; i < 20; i++) {
      watchFolder(others, () => {})();
      if (i >= 10) continue;
      await Bun.write(join(root, `n${i}.ts`), "x");
      expected.push({ file: `n${i}.ts`, kind: "created" });
    }
    const deadline = Date.now() + 15_000;
    const seen = () =>
      expected.every((c) => changes.some((d) => d.file === c.file && d.kind === c.kind));
    while (Date.now() < deadline && !seen()) await Bun.sleep(15);
    for (const change of expected) expect(changes).toContainEqual(change);
  } finally {
    stop();
  }
});

test("watchFolder reports only what changed when the system repeats the events of files written before", async () => {
  const root = await newProject("watch-repeat", { "src/a.ts": "a", "src/b.ts": "b" }, []);
  const others = join(temp, "watch-repeat-others");
  await mkdir(others, { recursive: true });
  const changes: FileChange[] = [];
  const stop = watchFolder(root, (_paths, batch) => changes.push(...batch));
  try {
    // Each start of the stream again repeats what it saw before.
    for (let i = 0; i < 5; i++) {
      watchFolder(others, () => {})();
      await Bun.sleep(50);
    }
    await Bun.write(join(root, "src/c.ts"), "c");
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !changes.some(({ file }) => file === "src/c.ts")) {
      await Bun.sleep(15);
    }
    await Bun.sleep(200);
    expect(changes).toEqual([{ file: "src/c.ts", kind: "created" }]);
  } finally {
    stop();
  }
});

test("watchFolder schedules no catch-up after a catch-up closed the last watcher", async () => {
  const root = await newProject("watch-last-close", {}, []);
  let calls = 0;
  const stop = watchFolder(root, () => {
    calls++;
    stop();
  });
  // While the stream starts again for this watcher, only a catch-up sees it.
  await Bun.write(join(root, "src/a.ts"), "a");
  for (const deadline = Date.now() + 15_000; calls === 0 && Date.now() < deadline;) {
    await Bun.sleep(5);
  }
  await Bun.sleep(0);
  expect(calls).toBe(1);
  expect(pendingWatchCatchUps()).toBe(0);
});

test("two watchers of one folder both see a change, and closing one leaves the other watching", async () => {
  const root = await newProject("watch-shared", {}, []);
  const seenA: string[] = [];
  const seenB: string[] = [];
  const stopA = watchFolder(root, (_paths, changes) => seenA.push(...changes.map((c) => c.file)));
  const stopB = watchFolder(root, (_paths, changes) => seenB.push(...changes.map((c) => c.file)));
  const until = async (done: () => boolean) => {
    for (const deadline = Date.now() + 15_000; !done() && Date.now() < deadline;)
      await Bun.sleep(10);
  };
  try {
    await Bun.write(join(root, "src/one.ts"), "1");
    await until(() => seenA.includes("src/one.ts") && seenB.includes("src/one.ts"));
    expect(seenA).toContain("src/one.ts");
    expect(seenB).toContain("src/one.ts");

    stopA();
    await Bun.write(join(root, "src/two.ts"), "2");
    await until(() => seenB.includes("src/two.ts"));
    expect(seenB).toContain("src/two.ts");
    expect(seenA).not.toContain("src/two.ts");
  } finally {
    stopB();
  }
});

test.if(process.platform === "darwin")(
  "churn in ignored folders such as node_modules and .git starts no catch-up",
  async () => {
    const root = await newProject("watch-ignored-churn", {}, []);
    const stop = watchFolder(root, () => {});
    try {
      // The catch-ups that follow opening end on their own.
      for (
        const deadline = Date.now() + 10_000;
        pendingWatchCatchUps() !== 0 && Date.now() < deadline;
      ) {
        await Bun.sleep(50);
      }
      expect(pendingWatchCatchUps()).toBe(0);
      for (let i = 0; i < 20; i++) {
        await Bun.write(join(root, "node_modules/pkg", `f${i}.js`), String(i));
        await Bun.write(join(root, ".git", "index"), String(i));
        await Bun.sleep(50);
      }
      expect(pendingWatchCatchUps()).toBe(0);
    } finally {
      stop();
    }
  },
);

test.if(process.platform === "darwin")(
  "watchFolder keeps detecting edits while only disk scans see activity",
  async () => {
    const root = await newProject("watch-silent", {}, []);
    const file = join(root, "src/main.ts");
    const changes: FileChange[] = [];
    // Keep native events queued until both writes and the catch-ups have finished.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    let stop: (() => void) | undefined;
    try {
      stop = watchFolder(root, (_paths, batch) => changes.push(...batch));
      catchUpAfterActivity();
      vi.advanceTimersByTime(5_000);
      writeFileSync(file, "first");
      vi.advanceTimersByTime(1_000);
      writeFileSync(file, "second");
      vi.runAllTimers();
      expect(changes).toEqual([
        { file: "src/main.ts", kind: "changed" },
        { file: "src/main.ts", kind: "changed" },
      ]);
    } finally {
      stop?.();
      vi.useRealTimers();
    }
  },
);

test("watchFolder handles file-to-directory and directory-to-file swaps in one batch", async () => {
  const root = await newProject(
    "watch-swap",
    {
      "src/reviewSwap.ts": "export const v = 1;\n",
      "src/dirSwap/index.ts": "export const a = 1;\n",
      "src/dirSwap/nested/b.ts": "export const b = 2;\n",
    },
    [],
  );
  const batches: FileChange[][] = [];
  const stop = watchFolder(root, (_paths, changes) => batches.push([...changes]));
  const waitForChanges = async (expected: readonly FileChange[]) => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const all = batches.flat();
      if (expected.every((exp) => all.some((c) => c.file === exp.file && c.kind === exp.kind))) {
        return;
      }
      await Bun.sleep(15);
    }
    throw new Error(
      `Timed out waiting for ${JSON.stringify(expected)}; saw ${JSON.stringify(batches)}`,
    );
  };
  try {
    await Bun.sleep(200);
    batches.length = 0;

    const fileSwap = join(root, "src/reviewSwap.ts");
    await rm(fileSwap);
    await mkdir(fileSwap);
    await Bun.write(join(fileSwap, "index.ts"), "export const v = 2;\n");
    await waitForChanges([
      { file: "src/reviewSwap.ts", kind: "deleted" },
      { file: "src/reviewSwap.ts/index.ts", kind: "created" },
    ]);

    batches.length = 0;
    const dirSwap = join(root, "src/dirSwap");
    await rm(dirSwap, { recursive: true });
    await Bun.write(dirSwap, "replaced-with-file\n");
    await waitForChanges([
      { file: "src/dirSwap/index.ts", kind: "deleted" },
      { file: "src/dirSwap/nested/b.ts", kind: "deleted" },
      { file: "src/dirSwap", kind: "created" },
    ]);
  } finally {
    stop();
  }
});

test("watchFolder emits no event when a file is created, edited, and deleted before flush", async () => {
  const root = await newProject("watch-ephemeral", {}, []);
  const batches: FileChange[][] = [];
  const stop = watchFolder(root, (_paths, changes) => {
    batches.push([...changes]);
  });
  try {
    await Bun.sleep(200);
    batches.length = 0;

    const transient = join(root, "src/ephemeral.ts");
    await Bun.write(transient, "export const x = 1;\n");
    await Bun.write(transient, "export const x = 2;\n");
    await rm(transient);
    await Bun.sleep(250);

    await Bun.write(join(root, "src/sentinel.ts"), "export const ok = true;\n");
    const deadline = Date.now() + 15_000;
    while (
      Date.now() < deadline &&
      !batches.some((b) => b.some((c) => c.file === "src/sentinel.ts" && c.kind === "created"))
    ) {
      await Bun.sleep(15);
    }
    expect(batches.flat().some((c) => c.file === "src/ephemeral.ts")).toBe(false);
    expect(batches.flat().some((c) => c.file === "src/sentinel.ts" && c.kind === "created")).toBe(
      true,
    );
  } finally {
    stop();
  }
});

test("watchFolder on .takten sees generated file deletions while ignoring dot-prefixed temp files", async () => {
  const root = await newProject(
    "watch-engine-dir",
    { ".takten/documents.ts": "export const documents = {};\n" },
    [],
  );
  const projectChanges: FileChange[] = [];
  const engineChanges: FileChange[] = [];
  const stopProject = watchFolder(root, (_paths, changes) => projectChanges.push(...changes));
  const stopEngine = watchFolder(join(root, ".takten"), (_paths, changes) =>
    engineChanges.push(...changes),
  );
  try {
    await Bun.sleep(200);
    projectChanges.length = 0;
    engineChanges.length = 0;

    await Bun.write(join(root, ".takten/.takten-999-tmp"), "tmp");
    await rm(join(root, ".takten/documents.ts"));

    const deadline = Date.now() + 15_000;
    while (
      Date.now() < deadline &&
      !engineChanges.some((c) => c.file === "documents.ts" && c.kind === "deleted")
    ) {
      await Bun.sleep(15);
    }
    expect(engineChanges).toContainEqual({ file: "documents.ts", kind: "deleted" });
    expect(engineChanges.some((c) => c.file.includes(".takten-999-tmp"))).toBe(false);
    expect(projectChanges.some((c) => c.file.includes(".takten"))).toBe(false);
  } finally {
    stopProject();
    stopEngine();
  }
});

test("watchFolder catches directory replaced by a new tree with the same file names", async () => {
  const root = await newProject(
    "watch-dir-replace-same-names",
    { "src/mod/a.ts": "export const v = 1;\n", "src/mod/sub/b.ts": "export const b = 1;\n" },
    [],
  );
  const replacement = join(temp, "watch-dir-replace-incoming");
  await Bun.write(join(replacement, "a.ts"), "export const v = 2;\n");
  await Bun.write(join(replacement, "sub/b.ts"), "export const b = 2;\n");

  const batches: FileChange[][] = [];
  const stop = watchFolder(root, (_paths, changes) => batches.push([...changes]));
  try {
    await Bun.sleep(200);
    batches.length = 0;

    const target = join(root, "src/mod");
    const backup = join(temp, "watch-dir-replace-old");
    await rename(target, backup);
    await rename(replacement, target);

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const all = batches.flat();
      if (
        all.some((c) => c.file === "src/mod/a.ts" && c.kind === "changed") &&
        all.some((c) => c.file === "src/mod/sub/b.ts" && c.kind === "changed")
      ) {
        break;
      }
      await Bun.sleep(15);
    }
    const all = batches.flat();
    expect(all).toContainEqual({ file: "src/mod/a.ts", kind: "changed" });
    expect(all).toContainEqual({ file: "src/mod/sub/b.ts", kind: "changed" });
  } finally {
    stop();
  }
});

test("watchFolder catches case-only file and directory renames on case-insensitive APFS", async () => {
  const root = await newProject(
    "watch-case-rename",
    { "src/Hero.ts": "export const hero = 1;\n", "src/Props/item.ts": "export const item = 1;\n" },
    [],
  );
  const batches: FileChange[][] = [];
  const stop = watchFolder(root, (_paths, changes) => batches.push([...changes]));
  try {
    await Bun.sleep(200);
    batches.length = 0;

    await rename(join(root, "src/Hero.ts"), join(root, "src/hero.ts"));
    await rename(join(root, "src/Props"), join(root, "src/props"));

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const all = batches.flat();
      if (
        all.some((c) => c.file === "src/Hero.ts" && c.kind === "deleted") &&
        all.some((c) => c.file === "src/hero.ts" && c.kind === "created") &&
        all.some((c) => c.file === "src/Props/item.ts" && c.kind === "deleted") &&
        all.some((c) => c.file === "src/props/item.ts" && c.kind === "created")
      ) {
        break;
      }
      await Bun.sleep(15);
    }
    const all = batches.flat();
    expect(all).toContainEqual({ file: "src/Hero.ts", kind: "deleted" });
    expect(all).toContainEqual({ file: "src/hero.ts", kind: "created" });
    expect(all).toContainEqual({ file: "src/Props/item.ts", kind: "deleted" });
    expect(all).toContainEqual({ file: "src/props/item.ts", kind: "created" });
  } finally {
    stop();
  }
});

test("watchFolder never follows directory symlinks, keeps known state across EACCES (reported once), and surfaces ELOOP without crashing", async () => {
  const outsideDir = join(temp, "watch-symlink-outside");
  await Bun.write(join(outsideDir, "outside.ts"), "export const x = 1;\n");
  const root = await newProject(
    "watch-symlink-eacces",
    {
      "src/secret/keep.ts": "export const secret = 1;\n",
      "src/ok.ts": "export const ok = 1;\n",
    },
    [],
  );
  await symlink(outsideDir, join(root, "src/linkedDir"));
  await symlink("loopSelf", join(root, "src/loopSelf"));

  const problems: WatchProblem[] = [];
  const batches: FileChange[][] = [];
  const stop = watchFolder(root, (_paths, changes) => batches.push([...changes]), {
    onProblem: (problem) => problems.push(problem),
  });
  const secretDir = join(root, "src/secret");
  try {
    await Bun.sleep(200);
    batches.length = 0;

    expect(batches.flat().some((c) => c.file.includes("linkedDir"))).toBe(false);
    expect(problems.some((p) => p.path === "src/loopSelf" && p.code === "ELOOP")).toBe(true);

    await chmod(secretDir, 0o000);
    await Bun.write(join(root, "src/ok.ts"), "export const ok = 2;\n");
    await Bun.sleep(250);
    await Bun.write(join(root, "src/ok.ts"), "export const ok = 3;\n");
    await Bun.sleep(250);

    const eaccesReports = problems.filter((p) => p.path === "src/secret" && p.code === "EACCES");
    expect(eaccesReports.length).toBe(1);
    expect(
      batches.flat().some((c) => c.file === "src/secret/keep.ts" && c.kind === "deleted"),
    ).toBe(false);
  } finally {
    await chmod(secretDir, 0o755).catch(() => {});
    stop();
  }
});

test("watchFolder with includeDirs: ['.takten'] tracks .takten files while ignoring atomic temp files inside it", async () => {
  const root = await newProject(
    "watch-include-engine",
    { ".takten/documents.ts": "export const documents = {};\n" },
    [],
  );
  const batches: FileChange[][] = [];
  const stop = watchFolder(root, (_paths, changes) => batches.push([...changes]), {
    includeDirs: [".takten"],
  });
  try {
    await Bun.sleep(200);
    batches.length = 0;

    await Bun.write(join(root, ".takten/.takten-999-tmp"), "tmp");
    await rm(join(root, ".takten/documents.ts"));

    const deadline = Date.now() + 15_000;
    while (
      Date.now() < deadline &&
      !batches.some((b) => b.some((c) => c.file === ".takten/documents.ts" && c.kind === "deleted"))
    ) {
      await Bun.sleep(15);
    }
    expect(batches.flat()).toContainEqual({ file: ".takten/documents.ts", kind: "deleted" });
    expect(batches.flat().some((c) => c.file.includes(".takten-999-tmp"))).toBe(false);
  } finally {
    stop();
  }
});

describe("a plugin that cannot load", () => {
  const load = async (name: string, files: Record<string, string>, plugins: unknown[]) => {
    const root = await newProject(name, files, plugins);
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          const exit = yield* Effect.exit(host.project.open(root));
          const message = Exit.isFailure(exit)
            ? (() => {
                const err = exit.cause.reasons.find((r) => r._tag === "Fail");
                return err && err._tag === "Fail"
                  ? String((err.error as Error).message)
                  : String(exit.cause);
              })()
            : "";
          const halfFound = Option.isSome(yield* host.cli.find("half"));
          return { root, message, halfFound };
        }),
      ),
    );
  };

  test("names the plugin, the config file and every wrong field", async () => {
    const { root, message } = await load(
      "config",
      { "plugins/greeter.ts": GREETER, "plugins/greeting.ts": `export const greeting = "";` },
      [{ use: "./plugins/greeter.ts", config: { to: 1 } }],
    );
    expect(message).toContain("greeter");
    expect(message).toContain(join(root, "takten.json"));
    expect(message).toContain("config.to: ");
  });

  test("leaves nothing behind when it fails half-way", async () => {
    const { halfFound, message } = await load(
      "throws",
      {
        "plugins/bad.ts": `
import { Effect, Layer } from "effect";
import { Command } from "effect/cli";
import { CliRegistryService, definePlugin } from "@takten/tools-host";

export default definePlugin({
  name: "./plugins/bad.ts",
  requires: [CliRegistryService],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        yield* cli.register(Command.make("half", {}, () => Effect.void), "./plugins/bad.ts");
        return yield* Effect.fail(new Error("no luck"));
      }),
    ),
});`,
      },
      [{ use: "./plugins/bad.ts" }],
    );
    expect(message).toContain("no luck");
    expect(halfFound).toBe(false);
  });

  test("is an error when it requires a service that does not exist", async () => {
    const { message } = await load(
      "inject",
      {
        "plugins/bad.ts": `
import { Context, Layer } from "effect";
import { definePlugin } from "@takten/tools-host";

class MissingKey extends Context.Service<MissingKey, {}>()("clli") {}
export default definePlugin({
  name: "./plugins/bad.ts",
  requires: [MissingKey],
  layer: () => Layer.empty,
});`,
      },
      [{ use: "./plugins/bad.ts" }],
    );
    expect(message).toContain("clli");
  });

  test("is named when it wants something another plugin already has", async () => {
    const makePlugin = (name: string) => `
import { Effect, Layer } from "effect";
import { Command } from "effect/cli";
import { CliRegistryService, definePlugin } from "@takten/tools-host";

export default definePlugin({
  name: ${JSON.stringify(name)},
  requires: [CliRegistryService],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        yield* cli.register(Command.make("same", {}, () => Effect.void), ${JSON.stringify(name)});
      }),
    ),
});`;
    const { message } = await load(
      "same",
      {
        "plugins/a.ts": makePlugin("./plugins/a.ts"),
        "plugins/b.ts": makePlugin("./plugins/b.ts"),
      },
      [{ use: "./plugins/a.ts" }, { use: "./plugins/b.ts" }],
    );
    expect(message).toMatch(/b\.ts" adds the command "same".*a\.ts"/);
  });

  test("is an error when its layer fails asynchronously", async () => {
    const { message } = await load(
      "rejects",
      {
        "plugins/bad.ts": `
import { Effect, Layer } from "effect";
import { definePlugin } from "@takten/tools-host";

export default definePlugin({
  name: "./plugins/bad.ts",
  layer: () =>
    Layer.effectDiscard(
      Effect.tryPromise({
        try: () => Promise.reject(new Error("late")),
        catch: (cause) => cause,
      }),
    ),
});`,
      },
      [{ use: "./plugins/bad.ts" }],
    );
    expect(message).toContain("./plugins/bad.ts");
    expect(message).toContain("late");
  });

  test("is never downloaded", async () => {
    const missing = await load("missing", {}, [{ use: "is-odd" }]);
    expect(missing.message).toContain("is not installed");
    const nested = await load(
      "nested",
      {
        "plugins/uses.ts": `import isOdd from "is-odd";\nexport const plugin = { layer: () => isOdd(1) };`,
      },
      [{ use: "./plugins/uses.ts" }],
    );
    expect(nested.message).toContain(`package "is-odd" is not installed`);
  });
});

test("an installed package is found from the project and shares the packages of the host", async () => {
  const root = await newProject("installed", {}, [
    { use: "engine-plugin-x", config: { name: "x" } },
  ]);
  const dir = join(root, "node_modules/engine-plugin-x");
  await mkdir(dir, { recursive: true });
  await Bun.write(join(dir, "package.json"), `{"name":"engine-plugin-x","main":"index.js"}`);
  await Bun.write(
    join(dir, "index.js"),
    `import { Effect, Layer, Schema } from "effect";
import { Command } from "effect/cli";
import { CliRegistryService, definePlugin } from "@takten/tools-host";

export default definePlugin({
  name: "engine-plugin-x",
  Config: Schema.Struct({ name: Schema.String }),
  requires: [CliRegistryService],
  layer: ({ name }) =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        yield* cli.register(Command.make(name, {}, () => Effect.void), "engine-plugin-x");
      }),
    ),
});`,
  );
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.project.open(root);
        expect(Option.isSome(yield* host.cli.find("x"))).toBe(true);
      }),
    ),
  );
});

test("a port that another program listens on is refused", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const hostScope = yield* Scope.make();
      const host = yield* createHostEffect().pipe(Scope.provide(hostScope));
      const listenScope = yield* Scope.make();
      const server = yield* host.server
        .listen({ hostname: "localhost", port: 0 })
        .pipe(Scope.provide(listenScope));
      const port = server.port;

      const err = yield* Effect.flip(assertPortFreeEffect({ hostname: "localhost", port }));
      expect(err.message).toContain(`localhost:${port}`);

      yield* Scope.close(listenScope, Exit.void);
      yield* assertPortFreeEffect({ hostname: "localhost", port });
      yield* Scope.close(hostScope, Exit.void);
    }),
  );
});

test("connectTcp and assertPortFreeEffect handle bracketed IPv6 literals and detach pre-connect error listeners", async () => {
  const { connectTcp } = await import("./index");
  await Effect.runPromise(
    Effect.gen(function* () {
      const hostScope = yield* Scope.make();
      const host = yield* createHostEffect().pipe(Scope.provide(hostScope));
      const listenScope = yield* Scope.make();
      const server = yield* host.server
        .listen({ hostname: "::1", port: 0 })
        .pipe(Scope.provide(listenScope));
      const bracketed = "[::1]";

      const err = yield* Effect.flip(
        assertPortFreeEffect({ hostname: bracketed, port: server.port }),
      );
      expect(err.message).toContain(`[::1]:${server.port}`);

      const socket = yield* Effect.promise(() =>
        connectTcp({ host: bracketed, port: server.port }),
      );
      expect(socket.listenerCount("error")).toBe(0);
      const emitted = yield* Effect.promise(
        () =>
          new Promise<string>((resolve) => {
            socket.once("error", (error) => resolve(error.message));
            socket.emit("error", new Error("post-connect-failure"));
          }),
      );
      expect(emitted).toBe("post-connect-failure");
      socket.destroy();

      yield* Scope.close(listenScope, Exit.void);
      yield* assertPortFreeEffect({ hostname: bracketed, port: server.port });
      yield* Scope.close(hostScope, Exit.void);
    }),
  );
});

test("a socket endpoint can refuse a connection, and closes its connections when unloaded", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        const received: unknown[] = [];
        const wsPlugin = definePlugin({
          name: "ws-test",
          requires: [ServerServiceKey],
          layer: () =>
            Layer.effectDiscard(
              Effect.gen(function* () {
                const server = yield* ServerServiceKey;
                yield* server.socket<{ user: string }>(
                  "/live",
                  {
                    upgrade: (request) =>
                      request.headers.get("origin") === "http://localhost"
                        ? { user: "egg" }
                        : new Response("wrong origin", { status: 403 }),
                    message: (socket, message) => {
                      received.push(message);
                      socket.send(`${socket.data.user}: ${message}`);
                    },
                  },
                  "ws-test",
                );
              }),
            ),
        });
        yield* host.host.load({ plugin: wsPlugin });
        const server = yield* host.server.listen({ port: 0, hostname: "localhost" });

        const url = new URL("/live", server.url);
        expect(
          (yield* Effect.promise(() => fetch(url, { headers: { Origin: "http://evil" } }))).status,
        ).toBe(403);

        const socket = new WebSocket(url.href.replace("http", "ws"), {
          headers: { Origin: "http://localhost" },
        } as never);
        yield* Effect.promise(
          () => new Promise((resolve) => socket.addEventListener("open", resolve)),
        );
        const reply = new Promise((resolve) =>
          socket.addEventListener("message", (e) => resolve(e.data)),
        );
        socket.send("hi");
        expect(yield* Effect.promise(() => reply)).toBe("egg: hi");

        const closed = new Promise((resolve) => socket.addEventListener("close", resolve));
        yield* host.host.unload("ws-test");
        yield* Effect.promise(() => closed);
        expect((yield* Effect.promise(() => fetch(url))).status).toBe(404);
      }),
    ),
  );
});

test("a server on this machine does not answer for the name of a website that points here", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.server.route("/secret", () => new Response("the code of the project"));
        const { url } = yield* host.server.listen({ port: 0, hostname: "localhost" });
        const { port } = new URL(url);
        const ask = (hostname: string) =>
          Effect.promise(async () => {
            const response = await fetch(new URL("/secret", url), {
              headers: { Host: `${hostname}:${port}` },
            });
            return response.status;
          });
        expect(yield* ask("evil.example")).toBe(403);
        for (const hostname of ["localhost", "127.0.0.1", "[::1]"]) {
          expect(yield* ask(hostname)).toBe(200);
        }
      }),
    ),
  );
});

const chromeTempModule = JSON.stringify(join(import.meta.dir, "../tests/chromeTemp.ts"));

test("Chrome cleanup distinguishes Linux scratch files and directories from profiles, sockets and links", async () => {
  const root = await mkdtemp(join(temp, "chrome-filter-"));
  const helper = "com.google.Chrome.scoped_dir.Gkez8L";
  const socket = "com.google.Chrome.scoped_dir.Abc123";
  const profile = "engine-chrome-Abc123";
  for (const name of [helper, socket, profile]) await mkdir(join(root, name));
  await Bun.write(join(root, socket, "SingletonSocket"), "");
  await Bun.write(join(root, ".com.google.Chrome.LQTboS"), "");
  const hiddenSocket = ".org.chromium.Chromium.Abc123";
  const link = ".com.google.Chrome.SK981K";
  await mkdir(join(root, hiddenSocket));
  await Bun.write(join(root, hiddenSocket, "SingletonSocket"), "");
  await symlink(profile, join(root, link));
  expect((await remainingChromeTempEntries(root, "linux")).sort()).toEqual(
    [socket, profile, hiddenSocket, link].sort(),
  );
});

test("the browser and its profile are gone once the last view is closed, and a later view gets new ones", async () => {
  const TMPDIR = await mkdtemp(join(temp, "views-"));
  const file = join(temp, "views.ts");
  const host = JSON.stringify(join(import.meta.dir, "index.ts"));
  await Bun.write(
    file,
    `import { openWebView } from ${host};
import { remainingChromeTempEntries } from ${chromeTempModule};
const size = { width: 100, height: 100 };
for (let i = 0; i < 2; i++) {
  const first = await openWebView(size);
  {
    await using second = await openWebView(size);
    await second.navigate("data:text/html,page");
  }
  await first.navigate("data:text/html,still here");
  first.close();
  console.log((await remainingChromeTempEntries(process.env.TMPDIR)).length);
}`,
  );
  const child = Bun.spawn([process.execPath, file], {
    env: { ...process.env, TMPDIR, NO_COLOR: "1", FORCE_COLOR: "0" },
    stdout: "pipe",
  });
  expect(await new Response(child.stdout).text()).toBe("0\n0\n");
  expect(await child.exited).toBe(0);
}, 30_000);

async function runIsolatedCleanups(steps: ReadonlyArray<() => Promise<void>>): Promise<void> {
  let firstError: unknown;
  for (const step of steps) {
    try {
      await step();
    } catch (err) {
      firstError ??= err;
    }
  }
  if (firstError !== undefined) throw firstError;
}

test("Chrome leaves no folder of its own once the last view is closed", async () => {
  let TMPDIR: string | undefined;
  let MAC_CHROMIUM_TMPDIR: string | undefined;
  try {
    TMPDIR = await mkdtemp(join(temp, "chrome-"));
    MAC_CHROMIUM_TMPDIR = await mkdtemp("/tmp/tkc-");
    const file = join(temp, "chrome.ts");
    const host = JSON.stringify(join(import.meta.dir, "index.ts"));
    await Bun.write(
      file,
      `import { readdirSync, readlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { openWebView } from ${host};
import { remainingChromeTempEntries } from ${chromeTempModule};
const view = await openWebView({ width: 100, height: 100, chrome: true });
await view.navigate("data:text/html,page");
const profile = readdirSync(process.env.TMPDIR).find((n) => n.startsWith("engine-chrome-"))!;
console.log(dirname(readlinkSync(join(process.env.TMPDIR, profile, "SingletonSocket"))));
view.close();
console.log((await remainingChromeTempEntries(process.env.TMPDIR)).length);`,
    );
    const child = Bun.spawn([process.execPath, file], {
      env: { ...process.env, TMPDIR, MAC_CHROMIUM_TMPDIR, NO_COLOR: "1", FORCE_COLOR: "0" },
      stdout: "pipe",
    });
    const [socketFolder, left] = (await new Response(child.stdout).text()).trim().split("\n");
    expect(await child.exited).toBe(0);
    expect(left).toBe("0");
    expect(existsSync(socketFolder!)).toBe(false);
  } finally {
    await runIsolatedCleanups([
      async () => {
        if (MAC_CHROMIUM_TMPDIR !== undefined) {
          await rm(MAC_CHROMIUM_TMPDIR, { recursive: true, force: true });
        }
      },
      async () => {
        if (TMPDIR !== undefined) {
          await rm(TMPDIR, { recursive: true, force: true });
        }
      },
    ]);
  }
}, 30_000);

test("Chrome retains retryable cleanup records and exit hook when profile rmSync fails, and cleans remaining dirs on retry or exit without parent fallback", async () => {
  let TMPDIR: string | undefined;
  let MAC_CHROMIUM_TMPDIR: string | undefined;
  try {
    TMPDIR = await mkdtemp(join(temp, "chrome-cleanup-faults-"));
    MAC_CHROMIUM_TMPDIR = await mkdtemp("/tmp/tkc-");
    const webViewMod = JSON.stringify(join(import.meta.dir, "webView.ts"));

    // Part A: In-process fault -> verify `socketFolder` cleaned immediately, failed `profileDir` retained
    // in `pendingProfiles` with `exitHookRegistered: true`, then lift fault & `retryWebViewCleanup()`
    // removes `profileDir`, clears records, and unregisters exit hook!
    const retryScript = join(temp, "chrome-cleanup-retry.ts");
    await Bun.write(
      retryScript,
      `import { spyOn } from "bun:test";
import * as nodeFs from "node:fs";
import { existsSync, readdirSync, readlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  getWebViewCleanupSnapshot,
  openWebView,
  retryWebViewCleanup,
} from ${webViewMod};
import { remainingChromeTempEntries } from ${chromeTempModule};

// 1. Fail \`chromeProfile()\` (\`engine-chrome-\`): nothing left in \`TMPDIR\`, \`MAC_CHROMIUM_TMPDIR\`, or snapshot!
const origMkdtempSync = nodeFs.mkdtempSync;
const mkSpy = spyOn(nodeFs, "mkdtempSync").mockImplementation(((prefix: string, options?: unknown) => {
  if (prefix.includes("engine-chrome-")) {
    throw new Error("ENOSPC: simulated profile creation failure");
  }
  return (origMkdtempSync as (p: string, o?: unknown) => string)(prefix, options);
}) as typeof nodeFs.mkdtempSync);

let createErr = "";
try {
  await openWebView({ width: 100, height: 100, chrome: true });
} catch (err) {
  createErr = err instanceof Error ? err.message : String(err);
} finally {
  mkSpy.mockRestore();
}
const snapAfterCreateFail = getWebViewCleanupSnapshot();

// 2. Open Chrome, then inject \`EIO\` on \`rmSync(profileDir)\` during \`view.close()\`:
const view = await openWebView({ width: 100, height: 100, chrome: true });
await view.navigate("data:text/html,ok");
const profileName = readdirSync(process.env.TMPDIR).find((n) => n.startsWith("engine-chrome-"))!;
const profileDir = join(process.env.TMPDIR, profileName);
const socketFolder = dirname(readlinkSync(join(profileDir, "SingletonSocket")));

const origRmSync = nodeFs.rmSync;
const rmSpy = spyOn(nodeFs, "rmSync").mockImplementation(((targetPath: nodeFs.PathLike, opts?: nodeFs.RmOptions) => {
  if (String(targetPath) === profileDir) {
    throw new Error("EIO: simulated profile rmSync failure");
  }
  return origRmSync(targetPath, opts);
}) as typeof nodeFs.rmSync);

let closeErr = "";
try {
  view.close();
} catch (err) {
  closeErr = err instanceof Error ? err.message : String(err);
}
const socketGoneImmediately = !existsSync(socketFolder);
const profileStillOnDisk = existsSync(profileDir);
const snapWhileFailed = getWebViewCleanupSnapshot();

// 3. Lift fault and call \`retryWebViewCleanup()\` -> removes \`profileDir\`, clears records, unregisters exit hook!
rmSpy.mockRestore();
retryWebViewCleanup();
const snapAfterRetry = getWebViewCleanupSnapshot();

console.log(JSON.stringify({
  createErr,
  snapAfterCreateFail,
  closeErr,
  profileDir,
  socketGoneImmediately,
  profileStillOnDisk,
  snapWhileFailed,
  profileGoneAfterRetry: !existsSync(profileDir),
  socketGoneAfterRetry: !existsSync(socketFolder),
  snapAfterRetry,
  tmpLeft: await remainingChromeTempEntries(process.env.TMPDIR),
}));`,
    );
    const childA = Bun.spawn([process.execPath, retryScript], {
      env: { ...process.env, TMPDIR, MAC_CHROMIUM_TMPDIR, NO_COLOR: "1", FORCE_COLOR: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [outA, errA, codeA] = await Promise.all([
      new Response(childA.stdout).text(),
      new Response(childA.stderr).text(),
      childA.exited,
    ]);
    if (codeA !== 0) {
      throw new Error(`Retry child failed (${codeA}): ${errA || outA}`);
    }
    const reportA = JSON.parse(outA.trim()) as {
      createErr: string;
      snapAfterCreateFail: {
        pendingProfiles: string[];
        pendingSocketFolders: string[];
        exitHookRegistered: boolean;
      };
      closeErr: string;
      profileDir: string;
      socketGoneImmediately: boolean;
      profileStillOnDisk: boolean;
      snapWhileFailed: {
        pendingProfiles: string[];
        pendingSocketFolders: string[];
        exitHookRegistered: boolean;
      };
      profileGoneAfterRetry: boolean;
      socketGoneAfterRetry: boolean;
      snapAfterRetry: {
        pendingProfiles: string[];
        pendingSocketFolders: string[];
        exitHookRegistered: boolean;
      };
      tmpLeft: string[];
    };
    expect(reportA.createErr).toContain("ENOSPC");
    expect(reportA.snapAfterCreateFail).toEqual({
      pendingProfiles: [],
      pendingSocketFolders: [],
      exitHookRegistered: false,
    });
    expect(reportA.closeErr).toContain("EIO");
    expect(reportA.socketGoneImmediately).toBe(true);
    expect(reportA.profileStillOnDisk).toBe(true);
    expect(reportA.snapWhileFailed).toEqual({
      pendingProfiles: [reportA.profileDir],
      pendingSocketFolders: [],
      exitHookRegistered: true,
    });
    expect(reportA.profileGoneAfterRetry).toBe(true);
    expect(reportA.socketGoneAfterRetry).toBe(true);
    expect(reportA.snapAfterRetry).toEqual({
      pendingProfiles: [],
      pendingSocketFolders: [],
      exitHookRegistered: false,
    });
    expect(reportA.tmpLeft).toEqual([]);
    expect(await remainingChromeTempEntries(MAC_CHROMIUM_TMPDIR)).toEqual([]);

    // Part B: Verify the retained `atExit` hook itself cleans up the failed `profileDir` on `SIGINT`
    // WITHOUT any manual `retryWebViewCleanup()` or parent fallback cleanup!
    const exitHookScript = join(temp, "chrome-cleanup-atexit.ts");
    await Bun.write(
      exitHookScript,
      `import { spyOn } from "bun:test";
import * as nodeFs from "node:fs";
import { readdirSync, readlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { getWebViewCleanupSnapshot, openWebView } from ${webViewMod};

const view = await openWebView({ width: 100, height: 100, chrome: true });
await view.navigate("data:text/html,ok");
const profileName = readdirSync(process.env.TMPDIR).find((n) => n.startsWith("engine-chrome-"))!;
const profileDir = join(process.env.TMPDIR, profileName);
const socketFolder = dirname(readlinkSync(join(profileDir, "SingletonSocket")));

const origRmSync = nodeFs.rmSync;
const rmSpy = spyOn(nodeFs, "rmSync").mockImplementation(((targetPath: nodeFs.PathLike, opts?: nodeFs.RmOptions) => {
  if (String(targetPath) === profileDir) {
    throw new Error("EIO: transient rmSync failure on close");
  }
  return origRmSync(targetPath, opts);
}) as typeof nodeFs.rmSync);

try {
  view.close();
} catch {
  // Expected EIO; fault lifted before process receives SIGINT.
} finally {
  rmSpy.mockRestore();
}
if (!getWebViewCleanupSnapshot().exitHookRegistered) {
  process.exit(3);
}
console.log(socketFolder);
await Bun.sleep(60_000);`,
    );
    const childB = Bun.spawn([process.execPath, exitHookScript], {
      env: { ...process.env, TMPDIR, MAC_CHROMIUM_TMPDIR, NO_COLOR: "1", FORCE_COLOR: "0" },
      stdout: "pipe",
    });
    let socketFolderB = "";
    for await (const chunk of childB.stdout) {
      socketFolderB += new TextDecoder().decode(chunk);
      if (socketFolderB.includes("\n")) break;
    }
    socketFolderB = socketFolderB.trim();
    expect(socketFolderB).not.toBe("");
    // Before SIGINT, `profileDir` is still sitting in `TMPDIR`:
    const profiles = (await readdir(TMPDIR)).filter((name) => name.startsWith("engine-chrome-"));
    expect(profiles).toHaveLength(1);
    childB.kill("SIGINT");
    expect(await childB.exited).toBe(130);
    // Retained `atExit` hook cleaned `profileDir` automatically — ZERO parent fallback needed!
    expect(existsSync(join(TMPDIR, profiles[0]!))).toBe(false);
    expect(await remainingChromeTempEntries(TMPDIR)).toEqual([]);
    expect(existsSync(socketFolderB)).toBe(false);
    expect(await remainingChromeTempEntries(MAC_CHROMIUM_TMPDIR)).toEqual([]);
  } finally {
    await runIsolatedCleanups([
      async () => {
        if (MAC_CHROMIUM_TMPDIR !== undefined) {
          await rm(MAC_CHROMIUM_TMPDIR, { recursive: true, force: true });
        }
      },
      async () => {
        if (TMPDIR !== undefined) {
          await rm(TMPDIR, { recursive: true, force: true });
        }
      },
    ]);
  }
}, 30_000);

/**
 * Opens Chrome, then lets its profile link to `SingletonSocket` in the folder that the code `other` names from Chrome's
 * own socket folder `own`, before the view closes. A folder other than `own` is made with `keep.txt` and the cookie of
 * the profile, and in `own` the socket is replaced. `socket` makes it a real socket instead of a file. Gives what is left
 * in that folder, and whether Chrome's own is gone.
 */
async function closeWithSocketIn(other: string, socket: boolean) {
  let TMPDIR: string | undefined;
  let MAC_CHROMIUM_TMPDIR: string | undefined;
  try {
    TMPDIR = await mkdtemp(join(temp, "chrome-elsewhere-"));
    MAC_CHROMIUM_TMPDIR = await mkdtemp("/tmp/tkc-");
    const file = join(temp, `chrome-elsewhere-${crypto.randomUUID()}.ts`);
    const host = JSON.stringify(join(import.meta.dir, "index.ts"));
    await Bun.write(
      file,
      `import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join } from "node:path";
import { openWebView } from ${host};
const view = await openWebView({ width: 100, height: 100, chrome: true });
await view.navigate("data:text/html,page");
const profile = readdirSync(process.env.TMPDIR).find((n) => n.startsWith("engine-chrome-"))!;
const link = join(process.env.TMPDIR, profile, "SingletonSocket");
const own = dirname(readlinkSync(link));
const other = ${other};
console.log(JSON.stringify({ own, other }));
const fake = join(other, "SingletonSocket");
if (other === own) rmSync(fake);
else {
  mkdirSync(other);
  writeFileSync(join(other, "keep.txt"), "mine");
  symlinkSync(readlinkSync(join(process.env.TMPDIR, profile, "SingletonCookie")), join(other, "SingletonCookie"));
}
let fakeServer;
if (${socket}) {
  const byteLen = Buffer.byteLength(fake, "utf8");
  if (byteLen >= 104) {
    throw new Error(\`Unix socket path exceeds sun_path[104] (\${byteLen} bytes): \${fake}\`);
  }
  fakeServer = createServer();
  await new Promise((resolve, reject) => {
    fakeServer.once("error", reject);
    fakeServer.listen(fake, () => {
      fakeServer.off("error", reject);
      resolve(undefined);
    });
  });
} else {
  writeFileSync(fake, "");
}
rmSync(link);
symlinkSync(fake, link);
view.close();
process.exit(0);`,
    );
    const child = Bun.spawn([process.execPath, file], {
      env: { ...process.env, TMPDIR, MAC_CHROMIUM_TMPDIR, NO_COLOR: "1", FORCE_COLOR: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdoutText, stderrText, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (exitCode !== 0) {
      throw new Error(
        `closeWithSocketIn child exited with ${exitCode}: ${stderrText.trim() || stdoutText.trim()}`,
      );
    }
    const { own, other: folder } = JSON.parse(stdoutText) as Record<string, string>;
    try {
      return { left: (await readdir(folder!)).sort(), ownGone: !existsSync(own!) };
    } finally {
      await runIsolatedCleanups([
        async () => {
          if (folder !== own) await rm(folder!, { recursive: true, force: true });
        },
        async () => {
          await removeChromeFolder(own!);
        },
      ]);
    }
  } finally {
    await runIsolatedCleanups([
      async () => {
        if (MAC_CHROMIUM_TMPDIR !== undefined) {
          await rm(MAC_CHROMIUM_TMPDIR, { recursive: true, force: true });
        }
      },
      async () => {
        if (TMPDIR !== undefined) {
          await rm(TMPDIR, { recursive: true, force: true });
        }
      },
    ]);
  }
}

/** Chrome's, so only what it and the tests put there. */
async function removeChromeFolder(folder: string): Promise<void> {
  for (const name of ["SingletonSocket", "SingletonCookie"]) {
    await rm(join(folder, name), { force: true });
  }
  await rmdir(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

const OTHERS = ["SingletonCookie", "SingletonSocket", "keep.txt"];
const KEPT = { left: OTHERS, ownGone: true };

test("a socket that the profile links to in a folder named like Chrome's but outside its temporary folder is left alone", async () => {
  let outsideRoot: string | undefined;
  try {
    outsideRoot = await mkdtemp("/tmp/tk-");
    const outside = `join(${JSON.stringify(outsideRoot)}, basename(own))`;
    expect(await closeWithSocketIn(outside, true)).toEqual(KEPT);
  } finally {
    if (outsideRoot !== undefined) {
      await rm(outsideRoot, { recursive: true, force: true });
    }
  }
}, 30_000);

test("a socket that the profile links to in a folder not named like Chrome's is left alone", async () => {
  expect(
    await closeWithSocketIn('join(dirname(own), `nc-${randomBytes(4).toString("hex")}`)', true),
  ).toEqual(KEPT);
}, 30_000);

test("a file where a folder named like Chrome's should have the socket is left alone", async () => {
  expect(await closeWithSocketIn('`${own}-f-${randomBytes(3).toString("hex")}`', false)).toEqual(
    KEPT,
  );
}, 30_000);

test("a socket folder of Chrome's that the profile links to once the view is open is not taken for its own", async () => {
  const siblingExpr =
    '(() => { const p = own.slice(0, own.lastIndexOf(".") + 1); const c = `${p}${randomBytes(3).toString("hex")}`; return c === own ? `${c}x` : c; })()';
  expect(await closeWithSocketIn(siblingExpr, true)).toEqual(KEPT);
}, 30_000);

test("a socket that replaced Chrome's own once the view is open is left alone", async () => {
  expect(await closeWithSocketIn("own", true)).toEqual({
    left: ["SingletonCookie", "SingletonSocket"],
    ownGone: false,
  });
}, 30_000);

test("an empty folder that took the place of Chrome's own once the view is open is left alone", async () => {
  let TMPDIR: string | undefined;
  let MAC_CHROMIUM_TMPDIR: string | undefined;
  try {
    TMPDIR = await mkdtemp(join(temp, "chrome-moved-"));
    MAC_CHROMIUM_TMPDIR = await mkdtemp("/tmp/tkc-");
    const file = join(temp, `chrome-moved-${crypto.randomUUID()}.ts`);
    const host = JSON.stringify(join(import.meta.dir, "index.ts"));
    await Bun.write(
      file,
      `import { existsSync, mkdirSync, readdirSync, readlinkSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { openWebView } from ${host};
const view = await openWebView({ width: 100, height: 100, chrome: true });
const profile = readdirSync(process.env.TMPDIR).find((n) => n.startsWith("engine-chrome-"))!;
const own = dirname(readlinkSync(join(process.env.TMPDIR, profile, "SingletonSocket")));
const moved = \`\${own}-moved-\${crypto.randomUUID()}\`;
renameSync(own, moved);
mkdirSync(own);
console.log(JSON.stringify({ own, moved }));
view.close();
console.log(existsSync(own));`,
    );
    const child = Bun.spawn([process.execPath, file], {
      env: { ...process.env, TMPDIR, MAC_CHROMIUM_TMPDIR, NO_COLOR: "1", FORCE_COLOR: "0" },
      stdout: "pipe",
    });
    const [names, kept] = (await new Response(child.stdout).text()).trim().split("\n");
    const { own, moved } = JSON.parse(names!) as Record<string, string>;
    try {
      expect(await child.exited).toBe(0);
      expect(kept).toBe("true");
    } finally {
      await runIsolatedCleanups([
        async () => {
          await removeChromeFolder(own!);
        },
        async () => {
          await removeChromeFolder(moved!);
        },
      ]);
    }
  } finally {
    await runIsolatedCleanups([
      async () => {
        if (MAC_CHROMIUM_TMPDIR !== undefined) {
          await rm(MAC_CHROMIUM_TMPDIR, { recursive: true, force: true });
        }
      },
      async () => {
        if (TMPDIR !== undefined) {
          await rm(TMPDIR, { recursive: true, force: true });
        }
      },
    ]);
  }
}, 30_000);

describe("a process that a signal ends", () => {
  const start = async (name: string, code: string) => {
    const TMPDIR = join(temp, name);
    await mkdir(TMPDIR);
    const file = join(temp, `${name}.ts`);
    const host = JSON.stringify(join(import.meta.dir, "index.ts"));
    await Bun.write(
      file,
      `import { openWebView, temporaryFolder } from ${host};
await using folder = await temporaryFolder("used-");
${code}
console.log("ready");
await Bun.sleep(60_000);`,
    );
    const child = Bun.spawn([process.execPath, file], {
      env: { ...process.env, TMPDIR },
      stdout: "pipe",
    });
    for await (const _ of child.stdout) break;
    expect(await readdir(TMPDIR)).not.toEqual([]);
    return { child, left: () => remainingChromeTempEntries(TMPDIR) };
  };

  test.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const)(
    "%s: browser and temporary folders are gone",
    async (signal, code) => {
      const { child, left } = await start(
        signal,
        `const view = await openWebView({ width: 100, height: 100 });
await view.navigate("data:text/html,page");`,
      );
      child.kill(signal);
      expect(await child.exited).toBe(code);
      expect(await left()).toEqual([]);
    },
    30_000,
  );

  test("ends an endless loop of a game once nothing is left to clean up", async () => {
    const file = join(temp, "loop.ts");
    const host = JSON.stringify(join(import.meta.dir, "index.ts"));
    await Bun.write(
      file,
      `import { temporaryFolder } from ${host};
{ await using folder = await temporaryFolder("used-"); }
require("node:fs").writeSync(1, "ready");
for (;;);`,
    );
    const child = Bun.spawn([process.execPath, file], { stdout: "pipe" });
    for await (const _ of child.stdout) break;
    child.kill("SIGINT");
    const ended = await Promise.race([child.exited.then(() => true), Bun.sleep(5000)]);
    child.kill("SIGKILL");
    expect(ended).toBe(true);
  }, 10_000);

  test("a command that ends by itself on a signal can finish", async () => {
    const { child, left } = await start(
      "own",
      `process.once("SIGINT", async () => {
  await Bun.sleep(50);
  process.exit(7);
});`,
    );
    child.kill("SIGINT");
    expect(await child.exited).toBe(7);
    expect(await left()).toEqual([]);
  });
});
