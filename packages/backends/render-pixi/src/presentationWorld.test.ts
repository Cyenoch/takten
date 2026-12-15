import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { DEFAULT_LAYERS, defineShader, headlessRender, Material, Render } from "@takten/render";
import { InstancedMesh2D, Instances, Primitive2D, Shapes, shapesPlugin } from "@takten/shapes";
import { Flash2D, NineSlice, Sprite, spritePlugin } from "@takten/sprite";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";
import { Container, ImageSource, Rectangle, Texture } from "pixi.js";

import { presentationContext, type PixiSyncContext } from "./backend";
import type { FlashingNode } from "./batchNodes";
import { DrawList, Part } from "./drawList";
import { createMaterialSync } from "./materials";
import { createShapeSync } from "./shapes";
import { createSliceSync } from "./slices";
import { withHeadlessDomAdapter } from "./renderTestHarness";
import { createSpriteSync } from "./sprites";

test("a visual is drawn between the sprites of the game, where the game put it, before and after a restore", () => {
  withHeadlessDomAdapter(() => {
    const app = buildTestApp(
      createApp({ maxEntities: 16, presentationEntities: 8 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(spritePlugin)
        .use(headlessRender()),
    );
    const { world, presentation: visuals } = app;
    const texture = new Texture({
      source: new ImageSource({
        resource: { width: 8, height: 8 } as HTMLImageElement,
        autoGenerateMipmaps: false,
      }),
      frame: new Rectangle(0, 0, 8, 8),
    });
    const layers = DEFAULT_LAYERS.defs.map(() => new Container());
    const context: PixiSyncContext = {
      app,
      drawList: new DrawList(app, layers, DEFAULT_LAYERS.defs),
      layers,
      textureOf: () => texture,
      shaderOf: () => undefined,
      renderer: () => undefined,
    };
    const shown = presentationContext(context);
    const syncs = [createSpriteSync(context), createSpriteSync(shown)];

    const sprite = (of: typeof world, x: number, zIndex: number) => {
      const e = of.spawn();
      addTransform(of, e, { x });
      of.add(e, Sprite, { texture: 1, zIndex });
      return e;
    };
    const back = sprite(world, 10, 0);
    sprite(world, 30, 2);
    const visual = sprite(visuals, 20, 1);
    // The two Worlds count on their own: the visual has the id of a sprite of the game.
    expect(visual).toBe(back);

    const drawnFromBack = () => {
      app.frame(0);
      context.drawList.begin(1);
      shown.drawList.begin(1);
      for (const sync of syncs) sync.update(1);
      context.drawList.finish();
      return layers
        .flatMap((layer) => layer.children)
        .filter((node) => node.visible)
        .toSorted((a, b) => a.zIndex - b.zIndex)
        .map((node) => node.localTransform.tx);
    };

    app.step();
    expect(drawnFromBack()).toEqual([10, 20, 30]);
    // Tools ask for what an entity of the game draws: not the visual with the same id.
    expect(context.drawList.drawnPartsOf(back).map((part) => part.matrix.tx)).toEqual([10]);

    const before = world.snapshot();
    world.setField(back, Transform2D, "x", 12);
    visuals.setField(visual, Transform2D, "x", 25);
    app.step();
    expect(drawnFromBack()).toEqual([12, 25, 30]);

    world.restore(before);
    expect(drawnFromBack()).toEqual([10, 25, 30]);

    // A tool can hide one of two entities with the same id without hiding the other.
    const render = app.get(Render);
    visuals.setField(visual, Transform2D, "x", 25);
    render.setEntityVisibilityFilter?.((e) => e !== visual, "presentation");
    expect(drawnFromBack()).toEqual([10, 30]);
    render.setEntityVisibilityFilter?.(undefined, "presentation");
    render.setEntityVisibilityFilter?.((e) => e !== back);
    expect(drawnFromBack()).toEqual([25, 30]);
    render.setEntityVisibilityFilter?.(undefined);

    // Out of every view it is left out like a sprite of the game, and costs no draw.
    visuals.setField(visual, Transform2D, "x", 1e6);
    expect(drawnFromBack()).toEqual([10, 30]);
    expect(shown.drawList.culled).toBe(1);
    for (const sync of syncs) sync.dispose();
  });
});

test("visuals of every kind that the game can show with entities are drawn from their own World", () => {
  withHeadlessDomAdapter(() => {
    const app = buildTestApp(
      createApp({ maxEntities: 16, presentationEntities: 16 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(spritePlugin)
        .use(shapesPlugin())
        .use(headlessRender()),
    );
    const visuals = app.presentation;
    const texture = new Texture({
      source: new ImageSource({
        resource: { width: 8, height: 8 } as HTMLImageElement,
        autoGenerateMipmaps: false,
      }),
      frame: new Rectangle(0, 0, 8, 8),
    });
    const shader = defineShader({
      name: "test/visual",
      uniforms: {},
      fragment: "vec4 effect(vec2 uv) { return source(uv); }",
      wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv); }",
    });
    const layers = DEFAULT_LAYERS.defs.map(() => new Container());
    const context: PixiSyncContext = {
      app,
      drawList: new DrawList(app, layers, DEFAULT_LAYERS.defs),
      layers,
      textureOf: () => texture,
      shaderOf: (handle) => (handle === 1 ? shader : undefined),
      renderer: () => undefined,
    };
    const shown = presentationContext(context);
    const kinds = [createSpriteSync, createMaterialSync, createSliceSync, createShapeSync];
    const syncs = kinds.flatMap((create) => [create(context), create(shown)]);

    const at = (x: number) => {
      const e = visuals.spawn();
      addTransform(visuals, e, { x });
      return e;
    };
    const flashing = at(10);
    visuals.add(flashing, Sprite, { texture: 1 });
    visuals.add(flashing, Flash2D, { color: 0xff0000 });
    const shaded = at(20);
    visuals.add(shaded, Sprite, { texture: 1 });
    visuals.add(shaded, Material, { shader: 1 });
    const sliced = at(30);
    visuals.add(sliced, Sprite, { texture: 1 });
    visuals.add(sliced, NineSlice, { width: 32, height: 32 });
    visuals.add(at(40), Primitive2D, { width: 4, height: 4 });
    const copies = new Instances(2);
    visuals.add(at(50), InstancedMesh2D, {
      instances: app.get(Shapes).addInstances("test/copies", copies),
    });
    // Nothing of it is in the World of the game.
    expect(app.world.query(Sprite).count() + app.world.query(Primitive2D).count()).toBe(0);

    app.frame(0);
    context.drawList.begin(1);
    shown.drawList.begin(1);
    for (const sync of syncs) sync.update(1);
    context.drawList.finish();
    const nodes = layers.flatMap((layer) => layer.children).filter((node) => node.visible);
    expect(nodes.map((node) => node.localTransform.tx).toSorted((a, b) => a - b)).toEqual([
      10, 20, 30, 40, 50,
    ]);
    const flashed = nodes.find((node) => node.localTransform.tx === 10) as unknown as FlashingNode;
    expect(flashed.flash).not.toBe(0);
    for (const sync of syncs) sync.dispose();
  });
});

test("the parts of an entity stay together when a visual has the same id and the same place in the order", () => {
  withHeadlessDomAdapter(() => {
    const app = buildTestApp(
      createApp({ maxEntities: 16, presentationEntities: 8 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(spritePlugin)
        .use(headlessRender()),
    );
    const layers = DEFAULT_LAYERS.defs.map(() => new Container());
    const list = new DrawList(app, layers, DEFAULT_LAYERS.defs);
    const context: PixiSyncContext = {
      app,
      drawList: list,
      layers,
      textureOf: () => undefined,
      shaderOf: () => undefined,
      renderer: () => undefined,
    };
    const visualList = presentationContext(context).drawList;
    const ofGame = app.world.spawn();
    addTransform(app.world, ofGame, {});
    const visual = app.presentation.spawn();
    addTransform(app.presentation, visual, {});
    expect(visual).toBe(ofGame);
    app.step();
    app.frame(0);

    const at = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
    const [picture, label, other] = ["picture", "label", "other"].map(
      (name) => new Container({ label: name }),
    ) as [Container, Container, Container];
    list.begin(1);
    visualList.begin(1);
    list.show(picture, ofGame, 0, 0, at, Part.Sprite);
    visualList.show(other, visual, 0, 0, at, Part.Sprite);
    list.show(label, ofGame, 0, 0, at, Part.Text);
    list.finish();
    const order = (layers[0] as Container).children
      .toSorted((a, b) => a.zIndex - b.zIndex)
      .map((node) => node.label);
    expect(order.indexOf("label") - order.indexOf("picture")).toBe(1);
  });
});
