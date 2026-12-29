import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { audioPlugin, PlaySound } from "@takten/audio";
import { silentAudio } from "@takten/audio-silent";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { defineComponent, enumField, f64, i32, shortString, u32 } from "@takten/ecs";
import {
  ComponentRegistry,
  DocumentError,
  createEntityTimelineAdapter,
  defineAuthoring,
} from "@takten/scene";
import { GlobalTransform2D, Transform2D, transformPlugin } from "@takten/transform";

import { Camera2D, cameraPlugin } from "../../camera/src/index";
import { canAnimate } from "./editing";
import {
  Box,
  Text,
  UiApi,
  createUiNodeTimelineAdapter,
  uiPlugin,
  type UiNode,
} from "../../ui/src/index";
import { textPlugin } from "../../text/src/index";
import { headlessForTests } from "../../../platform/src/testing";
import { headlessRender } from "../../../render/src/index";

import {
  UnifiedTimelinePlayer,
  compileTimeline,
  createAudioCueTimelineAdapter,
  createCameraTimelineAdapter,
  createSubClipTimelineAdapter,
  createUnifiedTimelinePlayer,
  type TimelineDoc,
  type TimelineMarkerEvent,
} from "./index";
import {
  TimelineDocSchema,
  compileTimelineDoc,
  parseTimeline,
  serializeTimeline,
  validateTimeline,
} from "./documents";

const Mood = defineComponent("Mood", {
  state: enumField(["idle", "happy", "angry"], "idle"),
});

const Tag = defineComponent("Tag", {
  label: shortString(8, "none"),
});

const TintBox = defineComponent("TintBox", {
  speed: f64(0, { authoring: { initialOnly: true } }),
  color: u32(0xffffff),
  alphaColor: u32(0xffffffff),
  hp: i32(10),
  angle: f64(0),
});

function makeRegistry() {
  const game = defineAuthoring({
    components: [
      [Transform2D, {}],
      [Mood, {}],
      [Tag, {}],
      [
        TintBox,
        {
          fields: {
            color: { color: true },
            alphaColor: { color: "alpha" },
            angle: { angle: true },
          },
        },
      ],
    ],
  });
  return new ComponentRegistry().use(game);
}

function captureDocError(fn: () => unknown): DocumentError {
  try {
    fn();
  } catch (err) {
    if (err instanceof DocumentError) return err;
    throw err;
  }
  throw new Error("expected DocumentError to be thrown");
}

