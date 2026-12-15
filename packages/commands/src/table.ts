import type { ComponentRegistry } from "@takten/scene";

import { addAsset, deleteAsset } from "./assetFiles";
import { renameAsset } from "./assetRename";
import { branchCommands } from "./branch";
import { basicCommands } from "./builtin";
import type { Command } from "./command";
import { contentCommands } from "./contentCommands";
import type { DataKind } from "./data";

const fileCommands = [renameAsset, addAsset, deleteAsset];

/** They move files at once, so each has to be a step of its own. */
export const FILE_COMMANDS: ReadonlySet<string> = new Set(fileCommands.map(({ name }) => name));

/** What every session can do; it also has the commands of its project. */
export const builtinCommands: readonly Command[] = [
  ...basicCommands,
  ...branchCommands,
  ...contentCommands,
  ...fileCommands,
];

/** What `src/authoring.ts` exports that decides the commands of a project. */
export interface CommandSources {
  readonly registry: ComponentRegistry;
  readonly dataKinds?: readonly DataKind[];
  /** Those the project lists itself, e.g. ones that need several formats. */
  readonly commands?: readonly Command[];
}

/**
 * The commands of a project besides the built-in ones: those of its `dataKinds`, then its own. Throws if two
 * commands share a name, or if one needs a component, preset or format that the project does not have. The tools
 * call it once per load of `src/authoring.ts` and hand the result to everything that runs or lists commands.
 */
export function projectCommands({
  registry,
  dataKinds = [],
  commands = [],
}: CommandSources): readonly Command[] {
  const builtinByName = new Map(builtinCommands.map((command) => [command.name, command]));
  const byName = new Map<string, Command>();
  const add = (command: Command) => {
    const known = builtinByName.get(command.name) ?? byName.get(command.name);
    if (known === command) return;
    if (known !== undefined) throw new Error(`[commands] two commands are named "${command.name}"`);
    byName.set(command.name, command);
  };
  for (const kind of dataKinds) {
    for (const command of kind.commands ?? []) add(command);
  }
  for (const command of commands) add(command);
  const collected = [...byName.values()];
  const context = { registry, kinds: dataKinds };
  for (const command of collected) command.check?.(context);
  return collected;
}
