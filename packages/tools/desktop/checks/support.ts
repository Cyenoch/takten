import { homedir } from "node:os";

import { BunServices } from "@effect/platform-bun";
import { Duration, Effect, FileSystem, Layer, Schema, Stream } from "effect";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { CACHE } from "../src/toolchain/cache";
import { build, type BuildOptions } from "../src/toolchain/hutch";

export const services = Layer.merge(BunServices.layer, FetchHttpClient.layer);

export class CheckError extends Schema.TaggedError<CheckError>()("CheckError", {
  problem: Schema.String,
}) {
  override get message(): string {
    return this.problem;
  }
}

export const passed = (text: string) => Effect.sync(() => console.log(`ok    ${text}`));

/** Writes down what was shown, or ends the check with the details. */
export const expectThat = (text: string, holds: boolean, details: unknown = "") =>
  holds
    ? passed(text)
    : Effect.fail(new CheckError({ problem: `${text}: no\n${Bun.inspect(details)}` }));

/** A folder for a check's own files. It is inside the repository, because what is built there imports our packages. */
export const checkFolder = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(CACHE, { recursive: true });
  return yield* fs.makeTempDirectoryScoped({ directory: CACHE, prefix: "check-" });
});

const DATA = [
  "Library/Application Support",
  "Library/Caches",
  "Library/WebKit",
  "Library/HTTPStorages",
  ".local/share",
  ".cache",
];

/** On Linux the packaged program is an installer. Runs it, gives the installed program, and uninstalls that again. */
const install = Effect.fn("install")(function* (
  installer: string,
  name: string,
  identifier: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const data = process.env.XDG_DATA_HOME ?? `${homedir()}/.local/share`;
  const folder = `${data}/${identifier}/stable`;
  const entry = `${data}/applications/${name}.desktop`;
  yield* expectThat(`stable: no menu entry ${name} is there before`, !(yield* fs.exists(entry)));
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const removed = yield* runProgram(`${folder}/uninstall`, ["--quiet", "--delete-data"]);
      yield* expectThat(
        "stable: the uninstaller removes the program and its menu entry",
        removed.exitCode === 0 &&
          !(yield* fs.exists(`${folder}/app`)) &&
          !(yield* fs.exists(entry)),
        removed,
      );
    }).pipe(Effect.orDie),
  );
  const [took, result] = yield* Effect.timed(runProgram(installer));
  yield* expectThat(
    `stable: installed itself in ${Duration.toSeconds(took).toFixed(1)} s, with a menu entry`,
    result.exitCode === 0 && (yield* fs.exists(entry)),
    result,
  );
  return `${folder}/app/bin/launcher`;
});

/**
 * Builds `checks/<name>App.ts` and gives the program to start and the app it is in. What the program leaves in the
 * user's folders is removed.
 */
export const buildCheckApp = Effect.fn("buildCheckApp")(function* <E = never, R = never>(options: {
  readonly name: string;
  readonly env: "dev" | "stable";
  readonly project: string;
  readonly cache: string;
  readonly inspect?: BuildOptions<E, R>["inspect"];
}) {
  const fs = yield* FileSystem.FileSystem;
  const { name, project, env } = options;
  // Never the folders of another program, or of a check that runs at the same time.
  const identifier = `dev.takten.check.${name}-${crypto.randomUUID()}`;
  yield* Effect.addFinalizer(() =>
    Effect.forEach(DATA, (folder) =>
      fs.remove(`${homedir()}/${folder}/${identifier}`, { recursive: true, force: true }),
    ).pipe(
      Effect.andThen(
        fs.remove(`${homedir()}/Library/Preferences/${identifier}.plist`, { force: true }),
      ),
      Effect.orDie,
    ),
  );
  yield* fs.makeDirectory(project, { recursive: true });
  const { bundle } = yield* build(
    project,
    {
      kind: "game",
      name: `check-${name}`,
      identifier,
      version: "0.0.1",
      entry: `${import.meta.dir}/${name}App.ts`,
      // So that the windows of a check leave the keyboard where it is.
      activateOnLaunch: false,
    },
    env,
    options.cache,
    options.inspect ? { inspect: options.inspect } : undefined,
  );
  const [launcher] = yield* Effect.promise(() =>
    Array.fromAsync(new Bun.Glob("**/launcher").scan({ cwd: bundle, absolute: true })),
  );
  if (!launcher) {
    return yield* new CheckError({ problem: `no launcher in ${bundle}` });
  }
  const program =
    env === "stable" && process.platform === "linux"
      ? yield* install(launcher, `check-${name}`, identifier)
      : launcher;
  return { program, bundle };
});

/** Starts a program, passes its output on and waits for its end. */
export const runProgram = Effect.fn("runProgram")(function* (
  command: string,
  args: readonly string[] = [],
  env: Record<string, string> = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, { env, extendEnv: true, stdin: "ignore" }),
  );
  const lines: string[] = [];
  yield* child.all.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) => Effect.sync(() => void lines.push(line))),
  );
  return { exitCode: yield* child.exitCode, output: lines.join("\n") };
}, Effect.scoped);
