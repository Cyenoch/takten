import { defineBuiltinAuthoring, definePreset, migrateListCounts } from "@takten/scene";
import { Transform2D } from "@takten/transform";

import {
  AmbientLight2D,
  DirectionalLight2D,
  LightBlend,
  LightExposure2D,
  LightOccluder2D,
  MAX_LIGHT,
  MAX_OCCLUDER_POINTS,
  OccluderCull,
  PointLight2D,
  SpriteNormal,
} from "./index";

const fraction = { min: 0, max: 1, step: 0.01 };
const energy = { min: 0, step: 0.1, title: { "zh-CN": "亮度" } };
const layers = { names: "layer", bits: true, title: { "zh-CN": "照亮的图层" } } as const;
/** Kinds of occluders, named by the project. */
const occluders = { names: "light2d", bits: true } as const;

const shadow = { group: "shadows", onlyFor: { field: "castShadows", values: [true] } } as const;

const light = {
  color: { color: true },
  energy,
  blend: {
    enum: { add: LightBlend.Add, subtract: LightBlend.Subtract, mix: LightBlend.Mix },
    enumTitles: { mix: { "zh-CN": "混合" } },
    title: { "zh-CN": "混合方式" },
    advanced: true,
  },
  layerMask: layers,
  castShadows: { title: { "zh-CN": "投射阴影" }, group: "shadows" },
  shadowMask: { ...occluders, ...shadow, title: { "zh-CN": "产生阴影的遮光体" } },
  shadowStrength: { ...fraction, ...shadow, title: { "zh-CN": "阴影强度" } },
} as const;

export const authoring = defineBuiltinAuthoring({
  components: [
    [
      PointLight2D,
      {
        title: { "zh-CN": "点光源" },
        fields: {
          ...light,
          range: { min: 0, unit: "px", title: { "zh-CN": "照射范围" } },
          falloff: { min: 0, step: 0.1, title: { "zh-CN": "衰减" } },
          cone: { min: 0, angle: true, title: { "zh-CN": "照射角度", en: "Cone angle" } },
          coneSoftness: { ...fraction, title: { "zh-CN": "边缘柔和度" } },
          texture: { asset: "texture", inSteps: false },
          height: { min: 0, unit: "px", title: { "zh-CN": "光源高度" }, advanced: true },
          shadowSoftness: {
            min: 0,
            unit: "px",
            title: { "zh-CN": "阴影柔和度" },
            ...shadow,
          },
        },
      },
    ],
    [
      DirectionalLight2D,
      {
        title: { "zh-CN": "平行光" },
        fields: {
          ...light,
          height: { ...fraction, title: { "zh-CN": "光源高度" }, advanced: true },
          shadowDistance: {
            min: 0,
            unit: "px",
            title: { "zh-CN": "阴影距离" },
            ...shadow,
          },
          shadowSoftness: {
            min: 0,
            step: 0.01,
            title: { "zh-CN": "阴影柔和度" },
            ...shadow,
          },
        },
      },
    ],
    [
      AmbientLight2D,
      {
        title: { "zh-CN": "环境光" },
        fields: { color: { color: true }, energy, layerMask: layers },
      },
    ],
    [
      LightExposure2D,
      {
        title: { "zh-CN": "曝光" },
        fields: {
          exposure: { step: 0.1, title: { "zh-CN": "曝光补偿" } },
          limit: {
            min: 1,
            max: MAX_LIGHT,
            step: 0.05,
            title: { "zh-CN": "最高亮度", en: "Maximum brightness" },
          },
        },
      },
    ],
    [
      LightOccluder2D,
      {
        version: 2,
        migrations: { 1: migrateListCounts },
        title: { "zh-CN": "遮光体" },
        fields: {
          cull: {
            title: { "zh-CN": "不投影的边", en: "Edges without shadow" },
            enum: { none: OccluderCull.None, front: OccluderCull.Front, back: OccluderCull.Back },
            enumTitles: { front: { "zh-CN": "正面" }, back: { "zh-CN": "背面" } },
          },
          mask: { ...occluders, title: { "zh-CN": "遮光类别", en: "Occluder kinds" } },
          closed: { title: { "zh-CN": "首尾相连" } },
          pointCount: {
            min: 0,
            max: MAX_OCCLUDER_POINTS,
            title: { "zh-CN": "顶点数" },
            countOf: { field: "points", size: 2 },
          },
          points: { title: { "zh-CN": "顶点" }, unit: "px" },
        },
      },
    ],
    [
      SpriteNormal,
      {
        title: { "zh-CN": "法线贴图", en: "Normal map" },
        fields: {
          texture: { asset: "texture", inSteps: false },
          strength: { step: 0.1, title: { "zh-CN": "强度" } },
          specular: { min: 0, step: 0.1, title: { "zh-CN": "高光" } },
        },
      },
    ],
  ],
  presets: [
    definePreset({
      id: "light2d/point-light",
      title: { "zh-CN": "点光源" },
      category: "lights",
      components: [
        [Transform2D, {}],
        [PointLight2D, {}],
      ],
    }),
    definePreset({
      id: "light2d/spot-light",
      title: { "zh-CN": "聚光灯" },
      category: "lights",
      components: [
        [Transform2D, {}],
        [PointLight2D, { cone: Math.PI / 3, castShadows: true }],
      ],
    }),
    definePreset({
      id: "light2d/directional-light",
      title: { "zh-CN": "平行光" },
      category: "lights",
      components: [
        [Transform2D, { rotation: Math.PI / 4 }],
        [DirectionalLight2D, { castShadows: true }],
      ],
    }),
    definePreset({
      id: "light2d/ambient-light",
      title: { "zh-CN": "环境光" },
      category: "lights",
      components: [[AmbientLight2D, { color: "#404860" }]],
    }),
    definePreset({
      id: "light2d/exposure",
      title: { "zh-CN": "曝光" },
      category: "lights",
      components: [[LightExposure2D, {}]],
    }),
    definePreset({
      id: "light2d/occluder",
      title: { "zh-CN": "遮光体" },
      category: "lights",
      components: [
        [Transform2D, {}],
        [
          LightOccluder2D,
          {
            // Items are stored in the order of their keys.
            points: {
              "a-x": -16,
              "a-y": -16,
              "b-x": 16,
              "b-y": -16,
              "c-x": 16,
              "c-y": 16,
              "d-x": -16,
              "d-y": 16,
            },
          },
        ],
      ],
    }),
  ],
});
