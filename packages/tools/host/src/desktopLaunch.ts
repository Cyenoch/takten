import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { Effect, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export class EditorDesktopLaunchError extends Schema.TaggedError<EditorDesktopLaunchError>()(
  "EditorDesktopLaunchError",
  {
    target: Schema.String,
    problem: Schema.String,
  },
) {
  override get message(): string {
    return `Editor desktop launch failed for ${this.target}: ${this.problem}`;
  }
}

export interface LaunchCommand {
  readonly program: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly detached: boolean;
}

/** Validates and canonicalizes an optional project directory CLI argument to an absolute realpath. */
export const resolveProjectLaunchArg = Effect.fn("resolveProjectLaunchArg")(function* (
  rawProjectDir: string | undefined,
  cwd: string = process.cwd(),
): Effect.fn.Return<string | undefined, EditorDesktopLaunchError> {
  if (rawProjectDir === undefined) return undefined;
  if (rawProjectDir.trim().length === 0) {
    return yield* new EditorDesktopLaunchError({
      target: rawProjectDir,
      problem: "project directory path cannot be empty",
    });
  }
  const candidate = resolve(cwd, rawProjectDir);
  return yield* Effect.try({
    try: () => {
      const info = statSync(candidate);
      if (!info.isDirectory()) {
        throw new EditorDesktopLaunchError({
          target: candidate,
          problem: "path exists but is not a directory",
        });
      }
      return realpathSync(candidate);
    },
    catch: (error) =>
      error instanceof EditorDesktopLaunchError
        ? error
        : new EditorDesktopLaunchError({
            target: candidate,
            problem: error instanceof Error ? error.message : String(error),
          }),
  });
});

/**
 * Constructs the native OS launch invocation for the packaged desktop editor.
 * On macOS, uses `open -n <appBundle>` (forwarding `TAKTEN_PROJECT_DIR` via `--env` and the
 * absolute path via `--args` because Electrobun's Worker launcher drops `argv`) so `open` returns
 * to the terminal immediately.
 */
export function buildLaunchCommand(options: {
  readonly platform?: NodeJS.Platform;
  readonly appBundle: string;
  readonly launcher: string;
  readonly projectDir?: string | undefined;
}): LaunchCommand {
  const platform = options.platform ?? process.platform;
  if (platform === "darwin") {
    const args =
      options.projectDir !== undefined
        ? [
            "-n",
            options.appBundle,
            "--env",
            `TAKTEN_PROJECT_DIR=${options.projectDir}`,
            "--args",
            options.projectDir,
          ]
        : ["-n", options.appBundle];
    return {
      program: "open",
      args,
      env: {},
      detached: false,
    };
  }
  return {
    program: options.launcher,
    args: options.projectDir !== undefined ? [options.projectDir] : [],
    env: options.projectDir !== undefined ? { TAKTEN_PROJECT_DIR: options.projectDir } : {},
    detached: true,
  };
}

/** Constructs the child environment for launching the editor desktop app, stripping stale `TAKTEN_PROJECT_DIR` when launching without a project. */
export function buildLaunchEnv(
  parentEnv: Readonly<Record<string, string | undefined>>,
  cmdEnv: Readonly<Record<string, string>>,
  projectDir: string | undefined,
): Record<string, string> {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(parentEnv)) {
    if (value !== undefined) childEnv[key] = value;
  }
  for (const [key, value] of Object.entries(cmdEnv)) {
    childEnv[key] = value;
  }
  if (projectDir === undefined) {
    delete childEnv.TAKTEN_PROJECT_DIR;
  }
  return childEnv;
}

export const launchNativeEditor = Effect.fn("launchNativeEditor")(function* (
  built: { readonly appBundle: string; readonly launcher: string },
  projectDir: string | undefined,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly environment?: Record<string, string>;
    readonly spawnDetached?: (
      command: readonly [string, ...string[]],
      env: Readonly<Record<string, string | undefined>>,
    ) => void;
  } = {},
) {
  const cmd = buildLaunchCommand({
    ...(options.platform !== undefined && { platform: options.platform }),
    appBundle: built.appBundle,
    launcher: built.launcher,
    projectDir,
  });
  const childEnv = buildLaunchEnv(process.env, { ...cmd.env, ...options.environment }, projectDir);
  const args = [...cmd.args];
  if (!cmd.detached && options.environment) {
    const flags = Object.entries(options.environment).flatMap(([key, value]) => [
      "--env",
      key + "=" + value,
    ]);
    args.splice(2, 0, ...flags);
  }

  if (!cmd.detached) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const exitCode = yield* Effect.scoped(
      spawner.exitCode(
        ChildProcess.make(cmd.program, args, {
          env: childEnv,
          extendEnv: false,
          stdin: "ignore",
          stdout: "inherit",
          stderr: "inherit",
        }),
      ),
    );
    if (exitCode !== 0) {
      return yield* new EditorDesktopLaunchError({
        target: built.appBundle,
        problem: `${cmd.program} exited with code ${exitCode}`,
      });
    }
  } else {
    const spawnDetached =
      options.spawnDetached ??
      ((
        command: readonly [string, ...string[]],
        env: Readonly<Record<string, string | undefined>>,
      ) => {
        const child = Bun.spawn([...command], {
          env,
          detached: true,
          stdio: ["ignore", "ignore", "ignore"],
        });
        child.unref();
      });
    yield* Effect.try({
      try: () => spawnDetached([cmd.program, ...cmd.args], childEnv),
      catch: (cause) =>
        new EditorDesktopLaunchError({
          target: built.launcher,
          problem: cause instanceof Error ? cause.message : String(cause),
        }),
    });
  }

  return cmd;
});
