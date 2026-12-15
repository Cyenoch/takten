import type { App } from "@takten/core";
import type { World } from "@takten/ecs";
import { logger } from "@takten/log";
import { Result, Schema, SchemaIssue } from "effect";

const log = logger("debug");

/** Default `globalThis` property name for the development automation bridge. */
export const DEBUG_GLOBAL_KEY = "__taktenDebug";

/** Input schema for a runtime debug command that takes no arguments (`{}` only). */
export const emptyDebugInput = Schema.Record(Schema.String, Schema.Never);

export const DebugCommandErrorCode = Schema.Literals([
  "DISABLED",
  "UNKNOWN_COMMAND",
  "DUPLICATE_COMMAND",
  "INVALID_INPUT",
  "EXECUTION_FAILED",
]);
export type DebugCommandErrorCode = typeof DebugCommandErrorCode.Type;

/** Explicit error raised by the runtime debug command host (validation, missing command, disabled in production). */
export class DebugCommandError extends Schema.TaggedError<DebugCommandError>()(
  "DebugCommandError",
  {
    code: DebugCommandErrorCode,
    problem: Schema.String,
    command: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    return this.problem;
  }
}

/** Live runtime context passed to debug commands (distinct from `@takten/commands` editor `Draft` commands). */
export interface DebugCommandContext {
  readonly app: App;
  readonly world: World;
}

export interface DebugCommandPreset<TInput = unknown> {
  readonly label: string;
  readonly input: TInput;
}

export type DebugCommandFieldKind = "string" | "number" | "integer" | "boolean" | "enum" | "json";

export interface DebugCommandField {
  readonly name: string;
  readonly kind: DebugCommandFieldKind;
  readonly required: boolean;
  readonly description?: string;
  readonly defaultValue?: unknown;
  readonly options?: readonly (string | number | boolean)[];
}

export interface DebugCommand<TInput = unknown, TResult = unknown> {
  readonly name: string;
  readonly description: string;
  readonly category?: string;
  readonly input: Schema.Decoder<TInput>;
  readonly presets?: readonly DebugCommandPreset<TInput>[];
  readonly run: (ctx: DebugCommandContext, input: TInput) => TResult;
}

export type AnyDebugCommand = DebugCommand<any, any>;

export interface DebugCommandSummary {
  readonly name: string;
  readonly description: string;
  readonly category?: string;
  readonly takesInput: boolean;
  readonly fields: readonly DebugCommandField[];
  readonly presets: readonly DebugCommandPreset[];
}

/** Read & invoke surface exposed to development automation scripts and `globalThis.__taktenDebug`. */
export interface DebugCommandBridge {
  readonly enabled: boolean;
  list(): readonly DebugCommandSummary[];
  has(name: string): boolean;
  run(name: string, input?: unknown): unknown;
}

/** Runtime debug command registry and dispatcher attached to `DebugApi.commands`. */
export interface DebugCommandHost extends DebugCommandBridge {
  register(command: AnyDebugCommand): () => void;
  onChange(listener: () => void): () => void;
  /** Idempotently releases the bound App reference, commands, and listeners. */
  dispose(): void;
}

export interface DebugCommandHostOptions {
  /** Defaults to `process.env.NODE_ENV !== "production"`. */
  readonly enabled?: boolean;
  readonly commands?: readonly AnyDebugCommand[];
}

interface DefineDebugCommandWithInput<S extends Schema.Decoder<unknown>, TResult> {
  readonly name: string;
  readonly description: string;
  readonly category?: string;
  readonly input: S;
  readonly presets?: readonly DebugCommandPreset<S["Type"]>[];
  readonly run: (ctx: DebugCommandContext, input: S["Type"]) => TResult;
}

interface DefineDebugCommandNoInput<TResult> {
  readonly name: string;
  readonly description: string;
  readonly category?: string;
  readonly input?: undefined;
  readonly presets?: undefined;
  readonly run: (ctx: DebugCommandContext, input: Record<string, never>) => TResult;
}

/** Rejects a bare, unchecked top-level `Schema.Struct({})`, which accepts non-objects and excess properties. */
function rejectBareEmptyStruct(label: string, input: Schema.Decoder<unknown>): void {
  const { ast } = input;
  if (
    ast._tag === "Objects" &&
    ast.propertySignatures.length === 0 &&
    ast.indexSignatures.length === 0 &&
    !ast.checks?.length &&
    !ast.encoding?.length
  ) {
    throw new Error(
      `${label}: bare Schema.Struct({}) accepts non-objects and excess properties; use emptyDebugInput or omit input`,
    );
  }
}

