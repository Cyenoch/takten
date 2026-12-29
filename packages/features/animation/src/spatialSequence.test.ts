import { expect, test } from "bun:test";
import { affine3D, cubicBezier } from "@takten/math";
import { silentAudio } from "@takten/audio-silent";
import { runTest } from "@takten/core/testing";
import { ComponentRegistry, DocumentError } from "@takten/scene";
import { EditSession, findDataKind, parseData } from "@takten/commands";

import {
  assertSpatialPlayhead,
  compileSpatialSequence,
  createSpatialAudioPlayer,
  createUnifiedTimelinePlayer,
  type TimelineTrackDoc,
  type UnifiedTimelinePlayerOptions,
} from "./index";
import { animationKinds } from "./authoring";
import { registry as animationRegistry, setup } from "./testing";
import {
  compileTimelineData,
  compileTimelineDoc,
  serializeTimeline,
  validateSpatialSequence,
} from "./documents";

const file = "assets/takes/arrival.timeline.json";
const camera = (id: string, property: string, value: number) => ({
  target: { kind: "camera3d", id, property },
  keys: { 0: value },
});

function take() {
  return {
    duration: 60,
    spatial: {
      stepRate: 60,
      scene: { id: "arrival", params: { day: 3 } },
      shots: [{ time: 0, id: "intro", camera: "wide" }],
    },
    tracks: [
      camera("wide", "x", 0),
      camera("wide", "y", 1),
      camera("wide", "z", 5),
      camera("wide", "targetX", 0),
      camera("wide", "targetY", 1),
      camera("wide", "targetZ", 0),
      camera("wide", "focalLength", 12),
    ],
    subclips: [
      {
        target: { kind: "actor", id: "runner", property: "action" },
        start: 2,
        duration: 20,
        clip: "Lift",
      },
      {
        target: { kind: "subtitle", id: "runner", property: "line" },
        start: 5,
        duration: 10,
        clip: "line.hello",
      },
      {
        target: { kind: "audio", id: "pass", property: "sound" },
        start: 1,
        duration: 45,
        clip: "pass.wav",
      },
    ],
    cues: [{ time: 10, target: { kind: "audio", id: "open.wav", property: "play" } }],
  };
}

test("timeline authoring preserves scene launch and exposes only file references to rename", () => {
  const registry = new ComponentRegistry();
  const kinds = animationKinds({ registry });
  const kind = findDataKind(kinds, file)!;
  const doc = validateSpatialSequence(take(), file);
  const parsed = parseData(kind, serializeTimeline(doc, file), file);
  expect(parsed).toEqual(take());
  expect(kind.serialize(parsed)).toBe(serializeTimeline(doc, file));
  expect(kind.assets!(parsed)).toEqual([
    { path: ["cues", "0", "target", "id"], asset: "open.wav" },
    { path: ["subclips", "2", "clip"], asset: "pass.wav" },
  ]);
  const session = new EditSession({
    registry,
    documents: new Map(),
    kinds,
    data: new Map([[file, parsed]]),
  });
  session.run("asset.rename", { from: "assets/pass.wav", to: "assets/slow.wav" }, "user:author");
  expect(validateSpatialSequence(session.data.get(file)).subclips?.[2]?.clip).toBe("slow.wav");
  session.undo("user:author");
  expect(session.data.get(file)).toEqual(parsed);
});

