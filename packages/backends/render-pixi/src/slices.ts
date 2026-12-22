import { entitySlot, Read, type EntityId } from "@takten/ecs";
import { mat2d } from "@takten/math";
import { Render, TextureWrap } from "@takten/render";
import {
  NineSlice,
  nineSliceMesh,
  shownRect,
  Sprite,
  TilingSprite,
  tilingMesh,
} from "@takten/sprite";
import { DrawnTransforms, GlobalTransform2D, PrevGlobalTransform2D } from "@takten/transform";
import type { Texture } from "pixi.js";

import { worldOf, type PixiSync, type PixiSyncContext } from "./backend";
import { flip, Part, reachOf } from "./drawList";
import { building, createLookOf, NodeMap, type Look } from "./drawn";
import { MeshNode } from "./meshNode";
import { Outlines } from "./outlines";

/** Draws every `Sprite` with a `NineSlice` or `TilingSprite`. */
export function createSliceSync(context: PixiSyncContext): PixiSync {
  const { app, drawList, textureOf } = context;
  const world = worldOf(context);
  const sprite = [Read(Sprite), Read(GlobalTransform2D), Read(PrevGlobalTransform2D)] as const;
  const slices = world.query(Read(NineSlice), ...sprite);
  const tilings = world.query(Read(TilingSprite), ...sprite);
  const sliced = world.field(NineSlice, "width");
  const lookOf = createLookOf(context);
  const nodes = new NodeMap(() => new MeshNode());
  const outlines = new Outlines(app, drawList, world);
  const m = mat2d.identity();
  const drawn = new DrawnTransforms(world);

  type Cursors = typeof slices.cursors;

  /** Sets `m` and returns the texture, or undefined when there is nothing to draw. */
  const locate = (
    e: EntityId,
    s: Cursors[1],
    global: Cursors[2],
    prev: Cursors[3],
    alpha: number,
  ): Texture | undefined => {
    if (!s.visible) return undefined;
    drawn.between(m, e, prev, global, alpha);
    flip(m, s.flipX, s.flipY);
    return textureOf(s.texture);
  };

  const draw = (
    s: Cursors[1],
    node: MeshNode,
    texture: Texture,
    look: Look,
    wrapX: number,
    wrapY: number,
  ) => {
    node.draw(texture, wrapX, wrapY, s.tint, s.alpha, look.custom);
    node.mesh.blendMode = look.blend;
  };

  const show = (e: EntityId, s: Cursors[1], node: MeshNode, reach: number) =>
    drawList.show(node.mesh, e, s.layer, s.zIndex, m, Part.Sprite, reach);

  const updateSlices = (alpha: number) => {
    const [n, s, global, prev] = slices.cursors;
    for (let i = 0, count = slices.count(); i < count; i++) {
      const e = slices.seek(i);
      const texture = locate(e, s, global, prev, alpha);
      const look = lookOf(e, alpha);
      if (!texture || !look) continue;
      const { width, height } = texture;
      const node = nodes.get(entitySlot(e));
      const reach = reachOf(s.anchorX, s.anchorY, n.width, n.height);
      if (!show(e, s, node, reach)) continue;
      node.update(
        [
          width,
          height,
          s.anchorX,
          s.anchorY,
          n.width,
          n.height,
          n.scale,
          n.left,
          n.top,
          n.right,
          n.bottom,
          n.fillX,
          n.fillY,
          Number(n.drawCenter),
        ],
        () =>
          building(`entity ${e}: NineSlice`, () => nineSliceMesh(n, texture, s.anchorX, s.anchorY)),
      );
      draw(s, node, texture, look, TextureWrap.Clamp, TextureWrap.Clamp);
      outlines.mesh(e, node.shape, texture, s, m, reach);
    }
  };

  const updateTilings = (alpha: number) => {
    const render = app.get(Render);
    const { width, height } = render.size;
    const cameras = [...render.views, ...render.targetViews.map(({ view }) => view)].filter(
      (v) => v.kind === "2d",
    );
    const canvas = [
      {
        matrix: render.screenLayerTransform ?? mat2d.identity(),
        viewport: { x: 0, y: 0, width, height },
      },
    ];
    const [t, s, global, prev] = tilings.cursors;
    for (let i = 0, count = tilings.count(); i < count; i++) {
      const e = tilings.seek(i);
      if (sliced.has(e)) {
        throw new Error(`[render-pixi] entity ${e} has both a NineSlice and a TilingSprite`);
      }
      const texture = locate(e, s, global, prev, alpha);
      const look = lookOf(e, alpha);
      if (!texture || !look) continue;
      const onScreen = render.layers.defs[s.layer]?.space === "screen";
      const views = onScreen ? canvas : drawList.seenBy(e, cameras);
      if (!views.length) continue;
      const shown = shownRect(views, drawList.squashed.of(e, m));
      const endless = t.width === 0 || t.height === 0;
      const node = nodes.get(entitySlot(e));
      const reach = endless ? Infinity : reachOf(s.anchorX, s.anchorY, t.width, t.height);
      if (!show(e, s, node, reach)) continue;
      node.update(
        [
          texture.width,
          texture.height,
          s.anchorX,
          s.anchorY,
          t.width,
          t.height,
          t.offsetX,
          t.offsetY,
          t.scaleX,
          t.scaleY,
          ...(endless ? [shown.x, shown.y, shown.width, shown.height] : []),
        ],
        () =>
          building(`entity ${e}: TilingSprite`, () =>
            tilingMesh(t, texture, s.anchorX, s.anchorY, shown),
          ),
      );
      const wrapOf = (mirror: boolean) => (mirror ? TextureWrap.Mirror : TextureWrap.Repeat);
      draw(s, node, texture, look, wrapOf(t.mirrorX), wrapOf(t.mirrorY));
    }
  };

  return {
    update(alpha) {
      outlines.begin();
      updateSlices(alpha);
      updateTilings(alpha);
      nodes.endFrame();
      outlines.endFrame();
    },
    dispose() {
      nodes.dispose();
      outlines.dispose();
    },
  };
}