function assertCommandName(name: string): void {
  if (name.trim().length === 0) {
    throw new Error("[debug] debug command name must be a non-empty string");
  }
}

/**
 * Defines a runtime debug command validated with an Effect Schema and executed against a live
 * `App` / `World` (e.g. spawning enemies, granting items, jumping floors).
 */
export function defineDebugCommand<TResult = unknown>(
  spec: DefineDebugCommandNoInput<TResult>,
): DebugCommand<Record<string, never>, TResult>;
export function defineDebugCommand<S extends Schema.Decoder<unknown>, TResult = unknown>(
  spec: DefineDebugCommandWithInput<S, TResult>,
): DebugCommand<S["Type"], TResult>;
export function defineDebugCommand(
  spec:
    | DefineDebugCommandNoInput<unknown>
    | DefineDebugCommandWithInput<Schema.Decoder<unknown>, unknown>,
): AnyDebugCommand {
  assertCommandName(spec.name);
  const input = spec.input ?? emptyDebugInput;
  rejectBareEmptyStruct(`[debug] command "${spec.name}"`, input);
  return {
    name: spec.name,
    description: spec.description,
    ...(spec.category !== undefined && { category: spec.category }),
    input,
    ...(spec.presets !== undefined && { presets: spec.presets }),
    run: spec.run,
  };
}

interface JsonSchemaLike {
  readonly $ref?: string;
  readonly type?: string | readonly string[];
  readonly properties?: Readonly<Record<string, JsonSchemaLike>>;
  readonly required?: readonly string[];
  readonly description?: string;
  readonly default?: unknown;
  readonly enum?: readonly unknown[];
  readonly const?: unknown;
  readonly anyOf?: readonly JsonSchemaLike[];
}

