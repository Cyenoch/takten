import { isObject, jsonEqual, type ComponentRegistry, type EntitySource } from "@takten/scene";

import { CommandError } from "./errors";
import { locate } from "./locate";
import { setAt } from "./ops";
import type { CommandCall, Files } from "./session";

interface Target {
  readonly file: string;
  readonly entity: string;
}

interface Conflict extends Target {
  readonly current: EntitySource;
  readonly proposed: EntitySource;
  readonly replace: boolean;
}

const keyOf = ({ file, entity }: Target) => JSON.stringify([file, entity]);

/** Compute normalized placements with the registered command itself, including preset children. */
export function planPlacements(
  registry: ComponentRegistry,
  initial: Files,
  calls: readonly CommandCall[],
  replace: readonly Target[],
  evaluate: (files: Files, call: CommandCall) => Files,
) {
  const commands: CommandCall[] = [];
  const skipped: Target[] = [];
  const conflicts: Conflict[] = [];
  const selected = new Set(replace.map(keyOf));
  const seen = new Set<string>();
  let working = initial;
  let pendingWrite: { file: string; command: CommandCall } | undefined;
  for (const [index, call] of calls.entries()) {
    const { name, input } = call;
    try {
      const placement = name === "entity.create" || name === "prefab.instantiate";
      if (
        !placement ||
        !isObject(input) ||
        typeof input.file !== "string" ||
        typeof input.entity !== "string"
      ) {
        working = evaluate(working, call);
        commands.push(call);
        continue;
      }
      const { file, entity } = input;
      const original = working.documents.get(file);
      const children =
        typeof input.preset === "string" ? registry.preset(input.preset)?.children : undefined;
      const targets = [entity, ...Object.keys(children ?? {}).map((child) => `${entity}-${child}`)];
      const occupied = new Map<string, EntitySource>();
      let stripped = original;
      for (const id of targets) {
        const key = keyOf({ file, entity: id });
        if (seen.has(key)) throw Error(`Duplicate target ${file}#${id}`);
        seen.add(key);
        const at = stripped && locate(stripped, id);
        if (at?.kind === "own") {
          occupied.set(id, at.source);
          stripped = setAt(stripped, at.path, undefined)?.document;
        }
      }
      if (!occupied.size || !original || !stripped) {
        working = evaluate(working, call);
        commands.push(call);
        continue;
      }
      const candidate = evaluate(
        { ...working, documents: new Map(working.documents).set(file, stripped) },
        call,
      );
      const proposed = candidate.documents.get(file)!;
      let next = original;
      for (const id of targets) {
        const target = { file, entity: id };
        const at = locate(proposed, id);
        if (at?.kind !== "own") throw Error(`Missing generated target ${file}#${id}`);
        const current = occupied.get(id);
        // Added children belong to other stable keys. Keep them even on explicit replacement.
        const value = current?.added ? { ...at.source, added: current.added } : at.source;
        if (current) {
          if (jsonEqual(current, value)) {
            skipped.push(target);
            continue;
          }
          const accept = selected.delete(keyOf(target));
          conflicts.push({ ...target, current, proposed: value, replace: accept });
          if (!accept) continue;
        }
        const updated = setAt(next, at.path, value)?.document;
        if (!updated) throw Error(`Cannot replace ${file}#${id}`);
        next = updated;
      }
      if (next !== original) {
        const write = { name: "document.write", input: { file, document: next } };
        working = evaluate(working, write);
        // Each replacement already contains the preceding placements in this document.
        if (pendingWrite?.file === file && commands.at(-1) === pendingWrite.command) commands.pop();
        commands.push(write);
        pendingWrite = { file, command: write };
      }
    } catch (error) {
      throw new CommandError({
        code: error instanceof CommandError ? error.code : "INVALID_INPUT",
        message: `commands[${index}] ${name}: ${error instanceof Error ? error.message : String(error)}`,
        ...(error instanceof CommandError && { issues: error.issues }),
      });
    }
  }
  if (selected.size)
    throw new CommandError({
      code: "CONFLICT",
      message: `No conflict at selected target ${[...selected].join(", ")}`,
    });
  return { commands, skipped, conflicts };
}
