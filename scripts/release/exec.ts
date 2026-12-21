import { mkdtempSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schedule, Schema, Stream } from "effect";
import type { PlatformError } from "effect/PlatformError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { REPO_ROOT } from "./packages";

export class ReleaseCommandError extends Schema.TaggedError<ReleaseCommandError>()(
  "ReleaseCommandError",
  {
    command: Schema.String,
    exitCode: Schema.optionalKey(Schema.Number),
    stdout: Schema.String,
    stderr: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    const codePart = this.exitCode !== undefined ? ` (exit ${this.exitCode})` : "";
    const out = [this.stdout.trim(), this.stderr.trim()].filter(Boolean).join("\n");
    return out.length > 0 ? `${this.detail}${codePart}:\n${out}` : `${this.detail}${codePart}`;
  }
}

export class ReleaseValidationError extends Schema.TaggedError<ReleaseValidationError>()(
  "ReleaseValidationError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface CapturedCommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CommandRunOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export function defaultConcurrency(cap: number, floor = 2): number {
  return Math.max(floor, Math.min(cap, availableParallelism()));
}

export function parseConcurrencyArg(argv: readonly string[], fallback: number): number {
  let raw: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--concurrency" && i + 1 < argv.length) {
      raw = argv[++i];
    } else if (arg.startsWith("--concurrency=")) {
      raw = arg.slice("--concurrency=".length);
    }
  }
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid --concurrency "${raw}"; expected a positive integer`);
  }
  return parsed;
}

const collectStreamText = (stream: Stream.Stream<Uint8Array, PlatformError>) =>
  stream.pipe(Stream.decodeText(), Stream.mkString);

export const runCommandCapture = Effect.fn("release.runCommandCapture")(function* (
  cmd: readonly [string, ...string[]],
  options: CommandRunOptions = {},
): Effect.fn.Return<
  CapturedCommandResult,
  ReleaseCommandError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const [program, ...args] = cmd;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(program, args, {
          cwd: options.cwd ?? REPO_ROOT,
          ...(options.env !== undefined ? { env: options.env, extendEnv: true } : {}),
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectStreamText(handle.stdout), collectStreamText(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return { code: Number(exitCode), stdout, stderr };
    }),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new ReleaseCommandError({
          command: cmd.join(" "),
          stdout: "",
          stderr: "",
          detail: `Failed to execute "${cmd.join(" ")}": ${cause.message}`,
        }),
    ),
  );
});

export const runCommandOrFail = Effect.fn("release.runCommandOrFail")(function* (
  cmd: readonly [string, ...string[]],
  detail: string,
  options: CommandRunOptions = {},
): Effect.fn.Return<
  CapturedCommandResult,
  ReleaseCommandError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  const res = yield* runCommandCapture(cmd, options);
  if (res.code !== 0) {
    return yield* new ReleaseCommandError({
      command: cmd.join(" "),
      exitCode: res.code,
      stdout: res.stdout,
      stderr: res.stderr,
      detail,
    });
  }
  return res;
});

export const runCommandInteractive = Effect.fn("release.runCommandInteractive")(function* (
  cmd: readonly [string, ...string[]],
  options: CommandRunOptions = {},
): Effect.fn.Return<number, ReleaseCommandError, ChildProcessSpawner.ChildProcessSpawner> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const [program, ...args] = cmd;
  return yield* Effect.scoped(
    spawner.exitCode(
      ChildProcess.make(program, args, {
        cwd: options.cwd ?? REPO_ROOT,
        ...(options.env !== undefined ? { env: options.env, extendEnv: true } : {}),
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      }),
    ),
  ).pipe(
    Effect.map(Number),
    Effect.mapError(
      (cause) =>
        new ReleaseCommandError({
          command: cmd.join(" "),
          stdout: "",
          stderr: "",
          detail: `Failed to execute "${cmd.join(" ")}": ${cause.message}`,
        }),
    ),
  );
});

export const withTempDir = <A, E, R>(
  prefix: string,
  use: (dir: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.scoped(
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), prefix))),
        (created) => Effect.sync(() => rmSync(created, { recursive: true, force: true })),
      );
      return yield* use(dir);
    }),
  );

const TRANSIENT_REGISTRY_PATTERN =
  /E429|E5\d\d|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|Too Many Requests|502 Bad Gateway|503 Service Unavailable|504 Gateway/i;

const NON_RETRYABLE_AUTH_PATTERN =
  /ENEEDAUTH|E401|E403|E404|E400|EPUBLISHCONFLICT|cannot publish over the previously published/i;

export function isTransientRegistryFailure(stdout: string, stderr: string): boolean {
  const combined = `${stdout}\n${stderr}`;
  if (NON_RETRYABLE_AUTH_PATTERN.test(combined)) return false;
  return TRANSIENT_REGISTRY_PATTERN.test(combined);
}

export const transientRegistryRetrySchedule = Schedule.exponential("500 millis");
export const TRANSIENT_REGISTRY_RETRIES = 2;
