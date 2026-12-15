import { Cause, Console, Context, Effect, Exit, Layer, Option, Schema, type Scope } from "effect";
import { Argument, CliError, CliOutput, Command, Completions, Flag } from "effect/cli";

import { DuplicateRegistrationError, ScopedRegistry } from "./effectRegistry";
import { CliUsageError, problemsOf, type Problem } from "./problems";
import { isMiniGameTarget, type ProjectOverrides } from "./project";

export { CliUsageError } from "./problems";

const DEFAULT_ROOT_NAME = "takten";
const DEFAULT_ROOT_DESCRIPTION = "Takten CLI tools";
const DEFAULT_VERSION = "0.1.0";
const RESERVED_COMMANDS: ReadonlySet<string> = new Set(["help"]);

const TRUE_LITERALS: ReadonlySet<string> = new Set(["true", "1", "y", "yes", "on"]);
const FALSE_LITERALS: ReadonlySet<string> = new Set(["false", "0", "n", "no", "off"]);

/**
 * Determines whether `--json` is enabled in `args` using the same case-sensitive lexical rules as
 * `effect/cli` `Flag.Boolean("json")` (`Schema.TrueLiterals` / `Schema.FalseLiterals`):
 * stops at `--`, handles `--json`, `--json <literal>`, `--no-json`, and `--json=<literal>`.
 */
export function parseJsonFlag(args: readonly string[]): boolean {
  let active = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--") break;
    if (token === "--json") {
      const next = args[i + 1];
      if (next !== undefined && TRUE_LITERALS.has(next)) {
        active = true;
        i++;
      } else if (next !== undefined && FALSE_LITERALS.has(next)) {
        active = false;
        i++;
      } else {
        active = true;
      }
    } else if (token === "--no-json") {
      active = false;
    } else if (token.startsWith("--json=")) {
      const value = token.slice("--json=".length);
      if (TRUE_LITERALS.has(value)) active = true;
      else if (FALSE_LITERALS.has(value)) active = false;
    }
  }
  return active;
}

/** Any `effect/cli` subcommand registered into `CliRegistryService`. */
export type EngineSubcommand = Command.Command.Any;

/** Raised by a subcommand handler that needs a specific non-zero exit code. */
export class CliExitError extends Schema.TaggedError<CliExitError>()("CliExitError", {
  code: Schema.Int,
  message: Schema.String,
}) {}

export interface WholeNumberFlagOptions {
  readonly min?: number;
  readonly max?: number;
  readonly alias?: string;
  readonly description?: string;
  readonly default?: number;
}

/** Integer CLI flag restricted to `[min, max]` (defaults to non-negative safe integers). */
export function wholeNumberFlag(name: string, options?: WholeNumberFlagOptions): Flag.Flag<number> {
  const min = options?.min ?? 0;
  const max = options?.max ?? Number.MAX_SAFE_INTEGER;
  let flag = Flag.Int(name).pipe(
    Flag.filter(
      (value) => value >= min && value <= max,
      (value) => `--${name} needs a whole number from ${min} to ${max}, got ${value}`,
    ),
  );
  if (options?.alias !== undefined) {
    flag = flag.pipe(Flag.withAlias(options.alias));
  }
  if (options?.description !== undefined) {
    flag = flag.pipe(Flag.withDescription(options.description));
  }
  if (options?.default !== undefined) {
    flag = flag.pipe(Flag.withDefault(options.default));
  }
  return flag;
}

export interface PortFlagOptions {
  readonly name?: string;
  readonly alias?: string;
  readonly description?: string;
  readonly default?: number;
}

/** TCP port CLI flag restricted to `0..65535` (`0` selects any free port). */
export function portFlag(options?: PortFlagOptions): Flag.Flag<number> {
  return wholeNumberFlag(options?.name ?? "port", {
    min: 0,
    max: 65535,
    alias: options?.alias,
    description: options?.description ?? "TCP port to listen on (0 picks a free port)",
    default: options?.default,
  });
}