test("renaming a shared texture updates entity keys across timelines and undo restores every use", () => {
  const kinds = animationKinds({ registry: animationRegistry });
  const kind = findDataKind(kinds, file)!;
  const target = { kind: "entity", id: "runner", property: "Sprite.texture" };
  const texture = { target, keys: { 0: "runner.png", 30: { value: "runner.png#jump" }, 60: "" } };
  const doc = take();
  const spatial = { ...doc, tracks: [...doc.tracks, texture] };
  const other = "assets/overlay.timeline.json";
  const overlay = {
    tracks: [
      { target: { ...target, property: "SkinnedMesh2D.texture" }, keys: { 0: "runner.png" } },
      { target: { ...target, property: "SpriteAnimation.sequence" }, keys: { 0: "runner.png" } },
      { target: { ...target, kind: "ui" }, keys: { 0: "runner.png" } },
    ],
  };
  const data = new Map([
    [file, parseData(kind, JSON.stringify(spatial), file)],
    [other, parseData(kind, JSON.stringify(overlay), other)],
  ]);
  const session = new EditSession({
    registry: animationRegistry,
    documents: new Map(),
    kinds,
    data,
  });
  const from = "assets/runner.png";
  session.run("asset.rename", { from, to: "assets/hero.png" }, "user:author");
  const paths: string[] = [];
  compileTimelineDoc(validateSpatialSequence(session.data.get(file)), file, {
    registry: animationRegistry,
    resolveAsset: (_, path) => paths.push(path),
  });
  expect(paths).toEqual(["hero.png", "hero.png#jump"]);
  expect(session.data.get(other)).toMatchObject({
    tracks: [
      { keys: { 0: "hero.png" } },
      { keys: { 0: "runner.png" } },
      { keys: { 0: "runner.png" } },
    ],
  });
  session.undo("user:author");
  expect(session.data).toEqual(data);
  expect(() =>
    session.run("asset.delete", { file: from, to: ".takten/files/1/runner.png" }, "user:author"),
  ).toThrow(/arrival\.timeline\.json/);
  expect(kind.assets!({ tracks: [texture] })).toEqual([
    { path: ["tracks", "0", "keys", "0"], asset: "runner.png" },
    { path: ["tracks", "0", "keys", "30", "value"], asset: "runner.png#jump" },
  ]);
});

test("a rejected edit locates ambiguous cuts, conflicting lenses and overlapping actions", () => {
  const doc = take();
  doc.spatial.shots.push({ time: 0, id: "insert", camera: "missing" });
  doc.tracks.push(camera("wide", "fovY", 60));
  doc.subclips.push({ ...doc.subclips[0]!, start: 21 });
  try {
    validateSpatialSequence({ ...doc, markers: [{ time: 1.25, name: "land" }] }, file);
  } catch (error) {
    if (!(error instanceof DocumentError)) throw error;
    expect(error.issues.every((issue) => issue.file === file)).toBeTrue();
    expect(error.issues.map((issue) => issue.path).sort()).toEqual([
      "/markers/0/time",
      "/spatial/shots/1/camera",
      "/spatial/shots/1/time",
      "/subclips/3/start",
      "/tracks/7/target/property",
    ]);
    return;
  }
  throw new Error("accepted an invalid sequence");
});

test("a loaded timeline keeps its handle across App-local edits and rejects an incompatible rate", async () => {
  const source = take();
  const files = { [file]: JSON.stringify(source) };
  const live = setup(files);
  const preview = setup(files);
  const handle = live.anim.timeline(file);
  const other = preview.anim.timeline(file);
  await Promise.all([
    runTest(live.assets.whenLoaded([handle])),
    runTest(preview.assets.whenLoaded([other])),
  ]);
  expect(live.anim.spatialSequenceOf(handle).stepRate).toBe(60);
  expect(
    preview.anim.replaceTimeline(file, compileTimelineData({ ...source, duration: 70 }, file)),
  ).toBe(other);
  expect(preview.anim.timelineOf(other).duration).toBe(70);
  expect(live.anim.timelineOf(handle).duration).toBe(60);
  const wrong = compileTimelineData(
    { ...source, spatial: { ...source.spatial, stepRate: 30 } },
    file,
  );
  expect(() => preview.anim.replaceTimeline(file, wrong)).toThrow(/arrival.*stepRate/);
  expect(preview.anim.spatialSequenceOf(other).duration).toBe(70);
});

