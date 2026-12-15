import { defineBuiltinAuthoring, definePreset } from "@takten/scene";
import { Transform2D } from "@takten/transform";

import {
  AfterImage2D,
  Flash2D,
  NineSlice,
  Parallax,
  SliceFill,
  Sprite,
  SpriteAnimation,
  SpriteOutline,
  Squash2D,
  TilingSprite,
} from "./index";

const size = { min: 0, unit: "px" };
const border = { min: 0, unit: "px", group: "borders" };
const share = { min: 0, max: 1, step: 0.01 };
const fill = {
  enum: { stretch: SliceFill.Stretch, tile: SliceFill.Tile, "tile-fit": SliceFill.TileFit },
  enumTitles: { "tile-fit": { "zh-CN": "平铺整数块", en: "Tile whole pieces" } },
};

export const authoring = defineBuiltinAuthoring({
  components: [
    [
      Sprite,
      {
        title: { "zh-CN": "精灵" },
        fields: {
          texture: { asset: "texture", inSteps: false },
          anchorX: { step: 0.1 },
          anchorY: { step: 0.1 },
          tint: { color: true },
          alpha: share,
          layer: { names: "layer" },
        },
      },
    ],
    [
      SpriteAnimation,
      {
        title: { "zh-CN": "精灵动画" },
        fields: {
          // Steps read which frames it has. Code defines that, so there is no file to wait for.
          sequence: { asset: "sequence", inSteps: false, title: { "zh-CN": "序列帧" } },
          fps: { title: { "zh-CN": "每秒帧数", en: "Frames per second" } },
          position: { title: { "zh-CN": "当前帧", en: "Current frame" }, advanced: true },
        },
      },
    ],
    [
      NineSlice,
      {
        title: { "zh-CN": "九宫格" },
        fields: {
          width: size,
          height: size,
          left: { ...border, title: { "zh-CN": "左边框" } },
          top: { ...border, title: { "zh-CN": "上边框" } },
          right: { ...border, title: { "zh-CN": "右边框" } },
          bottom: { ...border, title: { "zh-CN": "下边框" } },
          scale: { min: 0.001, title: { "zh-CN": "边框缩放", en: "Border scale" } },
          fillX: { ...fill, title: { "zh-CN": "填充方式 X" } },
          fillY: { ...fill, title: { "zh-CN": "填充方式 Y" } },
          drawCenter: { title: { "zh-CN": "绘制中间" } },
        },
      },
    ],
    [
      TilingSprite,
      {
        title: { "zh-CN": "平铺精灵" },
        fields: {
          width: size,
          height: size,
          offsetX: { unit: "px" },
          offsetY: { unit: "px" },
          mirrorX: { title: { "zh-CN": "交替翻转 X" } },
          mirrorY: { title: { "zh-CN": "交替翻转 Y" } },
        },
      },
    ],
    [
      Parallax,
      {
        title: { "zh-CN": "视差" },
        fields: {
          factorX: { step: 0.1, title: { "zh-CN": "移动比例 X" } },
          factorY: { step: 0.1, title: { "zh-CN": "移动比例 Y" } },
          driftX: { unit: "px/s", title: { "zh-CN": "自动移动 X" } },
          driftY: { unit: "px/s", title: { "zh-CN": "自动移动 Y" } },
          repeatX: { ...size, title: { "zh-CN": "循环距离 X" } },
          repeatY: { ...size, title: { "zh-CN": "循环距离 Y" } },
          minX: { unit: "px", advanced: true, title: { "zh-CN": "相机下限 X" } },
          minY: { unit: "px", advanced: true, title: { "zh-CN": "相机下限 Y" } },
          maxX: { unit: "px", advanced: true, title: { "zh-CN": "相机上限 X" } },
          maxY: { unit: "px", advanced: true, title: { "zh-CN": "相机上限 Y" } },
        },
      },
    ],
    [
      Flash2D,
      {
        title: { "zh-CN": "闪色" },
        fields: {
          color: { color: true },
          amount: { ...share, title: { "zh-CN": "强度" } },
          seconds: {
            min: 0,
            step: 0.01,
            unit: "s",
            title: { "zh-CN": "持续时间", en: "Duration" },
          },
        },
      },
    ],
    [
      Squash2D,
      {
        title: { "zh-CN": "挤压回弹" },
        fields: {
          value: { min: -0.4, max: 0.4, step: 0.01, title: { "zh-CN": "压扁程度" } },
          velocity: { advanced: true, title: { "zh-CN": "压扁速度" } },
          frequency: { min: 0, step: 0.5, unit: "Hz", title: { "zh-CN": "回弹频率" } },
          damping: { min: 0, step: 0.05, title: { "zh-CN": "阻尼" } },
        },
      },
    ],
    [
      SpriteOutline,
      {
        title: { "zh-CN": "描边" },
        fields: { color: { color: true }, alpha: share, width: { min: 0, step: 0.5, unit: "px" } },
      },
    ],
    [
      AfterImage2D,
      {
        title: { "zh-CN": "残影" },
        fields: {
          color: { color: true },
          alpha: share,
          seconds: {
            min: 0,
            step: 0.05,
            unit: "s",
            title: { "zh-CN": "消失时间", en: "Fade time" },
          },
          count: { min: 1, max: 20, title: { "zh-CN": "数量" } },
        },
      },
    ],
  ],
  presets: [
    definePreset({
      id: "sprite/sprite",
      title: { "zh-CN": "精灵" },
      category: "sprites",
      components: [
        [Transform2D, {}],
        [Sprite, {}],
      ],
    }),
    definePreset({
      id: "sprite/animated-sprite",
      title: { "zh-CN": "动画精灵" },
      category: "sprites",
      components: [
        [Transform2D, {}],
        [Sprite, {}],
        [SpriteAnimation, {}],
      ],
    }),
    definePreset({
      id: "sprite/nine-slice",
      title: { "zh-CN": "九宫格" },
      category: "sprites",
      components: [
        [Transform2D, {}],
        [Sprite, {}],
        [NineSlice, {}],
      ],
    }),
    definePreset({
      id: "sprite/tiling-sprite",
      title: { "zh-CN": "平铺精灵" },
      category: "sprites",
      components: [
        [Transform2D, {}],
        [Sprite, {}],
        [TilingSprite, { width: 256, height: 256 }],
      ],
    }),
    definePreset({
      id: "sprite/parallax-background",
      title: { "zh-CN": "视差背景" },
      category: "sprites",
      components: [
        [Transform2D, {}],
        [Sprite, {}],
        [TilingSprite, {}],
        [Parallax, { factorX: 0.5, factorY: 0.5 }],
      ],
    }),
  ],
});
