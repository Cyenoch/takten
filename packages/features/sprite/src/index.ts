import { bool, defineComponent, f32, f64, i32, u32, u8, type World } from "@takten/ecs";
import { Assets, type AssetsApi } from "@takten/assets";
import type { Plugin } from "@takten/core";
import { FRAME_ORDER } from "@takten/render";

import { AfterImage2D } from "./afterImage";
import { advanceAnimation, frameAt } from "./animation";
import { createFlashCountdown, Flash2D } from "./flash";
import { NineSlice } from "./nineSlice";
import { SpriteOutline } from "./outline";
import { Parallax, parallaxFrame, ParallaxFrame } from "./parallax";
import { createSquashSprings, Squash2D } from "./squash";
import { TilingSprite } from "./tiling";

export { AfterImage2D, createAfterImageOf, type AfterImageLook } from "./afterImage";
export { advanceAnimation, frameAt };
export { createFlashOf, flash, Flash2D, type FlashOptions } from "./flash";
export { NineSlice, nineSliceMesh, SliceFill, type NineSliceShape } from "./nineSlice";
export { createOutlineOf, SpriteOutline, type Outline } from "./outline";
export { Parallax, ParallaxFrame, parallaxShift, type ParallaxShifts } from "./parallax";
export { squash, Squash2D, SquashedPictures, type SquashOptions } from "./squash";
export { shownRect, TilingSprite, tilingMesh, type TilingShape } from "./tiling";

/** Draws a texture at the entity's transform. The entity needs `addTransform`. */
export const Sprite = defineComponent("Sprite", {
  /** Handle from `assets.texture(path)`; 0 draws nothing. */
  texture: u32(0),
  /** Point of the texture that sits on the transform: 0 is left / top, 1 is right / bottom. */
  anchorX: f32(0.5),
  anchorY: f32(0.5),
  /** 0xRRGGBB, multiplied with the texture. */
  tint: u32(0xffffff),
  alpha: f32(1),
  /** `layers.index(name)`. */
  layer: u8(0),
  /** Higher is in front, within the layer. Ties are drawn in entity slot order. */
  zIndex: i32(0),
  /** Mirrored around the anchor. */
  flipX: bool(false),
  flipY: bool(false),
  visible: bool(true),
});

/** Plays a texture sequence by writing `Sprite.texture`. To restart it, set `position` to 0 and `playing` to true. */
export const SpriteAnimation = defineComponent("SpriteAnimation", {
  /** Handle from `assets.sequence(name)`; 0 leaves the sprite alone. */
  sequence: u32(0),
  /** Frames per scaled second; negative plays backwards. */
  fps: f64(12),
  loop: bool(true),
  /** Turns false by itself when a non-looping animation ends; the last frame stays. */
  playing: bool(true),
  /** In frames: 2.5 is halfway through the third frame. */
  position: f64(0),
});

export const spritePlugin: Plugin = {
  name: "sprite",
  requires: ["transform", "assets"],
  build(b) {
    b.component(Sprite, SpriteAnimation, NineSlice, TilingSprite, Parallax);
    b.component(Flash2D, Squash2D, SpriteOutline, AfterImage2D).resource(ParallaxFrame);
    b.system("preUpdate", "sprite.flash", (app) => {
      const countDown = createFlashCountdown(app.world);
      return (_world, dt) => countDown(dt);
    });
    // After the views are known and before anything is drawn.
    b.presentationFrame("sprite.parallax", parallaxFrame, FRAME_ORDER.views + 1);
    // After `update`, so a hit shows in its own step.
    b.system("postUpdate", "sprite.squash", (app) => {
      const move = createSquashSprings(app.world);
      return (_world, dt) => move(dt);
    });
    // After `update`, so an animation picked by game logic shows its first frame in the same step.
    b.system("postUpdate", "sprite.animate", (app) => {
      const animate = createSequenceUpdater(app.world, app.get(Assets));
      return (_world, dt) => animate(dt);
    });
    b.presentationFrame(
      "sprite.presentation.animate",
      (app) => {
        if (!app.hasPresentation) return () => {};
        const world = app.presentation;
        const animate = createSequenceUpdater(world, app.get(Assets));
        let pendingStepDt = 0;
        app.onTimelineSeek((deltaSteps) => {
          if (deltaSteps === 1 && app.executionPhase === "stepping_once") {
            pendingStepDt += app.stepDt;
          } else pendingStepDt = 0;
        });
        return ({ dt }) => {
          world.flush();
          const elapsed = pendingStepDt > 0 ? pendingStepDt : dt;
          pendingStepDt = 0;
          animate(elapsed);
        };
      },
      FRAME_ORDER.draw - 1,
    );
  },
};

function createSequenceUpdater(world: World, assets: AssetsApi): (dt: number) => void {
  const query = world.query(SpriteAnimation, Sprite);
  const [anim, sprite] = query.cursors;
  return (dt) => {
    for (let i = 0, n = query.count(); i < n; i++) {
      const entity = query.seek(i);
      if (anim.sequence === 0) continue;
      const frames = assets.frames(anim.sequence);
      if (!frames) {
        throw new Error(
          `[sprite] entity ${entity}: SpriteAnimation.sequence ${anim.sequence} is not a defined sequence`,
        );
      }
      if (anim.playing && dt > 0) advanceAnimation(anim, dt, frames.length);
      sprite.texture = frames[frameAt(anim.position, frames.length)] as number;
    }
  };
}