test("a loaded or replaced take brings its audio along before the first step", async () => {
  const source = take();
  const { anim, assets } = setup(
    { [file]: JSON.stringify(source) },
    undefined,
    undefined,
    silentAudio(),
  );
  const handle = anim.timeline(file);
  const release = anim.bindSpatialSequence(handle, () => 0);
  await runTest(assets.whenLoaded([handle]));
  const status = (path: string) => assets.status(assets.declare("sound", path)).state;
  expect(status("open.wav")).toBe("loaded");
  expect(status("pass.wav")).toBe("loaded");
  const cue = source.cues[0]!;
  anim.replaceTimeline(
    file,
    compileTimelineData(
      {
        ...source,
        cues: [{ ...cue, payload: { sound: "revised.wav" } }],
      },
      file,
    ),
  );
  await runTest(assets.whenLoaded([handle]));
  expect(status("revised.wav")).toBe("loaded");
  release();
});

test("audio spans join at the playhead, retain completed voices and end on edits or seeks", async () => {
  const audio = silentAudio();
  const { anim, app, assets } = setup({}, undefined, undefined, audio);
  const original = take();
  const first = original.subclips[2]!;
  const source = {
    ...original,
    subclips: [
      { ...first, clipIn: 10, speed: 2, start: 0 },
      { ...first, target: { ...first.target, id: "bells" }, clip: "bell.wav", start: 20 },
    ],
  };
  const handle = anim.replaceTimeline(
    file,
    compileTimelineData(
      {
        ...source,
        duration: 70,
      },
      file,
    ),
  );
  const player = createSpatialAudioPlayer(app);
  const update = (step: number) => player.update(anim.spatialSequenceOf(handle), step);
  await runTest(assets.whenLoaded([handle]));
  update(0);
  update(0);
  update(20);
  update(30);
  const starts = () => audio.calls.filter((c) => c.type === "start");
  expect(starts()).toMatchObject([
    { path: "pass.wav", from: 10 / 60, pitch: 2, duration: 90 / 60 },
    { path: "bell.wav", from: 0, duration: 45 / 60 },
  ]);
  app.setExecutionPhase("scrub_resim");
  update(10);
  expect(starts()).toHaveLength(2);
  app.setExecutionPhase("playing");
  update(10);
  expect(starts()[2]).toMatchObject({ path: "pass.wav", from: 0.5, duration: 70 / 60 });
  app.notifyTimelineSeek(-10);
  update(45);
  expect(starts()[3]).toMatchObject({ path: "bell.wav", from: 25 / 60 });
  anim.replaceTimeline(file, compileTimelineData(original, file));
  update(45);
  expect(starts()[4]).toMatchObject({ path: "pass.wav", from: 44 / 60 });
  update(46);
  expect(starts()).toHaveLength(5);
  player.dispose();
});

test("actor knots preserve uniform time handles and hold the heading through a half turn", () => {
  const doc = take();
  const actor = { kind: "actor", id: "runner" };
  const sequence = compileSpatialSequence(
    validateSpatialSequence({
      ...doc,
      tracks: [
        ...doc.tracks,
        {
          target: { ...actor, property: "yaw" },
          shortest: true,
          ease: "bezier",
          keys: { 0: Math.PI, 20: Math.PI, 40: 0 },
        },
        {
          target: { ...actor, property: "z" },
          ease: "bezier",
          keys: { 0: { value: -1, out: { time: 17 / 3, value: 2 } }, 17: 4 },
        },
      ],
    }),
  );
  for (let step = 0; step < 17; step++) {
    expect(sequence.valueAt("actor", "runner", "yaw", step)).toBe(Math.PI);
    expect(sequence.valueAt("actor", "runner", "z", step)).toBe(
      cubicBezier(-1, 1, 4, 4, step / 17),
    );
  }
  expect(sequence.valueAt("actor", "runner", "yaw", 30)).toBe(Math.PI / 2);
});

