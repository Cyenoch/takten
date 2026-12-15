import {
  CommandError,
  defineCommand,
  type Command,
  type DataRoot,
  type Draft,
} from "@takten/commands";
import type { JsonValue } from "@takten/scene";
import { Schema } from "effect";

import { TRACK_SECTIONS, type ClipDoc } from "./clipDoc";
import { deleteKeys, insertKey, moveKeys, recordKeys, scaleKeys } from "./clipEdit";
import { CLIP_SUFFIX, MACHINE_SUFFIX } from "./compile";
import type { MachineDoc } from "./machineDoc";
import { deleteStates, renameParameter, renameState } from "./machineEdit";

const file = Schema.String.annotate({ description: "Clip, e.g. anim/swing.clip.json" });
const key = Schema.Struct({
  section: Schema.Literals(TRACK_SECTIONS),
  id: Schema.String.annotate({
    description: "Id of the track; for `tracks` its path, e.g. arm:Transform2D.x",
  }),
  time: Schema.Finite.annotate({ description: "Seconds, as in the file" }),
});
const keys = Schema.Array(key).check(Schema.isMinLength(1));

const machineFile = Schema.String.annotate({
  description: "State machine, e.g. anim/hero.machine.json",
});
const place = Schema.String.annotate({
  description: "A state such as air/jump, or a group such as air",
});

const editorOf =
  <T>(suffix: string) =>
  (draft: Draft, path: string, change: (doc: T) => T): void => {
    const data = draft.dataFile(path);
    if (!path.endsWith(suffix)) {
      throw new CommandError({
        code: "INVALID_INPUT",
        message: `${path} does not end with ${suffix}`,
      });
    }
    draft.replaceData(path, change(data as T) as DataRoot);
  };
const edit = editorOf<ClipDoc>(CLIP_SUFFIX);
const editMachine = editorOf<MachineDoc>(MACHINE_SUFFIX);
const ofClips = { kinds: [CLIP_SUFFIX] };
const ofMachines = { kinds: [MACHINE_SUFFIX] };

/** Spread it into the `commands` of the project. What these do not do is set with `data.set`. */
export const animationCommands: readonly Command[] = [
  defineCommand(
    "clip.insertKey",
    "Sets the key of a track at a time. A property track is created if the clip does not have it.",
    Schema.Struct({
      file,
      key,
      value: Schema.Json.annotate({
        description: 'As in the file, e.g. 12 or { "value": 12, "ease": "smooth" }',
      }),
    }),
    (draft, input) =>
      edit(draft, input.file, (doc) => insertKey(doc, input.key, input.value as JsonValue)),
    ofClips,
  ),
  defineCommand(
    "clip.record",
    "Sets properties to values at a time, creating the tracks they need. Keys already there keep their ease.",
    Schema.Struct({
      file,
      time: Schema.Finite.annotate({ description: "Seconds" }),
      values: Schema.Record(Schema.String, Schema.Json).annotate({
        description: 'By track, as in scenes, e.g. { "arm:Transform2D.rotation": 1.5 }',
      }),
    }),
    (draft, input) =>
      edit(draft, input.file, (doc) =>
        recordKeys(doc, input.time, input.values as Record<string, JsonValue>),
      ),
    ofClips,
  ),
  defineCommand(
    "clip.deleteKeys",
    "Deletes keys, and the tracks that have none left.",
    Schema.Struct({ file, keys }),
    (draft, input) => edit(draft, input.file, (doc) => deleteKeys(doc, input.keys)),
    ofClips,
  ),
  defineCommand(
    "clip.moveKeys",
    "Moves keys in time, all by the same, and not before 0. They replace other keys that are in their way.",
    Schema.Struct({ file, keys, seconds: Schema.Finite }),
    (draft, input) => edit(draft, input.file, (doc) => moveKeys(doc, input.keys, input.seconds)),
    ofClips,
  ),
  defineCommand(
    "clip.scaleKeys",
    "Moves keys away from a time by a factor, or towards it below 1, with their Bezier handles.",
    Schema.Struct({
      file,
      keys,
      pivot: Schema.Finite.annotate({ description: "Seconds; a key here stays" }),
      factor: Schema.Finite,
    }),
    (draft, input) =>
      edit(draft, input.file, (doc) => scaleKeys(doc, input.keys, input.pivot, input.factor)),
    ofClips,
  ),
  defineCommand(
    "machine.renameState",
    "Renames a state, or a group with its states, also in transitions and starts.",
    Schema.Struct({ file: machineFile, from: place, to: place }),
    (draft, input) =>
      editMachine(draft, input.file, (doc) => renameState(doc, input.from, input.to)),
    ofMachines,
  ),
  defineCommand(
    "machine.deleteStates",
    "Deletes states, or groups with their states, and all transitions from and to them.",
    Schema.Struct({ file: machineFile, states: Schema.Array(place).check(Schema.isMinLength(1)) }),
    (draft, input) => editMachine(draft, input.file, (doc) => deleteStates(doc, input.states)),
    ofMachines,
  ),
  defineCommand(
    "machine.renameParameter",
    "Renames a parameter, also in conditions and motions of this file, but not in machines that states stand for.",
    Schema.Struct({ file: machineFile, from: Schema.String, to: Schema.String }),
    (draft, input) =>
      editMachine(draft, input.file, (doc) => renameParameter(doc, input.from, input.to)),
    ofMachines,
  ),
];
