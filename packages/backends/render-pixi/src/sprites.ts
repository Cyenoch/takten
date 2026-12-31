import { entitySlot, Read, Without } from "@takten/ecs";
import { mat2d } from "@takten/math";
import { isCanvasTextureHandle, Material } from "@takten/render";
import { NineSlice, Sprite, TilingSprite } from "@takten/sprite";
import { DrawnTransforms, GlobalTransform2D, PrevGlobalTransform2D } from "@takten/transform";

import { AfterImages } from "./afterImages";
import { worldOf, type PixiSync, type PixiSyncContext } from "./backend";
import "./batcher";
import { PlainSprite } from "./shadedSprites";
import { BLENDS } from "./blend";
import { flip, Part, spriteReach } from "./drawList";
import { Outlines } from "./outlines";

interface Node {
  readonly slot: number;
  readonly sprite: PlainSprite;
  seenAt: number;
}

/**
 * Mirrors every `Sprite` entity into a pooled Pixi sprite, except those with a custom shader (`materials.ts`) and
 * those with a `NineSlice` or `TilingSprite` (`slices.ts`).
 */
export function createSpriteSync(context: PixiSyncContext): PixiSync {
  const { app, drawList, textureOf, textureSize } = context;
  const world = worldOf(context);
  const q = world.query(
    Read(Sprite),
    Read(GlobalTransform2D),
    Read(PrevGlobalTransform2D),
    Without(NineSlice),
    Without(TilingSprite),
  );
  const [s, global, prev] = q.cursors;
  const materials = world.query(Read(Material));
  const shader = world.field(Material, "shader");
  const blend = world.field(Material, "blend");
  const nodes = new Map<number, Node>();
  const pool: PlainSprite[] = [];
  const m = mat2d.identity();
  const drawn = new DrawnTransforms(world);
  const outlines = new Outlines(app, drawList, world);
  const afterImages = new AfterImages(app, drawList, textureOf, world);
  let frame = 0;

  const nodeFor = (slot: number): Node => {
    let node = nodes.get(slot);
    if (!node) {
      node = { slot, sprite: pool.pop() ?? new PlainSprite(), seenAt: 0 };
      nodes.set(slot, node);
    }
    return node;
  };

  const update = (alpha: number) => {
    frame++;
    afterImages.begin(alpha);
    outlines.begin();
    const anyMaterial = materials.count() > 0;
    for (let i = 0, n = q.count(); i < n; i++) {
      const e = q.seek(i);
      const hasMaterial = anyMaterial && shader.has(e);
      if (hasMaterial && shader.get(e) !== 0) continue;
      if (!s.visible) continue;
      const handle = s.texture;
      const texture = textureOf(handle);
      if (!texture) continue;
      const slot = entitySlot(e);
      const node = nodeFor(slot);
      node.seenAt = frame;
      const { sprite } = node;
      drawn.between(m, e, prev, global, alpha);
      flip(m, s.flipX, s.flipY);
      const { anchorX, anchorY } = s;
      const size = isCanvasTextureHandle(handle) ? textureSize?.(handle) : undefined;
      const reach = spriteReach(anchorX, anchorY, texture, size);
      // Also out of view, where tools still ask for its size.
      sprite.texture = texture;
      sprite.ownerEntity = e;
      sprite.ownerWorld = world === app.world ? "game" : "presentation";
      sprite.textureHandle = handle;
      sprite.anchor.set(anchorX, anchorY);
      if (!drawList.show(sprite, e, s.layer, s.zIndex, m, Part.Sprite, reach)) continue;
      if (sprite.def) drawList.mixSprites(s.layer);
      sprite.tint = s.tint;
      sprite.alpha = s.alpha;
      sprite.blendMode = hasMaterial ? (BLENDS[blend.get(e)] ?? "normal") : "normal";
      if (outlines.any) outlines.sprite(e, texture, s, m, reach);
      if (afterImages.any) afterImages.leave(e, sprite, s, m, reach);
    }
    outlines.endFrame();
    afterImages.endFrame();
    for (const node of nodes.values()) {
      if (node.seenAt === frame) continue;
      nodes.delete(node.slot);
      node.sprite.removeFromParent();
      pool.push(node.sprite);
    }
  };

  return {
    update,
    onTimelineSeek(deltaSteps) {
      if (deltaSteps !== 1 || app.executionPhase !== "stepping_once") {
        afterImages.clear();
      }
    },
    dispose() {
      outlines.dispose();
      afterImages.dispose();
      // Pooled sprites have no parent, so destroying the layers would miss them.
      for (const { sprite } of nodes.values()) sprite.destroy();
      for (const sprite of pool) sprite.destroy();
      nodes.clear();
      pool.length = 0;
    },
  };
}
