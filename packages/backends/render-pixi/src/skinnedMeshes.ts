import { entitySlot, Read } from "@takten/ecs";
import { Animations, SkinnedMesh2D, Skinner } from "@takten/animation";
import { Assets } from "@takten/assets";
import type { Plugin } from "@takten/core";
import { mat2d, WHITE } from "@takten/math";
import { Render, TextureWrap } from "@takten/render";
import { GlobalTransform2D } from "@takten/transform";

import { PixiRender, type PixiSync, type PixiSyncContext } from "./backend";
import { Part } from "./drawList";
import { createLookOf, NodeMap } from "./drawn";
import { MeshNode } from "./meshNode";
import { Outlines } from "./outlines";

/** Their vertices are in the world already. */
const WORLD = mat2d.identity();

class SkinNode extends MeshNode {
  /** Vertices in the world. Every entity has its own, because equal skins bend differently. */
  positions = new Float32Array(0);
}

function createSkinSync(context: PixiSyncContext): PixiSync {
  const { app, drawList, textureOf } = context;
  const { world } = app;
  const assets = app.get(Assets);
  const animations = app.get(Animations);
  const skinner = new Skinner(app);
  const lookOf = createLookOf(context);
  const q = world.query(Read(SkinnedMesh2D));
  const [c] = q.cursors;
  const nodes = new NodeMap(() => new SkinNode());
  const outlines = new Outlines(app, drawList);
  const inputs = [0, 0];
  return {
    update(alpha) {
      outlines.begin();
      for (let i = 0, n = q.count(); i < n; i++) {
        const e = q.seek(i);
        if (!c.visible || c.skin === 0 || assets.status(c.skin).state !== "loaded") continue;
        const texture = c.texture === 0 ? undefined : textureOf(c.texture);
        const look = lookOf(e, alpha);
        if ((c.texture !== 0 && !texture) || !look) continue;
        const skeleton = skinner.skeletonOf(e);
        if (!world.has(skeleton, GlobalTransform2D)) continue;
        const node = nodes.get(entitySlot(e));
        inputs[0] = c.skin;
        inputs[1] = animations.revision;
        node.update(inputs, () => {
          const { uvs, indices, vertexCount } = animations.skinOf(c.skin);
          node.positions = new Float32Array(vertexCount * 2);
          return { positions: node.positions, uvs, indices, color: WHITE, colors: undefined };
        });
        skinner.inWorld(e, alpha, node.positions);
        node.moved();
        // It stands where its skeleton does, and flashes, squashes and has an outline with it. Skins of one skeleton are drawn in the order of their slots.
        const part = Part.Skin + entitySlot(e) / 2 ** 32;
        drawList.show(node.mesh, skeleton, c.layer, c.zIndex, WORLD, part, Infinity, undefined, e);
        node.draw(texture, TextureWrap.Clamp, TextureWrap.Clamp, c.tint, c.alpha, look.custom);
        node.mesh.blendMode = look.blend;
        outlines.mesh(e, node.shape, texture, c, WORLD, Infinity, skeleton);
      }
      nodes.endFrame();
      outlines.endFrame();
    },
    dispose() {
      nodes.dispose();
      outlines.dispose();
    },
  };
}

/** Draws the `SkinnedMesh2D`s of `animationPlugin()`. */
export function pixiSkinnedMeshes(): Plugin {
  return {
    name: "render-pixi.skinnedMeshes",
    requires: ["render", "animation"],
    build(b) {
      b.startup((app) => {
        const render = app.get(Render);
        if (!(render instanceof PixiRender)) {
          throw new Error(
            "[render-pixi] pixiSkinnedMeshes() needs pixiRender() as the render backend",
          );
        }
        render.addSync(createSkinSync);
      });
    },
  };
}
