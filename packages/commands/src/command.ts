import type { ComponentRegistry } from "@takten/scene";
import { Schema } from "effect";

import type { DataKind, ProjectView } from "./data";
import type { Draft } from "./draft";

/** Input schema for a command or tool that takes no arguments (`{}` only). */
export const emptyInput = Schema.Record(Schema.String, Schema.Never);

/** Rejects a bare, unchecked top-level `Schema.Struct({})`, which accepts non-objects and excess properties. */
export function rejectBareEmptyStruct(label: string, input: Schema.Decoder<unknown>): void {
  const { ast } = input;
  if (
    ast._tag === "Objects" &&
    ast.propertySignatures.length === 0 &&
    ast.indexSignatures.length === 0 &&
    !ast.checks?.length &&
    !ast.encoding?.length
  ) {
    throw new Error(
      `${label}: bare Schema.Struct({}) accepts non-objects and excess properties; use emptyInput`,
    );
  }
}

export interface CommandContext {
  readonly registry: ComponentRegistry;
  readonly kinds: readonly DataKind[];
}

export interface Command<
  Name extends string = string,
  Input extends Schema.Decoder<unknown> = Schema.Decoder<unknown>,
> {
  readonly name: Name;
  /** One sentence for the command palette and for agents. */
  readonly description: string;
  readonly input: Input;
  /**
   * Throws if the project lacks a component, preset or format that the command needs; see `CommandNeeds`.
   * `projectCommands` asks once per load of the project, so `apply` can rely on them.
   */
  check?(context: CommandContext): void;
  /** Edits the draft, or throws `CommandError`. Must depend on nothing but the draft and the input. */
  apply(draft: Draft, input: unknown): void;
  /** Rebind references restored by undo when a dependency changed its internal order. */
  restoreReferences?(draft: Draft, current: ProjectView, goal: ProjectView, input: unknown): void;
}

export interface CommandNeeds {
  /**
   * The formats of the files that the command reads or writes, by the end of their names, e.g. `.tileset.json`. Also
   * for a command that the format itself brings: a project can list it without the format.
   */
  readonly kinds?: readonly string[];
  /** Throws if the project lacks something else, e.g. a component or a preset. */
  readonly check?: (context: CommandContext) => void;
}

export function defineCommand<Name extends string, S extends Schema.Decoder<unknown>>(
  name: Name,
  description: string,
  input: S,
  apply: (draft: Draft, input: S["Type"]) => void,
  { kinds, check }: CommandNeeds = {},
): Command<Name, S> {
  rejectBareEmptyStruct(`[commands] ${name}`, input);
  // The session parses the input with `input` before it calls `apply`.
  return {
    name,
    description,
    input,
    ...((kinds || check) && {
      check(context) {
        if (kinds) requireKinds(name, context, kinds);
        check?.(context);
      },
    }),
    apply: (draft, value) => apply(draft, value as S["Type"]),
  };
}

/** Throws if the project has no format for one of `suffixes`, e.g. `.tileset.json`. */
function requireKinds(
  command: string,
  { kinds }: CommandContext,
  suffixes: readonly string[],
): void {
  const missing = suffixes.filter((suffix) => !kinds.some((kind) => kind.suffix === suffix));
  if (missing.length === 0) return;
  const names = missing.map((suffix) => JSON.stringify(suffix)).join(", ");
  throw new Error(
    `[commands] ${command} needs the formats ${suffixes.map((s) => JSON.stringify(s)).join(", ")} in \`dataKinds\`; missing: ${names}`,
  );
}
