import { describe, expect, test } from "bun:test";
import type { ClipDoc } from "@takten/animation/documents";
import { Assets } from "@takten/assets";
import type { CommandCall } from "@takten/commands";
import type { App } from "@takten/core";
import { ComponentRegistry, type ResolvedEntity } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";

import { issueReason } from "../../client/issues";
import { t } from "../../client/messages";
import {
  changesOf,
  clipProblems,
  cloneKeys,
  copyKeys,
  easeOptionLabel,
  keyEaseInfo,
  partsOf,
  pasteKeys,
  pictureRate,
  recordInto,
  rootFor,
  rowIssues,
  snapPlayhead,
  timesOf,
  withKeysEase,
  withPictures,
} from "./model";

const FILE = "prefabs/hero.prefab";
const CLIP = "assets/strike.clip.json";
const STEP = 1 / 60;

const entity = (
  id: string,
  parent: string | null,
  components: ResolvedEntity["components"] = {},
): [string, ResolvedEntity] => [id, { id, parent, components, inherited: null }];

const entities = new Map([
  entity("hero", null, { AnimationStateMachine: {} }),
  entity("rig", "hero"),
  entity("pole", "rig", { AnimationPart: { id: "pole" } }),
  entity("face", "rig", { AnimationPart: { id: "face" }, AnimationPlayer: {} }),
  entity("eye", "face", { AnimationPart: { id: "eye" } }),
  entity("lamp", null),
]);

const set = (id: string, component: string, fields: object): CommandCall => ({
  name: "component.set",
  input: { file: FILE, entity: id, component, fields } as never,
});

const doc: ClipDoc = {
  length: 0.4,
  tracks: {
    "pole:Transform2D.rotation": { ease: "cubicOut", keys: { 0: 0, 0.1: 2, 0.3: 1 } },
    "Sprite.texture": { keys: { 0: "a.png", 0.1: "b.png" } },
  },
  imported: { from: "hero.aseprite", tracks: { "Sprite.texture": true } } as never,
  events: { hits: { event: "Hit", keys: { 0.1: { on: true } } } },
};

describe("whose clips a selection means", () => {
  test("a part belongs to the closest entity that plays clips, or to the one that is open", () => {
    expect(rootFor(entities, ["pole"], null)).toBe("hero");
    expect(rootFor(entities, ["face"], null)).toBe("face");
    expect(rootFor(entities, ["face"], "hero")).toBe("hero");
    expect(rootFor(entities, ["eye"], "hero")).toBe("face");
    expect(rootFor(entities, ["pole", "lamp"], "hero")).toBeNull();
    expect(rootFor(entities, ["lamp"], "hero")).toBeNull();
    expect([rootFor(entities, [], "hero"), rootFor(entities, [], null)]).toEqual(["hero", null]);
  });

  test("tracks do not reach into what plays clips of its own", () => {
    expect([...partsOf(entities, "hero")]).toEqual([
      ["", "hero"],
      ["pole", "pole"],
      ["face", "face"],
    ]);
  });
});

describe("changes while a clip shows", () => {
  const record = (...commands: CommandCall[]) => {
    let refused = 0;
    const parts = partsOf(entities, "hero");
    const out = recordInto(commands, {
      file: FILE,
      clipFile: CLIP,
      doc,
      time: 0.15,
      partOf: (id) => [...parts].find(([, at]) => at === id)?.[0],
      refused: () => refused++,
    });
    return { out, refused };
  };

  test("one command is split: fields with a track become keys, and the others go to the prefab", () => {
    const { out } = record(set("pole", "Transform2D", { rotation: 1.5, x: 8 }));
    expect(out).toEqual([
      set("pole", "Transform2D", { x: 8 }),
      {
        name: "clip.record",
        input: { file: CLIP, time: 0.15, values: { "pole:Transform2D.rotation": 1.5 } },
      },
    ]);
    const others = [
      set("lamp", "Transform2D", { rotation: 1 }),
      set("pole", "Sprite", { alpha: 0 }),
    ];
    expect(record(...others).out).toEqual(others);
  });

  test("a field with an imported track changes nothing, neither the clip nor the prefab", () => {
    expect(record(set("hero", "Sprite", { texture: "c.png" }))).toEqual({ out: [], refused: 1 });
  });
});

test("pasted keys keep their distances and bring their track along, but not into an imported one", () => {
  const copied = copyKeys(doc, [
    { section: "tracks", id: "pole:Transform2D.rotation", time: 0.1 },
    { section: "tracks", id: "Sprite.texture", time: 0.1 },
    { section: "events", id: "hits", time: 0.1 },
    { section: "tracks", id: "pole:Transform2D.rotation", time: 0.3 },
  ]);
  const same = pasteKeys(doc, copied, 0.25).doc;
  const turns = { section: "tracks", id: "pole:Transform2D.rotation" } as const;
  expect(timesOf(same, turns)).toEqual([0, 0.1, 0.25, 0.3, 0.45]);
  expect([same.length, same.tracks?.["Sprite.texture"]]).toEqual([
    0.45,
    doc.tracks?.["Sprite.texture"],
  ]);
  const { imported: _, ...other } = { ...doc, tracks: {}, events: {} };
  expect(pasteKeys(other, copied, 0).doc).toMatchObject({
    tracks: { "pole:Transform2D.rotation": { ease: "cubicOut", keys: { 0: 2, 0.2: 1 } } },
    events: { hits: { event: "Hit", keys: { 0: { on: true } } } },
  });
});