describe("@takten/animation UnifiedTimelineKernel", () => {
  test("validates TimelineDocSchema with JSON Pointer errors and canonical round-trip", () => {
    const doc: TimelineDoc = {
      formatVersion: 1,
      duration: 1.5,
      loop: "none",
      tracks: [
        {
          target: { kind: "entity", id: "hero", property: "Transform2D.x" },
          ease: "quadOut",
          keys: {
            "0": 0,
            "1": {
              value: 100,
              ease: "bezier",
              out: { time: 0.2, value: 10 },
              in: { time: -0.2, value: -10 },
            },
          },
        },
        {
          target: { kind: "ui", id: "banner", property: "color" },
          valueType: "colorAlpha",
          keys: { "0": "#ff000080", "1": "#00ff00ff" },
        },
      ],
      markers: [
        { time: 0.5, name: "beat", payload: { step: 1 } },
        { time: 0, name: "start" },
      ],
      cues: [
        {
          time: 0.25,
          target: { kind: "audio", id: "sfx/chime.mp3", property: "play" },
          payload: { volume: 0.8 },
        },
      ],
      subclips: [
        {
          target: { kind: "subclip", id: "overlay", property: "timeline" },
          clip: "child",
          start: 0.2,
          duration: 0.8,
          clipIn: 0.1,
          speed: 2,
        },
      ],
    };

    const canonical = serializeTimeline(doc, "intro.timeline.json");
    const reparsed = parseTimeline(canonical, "intro.timeline.json");
    expect(serializeTimeline(reparsed, "intro.timeline.json")).toBe(canonical);
    // Markers normalized in time order
    expect(reparsed.markers?.map((m) => m.name)).toEqual(["start", "beat"]);

    const bad = {
      formatVersion: 1,
      duration: -1,
      tracks: [
        {
          target: { kind: "entity", id: "hero", property: "Transform2D.x" },
          keys: {},
        },
        {
          target: { kind: "entity", id: "hero", property: "Transform2D.x" },
          keys: { "0": 1 },
        },
        {
          target: { kind: "ui", id: "box", property: "visible" },
          ease: "quadIn",
          keys: { "0": true },
        },
        {
          target: { kind: "ui", id: "box", property: "color" },
          valueType: "color",
          keys: { "0": "#ff0000ff" },
        },
        {
          target: { kind: "ui", id: "box", property: "opacity" },
          keys: { "1": 0, "1.0": 1, badKey: 0.5 },
        },
      ],
      subclips: [
        {
          target: { kind: "subclip", id: "s", property: "clip" },
          clip: "c",
          start: 0,
          speed: 0,
        },
      ],
    };

    const err = captureDocError(() => validateTimeline(bad, "bad.timeline.json"));
    const paths = err.issues.map((i) => i.path);
    expect(paths).toContain("/duration");
    expect(paths).toContain("/tracks/0/keys");
    expect(paths).toContain("/tracks/1/target");
    expect(paths).toContain("/tracks/2/ease");
    expect(paths).toContain("/tracks/3/keys/0");
    expect(paths).toContain("/tracks/4/keys/1.0");
    expect(paths).toContain("/tracks/4/keys/badKey");
    expect(paths).toContain("/subclips/0/speed");

    // NaN rejected at schema boundary
    const nanErr = captureDocError(() =>
      validateTimeline(
        {
          tracks: [
            {
              target: { kind: "ui", id: "a", property: "x" },
              keys: { "0": Number.NaN },
            },
          ],
        },
        "nan.timeline.json",
      ),
    );
    expect(nanErr.issues.length).toBeGreaterThan(0);

    // Registry validation rejects bad enumField / shortString / shortest on non-angle
    const reg = makeRegistry();
    expect(canAnimate(reg, "TintBox", "speed")).toBeFalse();
    const regErr = captureDocError(() =>
      compileTimelineDoc(
        {
          tracks: [
            {
              target: { kind: "entity", id: "hero", property: "Mood.state" },
              keys: { "0": "furious" },
            },
            {
              target: { kind: "entity", id: "hero", property: "Tag.label" },
              keys: { "0": "way-too-long-label" },
            },
            {
              target: { kind: "entity", id: "hero", property: "Transform2D.x" },
              shortest: true,
              keys: { "0": 0, "1": 10 },
            },
            {
              target: { kind: "entity", id: "hero", property: "TintBox.speed" },
              keys: { "0": 1 },
            },
          ],
        },
        "reg.timeline.json",
        { registry: reg },
      ),
    );
    expect(regErr.issues.map((i) => i.path)).toEqual([
      "/tracks/0/keys/0",
      "/tracks/1/keys/0",
      "/tracks/2/shortest",
      "/tracks/3/target/property",
    ]);
    expect(TimelineDocSchema).toBeDefined();
  });

  test("drives Entity + TSX UiNode + Camera + Audio Cue + Sub-Clip in one timeline with scrub vs advance", () => {
    const platform = headlessForTests({ viewport: { width: 800, height: 600 } });
    const app = buildTestApp(
      createApp()
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(headlessRender())
        .use(textPlugin())
        .use(cameraPlugin)
        .use(audioPlugin({ backend: silentAudio() }))
        .use(uiPlugin({ platform }))
        .component(Mood)
        .component(Tag)
        .component(TintBox),
    );

    const { world } = app;
    const soundHandle = 7;
    const hero = world.spawn();
    world.add(hero, Transform2D, { x: 0, y: 0 });
    world.add(hero, GlobalTransform2D);
    world.add(hero, Mood);
    world.add(hero, Tag);
    world.add(hero, TintBox);
    const subActor = world.spawn();
    world.add(subActor, Transform2D, { x: 0, y: 0 });
    world.add(subActor, GlobalTransform2D);
    const cam = world.spawn();
    world.add(cam, Transform2D, { x: 0, y: 0 });
    world.add(cam, GlobalTransform2D);
    world.add(cam, Camera2D, { zoom: 1 });
    world.flush();

    const ui = app.get(UiApi);
    let bannerNode!: UiNode;
    ui.mount(() => {
      bannerNode = Box({ sourceId: "banner", opacity: 0 }, Text("Stage Clear"));
      return bannerNode;
    });
    app.frame(1 / 60);

    const reg = makeRegistry();
    const subClipDoc: TimelineDoc = {
      duration: 1.0,
      tracks: [
        {
          target: { kind: "entity", id: "subActor", property: "Transform2D.y" },
          keys: { "0": 0, "1": 200 },
        },
        {
          target: { kind: "ui", id: "banner", property: "scaleX" },
          keys: { "0": 1, "1": 3 },
        },
      ],
      markers: [{ time: 0.5, name: "sub_mid" }],
      cues: [
        {
          time: 0.6,
          target: { kind: "audio", id: "sfx/fanfare.mp3", property: "play" },
          payload: { volume: 0.4 },
        },
      ],
    };

    const mainDoc: TimelineDoc = {
      duration: 1.0,
      tracks: [
        {
          target: { kind: "entity", id: "hero", property: "Transform2D.x" },
          keys: { "0": 0, "1": 100 },
        },
        {
          target: { kind: "entity", id: "hero", property: "Mood.state" },
          keys: { "0": "idle", "0.5": "happy" },
        },
        {
          target: { kind: "entity", id: "hero", property: "Tag.label" },
          keys: { "0": "ok", "0.5": "hero1" },
        },
        {
          target: { kind: "entity", id: "hero", property: "TintBox.color" },
          keys: { "0": "#000000", "1": "#ffffff" },
        },
        {
          target: { kind: "ui", id: "banner", property: "opacity" },
          keys: { "0": 0, "1": 1 },
        },
        {
          target: { kind: "ui", id: "banner", property: "color" },
          valueType: "colorAlpha",
          keys: { "0": "#ff000080", "1": "#00ff00ff" },
        },
        {
          target: { kind: "camera", id: "main", property: "x" },
          keys: { "0": 0, "1": 50 },
        },
        {
          target: { kind: "camera", id: "main", property: "zoom" },
          keys: { "0": 1, "1": 2 },
        },
      ],
      markers: [
        { time: 0, name: "start" },
        { time: 0.5, name: "halfway" },
      ],
      cues: [
        {
          time: 0.25,
          target: { kind: "audio", id: "sfx/fanfare.mp3", property: "play" },
          payload: { volume: 0.9 },
        },
      ],
      subclips: [
        {
          target: { kind: "subclip", id: "overlay", property: "timeline" },
          clip: "sub",
          start: 0.2,
          duration: 0.6,
          clipIn: 0.1,
          speed: 2,
        },
      ],
    };

    const compiled = compileTimelineDoc(mainDoc, "cutscene.timeline.json", { registry: reg });
    const markers: TimelineMarkerEvent[] = [];
    const audioDispatches: { sound: string; time: number; volume?: number }[] = [];
    const subclipStates: { localTime: number; active: boolean }[] = [];
    const emittedSounds: number[] = [];
    app.onStepEvent(PlaySound, (ev) => emittedSounds.push(ev.sound));

    const player = createUnifiedTimelinePlayer(compiled, {
      adapters: {
        entity: createEntityTimelineAdapter({ app, targets: { hero, subActor } }),
        ui: createUiNodeTimelineAdapter({ ui }),
        camera: createCameraTimelineAdapter({ app, targets: { main: cam } }),
        audio: createAudioCueTimelineAdapter({
          world,
          resolveSound: (path) => (path === "sfx/fanfare.mp3" ? soundHandle : 0),
          onCue: (d) =>
            audioDispatches.push({
              sound: d.sound,
              time: d.time,
              volume: d.emitOptions.volume,
            }),
        }),
        subclip: createSubClipTimelineAdapter({
          onSample: (_t, state) =>
            subclipStates.push({ localTime: state.localTime, active: state.active }),
        }),
      },
      subclips: { sub: subClipDoc },
      onMarker: (m) => markers.push(m),
    });

    // 1. Scrubbing to 0.5 updates entity, GlobalTransform2D, UI, camera, and subclip with ZERO markers/cues
    // At t = 0.5: subclip localTime = (0.5 - 0.2) * 2 + 0.1 = 0.7 -> subActor.y = 140, banner.scaleX = 2.4
    player.seek(0.5, { scrub: true });
    app.step();
    expect(markers).toEqual([]);
    expect(audioDispatches).toEqual([]);
    expect(emittedSounds).toEqual([]);

    expect(world.get(hero, Transform2D).x).toBeCloseTo(50, 6);
    expect(world.get(hero, GlobalTransform2D).tx).toBeCloseTo(50, 6);
    expect(world.get(hero, Mood).state).toBe("happy");
    expect(world.get(hero, Tag).label).toBe("hero1");
    expect(world.get(subActor, Transform2D).y).toBeCloseTo(140, 6);
    expect(bannerNode.paint.opacity).toBeCloseTo(0.5, 6);
    expect(bannerNode.paint.scaleX).toBeCloseTo(2.4, 6);
    expect(world.get(cam, Transform2D).x).toBeCloseTo(25, 6);
    expect(world.get(cam, Camera2D).zoom).toBeCloseTo(1.5, 6);
    expect(subclipStates.at(-1)).toEqual({ localTime: 0.7, active: true });

    // Scrubbing back to 0 restores exact initial pose, still firing zero markers/cues
    player.seek(0, { scrub: true });
    expect(world.get(hero, Transform2D).x).toBe(0);
    expect(world.get(hero, Mood).state).toBe("idle");
    expect(world.get(hero, Tag).label).toBe("ok");
    expect(bannerNode.paint.opacity).toBe(0);
    expect(world.get(cam, Camera2D).zoom).toBe(1);
    expect(markers).toEqual([]);
    expect(audioDispatches).toEqual([]);

    // 2. Advancing in steps fires t=0, main cue (0.25), nested subclip marker (0.5 at parent t=0.4),
    // nested subclip cue (0.6 at parent t=0.45), and main marker (0.5) in exact timestamp order
    player.advance(0.25);
    app.step();
    expect(markers.map((m) => `${m.timeline}:${m.name}`)).toEqual(["cutscene.timeline.json:start"]);
    expect(audioDispatches.map((a) => `${a.time}:${a.volume}`)).toEqual(["0.25:0.9"]);
    expect(emittedSounds).toEqual([soundHandle]);

    player.advance(0.25); // reaches t = 0.5
    expect(markers.map((m) => `${m.timeline}:${m.name}`)).toEqual([
      "cutscene.timeline.json:start",
      "sub:sub_mid",
      "cutscene.timeline.json:halfway",
    ]);
    expect(audioDispatches.map((a) => `${a.time}:${a.volume}`)).toEqual(["0.25:0.9", "0.6:0.4"]);

    // Subsequent step from 0.5 does NOT double-fire markers/cues at 0.5
    player.advance(0.5);
    expect(markers.length).toBe(3);
    expect(audioDispatches.length).toBe(2);
    expect(player.isFinished).toBe(true);
    expect(world.get(hero, Transform2D).x).toBeCloseTo(100, 6);
    expect(world.get(cam, Camera2D).zoom).toBeCloseTo(2, 6);
  });

  test("handles loop wrapping, duration 0 guard, epoch-guarded re-entrancy, and multi-player isolation", () => {
    const loopTimeline = compileTimeline(
      {
        duration: 0.4,
        loop: "loop",
        tracks: [
          {
            target: { kind: "camera", id: "rig", property: "x" },
            keys: { "0": 0, "0.4": 40 },
          },
        ],
        markers: [
          { time: 0, name: "a" },
          { time: 0.3, name: "b" },
        ],
      },
      "loop.timeline.json",
    );

    const rig = { x: 0 };
    const fired: string[] = [];
    const loopPlayer = new UnifiedTimelinePlayer(loopTimeline, {
      adapters: { camera: createCameraTimelineAdapter({ targets: { rig } }) },
      onMarker: (e) => fired.push(`${e.time}:${e.name}`),
    });

    // Advance 0.9s across 2+ loops
    loopPlayer.advance(0.9);
    expect(fired).toEqual(["0:a", "0.3:b", "0:a", "0.3:b", "0:a"]);
    expect(loopPlayer.time).toBeCloseTo(0.1, 6);
    expect(rig.x).toBeCloseTo(10, 6);

    // duration: 0 loop guard fires t=0 marker once on first advance without hanging
    const zeroFired: string[] = [];
    const zeroPlayer = createUnifiedTimelinePlayer(
      {
        duration: 0,
        loop: "loop",
        markers: [{ time: 0, name: "tick0" }],
      },
      { onMarker: (e) => zeroFired.push(e.name) },
    );
    zeroPlayer.advance(0.016);
    zeroPlayer.advance(0.016);
    expect(zeroFired).toEqual(["tick0"]);

    // Epoch-guarded re-entrancy: seek inside onMarker aborts remaining markers & outer applyState
    const reRig = { x: -1 };
    const reSeen: string[] = [];
    let rePlayer!: UnifiedTimelinePlayer;
    rePlayer = createUnifiedTimelinePlayer(
      {
        duration: 1,
        tracks: [
          {
            target: { kind: "camera", id: "rig", property: "x" },
            keys: { "0": 10, "1": 100 },
          },
        ],
        markers: [
          { time: 0.2, name: "jump" },
          { time: 0.4, name: "skipped" },
        ],
      },
      {
        adapters: { camera: createCameraTimelineAdapter({ targets: { rig: reRig } }) },
        onMarker: (e) => {
          reSeen.push(e.name);
          if (e.name === "jump") {
            rePlayer.seek(0.9, { scrub: true });
          }
        },
      },
    );
    rePlayer.advance(0.6);
    expect(reSeen).toEqual(["jump"]);
    expect(rePlayer.time).toBeCloseTo(0.9, 6);
    expect(reRig.x).toBeCloseTo(91, 6); // NOT overwritten by outer t=0.6!

    // Multi-player isolation: sharing CompiledTimeline keeps per-player color buffers separate
    const colorTimeline = compileTimeline(
      {
        duration: 1,
        tracks: [
          {
            target: { kind: "custom", id: "box", property: "color" },
            valueType: "colorAlpha",
            keys: { "0": "#ff0000ff", "1": "#0000ffff" },
          },
        ],
      },
      "shared.timeline.json",
    );
    const outA: unknown[] = [];
    const outB: unknown[] = [];
    const pA = createUnifiedTimelinePlayer(colorTimeline, {
      adapters: {
        custom: { apply: (_t, v) => outA.push(v) },
      },
    });
    const pB = createUnifiedTimelinePlayer(colorTimeline, {
      adapters: {
        custom: { apply: (_t, v) => outB.push(v) },
      },
    });
    pA.seek(0, { scrub: true });
    pB.seek(1, { scrub: true });
    expect(outA.at(-1)).toEqual([255, 0, 0, 1]);
    expect(outB.at(-1)).toEqual([0, 0, 255, 1]);
    expect(outA.at(-1)).not.toBe(outB.at(-1));
  });

  test("regression: detects direct/indirect subclip cycles, samples depth>1 subclips, and orders interleaved events with re-entrancy", () => {
    // Direct cycle A -> A
    const cycleA: TimelineDoc = {
      duration: 1,
      subclips: [
        { target: { kind: "subclip", id: "self", property: "timeline" }, clip: "A", start: 0 },
      ],
    };
    expect(() =>
      createUnifiedTimelinePlayer(cycleA, {
        file: "A",
        subclips: { A: cycleA },
      }),
    ).toThrow(/subclip cycle detected.*A -> A/);

    // Indirect cycle A -> B -> A
    const docB: TimelineDoc = {
      duration: 1,
      subclips: [
        { target: { kind: "subclip", id: "back", property: "timeline" }, clip: "A", start: 0 },
      ],
    };
    const docA: TimelineDoc = {
      duration: 1,
      subclips: [
        { target: { kind: "subclip", id: "toB", property: "timeline" }, clip: "B", start: 0 },
      ],
    };
    expect(() =>
      createUnifiedTimelinePlayer(docA, {
        file: "A",
        subclips: { A: docA, B: docB },
      }),
    ).toThrow(/subclip cycle detected.*A -> B -> A/);

    // Depth 3: Root -> Mid -> Leaf + interleaved ordering + re-entrancy inside subclip marker
    const leafDoc: TimelineDoc = {
      duration: 1,
      tracks: [
        { target: { kind: "camera", id: "rig", property: "x" }, keys: { "0": 10, "1": 110 } },
      ],
      markers: [{ time: 0.4, name: "leaf_early" }],
    };
    const midDoc: TimelineDoc = {
      duration: 1,
      markers: [{ time: 0.6, name: "mid_late" }],
      subclips: [
        {
          target: { kind: "subclip", id: "leaf", property: "timeline" },
          clip: "leaf",
          start: 0.1,
          speed: 2,
        },
      ],
    };
    const rootDoc: TimelineDoc = {
      duration: 1,
      markers: [{ time: 0.8, name: "root_final" }],
      subclips: [
        {
          target: { kind: "subclip", id: "mid", property: "timeline" },
          clip: "mid",
          start: 0.2,
        },
      ],
    };
    // Leaf t=0.4 inside Mid maps to Mid t = 0.1 + 0.4/2 = 0.3, which maps to Root t = 0.2 + 0.3 = 0.5
    // Mid t=0.6 maps to Root t = 0.2 + 0.6 = 0.8 (before root's 0.8 by declaration/DFS order? root event order < subclip order, or same timestamp!)
    // Actually let's use root marker at 0.85 so strictly leaf(0.5) < mid(0.8) < root(0.85).
    const rootOrderedDoc: TimelineDoc = {
      ...rootDoc,
      markers: [{ time: 0.85, name: "root_final" }],
    };

    const rig = { x: 0 };
    const seen: string[] = [];
    const deepPlayer = createUnifiedTimelinePlayer(rootOrderedDoc, {
      file: "root",
      adapters: { camera: createCameraTimelineAdapter({ targets: { rig } }) },
      subclips: { mid: midDoc, leaf: leafDoc },
      onMarker: (m) => seen.push(`${m.timeline}:${m.name}`),
    });

    // Scrubbing to parent t = 0.55 => mid t = 0.35 => leaf t = (0.35 - 0.1) * 2 = 0.5 => rig.x = 60
    deepPlayer.seek(0.55, { scrub: true });
    expect(rig.x).toBeCloseTo(60, 6);
    expect(seen).toEqual([]);

    deepPlayer.seek(0, { scrub: true });
    deepPlayer.advance(1.0);
    expect(seen).toEqual(["leaf:leaf_early", "mid:mid_late", "root:root_final"]);

    // Re-entrant seek inside earlier subclip marker aborts later parent marker in same step
    const abortedSeen: string[] = [];
    let abortPlayer!: UnifiedTimelinePlayer;
    abortPlayer = createUnifiedTimelinePlayer(rootOrderedDoc, {
      file: "root",
      adapters: { camera: createCameraTimelineAdapter({ targets: { rig } }) },
      subclips: { mid: midDoc, leaf: leafDoc },
      onMarker: (m) => {
        abortedSeen.push(`${m.timeline}:${m.name}`);
        if (m.name === "leaf_early") abortPlayer.seek(0.95, { scrub: true });
      },
    });
    abortPlayer.advance(1.0);
    expect(abortedSeen).toEqual(["leaf:leaf_early"]);
    expect(abortPlayer.time).toBeCloseTo(0.95, 6);
  });

  test("an inferred end includes the last marker and cue of a fractional clip", () => {
    const target = { kind: "subclip", id: "actor", property: "timeline" };
    const root = compileTimelineDoc({
      subclips: [{ target, clip: "overlay", start: 0.1, duration: 0.7 }],
    });
    const events: string[] = [];
    const player = createUnifiedTimelinePlayer(root, {
      subclips: {
        overlay: {
          duration: 0.7,
          markers: [{ time: 0.7, name: "last" }],
          cues: [{ time: 0.7, target: { kind: "audio", id: "done.wav", property: "play" } }],
        },
      },
      onMarker: (marker) => events.push(marker.name),
      onCue: (cue) => events.push(cue.target.id),
    });
    player.advance(2);
    expect(events).toEqual(["last", "done.wav"]);
    expect(player.time).toBe(0.8);
  });

  test("advancing and scrubbing sample the same discrete key as the closing cue", () => {
    const target = { kind: "subclip", id: "overlay", property: "timeline" };
    const clip = { target, clip: "panel", start: 0.1, duration: 0.2 };
    const panel = validateTimeline({
      duration: 0.2,
      markers: [{ time: 0.2, name: "shown" }],
      tracks: [
        { target: { kind: "ui", id: "panel", property: "visible" }, keys: { 0: false, 0.2: true } },
      ],
    });
    for (const root of [{ subclips: [clip] }, { duration: 1, subclips: [clip] }]) {
      const values: unknown[] = [];
      const events: string[] = [];
      const player = createUnifiedTimelinePlayer(compileTimelineDoc(root), {
        subclips: { panel },
        adapters: { ui: { apply: (_, value) => values.push(value) } },
        onMarker: (marker) => events.push(marker.name),
      });
      player.seek(0.1, { scrub: true });
      player.advance(0.2);
      expect(player.time).toBe(0.3);
      player.seek(0.3, { scrub: true });
      expect(values).toEqual([false, true, true]);
      expect(events).toEqual(["shown"]);
    }
  });

  test("fixed steps reach the closing cue and discrete key on the same frame", () => {
    const target = { kind: "ui", id: "panel", property: "visible" };
    for (const [duration, rate, steps] of [
      [0.05, 60, 3],
      [0.8, 60, 48],
      [1, 49, 49],
    ] as const) {
      let visible: unknown;
      const events: string[] = [];
      const player = createUnifiedTimelinePlayer(
        {
          duration,
          tracks: [{ target, keys: { 0: false, [duration]: true } }],
          markers: [{ time: duration, name: "end" }],
        },
        {
          adapters: { ui: { apply: (_, value) => (visible = value) } },
          onMarker: (event) => events.push(event.name),
        },
      );
      for (let step = 1; step < steps; step++) player.advance(1 / rate);
      expect(visible).toBe(false);
      expect(events).toEqual([]);
      player.advance(1 / rate);
      expect(player.time).toBe(duration);
      expect(player.isFinished).toBe(true);
      expect(visible).toBe(true);
      expect(events).toEqual(["end"]);
    }
  });

  test("a full fixed-step loop defers the next opening marker until playback resumes", () => {
    const events: string[] = [];
    const player = createUnifiedTimelinePlayer(
      {
        duration: 1 / 3,
        loop: "loop",
        markers: [
          { time: 0, name: "open" },
          { time: 1 / 3, name: "close" },
        ],
      },
      { onMarker: (event) => events.push(event.name) },
    );
    for (let frame = 0; frame < 20; frame++) player.advance(1 / 60);
    expect(player.time).toBe(0);
    expect(events).toEqual(["open", "close"]);
    player.advance(1 / 60);
    expect(events).toEqual(["open", "close", "open"]);
  });

  test("crossing multiple cycles plays each opening sound once in bulk or at fixed rate", () => {
    for (const [duration, rate, frames] of [
      [1 / 12, 6, 1],
      [1 / 12, 12, 2],
      [53 / 120, 60, 53],
    ] as const) {
      const sounds: string[] = [];
      const player = createUnifiedTimelinePlayer(
        {
          duration,
          loop: "loop",
          cues: [{ time: 0, target: { kind: "audio", id: "click.wav", property: "play" } }],
        },
        {
          adapters: {
            audio: createAudioCueTimelineAdapter({ onCue: (cue) => sounds.push(cue.sound) }),
          },
        },
      );
      for (let i = 0; i < frames; i++) player.advance(1 / rate);
      expect(player.time).toBe(0);
      expect(sounds).toEqual(["click.wav", "click.wav"]);
      player.advance(1 / 60);
      expect(sounds).toHaveLength(3);
    }
  });

  test("a discrete key inside a later loop agrees with a scrub and a fixed-step replay", () => {
    for (const mode of ["single", "steps", "seek", "scrub"]) {
      const events: string[] = [];
      let visible: unknown;
      const player = createUnifiedTimelinePlayer(
        {
          duration: 1 / 12,
          loop: "loop",
          tracks: [
            {
              target: { kind: "ui", id: "panel", property: "visible" },
              keys: { 0: false, 0.05: true },
            },
          ],
          markers: [{ time: 0.05, name: "shown" }],
        },
        {
          adapters: { ui: { apply: (_, value) => (visible = value) } },
          onMarker: (marker) => events.push(marker.name),
        },
      );
      if (mode === "steps") {
        for (let i = 0; i < 8; i++) player.advance(1 / 60);
      } else if (mode === "single") player.advance(8 / 60);
      else player.seek(8 / 60, { scrub: mode === "scrub" });
      expect(player.time).toBe(0.05);
      expect(visible).toBe(true);
      player.advance(1 / 60);
      expect(events).toEqual(mode === "scrub" ? [] : ["shown", "shown"]);
    }
  });

  test("resuming a scrub uses the same frame clock as advancing in one batch", () => {
    const sounds: string[] = [];
    const player = createUnifiedTimelinePlayer(
      {
        duration: 1,
        cues: [{ time: 0.2, target: { kind: "audio", id: "done.wav", property: "play" } }],
      },
      { onCue: (cue) => sounds.push(cue.target.id) },
    );
    player.seek(5 / 60, { scrub: true });
    player.advance(7 / 60);
    expect(player.time).toBe(0.2);
    expect(sounds).toEqual(["done.wav"]);
    player.advance(1 / 60);
    expect(sounds).toHaveLength(1);
  });

  test("a batch of steps or the remaining duration reaches a scrubbed clip's final cue", () => {
    const dt = 1 / 60;
    for (const [duration, start, delta] of [
      [0.8, 25 * dt, 23 * dt],
      [1, 9 / 120, 111 * (1 / 120)],
      [0.45, 23 / 60, undefined],
    ] as const) {
      const events: string[] = [];
      const player = createUnifiedTimelinePlayer(
        { duration, markers: [{ time: duration, name: "end" }] },
        { onMarker: (marker) => events.push(marker.name) },
      );
      player.seek(start, { scrub: true });
      player.advance(delta ?? player.duration - player.time);
      expect(player.isFinished).toBe(true);
      expect(events).toEqual(["end"]);
    }
  });

  test("frame batches preserve offsets above the reduced fraction", () => {
    const start = 3 * 0.1;
    const dt = 1 / 90;
    for (const [from, by, at] of [
      [start, 1 / 60, start + 1 / 60],
      [5 * dt, 5 * dt, 10 * dt],
    ] as const) {
      const events: string[] = [];
      const player = createUnifiedTimelinePlayer(
        { duration: 1, markers: [{ time: at, name: "shown" }] },
        { onMarker: (marker) => events.push(marker.name) },
      );
      player.seek(from, { scrub: true });
      player.advance(by);
      expect(player.time).toBe(at);
      expect(events).toEqual(["shown"]);
    }
  });

  test("resuming fixed-step batches keeps a nested closing key visible with its cue", () => {
    const dt = 1 / 90;
    for (const [first, ...batches] of [
      [5, 40],
      [9, 63],
      [5, 10],
      [5, 18],
      [26, 1],
      [18, 20, 7],
      [5, 23, 17],
    ] as const) {
      const duration = batches.reduce<number>((sum, frames) => sum + frames, first) * dt;
      const target = { kind: "subclip", id: "overlay", property: "timeline" };
      let visible: unknown;
      const events: string[] = [];
      const player = createUnifiedTimelinePlayer(
        { duration: 1, subclips: [{ target, clip: "panel", start: 0, duration }] },
        {
          subclips: {
            panel: {
              duration,
              markers: [{ time: duration, name: "shown" }],
              tracks: [
                {
                  target: { kind: "ui", id: "panel", property: "visible" },
                  keys: { 0: false, [duration]: true },
                },
              ],
            },
          },
          adapters: { ui: { apply: (_, value) => (visible = value) } },
          onMarker: (marker) => events.push(marker.name),
        },
      );
      player.seek(first * dt, { scrub: true });
      for (const frames of batches) player.advance(frames * dt);
      expect(player.time).toBe(duration);
      expect(visible).toBe(true);
      expect(events).toEqual(["shown"]);
    }
  });

  test("a sub-frame advance cannot rewind a cue at an explicit seek position", () => {
    const time = 3 * 0.1;
    const events: string[] = [];
    const player = createUnifiedTimelinePlayer(
      { duration: 1, markers: [{ time, name: "shown" }] },
      { onMarker: (marker) => events.push(marker.name) },
    );
    player.seek(time);
    player.advance(1e-18);
    expect(player.time).toBe(time);
    player.advance(1 / 60);
    expect(events).toEqual(["shown"]);
  });

  test("a loop restart follows simultaneous cues even when the step spans the boundary", () => {
    const target = { kind: "subclip", id: "actor", property: "timeline" };
    const loop = { target, clip: "run", start: 0, speed: 1.1 };
    const prop = { target: { ...target, id: "prop" }, clip: "prop", start: 0 };
    for (const steps of [[4], [3, 1]]) {
      const events: string[] = [];
      const player = createUnifiedTimelinePlayer(
        { duration: 10, subclips: [loop, prop] },
        {
          subclips: {
            run: { duration: 3.3, loop: "loop", subclips: [{ target, clip: "feet", start: 0 }] },
            feet: { duration: 3.3, markers: [{ time: 0, name: "step" }] },
            prop: { duration: 10, markers: [{ time: 3, name: "hand-off" }] },
          },
          onMarker: (marker) => events.push(marker.name),
        },
      );
      for (const dt of steps) player.advance(dt);
      expect(events).toEqual(["step", "hand-off", "step"]);
    }
  });

  test("entering on a nested loop boundary fires its start once across split advances", () => {
    const target = { kind: "subclip", id: "actor", property: "timeline" };
    const markers: string[] = [];
    const player = createUnifiedTimelinePlayer(
      { duration: 4, subclips: [{ target, clip: "parent", start: 1, clipIn: 1 }] },
      {
        subclips: {
          parent: { duration: 3, subclips: [{ target, clip: "child", start: 0 }] },
          child: { duration: 1, loop: "loop", markers: [{ time: 0, name: "step" }] },
        },
        onMarker: (marker) => markers.push(marker.name),
      },
    );
    player.advance(1);
    expect(markers).toEqual(["step"]);
    player.advance(1);
    expect(markers).toEqual(["step"]);
    player.advance(1);
    expect(markers).toEqual(["step", "step"]);
    player.advance(1);
    expect(markers).toEqual(["step", "step"]);
  });

  test("regression: looping subclip preserves t=0 on wrap boundaries, clipIn > duration skips spurious end events, and camera missingTarget:ignore works with onApply", () => {
    const loopSub: TimelineDoc = {
      duration: 0.5,
      loop: "loop",
      markers: [{ time: 0, name: "sub_start" }],
    };
    const parentLoop: TimelineDoc = {
      duration: 2.0,
      subclips: [
        {
          target: { kind: "subclip", id: "s", property: "timeline" },
          clip: "loopSub",
          start: 0,
          duration: 1.0,
        },
      ],
    };

    const stepFired: string[] = [];
    const stepPlayer = createUnifiedTimelinePlayer(parentLoop, {
      subclips: { loopSub },
      onMarker: (m) => stepFired.push(m.name),
    });
    stepPlayer.advance(0.5);
    stepPlayer.advance(0.2);

    const bulkFired: string[] = [];
    const bulkPlayer = createUnifiedTimelinePlayer(parentLoop, {
      subclips: { loopSub },
      onMarker: (m) => bulkFired.push(m.name),
    });
    bulkPlayer.advance(0.7);

    expect(stepFired).toEqual(["sub_start", "sub_start"]);
    expect(bulkFired).toEqual(["sub_start", "sub_start"]);

    // Non-looping subclip with clipIn > nested.duration must NOT fire end-of-clip marker
    const shortClip: TimelineDoc = {
      duration: 0.5,
      markers: [{ time: 0.5, name: "should_not_fire" }],
    };
    const parentPastEnd: TimelineDoc = {
      duration: 1.0,
      subclips: [
        {
          target: { kind: "subclip", id: "s", property: "timeline" },
          clip: "short",
          start: 0,
          duration: 1.0,
          clipIn: 0.8,
        },
      ],
    };
    const pastEvents: string[] = [];
    const pastPlayer = createUnifiedTimelinePlayer(parentPastEnd, {
      subclips: { short: shortClip },
      onMarker: (m) => pastEvents.push(m.name),
    });
    pastPlayer.advance(1.0);
    expect(pastEvents).toEqual([]);

    // Camera adapter with missingTarget: "ignore" + targets + onApply does not throw on missing target
    const applied: string[] = [];
    const camAdapter = createCameraTimelineAdapter({
      targets: {},
      missingTarget: "ignore",
      onApply: (target) => applied.push(target.id),
    });
    const camPlayer = createUnifiedTimelinePlayer(
      {
        duration: 1,
        tracks: [
          { target: { kind: "camera", id: "missingCam", property: "x" }, keys: { "0": 10 } },
        ],
      },
      { adapters: { camera: camAdapter } },
    );
    expect(() => camPlayer.seek(0, { scrub: true })).not.toThrow();
    expect(applied).toEqual([]);
  });

  test("regression: schema rejects shortest on inferred color, normalizes mixed hex/non-hex strings as discrete, and checks entity valueType alpha", () => {
    // Mixed hex + non-hex string track without valueType must normalize as discrete (no ease: linear, step preserved)
    const mixedCanonical = serializeTimeline(
      {
        tracks: [
          {
            target: { kind: "entity", id: "hero", property: "Tag.label" },
            ease: "step",
            keys: { "0": "#ff0000", "1": "idle" },
          },
        ],
      },
      "mixed.timeline.json",
    );
    expect(parseTimeline(mixedCanonical, "mixed.timeline.json").tracks?.[0]?.ease).toBeUndefined();

    // Mixed hex + non-hex string with continuous ease must be rejected
    const badMixedErr = captureDocError(() =>
      validateTimeline(
        {
          tracks: [
            {
              target: { kind: "entity", id: "hero", property: "Tag.label" },
              ease: "quadOut",
              keys: { "0": "#ff0000", "1": "idle" },
            },
          ],
        },
        "bad-mixed.timeline.json",
      ),
    );
    expect(badMixedErr.issues.map((i) => i.path)).toContain("/tracks/0/ease");

    // Inferred color track with shortest: true must be rejected
    const badColorShortest = captureDocError(() =>
      validateTimeline(
        {
          tracks: [
            {
              target: { kind: "ui", id: "card", property: "color" },
              shortest: true,
              keys: { "0": "#ff0000", "1": "#00ff00" },
            },
          ],
        },
        "bad-color-shortest.timeline.json",
      ),
    );
    expect(badColorShortest.issues.map((i) => i.path)).toContain("/tracks/0/shortest");

    // Explicit valueType: "color" on an alpha: true (colorAlpha) registry field must fail
    const reg = makeRegistry();
    const mismatchErr = captureDocError(() =>
      compileTimelineDoc(
        {
          tracks: [
            {
              target: { kind: "entity", id: "hero", property: "TintBox.alphaColor" },
              valueType: "color",
              keys: { "0": "#112233", "1": "#445566" },
            },
          ],
        },
        "alpha-mismatch.timeline.json",
        { registry: reg },
      ),
    );
    expect(mismatchErr.issues.map((i) => i.path)).toContain("/tracks/0/valueType");
  });
});