/** Shared boolean `--json` flag for machine-readable command output. */
export const jsonFlag: Flag.Flag<boolean> = Flag.Boolean("json").pipe(
  Flag.withDescription("Print machine-readable JSON output"),
  Flag.withDefault(false),
);

/** Optional CLI flag overriding `targets.<target>.appid` for mini-game targets (`wechat`, `douyin`). */
export const appidFlag: Flag.Flag<Option.Option<string>> = Flag.String("appid").pipe(
  Flag.withDescription("Override targets.<target>.appid (wechat or douyin)"),
  Flag.optional,
);

/** Optional CLI flag overriding `remoteUrl` (CDN base URL for remote subpackages). */
export const remoteUrlFlag: Flag.Flag<Option.Option<string>> = Flag.String("remote-url").pipe(
  Flag.withDescription("Override remoteUrl (CDN base URL for remote subpackages)"),
  Flag.optional,
);

/** Builds `ProjectOverrides` from CLI `--appid` and `--remote-url`, rejecting `--appid` on non-mini-game targets. */
export function resolveCliProjectOverrides(options: {
  readonly target?: string;
  readonly appid?: Option.Option<string>;
  readonly remoteUrl?: Option.Option<string>;
}): Effect.Effect<ProjectOverrides | undefined, CliUsageError> {
  const rawAppid = options.appid !== undefined ? Option.getOrUndefined(options.appid) : undefined;
  const rawRemoteUrl =
    options.remoteUrl !== undefined ? Option.getOrUndefined(options.remoteUrl) : undefined;
  if (
    rawAppid !== undefined &&
    (options.target === undefined || !isMiniGameTarget(options.target))
  ) {
    return Effect.fail(
      new CliUsageError({ message: "--appid is only valid for wechat or douyin targets" }),
    );
  }
  if (rawAppid === undefined && rawRemoteUrl === undefined) {
    return Effect.succeed(undefined);
  }
  return Effect.succeed({
    ...(rawAppid !== undefined && options.target !== undefined && isMiniGameTarget(options.target)
      ? { appid: { [options.target]: rawAppid } }
      : {}),
    ...(rawRemoteUrl !== undefined ? { remoteUrl: rawRemoteUrl } : {}),
  });
}

export interface PathArgOptions {
  readonly pathType?: "file" | "directory" | "either";
  readonly mustExist?: boolean;
  readonly description?: string;
}

/** Positional filesystem path argument backed by `effect/cli` `Argument.Path`. */
export function pathArg(name: string, options?: PathArgOptions): Argument.Argument<string> {
  let arg = Argument.Path(name, {
    ...(options?.pathType !== undefined ? { pathType: options.pathType } : {}),
    ...(options?.mustExist !== undefined ? { mustExist: options.mustExist } : {}),
  });
  if (options?.description !== undefined) {
    arg = arg.pipe(Argument.withDescription(options.description));
  }
  return arg;
}

export interface OptionalDirArgOptions {
  readonly name?: string;
  readonly mustExist?: boolean;
  readonly description?: string;
}

/** Optional positional project directory argument (replaces hand-parsed optional `dir` in `args.ts`). */
export function optionalDirArg(
  options?: OptionalDirArgOptions,
): Argument.Argument<Option.Option<string>> {
  let arg = Argument.Directory(
    options?.name ?? "dir",
    options?.mustExist !== undefined ? { mustExist: options.mustExist } : undefined,
  );
  if (options?.description !== undefined) {
    arg = arg.pipe(Argument.withDescription(options.description));
  }
  return arg.pipe(Argument.optional);
}

const isUsageCliError = (error: CliError.NonShowHelpErrors): boolean => error._tag !== "UserError";

/**
 * Classifies a CLI execution error into its process exit code:
 * - `0` for implicit help (`ShowHelp` with no errors)
 * - `2` for CLI usage / argument / flag parse errors (`CliError` except `UserError`, `CliUsageError`)
 * - `error.code` for `CliExitError`
 * - `1` for all other runtime / domain errors
 */
