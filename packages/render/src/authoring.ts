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
  validateResolved(entities, _, report) {
    for (const [id, entity] of entities) {
      for (const side of ["game", "presentation"] as const) {
        const components =
          side === (entity.domain ?? "game")
            ? entity.components
            : side === "presentation"
              ? entity.presentation
              : undefined;
        if (!components) continue;
        const { PostShader: post, Environment3D: environment, ColorAdjust: color } = components;
        if (
          components.Camera3D &&
          environment &&
          environment.toneMapping !== "linear" &&
          color &&
          color.enabled !== false &&
          color.tonemap &&
          color.tonemap !== "none"
        )
          report(
            id,
            "ColorAdjust",
            "tonemap",
            "conflicts with Environment3D.toneMapping on camera " + id,
            side,
          );
        const ldr = components.Bloom?.ldrThreshold;
        if (typeof ldr === "number" && ldr !== -1 && !(ldr >= 0 && ldr < 1))
          report(id, "Bloom", "ldrThreshold", "expected -1 or a threshold in [0, 1)", side);
        if (!post) continue;
        const camera = post.camera;
        if (typeof camera !== "string") {
          if (components.Camera2D && !components.Camera3D && post.stage === "scene")
            report(id, "PostShader", "stage", "scene programs require Camera3D", side);
          if (!components.Camera3D && !components.Camera2D)
            report(
              id,
              "PostShader",
              "camera",
              "place the entry on its camera or reference a camera ancestor",
              side,
            );
          continue;
        }
        const target = entities.get(camera);
        const owner =
          side === (target?.domain ?? "game")
            ? target?.components
            : side === "presentation"
              ? target?.presentation
              : undefined;
        // The document resolver reports dangling and cross-World references.
        if (!owner) continue;
        let ancestor = entity.parent;
        while (ancestor && ancestor !== camera) ancestor = entities.get(ancestor)?.parent ?? null;
        if (!owner.Camera3D || ancestor !== camera)
          report(
            id,
            "PostShader",
            "camera",
            "expected a Camera3D ancestor in the same World, got " + camera,
            side,
          );
      }
    }
  },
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
        version: 2,
        migrations: { 1: (fields) => fields },
        fields: {
          texture,
          width: { min: 1, unit: "px" },
          height: { min: 1, unit: "px" },
          samples: {
            title: { en: "Spatial samples", "zh-CN": "三维采样数" },
            enum: { one: 1, two: 2, four: 4 },
            enumTitles: {
              one: { en: "1×", "zh-CN": "1 倍" },
              two: { en: "2×", "zh-CN": "2 倍" },
              four: { en: "4×", "zh-CN": "4 倍" },
            },
          },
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
        version: 2,
        migrations: { 1: (fields) => fields },
        fields: {
          ...effect,
          threshold: { ...factor, title: { "zh-CN": "亮度阈值", en: "Brightness threshold" } },
          ldrThreshold: {
            min: -1,
            max: 1,
            advanced: true,
            title: { "zh-CN": "低动态范围备用阈值", en: "LDR fallback threshold" },
          },
          requireHdr: { advanced: true, title: { "zh-CN": "强制高动态范围", en: "Require HDR" } },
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
        version: 2,
        migrations: { 1: (fields) => fields },
        fields: {
          ...effect,
          ...shader,
          camera: { title: { en: "Camera", "zh-CN": "相机" } },
          stage: {
            title: { en: "Stage", "zh-CN": "处理阶段" },
            enumTitles: {
              scene: { en: "Scene", "zh-CN": "场景" },
              display: { en: "Display", "zh-CN": "显示" },
            },
          },
          scale: {
            min: 0.001,
            max: 1,
            step: 0.05,
            title: { en: "Resolution scale", "zh-CN": "分辨率缩放" },
          },
        },
      },
    ],
  ],
});