test("a cut selects one live subject and lens independent of seek order", () => {
  const doc = take();
  const insert: TimelineTrackDoc[] = doc.tracks.slice(0, 6).map(({ target, keys }) => ({
    target: { ...target, id: "insert" },
    keys,
  }));
  const sequence = compileSpatialSequence(
    validateSpatialSequence({
      ...doc,
      spatial: {
        ...doc.spatial,
        shots: [
          ...doc.spatial.shots,
          { time: 10, id: "close", camera: "insert" },
          { time: 25, id: "return", camera: "wide" },
        ],
      },
      tracks: [
        ...doc.tracks,
        ...insert,
        camera("insert", "fovY", 45),
        camera("insert", "aperture", 2),
        camera("insert", "focusDistance", 3),
        camera("insert", "maxBlurRadius", 4),
        { target: { kind: "camera3d", id: "insert", property: "track" }, keys: { 0: "runner" } },
      ],
    }),
    file,
  );
  expect(sequence.cameraAt(25).fovY).toBeCloseTo(Math.PI / 2, 12);
  expect(sequence.shotAt(10).id).toBe("close");
  const tracked = sequence.cameraAt(10, (id) =>
    id === "runner" ? { x: 2, y: 1, z: 0 } : undefined,
  );
  expect(tracked).toMatchObject({
    targetX: 2,
    targetY: 2,
    targetZ: 0,
    focusDistance: 3,
    aperture: 2,
    maxBlurRadius: 4,
  });
  expect(tracked.focalLength).toBeCloseTo(28.97056275, 7);
  expect(() => sequence.cameraAt(10)).toThrow(/arrival.*insert.*10.*runner/);
  expect(sequence.cameraAt(9)).toMatchObject({
    x: 0,
    y: 1,
    z: 5,
    focusDistance: 5,
    sensorHeight: 24,
  });
  expect(sequence.cameraAt(25)).toEqual(sequence.cameraAt(9));
  const stage = { ...affine3D.identity(), m03: 3, m22: 2 };
  expect(sequence.cameraAt(9, undefined, stage)).toMatchObject({
    x: 3,
    z: 10,
    targetX: 3,
    targetZ: 0,
    focusDistance: 10,
  });
});

test("a lens that leaves the valid range between keys is reported at the sampled step", () => {
  const doc = take();
  const angle = {
    target: { kind: "camera3d", id: "wide", property: "fovY" },
    ease: "bezier",
    keys: { 0: { value: 90, out: { time: 5, value: 200 } }, 15: 170 },
  };
  const sequence = compileSpatialSequence(
    validateSpatialSequence({ ...doc, tracks: [...doc.tracks.slice(0, 6), angle] }),
    file,
  );
  expect(() => sequence.cameraAt(6)).toThrow(/arrival.*wide.*6.*fovY/);
});

test("subclips use half-open step spans and exact source offsets without firing scrubbed events", () => {
  const doc = take();
  const first = doc.subclips[0]!;
  const sequence = compileSpatialSequence(
    validateSpatialSequence({
      ...doc,
      markers: [
        { time: 10, name: "held" },
        { time: 10, name: "locked" },
      ],
      subclips: [{ ...first, start: 22, clip: "Release", clipIn: 2, speed: 0.5 }, ...doc.subclips],
      tracks: [
        ...doc.tracks,
        { target: { kind: "prop", id: "door", property: "open" }, keys: { 0: 0, 20: 1 } },
        {
          target: { kind: "actor", id: "runner", property: "visible" },
          keys: { 0: true, 23: false },
        },
      ],
    }),
    file,
  );
  const action = (step: number) => sequence.clipAt("actor", "runner", "action", step);
  expect(action(1)).toBeUndefined();
  expect(action(21)).toMatchObject({ clip: "Lift", localTime: 19 });
  expect(action(22)).toMatchObject({ clip: "Release", localTime: 2 });
  expect(action(24)?.localTime).toBe(3);
  expect(action(42)).toBeUndefined();
  expect(sequence.clipAt("audio", "pass", "sound", 30)?.localTime).toBe(29);
  expect(sequence.clipAt("subtitle", "runner", "line", 15)).toBeUndefined();
  expect(sequence.valueAt("actor", "runner", "visible", 23)).toBeFalse();
  expect(sequence.valueAt("prop", "door", "open", 10)).toBe(0.5);
  expect(sequence.eventsAt(9)).toEqual([]);
  expect(sequence.eventsAt(10)).toMatchObject([
    { name: "held" },
    { name: "locked" },
    { kind: "cue" },
  ]);
  const events: string[] = [];
  const active: string[] = [];
  const player = createUnifiedTimelinePlayer(sequence, {
    adapters: {
      actor: {
        applySubClip(_target, state) {
          if (state.active) active.push(state.clip);
        },
      },
    },
    missingSubClip: "ignore",
    onMarker: (event) => events.push(event.name),
    onCue: (event) => events.push(event.target.id),
  });
  player.seek(22, { scrub: true });
  expect(active).toEqual(["Release"]);
  player.seek(9, { scrub: true });
  expect(events).toEqual([]);
  player.advance(1);
  expect(events).toEqual(["held", "locked", "open.wav"]);
});

