import { expect, test } from "bun:test";
import { compileSpatialSequence, compileTimeline, type TimelineTargetRef } from "@takten/animation";
import { animationKinds } from "@takten/animation/authoring";
import { validateSpatialSequence } from "@takten/animation/documents";
import { EditSession, findDataKind, parseData } from "@takten/commands";
import { ComponentRegistry } from "@takten/scene";

import { sequenceKeys, sequenceRows, selectedItems } from "./sequenceRows";
import {
  cutTo,
  duplicateCamera,
  newSequence,
  retimeSequence,
  setChannel,
  sequenceCommand,
} from "./sequenceEditing";

test("selecting overlapping cues targets a single event and adjacent actions stay on the same row", () => {
  const base = newSequence("scenes/cabin.scene", 30);
  const action = { kind: "prop", id: "door", property: "action" };
  const sound = { kind: "audio", id: "latch.wav", property: "play" };
  const doc = validateSpatialSequence({
    ...base,
    cues: [
      { time: 15, target: sound },
      { time: 15, target: sound, payload: { volume: 0.8 } },
    ],
    subclips: [
      { target: action, clip: "Open", start: 0, duration: 30 },
      { target: action, clip: "Close", start: 30, duration: 45 },
    ],
  });
  const rows = sequenceRows(
    doc,
    compileSpatialSequence(doc),
    new Map([["latch.wav", { duration: 1, peaks: [0, 1] }]]),
    null,
  );
  const cues = rows.filter((row) => row.kind === "cue");
  expect(cues).toHaveLength(2);
  expect(cues[0]?.spans?.[0]?.waveform?.(0.5, 1)).toBe(1);
  const clips = rows.filter((row) => row.kind === "clip");
  expect(clips.map((row) => row.times)).toEqual([[0, 1]]);
  const picked = selectedItems(rows, [
    { row: cues[1]!.id, time: 0.5 },
    { row: clips[0]!.id, time: 1 },
  ]);
  expect(picked).toEqual([
    { kind: "cue", index: 1 },
    { kind: "clip", index: 1 },
  ]);
});

const file = "assets/approach.timeline.json";
const lens: TimelineTargetRef = { kind: "camera3d", id: "close", property: "focalLength" };

test("a return cut and a group of picture and sound edits survive a single undo, redo and reopen", () => {
  const registry = new ComponentRegistry();
  const kinds = animationKinds({ registry });
  const kind = findDataKind(kinds, file)!;
  const base = newSequence({ id: "station" }, 30);
  const saved = parseData(kind, JSON.stringify(base), file);
  const session = new EditSession({
    registry,
    documents: new Map(),
    kinds,
    data: new Map([[file, saved]]),
  });
  const close = duplicateCamera(base, "main", "close");
  const doc = setChannel(cutTo(cutTo(close, 30, "close"), 60, "main"), lens, 30, 85);
  const before = validateSpatialSequence(
    {
      ...doc,
      markers: [{ time: 30, name: "lift" }],
      cues: [{ time: 30, target: { kind: "audio", id: "click.wav", property: "play" } }],
      subclips: [
        {
          start: 30,
          duration: 7,
          target: { kind: "actor", id: "runner", property: "action" },
          clip: "Lift",
        },
        {
          start: 30,
          duration: 9,
          target: { kind: "subtitle", id: "runner", property: "line" },
          clip: "intro.hello",
        },
      ],
    },
    file,
  );
  session.runBatch([sequenceCommand(file, before)], "user:editor");
  const track = before.tracks!.findIndex(
    (t) => t.target.id === "close" && t.target.property === "focalLength",
  );
  const { doc: after, items } = retimeSequence(
    before,
    [
      { kind: "cut", index: 1 },
      { kind: "key", index: track, tick: 30 },
      { kind: "cue", index: 0 },
      { kind: "marker", index: 0 },
      { kind: "clip", index: 0 },
      { kind: "clip", index: 1 },
    ],
    (t) => t + 3,
  );
  const rows = sequenceRows(after, compileSpatialSequence(after), new Map(), null);
  expect(sequenceKeys(rows, items).map((key) => key.time)).toEqual(Array(6).fill(33 / 30));
  session.runBatch([sequenceCommand(file, after)], "user:editor");
  session.undo("user:editor");
  expect(validateSpatialSequence(session.data.get(file), file)).toEqual(before);
  session.redo("user:editor");
  const reopened = validateSpatialSequence(
    parseData(kind, kind.serialize(session.data.get(file)!), file),
    file,
  );
  expect(reopened.spatial.shots.map(({ time, camera }) => [time, camera])).toEqual([
    [0, "main"],
    [33, "close"],
    [60, "main"],
  ]);
  expect(reopened.subclips?.map((item) => [item.start, item.duration])).toEqual([
    [33, 7],
    [33, 9],
  ]);
  const timeline = compileTimeline(reopened);
  expect(timeline.events.map((event) => event.time)).toEqual([33, 33]);
  const moved = timeline.tracks[track]!;
  expect(moved.kind === "numeric" && moved.sample(33)).toBe(85);
  expect(reopened.tracks![track]!.keys[30]).toBeUndefined();
  expect(reopened.tracks![track]!.keys[0]).toBe(35);
});

test("moving and cloning cues keeps the exact event selected when the waveform lanes change", () => {
  const click = { kind: "audio", id: "tone.wav", property: "play" };
  const source = validateSpatialSequence({
    ...newSequence("station.scene", 60),
    cues: [
      { target: click, time: 10 },
      { target: click, time: 15, payload: { volume: 0.3 } },
    ],
  });
  const moved = retimeSequence(source, [{ kind: "cue", index: 0 }], () => 20);
  expect(moved.items).toEqual([{ kind: "cue", index: 1 }]);
  const { doc, items } = retimeSequence(moved.doc, moved.items, () => 15, true);
  const rows = sequenceRows(
    doc,
    compileSpatialSequence(doc),
    new Map([["tone.wav", { duration: 2, peaks: [0.8] }]]),
    null,
  );
  expect(selectedItems(rows, sequenceKeys(rows, items))).toEqual([{ kind: "cue", index: 1 }]);
  expect(retimeSequence(doc, items, null).doc).toEqual(moved.doc);
});

test("moving a path into an occupied frame fails before any selected channel changes", () => {
  const path = { kind: "actor", id: "guest", property: "x" };
  const base = setChannel(setChannel(newSequence("station.scene", 60), path, 10, 1), path, 20, 2);
  expect(() => retimeSequence(base, [{ kind: "key", index: 7, tick: 10 }], () => 20)).toThrow(
    "key collision",
  );
  expect(base.tracks![7]!.keys).toEqual({ 10: 1, 20: 2 });
});
