import { Effect, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { sanitizedEnv } from "./env";
import { errorMessage, ReleaseError } from "./errors";

export interface Commit {
  readonly id: string;
  readonly dirty: boolean;
}

const runGit = (dir: string, args: readonly string[]) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const handle = yield* spawner
        .spawn(
          ChildProcess.make("git", ["-C", dir, ...args], {
            stdout: "pipe",
            stderr: "pipe",
            env: sanitizedEnv(),
            extendEnv: false,
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new ReleaseError({ reason: `git failed in ${dir}: ${errorMessage(cause)}`, cause }),
          ),
        );
      const [stdout, stderr, code] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.mkString(Stream.decodeText(handle.stderr)),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ReleaseError({ reason: `git failed in ${dir}: ${errorMessage(cause)}`, cause }),
        ),
      );
      return { stdout: stdout.trim(), stderr: stderr.trim(), code: Number(code) };
    }),
  );

/** The commit the project is at, or null outside of a repository and before the first commit. */
export const currentCommit: (
  dir: string,
) => Effect.Effect<Commit | null, ReleaseError, ChildProcessSpawner.ChildProcessSpawner> =
  Effect.fn("Release.currentCommit")(function* (dir: string) {
    const inside = yield* runGit(dir, ["rev-parse", "--is-inside-work-tree"]);
    if (inside.code !== 0 && !/not a git repository/.test(inside.stderr)) {
      return yield* new ReleaseError({ reason: `git failed in ${dir}: ${inside.stderr}` });
    }
    if (inside.stdout !== "true") return null;
    const head = yield* runGit(dir, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    if (head.code !== 0) return null;
    // Of the whole repository, and with new files whatever the settings of the user are.
    const status = yield* runGit(dir, ["status", "--porcelain", "--untracked-files=normal"]);
    if (status.code !== 0) {
      return yield* new ReleaseError({ reason: `git status failed: ${status.stderr}` });
    }
    return { id: head.stdout, dirty: status.stdout !== "" };
  });