export function cliExitCode(error: unknown): number {
  if (CliError.isCliError(error)) {
    if (error._tag === "ShowHelp") {
      if (error.errors.length === 0) return 0;
      return error.errors.every(isUsageCliError) ? 2 : 1;
    }
    return error._tag === "UserError" ? 1 : 2;
  }
  if (error instanceof CliUsageError) return 2;
  if (error instanceof CliExitError) return error.code;
  return 1;
}

/** Converts any CLI or command error into structured `Problem` entries for `--json` output. */
export function cliProblemsOf(error: unknown): readonly Problem[] {
  return problemsOf(error);
}

function normalizeHelpArgs(args: readonly string[]): readonly string[] {
  if (args[0] !== "help") return args;
  return args.length === 1 ? ["--help"] : [...args.slice(1), "--help"];
}

function makeHumanPresenter(): CliOutput.Presenter {
  return {
    present: (event) =>
      Effect.gen(function* () {
        const formatter = yield* CliOutput.Formatter;
        switch (event._tag) {
          case "Help":
            yield* Console.log(formatter.formatHelpDoc(event.helpDoc));
            return;
          case "Version":
            yield* Console.log(formatter.formatVersion(event.name, event.version));
            return;
          case "InvalidInvocation":
            yield* Console.error(formatter.formatErrors(event.errors));
            yield* Console.error(formatter.formatHelpDoc(event.helpDoc));
            return;
        }
      }),
  };
}

function makeJsonPresenter(): CliOutput.Presenter {
  return {
    present: (event) =>
      Effect.gen(function* () {
        const formatter = yield* CliOutput.Formatter;
        switch (event._tag) {
          case "Help":
            if (event.reason === "Requested") {
              yield* Console.log(formatter.formatHelpDoc(event.helpDoc));
            }
            return;
          case "Version":
            yield* Console.log(formatter.formatVersion(event.name, event.version));
            return;
          case "InvalidInvocation":
            // Errors are emitted as a single structured JSON payload on stdout by `run`.
            return;
        }
      }),
  };
}

export interface CliRegistryOptions {
  readonly name?: string;
  readonly description?: string;
  readonly version?: string;
}

export interface CliHelpOptions {
  /** Subcommand path under root (e.g. `["build"]`). Defaults to root help. */
  readonly commandPath?: readonly string[];
  readonly colors?: boolean;
}

export interface CliRunOptions {
  readonly version?: string;
  /** Override `--json` error mode detection (defaults to `parseJsonFlag(args)`). */
  readonly json?: boolean;
  readonly colors?: boolean;
  /** Optional stdout sink for `--json` error payloads (e.g., original stdout captured before `reserveStdout()`). */
  readonly print?: (line: string) => void;
}

export interface CliRegistryShape {
  /** Registers an `effect/cli` subcommand for the lifetime of the caller's `Scope`. */
  readonly register: (
    command: EngineSubcommand,
    owner?: string,
  ) => Effect.Effect<void, DuplicateRegistrationError, Scope.Scope>;
  /** Looks up a registered subcommand by canonical name or alias. */
  readonly find: (name: string) => Effect.Effect<Option.Option<EngineSubcommand>>;
  /** Returns all currently registered subcommands in registration order. */
  readonly commands: () => Effect.Effect<readonly EngineSubcommand[]>;
  /** Composes the root `takten` command with all currently registered subcommands. */
  readonly rootCommand: () => Effect.Effect<Command.Command.Any>;
  /** Generates formatted help text for the root command or a subcommand path via `effect/cli`. */
  readonly helpText: (
    options?: CliHelpOptions,
  ) => Effect.Effect<string, never, Command.Environment>;
  /** Generates a shell completion script for all currently registered commands. */
  readonly completions: (
    shell: Completions.Shell,
    executableName?: string,
  ) => Effect.Effect<string>;
  /**
   * Parses and executes `args` against the dynamically composed root `takten` command.
   * Returns the process exit code (`0` success/help, `2` usage/CLI parse error, `1` runtime error)
   * and formats errors as JSON when `--json` is active.
   */
  readonly run: (
    args: readonly string[],
    options?: CliRunOptions,
  ) => Effect.Effect<number, never, Command.Environment>;
}

