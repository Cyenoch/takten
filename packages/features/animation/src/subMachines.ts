import { DocumentError } from "@takten/scene";

import type { ParameterDocs } from "./condition";
import { normalizeMachine, type MachineDoc, type StateDoc } from "./machineDoc";

/** Names of the state machines that states of this one stand for. */
export const subMachinesOf = (doc: MachineDoc): string[] =>
  Object.values(doc.states).flatMap(({ machine }) => (machine === undefined ? [] : [machine]));

/**
 * Puts the states of every machine that a state stands for in the place of that state, as a group of the same name.
 * Parameters with the same name are one parameter; its default is the outer one.
 */
export function inlineMachines(
  name: string,
  doc: MachineDoc,
  docOf: (name: string) => MachineDoc,
  outer: readonly string[] = [],
): MachineDoc {
  const path = [...outer, name];
  const file = outer[0] ?? name;
  const fail = (message: string): never => {
    throw new DocumentError({ issues: [{ file, path: "", message }] });
  };
  if (outer.includes(name)) fail(`a state machine contains itself: ${path.join(" > ")}`);
  if (outer.length && doc.layers?.length) fail(name + "/layers: nested parallel layers");
  if (subMachinesOf(doc).length === 0) return doc;

  const starts = new Map<string, string>();
  const startOf = (place: string) => starts.get(place) ?? place;
  const parameters: Record<string, ParameterDocs[string]> = { ...doc.parameters };
  const states: Record<string, StateDoc> = {};
  const groups: Record<string, string> = {};
  const transitions = { ...doc.transitions };
  for (const [state, stateDoc] of Object.entries(doc.states)) {
    if (stateDoc.machine === undefined) {
      states[state] = stateDoc;
      continue;
    }
    const sub = inlineMachines(stateDoc.machine, docOf(stateDoc.machine), docOf, path);
    const inside = (place: string) => (place === "*" ? state : `${state}/${place}`);
    for (const [parameter, value] of Object.entries(sub.parameters ?? {})) {
      const known = (parameters[parameter] ??= value);
      if (typeof known !== typeof value) {
        fail(`parameter "${parameter}" has another type in "${stateDoc.machine}"`);
      }
    }
    starts.set(state, inside(sub.start));
    for (const [s, value] of Object.entries(sub.states)) states[inside(s)] = value;
    for (const [group, start] of Object.entries(sub.groups ?? {})) {
      groups[inside(group)] = inside(start);
    }
    for (const [id, t] of Object.entries(sub.transitions ?? {})) {
      if (Object.hasOwn(transitions, inside(id))) fail(`there are two transitions "${inside(id)}"`);
      transitions[inside(id)] = { ...t, from: inside(t.from), to: inside(t.to) };
    }
  }
  for (const [group, start] of Object.entries(doc.groups ?? {})) groups[group] = startOf(start);
  for (const [group, start] of starts) groups[group] = start;
  // Only now is it known whether the names inside of other machines exist.
  return normalizeMachine(
    {
      parameters,
      start: startOf(doc.start),
      groups,
      states,
      transitions,
      ...(doc.layers && { layers: doc.layers }),
    },
    name,
  );
}
