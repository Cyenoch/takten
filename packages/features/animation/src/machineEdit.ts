import { CommandError } from "@takten/commands";

import { isInside } from "./machine";
import type { MachineDoc, MotionDoc, StateDoc, TransitionDoc } from "./machineDoc";

/** Edits that reach every mention of a name. Each returns a new document; the rest is set directly. */

const invalid = (message: string) =>
  new CommandError({ code: "INVALID_INPUT", message: `[animation] ${message}` });

type Entries<T> = { readonly [key: string]: T };

function mapEntries<T>(
  entries: Entries<T>,
  key: (key: string) => string,
  value: (value: T) => T = (v) => v,
): Entries<T> {
  return Object.fromEntries(Object.entries(entries).map(([k, v]) => [key(k), value(v)]));
}

function checkPlace(doc: MachineDoc, place: string): void {
  if (!Object.keys(doc.states).some((state) => isInside(state, place))) {
    throw invalid(`there is no state or group "${place}"`);
  }
}

/** Renames a state, or a group with everything in it, where the machine mentions it. */
export function renameState(doc: MachineDoc, from: string, to: string): MachineDoc {
  checkPlace(doc, from);
  const renamed = (place: string) =>
    isInside(place, from) ? to + place.slice(from.length) : place;
  const names = Object.keys(doc.states).map(renamed);
  const twice = names.find((name, i) => names.indexOf(name) !== i);
  if (twice !== undefined) throw invalid(`there already is a state "${twice}"`);
  const rename = (t: TransitionDoc) => ({ ...t, from: renamed(t.from), to: renamed(t.to) });
  return {
    ...doc,
    start: renamed(doc.start),
    states: mapEntries(doc.states, renamed),
    ...(doc.groups && { groups: mapEntries(doc.groups, renamed, renamed) }),
    ...(doc.transitions && { transitions: mapEntries(doc.transitions, (id) => id, rename) }),
    ...(doc.editor && { editor: mapEntries(doc.editor, renamed) }),
  };
}

/** Deletes states, or groups with everything in them, and the transitions that lead from or to them. */
export function deleteStates(doc: MachineDoc, places: readonly string[]): MachineDoc {
  for (const place of places) checkPlace(doc, place);
  const isGone = (state: string) => places.some((place) => isInside(state, place));
  if (isGone(doc.start)) {
    throw invalid(`the machine starts at "${doc.start}"; give it another start first`);
  }
  const states = Object.entries(doc.states).filter(([state]) => !isGone(state));
  /** A group goes with its last state. */
  const isLeft = (place: string) =>
    place === "*" ||
    (!isGone(place) &&
      states.some(
        ([s, { machine }]) => isInside(s, place) || (machine !== undefined && isInside(place, s)),
      ));
  const groups = Object.entries(doc.groups ?? {}).filter(([group]) => isLeft(group));
  for (const [group, start] of groups) {
    if (isGone(start))
      throw invalid(`"${group}" starts at "${start}"; give it another start first`);
  }
  const transitions = Object.entries(doc.transitions ?? {}).filter(
    ([, { from, to }]) => isLeft(from) && isLeft(to),
  );
  const editor = Object.entries(doc.editor ?? {}).filter(([place]) => isLeft(place));
  return {
    ...doc,
    states: Object.fromEntries(states),
    ...(doc.groups && { groups: Object.fromEntries(groups) }),
    ...(doc.transitions && { transitions: Object.fromEntries(transitions) }),
    ...(doc.editor && { editor: Object.fromEntries(editor) }),
  };
}

/** Renames a parameter in conditions and motions too. Machines that states stand for keep their own names. */
export function renameParameter(doc: MachineDoc, from: string, to: string): MachineDoc {
  const { parameters = {} } = doc;
  if (!Object.hasOwn(parameters, from)) throw invalid(`there is no parameter "${from}"`);
  if (Object.hasOwn(parameters, to)) throw invalid(`there already is a parameter "${to}"`);
  const renamed = (name: string) => (name === from ? to : name);

  const motion = <T extends MotionDoc>(m: T): T => {
    if (m.blend) {
      const { x, y, points } = m.blend;
      const blend = {
        ...m.blend,
        x: renamed(x),
        ...(y !== undefined && { y: renamed(y) }),
        points: mapEntries(points, (id) => id, motion),
      };
      return { ...m, blend };
    }
    if (m.add) {
      const { base, delta, weight } = m.add;
      const add = {
        base: motion(base),
        delta: motion(delta),
        ...(weight !== undefined && { weight: renamed(weight) }),
      };
      return { ...m, add };
    }
    return m.at === undefined ? m : { ...m, at: renamed(m.at) };
  };
  const state = (s: StateDoc): StateDoc => {
    if (s.machine !== undefined) return s;
    const next = motion(s);
    return typeof next.speed === "string" ? { ...next, speed: renamed(next.speed) } : next;
  };
  const transition = (t: TransitionDoc): TransitionDoc =>
    t.when === undefined ? t : { ...t, when: t.when.replace(/[\w.]+/g, renamed) };
  return {
    ...doc,
    parameters: mapEntries(parameters, renamed),
    ...(doc.layers && {
      layers: doc.layers.map((layer) => (layer.weight === from ? { ...layer, weight: to } : layer)),
    }),
    states: mapEntries(doc.states, (name) => name, state),
    ...(doc.transitions && { transitions: mapEntries(doc.transitions, (id) => id, transition) }),
  };
}
