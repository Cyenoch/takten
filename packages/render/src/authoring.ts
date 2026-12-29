import { defineBuiltinAuthoring } from "@takten/scene";

import {
  blendModes,
  Bloom,
  ChromaticAberration,
  ColorAdjust,
  Crt,
  DepthOfField,
  Material,
  Pixelate,
  PostShader,
  Quality,
  RenderTarget2D,
  SortGroup,
  SortOrigin,
  Tonemap,
  Vignette,
} from "./index";

const fraction = { min: 0, max: 1, step: 0.01 };
const factor = { min: 0, step: 0.05 };
const color = { color: true } as const;
const texture = { asset: "texture", inSteps: false };
const shader = {
  shader: { asset: "shader", inSteps: false, title: { "zh-CN": "着色器" } },
  map: { ...texture, title: { "zh-CN": "附加贴图", en: "Extra texture" } },
  params: { advanced: true, title: { "zh-CN": "着色器参数", en: "Shader parameters" } },
} as const;

const effect = {
  order: { advanced: true, title: { "zh-CN": "执行顺序" } },
  minQuality: {
    title: { "zh-CN": "最低画质", en: "Lowest quality" },
    enum: { low: Quality.Low, medium: Quality.Medium, high: Quality.High },
  },
} as const;

export const authoring = defineBuiltinAuthoring({
  components: [
    [
      Material,
      {
        title: { "zh-CN": "材质" },
        fields: {
          blend: {
            enum: blendModes,
            enumTitles: {
              normal: { "zh-CN": "正常" },
              multiply: { "zh-CN": "正片叠底" },
              screen: { "zh-CN": "滤色" },
              erase: { "zh-CN": "擦除" },
            },
            title: { "zh-CN": "混合模式", en: "Blend mode" },
          },
          ...shader,
        },
      },
    ],
    [
      RenderTarget2D,
      {
        title: { "zh-CN": "渲染到贴图", en: "Render to texture" },
        fields: {
          texture,
          width: { min: 1, unit: "px" },
          height: { min: 1, unit: "px" },
          clearAlpha: { ...fraction, title: { "zh-CN": "背景不透明度", en: "Background opacity" } },
          everyFrames: { title: { "zh-CN": "重绘间隔帧数", en: "Redraw every N frames" } },
        },
      },
    ],
    [
      SortOrigin,
      {
        title: { "zh-CN": "排序基点" },
        fields: {
          offsetY: { unit: "px" },
        },
      },
    ],
    [
      SortGroup,
      {
        title: { "zh-CN": "排序组" },
        fields: {
          alpha: fraction,
        },
      },
    ],
    [
      Pixelate,
      {
        title: { "zh-CN": "像素化" },
        fields: {
          ...effect,
          size: { min: 1, unit: "px", title: { "zh-CN": "像素大小", en: "Pixel size" } },
        },
      },
    ],
    [
      ChromaticAberration,
      {
        title: { "zh-CN": "色差" },
        fields: {
          ...effect,
          offset: { step: 0.5, unit: "px", title: { "zh-CN": "偏移" } },
        },
      },
    ],
    [
      DepthOfField,
      {
        title: { "zh-CN": "景深", en: "Depth of field" },
        fields: {
          minQuality: effect.minQuality,
          focusDistance: { min: 0.001, unit: "m", title: { "zh-CN": "对焦距离" } },
          aperture: {
            min: 0.01,
            step: 0.1,
            title: { "zh-CN": "光圈值", en: "Aperture (f-number)" },
          },
          sensorHeight: { min: 0.001, unit: "mm", title: { "zh-CN": "传感器高度" } },
          maxBlurRadius: { min: 0, unit: "px", title: { "zh-CN": "最大模糊半径" } },
        },
      },
    ],
    [
      Bloom,
      {
        title: { "zh-CN": "泛光" },
        fields: {
          ...effect,
          threshold: { ...factor, title: { "zh-CN": "亮度阈值", en: "Brightness threshold" } },
          knee: {
            ...factor,
            advanced: true,
            title: { "zh-CN": "阈值过渡宽度", en: "Threshold softness" },
          },
          intensity: { ...factor, title: { "zh-CN": "强度" } },
          spread: { ...fraction, title: { "zh-CN": "扩散" } },
          tint: color,
        },
      },
    ],
    [
      ColorAdjust,
      {
        title: { "zh-CN": "调色", en: "Color adjustment" },
        fields: {
          ...effect,
          exposure: { step: 0.1, title: { "zh-CN": "曝光" } },
          contrast: { ...factor, title: { "zh-CN": "对比度" } },
          saturation: { ...factor, title: { "zh-CN": "饱和度" } },
          tint: color,
          tonemap: {
            enum: {
              none: Tonemap.None,
              reinhard: Tonemap.Reinhard,
              aces: Tonemap.Aces,
              filmic: Tonemap.Filmic,
              agx: Tonemap.AgX,
            },
            enumTitles: {
              reinhard: { "zh-CN": "Reinhard" },
              aces: { "zh-CN": "ACES", en: "ACES" },
              filmic: { "zh-CN": "胶片" },
              agx: { "zh-CN": "AgX", en: "AgX" },
            },
            title: { "zh-CN": "色调映射", en: "Tone mapping" },
          },
          lut: { ...texture, title: { "zh-CN": "颜色查找表", en: "Color lookup table" } },
          lutStrength: {
            ...fraction,
            title: { "zh-CN": "查找表强度", en: "Lookup table strength" },
          },
        },
      },
    ],
    [
      Vignette,
      {
        title: { "zh-CN": "暗角" },
        fields: {
          ...effect,
          strength: { ...fraction, title: { "zh-CN": "强度" } },
          radius: { ...fraction, title: { "zh-CN": "起始半径", en: "Starts at" } },
          color,
        },
      },
    ],
    [
      Crt,
      {
        title: { "zh-CN": "CRT 屏幕", en: "CRT screen" },
        fields: {
          ...effect,
          curvature: { min: 0, step: 0.01, title: { "zh-CN": "屏幕弯曲" } },
          scanlines: { ...fraction, title: { "zh-CN": "扫描线强度", en: "Scan line strength" } },
          lineSize: {
            min: 1,
            unit: "px",
            title: { "zh-CN": "扫描线间距", en: "Scan line spacing" },
          },
          mask: { ...fraction, title: { "zh-CN": "荧光点强度", en: "Phosphor mask strength" } },
        },
      },
    ],
    [
      PostShader,
      {
        title: { "zh-CN": "自定义后处理", en: "Custom post effect" },
        fields: {
          ...effect,
          ...shader,
        },
      },
    ],
  ],
});