function isPrimitiveOption(v: unknown): v is string | number | boolean {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

function resolveRef(
  node: JsonSchemaLike,
  defs: Readonly<Record<string, JsonSchemaLike>>,
): JsonSchemaLike {
  if (node.$ref?.startsWith("#/$defs/")) {
    return defs[node.$ref.slice("#/$defs/".length)] ?? node;
  }
  return node;
}

function extractEnumOptions(
  prop: JsonSchemaLike,
  defs: Readonly<Record<string, JsonSchemaLike>>,
): readonly (string | number | boolean)[] | undefined {
  if (Array.isArray(prop.enum) && prop.enum.length > 0 && prop.enum.every(isPrimitiveOption)) {
    return prop.enum;
  }
  if (isPrimitiveOption(prop.const)) return [prop.const];
  if (Array.isArray(prop.anyOf) && prop.anyOf.length > 0) {
    const out: (string | number | boolean)[] = [];
    for (const rawBranch of prop.anyOf) {
      const branch = resolveRef(rawBranch, defs);
      if (isPrimitiveOption(branch.const)) {
        out.push(branch.const);
      } else if (
        Array.isArray(branch.enum) &&
        branch.enum.length > 0 &&
        branch.enum.every(isPrimitiveOption)
      ) {
        out.push(...branch.enum);
      } else {
        return undefined;
      }
    }
    return out.length > 0 ? out : undefined;
  }
  return undefined;
}

function describeSchemaFields(input: Schema.Decoder<unknown>): readonly DebugCommandField[] {
  if (input === emptyDebugInput) return [];
  try {
    const doc = Schema.toJsonSchemaDocument(input as Schema.Top, { onExcessProperty: "error" });
    const defs = doc.definitions as Readonly<Record<string, JsonSchemaLike>>;
    const root = resolveRef(doc.schema as JsonSchemaLike, defs);
    if (!root.properties) return [];
    const requiredSet = new Set(root.required ?? []);
    const fields: DebugCommandField[] = [];
    for (const [name, rawProp] of Object.entries(root.properties)) {
      const prop = resolveRef(rawProp, defs);
      const options = extractEnumOptions(prop, defs);
      let kind: DebugCommandFieldKind;
      if (options) {
        kind = "enum";
      } else if (prop.type === "boolean") {
        kind = "boolean";
      } else if (prop.type === "integer") {
        kind = "integer";
      } else if (prop.type === "number") {
        kind = "number";
      } else if (prop.type === "string") {
        kind = "string";
      } else {
        kind = "json";
      }
      fields.push({
        name,
        kind,
        required: requiredSet.has(name),
        ...(typeof prop.description === "string" && { description: prop.description }),
        ...(prop.default !== undefined && { defaultValue: prop.default }),
        ...(options !== undefined && { options }),
      });
    }
    return fields;
  } catch {
    return [];
  }
}

function formatInputError(name: string, issue: SchemaIssue.Issue): DebugCommandError {
  const { issues } = SchemaIssue.makeFormatterStandardSchemaV1()(issue);
  const problems = issues.map((item) => {
    const path = (item.path ?? [])
      .map((seg) =>
        typeof seg === "object" && seg !== null && "key" in seg ? String(seg.key) : String(seg),
      )
      .join(".");
    return `${path || "input"}: ${item.message}`;
  });
  return new DebugCommandError({
    code: "INVALID_INPUT",
    command: name,
    problem: `[debug] command "${name}" invalid input: ${problems.join("; ")}`,
  });
}

function wrapExecutionError(name: string, error: unknown): DebugCommandError {
  if (error instanceof DebugCommandError) return error;
  const detail = error instanceof Error ? error.message : String(error);
  return new DebugCommandError({
    code: "EXECUTION_FAILED",
    command: name,
    problem: `[debug] command "${name}" failed: ${detail}`,
  });
}

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    "then" in value &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/** Disabled host used in production builds: lists nothing and fails explicitly on register/run. */
export function createDisabledDebugCommandHost(): DebugCommandHost {
  return {
    enabled: false,
    list: () => [],
    has: () => false,
    register(command) {
      throw new DebugCommandError({
        code: "DISABLED",
        command: command.name,
        problem: `[debug] cannot register debug command "${command.name}": runtime debug commands are disabled in production builds`,
      });
    },
    run(name) {
      throw new DebugCommandError({
        code: "DISABLED",
        command: name,
        problem: `[debug] cannot run debug command "${name}": runtime debug commands are disabled in production builds`,
      });
    },
    onChange: () => () => {},
    dispose() {},
  };
}

interface CommandEntry {
  readonly command: AnyDebugCommand;
  readonly summary: DebugCommandSummary;
}

/**
 * Creates a runtime debug command host bound to a live `App`.
 * Disabled automatically when `process.env.NODE_ENV === "production"` unless `options.enabled` overrides it.
 */
export function createDebugCommandHost(
  app: App,
  options: DebugCommandHostOptions = {},
): DebugCommandHost {
  const enabled = options.enabled ?? process.env.NODE_ENV !== "production";
  if (!enabled) return createDisabledDebugCommandHost();

  let activeApp: App | undefined = app;
  const entries = new Map<string, CommandEntry>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const fn of Array.from(listeners)) fn();
  };

  const host: DebugCommandHost = {
    get enabled() {
      return activeApp !== undefined;
    },
    list: () =>
      activeApp === undefined ? [] : [...entries.values()].map((entry) => entry.summary),
    has: (name) => activeApp !== undefined && entries.has(name),
    register(command) {
      if (activeApp === undefined) {
        throw new DebugCommandError({
          code: "DISABLED",
          command: command.name,
          problem: `[debug] cannot register debug command "${command.name}": debug command host has been disposed`,
        });
      }
      assertCommandName(command.name);
      rejectBareEmptyStruct(`[debug] command "${command.name}"`, command.input);
      if (entries.has(command.name)) {
        throw new DebugCommandError({
          code: "DUPLICATE_COMMAND",
          command: command.name,
          problem: `[debug] debug command "${command.name}" is already registered`,
        });
      }
      const entry: CommandEntry = {
        command,
        summary: {
          name: command.name,
          description: command.description,
          ...(command.category !== undefined && { category: command.category }),
          takesInput: command.input !== emptyDebugInput,
          fields: describeSchemaFields(command.input),
          presets: command.presets ? [...command.presets] : [],
        },
      };
      entries.set(command.name, entry);
      notify();
      return () => {
        if (entries.get(command.name) === entry) {
          entries.delete(command.name);
          notify();
        }
      };
    },
    run(name, input) {
      const targetApp = activeApp;
      if (targetApp === undefined) {
        throw new DebugCommandError({
          code: "DISABLED",
          command: name,
          problem: `[debug] cannot run debug command "${name}": debug command host has been disposed`,
        });
      }
      const entry = entries.get(name);
      if (!entry) {
        throw new DebugCommandError({
          code: "UNKNOWN_COMMAND",
          command: name,
          problem: `[debug] unknown debug command "${name}"`,
        });
      }
      const raw = input === undefined && entry.command.input === emptyDebugInput ? {} : input;
      const parsed = Schema.decodeUnknownResult(entry.command.input)(raw, {
        errors: "all",
        onExcessProperty: "error",
      });
      if (Result.isFailure(parsed)) {
        const error = formatInputError(name, parsed.failure.issue);
        log.warn("debug command {command} rejected: {problem}", {
          command: name,
          problem: error.problem,
        });
        throw error;
      }
      try {
        const result = entry.command.run(
          { app: targetApp, world: targetApp.world },
          parsed.success,
        );
        if (isPromiseLike(result)) {
          return Promise.resolve(result).then(
            (value) => {
              log.info("ran debug command {command}", { command: name });
              if (activeApp !== undefined) notify();
              return value;
            },
            (err) => {
              const wrapped = wrapExecutionError(name, err);
              log.warn("debug command {command} failed: {problem}", {
                command: name,
                problem: wrapped.problem,
              });
              throw wrapped;
            },
          );
        }
        log.info("ran debug command {command}", { command: name });
        notify();
        return result;
      } catch (err) {
        const wrapped = wrapExecutionError(name, err);
        log.warn("debug command {command} failed: {problem}", {
          command: name,
          problem: wrapped.problem,
        });
        throw wrapped;
      }
    },
    onChange(listener) {
      if (activeApp === undefined) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      if (activeApp === undefined) return;
      activeApp = undefined;
      entries.clear();
      const pending = Array.from(listeners);
      listeners.clear();
      for (const fn of pending) fn();
    },
  };

  for (const cmd of options.commands ?? []) host.register(cmd);
  return host;
}