test("a spatial cut excludes the outgoing nested endpoint and includes the next clip's first event", () => {
  const doc = take();
  const lift = doc.subclips[0]!;
  const sequence = compileSpatialSequence(
    validateSpatialSequence({
      ...doc,
      subclips: [lift, { ...lift, start: 22, clip: "Release" }],
    }),
  );
  const heard: string[] = [];
  const player = createUnifiedTimelinePlayer(sequence, {
    subclips: {
      Lift: {
        markers: [
          { time: 19, name: "hold" },
          { time: 20, name: "past-cut" },
        ],
      },
      Release: { markers: [{ time: 0, name: "let-go" }] },
    },
    onMarker: (event) => heard.push(event.name),
  });
  player.advance(22);
  expect(heard).toEqual(["hold", "let-go"]);
});

test("a spatial cut excludes scaled markers and cues through a nested loop", () => {
  const doc = take();
  const target = doc.subclips[0]!.target;
  const sequence = compileSpatialSequence(
    validateSpatialSequence({
      ...doc,
      subclips: [
        { target, clip: "Lift", start: 0, duration: 30, speed: 1.1 },
        { target, clip: "Release", start: 30, duration: 30 },
      ],
    }),
  );
  const heard: string[] = [];
  const player = createUnifiedTimelinePlayer(sequence, {
    subclips: {
      Lift: {
        duration: 60,
        markers: [
          { time: 32, name: "hold" },
          { time: 33, name: "past-cut" },
        ],
        cues: [{ time: 33, target: { kind: "audio", id: "tail.wav", property: "play" } }],
        subclips: [{ target, clip: "Loop", start: 3, clipIn: 3, speed: 2 }],
      },
      Loop: {
        loop: "loop",
        duration: 30,
        markers: [
          { time: 2, name: "echo" },
          { time: 3, name: "last-echo" },
        ],
      },
      Release: { markers: [{ time: 0, name: "let-go" }] },
    },
    onMarker: (event) => heard.push(event.name),
    onCue: (event) => heard.push(event.target.id),
  });
  player.seek(29, { scrub: true });
  // A seek to the event's mapped time can land just before the cut.
  player.seek(33 / 1.1);
  player.advance(1);
  expect(heard).toEqual(["hold", "echo", "let-go"]);
});

test("an implicit child endpoint at a cut is excluded only for spatial spans", () => {
  const doc = take();
  const target = doc.subclips[0]!.target;
  const subclips = [{ target, clip: "Move", start: 0, duration: 50 }];
  const sequence = compileSpatialSequence(validateSpatialSequence({ ...doc, subclips }));
  const markers = [
    { time: 54.99999999999999, name: "before" },
    { time: 55, name: "end" },
  ];
  const heard: string[] = [];
  const options: UnifiedTimelinePlayerOptions = {
    subclips: {
      Move: { duration: 60, subclips: [{ target, clip: "Lift", start: 0, speed: 1.1 }] },
      Lift: { markers },
    },
    onMarker: (event) => heard.push(event.name),
  };
  createUnifiedTimelinePlayer(sequence, options).advance(60);
  expect(heard).toEqual(["before"]);
  heard.length = 0;
  createUnifiedTimelinePlayer({ duration: 60, subclips }, options).advance(60);
  expect(heard).toEqual(["before", "end"]);
});

