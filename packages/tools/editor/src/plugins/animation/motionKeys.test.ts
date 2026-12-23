import { expect, test } from "bun:test";
import {
  editMotion,
  sampleMotion,
  type MotionDocument,
  type MotionClip,
} from "@takten/animation/motion";
import {
  copyPose,
  pastePose,
  editKeys as applyKeys,
  selectedKeys,
  type KeyEdit,
} from "./motionKeys";

const swing: MotionClip = {
  scene: "Model",
  name: "Swing",
  duration: 1,
  tracks: [
    {
      target: "hand",
      path: "rotation",
      interpolation: "CUBICSPLINE",
      keys: [0, 0.25, 1].map((time) => ({
        time,
        value: [0, 0, 0, 1],
        inTangent: [2, 0, 0, 0],
        outTangent: [4, 0, 0, 0],
      })),
    },
  ],
};
const selection = [{ row: "hand:rotation", time: 0.25 }];
function editKeys(clip: MotionClip, keys: typeof selection, edit: KeyEdit) {
  return applyKeys(
    {
      version: 1,
      model: "arm.voxel",
      rig: { kind: "skeleton", joints: { hand: { pivot: [0, 0, 0] } }, bindings: {} },
      clips: { swing: clip },
      sockets: {},
    },
    "swing",
    keys,
    edit,
  );
}

test("a quaternion retimes as one key and its two derivatives follow playback speed", () => {
  const { clip, keys } = editKeys(swing, selection, { kind: "scale", pivot: 0, factor: 2 });
  expect(clip.tracks[0]!.keys[1]).toEqual({
    time: 0.5,
    value: [0, 0, 0, 1],
    inTangent: [1, 0, 0, 0],
    outTangent: [2, 0, 0, 0],
  });
  expect(keys).toEqual([{ row: "hand:rotation", time: 0.5 }]);
  expect(swing.tracks[0]!.keys[1]!.time).toBe(0.25);
});

test("dragging nonadjacent channels previews the same tracks and order as accepting the edit", () => {
  const tracks: MotionClip["tracks"] = [swing.tracks[0]!];
  for (const path of ["translation", "scale"] as const) {
    tracks.push({
      target: "hand",
      path,
      interpolation: "LINEAR",
      locked: path === "translation",
      keys: [{ time: 0.25, value: [1, 2, 3] }],
    });
  }
  const doc: MotionDocument = {
    version: 1,
    model: "arm.voxel",
    rig: { kind: "skeleton", joints: { hand: { pivot: [0, 0, 0] } }, bindings: {} },
    clips: { swing: { ...swing, tracks }, other: { ...swing, name: "Other" } },
    sockets: {},
  };
  const preview = applyKeys(doc, "swing", [...selection, { row: "hand:scale", time: 0.25 }], {
    kind: "shift",
    seconds: 0.25,
  });
  const saved = editMotion(doc, { changes: preview.changes });
  expect(preview.clip).toEqual(saved.clips.swing!);
  expect(preview.clip.tracks.map((t) => t.keys.map((k) => k.time))).toEqual([
    [0, 0.5, 1],
    [0.25],
    [0.5],
  ]);
});

test("duplicate and paste report encoded collisions before modifying any channel", () => {
  expect(() =>
    editKeys(swing, selection, { kind: "shift", seconds: 0.750000001, clone: true }),
  ).toThrow(/hand.*rotation.*1/);
  const copied = selectedKeys(swing, selection);
  const { clip } = editKeys(swing, [], { kind: "paste", copied, time: 0.5 });
  expect(clip.tracks[0]!.keys.map((k) => k.time)).toEqual([0, 0.25, 0.5, 1]);
  expect(() => editKeys(clip, [], { kind: "paste", copied, time: 0.5 })).toThrow(/0.5/);
  expect(() =>
    editKeys({ ...swing, tracks: [{ ...swing.tracks[0]!, locked: true }] }, selection, {
      kind: "delete",
    }),
  ).toThrow(/locked/);
});

test("pasting a pose keys the copied joint values even after editing the source frame", () => {
  const grid = { cellSize: 1, pivot: [0, 0, 0] as [number, number, number] };
  const source: MotionDocument = {
    version: 1,
    model: "arm.voxel",
    rig: { kind: "skeleton", joints: { hand: { pivot: [0, 0, 0] } }, bindings: {} },
    clips: { swing },
    sockets: {},
  };
  const pose = sampleMotion(source, "swing", 0, grid);
  const snapshot = copyPose(pose, ["hand"]);
  pose.local.hand!.rotation = [0, 0, 1, 0];
  const edited = editMotion(
    source,
    {
      changes: [
        {
          kind: "setKey",
          clip: "swing",
          path: "rotation",
          target: "hand",
          time: 0,
          value: pose.local.hand!.rotation,
        },
        ...pastePose(snapshot, ["hand"], "swing", 0.5),
      ],
    },
    grid,
  );
  expect(sampleMotion(edited, "swing", 0, grid).local.hand!.rotation).toEqual([0, 0, 1, 0]);
  expect(sampleMotion(edited, "swing", 0.5, grid).local.hand!.rotation).toEqual([0, 0, 0, 1]);
});