/** Ordered stack of active bridges per `globalThis` key so overlapping/reloading apps restore cleanly. */
const activeBridges = new Map<string, DebugCommandBridge[]>();

/**
 * Exposes a frozen `DebugCommandBridge` on `globalThis[key]` for development console and automation
 * scripts. No-op when the host is disabled or `NODE_ENV === "production"`. Returns an idempotent cleanup hook.
 */
export function attachDebugBridge(
  host: DebugCommandHost,
  key: string = DEBUG_GLOBAL_KEY,
): () => void {
  if (!host.enabled || process.env.NODE_ENV === "production") return () => {};
  let detached = false;
  const bridge: DebugCommandBridge = Object.freeze({
    get enabled() {
      return !detached && host.enabled;
    },
    list: () => (detached ? [] : host.list()),
    has: (name: string) => !detached && host.has(name),
    run: (name: string, input?: unknown) => {
      if (detached) {
        throw new DebugCommandError({
          code: "DISABLED",
          command: name,
          problem: `[debug] cannot run debug command "${name}": debug bridge has been detached`,
        });
      }
      return host.run(name, input);
    },
  });
  let stack = activeBridges.get(key);
  if (!stack) {
    stack = [];
    activeBridges.set(key, stack);
  }
  stack.push(bridge);
  const globalRecord = globalThis as Record<string, unknown>;
  globalRecord[key] = bridge;
  return () => {
    if (detached) return;
    detached = true;
    const currentStack = activeBridges.get(key);
    if (!currentStack) return;
    const idx = currentStack.indexOf(bridge);
    if (idx >= 0) currentStack.splice(idx, 1);
    while (currentStack.length > 0 && !currentStack[currentStack.length - 1]!.enabled) {
      currentStack.pop();
    }
    if (currentStack.length === 0) {
      activeBridges.delete(key);
      if (globalRecord[key] === bridge) delete globalRecord[key];
    } else if (globalRecord[key] === bridge) {
      globalRecord[key] = currentStack[currentStack.length - 1]!;
    }
  };
}

/** Reads the active development command bridge from `globalThis[key]`, or `undefined` if absent. */
export function getDebugBridge(key: string = DEBUG_GLOBAL_KEY): DebugCommandBridge | undefined {
  const value = (globalThis as Record<string, unknown>)[key];
  if (
    typeof value === "object" &&
    value !== null &&
    "run" in value &&
    typeof (value as { run?: unknown }).run === "function"
  ) {
    return value as DebugCommandBridge;
  }
  return undefined;
}
