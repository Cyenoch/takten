import { describe, expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { defineComponent, enumField, f64, i32, shortString, u32, u8 } from "@takten/ecs";
import { GlobalTransform2D, Transform2D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";

import {
  ComponentRegistry,
  compilePrefab,
  createEntityTimelineAdapter,
  defineAuthoring,
  parseDocument,
  spawnPrefab,
  type CompiledPrefab,
} from "./index";

const Mood = defineComponent("Mood", {
  state: enumField(["idle", "alert"], "idle"),
});

const Badge = defineComponent("Badge", {
  text: shortString(6, "hi"),
  layer: u8(0),
  speed: f64(0, { authoring: { initialOnly: true } }),
});

const Paint = defineComponent("Paint", {
  tint: u32(0xffffff),
  tintAlpha: u32(0xffffffff),
  hp: i32(10),
  rot: f64(0),
});

describe("@takten/scene createEntityTimelineAdapter", () => {
  test("resolves prefab parts, writes color/enumField/shortString/names, and refreshes GlobalTransform2D", () => {
    const game = defineAuthoring({
      components: [
        [Transform2D, {}],
        [Mood, {}],
        [Badge, {}],
        [
          Paint,
          {
            fields: {
              tint: { color: true },
              tintAlpha: { color: "alpha" },
              rot: { angle: true },
            },
          },
        ],
      ],
    });
    const registry = new ComponentRegistry({ names: { layer: ["bg", "actors"] } }).use(game);

    const prefabDoc = parseDocument(
      JSON.stringify({
        root: "root",
        entities: {
          root: {
            Transform2D: { x: 10, y: 20 },
          },
          arm: {
            parent: "root",
            Transform2D: { x: 5, y: 0 },
            Mood: {},
            Badge: {},
            Paint: {},
          },
        },
      }),
      "hero.prefab",
      registry,
    );
    const compiledPrefab = compilePrefab("hero.prefab", {
      documents: new Map([["hero.prefab", prefabDoc]]),
      registry,
      resolveAsset: () => 0,
    });

    const app = buildTestApp(
      createApp()
        .use(transformPlugin)
        .use(assetsPlugin)
        .component(Mood)
        .component(Badge)
        .component(Paint),
    );
    const instance = spawnPrefab(app, compiledPrefab as CompiledPrefab);
    app.world.flush();

    const adapter = createEntityTimelineAdapter({
      app,
      targets: instance,
      names: { layer: ["bg", "actors"] },
      fieldNames: { "Badge.layer": "layer" },
    });

    const ctx = (
      valueType: "number" | "integer" | "color" | "colorAlpha" | "discrete",
      scrub = true,
    ) => ({
      timeline: "hero.timeline.json",
      time: 0.5,
      scrub,
      valueType,
    });

    adapter.beginApply();
    adapter.apply({ kind: "entity", id: "root", property: "Transform2D.x" }, 60, ctx("number"));
    adapter.apply({ kind: "entity", id: "arm", property: "Mood.state" }, "alert", ctx("discrete"));
    adapter.apply({ kind: "entity", id: "arm", property: "Badge.text" }, "go!", ctx("discrete"));
    adapter.apply(
      { kind: "entity", id: "arm", property: "Badge.layer" },
      "actors",
      ctx("discrete"),
    );
    adapter.apply(
      { kind: "entity", id: "arm", property: "Paint.tint" },
      [0x12, 0x34, 0x56, 1],
      ctx("color"),
    );
    adapter.apply(
      { kind: "entity", id: "arm", property: "Paint.tintAlpha" },
      [0x12, 0x34, 0x56, 1],
      ctx("colorAlpha"),
    );
    adapter.apply({ kind: "entity", id: "arm", property: "Paint.hp" }, 2.6, ctx("integer"));
    adapter.endApply({ timeline: "hero.timeline.json", time: 0.5, scrub: true });

    const rootEid = instance.entities.get("root")!;
    const armEid = instance.entities.get("arm")!;
    expect(app.world.get(rootEid, Transform2D).x).toBe(60);
    expect(app.world.get(armEid, GlobalTransform2D).tx).toBe(65);
    expect(app.world.get(armEid, Mood).state).toBe("alert");
    expect(app.world.get(armEid, Badge).text).toBe("go!");
    expect(app.world.get(armEid, Badge).layer).toBe(1);
    expect(app.world.get(armEid, Paint).tint).toBe(0x123456);
    expect(app.world.get(armEid, Paint).tintAlpha).toBe(0x123456ff);
    expect(app.world.get(armEid, Paint).hp).toBe(3);
  });

  test("rejects missing entities, missing components, unknown enumField, and oversized shortString", () => {
    const app = buildTestApp(createApp().use(transformPlugin).component(Mood).component(Badge));
    const entity = app.world.spawn();
    app.world.add(entity, Mood);
    app.world.add(entity, Badge);
    app.world.flush();

    const adapter = createEntityTimelineAdapter({
      app,
      targets: { hero: entity },
    });

    expect(() =>
      adapter.apply({ kind: "entity", id: "hero", property: "Badge.speed" }, 6, {
        timeline: "t.json",
        time: 0,
        scrub: true,
        valueType: "number",
      }),
    ).toThrow(/initial values cannot be animated/);
    expect(app.world.get(entity, Badge).speed).toBe(0);
    expect(() =>
      adapter.apply({ kind: "entity", id: "missing", property: "Mood.state" }, "idle", {
        timeline: "t.json",
        time: 0,
        scrub: true,
        valueType: "discrete",
      }),
    ).toThrow(/cannot resolve target entity "missing"/);

    expect(() =>
      adapter.apply({ kind: "entity", id: "hero", property: "Transform2D.x" }, 10, {
        timeline: "t.json",
        time: 0,
        scrub: true,
        valueType: "number",
      }),
    ).toThrow(/does not have component "Transform2D"/);

    expect(() =>
      adapter.apply({ kind: "entity", id: "hero", property: "Mood.state" }, "unknown_mood", {
        timeline: "t.json",
        time: 0,
        scrub: true,
        valueType: "discrete",
      }),
    ).toThrow(/unknown symbol/);

    expect(() =>
      adapter.apply({ kind: "entity", id: "hero", property: "Badge.text" }, "too-long-utf8", {
        timeline: "t.json",
        time: 0,
        scrub: true,
        valueType: "discrete",
      }),
    ).toThrow(/exceeding 6/);
  });

  test("resolves asset paths using concrete fieldAssetKinds matching real @takten/assets handles", () => {
    const Art = defineComponent("TimelineArt", {
      texture: u32(0),
      sound: u32(0),
    });
    const app = buildTestApp(createApp().use(assetsPlugin).component(Art));
    const assets = app.get(Assets);
    assets.setLoader("texture", { load: (path) => Effect.succeed(path), unload() {} });
    assets.setLoader("sound", { load: (path) => Effect.succeed(path), unload() {} });

    const entity = app.world.spawn();
    app.world.add(entity, Art);
    app.world.flush();

    const expectedTex = assets.byPath("texture", "sprites/hero.png");
    const expectedSfx = assets.byPath("sound", "sfx/hit.wav");
    const resolveAsset = (kind: string, path: string) => assets.byPath(kind, path);

    const adapter = createEntityTimelineAdapter({
      app,
      targets: { hero: entity },
      fieldAssetKinds: {
        "TimelineArt.texture": "texture",
        "TimelineArt.sound": "sound",
      },
      resolveAsset,
    });

    const ctx = {
      timeline: "art.timeline.json",
      time: 0,
      scrub: true,
      valueType: "discrete" as const,
    };

    adapter.beginApply();
    adapter.apply(
      { kind: "entity", id: "hero", property: "TimelineArt.texture" },
      "sprites/hero.png",
      ctx,
    );
    adapter.apply(
      { kind: "entity", id: "hero", property: "TimelineArt.sound" },
      "sfx/hit.wav",
      ctx,
    );
    adapter.endApply(ctx);

    expect(app.world.get(entity, Art).texture).toBe(expectedTex);
    expect(app.world.get(entity, Art).sound).toBe(expectedSfx);
    // Ensure handle was NOT computed with hardcoded "asset" kind.
    expect(expectedTex).not.toBe(assets.byPath("asset", "sprites/hero.png"));

    // Empty string clears asset handle to 0.
    adapter.apply({ kind: "entity", id: "hero", property: "TimelineArt.texture" }, "", ctx);
    expect(app.world.get(entity, Art).texture).toBe(0);

    // Missing fieldAssetKinds fails explicitly instead of hashing hardcoded "asset".
    const missingKindAdapter = createEntityTimelineAdapter({
      app,
      targets: { hero: entity },
      resolveAsset,
    });
    expect(() =>
      missingKindAdapter.apply(
        { kind: "entity", id: "hero", property: "TimelineArt.texture" },
        "sprites/hero.png",
        ctx,
      ),
    ).toThrow(/fieldAssetKinds/);
  });
});