test("pictures follow each other at a rate, and the clip ends when the last one has been shown", () => {
  const id = "pole:Sprite.texture";
  const pictures = ["a.png", "b.png", "c.png"];
  const at = (rate: number, from: ClipDoc) => withPictures(from, id, 0, pictures, rate);
  const slow = at(5, { length: 0.1 });
  expect([slow.length, timesOf(slow, { section: "tracks", id })]).toEqual([0.6, [0, 0.2, 0.4]]);
  const fast = at(12, slow);
  expect(fast.length).toBe(0.25);
  expect(pictureRate(timesOf(fast, { section: "tracks", id }))).toBe(12);
  expect(pictureRate([0, 0.1, 0.3])).toBeUndefined();
});

test("the playhead goes to steps, to the end between two steps, and to a key that is almost there", () => {
  expect(snapPlayhead(0.152, STEP, 0.32, [])).toBe(0.15);
  expect(snapPlayhead(0.319, STEP, 0.32, [])).toBe(0.32);
  expect(snapPlayhead(9, STEP, 0.32, [])).toBe(0.32);
  expect(snapPlayhead(0.066, STEP, 0.32, [0.066])).toBe(0.066);
});

test("only tracks that differ are written, so that others can be edited meanwhile", () => {
  const hits = { event: "Hit", keys: { 0.2: { on: true } } };
  expect(changesOf(CLIP, doc, { ...doc, length: 0.5, events: { hits } })).toEqual([
    { name: "data.set", input: { file: CLIP, path: ["length"], value: 0.5 } },
    { name: "data.set", input: { file: CLIP, path: ["events", "hits"], value: hits } },
  ]);
});

test("unknown sprite sequences are located on the track in Chinese", () => {
  const registry = new ComponentRegistry({ names: { layer: ["actors"] } }).use(transform, sprite);
  const broken: ClipDoc = {
    length: 0.5,
    sprites: {
      body: { part: "body", keys: { 0: { sequence: "hero-run", fps: 12 } } },
    },
  };
  const fakeApp = {
    tryGet: (contract: unknown) =>
      contract === Assets ? { hasSequence: (name: string) => name === "walk" } : undefined,
  } as unknown as App;
  const problems = clipProblems(CLIP, broken, { registry }, fakeApp);
  expect(problems).toEqual([
    {
      file: CLIP,
      path: "/sprites/body/keys/0/sequence",
      message: 'there is no sequence "hero-run"',
      severity: "error",
    },
  ]);
  expect(issueReason(problems[0]!)).toBe(t.problems.reasons.noSequence("hero-run"));
  expect(rowIssues(problems).get("sprites/body")).toBe(t.problems.reasons.noSequence("hero-run"));
});

test("cloneKeys duplicates keys at offset without deleting originals and preserves ease", () => {
  const richDoc: ClipDoc = {
    length: 0.4,
    tracks: {
      "pole:Transform2D.rotation": {
        keys: { 0: 0, 0.1: { value: 2, ease: "cubicOut" }, 0.3: 1 },
      },
      "Sprite.texture": { keys: { 0: "a.png", 0.1: "b.png" } },
    },
    imported: { from: "hero.aseprite", tracks: { "Sprite.texture": true } } as never,
  };
  const cloned = cloneKeys(
    richDoc,
    [
      { section: "tracks", id: "pole:Transform2D.rotation", time: 0.1 },
      { section: "tracks", id: "Sprite.texture", time: 0.1 },
    ],
    0.15,
  );
  // Original key at 0.1 remains intact, cloned key appears at 0.25 with its easing preserved,
  // and imported track key is skipped.
  expect(timesOf(cloned.doc, { section: "tracks", id: "pole:Transform2D.rotation" })).toEqual([
    0, 0.1, 0.25, 0.3,
  ]);
  expect(cloned.doc.tracks?.["pole:Transform2D.rotation"]?.keys["0.1"]).toEqual({
    value: 2,
    ease: "cubicOut",
  });
  expect(cloned.doc.tracks?.["pole:Transform2D.rotation"]?.keys["0.25"]).toEqual({
    value: 2,
    ease: "cubicOut",
  });
  expect(cloned.keys).toEqual([{ section: "tracks", id: "pole:Transform2D.rotation", time: 0.25 }]);
  expect(timesOf(cloned.doc, { section: "tracks", id: "Sprite.texture" })).toEqual([0, 0.1]);
  expect(
    cloneKeys(richDoc, [{ section: "tracks", id: "pole:Transform2D.rotation", time: 0.1 }], 0)
      .entries,
  ).toEqual([]);
});

test("keyEaseInfo and withKeysEase compute English labels and switch keyframe easing cleanly", () => {
  const registry = new ComponentRegistry({ names: { layer: ["actors"] } }).use(transform, sprite);
  const typeOf = ({ component, field }: { readonly component: string; readonly field: string }) =>
    registry.get(component)?.fields.get(field) as never;
  const info = keyEaseInfo(
    doc,
    [{ section: "tracks", id: "pole:Transform2D.rotation", time: 0.1 }],
    typeOf,
  );
  expect(info).not.toBeNull();
  expect(info!.current).toBe("cubicOut");
  expect(info!.options).toContain("linear");
  expect(info!.options).toContain("step");
  expect(info!.options).toContain("smooth");
  expect(easeOptionLabel("linear")).toBe("Linear");
  expect(easeOptionLabel("quadInOut")).toBe("Quad In Out");

  const updated = withKeysEase(
    doc,
    [{ section: "tracks", id: "pole:Transform2D.rotation", time: 0.1 }],
    "step",
  );
  expect(updated.tracks?.["pole:Transform2D.rotation"]?.keys["0.1"]).toEqual({
    value: 2,
    ease: "step",
  });
});

test("B-12: play label reads Play and Open in Animation strings are defined", () => {
  expect(t.animation.play).toBe("Play");
  expect(t.animation.openInAnimation).toBe("Open in Animation");
  expect(t.animation.openClip).toBe("Open Clip…");
});