test.each([
  [1.1, ["before"]],
  [1.10001, ["before", "end"]],
] satisfies [number, string[]][])(
  "a fractional cut preserves the authored speed %p through a nested loop",
  (speed, expected) => {
    const doc = take();
    const target = doc.subclips[0]!.target;
    const subclips = [{ target, clip: "Loop", start: 0, duration: 13, speed }];
    const sequence = compileSpatialSequence(validateSpatialSequence({ ...doc, subclips }));
    const heard: string[] = [];
    const player = createUnifiedTimelinePlayer(sequence, {
      subclips: {
        Loop: {
          duration: 10,
          loop: "loop",
          subclips: [{ target, clip: "Lift", start: 0, speed: 10 }],
        },
        Lift: {
          markers: [
            { time: 42, name: "before" },
            { time: 43, name: "end" },
          ],
        },
      },
      onMarker: (event) => heard.push(event.name),
    });
    player.seek(12, { scrub: true });
    player.advance(1);
    expect(heard).toEqual(expected);
  },
);

test.each([
  [400, 0.6075, 0, 1, 243],
  [8, 1.4, 10, 0.1, 0.12],
  [8, 0.83, 2.1, 0.3, 1.362],
  [13, 1.1, 10, 10, 43],
  [13, 1.1, 10.1, 10, 42],
])(
  "a cut at step %p and rate %p respects the nested offset %p",
  (duration, speed, start, rate, cut) => {
    const doc = take();
    const target = doc.subclips[0]!.target;
    const sequence = compileSpatialSequence(
      validateSpatialSequence({
        ...doc,
        duration: duration + 1,
        cues: [],
        subclips: [
          { target, clip: "Move", start: 0, duration, speed },
          { target, clip: "Release", start: duration, duration: 1 },
        ],
      }),
    );
    const heard: string[] = [];
    const player = createUnifiedTimelinePlayer(sequence, {
      subclips: {
        Move: { duration: 500, subclips: [{ target, clip: "Lift", start, speed: rate }] },
        Lift: {
          duration: 300,
          markers: [
            { time: cut - cut * Number.EPSILON, name: "hold" },
            { time: cut, name: "old" },
          ],
          cues: [{ time: cut, target: { kind: "audio", id: "tail.wav", property: "play" } }],
        },
        Release: { markers: [{ time: 0, name: "release" }] },
      },
      onMarker: (event) => heard.push(event.name),
      onCue: (event) => heard.push(event.target.id),
    });
    player.advance(duration - 1);
    player.advance(1);
    expect(heard).toEqual(["hold", "release"]);
  },
);

test("the scene registers a live cursor and releasing it retires the binding", () => {
  const { anim, app } = setup();
  const handle = anim.replaceTimeline(file, compileTimelineData(take(), file));
  expect(anim.spatialPlayhead()).toBeUndefined();
  expect(() => assertSpatialPlayhead(app, file, 60)).toThrow(/arrival.*no spatial sequence/);
  const release = anim.bindSpatialSequence(handle, () => app.stepIndex);
  assertSpatialPlayhead(app, file, 60);
  expect(() => assertSpatialPlayhead(app, file, 30)).toThrow(/30 Hz.*60 Hz/);
  expect(() => assertSpatialPlayhead(app, "other", 60)).toThrow(/other.*arrival/);
  expect(anim.spatialPlayhead()).toEqual({ file, step: 0 });
  const saved = app.world.snapshot();
  app.stepN(4);
  expect(anim.spatialPlayhead()?.step).toBe(4);
  app.world.restore(saved);
  expect(anim.spatialPlayhead()?.step).toBe(0);
  expect(() => anim.bindSpatialSequence(handle, () => 5)).toThrow(/already bound/);
  release();
  expect(anim.spatialPlayhead()).toBeUndefined();
  const dispose = anim.bindSpatialSequence(handle, () => 1);
  release();
  expect(anim.spatialPlayhead()?.step).toBe(1);
  expect(() => assertSpatialPlayhead(app, file, 60)).toThrow(/App step 0.*step 1/);
  dispose();
});