/**
 * Effect-native CLI registry backed by `ScopedRegistry` and `effect/cli`.
 * Built-in engine commands and project plugins register `Command.make` subcommands scoped to their lifecycle.
 */
export class CliRegistryService extends Context.Service<CliRegistryService, CliRegistryShape>()(
  "@takten/tools-host/CliRegistryService",
) {
  static makeLayer(options?: CliRegistryOptions): Layer.Layer<CliRegistryService> {
    const rootName = options?.name ?? DEFAULT_ROOT_NAME;
    const rootDescription = options?.description ?? DEFAULT_ROOT_DESCRIPTION;
    const defaultVersion = options?.version ?? DEFAULT_VERSION;

    return Layer.sync(CliRegistryService, () => {
      const registry = new ScopedRegistry<string, EngineSubcommand>("command");
      const aliases = new ScopedRegistry<string, EngineSubcommand>("command alias");

      const register: CliRegistryShape["register"] = (command, owner = rootName) =>
        Effect.gen(function* () {
          // Reject reserved built-in command names and aliases before mutating registries.
          if (RESERVED_COMMANDS.has(command.name)) {
            return yield* new DuplicateRegistrationError({
              what: "command",
              key: command.name,
              owner,
              existingOwner: rootName,
              message: `[host] plugin "${owner}" cannot register reserved command "${command.name}"`,
            });
          }
          if (command.alias !== undefined && RESERVED_COMMANDS.has(command.alias)) {
            return yield* new DuplicateRegistrationError({
              what: "command alias",
              key: command.alias,
              owner,
              existingOwner: rootName,
              message: `[host] plugin "${owner}" cannot register reserved command alias "${command.alias}"`,
            });
          }
          // Reject colliding names and aliases symmetrically.
          if (aliases.has(command.name)) {
            const existingOwner = aliases.ownerOf(command.name) ?? "unknown";
            return yield* new DuplicateRegistrationError({
              what: "command",
              key: command.name,
              owner,
              existingOwner,
              message: `[host] plugin "${owner}" adds the command "${command.name}", which "${existingOwner}" already has as an alias`,
            });
          }
          if (command.alias !== undefined) {
            if (command.alias === command.name) {
              return yield* new DuplicateRegistrationError({
                what: "command alias",
                key: command.alias,
                owner,
                existingOwner: owner,
                message: `[host] plugin "${owner}" cannot use "${command.alias}" as both command name and alias`,
              });
            }
            const existingOwner = registry.ownerOf(command.alias) ?? aliases.ownerOf(command.alias);
            if (existingOwner !== undefined) {
              return yield* new DuplicateRegistrationError({
                what: "command alias",
                key: command.alias,
                owner,
                existingOwner,
                message: `[host] plugin "${owner}" adds the command alias "${command.alias}", which "${existingOwner}" already has`,
              });
            }
          }
          yield* registry.add(command.name, command, owner);
          if (command.alias !== undefined) {
            yield* aliases.add(command.alias, command, owner);
          }
        });

      const find: CliRegistryShape["find"] = (name) =>
        Effect.sync(() => Option.fromNullishOr(registry.get(name) ?? aliases.get(name)));

      const commands: CliRegistryShape["commands"] = () =>
        Effect.sync(() => registry.entries().map(([, command]) => command));

      const buildRoot = (): Command.Command.Any => {
        const subcommands = registry.entries().map(([, command]) => command);
        return Command.make(rootName).pipe(
          Command.withDescription(rootDescription),
          Command.withSubcommands(subcommands),
        );
      };

      const rootCommand: CliRegistryShape["rootCommand"] = () => Effect.sync(buildRoot);

      const helpText: CliRegistryShape["helpText"] = (helpOptions) =>
        Effect.gen(function* () {
          const root = buildRoot() as Command.Command<string, unknown, unknown, never, never>;
          const formatter = CliOutput.defaultFormatter({
            colors: helpOptions?.colors ?? false,
          });
          let captured = "";
          const presenterLayer = CliOutput.layerPresenter({
            present: (event) =>
              Effect.sync(() => {
                if (event._tag === "Help" || event._tag === "InvalidInvocation") {
                  captured = formatter.formatHelpDoc(event.helpDoc);
                }
              }),
          });
          const helpArgs = [...(helpOptions?.commandPath ?? []), "--help"];
          yield* Command.runWith(root, {
            version: defaultVersion,
            renderErrors: false,
          })(helpArgs).pipe(
            Effect.provide(Layer.mergeAll(CliOutput.layer(formatter), presenterLayer)),
            Effect.catch(() => Effect.void),
          );
          return captured;
        });

      const completions: CliRegistryShape["completions"] = (shell, executableName) =>
        Effect.sync(() =>
          Completions.generate(
            executableName ?? rootName,
            shell,
            Completions.fromCommand(buildRoot()),
          ),
        );

      const run: CliRegistryShape["run"] = (rawArgs, runOptions) =>
        Effect.gen(function* () {
          const args = normalizeHelpArgs(rawArgs);
          const json = runOptions?.json ?? parseJsonFlag(args);
          const version = runOptions?.version ?? defaultVersion;
          const root = buildRoot() as Command.Command<string, unknown, unknown, unknown, never>;

          const presenterLayer = CliOutput.layerPresenter(
            json ? makeJsonPresenter() : makeHumanPresenter(),
          );
          const outputLayers =
            runOptions?.colors !== undefined
              ? Layer.merge(
                  CliOutput.layer(CliOutput.defaultFormatter({ colors: runOptions.colors })),
                  presenterLayer,
                )
              : presenterLayer;

          const exit = yield* Effect.exit(
            Command.runWith(root, { version, renderErrors: !json })(args).pipe(
              Effect.provide(outputLayers),
            ),
          );

          if (Exit.isSuccess(exit)) return 0;
          if (Cause.hasInterruptsOnly(exit.cause)) {
            return yield* Effect.failCause(exit.cause as Cause.Cause<never>);
          }

          const error = Option.getOrElse(Cause.findErrorOption(exit.cause), () =>
            Cause.squash(exit.cause),
          );
          const code = cliExitCode(error);
          if (code === 0) return 0;

          if (error instanceof CliExitError && error.message === "") {
            return code;
          }

          if (json) {
            const payload = JSON.stringify({
              ok: false,
              problems: cliProblemsOf(error),
            });
            if (runOptions?.print !== undefined) {
              yield* Effect.sync(() => runOptions.print!(payload));
            } else {
              yield* Console.log(payload);
            }
            return code;
          }

          // `ShowHelp` was already presented by the human presenter.
          if (CliError.isCliError(error) && error._tag === "ShowHelp") {
            return code;
          }

          // Handler failures annotated with `CliError.userMessage` were already rendered by `Command.runWith`.
          if (
            typeof error === "object" &&
            error !== null &&
            CliError.getUserMessage(error) !== undefined
          ) {
            return code;
          }

          if (error instanceof CliExitError) {
            yield* Console.error(error.message);
            return code;
          }

          if (error instanceof CliUsageError) {
            yield* Console.error(`${rootName}: ${error.message}`);
            return code;
          }

          if (error instanceof Error) {
            const known = error.message.startsWith("[");
            yield* Console.error(known ? error.message : (error.stack ?? error.message));
            return code;
          }

          yield* Console.error(String(error));
          return code;
        });

      return CliRegistryService.of({
        register,
        find,
        commands,
        rootCommand,
        helpText,
        completions,
        run,
      });
    });
  }

  static readonly layer: Layer.Layer<CliRegistryService> = CliRegistryService.makeLayer();
}
